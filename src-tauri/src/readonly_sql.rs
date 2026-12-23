//! Read-only SQL command for the agent's optional SQL tool.
//!
//! Design "M": one model-authored SELECT runs on a per-call in-memory snapshot
//! that holds ONLY the rows of the four `v_ai_*` views, copied from the book
//! through a separate read-only connection with fixed internal SQL. Base
//! tables, chat tables and the book schema are unreachable by construction; an
//! authorizer stays installed on the snapshot as a second layer. Row and
//! wall-time caps bound the cost.

use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use rusqlite::fallible_iterator::FallibleIterator;
use rusqlite::hooks::{AuthAction, AuthContext, Authorization};
use rusqlite::types::{Value, ValueRef};
use rusqlite::{params_from_iter, Batch, Connection, ErrorCode, OpenFlags};
use serde_json::Value as JsonValue;
use tauri::State;

use crate::book_crypto::{BookKeyState, Dek};
use crate::db::{open_book_path, OpenBookState};
use crate::llm_types::{LlmError, LlmErrorKind, ReadonlySqlResult};

/// The four snapshot tables, paired with the fixed SQL that reads the view.
const SNAPSHOT_VIEWS: [(&str, &str); 4] = [
    ("v_ai_accounts", "SELECT * FROM v_ai_accounts"),
    ("v_ai_transactions", "SELECT * FROM v_ai_transactions"),
    ("v_ai_splits", "SELECT * FROM v_ai_splits"),
    ("v_ai_tax_lines", "SELECT * FROM v_ai_tax_lines"),
];

const DENIED_FUNCTIONS: [&str; 6] = [
    "load_extension",
    "readfile",
    "writefile",
    "edit",
    "fts3_tokenizer",
    "sqlite_compileoption_get",
];

const DEFAULT_MAX_ROWS: u32 = 200;
const MAX_ROWS_CAP: u32 = 500;
const QUERY_TIMEOUT: Duration = Duration::from_secs(2);
/// VM instructions between progress-handler checks.
const PROGRESS_INTERVAL: i32 = 1000;

fn rejected(message: impl Into<String>) -> LlmError {
    LlmError::new(LlmErrorKind::SqlRejected, message)
}

fn failed(message: impl Into<String>) -> LlmError {
    LlmError::new(LlmErrorKind::SqlFailed, message)
}

fn is_snapshot_table(name: &str) -> bool {
    SNAPSHOT_VIEWS
        .iter()
        .any(|(table, _)| table.eq_ignore_ascii_case(name))
}

fn is_introspection(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.starts_with("sqlite_") || lower.starts_with("pragma_") || lower == "dbstat"
}

/// Declared affinity of a snapshot column: the base-column affinities from
/// migrations 0009/0015 for the integer columns, TEXT for everything else.
fn declared_type(table: &str, column: &str) -> &'static str {
    match (table, column) {
        ("v_ai_accounts", "id" | "parent_id" | "placeholder" | "archived")
        | ("v_ai_transactions", "id")
        | ("v_ai_splits", "split_id" | "transaction_id" | "account_id" | "amount_cents")
        | ("v_ai_tax_lines", "id") => "INTEGER",
        _ => "TEXT",
    }
}

/// Pure authorizer decision. `Err` carries the denied action's description.
fn authorize(ctx: &AuthContext<'_>) -> Result<(), String> {
    match ctx.action {
        AuthAction::Select | AuthAction::Recursive => Ok(()),
        AuthAction::Read { table_name, .. } => {
            // A CTE referenced by name is reported with no database; the CTE
            // body's own reads are authorized separately (and the snapshot has
            // no other table to read).
            let cte_ref = ctx.database_name.is_none() && !is_introspection(table_name);
            let snapshot = ctx.database_name == Some("main") && is_snapshot_table(table_name);
            if snapshot || cte_ref {
                Ok(())
            } else {
                Err(format!("read of `{table_name}`"))
            }
        }
        AuthAction::Function { function_name } => {
            if DENIED_FUNCTIONS
                .iter()
                .any(|denied| denied.eq_ignore_ascii_case(function_name))
            {
                Err(format!("function `{function_name}`"))
            } else {
                Ok(())
            }
        }
        other => Err(format!("{other:?}")),
    }
}

fn clamp_rows(max_rows: u32) -> usize {
    if max_rows == 0 {
        DEFAULT_MAX_ROWS as usize
    } else {
        max_rows.clamp(1, MAX_ROWS_CAP) as usize
    }
}

fn map_value(value: ValueRef<'_>) -> JsonValue {
    match value {
        ValueRef::Null => JsonValue::Null,
        ValueRef::Integer(i) => JsonValue::from(i),
        ValueRef::Real(f) => serde_json::Number::from_f64(f)
            .map(JsonValue::Number)
            .unwrap_or(JsonValue::Null),
        ValueRef::Text(bytes) => JsonValue::String(String::from_utf8_lossy(bytes).into_owned()),
        ValueRef::Blob(bytes) => JsonValue::String(format!("<blob {} bytes>", bytes.len())),
    }
}

fn is_interrupt(err: &rusqlite::Error) -> bool {
    matches!(
        err,
        rusqlite::Error::SqliteFailure(e, _) if e.code == ErrorCode::OperationInterrupted
    )
}

fn quote_ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

/// Copy the rows of the four views into a fresh in-memory database. The only
/// SQL that touches the book is the fixed `SELECT * FROM v_ai_*` set above.
/// `between_views` runs after each view is copied (a test seam for the
/// one-read-transaction guarantee); production passes a no-op.
#[cfg(test)]
fn build_snapshot_with(
    path: &Path,
    between_views: impl FnMut(&str),
) -> Result<Connection, LlmError> {
    build_snapshot_keyed(path, None, between_views)
}

/// Like [`build_snapshot_with`], keying the source connection when the book is encrypted.
/// An encrypted book with no key is a failure that says the book is locked.
fn build_snapshot_keyed(
    path: &Path,
    key: Option<&Dek>,
    mut between_views: impl FnMut(&str),
) -> Result<Connection, LlmError> {
    let db_err = |e: rusqlite::Error| failed(e.to_string());

    let encrypted = crate::backup::is_encrypted(path)
        .map_err(|e| failed(format!("could not open book read-only: {e}")))?;
    let mut source = if encrypted {
        let dek = key.ok_or_else(|| failed("the book is locked"))?;
        crate::book_crypto::sqlcipher::open_keyed_connection(path, dek, true)
            .map_err(|e| failed(format!("could not open book read-only: {}", e.message)))?
    } else {
        Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|e| failed(format!("could not open book read-only: {e}")))?
    };
    source
        .pragma_update(None, "query_only", 1)
        .map_err(db_err)?;

    let mut snapshot = Connection::open_in_memory().map_err(db_err)?;
    {
        // One read transaction: all four views come from the same point in time.
        let read_tx = source.transaction().map_err(db_err)?;
        let write_tx = snapshot.transaction().map_err(db_err)?;
        for (table, select) in SNAPSHOT_VIEWS {
            let mut stmt = read_tx.prepare(select).map_err(db_err)?;
            let columns: Vec<String> = stmt.column_names().map(str::to_string).collect();
            let defs: Vec<String> = columns
                .iter()
                .map(|c| format!("{} {}", quote_ident(c), declared_type(table, c)))
                .collect();
            write_tx
                .execute_batch(&format!(
                    "CREATE TABLE {} ({})",
                    quote_ident(table),
                    defs.join(", ")
                ))
                .map_err(db_err)?;
            let placeholders = vec!["?"; columns.len()].join(", ");
            let mut insert = write_tx
                .prepare(&format!(
                    "INSERT INTO {} VALUES ({placeholders})",
                    quote_ident(table)
                ))
                .map_err(db_err)?;
            let mut rows = stmt.query([]).map_err(db_err)?;
            while let Some(row) = rows.next().map_err(db_err)? {
                let values = (0..columns.len())
                    .map(|i| row.get::<_, Value>(i))
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(db_err)?;
                insert.execute(params_from_iter(values)).map_err(db_err)?;
            }
            between_views(table);
        }
        write_tx.commit().map_err(db_err)?;
        read_tx.commit().map_err(db_err)?;
    }
    snapshot
        .pragma_update(None, "query_only", 1)
        .map_err(db_err)?;
    Ok(snapshot)
}

/// Run one SELECT against a per-call snapshot of the book's `v_ai_*` views.
#[cfg(test)]
pub(crate) fn run_readonly(
    path: &Path,
    sql: &str,
    max_rows: u32,
) -> Result<ReadonlySqlResult, LlmError> {
    run_readonly_keyed(path, None, sql, max_rows)
}

/// [`run_readonly`] with the key of an encrypted book.
pub(crate) fn run_readonly_keyed(
    path: &Path,
    key: Option<&Dek>,
    sql: &str,
    max_rows: u32,
) -> Result<ReadonlySqlResult, LlmError> {
    let cap = clamp_rows(max_rows);
    let mut conn = build_snapshot_keyed(path, key, |_| {})?;

    let denied: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let denied_in_hook = Arc::clone(&denied);
    conn.authorizer(Some(move |ctx: AuthContext<'_>| match authorize(&ctx) {
        Ok(()) => Authorization::Allow,
        Err(what) => {
            if let Ok(mut slot) = denied_in_hook.lock() {
                slot.get_or_insert(what);
            }
            Authorization::Deny
        }
    }))
    .map_err(|e| failed(e.to_string()))?;

    let deadline = Instant::now() + QUERY_TIMEOUT;
    conn.progress_handler(PROGRESS_INTERVAL, Some(move || Instant::now() >= deadline))
        .map_err(|e| failed(e.to_string()))?;

    let denial = || denied.lock().ok().and_then(|slot| slot.clone());

    // Compile one statement at a time with the authorizer always installed:
    // some PRAGMAs take effect at prepare time, so model SQL is never compiled
    // without it.
    let mut batch = Batch::new(&conn, sql);
    let mut stmt = match batch.next() {
        Ok(Some(stmt)) => stmt,
        Ok(None) => return Err(rejected("one SELECT statement is required")),
        Err(err) => {
            if let Some(what) = denial() {
                return Err(rejected(format!("not allowed: {what}")));
            }
            return Err(failed(err.to_string()));
        }
    };
    // Anything after the first statement that is not whitespace or a comment
    // (even text that fails to compile or is denied) is a second statement.
    if !matches!(batch.next(), Ok(None)) {
        return Err(rejected("one statement only"));
    }
    if stmt.column_count() == 0 {
        return Err(rejected("one SELECT statement is required"));
    }
    if !stmt.readonly() {
        return Err(rejected("not allowed: statement is not read-only"));
    }

    let columns: Vec<String> = stmt.column_names().map(str::to_string).collect();
    let column_count = columns.len();

    let map_err = |err: rusqlite::Error| {
        if is_interrupt(&err) {
            failed("query timed out")
        } else if let Some(what) = denial() {
            rejected(format!("not allowed: {what}"))
        } else {
            failed(err.to_string())
        }
    };

    let mut rows_out: Vec<Vec<JsonValue>> = Vec::new();
    let mut truncated = false;
    let mut rows = stmt.query([]).map_err(map_err)?;
    while let Some(row) = rows.next().map_err(map_err)? {
        if rows_out.len() == cap {
            truncated = true;
            break;
        }
        let mut out = Vec::with_capacity(column_count);
        for i in 0..column_count {
            out.push(map_value(row.get_ref(i).map_err(map_err)?));
        }
        rows_out.push(out);
    }

    Ok(ReadonlySqlResult {
        columns,
        rows: rows_out,
        truncated,
    })
}

#[tauri::command]
pub async fn readonly_sql_query(
    state: State<'_, OpenBookState>,
    keys: State<'_, BookKeyState>,
    sql: String,
    max_rows: u32,
) -> Result<ReadonlySqlResult, LlmError> {
    let path = open_book_path(&state)
        .ok_or_else(|| LlmError::new(LlmErrorKind::NoBook, "no book is open"))?;
    let dek = keys.with_key_for(&path, |k| crate::db::copy_dek(&k.dek));
    tauri::async_runtime::spawn_blocking(move || {
        run_readonly_keyed(&path, dek.as_ref(), &sql, max_rows)
    })
    .await
    .map_err(|e| failed(format!("query task failed: {e}")))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{close_book, open_book_impl};
    use serde_json::json;
    use sha2::{Digest, Sha256};
    use std::path::PathBuf;

    struct Fixture {
        dir: PathBuf,
        book: PathBuf,
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn fixture(tag: &str) -> Fixture {
        let dir = std::env::temp_dir().join(format!(
            "fin-app-ro-sql-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let book = dir.join("book.sqlite");

        let state = OpenBookState::new();
        open_book_impl(&state, book.to_str().unwrap()).unwrap();
        close_book(&state).unwrap();

        let conn = Connection::open(&book).unwrap();
        conn.execute_batch(
            "INSERT INTO accounts (id, name, type, subtype, parent_id, placeholder)
               VALUES (9001, 'Checking', 'ASSET', 'bank',
                       (SELECT id FROM accounts WHERE system_role = 'root_asset'), 0),
                      (9002, 'Groceries', 'EXPENSE', NULL,
                       (SELECT id FROM accounts WHERE system_role = 'root_expense'), 0);
             UPDATE accounts SET last4 = '0042' WHERE id = 9001;
             INSERT INTO payees (id, name) VALUES (9001, 'Corner Market'), (9002, 'Natural Grocers');
             INSERT INTO transactions (id, date, payee_id, memo)
               VALUES (9001, '2026-01-05', 9001, 'weekly shop'),
                      (9002, '2026-01-06', 9002, 'bulk'),
                      (9003, '2026-01-07', NULL, 'cash');
             INSERT INTO splits (id, transaction_id, account_id, amount_cents, memo, reconcile_state)
               VALUES (9001, 9001, 9002, 4250, NULL, 'n'),
                      (9002, 9001, 9001, -4250, NULL, 'c'),
                      (9003, 9002, 9002, 1000, NULL, 'n'),
                      (9004, 9002, 9001, -1000, NULL, 'n'),
                      (9005, 9003, 9002, 500, NULL, 'n'),
                      (9006, 9003, 9001, -500, NULL, 'n');
             INSERT INTO account_tax_lines (account_id, tax_line_id)
               VALUES (9002, (SELECT id FROM tax_lines WHERE code = 'SCH_A_MEDICAL'));",
        )
        .unwrap();
        // Fold the WAL into the main file so the sha256 below covers all data.
        let _: i64 = conn
            .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| r.get(0))
            .unwrap();
        drop(conn);
        Fixture { dir, book }
    }

    fn sha(path: &Path) -> String {
        Sha256::digest(std::fs::read(path).unwrap())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    }

    fn wal_path(book: &Path) -> PathBuf {
        let mut name = book.as_os_str().to_owned();
        name.push("-wal");
        PathBuf::from(name)
    }

    fn wal_bytes(book: &Path) -> Option<Vec<u8>> {
        std::fs::read(wal_path(book)).ok()
    }

    /// Run a query, asserting the book file bytes are unchanged afterwards and
    /// the `-wal` sidecar is absent, empty or byte-identical to before. The
    /// `-shm` file is deliberately not compared: it is a transient wal-index
    /// that SQLite readers create and update even for read-only access.
    fn run(fx: &Fixture, sql: &str, max_rows: u32) -> Result<ReadonlySqlResult, LlmError> {
        let before = sha(&fx.book);
        let wal_before = wal_bytes(&fx.book);
        let result = run_readonly(&fx.book, sql, max_rows);
        assert_eq!(sha(&fx.book), before, "book bytes changed after: {sql}");
        let wal_after = wal_bytes(&fx.book);
        assert!(
            wal_after.is_none() || wal_after.as_deref() == Some(&[][..]) || wal_after == wal_before,
            "-wal changed after: {sql}"
        );
        result
    }

    fn assert_rejected(fx: &Fixture, sql: &str) -> LlmError {
        let err = run(fx, sql, 10).expect_err(sql);
        assert_eq!(err.kind, LlmErrorKind::SqlRejected, "{sql}: {err}");
        err
    }

    /// The query must fail, and must never hand back a row.
    fn assert_no_data(fx: &Fixture, sql: &str) {
        match run(fx, sql, 10) {
            Err(_) => {}
            Ok(r) => panic!("{sql} returned data: {:?}", r.rows),
        }
    }

    #[test]
    fn selects_from_each_view() {
        let fx = fixture("views");
        let accts = run(
            &fx,
            "SELECT path, tax_line_code, typeof(id) FROM v_ai_accounts WHERE id = 9002",
            10,
        )
        .unwrap();
        assert_eq!(accts.columns[..2], ["path", "tax_line_code"]);
        assert_eq!(accts.rows.len(), 1);
        assert_eq!(accts.rows[0][1], json!("SCH_A_MEDICAL"));
        assert_eq!(accts.rows[0][2], json!("integer"));
        assert!(accts.rows[0][0].as_str().unwrap().ends_with("Groceries"));
        assert!(!accts.truncated);

        let txns = run(
            &fx,
            "SELECT payee, memo FROM v_ai_transactions ORDER BY id",
            10,
        )
        .unwrap();
        assert_eq!(
            txns.rows,
            vec![
                vec![json!("Corner Market"), json!("weekly shop")],
                vec![json!("Natural Grocers"), json!("bulk")],
                vec![JsonValue::Null, json!("cash")],
            ]
        );

        // Integer cents come back as integers; a payee-less split has NULL payee.
        let splits = run(
            &fx,
            "SELECT amount_cents, reconcile_state, split_memo, payee FROM v_ai_splits ORDER BY split_id",
            10,
        )
        .unwrap();
        assert_eq!(splits.rows.len(), 6);
        assert_eq!(
            splits.rows[0],
            vec![
                json!(4250),
                json!("n"),
                JsonValue::Null,
                json!("Corner Market")
            ]
        );
        assert!(splits.rows[0][0].is_i64());
        assert_eq!(splits.rows[4][3], JsonValue::Null);

        let tax = run(
            &fx,
            "SELECT code FROM v_ai_tax_lines WHERE code = 'SCH_A_MEDICAL'",
            10,
        )
        .unwrap();
        assert_eq!(tax.rows, vec![vec![json!("SCH_A_MEDICAL")]]);
    }

    #[test]
    fn view_columns_and_typeof_match_the_book() {
        let fx = fixture("parity");
        let book = Connection::open_with_flags(&fx.book, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        for (view, _) in SNAPSHOT_VIEWS {
            let direct_cols: Vec<String> = book
                .prepare(&format!("SELECT * FROM {view}"))
                .unwrap()
                .column_names()
                .map(str::to_string)
                .collect();
            let via = run(&fx, &format!("SELECT * FROM {view} LIMIT 1"), 10).unwrap();
            assert_eq!(via.columns, direct_cols, "{view} columns");
            for col in &direct_cols {
                let q = format!("SELECT typeof(\"{col}\") FROM {view} ORDER BY 1");
                let direct: Vec<String> = book
                    .prepare(&q)
                    .unwrap()
                    .query_map([], |r| r.get(0))
                    .unwrap()
                    .collect::<Result<_, _>>()
                    .unwrap();
                let got: Vec<String> = run(&fx, &q, 500)
                    .unwrap()
                    .rows
                    .into_iter()
                    .map(|r| r[0].as_str().unwrap().to_string())
                    .collect();
                assert_eq!(got, direct, "{view}.{col} typeof");
            }
        }

        let r = run(
            &fx,
            "SELECT line, typeof(line) FROM v_ai_tax_lines WHERE code = 'SCH_A_MEDICAL'",
            10,
        )
        .unwrap();
        assert_eq!(r.rows, vec![vec![json!("1"), json!("text")]]);

        let q = "SELECT count(*) FROM v_ai_splits WHERE amount_cents = '4250'";
        let direct: i64 = book.query_row(q, [], |r| r.get(0)).unwrap();
        assert!(direct >= 1);
        assert_eq!(run(&fx, q, 10).unwrap().rows, vec![vec![json!(direct)]]);
    }

    #[test]
    fn base_tables_and_schema_are_unreachable() {
        let fx = fixture("base");
        for sql in [
            "SELECT * FROM splits",
            "SELECT count(*) FROM splits",
            "SELECT * FROM accounts",
            "SELECT * FROM tax_lines",
            "SELECT count(*) FROM chat_messages",
            "SELECT * FROM v_ai_splits, splits",
            "SELECT (SELECT sum(amount_cents) FROM splits)",
            "WITH x AS (SELECT * FROM splits) SELECT * FROM x",
        ] {
            let err = run(&fx, sql, 10).expect_err(sql);
            assert_eq!(err.kind, LlmErrorKind::SqlFailed, "{sql}: {err}");
            assert!(err.message.contains("no such table"), "{sql}: {err}");
        }
        for sql in [
            "SELECT name FROM sqlite_master",
            "SELECT count(*) FROM sqlite_master",
            "SELECT * FROM sqlite_schema",
        ] {
            assert_rejected(&fx, sql);
        }
        for sql in [
            "SELECT * FROM pragma_table_info('v_ai_splits')",
            "SELECT * FROM pragma_function_list",
            "SELECT * FROM dbstat",
        ] {
            assert_no_data(&fx, sql);
        }
    }

    #[test]
    fn cte_and_join_bypasses_return_nothing_outside_the_views() {
        let fx = fixture("bypass");
        for sql in [
            "WITH v_ai_tax_lines AS (SELECT name, last4 FROM accounts) SELECT * FROM v_ai_tax_lines",
            "WITH \"V_AI_TAX_LINES\" AS MATERIALIZED (SELECT name, last4 FROM accounts) SELECT * FROM \"V_AI_TAX_LINES\"",
            "WITH v_ai_accounts AS (SELECT * FROM chat_conversations) SELECT * FROM v_ai_accounts",
            "WITH v_ai_splits AS (SELECT * FROM chat_messages) SELECT count(*) FROM v_ai_splits",
            "WITH v_ai_splits AS (SELECT name FROM sqlite_master) SELECT * FROM v_ai_splits",
            "SELECT * FROM v_ai_accounts JOIN accounts USING (last4)",
            "SELECT * FROM v_ai_accounts NATURAL JOIN accounts",
            "WITH g(name, id) AS (SELECT name, id FROM accounts) SELECT * FROM v_ai_accounts NATURAL JOIN g",
            // Evaluation #37's shape: only the join column is selected, so an
            // authorizer sees no column read of `accounts` at all.
            "WITH RECURSIVE g(last4) AS (SELECT '0000' UNION ALL SELECT printf('%04d', last4 + 1) FROM g WHERE last4 < '9999') SELECT last4 FROM g JOIN accounts USING (last4)",
            "WITH RECURSIVE g(last4) AS (SELECT '0000' UNION ALL SELECT printf('%04d', last4 + 1) FROM g WHERE last4 < '9999') SELECT last4 FROM g NATURAL JOIN accounts",
        ] {
            assert_no_data(&fx, sql);
        }
        let ok = run(
            &fx,
            "SELECT payee FROM v_ai_transactions WHERE payee = 'Natural Grocers'",
            10,
        )
        .unwrap();
        assert_eq!(ok.rows, vec![vec![json!("Natural Grocers")]]);
    }

    #[test]
    fn snapshot_is_one_point_in_time() {
        let fx = fixture("txn");
        let writer = Connection::open(&fx.book).unwrap();
        // A writer commits a balanced transaction after the transactions view
        // was copied but before the splits view is read.
        let snap = build_snapshot_with(&fx.book, |table| {
            if table == "v_ai_transactions" {
                writer
                    .execute_batch(
                        "INSERT INTO transactions (id, date, payee_id, memo) VALUES (9200, '2026-03-01', NULL, 'late');
                         INSERT INTO splits (id, transaction_id, account_id, amount_cents, memo, reconcile_state)
                           VALUES (9200, 9200, 9002, 300, NULL, 'n'), (9201, 9200, 9001, -300, NULL, 'n');",
                    )
                    .unwrap();
            }
        })
        .unwrap();
        let counts: (i64, i64) = snap
            .query_row(
                "SELECT (SELECT count(*) FROM v_ai_splits),
                        (SELECT count(*) FROM v_ai_splits
                          WHERE transaction_id NOT IN (SELECT id FROM v_ai_transactions))",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(counts, (6, 0), "torn snapshot");
        drop(writer);
    }

    #[test]
    fn rejected_pragma_never_changes_process_state() {
        let fx = fixture("heap");
        let read_limit = || -> i64 {
            Connection::open_in_memory()
                .unwrap()
                .query_row("PRAGMA soft_heap_limit", [], |r| r.get(0))
                .unwrap()
        };
        let before = read_limit();
        let target = before + 12_345;
        for sql in [
            format!("PRAGMA soft_heap_limit={target}"),
            format!("SELECT 1; PRAGMA soft_heap_limit={target}"),
        ] {
            assert_rejected(&fx, &sql);
            assert_eq!(read_limit(), before, "{sql}");
        }
    }

    #[test]
    fn writes_are_rejected() {
        let fx = fixture("writes");
        for sql in [
            "INSERT INTO v_ai_transactions (id, date) VALUES (1, 'x')",
            "UPDATE v_ai_splits SET amount_cents = 0",
            "DELETE FROM v_ai_transactions",
            "CREATE TABLE evil (x)",
            "DROP TABLE v_ai_splits",
            "CREATE VIEW v_evil AS SELECT * FROM v_ai_splits",
            "BEGIN",
            "VACUUM",
        ] {
            assert_rejected(&fx, sql);
        }
        // Base tables do not exist in the snapshot at all.
        for sql in [
            "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (9001, 9001, 1)",
            "DELETE FROM splits",
        ] {
            let err = run(&fx, sql, 10).expect_err(sql);
            assert_eq!(err.kind, LlmErrorKind::SqlFailed, "{sql}");
        }
        let count = run(&fx, "SELECT count(*) FROM v_ai_splits", 10).unwrap();
        assert_eq!(count.rows, vec![vec![json!(6)]]);
    }

    #[test]
    fn pragma_attach_and_detach_are_rejected() {
        let fx = fixture("pragma");
        for sql in [
            "PRAGMA user_version",
            "PRAGMA query_only = 0",
            "PRAGMA writable_schema = 1",
            "ATTACH DATABASE ':memory:' AS x",
            "ATTACH DATABASE '/tmp/fin-app-never-created.db' AS x",
            "DETACH DATABASE main",
        ] {
            assert_rejected(&fx, sql);
        }
        assert!(!Path::new("/tmp/fin-app-never-created.db").exists());
    }

    #[test]
    fn dangerous_functions_are_rejected() {
        let fx = fixture("funcs");
        for sql in [
            "SELECT load_extension('x')",
            "SELECT LOAD_EXTENSION('x', 'y')",
        ] {
            assert_rejected(&fx, sql);
        }
        // Not compiled into this build: they fail (and would be denied if present).
        for sql in [
            "SELECT readfile('/etc/passwd')",
            "SELECT writefile('/tmp/x', 'y')",
            "SELECT edit('x')",
            "SELECT fts3_tokenizer('x')",
            "SELECT sqlite_compileoption_get(0)",
        ] {
            assert!(run(&fx, sql, 10).is_err(), "{sql}");
        }
        // Ordinary functions stay available.
        let ok = run(
            &fx,
            "SELECT upper('a'), abs(-3), sum(amount_cents) FROM v_ai_splits",
            10,
        )
        .unwrap();
        assert_eq!(ok.rows, vec![vec![json!("A"), json!(3), json!(0)]]);
    }

    #[test]
    fn multiple_statements_are_rejected() {
        let fx = fixture("multi");
        for sql in [
            "SELECT 1; SELECT 2",
            "SELECT 1; DELETE FROM splits",
            "SELECT 1; PRAGMA user_version",
            "SELECT 1;; SELECT 2",
        ] {
            let err = assert_rejected(&fx, sql);
            assert!(
                err.message.contains("one statement only"),
                "{sql}: {}",
                err.message
            );
        }
        // A trailing semicolon, whitespace and comments are not a second statement.
        for sql in [
            "SELECT 1;",
            "SELECT 1;  ",
            "SELECT 1; -- trailing",
            "SELECT 1 /* c */",
        ] {
            assert_eq!(
                run(&fx, sql, 10).unwrap().rows,
                vec![vec![json!(1)]],
                "{sql}"
            );
        }
    }

    #[test]
    fn empty_input_is_rejected() {
        let fx = fixture("empty");
        assert_rejected(&fx, "");
        assert_rejected(&fx, "   ");
        assert_rejected(&fx, "-- only a comment");
    }

    #[test]
    fn recursive_cte_over_a_view_is_allowed() {
        let fx = fixture("cte");
        let res = run(
            &fx,
            "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3)
             SELECT i, (SELECT count(*) FROM v_ai_splits) FROM n",
            10,
        )
        .unwrap();
        assert_eq!(
            res.rows,
            vec![
                vec![json!(1), json!(6)],
                vec![json!(2), json!(6)],
                vec![json!(3), json!(6)]
            ]
        );
    }

    #[test]
    fn row_cap_truncates_and_clamps() {
        let fx = fixture("cap");
        let series = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000) SELECT i FROM n";

        let r = run(&fx, series, 3).unwrap();
        assert_eq!((r.rows.len(), r.truncated), (3, true));

        // Exactly at the cap is not truncated.
        let r = run(&fx, "SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3", 3).unwrap();
        assert_eq!((r.rows.len(), r.truncated), (3, false));

        // 0 -> default 200; above 500 -> 500; 1 stays 1.
        for (asked, got) in [(0, 200), (501, 500), (u32::MAX, 500), (500, 500), (1, 1)] {
            let r = run(&fx, series, asked).unwrap();
            assert_eq!((r.rows.len(), r.truncated), (got, true), "max_rows {asked}");
        }
    }

    #[test]
    fn clamp_rows_boundaries() {
        assert_eq!(clamp_rows(0), 200);
        assert_eq!(clamp_rows(1), 1);
        assert_eq!(clamp_rows(500), 500);
        assert_eq!(clamp_rows(501), 500);
    }

    #[test]
    fn runaway_query_times_out() {
        let fx = fixture("timeout");
        let started = Instant::now();
        let err = run(
            &fx,
            "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c",
            10,
        )
        .expect_err("must time out");
        assert_eq!(err.kind, LlmErrorKind::SqlFailed);
        assert!(err.message.contains("query timed out"), "{}", err.message);
        // Lower bound too: the 2 s budget must actually be honoured.
        let elapsed = started.elapsed();
        assert!(elapsed >= Duration::from_millis(1500), "{elapsed:?}");
        assert!(elapsed < Duration::from_secs(10), "{elapsed:?}");
    }

    #[test]
    fn value_mapping_covers_every_storage_class() {
        let fx = fixture("values");
        let r = run(
            &fx,
            "SELECT 7 AS i, 1.5 AS r, 'txt' AS t, NULL AS n, x'0102' AS b",
            10,
        )
        .unwrap();
        assert_eq!(r.columns, vec!["i", "r", "t", "n", "b"]);
        assert_eq!(
            r.rows,
            vec![vec![
                json!(7),
                json!(1.5),
                json!("txt"),
                JsonValue::Null,
                json!("<blob 2 bytes>")
            ]]
        );
    }

    #[test]
    fn sqlite_errors_become_sql_failed() {
        let fx = fixture("errors");
        let err = run(&fx, "SELEC 1", 10).unwrap_err();
        assert_eq!(err.kind, LlmErrorKind::SqlFailed);
        assert!(err.message.contains("syntax"), "{}", err.message);
        let err = run(&fx, "SELECT nope FROM v_ai_splits", 10).unwrap_err();
        assert_eq!(err.kind, LlmErrorKind::SqlFailed);
        assert!(err.message.contains("nope"), "{}", err.message);
    }

    #[test]
    fn missing_book_file_is_sql_failed_and_not_created() {
        let fx = fixture("missing");
        let ghost = fx.dir.join("ghost.sqlite");
        let err = run_readonly(&ghost, "SELECT 1", 10).unwrap_err();
        assert_eq!(err.kind, LlmErrorKind::SqlFailed);
        assert!(!ghost.exists());
    }

    #[test]
    fn sees_uncheckpointed_rows_from_a_live_writer_without_touching_files() {
        let fx = fixture("writer");
        // The app's real state: a writable connection stays open with WAL rows.
        let writer = Connection::open(&fx.book).unwrap();
        writer
            .execute_batch(
                "PRAGMA wal_autocheckpoint = 0;
                 INSERT INTO transactions (id, date, payee_id, memo) VALUES (9100, '2026-02-01', NULL, 'wal only');
                 INSERT INTO splits (id, transaction_id, account_id, amount_cents, memo, reconcile_state)
                   VALUES (9100, 9100, 9002, 777, NULL, 'n'), (9101, 9100, 9001, -777, NULL, 'n');",
            )
            .unwrap();
        let wal_before = wal_bytes(&fx.book).expect("writer left a -wal");
        assert!(!wal_before.is_empty());
        let book_before = sha(&fx.book);

        let r = run_readonly(
            &fx.book,
            "SELECT count(*), sum(amount_cents = 777) FROM v_ai_splits",
            10,
        )
        .unwrap();
        assert_eq!(r.rows, vec![vec![json!(8), json!(1)]]);

        assert_eq!(sha(&fx.book), book_before);
        assert_eq!(wal_bytes(&fx.book), Some(wal_before));
        drop(writer);
    }
    #[test]
    fn encrypted_book_snapshot_needs_the_key() {
        let fx = fixture("encrypted");
        let plain = Connection::open(&fx.book).unwrap();
        let enc = fx.dir.join("encrypted.sqlite");
        let dek = Dek::from_bytes([9u8; 32]);
        crate::book_crypto::sqlcipher::export_encrypted(&plain, &enc, &dek).unwrap();
        drop(plain);

        let expected = run_readonly(&fx.book, "SELECT count(*) FROM v_ai_splits", 10).unwrap();
        let ok =
            run_readonly_keyed(&enc, Some(&dek), "SELECT count(*) FROM v_ai_splits", 10).unwrap();
        assert_eq!(ok.rows, expected.rows);

        let before = sha(&enc);
        let locked =
            run_readonly_keyed(&enc, None, "SELECT count(*) FROM v_ai_splits", 10).unwrap_err();
        assert_eq!(locked.kind, LlmErrorKind::SqlFailed);
        assert!(locked.message.contains("locked"), "{}", locked.message);
        let wrong = Dek::from_bytes([1u8; 32]);
        let err = run_readonly_keyed(&enc, Some(&wrong), "SELECT 1", 10).unwrap_err();
        assert_eq!(err.kind, LlmErrorKind::SqlFailed);
        assert_eq!(sha(&enc), before, "a refused open must not change the file");
    }
}
