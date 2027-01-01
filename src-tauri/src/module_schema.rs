//! Per-module schema: each installable module owns its tables, tracked by one
//! row per module in `module_schema (module_id, version)`.
//!
//! A new book starts from `migrations/baseline/core.sql` (core tables only);
//! each module's schema is applied on request ([`apply_module`]) and kept up to
//! date on every open ([`modules_to_apply_on_open`]). Books upgraded through the
//! legacy migrations 0001-0051 already hold every module's tables, so migration
//! 0047 records every module as applied.

use rusqlite::Connection;
use serde::Serialize;
use tauri::State;

use crate::db::{foreign_key_violations, user_version, BackendError, OpenBookState};

/// Core schema of a new book (user_version = latest migration version).
pub(crate) const CORE_BASELINE: &str = include_str!("../migrations/baseline/core.sql");

/// One module's ordered schema migrations: `(module version after applying, SQL)`.
pub(crate) type ModuleMigrations = &'static [(i64, &'static str)];
/// Every module: `(module id, migrations)`; the module id is the app id used in
/// `book_settings` keys.
pub(crate) type Registry = &'static [(&'static str, ModuleMigrations)];

const BUSINESS: ModuleMigrations = &[
    (
        1,
        include_str!("../migrations/modules/business/0001_baseline.sql"),
    ),
    (
        2,
        include_str!("../migrations/modules/business/0002_document_emailed.sql"),
    ),
    (
        3,
        include_str!("../migrations/modules/business/0003_narrow_legacy_emailed.sql"),
    ),
    (
        4,
        include_str!("../migrations/modules/business/0004_recurring_anchor_pause.sql"),
    ),
];
const INVESTMENTS: ModuleMigrations = &[
    (
        1,
        include_str!("../migrations/modules/investments/0001_baseline.sql"),
    ),
    (
        2,
        include_str!("../migrations/modules/investments/0002_investment_imports.sql"),
    ),
    (
        3,
        include_str!("../migrations/modules/investments/0003_hsa_2027_catch_up.sql"),
    ),
];
const DATA_BROKERS: ModuleMigrations = &[
    (
        1,
        include_str!("../migrations/modules/data-brokers/0001_baseline.sql"),
    ),
    (
        2,
        include_str!("../migrations/modules/data-brokers/0002_letter_templates.sql"),
    ),
    (
        3,
        include_str!("../migrations/modules/data-brokers/0003_reply_folder_conversation.sql"),
    ),
];

pub(crate) const REGISTRY: Registry = &[
    ("business", BUSINESS),
    ("investments", INVESTMENTS),
    ("data-brokers", DATA_BROKERS),
];

#[cfg(test)]
thread_local! {
    static TEST_REGISTRY: std::cell::Cell<Option<Registry>> = const { std::cell::Cell::new(None) };
}

/// The registry in force: the real one, or (tests only) a per-thread override.
pub(crate) fn registry() -> Registry {
    #[cfg(test)]
    if let Some(injected) = TEST_REGISTRY.with(std::cell::Cell::get) {
        return injected;
    }
    REGISTRY
}

#[cfg(test)]
pub(crate) fn set_test_registry(registry: Option<Registry>) {
    TEST_REGISTRY.with(|cell| cell.set(registry));
}

fn latest_version(migrations: ModuleMigrations) -> i64 {
    migrations.last().map_or(0, |(version, _)| *version)
}

fn lookup(registry: Registry, module_id: &str) -> Option<ModuleMigrations> {
    registry
        .iter()
        .find(|(id, _)| *id == module_id)
        .map(|(_, migrations)| *migrations)
}

fn table_exists(conn: &Connection, name: &str) -> Result<bool, BackendError> {
    Ok(conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
        [name],
        |row| row.get(0),
    )?)
}

/// The recorded `(module_id, version)` rows (empty when the table is absent).
pub(crate) fn recorded_versions(conn: &Connection) -> Result<Vec<(String, i64)>, BackendError> {
    if !table_exists(conn, "module_schema")? {
        return Ok(Vec::new());
    }
    let mut stmt =
        conn.prepare("SELECT module_id, version FROM module_schema ORDER BY module_id")?;
    let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

/// True when any `module_schema` row names a module this build does not know,
/// or a version above this build's latest for that module.
pub(crate) fn has_newer_module_rows(
    conn: &Connection,
    registry: Registry,
) -> Result<bool, BackendError> {
    for (id, version) in recorded_versions(conn)? {
        match lookup(registry, &id) {
            None => return Ok(true),
            Some(migrations) if version > latest_version(migrations) => return Ok(true),
            Some(_) => {}
        }
    }
    Ok(false)
}

fn recorded_version(conn: &Connection, module_id: &str) -> Result<i64, BackendError> {
    Ok(recorded_versions(conn)?
        .into_iter()
        .find(|(id, _)| id == module_id)
        .map_or(0, |(_, version)| version))
}

/// Whether applying `module_id` would change the book (unknown id is an error).
pub(crate) fn is_pending(
    conn: &Connection,
    module_id: &str,
    registry: Registry,
) -> Result<bool, BackendError> {
    let migrations = lookup(registry, module_id)
        .ok_or_else(|| BackendError::Sqlite(format!("unknown module: {module_id}")))?;
    Ok(recorded_version(conn, module_id)? < latest_version(migrations))
}

/// Apply the module's baseline (if missing) and every pending version in one
/// transaction, then record the module's version. FK discipline matches the core
/// migrations. Returns false (and writes nothing) when already at the latest.
pub(crate) fn apply_module(
    conn: &mut Connection,
    module_id: &str,
    registry: Registry,
) -> Result<bool, BackendError> {
    if !is_pending(conn, module_id, registry)? {
        return Ok(false);
    }
    let migrations = lookup(registry, module_id).expect("checked by is_pending");
    let current = recorded_version(conn, module_id)?;
    conn.pragma_update(None, "foreign_keys", "OFF")?;
    let applied = apply_versions(conn, module_id, migrations, current);
    let restored = conn.pragma_update(None, "foreign_keys", "ON");
    applied?;
    restored?;
    Ok(true)
}

fn apply_versions(
    conn: &mut Connection,
    module_id: &str,
    migrations: ModuleMigrations,
    current: i64,
) -> Result<(), BackendError> {
    let tx = conn.transaction()?;
    for (version, sql) in migrations.iter().filter(|(v, _)| *v > current) {
        tx.execute_batch(sql).map_err(|e| {
            BackendError::Sqlite(format!(
                "module {module_id} migration {version} failed: {e}"
            ))
        })?;
    }
    let violations = foreign_key_violations(&tx)?;
    if !violations.is_empty() {
        return Err(BackendError::Sqlite(format!(
            "module {module_id} left foreign key violations: {}",
            violations.join(", ")
        )));
    }
    tx.execute(
        "INSERT INTO module_schema (module_id, version) VALUES (?1, ?2)
         ON CONFLICT(module_id) DO UPDATE SET version = excluded.version",
        rusqlite::params![module_id, latest_version(migrations)],
    )?;
    tx.commit()?;
    Ok(())
}

/// Apply the core baseline to an empty book and set `user_version`.
pub(crate) fn apply_core_baseline(conn: &mut Connection, version: i64) -> Result<(), BackendError> {
    conn.pragma_update(None, "foreign_keys", "OFF")?;
    let applied = (|| -> Result<(), BackendError> {
        let tx = conn.transaction()?;
        tx.execute_batch(CORE_BASELINE)
            .map_err(|e| BackendError::Sqlite(format!("core baseline failed: {e}")))?;
        let violations = foreign_key_violations(&tx)?;
        if !violations.is_empty() {
            return Err(BackendError::Sqlite(format!(
                "core baseline left foreign key violations: {}",
                violations.join(", ")
            )));
        }
        tx.pragma_update(None, "user_version", version)?;
        tx.commit()?;
        Ok(())
    })();
    let restored = conn.pragma_update(None, "foreign_keys", "ON");
    applied?;
    restored?;
    Ok(())
}

/// `book_settings` value of `key` decoded as a JSON boolean, if it is one.
fn stored_bool(conn: &Connection, key: &str) -> Result<Option<bool>, BackendError> {
    if !table_exists(conn, "book_settings")? {
        return Ok(None);
    }
    let text: Option<String> = conn
        .query_row(
            "SELECT value FROM book_settings WHERE key = ?1",
            [key],
            |row| row.get(0),
        )
        .map(Some)
        .or_else(|e| match e {
            rusqlite::Error::QueryReturnedNoRows => Ok(None),
            other => Err(other),
        })?;
    Ok(text.and_then(|t| serde_json::from_str::<bool>(&t).ok()))
}

/// Same rule as `isModuleRemoved` in `src/core/module-install.ts`.
fn is_removed(conn: &Connection, module_id: &str) -> Result<bool, BackendError> {
    if let Some(installed) = stored_bool(conn, &format!("modules.{module_id}.installed"))? {
        return Ok(!installed);
    }
    Ok(stored_bool(conn, &format!("modules.{module_id}.off"))? == Some(true))
}

/// Modules whose schema must be applied on open: every module with a recorded
/// row that is behind and not removed, plus every module the user explicitly
/// installed that has no row.
pub(crate) fn modules_to_apply_on_open(
    conn: &Connection,
    registry: Registry,
) -> Result<Vec<&'static str>, BackendError> {
    if user_version(conn)? == 0 || !table_exists(conn, "module_schema")? {
        return Ok(Vec::new());
    }
    if has_newer_module_rows(conn, registry)? {
        return Ok(Vec::new());
    }
    let recorded = recorded_versions(conn)?;
    let mut out = Vec::new();
    for (id, migrations) in registry {
        let row = recorded.iter().find(|(rid, _)| rid == id);
        let wanted = match row {
            Some((_, version)) => *version < latest_version(migrations) && !is_removed(conn, id)?,
            None => stored_bool(conn, &format!("modules.{id}.installed"))? == Some(true),
        };
        if wanted {
            out.push(*id);
        }
    }
    Ok(out)
}

/// One module's schema state in the open book.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleStatus {
    pub module_id: String,
    /// The recorded version; `None` when the module is not installed in this book.
    pub applied: Option<i64>,
    /// The newest version this build knows.
    pub latest: i64,
}

/// The state of every module of `registry` in `conn`, in registry order.
pub(crate) fn module_status(
    conn: &Connection,
    registry: Registry,
) -> Result<Vec<ModuleStatus>, BackendError> {
    let recorded = recorded_versions(conn)?;
    Ok(registry
        .iter()
        .map(|(id, migrations)| ModuleStatus {
            module_id: (*id).to_string(),
            applied: recorded.iter().find(|(r, _)| r == id).map(|(_, v)| *v),
            latest: latest_version(migrations),
        })
        .collect())
}

/// Which modules the open book has installed and at which version (read-only).
#[tauri::command(async)]
pub fn module_schema_status(
    state: State<'_, OpenBookState>,
) -> Result<Vec<ModuleStatus>, BackendError> {
    crate::db::with_conn(&state, |conn| module_status(conn, registry()))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::db::{
        apply_migrations, apply_module_schema_impl, book_kind, close_book, db_execute_impl,
        latest_migration_version, open_book_impl, open_book_with, set_read_only, with_conn,
        OpenBookState, MIGRATIONS, NEWER_BOOK_REASON,
    };
    use crate::shared_types::{BookKind, BookOptions};
    use serde_json::json;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct TempBook {
        root: PathBuf,
        path: PathBuf,
    }

    impl TempBook {
        fn new(label: &str) -> Self {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let root = std::env::temp_dir().join(format!(
                "fin-app-modschema-{label}-{nanos}-{}",
                std::process::id()
            ));
            let path = root.join("book.db");
            Self { root, path }
        }
        fn path_str(&self) -> String {
            self.path.display().to_string()
        }
    }

    impl Drop for TempBook {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    /// Clears the injected registry even when a test fails.
    struct RegistryGuard;
    impl RegistryGuard {
        fn inject(registry: Registry) -> Self {
            set_test_registry(Some(registry));
            RegistryGuard
        }
    }
    impl Drop for RegistryGuard {
        fn drop(&mut self) {
            set_test_registry(None);
        }
    }

    /// Tables a module baseline creates (parsed from its `CREATE TABLE` lines).
    fn tables_of(sql: &str) -> Vec<String> {
        sql.lines()
            .filter_map(|line| line.strip_prefix("CREATE TABLE "))
            .map(|rest| {
                rest.split([' ', '('])
                    .next()
                    .unwrap()
                    .trim_matches('"')
                    .to_string()
            })
            .collect()
    }

    fn module_tables() -> Vec<String> {
        REGISTRY
            .iter()
            .flat_map(|(_, migrations)| migrations.iter().flat_map(|(_, sql)| tables_of(sql)))
            .collect()
    }

    fn table_names(conn: &Connection) -> Vec<String> {
        let mut stmt = conn
            .prepare(
                "SELECT name FROM sqlite_master
                 WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
            )
            .unwrap();
        stmt.query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    }

    fn legacy_conn() -> Connection {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        apply_migrations(&mut conn, MIGRATIONS).unwrap();
        conn
    }

    /// Every table of a legacy (1-51) book except the module-owned ones, sorted.
    /// FTS shadow tables and `module_schema` are core.
    pub(crate) fn core_tables() -> Vec<String> {
        let owned = module_tables();
        table_names(&legacy_conn())
            .into_iter()
            .filter(|t| !owned.contains(t))
            .collect()
    }

    fn new_style_conn(modules: &[&str]) -> Connection {
        let mut conn = Connection::open_in_memory().unwrap();
        apply_core_baseline(&mut conn, latest_migration_version()).unwrap();
        for id in modules {
            assert!(apply_module(&mut conn, id, REGISTRY).unwrap());
        }
        conn
    }

    fn master(conn: &Connection) -> Vec<(String, String, String, Option<String>)> {
        let mut stmt = conn
            .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name")
            .unwrap();
        stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    }

    /// Every table's rows as sorted `quote()`d text lines.
    fn contents(conn: &Connection) -> Vec<(String, Vec<String>)> {
        let mut names = table_names(conn);
        names.push("sqlite_sequence".to_string());
        let mut out = Vec::new();
        for name in names {
            let exists: bool = conn
                .query_row(
                    "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE name = ?1)",
                    [&name],
                    |r| r.get(0),
                )
                .unwrap();
            if !exists {
                continue;
            }
            let cols: Vec<String> = conn
                .prepare(&format!("PRAGMA table_info(\"{name}\")"))
                .unwrap()
                .query_map([], |r| r.get::<_, String>(1))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            let expr = cols
                .iter()
                .map(|c| format!("quote(\"{c}\")"))
                .collect::<Vec<_>>()
                .join(" || '|' || ");
            let mut rows: Vec<String> = conn
                .prepare(&format!("SELECT {expr} FROM \"{name}\""))
                .unwrap()
                .query_map([], |r| r.get(0))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            rows.sort();
            out.push((name, rows));
        }
        out
    }

    fn assert_clean(conn: &Connection) {
        assert!(foreign_key_violations(conn).unwrap().is_empty());
        let ok: String = conn
            .query_row("PRAGMA integrity_check", [], |r| r.get(0))
            .unwrap();
        assert_eq!(ok, "ok");
    }

    fn module_rows(conn: &Connection) -> Vec<(String, i64)> {
        recorded_versions(conn).unwrap()
    }

    #[test]
    fn legacy_and_new_paths_produce_the_same_schema_and_rows() {
        let mut legacy = legacy_conn();
        // The legacy chain records every module at version 1; catch the modules up
        // like an open.
        assert!(apply_module(&mut legacy, "business", REGISTRY).unwrap());
        assert!(apply_module(&mut legacy, "data-brokers", REGISTRY).unwrap());
        assert!(apply_module(&mut legacy, "investments", REGISTRY).unwrap());
        let fresh = new_style_conn(&["business", "investments", "data-brokers"]);
        assert_eq!(master(&legacy), master(&fresh));
        assert_eq!(contents(&legacy), contents(&fresh));
        assert!(
            contents(&fresh)
                .iter()
                .any(|(t, rows)| t == "contribution_limits" && rows.len() == 39),
            "the investments seed rows travel with the module baseline"
        );
        assert_eq!(user_version(&fresh).unwrap(), 51);
    }

    #[test]
    fn baselines_cover_the_module_ownership_lists() {
        let tables = module_tables();
        for expected in ["invoices", "lots", "privacy_letters", "customer_1099"] {
            assert!(tables.contains(&expected.to_string()), "{expected}");
        }
        for core in ["businesses", "commodities", "prices", "accounts"] {
            assert!(!tables.contains(&core.to_string()), "{core} stays core");
        }
    }

    #[test]
    fn new_book_is_core_only_at_version_50() {
        let book = TempBook::new("new");
        let state = OpenBookState::new();
        open_book_impl(&state, &book.path_str()).unwrap();
        with_conn(&state, |conn| {
            assert_eq!(user_version(conn).unwrap(), 51);
            let tables = table_names(conn);
            for owned in module_tables() {
                assert!(!tables.contains(&owned), "{owned} must not exist");
            }
            assert_eq!(tables, core_tables());
            assert!(module_rows(conn).is_empty());
            assert_clean(conn);
            Ok(())
        })
        .unwrap();
    }

    fn upgrade_from(version: usize, label: &str) {
        let book = TempBook::new(label);
        std::fs::create_dir_all(&book.root).unwrap();
        {
            let mut conn = Connection::open(&book.path).unwrap();
            conn.pragma_update(None, "foreign_keys", "ON").unwrap();
            apply_migrations(&mut conn, &MIGRATIONS[..version]).unwrap();
            conn.execute("INSERT INTO payees (name) VALUES ('Sample Payee')", [])
                .unwrap();
        }
        let state = OpenBookState::new();
        open_book_impl(&state, &book.path_str()).unwrap();
        with_conn(&state, |conn| {
            assert_eq!(user_version(conn).unwrap(), 51);
            assert_eq!(
                module_rows(conn),
                vec![
                    ("business".to_string(), 4),
                    ("data-brokers".to_string(), 3),
                    ("investments".to_string(), 3)
                ]
            );
            let payees: i64 = conn
                .query_row("SELECT COUNT(*) FROM payees", [], |r| r.get(0))
                .unwrap();
            assert_eq!(payees, 1, "rows are preserved");
            assert_clean(conn);
            Ok(())
        })
        .unwrap();
    }

    /// A v47 core book whose data-brokers module sits at schema v2 upgrades on open to core 50 and
    /// data-brokers v3, keeping its rows and taking exactly one safety backup first.
    #[test]
    fn upgrade_from_v47_with_data_brokers_v2_reaches_50_and_v3_with_one_backup() {
        let book = TempBook::new("up47brokers");
        std::fs::create_dir_all(&book.root).unwrap();
        {
            let mut conn = Connection::open(&book.path).unwrap();
            conn.pragma_update(None, "foreign_keys", "ON").unwrap();
            apply_migrations(&mut conn, &MIGRATIONS[..47]).unwrap();
            assert_eq!(user_version(&conn).unwrap(), 47);
            // The legacy chain records data-brokers at v1; bring it to v2 like an installed book.
            conn.execute_batch(include_str!(
                "../migrations/modules/data-brokers/0002_letter_templates.sql"
            ))
            .unwrap();
            conn.execute(
                "UPDATE module_schema SET version = 2 WHERE module_id = 'data-brokers'",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO privacy_members (full_name, consent) VALUES ('Sample Member', 'self')",
                [],
            )
            .unwrap();
        }
        assert!(backups_of(&book).is_empty());

        let state = OpenBookState::new();
        open_book_impl(&state, &book.path_str()).unwrap();
        with_conn(&state, |conn| {
            assert_eq!(user_version(conn).unwrap(), 51);
            assert_eq!(recorded_version(conn, "data-brokers").unwrap(), 3);
            let members: i64 = conn
                .query_row("SELECT COUNT(*) FROM privacy_members", [], |r| r.get(0))
                .unwrap();
            assert_eq!(members, 1, "rows are preserved");
            assert_clean(conn);
            Ok(())
        })
        .unwrap();

        let backups = backups_of(&book);
        assert_eq!(backups.len(), 1, "exactly one safety backup");
        let copy = Connection::open(&backups[0]).unwrap();
        assert_eq!(
            user_version(&copy).unwrap(),
            47,
            "the backup predates the upgrade"
        );
        assert_eq!(recorded_version(&copy, "data-brokers").unwrap(), 2);
    }

    #[test]
    fn upgrade_from_46_marks_every_module_applied() {
        upgrade_from(46, "up46");
    }

    #[test]
    fn upgrade_from_24_marks_every_module_applied() {
        upgrade_from(24, "up24");
    }

    fn new_book_state(label: &str) -> (TempBook, OpenBookState) {
        let book = TempBook::new(label);
        let state = OpenBookState::new();
        open_book_impl(&state, &book.path_str()).unwrap();
        (book, state)
    }

    #[test]
    fn apply_creates_exactly_that_module_then_is_a_no_op() {
        let (_book, state) = new_book_state("apply");
        apply_module_schema_impl(&state, "investments").unwrap();
        let expected = {
            let mut t: Vec<String> = core_tables();
            t.extend(tables_of(INVESTMENTS[0].1));
            t.extend(tables_of(INVESTMENTS[1].1));
            t.sort();
            t
        };
        with_conn(&state, |conn| {
            assert_eq!(table_names(conn), expected);
            assert_eq!(module_rows(conn), vec![("investments".to_string(), 3)]);
            assert_clean(conn);
            Ok(())
        })
        .unwrap();
        apply_module_schema_impl(&state, "investments").unwrap();
        with_conn(&state, |conn| {
            assert_eq!(table_names(conn), expected);
            Ok(())
        })
        .unwrap();
        assert!(apply_module_schema_impl(&state, "no-such-module").is_err());
    }

    #[test]
    fn apply_is_refused_on_a_read_only_book_and_changes_nothing() {
        let (_book, state) = new_book_state("ro");
        set_read_only(&state, Some("test".into())).unwrap();
        let err = apply_module_schema_impl(&state, "business").unwrap_err();
        assert_eq!(
            err.to_string(),
            "This book is read-only, so the module can't be installed."
        );
        with_conn(&state, |conn| {
            assert!(module_rows(conn).is_empty());
            assert!(!table_names(conn).contains(&"invoices".to_string()));
            Ok(())
        })
        .unwrap();
    }

    fn backups_of(book: &TempBook) -> Vec<PathBuf> {
        let dir = crate::backup::backups_dir_for_book(&book.path);
        let mut out: Vec<PathBuf> = std::fs::read_dir(dir)
            .map(|rd| rd.map(|e| e.unwrap().path()).collect())
            .unwrap_or_default();
        out.retain(|p| {
            let n = p.file_name().unwrap().to_string_lossy().into_owned();
            !n.ends_with("-wal") && !n.ends_with("-shm") && !n.ends_with(".header")
        });
        out
    }

    #[test]
    fn apply_on_a_book_with_data_takes_a_safety_backup_first() {
        let (book, state) = new_book_state("applybackup");
        assert!(backups_of(&book).is_empty());
        db_execute_impl(
            &state,
            "INSERT INTO payees (name) VALUES (?)",
            &[json!("Sample Payee")],
        )
        .unwrap();
        apply_module_schema_impl(&state, "business").unwrap();
        let backups = backups_of(&book);
        assert_eq!(backups.len(), 1);
        let copy = Connection::open(&backups[0]).unwrap();
        assert!(
            recorded_versions(&copy).unwrap().is_empty(),
            "predates the apply"
        );
    }

    const V2_BUSINESS: ModuleMigrations = &[
        (
            1,
            include_str!("../migrations/modules/business/0001_baseline.sql"),
        ),
        (
            2,
            include_str!("../migrations/modules/business/0002_document_emailed.sql"),
        ),
        (
            3,
            include_str!("../migrations/modules/business/0003_narrow_legacy_emailed.sql"),
        ),
        (
            4,
            include_str!("../migrations/modules/business/0004_recurring_anchor_pause.sql"),
        ),
        (5, "CREATE TABLE test_business_v5 (id INTEGER PRIMARY KEY);"),
    ];
    const V2_INVESTMENTS: ModuleMigrations = &[
        (
            1,
            include_str!("../migrations/modules/investments/0001_baseline.sql"),
        ),
        (
            2,
            include_str!("../migrations/modules/investments/0002_investment_imports.sql"),
        ),
        (
            3,
            include_str!("../migrations/modules/investments/0003_hsa_2027_catch_up.sql"),
        ),
        (
            4,
            "CREATE TABLE test_investments_v2 (id INTEGER PRIMARY KEY);",
        ),
    ];
    const V2_REGISTRY: Registry = &[
        ("business", V2_BUSINESS),
        ("investments", V2_INVESTMENTS),
        ("data-brokers", DATA_BROKERS),
    ];

    fn has_table(state: &OpenBookState, name: &str) -> bool {
        with_conn(state, |conn| {
            Ok(table_names(conn).contains(&name.to_string()))
        })
        .unwrap()
    }

    fn version_of(state: &OpenBookState, id: &str) -> i64 {
        with_conn(state, |conn| recorded_version(conn, id)).unwrap()
    }

    const V2_DATA_BROKERS: ModuleMigrations = &[
        (
            1,
            include_str!("../migrations/modules/data-brokers/0001_baseline.sql"),
        ),
        (
            2,
            include_str!("../migrations/modules/data-brokers/0002_letter_templates.sql"),
        ),
        (
            3,
            include_str!("../migrations/modules/data-brokers/0003_reply_folder_conversation.sql"),
        ),
        (4, "CREATE TABLE test_brokers_v2 (id INTEGER PRIMARY KEY);"),
    ];
    const V2_BROKERS_REGISTRY: Registry = &[
        ("business", BUSINESS),
        ("investments", INVESTMENTS),
        ("data-brokers", V2_DATA_BROKERS),
    ];

    /// A book whose only user data lives in a module table.
    fn module_only_data_book(label: &str) -> TempBook {
        let book = TempBook::new(label);
        let state = OpenBookState::new();
        open_book_impl(&state, &book.path_str()).unwrap();
        apply_module_schema_impl(&state, "data-brokers").unwrap();
        db_execute_impl(
            &state,
            "INSERT INTO privacy_members (full_name, consent) VALUES (?, 'self')",
            &[json!("Sample Member")],
        )
        .unwrap();
        close_book(&state).unwrap();
        book
    }

    #[test]
    fn open_backs_up_a_book_whose_only_data_is_in_a_module_table() {
        let book = module_only_data_book("modonly-open");
        let before = backups_of(&book).len();
        let _guard = RegistryGuard::inject(V2_BROKERS_REGISTRY);
        let state = OpenBookState::new();
        open_book_impl(&state, &book.path_str()).unwrap();
        assert!(has_table(&state, "test_brokers_v2"), "migrated");
        let backups = backups_of(&book);
        assert_eq!(backups.len(), before + 1, "exactly one new backup");
        let predating = backups
            .iter()
            .filter(|p| {
                let c = Connection::open(p).unwrap();
                recorded_version(&c, "data-brokers").unwrap() == 3
                    && !table_names(&c).contains(&"test_brokers_v2".to_string())
            })
            .count();
        assert_eq!(predating, 1, "the backup predates the migration");
    }

    #[test]
    fn apply_backs_up_a_book_whose_only_data_is_in_a_module_table() {
        let book = module_only_data_book("modonly-apply");
        let before = backups_of(&book).len();
        let state = OpenBookState::new();
        open_book_impl(&state, &book.path_str()).unwrap();
        let _guard = RegistryGuard::inject(V2_BROKERS_REGISTRY);
        apply_module_schema_impl(&state, "data-brokers").unwrap();
        assert!(has_table(&state, "test_brokers_v2"), "migrated");
        let backups = backups_of(&book);
        assert_eq!(backups.len(), before + 1, "one new backup before applying");
        assert!(
            backups.iter().any(|p| {
                let c = Connection::open(p).unwrap();
                !table_names(&c).contains(&"test_brokers_v2".to_string())
                    && recorded_version(&c, "data-brokers").unwrap() == 3
            }),
            "a backup predates the apply"
        );
    }

    #[test]
    fn open_runs_pending_module_migrations_for_installed_modules_only() {
        let book = TempBook::new("onopen");
        {
            let state = OpenBookState::new();
            open_book_impl(&state, &book.path_str()).unwrap();
            apply_module_schema_impl(&state, "business").unwrap();
            apply_module_schema_impl(&state, "investments").unwrap();
            db_execute_impl(
                &state,
                "INSERT INTO payees (name) VALUES (?)",
                &[json!("Sample Payee")],
            )
            .unwrap();
            db_execute_impl(
                &state,
                "INSERT INTO book_settings (key, value) VALUES ('modules.investments.installed', 'false')",
                &[],
            )
            .unwrap();
            close_book(&state).unwrap();
        }
        let before = backups_of(&book).len();
        let _guard = RegistryGuard::inject(V2_REGISTRY);
        let state = OpenBookState::new();
        open_book_impl(&state, &book.path_str()).unwrap();

        assert!(
            has_table(&state, "test_business_v5"),
            "installed module caught up"
        );
        assert_eq!(version_of(&state, "business"), 5);
        assert!(
            !has_table(&state, "test_investments_v2"),
            "removed module skipped"
        );
        assert_eq!(version_of(&state, "investments"), 3);

        let backups = backups_of(&book);
        assert_eq!(
            backups.len(),
            before + 1,
            "safety backup taken before applying"
        );
        let newest = backups
            .iter()
            .filter(|p| {
                let c = Connection::open(p).unwrap();
                recorded_version(&c, "business").unwrap() == 4
                    && !table_names(&c).contains(&"test_business_v5".to_string())
            })
            .count();
        assert!(newest >= 1, "a backup predates the module migration");

        apply_module_schema_impl(&state, "investments").unwrap();
        assert!(
            has_table(&state, "test_investments_v2"),
            "reinstall catches up"
        );
        assert_eq!(version_of(&state, "investments"), 4);
    }

    #[test]
    fn open_applies_the_schema_of_an_explicitly_installed_module_without_a_row() {
        let book = TempBook::new("installed-norow");
        {
            let state = OpenBookState::new();
            open_book_impl(&state, &book.path_str()).unwrap();
            db_execute_impl(
                &state,
                "INSERT INTO book_settings (key, value) VALUES ('modules.business.installed', 'true')",
                &[],
            )
            .unwrap();
            close_book(&state).unwrap();
        }
        let state = OpenBookState::new();
        open_book_impl(&state, &book.path_str()).unwrap();
        assert!(has_table(&state, "invoices"));
        assert_eq!(version_of(&state, "business"), 4);
        assert!(!has_table(&state, "lots"));
    }

    #[test]
    fn read_only_open_never_runs_module_migrations() {
        let book = TempBook::new("ro-open");
        {
            let state = OpenBookState::new();
            open_book_impl(&state, &book.path_str()).unwrap();
            db_execute_impl(
                &state,
                "INSERT INTO book_settings (key, value) VALUES ('modules.business.installed', 'true')",
                &[],
            )
            .unwrap();
            close_book(&state).unwrap();
        }
        let state = OpenBookState::new();
        open_book_with(
            &state,
            &book.path,
            BookOptions {
                kind: BookKind::Local,
                read_only: Some("test".into()),
                backups_dir: None,
            },
        )
        .unwrap();
        assert!(!has_table(&state, "invoices"));
    }

    fn newer_module_row_opens_read_only(label: &str, id: &str, version: i64) {
        let book = TempBook::new(label);
        {
            let state = OpenBookState::new();
            open_book_impl(&state, &book.path_str()).unwrap();
            apply_module_schema_impl(&state, "business").unwrap();
            db_execute_impl(
                &state,
                "INSERT INTO module_schema (module_id, version) VALUES (?, ?)
                 ON CONFLICT(module_id) DO UPDATE SET version = excluded.version",
                &[json!(id), json!(version)],
            )
            .unwrap();
            close_book(&state).unwrap();
        }
        let before = std::fs::read(&book.path).unwrap();
        let _guard = RegistryGuard::inject(V2_REGISTRY);
        let state = OpenBookState::new();
        open_book_impl(&state, &book.path_str()).unwrap();
        let (_, reason) = book_kind(&state).unwrap().unwrap();
        assert_eq!(reason.as_deref(), Some(NEWER_BOOK_REASON));
        assert!(db_execute_impl(&state, "DELETE FROM module_schema", &[]).is_err());
        drop(state);
        assert_eq!(
            std::fs::read(&book.path).unwrap(),
            before,
            "nothing written"
        );
    }

    #[test]
    fn unknown_module_row_opens_read_only_without_writing() {
        newer_module_row_opens_read_only("unknown-mod", "future-module", 1);
    }

    #[test]
    fn newer_module_version_opens_read_only_without_migrating() {
        // business at version 9 is above this build's latest (5 in the injected registry);
        // the injected v5 migration must not run.
        newer_module_row_opens_read_only("newer-mod", "business", 9);
    }

    #[test]
    fn status_lists_every_module_with_applied_and_latest_versions() {
        let book = TempBook::new("status");
        let state = OpenBookState::new();
        open_book_impl(&state, &book.path_str()).unwrap();
        let status = with_conn(&state, |c| module_status(c, registry())).unwrap();
        let ids: Vec<&str> = status.iter().map(|m| m.module_id.as_str()).collect();
        assert_eq!(ids, ["business", "investments", "data-brokers"]);
        assert!(status.iter().all(|m| m.applied.is_none()));
        apply_module_schema_impl(&state, "investments").unwrap();
        let status = with_conn(&state, |c| module_status(c, registry())).unwrap();
        let applied: Vec<Option<i64>> = status.iter().map(|m| m.applied).collect();
        assert_eq!(applied, [None, Some(3), None]);
        assert_eq!(status[0].latest, 4);
        assert_eq!(status[2].latest, 3);
        assert_eq!(
            serde_json::to_value(&status[1]).unwrap(),
            json!({ "moduleId": "investments", "applied": 3, "latest": 3 })
        );
        assert_eq!(
            serde_json::to_value(&status[0]).unwrap(),
            json!({ "moduleId": "business", "applied": null, "latest": 4 })
        );
    }

    /// Checks the 0003 SQL only (not the runner); the runner test below covers the upgrade path.
    #[test]
    fn investments_v3_sql_seeds_2027_hsa_catch_up_and_keeps_a_user_row() {
        let seeded = |conn: &Connection| -> (i64, i64) {
            conn.query_row(
                "SELECT amount_cents, edited FROM contribution_limits
                 WHERE tax_year = 2027 AND limit_kind = 'hsa_catch_up_55'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap()
        };
        // A v2 book with no 2027 row gets the seed.
        let conn = legacy_conn();
        conn.execute_batch(include_str!(
            "../migrations/modules/investments/0003_hsa_2027_catch_up.sql"
        ))
        .unwrap();
        assert_eq!(seeded(&conn), (100_000, 0));

        // A book where the user already added 2027 keeps it.
        let conn = legacy_conn();
        conn.execute(
            "INSERT INTO contribution_limits (tax_year, limit_kind, amount_cents, edited)
             VALUES (2027, 'hsa_catch_up_55', 123400, 1)",
            [],
        )
        .unwrap();
        conn.execute_batch(include_str!(
            "../migrations/modules/investments/0003_hsa_2027_catch_up.sql"
        ))
        .unwrap();
        assert_eq!(seeded(&conn), (123_400, 1));
    }

    /// Through the real runner: a v2 investments book with a user 2027 row reaches v3 and keeps the row.
    #[test]
    fn runner_upgrades_investments_v2_to_v3_and_keeps_a_user_2027_row() {
        let book = TempBook::new("inv-v3-runner");
        {
            let state = OpenBookState::new();
            open_book_impl(&state, &book.path_str()).unwrap();
            apply_module_schema_impl(&state, "investments").unwrap();
            assert_eq!(version_of(&state, "investments"), 3);
            db_execute_impl(
                &state,
                "DELETE FROM contribution_limits WHERE tax_year = 2027 AND limit_kind = 'hsa_catch_up_55'",
                &[],
            )
            .unwrap();
            db_execute_impl(
                &state,
                "INSERT INTO contribution_limits (tax_year, limit_kind, amount_cents, edited) VALUES (2027, 'hsa_catch_up_55', 123400, 1)",
                &[],
            )
            .unwrap();
            db_execute_impl(
                &state,
                "UPDATE module_schema SET version = 2 WHERE module_id = 'investments'",
                &[],
            )
            .unwrap();
            close_book(&state).unwrap();
        }
        let state = OpenBookState::new();
        open_book_impl(&state, &book.path_str()).unwrap();
        assert_eq!(version_of(&state, "investments"), 3);
        let row = with_conn(&state, |conn| {
            Ok(conn
                .query_row(
                    "SELECT amount_cents, edited FROM contribution_limits
                     WHERE tax_year = 2027 AND limit_kind = 'hsa_catch_up_55'",
                    [],
                    |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)),
                )
                .unwrap())
        })
        .unwrap();
        assert_eq!(row, (123_400, 1));
    }
}
