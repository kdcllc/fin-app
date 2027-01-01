//! App-owned SQLite backend: one `rusqlite` connection per book behind a
//! mutex in Tauri managed state, a `PRAGMA user_version`-based migration
//! runner over the shipped `migrations/*.sql` files, and the IPC commands
//! `open_book`, `db_select`, `db_execute`, and `db_batch`.
//!
//! Replaces `tauri-plugin-sql`, whose sqlx connection pool spread
//! `BEGIN`/`COMMIT` across different connections and silently lost
//! transactional writes (upstream tauri-apps/plugins-workspace#886). Here
//! every statement for a book runs on the same connection, and `db_batch`
//! executes a whole statement list inside one real transaction in a single
//! IPC round trip.
//!
//! SQL strings live in the TS core layer; this backend is a dumb executor.
//! Amounts are integer cents (JSON integers) — never floats.

use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use rusqlite::types::{Value as SqlValue, ValueRef};
use rusqlite::{params_from_iter, Connection};
use serde::{Deserialize, Serialize, Serializer};
use serde_json::{Map as JsonMap, Value as JsonValue};
use tauri::State;

use crate::book_crypto::{BookCryptoError, BookKeyState, CryptoErrorKind, Dek};
use crate::shared_types::{BookKind, BookOptions};

/// All schema migrations in order: (`user_version` after applying, SQL).
/// Every future core schema change is appended here as a new version, and
/// `migrations/baseline/core.sql` is updated to match (the baseline-equivalence
/// tests check this); never edit an already-shipped migration file. A module's
/// tables change only through its own folder (see `module_schema.rs`).
/// App-owned tables used for fresh-book detection (see pre-migration backup hook).
pub(crate) const APP_TABLES: &[&str] = &[
    "accounts",
    "categories",
    "import_log",
    "payees",
    "payments",
    "recurring_bill_suggestion_dismissals",
    "recurring_bills",
];

pub(crate) const MIGRATIONS: &[(i64, &str)] = &[
    (1, include_str!("../migrations/0001_schema_v1.sql")),
    (
        2,
        include_str!("../migrations/0002_prove_migration_path.sql"),
    ),
    (3, include_str!("../migrations/0003_import_idempotency.sql")),
    (4, include_str!("../migrations/0004_category_archiving.sql")),
    (
        5,
        include_str!("../migrations/0005_recurring_dashboard.sql"),
    ),
    (
        6,
        include_str!("../migrations/0006_recurring_anchor_fields.sql"),
    ),
    (7, include_str!("../migrations/0007_report_indexes.sql")),
    (
        8,
        include_str!("../migrations/0008_gnucash_integration.sql"),
    ),
    (
        9,
        include_str!("../migrations/0009_double_entry_ledger.sql"),
    ),
    (
        10,
        include_str!("../migrations/0010_gnucash_import_links.sql"),
    ),
    (11, include_str!("../migrations/0011_reconciliations.sql")),
    (
        12,
        include_str!("../migrations/0012_reconciliation_transaction_count.sql"),
    ),
    (13, include_str!("../migrations/0013_statement_import.sql")),
    (14, include_str!("../migrations/0014_account_views.sql")),
    (15, include_str!("../migrations/0015_ledger_chat.sql")),
    (
        16,
        include_str!("../migrations/0016_pdf_statements_proposals.sql"),
    ),
    (17, include_str!("../migrations/0017_txf_codes.sql")),
    (18, include_str!("../migrations/0018_import_archive.sql")),
    (
        19,
        include_str!("../migrations/0019_business_invoicing.sql"),
    ),
    (20, include_str!("../migrations/0020_business_extras.sql")),
    (21, include_str!("../migrations/0021_business_ux_ai.sql")),
    (22, include_str!("../migrations/0022_quickbooks_import.sql")),
    (
        23,
        include_str!("../migrations/0023_account_bank_details.sql"),
    ),
    (24, include_str!("../migrations/0024_payee_aliases.sql")),
    (
        25,
        include_str!("../migrations/0025_check_numbers_business_tax.sql"),
    ),
    (26, include_str!("../migrations/0026_category_business.sql")),
    (27, include_str!("../migrations/0027_category_merges.sql")),
    (28, include_str!("../migrations/0028_bills_insurance.sql")),
    (29, include_str!("../migrations/0029_invoice_donations.sql")),
    (30, include_str!("../migrations/0030_outlook_shared.sql")),
    (31, include_str!("../migrations/0031_receipts.sql")),
    (32, include_str!("../migrations/0032_book_settings.sql")),
    (
        33,
        include_str!("../migrations/0033_bills_per_statement.sql"),
    ),
    (
        34,
        include_str!("../migrations/0034_insurance_policy_owner.sql"),
    ),
    (35, include_str!("../migrations/0035_investments.sql")),
    (
        36,
        include_str!("../migrations/0036_keyless_price_sources.sql"),
    ),
    (37, include_str!("../migrations/0037_retirement.sql")),
    (38, include_str!("../migrations/0038_metal_products.sql")),
    (39, include_str!("../migrations/0039_data_brokers.sql")),
    (
        40,
        include_str!("../migrations/0040_data_broker_replies.sql"),
    ),
    (
        41,
        include_str!("../migrations/0041_data_broker_sightings.sql"),
    ),
    (42, include_str!("../migrations/0042_outlook_send_as.sql")),
    (
        43,
        include_str!("../migrations/0043_privacy_sighting_dismissals.sql"),
    ),
    (
        44,
        include_str!("../migrations/0044_privacy_members_no_guardian.sql"),
    ),
    (45, include_str!("../migrations/0045_privacy_catalog.sql")),
    (
        46,
        include_str!("../migrations/0046_metal_premium_and_dealer.sql"),
    ),
    (47, include_str!("../migrations/0047_module_schema.sql")),
    (
        48,
        include_str!("../migrations/0048_recurring_payment_links.sql"),
    ),
    (49, include_str!("../migrations/0049_gnucash_push.sql")),
    (50, include_str!("../migrations/0050_statement_library.sql")),
    (51, include_str!("../migrations/0051_stable_058.sql")),
];

/// Typed errors for the SQLite backend. Serialized as their `Display` string
/// across the IPC boundary; SQLite failures keep the canonical SQLite message
/// text (e.g. "FOREIGN KEY constraint failed", "database is locked") so the
/// TS `mapSqliteError` keeps matching.
#[derive(Debug)]
pub enum BackendError {
    /// `open_book` was called with a relative path.
    PathNotAbsolute(String),
    /// A different book is already open this session.
    BookAlreadyOpen { open_path: String },
    /// A `db_*` command was invoked before `open_book`.
    NoBookOpen,
    /// The file was created by the plugin-era backend (app tables present but
    /// `user_version = 0`); it cannot be migrated.
    LegacyBookFile { path: String },
    /// A parameter had a JSON type outside null/integer/real/text/bool.
    UnsupportedParamType { index: usize, kind: &'static str },
    /// A statement inside `db_batch` failed; the whole batch was rolled back.
    BatchStatementFailed { index: usize, message: String },
    /// Any SQLite-level failure; message is SQLite's own text.
    Sqlite(String),
    /// Filesystem failure while materializing the book file.
    Io(String),
    /// Backup creation or verification failed.
    BackupFailed(String),
    /// Retention parameter was less than 1.
    InvalidRetention(i64),
    /// Restore rejected a backup path outside the book's `backups/` folder.
    InvalidBackupPath(String),
    /// Backup file failed the open/integrity probe.
    BackupNotValid(String),
    /// Restore failed after validation; see message for the stage.
    RestoreFailed(String),
    /// A write was attempted on a book opened read-only.
    ReadOnlyBook(String),
    /// Another computer holds the shared book lock.
    SharedLockHeld {
        computer: String,
        user: String,
        #[allow(dead_code)] // read only by tests; the UI takes the lock time from the probe
        since_unix: u64,
    },
    /// The shared folder cannot be reached.
    ShareUnreachable(String),
    /// The shared book changed since it was copied.
    SharedConflict(String),
    /// This computer no longer holds the shared book lock.
    LockLost,
    /// A shared-book operation was requested on a non-shared book.
    NotSharedBook,
    /// Move-to-shared found an existing book at the target.
    SharedTargetExists(String),
    /// The shared book file is missing at the shared path.
    SharedBookMissing(String),
    /// The book is encrypted and no key is held (it is locked).
    BookLocked,
    /// The book needs a newer fin-app (the value is the version required).
    AppTooOld(String),
    /// A module schema was requested on a read-only book.
    ModuleBookReadOnly,
}

impl fmt::Display for BackendError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::PathNotAbsolute(path) => {
                write!(f, "book path must be absolute, got: {path}")
            }
            Self::BookAlreadyOpen { open_path } => write!(
                f,
                "a book is already open this session ({open_path}); restart the app to switch books"
            ),
            Self::NoBookOpen => write!(f, "no book is open; call open_book first"),
            Self::LegacyBookFile { path } => write!(
                f,
                "the book file {path} was created by an older version of fin-app and cannot be \
                 upgraded; please choose a new (or empty) book file"
            ),
            Self::UnsupportedParamType { index, kind } => write!(
                f,
                "unsupported SQL parameter type at index {index}: {kind} \
                 (allowed: null, integer, real, text, bool)"
            ),
            Self::BatchStatementFailed { index, message } => {
                write!(f, "batch statement {index} failed: {message}")
            }
            Self::Sqlite(message) => write!(f, "{message}"),
            Self::Io(message) => write!(f, "{message}"),
            Self::BackupFailed(message) => write!(f, "backup failed: {message}"),
            Self::InvalidRetention(value) => {
                write!(f, "backup retention must be at least 1, got {value}")
            }
            Self::InvalidBackupPath(path) => {
                write!(
                    f,
                    "backup path is not inside the book backups folder: {path}"
                )
            }
            Self::BackupNotValid(message) => write!(f, "backup file is not valid: {message}"),
            Self::RestoreFailed(message) => write!(f, "restore failed: {message}"),
            Self::ReadOnlyBook(reason) => write!(f, "the book is open read-only: {reason}"),
            Self::SharedLockHeld { computer, user, .. } => {
                write!(f, "the shared book is in use on {computer} ({user})")
            }
            Self::ShareUnreachable(msg) => {
                write!(f, "the shared folder cannot be reached: {msg}")
            }
            Self::SharedConflict(msg) => {
                write!(f, "the shared book changed since it was copied: {msg}")
            }
            Self::LockLost => write!(f, "this computer no longer holds the shared book lock"),
            Self::NotSharedBook => write!(f, "the open book is not a shared book"),
            Self::SharedTargetExists(path) => write!(
                f,
                "a book already exists at {path}; use Open a shared book instead"
            ),
            Self::SharedBookMissing(path) => write!(
                f,
                "the shared book was not found at {path}; check that the shared folder is connected"
            ),
            Self::BookLocked => write!(f, "book is encrypted and locked"),
            Self::AppTooOld(version) => write!(f, "this book needs fin-app {version} or newer"),
            Self::ModuleBookReadOnly => {
                write!(
                    f,
                    "This book is read-only, so the module can't be installed."
                )
            }
        }
    }
}

impl std::error::Error for BackendError {}

impl Serialize for BackendError {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.to_string())
    }
}

impl From<rusqlite::Error> for BackendError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Sqlite(error.to_string())
    }
}

/// The book open in this session, if any: its absolute path and the single
/// connection all statements share.
struct Book {
    path: PathBuf,
    conn: Connection,
    kind: BookKind,
    read_only: Option<String>,
    backups_dir: PathBuf,
    dirty: bool,
    /// The data key of an encrypted book (a private copy, wiped when the book closes), so
    /// reopen after restore and re-encryption of a restored plaintext backup need no
    /// further lookup.
    dek: Option<Dek>,
}

/// An independent copy of a key (the type is deliberately not `Clone`).
pub(crate) fn copy_dek(dek: &Dek) -> Dek {
    Dek::from_bytes(*dek.expose())
}

/// Map a crypto-layer failure of a keyed open onto the backend error type.
fn crypto_to_backend(e: BookCryptoError) -> BackendError {
    match e.kind {
        CryptoErrorKind::BookLocked | CryptoErrorKind::WrongSecret => BackendError::BookLocked,
        _ => BackendError::Sqlite(e.message),
    }
}

/// Tauri managed state: at most one open book per session (same rule as the
/// plugin-era `RegisteredBook`); switching books requires a restart.
pub struct OpenBookState(Mutex<Option<Book>>);

impl OpenBookState {
    pub fn new() -> Self {
        Self(Mutex::new(None))
    }
}

impl Default for OpenBookState {
    fn default() -> Self {
        Self::new()
    }
}

/// Path of the file the open connection uses (the local working copy in
/// shared mode), or `None` when no book is open.
// Consumed by `readonly_sql` once task 05 implements it.
#[allow(dead_code)]
pub(crate) fn open_book_path(state: &OpenBookState) -> Option<PathBuf> {
    lock_book(state).as_ref().map(|book| book.path.clone())
}

/// Result of a single write statement, as the frontend consumes it.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecResult {
    pub rows_affected: u64,
    pub last_insert_id: i64,
}

/// One statement inside a `db_batch` call.
#[derive(Debug, Deserialize)]
pub struct BatchStatement {
    pub sql: String,
    #[serde(default)]
    pub params: Vec<JsonValue>,
}

// ---------------------------------------------------------------------------
// Commands (thin wrappers; logic lives in the `_impl` functions below so it
// is testable without a Tauri runtime).
// ---------------------------------------------------------------------------

/// Open (and if needed create + migrate) the book at `path`, an absolute path
/// to the SQLite file. Idempotent for the same path; a different path in the
/// same session is rejected. Returns the path back on success.
///
/// All DB commands are `(async)` so Tauri runs them on its background thread
/// pool instead of the main thread — SQLite work (and waiting on the book
/// mutex) must never block the UI.
#[tauri::command(async)]
pub fn open_book(
    state: State<'_, OpenBookState>,
    keys: State<'_, BookKeyState>,
    session: State<'_, crate::shared_book::SharedSession>,
    path: String,
) -> Result<String, BackendError> {
    crate::shared_book::open_book_with_session(&state, &keys, &session, &path)
}

/// Run a read statement and return the rows as JSON objects keyed by column
/// name.
#[tauri::command(async)]
pub fn db_select(
    state: State<'_, OpenBookState>,
    sql: String,
    params: Vec<JsonValue>,
) -> Result<Vec<JsonMap<String, JsonValue>>, BackendError> {
    with_conn(&state, |conn| select_impl(conn, &sql, &params))
}

/// Run a single write statement.
#[tauri::command(async)]
pub fn db_execute(
    state: State<'_, OpenBookState>,
    sql: String,
    params: Vec<JsonValue>,
) -> Result<ExecResult, BackendError> {
    db_execute_impl(&state, &sql, &params)
}

/// Run every statement inside ONE transaction on the book's single
/// connection. On any failure the whole batch is rolled back and the error
/// names the failing statement index plus the SQLite message.
#[tauri::command(async)]
pub fn db_batch(
    state: State<'_, OpenBookState>,
    statements: Vec<BatchStatement>,
) -> Result<Vec<ExecResult>, BackendError> {
    db_batch_impl(&state, &statements)
}

/// Create a verified backup of the open book; optional `retention` (default 20).
#[tauri::command(async)]
pub fn backup_now(
    state: State<'_, OpenBookState>,
    retention: Option<u32>,
) -> Result<crate::backup::BackupInfo, BackendError> {
    backup_now_impl(&state, retention)
}

/// List backups for the open book, newest first.
#[tauri::command(async)]
pub fn list_backups(
    state: State<'_, OpenBookState>,
) -> Result<Vec<crate::backup::BackupInfo>, BackendError> {
    list_backups_impl(&state)
}

/// Restore the open book from a backup under its `backups/` folder.
#[tauri::command(async)]
pub fn restore_backup(
    state: State<'_, OpenBookState>,
    backup_path: String,
) -> Result<(), BackendError> {
    restore_backup_impl(&state, &backup_path)
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

pub(crate) fn with_conn<T>(
    state: &OpenBookState,
    f: impl FnOnce(&mut Connection) -> Result<T, BackendError>,
) -> Result<T, BackendError> {
    let mut guard = state.0.lock().expect("OpenBookState mutex poisoned");
    let book = guard.as_mut().ok_or(BackendError::NoBookOpen)?;
    f(&mut book.conn)
}

// ---------------------------------------------------------------------------
// Shared-book hooks
// ---------------------------------------------------------------------------

fn lock_book(state: &OpenBookState) -> std::sync::MutexGuard<'_, Option<Book>> {
    state.0.lock().expect("OpenBookState mutex poisoned")
}

pub(crate) const NEWER_BOOK_REASON: &str =
    "this book was saved by a newer version of fin-app; update fin-app to make changes";

/// Effective read-only reason for a freshly opened connection: a book (of any
/// kind) saved by a newer fin-app is forced read-only; otherwise the caller's
/// choice.
fn effective_read_only(
    conn: &Connection,
    _kind: &BookKind,
    requested: Option<String>,
) -> Result<Option<String>, BackendError> {
    if book_is_newer(conn)? {
        return Ok(Some(NEWER_BOOK_REASON.to_string()));
    }
    Ok(requested)
}

/// True when the book was saved by a newer fin-app: a higher `user_version`, or a
/// `module_schema` row naming an unknown module or a newer module version.
pub(crate) fn book_is_newer(conn: &Connection) -> Result<bool, BackendError> {
    if user_version(conn)? > latest_migration_version() {
        return Ok(true);
    }
    crate::module_schema::has_newer_module_rows(conn, crate::module_schema::registry())
}

fn set_query_only(conn: &Connection, on: bool) -> Result<(), BackendError> {
    conn.pragma_update(None, "query_only", if on { "ON" } else { "OFF" })?;
    Ok(())
}

/// Open the connection for a book and install it as a `Book` (caller holds the
/// slot lock and has verified the slot is empty).
fn open_book_slot(
    slot: &mut Option<Book>,
    book_path: PathBuf,
    kind: BookKind,
    requested_read_only: Option<String>,
    backups_dir: PathBuf,
    key: Option<&Dek>,
) -> Result<(), BackendError> {
    crate::materialize_book_file(&book_path).map_err(BackendError::Io)?;
    remove_stale_migration_temp(&book_path);
    let (conn, migrated) = open_book_connection_with(
        &book_path,
        &kind,
        &backups_dir,
        key,
        requested_read_only.is_some(),
    )?;
    let read_only = effective_read_only(&conn, &kind, requested_read_only)?;
    if read_only.is_some() {
        set_query_only(&conn, true)?;
    }
    *slot = Some(Book {
        path: book_path,
        conn,
        kind,
        read_only,
        backups_dir,
        dirty: migrated,
        dek: key.map(copy_dek),
    });
    Ok(())
}

/// Path of the half-written encrypted copy a migration leaves behind if the process dies.
pub(crate) fn migration_temp_path(book_path: &Path) -> PathBuf {
    let mut s = book_path.as_os_str().to_owned();
    s.push(".enc.tmp");
    PathBuf::from(s)
}

/// A stale `<book>.enc.tmp` is never the book: delete it when the book is opened.
fn remove_stale_migration_temp(book_path: &Path) {
    let _ = std::fs::remove_file(migration_temp_path(book_path));
}

/// Open with no key: plaintext books open as always, an encrypted book is `BookLocked`.
pub(crate) fn open_book_with(
    state: &OpenBookState,
    local_path: &Path,
    opts: BookOptions,
) -> Result<(), BackendError> {
    open_book_with_dek(state, local_path, opts, None)
}

/// Open with the key `keys` holds for `local_path` (if any).
#[allow(dead_code)]
pub(crate) fn open_book_with_keyed(
    state: &OpenBookState,
    keys: &BookKeyState,
    local_path: &Path,
    opts: BookOptions,
) -> Result<(), BackendError> {
    let dek = keys.with_key_for(local_path, |k| copy_dek(&k.dek));
    open_book_with_dek(state, local_path, opts, dek.as_ref())
}

pub(crate) fn open_book_with_dek(
    state: &OpenBookState,
    local_path: &Path,
    opts: BookOptions,
    key: Option<&Dek>,
) -> Result<(), BackendError> {
    if !local_path.is_absolute() {
        return Err(BackendError::PathNotAbsolute(
            local_path.display().to_string(),
        ));
    }
    let mut guard = lock_book(state);
    if let Some(book) = guard.as_ref() {
        return Err(BackendError::BookAlreadyOpen {
            open_path: book.path.display().to_string(),
        });
    }
    let backups_dir = opts
        .backups_dir
        .unwrap_or_else(|| crate::backup::backups_dir_for_book(local_path));
    open_book_slot(
        &mut guard,
        local_path.to_path_buf(),
        opts.kind,
        opts.read_only,
        backups_dir,
        key,
    )
}

pub(crate) fn set_read_only(
    state: &OpenBookState,
    reason: Option<String>,
) -> Result<(), BackendError> {
    let mut guard = lock_book(state);
    let book = guard.as_mut().ok_or(BackendError::NoBookOpen)?;
    set_query_only(&book.conn, reason.is_some())?;
    book.read_only = reason;
    Ok(())
}

/// What `SlotGuard::close` remembers so the same book can be reopened.
pub(crate) struct ClosedBook {
    pub(crate) path: PathBuf,
    pub(crate) kind: BookKind,
    pub(crate) read_only: Option<String>,
    pub(crate) backups_dir: PathBuf,
}

/// The book slot held locked across several steps (migration to encryption): no other
/// command can touch the book while this guard lives.
pub(crate) struct SlotGuard<'a>(std::sync::MutexGuard<'a, Option<Book>>);

pub(crate) fn lock_slot(state: &OpenBookState) -> SlotGuard<'_> {
    SlotGuard(lock_book(state))
}

impl SlotGuard<'_> {
    pub(crate) fn is_open(&self) -> bool {
        self.0.is_some()
    }

    pub(crate) fn path(&self) -> Option<PathBuf> {
        self.0.as_ref().map(|b| b.path.clone())
    }

    pub(crate) fn read_only(&self) -> Option<String> {
        self.0.as_ref().and_then(|b| b.read_only.clone())
    }

    pub(crate) fn conn(&self) -> Option<&Connection> {
        self.0.as_ref().map(|b| &b.conn)
    }

    /// Verified backup of the open book through its connection (the normal backup path).
    pub(crate) fn backup(&self) -> Result<PathBuf, BackendError> {
        let book = self.0.as_ref().ok_or(BackendError::NoBookOpen)?;
        backup_open_book(
            &book.kind,
            &book.path,
            &book.backups_dir,
            crate::backup::DEFAULT_RETENTION,
            &book.conn,
        )
    }

    /// Drop the connection and empty the slot.
    pub(crate) fn close(&mut self) -> Option<ClosedBook> {
        self.0.take().map(|b| ClosedBook {
            path: b.path.clone(),
            kind: b.kind.clone(),
            read_only: b.read_only.clone(),
            backups_dir: b.backups_dir.clone(),
        })
    }

    /// Reopen a closed book (keyed when `key` is given).
    pub(crate) fn reopen(
        &mut self,
        closed: &ClosedBook,
        dirty: bool,
        key: Option<&Dek>,
    ) -> Result<(), BackendError> {
        let book = reopen_book(
            &closed.path,
            &closed.kind,
            &closed.read_only,
            &closed.backups_dir,
            dirty,
            key,
        )?;
        *self.0 = Some(book);
        Ok(())
    }
}

/// Mark the open book as having unsaved changes (after a failed write-back at lock time).
pub(crate) fn mark_dirty(state: &OpenBookState) -> Result<(), BackendError> {
    let mut guard = lock_book(state);
    guard.as_mut().ok_or(BackendError::NoBookOpen)?.dirty = true;
    Ok(())
}

/// Close the book for a lock: checkpoint best-effort, then drop the connection (and the key
/// copy it holds) whatever the checkpoint reported.
pub(crate) fn drop_book(state: &OpenBookState) {
    let mut guard = lock_book(state);
    if let Some(book) = guard.as_ref() {
        let _ = book.conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
    }
    *guard = None;
}

pub(crate) fn has_unsaved_changes(state: &OpenBookState) -> Result<bool, BackendError> {
    let guard = lock_book(state);
    Ok(guard.as_ref().ok_or(BackendError::NoBookOpen)?.dirty)
}

pub(crate) fn close_book(state: &OpenBookState) -> Result<Option<PathBuf>, BackendError> {
    let mut guard = lock_book(state);
    let Some(book) = guard.as_ref() else {
        return Ok(None);
    };
    book.conn
        .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
            let _busy: i32 = row.get(0)?;
            let _log: i32 = row.get(1)?;
            let _checkpointed: i32 = row.get(2)?;
            Ok(())
        })?;
    Ok(guard.take().map(|book| book.path))
}

pub(crate) fn book_kind(
    state: &OpenBookState,
) -> Result<Option<(BookKind, Option<String>)>, BackendError> {
    let guard = lock_book(state);
    Ok(guard
        .as_ref()
        .map(|book| (book.kind.clone(), book.read_only.clone())))
}

pub(crate) fn db_execute_impl(
    state: &OpenBookState,
    sql: &str,
    params: &[JsonValue],
) -> Result<ExecResult, BackendError> {
    let mut guard = lock_book(state);
    let book = guard.as_mut().ok_or(BackendError::NoBookOpen)?;
    if let Some(reason) = &book.read_only {
        return Err(BackendError::ReadOnlyBook(reason.clone()));
    }
    let result = execute_impl(&book.conn, sql, params)?;
    book.dirty = true;
    Ok(result)
}

pub(crate) fn db_batch_impl(
    state: &OpenBookState,
    statements: &[BatchStatement],
) -> Result<Vec<ExecResult>, BackendError> {
    let mut guard = lock_book(state);
    let book = guard.as_mut().ok_or(BackendError::NoBookOpen)?;
    if let Some(reason) = &book.read_only {
        return Err(BackendError::ReadOnlyBook(reason.clone()));
    }
    let results = batch_impl(&mut book.conn, statements)?;
    book.dirty = true;
    Ok(results)
}

/// Like [`with_conn`], but clears the dirty flag when `f` returns `Ok`
/// (within the same lock scope) — for write-back of the working copy.
pub(crate) fn with_conn_saving<T>(
    state: &OpenBookState,
    f: impl FnOnce(&mut Connection) -> Result<T, BackendError>,
) -> Result<T, BackendError> {
    let mut guard = lock_book(state);
    let book = guard.as_mut().ok_or(BackendError::NoBookOpen)?;
    let value = f(&mut book.conn)?;
    book.dirty = false;
    Ok(value)
}

/// Open with no key: plaintext books open as always, an encrypted book is `BookLocked`.
#[cfg(test)]
pub(crate) fn open_book_impl(state: &OpenBookState, path: &str) -> Result<String, BackendError> {
    open_book_impl_dek(state, path, None)
}

/// Open with the key `keys` holds for `path` (if any).
pub(crate) fn open_book_impl_keyed(
    state: &OpenBookState,
    keys: &BookKeyState,
    path: &str,
) -> Result<String, BackendError> {
    let dek = keys.with_key_for(Path::new(path), |k| copy_dek(&k.dek));
    open_book_impl_dek(state, path, dek.as_ref())
}

fn open_book_impl_dek(
    state: &OpenBookState,
    path: &str,
    key: Option<&Dek>,
) -> Result<String, BackendError> {
    let book_path = PathBuf::from(path);
    if !book_path.is_absolute() {
        return Err(BackendError::PathNotAbsolute(path.to_string()));
    }

    let mut guard = lock_book(state);
    if let Some(book) = guard.as_ref() {
        if book.path == book_path {
            // Attaching again means the page reloaded. A transaction it left open
            // can never be committed, and later writes would be lost with it.
            if !book.conn.is_autocommit() {
                book.conn.execute_batch("ROLLBACK")?;
            }
            return Ok(path.to_string());
        }
        return Err(BackendError::BookAlreadyOpen {
            open_path: book.path.display().to_string(),
        });
    }

    let backups_dir = crate::backup::backups_dir_for_book(&book_path);
    open_book_slot(
        &mut guard,
        book_path,
        BookKind::Local,
        None,
        backups_dir,
        key,
    )?;
    Ok(path.to_string())
}

/// Open the connection for a book file: legacy-file guard first (pure reads,
/// so a rejected file is left byte-identical), then session PRAGMAs, then
/// pending migrations. The bool is true when migrations were applied to a
/// non-fresh book.
fn open_book_connection_with(
    path: &Path,
    kind: &BookKind,
    backups_dir: &Path,
    key: Option<&Dek>,
    requested_read_only: bool,
) -> Result<(Connection, bool), BackendError> {
    #[cfg(test)]
    if FORCE_OPEN_BOOK_CONNECTION_FAILURE.with(|flag| {
        let enabled = flag.get();
        if enabled {
            flag.set(false);
        }
        enabled
    }) {
        return Err(BackendError::RestoreFailed(
            "forced reopen failure for test".into(),
        ));
    }

    // An encrypted file is opened only with its key, applied as the first statement. With
    // no key the open stops here: nothing is read, migrated or backed up.
    let encrypted = crate::backup::is_encrypted(path)?;
    let mut conn = Connection::open(path)?;
    if encrypted {
        let dek = key.ok_or(BackendError::BookLocked)?;
        crate::book_crypto::sqlcipher::apply_key(&conn, dek).map_err(crypto_to_backend)?;
    }

    assert_not_legacy_book(&conn, path)?;

    conn.busy_timeout(Duration::from_millis(5000))?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    // journal_mode is the one PRAGMA that writes to the file header, so it
    // runs only after the legacy guard has accepted the file and the version
    // check has shown the book is not newer than this build: a book saved by a
    // newer fin-app is opened without touching its bytes (it is forced
    // read-only afterwards by `effective_read_only`).
    if !book_is_newer(&conn)? {
        conn.pragma_update(None, "journal_mode", "WAL")?;
    }
    conn.pragma_update(None, "synchronous", "NORMAL")?;

    let mut migrated = maybe_backup_before_migration(&conn, path, kind, backups_dir)?;
    run_migrations(&mut conn)?;
    if !requested_read_only
        && run_open_module_migrations(&mut conn, path, kind, backups_dir, migrated)?
    {
        migrated = true;
    }
    Ok((conn, migrated))
}

/// Bring installed modules up to date on open. Returns true when any module
/// schema changed. The safety backup is taken first (unless the core migration
/// backup already predates this open's writes) and for any book that is not fresh.
fn run_open_module_migrations(
    conn: &mut Connection,
    path: &Path,
    kind: &BookKind,
    backups_dir: &Path,
    already_backed_up: bool,
) -> Result<bool, BackendError> {
    let registry = crate::module_schema::registry();
    let modules = crate::module_schema::modules_to_apply_on_open(conn, registry)?;
    if modules.is_empty() {
        return Ok(false);
    }
    if !already_backed_up && !is_fresh_book(conn)? {
        backup_open_book(
            kind,
            path,
            backups_dir,
            crate::backup::DEFAULT_RETENTION,
            conn,
        )?;
    }
    for id in modules {
        crate::module_schema::apply_module(conn, id, registry)?;
    }
    Ok(true)
}

/// Apply a module's schema to the open book (install, or catch a removed module
/// up on reinstall). Takes the safety backup first unless the book is fresh.
pub(crate) fn apply_module_schema_impl(
    state: &OpenBookState,
    module_id: &str,
) -> Result<(), BackendError> {
    let registry = crate::module_schema::registry();
    let mut guard = lock_book(state);
    let book = guard.as_mut().ok_or(BackendError::NoBookOpen)?;
    if !registry.iter().any(|(id, _)| *id == module_id) {
        return Err(BackendError::Sqlite(format!("unknown module: {module_id}")));
    }
    if book.read_only.is_some() {
        return Err(BackendError::ModuleBookReadOnly);
    }
    if !crate::module_schema::is_pending(&book.conn, module_id, registry)? {
        return Ok(());
    }
    if !is_fresh_book(&book.conn)? {
        backup_open_book(
            &book.kind,
            &book.path,
            &book.backups_dir,
            crate::backup::DEFAULT_RETENTION,
            &book.conn,
        )?;
    }
    crate::module_schema::apply_module(&mut book.conn, module_id, registry)?;
    book.dirty = true;
    Ok(())
}

/// Apply a module's schema to the open book (see [`apply_module_schema_impl`]).
#[tauri::command(async)]
pub fn apply_module_schema(
    state: State<'_, OpenBookState>,
    module_id: String,
) -> Result<(), BackendError> {
    apply_module_schema_impl(&state, &module_id)
}

pub(crate) fn latest_migration_version() -> i64 {
    MIGRATIONS[MIGRATIONS.len() - 1].0
}

fn has_pending_migrations(conn: &Connection) -> Result<bool, BackendError> {
    Ok(user_version(conn)? < latest_migration_version())
}

fn is_fresh_book(conn: &Connection) -> Result<bool, BackendError> {
    if user_version(conn)? != 0 {
        return Ok(false);
    }
    for table in APP_TABLES {
        let exists: bool = conn.query_row(
            "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
            [*table],
            |row| row.get(0),
        )?;
        if exists {
            return Ok(false);
        }
    }
    Ok(true)
}

/// Verified backup of the book via its open connection: shared books use the
/// plain-copy `create_backup_in` (SQLite never opens a file in the share).
fn backup_open_book(
    kind: &BookKind,
    path: &Path,
    backups_dir: &Path,
    retention: u32,
    conn: &Connection,
) -> Result<PathBuf, BackendError> {
    if matches!(kind, BookKind::Local)
        && backups_dir == crate::backup::backups_dir_for_book(path).as_path()
    {
        crate::backup::create_backup(path, retention, conn)
    } else {
        crate::backup::create_backup_in(path, backups_dir, retention, conn)
    }
}

/// Pre-migration verified backup for existing books with pending migrations.
/// Returns true when a non-fresh book has pending migrations (it is about to
/// be modified).
fn maybe_backup_before_migration(
    conn: &Connection,
    path: &Path,
    kind: &BookKind,
    backups_dir: &Path,
) -> Result<bool, BackendError> {
    if !has_pending_migrations(conn)? || is_fresh_book(conn)? {
        return Ok(false);
    }
    backup_open_book(
        kind,
        path,
        backups_dir,
        crate::backup::DEFAULT_RETENTION,
        conn,
    )?;
    Ok(true)
}

pub(crate) fn backup_now_impl(
    state: &OpenBookState,
    retention: Option<u32>,
) -> Result<crate::backup::BackupInfo, BackendError> {
    let effective = crate::backup::validate_retention(retention)?;
    let mut guard = lock_book(state);
    let book = guard.as_mut().ok_or(BackendError::NoBookOpen)?;
    if let Some(reason) = &book.read_only {
        return Err(BackendError::ReadOnlyBook(reason.clone()));
    }
    let backup_path = backup_open_book(
        &book.kind,
        &book.path,
        &book.backups_dir,
        effective,
        &book.conn,
    )?;
    let file_name = backup_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("backup.db")
        .to_string();
    crate::backup::backup_info_from_path(&backup_path, &file_name)
}

pub(crate) fn list_backups_impl(
    state: &OpenBookState,
) -> Result<Vec<crate::backup::BackupInfo>, BackendError> {
    let guard = lock_book(state);
    let book = guard.as_ref().ok_or(BackendError::NoBookOpen)?;
    if matches!(book.kind, BookKind::Local)
        && book.backups_dir == crate::backup::backups_dir_for_book(&book.path)
    {
        return crate::backup::list_backups(&book.path);
    }
    let stem = book
        .path
        .file_stem()
        .and_then(|s| s.to_str())
        .ok_or_else(|| BackendError::BackupFailed("book path has no file stem".into()))?;
    crate::backup::list_backups_in(&book.backups_dir, stem)
}

/// Reopen a book after restore work, preserving its session mode.
fn reopen_book(
    path: &Path,
    kind: &BookKind,
    read_only: &Option<String>,
    backups_dir: &Path,
    dirty: bool,
    key: Option<&Dek>,
) -> Result<Book, BackendError> {
    let (conn, _migrated) =
        open_book_connection_with(path, kind, backups_dir, key, read_only.is_some())?;
    let read_only = effective_read_only(&conn, kind, read_only.clone())?;
    if read_only.is_some() {
        set_query_only(&conn, true)?;
    }
    Ok(Book {
        path: path.to_path_buf(),
        conn,
        kind: kind.clone(),
        read_only,
        backups_dir: backups_dir.to_path_buf(),
        dirty,
        dek: key.map(copy_dek),
    })
}

pub(crate) fn restore_backup_impl(
    state: &OpenBookState,
    backup_path: &str,
) -> Result<(), BackendError> {
    let backup_path = PathBuf::from(backup_path);
    let mut guard = lock_book(state);

    let (book_path, kind, read_only, backups_dir, was_dirty, dek) = {
        let book = guard.as_ref().ok_or(BackendError::NoBookOpen)?;
        if let Some(reason) = &book.read_only {
            return Err(BackendError::ReadOnlyBook(reason.clone()));
        }
        // Step 1 — path must live inside this book's backups folder.
        if matches!(book.kind, BookKind::Local)
            && book.backups_dir == crate::backup::backups_dir_for_book(&book.path)
        {
            crate::backup::validate_backup_in_backups_folder(&book.path, &backup_path)?;
        } else {
            crate::backup::validate_backup_in_dir(&book.backups_dir, &backup_path)?;
        }
        (
            book.path.clone(),
            book.kind.clone(),
            book.read_only.clone(),
            book.backups_dir.clone(),
            book.dirty,
            book.dek.as_ref().map(copy_dek),
        )
    };

    // Step 2 — open/read probe (magic bytes alone are insufficient). Shared
    // books probe a plain local copy so SQLite never opens a file on the share.
    let (install_source, probe_copy) = match &kind {
        BookKind::Shared { .. } => {
            let scratch = book_path.parent().ok_or_else(|| {
                BackendError::RestoreFailed("book path has no parent directory".into())
            })?;
            let local = crate::backup::probe_backup_via_local_copy_keyed(
                &backup_path,
                scratch,
                dek.as_ref(),
            )?;
            (local.clone(), Some(local))
        }
        BookKind::Local => {
            crate::backup::probe_backup_integrity_keyed(&backup_path, dek.as_ref())?;
            (backup_path.clone(), None)
        }
    };

    // A plaintext backup restored into an encrypted book is re-encrypted with the current
    // key first, so the restored book is encrypted.
    let reencrypted = match reencrypt_if_plain(&install_source, &book_path, dek.as_ref()) {
        Ok(path) => path,
        Err(err) => {
            if let Some(local) = probe_copy {
                let _ = std::fs::remove_file(&local);
            }
            return Err(err);
        }
    };
    let install_path = reencrypted
        .clone()
        .unwrap_or_else(|| install_source.clone());

    let result = restore_install(
        &mut guard,
        &book_path,
        &kind,
        &read_only,
        &backups_dir,
        was_dirty,
        &install_path,
        dek.as_ref(),
    );
    if let Some(tmp) = reencrypted {
        let _ = std::fs::remove_file(tmp);
    }

    if let Some(local) = probe_copy {
        let _ = std::fs::remove_file(&local);
        for ext in ["-wal", "-shm", "-journal"] {
            let _ = std::fs::remove_file(PathBuf::from(format!("{}{ext}", local.display())));
        }
    }
    result
}

/// When the book is encrypted (`dek` held) and `source` is a plain backup, write a copy of
/// it encrypted with `dek` next to the book and return its path.
fn reencrypt_if_plain(
    source: &Path,
    book_path: &Path,
    dek: Option<&Dek>,
) -> Result<Option<PathBuf>, BackendError> {
    let Some(dek) = dek else {
        return Ok(None);
    };
    if crate::backup::is_encrypted(source)? {
        return Ok(None);
    }
    let mut name = book_path.as_os_str().to_owned();
    name.push(".restore-enc.tmp");
    let dest = PathBuf::from(name);
    let _ = std::fs::remove_file(&dest);
    // The export attaches the encrypted file for writing, so the plain side is a scratch
    // copy opened read-write; the backup itself is never opened for writing.
    let mut scratch_name = book_path.as_os_str().to_owned();
    scratch_name.push(".restore-plain.tmp");
    let scratch = PathBuf::from(scratch_name);
    let cleanup = |scratch: &Path| {
        for ext in ["", "-wal", "-shm", "-journal"] {
            let mut s = scratch.as_os_str().to_owned();
            s.push(ext);
            let _ = std::fs::remove_file(PathBuf::from(s));
        }
    };
    cleanup(&scratch);
    let result = (|| -> Result<(), BackendError> {
        crate::backup::copy_contents(source, &scratch)
            .map_err(|e| BackendError::RestoreFailed(format!("re-encrypting the backup: {e}")))?;
        let plain = Connection::open(&scratch)?;
        crate::book_crypto::sqlcipher::export_encrypted(&plain, &dest, dek)
            .map_err(|e| BackendError::RestoreFailed(format!("re-encrypting the backup: {e}")))
    })();
    cleanup(&scratch);
    result?;
    Ok(Some(dest))
}

#[allow(clippy::too_many_arguments)]
fn restore_install(
    guard: &mut std::sync::MutexGuard<'_, Option<Book>>,
    book_path: &Path,
    kind: &BookKind,
    read_only: &Option<String>,
    backups_dir: &Path,
    was_dirty: bool,
    install_source: &Path,
    dek: Option<&Dek>,
) -> Result<(), BackendError> {
    let safety_backup_path = {
        let book = guard.as_mut().ok_or(BackendError::NoBookOpen)?;
        // Step 3 — safety backup of the current live book.
        backup_open_book(
            kind,
            &book.path,
            backups_dir,
            crate::backup::DEFAULT_RETENTION,
            &book.conn,
        )?
    };

    // Step 4 — drop the open connection and clear the session slot.
    **guard = None;

    #[cfg(test)]
    crate::backup::maybe_seed_stale_wal_for_restore(book_path);

    let reopen_original = |guard: &mut std::sync::MutexGuard<'_, Option<Book>>,
                           err: BackendError|
     -> Result<(), BackendError> {
        let book = reopen_book(book_path, kind, read_only, backups_dir, was_dirty, dek)?;
        **guard = Some(book);
        Err(err)
    };

    if let Err(err) = crate::backup::delete_wal_shm_sidecars(book_path) {
        return reopen_original(guard, err);
    }

    // Step 6 — install validated backup over the live book path.
    if let Err(err) = crate::backup::install_backup_over_book(install_source, book_path) {
        return reopen_original(guard, err);
    }

    // Step 7 — reopen through the normal path (migrations re-apply when needed).
    match reopen_book(book_path, kind, read_only, backups_dir, true, dek) {
        Ok(book) => {
            **guard = Some(book);
            Ok(())
        }
        Err(err) => {
            let _ = crate::backup::rollback_book_from_backup(&safety_backup_path, book_path);
            let book = reopen_book(book_path, kind, read_only, backups_dir, was_dirty, dek)
                .map_err(|reopen_err| {
                    BackendError::RestoreFailed(format!(
                        "{err}; rollback reopen also failed: {reopen_err}"
                    ))
                })?;
            **guard = Some(book);
            Err(BackendError::RestoreFailed(err.to_string()))
        }
    }
}

#[cfg(test)]
std::thread_local! {
    static FORCE_OPEN_BOOK_CONNECTION_FAILURE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

#[cfg(test)]
pub fn force_next_open_book_connection_failure() {
    FORCE_OPEN_BOOK_CONNECTION_FAILURE.with(|flag| flag.set(true));
}

#[cfg(test)]
pub(crate) fn count_payees(state: &OpenBookState) -> i64 {
    with_conn(state, |conn| {
        select_impl(conn, "SELECT COUNT(*) AS n FROM payees", &[])
    })
    .expect("count query should succeed")[0]["n"]
        .as_i64()
        .expect("count should be an integer")
}

pub(crate) fn user_version(conn: &Connection) -> Result<i64, BackendError> {
    Ok(conn.query_row("PRAGMA user_version", [], |row| row.get(0))?)
}

/// Reject plugin-era book files. Those have app tables but `user_version = 0`
/// (the plugin tracked migrations in its own `_sqlx_migrations` table), so
/// blindly running migration 0001 would fail mid-way with "table already
/// exists". An empty file with `user_version = 0` is the normal fresh
/// bootstrap and passes.
fn assert_not_legacy_book(conn: &Connection, path: &Path) -> Result<(), BackendError> {
    if user_version(conn)? != 0 {
        return Ok(());
    }
    let has_payments_table: bool = conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'payments')",
        [],
        |row| row.get(0),
    )?;
    if has_payments_table {
        return Err(BackendError::LegacyBookFile {
            path: path.display().to_string(),
        });
    }
    Ok(())
}

/// Apply every shipped migration whose version is greater than the file's
/// current `PRAGMA user_version`. See [`apply_migrations`].
fn run_migrations(conn: &mut Connection) -> Result<(), BackendError> {
    // A brand-new book starts from the core baseline (no module tables); an
    // existing book climbs the legacy chain.
    if user_version(conn)? == 0 {
        return crate::module_schema::apply_core_baseline(conn, latest_migration_version());
    }
    apply_migrations(conn, MIGRATIONS)
}

/// Apply every migration in `migrations` whose version is greater than the
/// file's current `PRAGMA user_version`, each in its own transaction, setting
/// `user_version = N` after each. Re-running on a fully migrated file is a
/// no-op.
///
/// Foreign keys are switched OFF (outside any transaction — the pragma is a
/// no-op inside one) so migrations can rebuild tables, and each migration must
/// pass `PRAGMA foreign_key_check` before its transaction commits; any
/// violation rolls that migration back. Foreign keys are restored ON on every
/// exit path.
pub(crate) fn apply_migrations(
    conn: &mut Connection,
    migrations: &[(i64, &str)],
) -> Result<(), BackendError> {
    let current = user_version(conn)?;
    if migrations.iter().all(|(version, _)| *version <= current) {
        return Ok(());
    }
    conn.pragma_update(None, "foreign_keys", "OFF")?;
    let applied = apply_pending_migrations(conn, migrations, current);
    let restored = conn.pragma_update(None, "foreign_keys", "ON");
    applied?;
    restored?;
    Ok(())
}

fn apply_pending_migrations(
    conn: &mut Connection,
    migrations: &[(i64, &str)],
    current: i64,
) -> Result<(), BackendError> {
    for (version, sql) in migrations {
        if *version <= current {
            continue;
        }
        let tx = conn.transaction()?;
        tx.execute_batch(sql)
            .map_err(|e| BackendError::Sqlite(format!("migration {version} failed: {e}")))?;
        let violations = foreign_key_violations(&tx)?;
        if !violations.is_empty() {
            // Returning drops `tx`, which rolls the migration back.
            return Err(BackendError::Sqlite(format!(
                "migration {version} left foreign key violations: {}",
                violations.join(", ")
            )));
        }
        tx.pragma_update(None, "user_version", version)?;
        tx.commit()?;
    }
    Ok(())
}

/// Rows reported by `PRAGMA foreign_key_check`, as `table(rowid)->parent`
/// (at most 10, enough to name the culprit).
pub(crate) fn foreign_key_violations(conn: &Connection) -> Result<Vec<String>, BackendError> {
    let mut stmt = conn.prepare("PRAGMA foreign_key_check")?;
    let rows = stmt.query_map([], |row| {
        let table: String = row.get(0)?;
        let rowid: Option<i64> = row.get(1)?;
        let parent: String = row.get(2)?;
        Ok(format!(
            "{table}({})->{parent}",
            rowid.map_or_else(|| "?".to_string(), |id| id.to_string())
        ))
    })?;
    let mut out = Vec::new();
    for row in rows.take(10) {
        out.push(row?);
    }
    Ok(out)
}

/// Map one JSON parameter to a SQLite value. Only null/integer/real/text/bool
/// are accepted; amounts arrive as integer cents.
fn json_param_to_sql(value: &JsonValue, index: usize) -> Result<SqlValue, BackendError> {
    match value {
        JsonValue::Null => Ok(SqlValue::Null),
        JsonValue::Bool(b) => Ok(SqlValue::Integer(i64::from(*b))),
        JsonValue::Number(n) => {
            if let Some(i) = n.as_i64() {
                Ok(SqlValue::Integer(i))
            } else if n.is_f64() {
                // as_f64 is always Some for an f64-backed number.
                Ok(SqlValue::Real(n.as_f64().expect("f64-backed JSON number")))
            } else {
                Err(BackendError::UnsupportedParamType {
                    index,
                    kind: "integer out of i64 range",
                })
            }
        }
        JsonValue::String(s) => Ok(SqlValue::Text(s.clone())),
        JsonValue::Array(_) => Err(BackendError::UnsupportedParamType {
            index,
            kind: "array",
        }),
        JsonValue::Object(_) => Err(BackendError::UnsupportedParamType {
            index,
            kind: "object",
        }),
    }
}

fn json_params(params: &[JsonValue]) -> Result<Vec<SqlValue>, BackendError> {
    params
        .iter()
        .enumerate()
        .map(|(index, value)| json_param_to_sql(value, index))
        .collect()
}

/// Map one SQLite column value to JSON. BLOB columns are not part of the app
/// schema and are rejected rather than silently mangled.
fn column_value_to_json(value: ValueRef<'_>, column: &str) -> Result<JsonValue, BackendError> {
    match value {
        ValueRef::Null => Ok(JsonValue::Null),
        ValueRef::Integer(i) => Ok(JsonValue::from(i)),
        ValueRef::Real(f) => serde_json::Number::from_f64(f)
            .map(JsonValue::Number)
            .ok_or_else(|| {
                BackendError::Sqlite(format!(
                    "column {column} holds a non-finite REAL value that JSON cannot represent"
                ))
            }),
        ValueRef::Text(bytes) => match std::str::from_utf8(bytes) {
            Ok(s) => Ok(JsonValue::from(s)),
            Err(e) => Err(BackendError::Sqlite(format!(
                "column {column} holds invalid UTF-8 text: {e}"
            ))),
        },
        ValueRef::Blob(_) => Err(BackendError::Sqlite(format!(
            "column {column} is a BLOB, which db_select does not support"
        ))),
    }
}

pub(crate) fn select_impl(
    conn: &Connection,
    sql: &str,
    params: &[JsonValue],
) -> Result<Vec<JsonMap<String, JsonValue>>, BackendError> {
    let sql_params = json_params(params)?;
    let mut stmt = conn.prepare(sql)?;
    let column_names: Vec<String> = stmt.column_names().map(|s| s.to_string()).collect();

    let mut rows = stmt.query(params_from_iter(sql_params))?;
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        let mut object = JsonMap::with_capacity(column_names.len());
        for (i, name) in column_names.iter().enumerate() {
            object.insert(name.clone(), column_value_to_json(row.get_ref(i)?, name)?);
        }
        out.push(object);
    }
    Ok(out)
}

pub(crate) fn execute_impl(
    conn: &Connection,
    sql: &str,
    params: &[JsonValue],
) -> Result<ExecResult, BackendError> {
    let sql_params = json_params(params)?;
    let rows_affected = conn.prepare(sql)?.execute(params_from_iter(sql_params))? as u64;
    Ok(ExecResult {
        rows_affected,
        last_insert_id: conn.last_insert_rowid(),
    })
}

fn batch_impl(
    conn: &mut Connection,
    statements: &[BatchStatement],
) -> Result<Vec<ExecResult>, BackendError> {
    let tx = conn.transaction()?;
    let mut results = Vec::with_capacity(statements.len());
    for (index, statement) in statements.iter().enumerate() {
        // Returning early drops `tx`, which rolls back every prior statement.
        let result = execute_impl(&tx, &statement.sql, &statement.params).map_err(|e| {
            BackendError::BatchStatementFailed {
                index,
                message: e.to_string(),
            }
        })?;
        results.push(result);
    }
    tx.commit()?;
    Ok(results)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn shared_book_error_texts_are_exact() {
        assert_eq!(
            BackendError::ReadOnlyBook("why".into()).to_string(),
            "the book is open read-only: why"
        );
        assert_eq!(
            BackendError::SharedLockHeld {
                computer: "OFFICE-PC".into(),
                user: "ana".into(),
                since_unix: 123
            }
            .to_string(),
            "the shared book is in use on OFFICE-PC (ana)"
        );
        assert_eq!(
            BackendError::ShareUnreachable("No such file or directory (os error 2)".into())
                .to_string(),
            "the shared folder cannot be reached: No such file or directory (os error 2)"
        );
        assert_eq!(
            BackendError::SharedConflict("m".into()).to_string(),
            "the shared book changed since it was copied: m"
        );
        assert_eq!(
            BackendError::SharedConflict(
                "the shared file differs from the last synced copy".into()
            )
            .to_string()
            .matches("the shared book changed since it was copied")
            .count(),
            1
        );
        assert_eq!(
            BackendError::LockLost.to_string(),
            "this computer no longer holds the shared book lock"
        );
        assert_eq!(
            BackendError::NotSharedBook.to_string(),
            "the open book is not a shared book"
        );
        assert_eq!(
            BackendError::SharedTargetExists("/s/fin-app.db".into()).to_string(),
            "a book already exists at /s/fin-app.db; use Open a shared book instead"
        );
        assert_eq!(
            BackendError::SharedBookMissing("/s/fin-app.db".into()).to_string(),
            "the shared book was not found at /s/fin-app.db; check that the shared folder is connected"
        );
    }

    /// The `user_version` a fully migrated book reports.
    const LATEST_VERSION: i64 = MIGRATIONS[MIGRATIONS.len() - 1].0;

    /// Tables after all shipped migrations (0001–0051), a legacy-path book.
    const EXPECTED_TABLES: &[&str] = &[
        "account_bank_details",
        "account_tax_lines",
        "account_view_state",
        "account_views",
        "accounts",
        "bill_documents",
        "bill_match_ignores",
        "bill_payment_links",
        "bills",
        "book_settings",
        "business_accounts",
        "business_category_rules",
        "business_deposit_accounts",
        "business_tax_lines",
        "business_transaction_overrides",
        "businesses",
        "category_merges",
        "change_set_items",
        "change_sets",
        "chat_conversations",
        "chat_messages",
        "chat_tool_calls",
        "commodities",
        "contribution_limits",
        "csv_profiles",
        "custom_fields",
        "customer_1099",
        "customers",
        "document_pages",
        "document_pages_fts",
        "document_pages_fts_config",
        "document_pages_fts_data",
        "document_pages_fts_docsize",
        "document_pages_fts_idx",
        "donation_expenses",
        "estimate_custom_fields",
        "estimate_documents",
        "estimate_lines",
        "estimates",
        "gnucash_import_links",
        "gnucash_push_links",
        "gnucash_pushes",
        "import_log",
        "insurance_documents",
        "insurance_policies",
        "investment_accounts",
        "investment_import_lines",
        "investment_imports",
        "invoice_deposit_ignores",
        "invoice_documents",
        "invoice_donations",
        "invoice_lines",
        "invoice_payments",
        "invoice_reminders",
        "invoices",
        "legacy_category_map",
        "lot_assignments",
        "lots",
        "metal_products",
        "module_schema",
        "outlook_connections",
        "outlook_settings",
        "payee_aliases",
        "payees",
        "pdf_layouts",
        "prices",
        "privacy_catalog_brokers",
        "privacy_catalog_refreshes",
        "privacy_custom_fields",
        "privacy_imports",
        "privacy_letters",
        "privacy_members",
        "privacy_outlook",
        "privacy_replies",
        "privacy_searches",
        "privacy_settings",
        "privacy_sighting_dismissals",
        "privacy_sightings",
        "quickbooks_import_accounts",
        "quickbooks_import_txns",
        "quickbooks_imports",
        "receipts",
        "reconciliations",
        "recurring_bill_payment_links",
        "recurring_bill_suggestion_dismissals",
        "recurring_bills",
        "recurring_schedules",
        "retirement_contributions",
        "retirement_distributions",
        "splits",
        "statement_accounts",
        "statement_chunks",
        "statement_chunks_fts",
        "statement_chunks_fts_config",
        "statement_chunks_fts_data",
        "statement_chunks_fts_docsize",
        "statement_chunks_fts_idx",
        "statement_files",
        "statement_import_lines",
        "statement_imports",
        "tax_lines",
        "time_entries",
        "transactions",
    ];

    /// Insert a funding account under the seeded asset root (id 1 on a fresh book).
    const CHECKING_ACCOUNT_INSERT: &str = "INSERT INTO accounts (name, type, subtype, parent_id)
         VALUES (?, 'ASSET', 'bank', (SELECT id FROM accounts WHERE system_role = 'root_asset'))";

    struct TempBook {
        root: PathBuf,
        path: PathBuf,
    }

    impl TempBook {
        fn new(label: &str) -> Self {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .expect("time went backwards")
                .as_nanos();
            let root = std::env::temp_dir()
                .join(format!("fin-app-db-{label}-{nanos}-{}", std::process::id()));
            let path = root.join("book.db");
            Self { root, path }
        }

        fn path_str(&self) -> String {
            self.path.display().to_string()
        }
    }

    impl Drop for TempBook {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    /// Open the book at `path` in a fresh session (fresh state) and return
    /// the state for further use.
    fn open_session(path: &str) -> OpenBookState {
        let state = OpenBookState::new();
        open_book_impl(&state, path).expect("open_book should succeed");
        state
    }

    fn inspect(path: &Path) -> Connection {
        Connection::open(path).expect("inspection connection should open")
    }

    fn table_names(conn: &Connection) -> Vec<String> {
        let mut stmt = conn
            .prepare(
                "SELECT name FROM sqlite_master
                 WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
                 ORDER BY name",
            )
            .expect("sqlite_master query should prepare");
        stmt.query_map([], |row| row.get(0))
            .expect("sqlite_master query should run")
            .collect::<Result<Vec<String>, _>>()
            .expect("sqlite_master rows should read")
    }

    fn index_names(conn: &Connection) -> Vec<String> {
        let mut stmt = conn
            .prepare(
                "SELECT name FROM sqlite_master
                 WHERE type = 'index' AND name NOT LIKE 'sqlite_%'
                 ORDER BY name",
            )
            .expect("sqlite_master index query should prepare");
        stmt.query_map([], |row| row.get(0))
            .expect("sqlite_master index query should run")
            .collect::<Result<Vec<String>, _>>()
            .expect("sqlite_master index rows should read")
    }

    fn count(state: &OpenBookState, table: &str) -> i64 {
        let rows = with_conn(state, |conn| {
            select_impl(conn, &format!("SELECT COUNT(*) AS n FROM {table}"), &[])
        })
        .expect("count query should succeed");
        rows[0]["n"].as_i64().expect("count should be an integer")
    }

    // -- open_book: fresh bootstrap & migrations ---------------------------

    #[test]
    fn open_book_on_fresh_path_migrates_to_latest_version_with_all_tables() {
        let book = TempBook::new("fresh");
        let _state = open_session(&book.path_str());

        assert!(book.path.is_file(), "book file should have been created");
        let conn = inspect(&book.path);
        assert_eq!(
            user_version(&conn).unwrap(),
            LATEST_VERSION,
            "fresh book should be migrated to the latest user_version"
        );
        assert_eq!(LATEST_VERSION, 51, "latest migration should be version 51");
        assert_eq!(
            table_names(&conn),
            crate::module_schema::tests::core_tables(),
            "a new book holds core tables only"
        );
        assert!(
            index_names(&conn).contains(&"idx_splits_account_id".to_string()),
            "splits.account_id index should exist after migration 9"
        );
    }

    #[test]
    fn open_book_is_idempotent_across_sessions() {
        let book = TempBook::new("reopen");
        drop(open_session(&book.path_str()));

        // Second session on the already-migrated file: no error, no change.
        let _state = open_session(&book.path_str());
        let conn = inspect(&book.path);
        assert_eq!(user_version(&conn).unwrap(), LATEST_VERSION);
        assert_eq!(
            table_names(&conn),
            crate::module_schema::tests::core_tables()
        );
    }

    #[test]
    fn open_book_applies_pending_migrations_to_partially_migrated_file() {
        let book = TempBook::new("partial");
        // Construct a file that stopped after migration 1 (as if an older
        // app version wrote it).
        fs::create_dir_all(book.path.parent().unwrap()).unwrap();
        {
            let conn = Connection::open(&book.path).unwrap();
            conn.execute_batch(MIGRATIONS[0].1).unwrap();
            conn.pragma_update(None, "user_version", 1).unwrap();
        }

        let _state = open_session(&book.path_str());
        let conn = inspect(&book.path);
        assert_eq!(user_version(&conn).unwrap(), LATEST_VERSION);
        assert_eq!(table_names(&conn), EXPECTED_TABLES);
    }

    #[test]
    fn open_book_enables_wal_and_foreign_keys() {
        let book = TempBook::new("pragmas");
        let state = open_session(&book.path_str());

        with_conn(&state, |conn| {
            let journal_mode: String = conn
                .query_row("PRAGMA journal_mode", [], |row| row.get(0))
                .unwrap();
            assert_eq!(journal_mode.to_lowercase(), "wal");
            let foreign_keys: i64 = conn
                .query_row("PRAGMA foreign_keys", [], |row| row.get(0))
                .unwrap();
            assert_eq!(foreign_keys, 1, "foreign_keys should be ON");
            Ok(())
        })
        .unwrap();
    }

    // -- open_book: one-book-per-session rule ------------------------------

    #[test]
    fn open_book_same_path_twice_in_one_session_is_ok() {
        let book = TempBook::new("samepath");
        let state = open_session(&book.path_str());
        open_book_impl(&state, &book.path_str())
            .expect("re-opening the same path in one session should be a no-op success");
    }

    #[test]
    fn open_book_reattach_rolls_back_a_transaction_left_open_by_a_reload() {
        let book = TempBook::new("orphan-tx");
        let state = open_session(&book.path_str());
        let insert = |name: &str| {
            db_execute_impl(
                &state,
                "INSERT INTO payees (name) VALUES (?)",
                &[json!(name)],
            )
            .expect("insert payee")
        };
        db_execute_impl(&state, "BEGIN IMMEDIATE", &[]).expect("begin");
        insert("half-done");

        // The page reloads here: its COMMIT never arrives and the new page attaches.
        open_book_impl(&state, &book.path_str()).expect("reattach");
        insert("after-reload");
        db_execute_impl(&state, "BEGIN IMMEDIATE", &[]).expect("a new transaction can start");
        db_execute_impl(&state, "COMMIT", &[]).expect("commit");
        backup_now_impl(&state, None).expect("backup works after the reload");
        drop(state);

        let state = open_session(&book.path_str());
        let rows = with_conn(&state, |conn| {
            select_impl(conn, "SELECT name FROM payees ORDER BY id", &[])
        })
        .expect("select payees");
        let names: Vec<_> = rows.iter().map(|row| row["name"].clone()).collect();
        assert_eq!(names, vec![json!("after-reload")]);
    }

    #[test]
    fn open_book_different_path_in_same_session_is_rejected() {
        let book = TempBook::new("first");
        let other = TempBook::new("second");
        let state = open_session(&book.path_str());

        let err = open_book_impl(&state, &other.path_str())
            .expect_err("a second book in the same session must be rejected");
        assert!(
            matches!(err, BackendError::BookAlreadyOpen { .. }),
            "expected BookAlreadyOpen, got: {err}"
        );
        assert!(!other.path.exists(), "rejected path must not be created");
    }

    #[test]
    fn open_book_relative_path_is_rejected() {
        let state = OpenBookState::new();
        let err = open_book_impl(&state, "relative/book.db")
            .expect_err("relative paths must be rejected");
        assert!(matches!(err, BackendError::PathNotAbsolute(_)));
    }

    // -- open_book: legacy plugin-era file guard ---------------------------

    /// Build a plugin-era fixture: app tables present, `user_version = 0`
    /// (the plugin tracked migrations in `_sqlx_migrations`, not
    /// user_version).
    fn build_legacy_fixture(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let conn = Connection::open(path).unwrap();
        conn.execute_batch(
            "CREATE TABLE payments (
                 id INTEGER PRIMARY KEY,
                 amount_cents INTEGER NOT NULL
             );
             CREATE TABLE _sqlx_migrations (version BIGINT PRIMARY KEY);
             INSERT INTO payments (amount_cents) VALUES (1250);",
        )
        .unwrap();
    }

    #[test]
    fn open_book_rejects_legacy_plugin_file_leaving_it_unmodified() {
        let book = TempBook::new("legacy");
        build_legacy_fixture(&book.path);
        let bytes_before = fs::read(&book.path).unwrap();

        let state = OpenBookState::new();
        let err = open_book_impl(&state, &book.path_str())
            .expect_err("legacy plugin-era file must be rejected");
        assert!(
            matches!(err, BackendError::LegacyBookFile { .. }),
            "expected LegacyBookFile, got: {err}"
        );
        let message = err.to_string();
        assert!(
            message.contains("choose a new"),
            "error should tell the user to choose a new book file, got: {message}"
        );

        let bytes_after = fs::read(&book.path).unwrap();
        assert_eq!(
            bytes_before, bytes_after,
            "rejected legacy file must be byte-identical (no migration ran)"
        );

        // The rejected book must not occupy the session slot.
        let fresh = TempBook::new("after-legacy");
        open_book_impl(&state, &fresh.path_str())
            .expect("a fresh book should still be openable after a legacy rejection");
    }

    #[test]
    fn open_book_accepts_empty_file_with_user_version_zero() {
        let book = TempBook::new("emptyfile");
        // materialize_book_file semantics: a zero-byte file already exists.
        fs::create_dir_all(book.path.parent().unwrap()).unwrap();
        fs::write(&book.path, b"").unwrap();

        let _state = open_session(&book.path_str());
        let conn = inspect(&book.path);
        assert_eq!(user_version(&conn).unwrap(), LATEST_VERSION);
    }

    // -- db_execute / db_select / param mapping ----------------------------

    #[test]
    fn execute_returns_rows_affected_and_last_insert_id() {
        let book = TempBook::new("exec");
        let state = open_session(&book.path_str());

        let first = with_conn(&state, |conn| {
            execute_impl(
                conn,
                "INSERT INTO payees (name) VALUES (?)",
                &[json!("Water Co")],
            )
        })
        .unwrap();
        assert_eq!(first.rows_affected, 1);
        let second = with_conn(&state, |conn| {
            execute_impl(
                conn,
                "INSERT INTO payees (name) VALUES (?)",
                &[json!("Power Co")],
            )
        })
        .unwrap();
        assert_eq!(second.last_insert_id, first.last_insert_id + 1);
    }

    #[test]
    fn param_types_roundtrip_through_execute_and_select() {
        let book = TempBook::new("params");
        let state = open_session(&book.path_str());

        with_conn(&state, |conn| {
            execute_impl(conn, "CREATE TABLE scratch (a, b, c, d, e)", &[])?;
            execute_impl(
                conn,
                "INSERT INTO scratch (a, b, c, d, e) VALUES (?, ?, ?, ?, ?)",
                &[
                    json!(null),
                    json!(4242),
                    json!(1.5),
                    json!("text"),
                    json!(true),
                ],
            )
        })
        .unwrap();

        let rows = with_conn(&state, |conn| {
            select_impl(conn, "SELECT a, b, c, d, e FROM scratch", &[])
        })
        .unwrap();
        assert_eq!(rows.len(), 1);
        let row = &rows[0];
        assert_eq!(row["a"], json!(null));
        assert_eq!(row["b"], json!(4242), "integer cents stay exact integers");
        assert_eq!(row["c"], json!(1.5));
        assert_eq!(row["d"], json!("text"));
        assert_eq!(row["e"], json!(1), "bool is stored as SQLite integer 1");
    }

    #[test]
    fn unsupported_param_types_are_rejected_with_typed_error() {
        let book = TempBook::new("badparams");
        let state = open_session(&book.path_str());

        for bad in [json!([1, 2]), json!({ "k": "v" })] {
            let err = with_conn(&state, |conn| {
                execute_impl(
                    conn,
                    "INSERT INTO payees (name) VALUES (?)",
                    std::slice::from_ref(&bad),
                )
            })
            .expect_err("array/object params must be rejected");
            assert!(
                matches!(err, BackendError::UnsupportedParamType { index: 0, .. }),
                "expected UnsupportedParamType at index 0, got: {err}"
            );
        }
    }

    #[test]
    fn foreign_key_violations_surface_with_canonical_sqlite_message() {
        let book = TempBook::new("fk");
        let state = open_session(&book.path_str());

        let err = with_conn(&state, |conn| {
            execute_impl(
                conn,
                "INSERT INTO payees (name, default_account_id) VALUES (?, ?)",
                &[json!("Ghost Co"), json!(999)],
            )
        })
        .expect_err("dangling default_account_id must violate FK constraints");
        assert!(
            err.to_string().contains("FOREIGN KEY constraint failed"),
            "TS mapSqliteError matches on the canonical text; got: {err}"
        );
    }

    #[test]
    fn no_book_open_yields_typed_error() {
        let state = OpenBookState::new();
        let err = with_conn(&state, |conn| select_impl(conn, "SELECT 1", &[]))
            .expect_err("db commands before open_book must fail");
        assert!(matches!(err, BackendError::NoBookOpen));
    }

    // -- db_batch: one real transaction ------------------------------------

    #[test]
    fn batch_commits_all_statements_and_reports_per_statement_results() {
        let book = TempBook::new("batchok");
        let state = open_session(&book.path_str());

        let statements = vec![
            BatchStatement {
                sql: "INSERT INTO payees (name) VALUES (?)".into(),
                params: vec![json!("Water Co")],
            },
            BatchStatement {
                sql: CHECKING_ACCOUNT_INSERT.into(),
                params: vec![json!("Checking")],
            },
            BatchStatement {
                sql: "INSERT INTO import_log (source_file, content_hash, row_count)
                      VALUES (?, ?, ?)"
                    .into(),
                params: vec![json!("fixture.xlsx"), json!("hash-1"), json!(9999)],
            },
        ];
        let accounts_before = count(&state, "accounts");
        let results = with_conn(&state, |conn| batch_impl(conn, &statements)).unwrap();

        assert_eq!(results.len(), 3);
        assert!(results.iter().all(|r| r.rows_affected == 1));
        assert_eq!(results[0].last_insert_id, 1);
        assert_eq!(count(&state, "payees"), 1);
        assert_eq!(count(&state, "accounts"), accounts_before + 1);
        assert_eq!(count(&state, "import_log"), 1);
    }

    #[test]
    fn batch_mid_failure_rolls_back_everything_and_names_the_statement() {
        let book = TempBook::new("batchroll");
        let state = open_session(&book.path_str());

        let payee_insert = |name: &str| BatchStatement {
            sql: "INSERT INTO payees (name) VALUES (?)".into(),
            params: vec![json!(name)],
        };
        let statements = vec![
            payee_insert("Water Co"),
            payee_insert("Power Co"),
            // Statement 3 of 5 (index 2): dangling FK — must fail.
            BatchStatement {
                sql: "INSERT INTO payees (name, default_account_id) VALUES (?, ?)".into(),
                params: vec![json!("Ghost Co"), json!(999)],
            },
            payee_insert("Gas Co"),
            payee_insert("Trash Co"),
        ];

        let err = with_conn(&state, |conn| batch_impl(conn, &statements))
            .expect_err("a failing statement must fail the whole batch");
        match &err {
            BackendError::BatchStatementFailed { index, message } => {
                assert_eq!(*index, 2, "error must name the failing statement index");
                assert!(
                    message.contains("FOREIGN KEY constraint failed"),
                    "error must carry the SQLite message, got: {message}"
                );
            }
            other => panic!("expected BatchStatementFailed, got: {other}"),
        }

        assert_eq!(
            count(&state, "payees"),
            0,
            "rollback must undo statements 1-2"
        );
        assert_eq!(count(&state, "import_log"), 0);
    }

    #[test]
    fn batch_with_hundreds_of_statements_commits_all_rows_in_one_call() {
        let book = TempBook::new("batchbig");
        let state = open_session(&book.path_str());
        assert_eq!(
            count(&state, "payees"),
            0,
            "row-count probe before the batch"
        );

        const STATEMENT_COUNT: usize = 500;
        let statements: Vec<BatchStatement> = (0..STATEMENT_COUNT)
            .map(|i| BatchStatement {
                sql: "INSERT INTO payees (name) VALUES (?)".into(),
                params: vec![json!(format!("Payee {i}"))],
            })
            .collect();

        let results = with_conn(&state, |conn| batch_impl(conn, &statements)).unwrap();

        assert_eq!(results.len(), STATEMENT_COUNT);
        assert!(results.iter().all(|r| r.rows_affected == 1));
        // Monotonic rowids prove every statement ran once, in order, on the
        // same connection.
        for (i, result) in results.iter().enumerate() {
            assert_eq!(result.last_insert_id, results[0].last_insert_id + i as i64);
        }
        assert_eq!(
            count(&state, "payees"),
            STATEMENT_COUNT as i64,
            "row-count probe after the batch"
        );
    }

    #[test]
    fn large_batch_failure_at_statement_k_reports_index_k_and_rolls_back_all() {
        let book = TempBook::new("batchbigfail");
        let state = open_session(&book.path_str());

        const FAILING_INDEX: usize = 400;
        let mut statements: Vec<BatchStatement> = (0..FAILING_INDEX)
            .map(|i| BatchStatement {
                sql: "INSERT INTO payees (name) VALUES (?)".into(),
                params: vec![json!(format!("Payee {i}"))],
            })
            .collect();
        statements.push(BatchStatement {
            sql: "INSERT INTO no_such_table (x) VALUES (?)".into(),
            params: vec![json!(1)],
        });
        statements.push(BatchStatement {
            sql: "INSERT INTO payees (name) VALUES (?)".into(),
            params: vec![json!("after failure")],
        });

        let err = with_conn(&state, |conn| batch_impl(conn, &statements))
            .expect_err("statement 400 must fail the whole batch");
        match &err {
            BackendError::BatchStatementFailed { index, message } => {
                assert_eq!(
                    *index, FAILING_INDEX,
                    "error must name statement {FAILING_INDEX}"
                );
                assert!(
                    message.contains("no such table"),
                    "error must carry the SQLite message, got: {message}"
                );
            }
            other => panic!("expected BatchStatementFailed, got: {other}"),
        }
        assert_eq!(
            count(&state, "payees"),
            0,
            "all {FAILING_INDEX} prior inserts must be rolled back"
        );
    }

    // -- concurrency: command invocations serialize on the mutex ------------

    /// The diagnosed lock-stall failure mode: with the plugin, an orphaned
    /// write lock from a phantom transaction stalled later writes. Here every
    /// invocation serializes on the state mutex over ONE connection, so
    /// concurrent writers (plain executes and batches) must all complete
    /// without deadlock and without losing a single row.
    #[test]
    fn concurrent_invocations_serialize_on_the_mutex_without_deadlock() {
        let book = TempBook::new("concurrent");
        let state = open_session(&book.path_str());

        const WRITER_THREADS: usize = 4;
        const ROWS_PER_WRITER: usize = 25;
        const BATCH_THREADS: usize = 4;
        const ROWS_PER_BATCH: usize = 25;

        std::thread::scope(|scope| {
            for t in 0..WRITER_THREADS {
                let state = &state;
                scope.spawn(move || {
                    for i in 0..ROWS_PER_WRITER {
                        with_conn(state, |conn| {
                            execute_impl(
                                conn,
                                "INSERT INTO payees (name) VALUES (?)",
                                &[json!(format!("writer-{t}-{i}"))],
                            )
                        })
                        .expect("concurrent execute should succeed");
                    }
                });
            }
            for t in 0..BATCH_THREADS {
                let state = &state;
                scope.spawn(move || {
                    let statements: Vec<BatchStatement> = (0..ROWS_PER_BATCH)
                        .map(|i| BatchStatement {
                            sql: "INSERT INTO payees (name) VALUES (?)".into(),
                            params: vec![json!(format!("batch-{t}-{i}"))],
                        })
                        .collect();
                    with_conn(state, |conn| batch_impl(conn, &statements))
                        .expect("concurrent batch should succeed");
                });
            }
            // Concurrent readers must interleave with the writers freely.
            for _ in 0..2 {
                let state = &state;
                scope.spawn(move || {
                    for _ in 0..20 {
                        with_conn(state, |conn| {
                            select_impl(conn, "SELECT COUNT(*) AS n FROM payees", &[])
                        })
                        .expect("concurrent select should succeed");
                    }
                });
            }
        });

        assert_eq!(
            count(&state, "payees"),
            (WRITER_THREADS * ROWS_PER_WRITER + BATCH_THREADS * ROWS_PER_BATCH) as i64,
            "no write may be lost or duplicated under concurrency"
        );
    }

    // -- persistence: committed batches survive a session restart -----------

    /// The diagnosed phantom-commit failure mode: the plugin reported commit
    /// success while the writes evaporated with the pooled connection. A
    /// committed batch must be readable from a brand-new session (fresh
    /// connection) on the same file.
    #[test]
    fn committed_batch_rows_persist_across_session_restart() {
        let book = TempBook::new("persist");
        {
            let state = open_session(&book.path_str());
            let statements = vec![
                BatchStatement {
                    sql: "INSERT INTO payees (name) VALUES (?)".into(),
                    params: vec![json!("Water Co")],
                },
                BatchStatement {
                    sql: CHECKING_ACCOUNT_INSERT.into(),
                    params: vec![json!("Checking")],
                },
                BatchStatement {
                    sql: "INSERT INTO transactions (date, payee_id, source) VALUES (?, ?, ?)"
                        .into(),
                    params: vec![json!("2026-01-15"), json!(1), json!("manual")],
                },
                BatchStatement {
                    sql: "INSERT INTO splits (transaction_id, account_id, amount_cents)
                          VALUES (1, (SELECT id FROM accounts WHERE name = ?), ?)"
                        .into(),
                    params: vec![json!("Checking"), json!(1_067_391)],
                },
            ];
            with_conn(&state, |conn| batch_impl(conn, &statements)).unwrap();
            // Dropping the state closes the only connection — app shutdown.
        }

        let state = open_session(&book.path_str());
        assert_eq!(count(&state, "payees"), 1);
        assert_eq!(
            count(&state, "accounts"),
            8,
            "7 seeded system accounts + Checking"
        );
        assert_eq!(count(&state, "transactions"), 1);
        assert_eq!(count(&state, "splits"), 1);
        let rows = with_conn(&state, |conn| {
            select_impl(conn, "SELECT amount_cents FROM splits", &[])
        })
        .unwrap();
        assert_eq!(
            rows[0]["amount_cents"],
            json!(1_067_391),
            "amount must survive restart as exact integer cents"
        );
    }

    #[test]
    fn batch_failure_leaves_database_content_identical() {
        let book = TempBook::new("batchbytes");
        let state = open_session(&book.path_str());
        with_conn(&state, |conn| {
            execute_impl(
                conn,
                "INSERT INTO payees (name) VALUES (?)",
                &[json!("Pre-existing")],
            )
        })
        .unwrap();
        let rows_before = with_conn(&state, |conn| {
            select_impl(conn, "SELECT id, name FROM payees ORDER BY id", &[])
        })
        .unwrap();

        let statements = vec![
            BatchStatement {
                sql: "INSERT INTO payees (name) VALUES (?)".into(),
                params: vec![json!("Doomed")],
            },
            BatchStatement {
                sql: "INSERT INTO no_such_table (x) VALUES (?)".into(),
                params: vec![json!(1)],
            },
        ];
        let err = with_conn(&state, |conn| batch_impl(conn, &statements))
            .expect_err("unknown table must fail the batch");
        assert!(matches!(
            err,
            BackendError::BatchStatementFailed { index: 1, .. }
        ));

        let rows_after = with_conn(&state, |conn| {
            select_impl(conn, "SELECT id, name FROM payees ORDER BY id", &[])
        })
        .unwrap();
        assert_eq!(
            rows_before, rows_after,
            "content must be unchanged after rollback"
        );
    }

    // -- migration 0009 and the FK-safe runner ------------------------------

    /// Build a book at `user_version = 8` holding legacy payments, nested
    /// categories and a payee default — as an older app version left it.
    fn build_v8_book(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let conn = Connection::open(path).unwrap();
        for (version, sql) in MIGRATIONS.iter().filter(|(v, _)| *v <= 8) {
            conn.execute_batch(sql).unwrap();
            conn.pragma_update(None, "user_version", version).unwrap();
        }
        conn.execute_batch(
            "INSERT INTO accounts (id, name, kind, last4) VALUES (1, 'Checking', 'checking', '1111');
             INSERT INTO accounts (id, name, kind) VALUES (2, 'Card', 'credit');
             INSERT INTO categories (id, name) VALUES (1, 'Utilities');
             INSERT INTO categories (id, name, parent_id) VALUES (2, 'Electric', 1);
             INSERT INTO payees (id, name, default_category_id) VALUES (1, 'Power Co', 2);
             INSERT INTO payments (payee_id, account_id, category_id, date, amount_cents, source)
                 VALUES (1, 1, 2, '2026-01-10', 12345, 'manual');
             INSERT INTO payments (payee_id, account_id, category_id, date, amount_cents, source)
                 VALUES (1, 2, NULL, '2026-01-11', 999, 'manual');",
        )
        .unwrap();
    }

    #[test]
    fn open_book_migrates_v8_book_to_v9_with_backup_and_clean_foreign_keys() {
        let book = TempBook::new("v8to9");
        build_v8_book(&book.path);
        assert_eq!(user_version(&inspect(&book.path)).unwrap(), 8);

        let state = open_session(&book.path_str());

        let backups = crate::backup::list_backups(&book.path).unwrap();
        assert_eq!(
            backups.len(),
            1,
            "a pre-migration backup must be written first"
        );
        let backup_conn = inspect(Path::new(&backups[0].path));
        assert_eq!(
            user_version(&backup_conn).unwrap(),
            8,
            "the backup must hold the pre-migration (v8) book"
        );

        let conn = inspect(&book.path);
        assert_eq!(user_version(&conn).unwrap(), LATEST_VERSION);
        assert_eq!(table_names(&conn), EXPECTED_TABLES);
        assert!(foreign_key_violations(&conn).unwrap().is_empty());
        assert_eq!(count(&state, "transactions"), 2);
        assert_eq!(count(&state, "splits"), 4);
        let sum = with_conn(&state, |conn| {
            select_impl(conn, "SELECT SUM(amount_cents) AS s FROM splits", &[])
        })
        .unwrap();
        assert_eq!(sum[0]["s"], json!(0), "every transaction must balance");
        with_conn(&state, |conn| {
            let foreign_keys: i64 = conn
                .query_row("PRAGMA foreign_keys", [], |row| row.get(0))
                .unwrap();
            assert_eq!(foreign_keys, 1, "foreign_keys must be ON after migrating");
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn open_book_migrates_v9_book_to_v10_with_import_links_table() {
        let book = TempBook::new("v9to10");
        fs::create_dir_all(book.path.parent().unwrap()).unwrap();
        {
            let mut conn = Connection::open(&book.path).unwrap();
            apply_migrations(&mut conn, &MIGRATIONS[..9]).unwrap();
        }
        assert_eq!(user_version(&inspect(&book.path)).unwrap(), 9);

        let _state = open_session(&book.path_str());

        let conn = inspect(&book.path);
        assert_eq!(user_version(&conn).unwrap(), LATEST_VERSION);
        assert!(table_names(&conn).contains(&"gnucash_import_links".to_string()));
        assert_eq!(table_names(&conn), EXPECTED_TABLES);
        assert!(foreign_key_violations(&conn).unwrap().is_empty());
    }

    #[test]
    fn open_book_migrates_v10_book_to_v11_with_reconciliations_table() {
        let book = TempBook::new("v10to11");
        fs::create_dir_all(book.path.parent().unwrap()).unwrap();
        {
            let mut conn = Connection::open(&book.path).unwrap();
            apply_migrations(&mut conn, &MIGRATIONS[..10]).unwrap();
        }
        assert_eq!(user_version(&inspect(&book.path)).unwrap(), 10);

        let _state = open_session(&book.path_str());

        let conn = inspect(&book.path);
        assert_eq!(user_version(&conn).unwrap(), LATEST_VERSION);
        assert!(table_names(&conn).contains(&"reconciliations".to_string()));
        assert_eq!(table_names(&conn), EXPECTED_TABLES);
        assert!(foreign_key_violations(&conn).unwrap().is_empty());

        let insert = "INSERT INTO reconciliations
             (account_id, statement_date, ending_balance_cents, status, started_at)
             VALUES (1, '2026-01-31', 0, 'in_progress', '2026-02-01T00:00:00Z')";
        conn.execute(insert, []).unwrap();
        assert!(
            conn.execute(insert, []).is_err(),
            "a second in_progress reconciliation for the same account must fail"
        );
    }

    #[test]
    fn open_book_migrates_v11_book_to_v12_with_null_transaction_count() {
        let book = TempBook::new("v11to12");
        fs::create_dir_all(book.path.parent().unwrap()).unwrap();
        {
            let mut conn = Connection::open(&book.path).unwrap();
            apply_migrations(&mut conn, &MIGRATIONS[..11]).unwrap();
            conn.execute(CHECKING_ACCOUNT_INSERT, ["Checking"]).unwrap();
            let account_id: i64 = conn
                .query_row("SELECT id FROM accounts WHERE name = 'Checking'", [], |r| {
                    r.get(0)
                })
                .unwrap();
            conn.execute(
                "INSERT INTO reconciliations
                 (id, account_id, statement_date, ending_balance_cents, status, split_count, started_at, finished_at)
                 VALUES (7, ?1, '2026-01-31', 12345, 'finished', 3, '2026-02-01T00:00:00Z', '2026-02-02T00:00:00Z')",
                [account_id],
            )
            .unwrap();
        }
        assert_eq!(user_version(&inspect(&book.path)).unwrap(), 11);
        let account_id_before: i64 = inspect(&book.path)
            .query_row(
                "SELECT account_id FROM reconciliations WHERE id = 7",
                [],
                |r| r.get(0),
            )
            .unwrap();

        let _state = open_session(&book.path_str());

        let conn = inspect(&book.path);
        assert_eq!(user_version(&conn).unwrap(), LATEST_VERSION);
        let row: (
            Option<i64>,
            String,
            i64,
            String,
            i64,
            String,
            Option<String>,
        ) = conn
            .query_row(
                "SELECT transaction_count, statement_date, ending_balance_cents, status,
                        split_count, started_at, finished_at
                 FROM reconciliations WHERE id = 7",
                [],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(row.0, None, "old finished rows keep transaction_count NULL");
        assert_eq!(row.1, "2026-01-31");
        assert_eq!(row.2, 12345);
        assert_eq!(row.3, "finished");
        assert_eq!(row.4, 3);
        assert_eq!(row.5, "2026-02-01T00:00:00Z");
        assert_eq!(row.6.as_deref(), Some("2026-02-02T00:00:00Z"));
        let account_id_after: i64 = conn
            .query_row(
                "SELECT account_id FROM reconciliations WHERE id = 7",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            account_id_after, account_id_before,
            "account_id must be unchanged"
        );
        assert!(foreign_key_violations(&conn).unwrap().is_empty());
    }

    /// One statement chunk with a TEXT (base64) embedding goes through the production
    /// `execute_impl` / `select_impl` param and column mapping and reads back unchanged.
    #[test]
    fn statement_chunk_roundtrips_text_embedding_through_production_mapping() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        apply_migrations(&mut conn, MIGRATIONS).unwrap();
        execute_impl(
            &conn,
            "INSERT INTO accounts (name, type, parent_id) VALUES (?, ?, ?)",
            &[json!("Sample Checking"), json!("ASSET"), json!(1)],
        )
        .unwrap();
        let file = execute_impl(
            &conn,
            "INSERT INTO statement_files (account_id, period_month, archived_path, sha256, original_name, source) VALUES (?, ?, ?, ?, ?, ?)",
            &[
                json!(2),
                json!("2025-03"),
                json!("/book/statements/Sample/2025/a.pdf"),
                json!("a".repeat(64)),
                json!("a.pdf"),
                json!("upload"),
            ],
        )
        .unwrap();
        // base64 of the little-endian float32 values [1.0, -2.5]
        let embedding = "AACAPwAAIMA=";
        execute_impl(
            &conn,
            "INSERT INTO statement_chunks (file_id, page, ordinal, text, model, dims, embedding) VALUES (?, ?, ?, ?, ?, ?, ?)",
            &[
                json!(file.last_insert_id),
                json!(1),
                json!(0),
                json!("closing balance"),
                json!("test-embed"),
                json!(2),
                json!(embedding),
            ],
        )
        .unwrap();
        let rows = select_impl(
            &conn,
            "SELECT page, ordinal, text, model, dims, embedding FROM statement_chunks WHERE file_id = ?",
            &[json!(file.last_insert_id)],
        )
        .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["embedding"], json!(embedding));
        assert_eq!(rows[0]["dims"], json!(2));
        assert_eq!(rows[0]["text"], json!("closing balance"));
        // a bad month shape is rejected by the CHECK
        assert!(execute_impl(
            &conn,
            "INSERT INTO statement_files (account_id, period_month, archived_path, sha256, original_name, source) VALUES (2, '2025-3', 'p', 's', 'n', 'upload')",
            &[],
        )
        .is_err());
    }

    #[test]
    fn v12_book_upgrades_to_v13_with_statement_import_tables() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        apply_migrations(&mut conn, &MIGRATIONS[..12]).unwrap();
        assert_eq!(user_version(&conn).unwrap(), 12);
        apply_migrations(&mut conn, &MIGRATIONS[12..13]).unwrap();
        assert_eq!(user_version(&conn).unwrap(), 13);
        let tables = table_names(&conn);
        for name in [
            "csv_profiles",
            "statement_accounts",
            "statement_import_lines",
            "statement_imports",
        ] {
            assert!(tables.iter().any(|t| t == name), "missing table {name}");
        }
        assert!(foreign_key_violations(&conn).unwrap().is_empty());
    }

    #[test]
    fn v13_book_upgrades_to_v14_with_account_view_tables() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        apply_migrations(&mut conn, &MIGRATIONS[..13]).unwrap();
        assert_eq!(user_version(&conn).unwrap(), 13);
        apply_migrations(&mut conn, &MIGRATIONS[13..14]).unwrap();
        assert_eq!(user_version(&conn).unwrap(), 14);
        let tables = table_names(&conn);
        for name in ["account_view_state", "account_views"] {
            assert!(tables.iter().any(|t| t == name), "missing table {name}");
        }
        assert!(foreign_key_violations(&conn).unwrap().is_empty());
    }

    #[test]
    fn v14_book_upgrades_to_v15_with_chat_and_tax_tables() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        apply_migrations(&mut conn, &MIGRATIONS[..14]).unwrap();
        assert_eq!(user_version(&conn).unwrap(), 14);
        apply_migrations(&mut conn, &MIGRATIONS[14..15]).unwrap();
        assert_eq!(user_version(&conn).unwrap(), 15);
        let tables = table_names(&conn);
        for name in [
            "account_tax_lines",
            "chat_conversations",
            "chat_messages",
            "chat_tool_calls",
            "tax_lines",
        ] {
            assert!(tables.iter().any(|t| t == name), "missing table {name}");
        }
        let seeded: i64 = conn
            .query_row("SELECT COUNT(*) FROM tax_lines", [], |r| r.get(0))
            .unwrap();
        assert_eq!(seeded, 30);
        assert!(foreign_key_violations(&conn).unwrap().is_empty());
    }

    #[test]
    fn v20_book_upgrades_to_v21_with_ux_ai_columns_defaulted() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        apply_migrations(&mut conn, &MIGRATIONS[..20]).unwrap();
        assert_eq!(user_version(&conn).unwrap(), 20);
        conn.execute("INSERT INTO businesses (id, name) VALUES (1, 'Acme')", [])
            .unwrap();
        conn.execute(
            "INSERT INTO customers (id, business_id, name) VALUES (2, 1, 'Globex')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO chat_conversations (id, title) VALUES (4, 'c')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO chat_messages (id, conversation_id, seq, role, content)
             VALUES (5, 4, 1, 'assistant', 'x')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO chat_tool_calls (id, message_id, seq, tool_name, args_json, result_json, ok)
             VALUES (6, 5, 1, 't', '{}', '{}', 1)",
            [],
        )
        .unwrap();

        apply_migrations(&mut conn, &MIGRATIONS[20..21]).unwrap();
        assert_eq!(user_version(&conn).unwrap(), 21);

        let scope: String = conn
            .query_row("SELECT seq_scope FROM businesses WHERE id = 1", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(scope, "business");
        let c: (i64, i64) = conn
            .query_row(
                "SELECT next_seq, seq_year IS NULL FROM customers WHERE id = 2",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(c, (1, 1));
        let t: i64 = conn
            .query_row(
                "SELECT action_status IS NULL AND action_result_json IS NULL
                        AND action_updated_at IS NULL
                 FROM chat_tool_calls WHERE id = 6",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(t, 1);
        assert!(conn
            .execute("UPDATE businesses SET seq_scope = 'x' WHERE id = 1", [])
            .is_err());
        assert!(conn
            .execute(
                "UPDATE chat_tool_calls SET action_status = 'x' WHERE id = 6",
                []
            )
            .is_err());
        assert!(foreign_key_violations(&conn).unwrap().is_empty());
    }

    #[test]
    fn migration_22_creates_quickbooks_tables() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        apply_migrations(&mut conn, MIGRATIONS).unwrap();
        assert_eq!(user_version(&conn).unwrap(), LATEST_VERSION);
        let tables = table_names(&conn);
        for name in [
            "quickbooks_import_accounts",
            "quickbooks_import_txns",
            "quickbooks_imports",
        ] {
            assert!(tables.iter().any(|t| t == name), "missing table {name}");
        }

        conn.execute(
            "INSERT INTO quickbooks_imports (id, mode, file_names)
             VALUES (1, 'full_history', '[\"book.IIF\"]')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO transactions (id, date, memo) VALUES (7, '2026-01-02', 'qb')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO quickbooks_import_txns (txn_key, transaction_id, import_id)
             VALUES ('txn:1', 7, 1)",
            [],
        )
        .unwrap();
        let count = |conn: &Connection| -> i64 {
            conn.query_row(
                "SELECT COUNT(*) FROM quickbooks_import_txns WHERE txn_key = 'txn:1'",
                [],
                |r| r.get(0),
            )
            .unwrap()
        };
        assert_eq!(count(&conn), 1);
        conn.execute("DELETE FROM transactions WHERE id = 7", [])
            .unwrap();
        assert_eq!(
            count(&conn),
            0,
            "deleting a transaction should cascade to its quickbooks_import_txns row"
        );
        assert!(foreign_key_violations(&conn).unwrap().is_empty());
    }

    #[test]
    fn migration_27_adds_category_merges_that_cascade_and_reject_self_merge() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        apply_migrations(&mut conn, &MIGRATIONS[..26]).unwrap();
        conn.execute_batch(
            "INSERT INTO accounts (id, name, type, parent_id)
                VALUES (301, 'Tools', 'EXPENSE', (SELECT id FROM accounts WHERE system_role = 'root_expense')),
                       (302, 'Gear', 'EXPENSE', (SELECT id FROM accounts WHERE system_role = 'root_expense'));",
        )
        .unwrap();
        apply_migrations(&mut conn, &MIGRATIONS[26..27]).unwrap();
        assert_eq!(user_version(&conn).unwrap(), 27);
        let count = |c: &Connection| -> i64 {
            c.query_row("SELECT COUNT(*) FROM category_merges", [], |r| r.get(0))
                .unwrap()
        };
        assert_eq!(count(&conn), 0);
        assert!(conn
            .execute(
                "INSERT INTO category_merges (source_id, target_id) VALUES (301, 301)",
                []
            )
            .is_err());
        conn.execute_batch("INSERT INTO category_merges (source_id, target_id) VALUES (301, 302);")
            .unwrap();
        assert_eq!(count(&conn), 1);
        conn.execute_batch("DELETE FROM accounts WHERE id = 302;")
            .unwrap();
        assert_eq!(count(&conn), 0);
    }

    #[test]
    fn migration_26_adds_empty_category_rules_that_cascade() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        apply_migrations(&mut conn, &MIGRATIONS[..25]).unwrap();
        apply_migrations(&mut conn, &MIGRATIONS[25..26]).unwrap();
        assert_eq!(user_version(&conn).unwrap(), 26);
        let count = |c: &Connection| -> i64 {
            c.query_row("SELECT COUNT(*) FROM business_category_rules", [], |r| {
                r.get(0)
            })
            .unwrap()
        };
        assert_eq!(count(&conn), 0);
        conn.execute_batch(
            "INSERT INTO businesses (id, name) VALUES (7, 'Alpha');
             INSERT INTO accounts (id, name, type, parent_id)
                VALUES (301, 'Tools', 'EXPENSE', (SELECT id FROM accounts WHERE system_role = 'root_expense'));
             INSERT INTO business_category_rules (account_id, business_id) VALUES (301, 7);
             DELETE FROM businesses WHERE id = 7;",
        )
        .unwrap();
        assert_eq!(count(&conn), 0);
    }

    #[test]
    fn migration_25_backfills_check_numbers_and_seeds_business_accounts() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        apply_migrations(&mut conn, &MIGRATIONS[..24]).unwrap();
        conn.execute_batch(
            "INSERT INTO accounts (id, name, type, subtype, parent_id) VALUES
                (101, 'Bank', 'ASSET', 'bank', (SELECT id FROM accounts WHERE system_role = 'root_asset')),
                (102, 'Card', 'LIABILITY', 'credit_card', (SELECT id FROM accounts WHERE system_role = 'root_liability')),
                (103, 'Fees', 'EXPENSE', NULL, (SELECT id FROM accounts WHERE system_role = 'root_expense')),
                (104, 'Savings', 'ASSET', 'savings', (SELECT id FROM accounts WHERE system_role = 'root_asset'));
             INSERT INTO statement_imports (id, account_id, format, source_file, content_hash)
                VALUES (1, 101, 'csv', 'a.csv', 'h1'), (2, 102, 'csv', 'b.csv', 'h2');
             INSERT INTO transactions (id, date, memo, source) VALUES
                (10, '2026-01-01', 'Check 1001', 'manual'),
                (11, '2026-01-01', 'Check 1002 — Rent', 'manual'),
                (12, '2026-01-01', 'Check 1003', 'manual'),
                (13, '2026-01-01', 'Check 12', 'manual'),
                (20, '2026-01-01', '(#2001)', 'gnucash'),
                (21, '2026-01-01', 'Lunch (#2002)', 'gnucash'),
                (22, '2026-01-01', '(#DEP)', 'gnucash'),
                (23, '2026-01-01', '(#2003)', 'gnucash'),
                (30, '2026-01-01', 'Check #3001', 'manual'),
                (31, '2026-01-01', 'check #3002: Rent', 'manual'),
                (32, '2026-01-01', 'Check #12', 'manual');
             INSERT INTO statement_import_lines (import_id, account_id, line_key, action, transaction_id)
                VALUES (1, 101, 'k1', 'created', 10), (1, 101, 'k2', 'created', 11),
                       (2, 102, 'k3', 'created', 12);
             INSERT INTO quickbooks_import_txns (txn_key, transaction_id, linked)
                VALUES ('q1', 30, 0), ('q2', 31, 0), ('q3', 32, 1);
             INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES
                (20, 101, -100), (20, 103, 100), (21, 104, -100), (21, 103, 100),
                (22, 101, -100), (22, 103, 100), (23, 102, -100), (23, 103, 100);",
        )
        .unwrap();

        apply_migrations(&mut conn, &MIGRATIONS[24..25]).unwrap();
        assert_eq!(user_version(&conn).unwrap(), 25);
        let row = |id: i64| -> (Option<String>, Option<String>) {
            conn.query_row(
                "SELECT check_number, memo FROM transactions WHERE id = ?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap()
        };
        let some = |a: &str, b: Option<&str>| (Some(a.to_string()), b.map(str::to_string));
        assert_eq!(row(10), some("1001", None));
        assert_eq!(row(11), some("1002", Some("Rent")));
        assert_eq!(row(12), (None, Some("Check 1003".to_string())));
        assert_eq!(row(13), (None, Some("Check 12".to_string())));
        assert_eq!(row(20), some("2001", None));
        assert_eq!(row(21), some("2002", Some("Lunch")));
        assert_eq!(row(22), (None, Some("(#DEP)".to_string())));
        assert_eq!(row(23), (None, Some("(#2003)".to_string())));
        assert_eq!(row(30), some("3001", Some("Check")));
        assert_eq!(row(31), some("3002", Some("check: Rent")));
        assert_eq!(row(32), (None, Some("Check #12".to_string())));
        assert!(foreign_key_violations(&conn).unwrap().is_empty());
        assert!(
            conn.execute(
                "UPDATE transactions SET check_number = '' WHERE id = 10",
                []
            )
            .is_err(),
            "an empty check number should be rejected"
        );
    }

    #[test]
    fn migration_37_seeds_contribution_limits_and_adds_retirement_tag_tables() {
        let book = TempBook::new("retirement37");
        let state = open_session(&book.path_str());
        apply_module_schema_impl(&state, "investments").unwrap();

        assert_eq!(count(&state, "contribution_limits"), 39);
        let conn = inspect(&book.path);
        let (cents, url): (i64, String) = conn
            .query_row(
                "SELECT amount_cents, source_url FROM contribution_limits
                 WHERE tax_year = 2026 AND limit_kind = 'ira'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(cents, 750_000);
        assert!(url.starts_with("https://www.irs.gov/"));
        let seeded_2027: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM contribution_limits
                 WHERE tax_year = 2027 AND limit_kind = 'hsa_catch_up_55'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(seeded_2027, 1, "module 0003 seeds the 2027 HSA catch-up");

        let indexes = index_names(&conn);
        for name in [
            "idx_retirement_contributions_account_year",
            "idx_retirement_contributions_tax_year",
            "idx_retirement_distributions_account_year",
            "idx_retirement_distributions_tax_year",
        ] {
            assert!(indexes.contains(&name.to_string()), "missing index {name}");
        }

        let duplicate = conn.execute(
            "INSERT INTO contribution_limits (tax_year, limit_kind, amount_cents)
             VALUES (2026, 'ira', 1)",
            [],
        );
        assert!(
            duplicate.is_err(),
            "duplicate (tax_year, limit_kind) must fail"
        );
    }

    #[test]
    fn migration_38_adds_metal_products_with_checks() {
        let book = TempBook::new("metals38");
        let state = open_session(&book.path_str());
        apply_module_schema_impl(&state, "investments").unwrap();

        assert_eq!(count(&state, "metal_products"), 0);
        let conn = inspect(&book.path);
        assert!(index_names(&conn).contains(&"idx_metal_products_metal".to_string()));
        conn.execute(
            "INSERT INTO commodities (id, kind, symbol, name) VALUES (500, 'other', 'SGC1', 'Sample Gold Coin 1 oz')",
            [],
        )
        .unwrap();

        let insert = |metal: &str, ppm: i64, fine: i64, gross: &str, year: i64| {
            conn.execute(
                &format!(
                    "INSERT INTO metal_products
                     (commodity_id, metal, form, fineness_ppm, weight_unit, fine_weight, gross_weight, year)
                     VALUES (500, '{metal}', 'coin', {ppm}, 'troy_oz', {fine}, {gross}, {year})"
                ),
                [],
            )
        };
        assert!(insert("copper", 999_900, 1_000_000, "NULL", 2020).is_err());
        assert!(insert("gold", 1_000_001, 1_000_000, "NULL", 2020).is_err());
        assert!(insert("gold", 999_900, 1_000_000, "999999", 2020).is_err());
        assert!(insert("gold", 999_900, 1_000_000, "NULL", 999).is_err());
        insert("gold", 999_900, 1_000_000, "NULL", 2020).unwrap();
        let value_by: String = conn
            .query_row(
                "SELECT value_by FROM metal_products WHERE commodity_id = 500",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(value_by, "melt");
    }

    #[test]
    fn migration_46_adds_metal_premium_and_dealer_and_keeps_rows() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        apply_migrations(&mut conn, &MIGRATIONS[..45]).unwrap();
        // Invented sample rows written before the migration.
        conn.execute_batch(
            "INSERT INTO commodities (id, kind, symbol, name) VALUES
               (700, 'metal', 'SGC1', 'Sample Gold Coin 1 oz'),
               (701, 'metal', 'SSB10', 'Sample Silver Bar 10 oz');
             INSERT INTO metal_products
               (commodity_id, metal, form, fineness_ppm, weight_unit, fine_weight, value_by, year)
               VALUES (700, 'gold', 'coin', 916700, 'troy_oz', 1000000, 'price', 2021),
                      (701, 'silver', 'bar', 999000, 'troy_oz', 10000000, 'melt', NULL);
             INSERT INTO prices (commodity_id, date, price, source)
               VALUES (700, '2026-03-01', 123456, 'manual');",
        )
        .unwrap();
        apply_migrations(&mut conn, MIGRATIONS).unwrap();
        assert_eq!(user_version(&conn).unwrap(), LATEST_VERSION);
        assert!(index_names(&conn).contains(&"idx_metal_products_metal".to_string()));

        let kept: Vec<(i64, String, Option<i64>)> = conn
            .prepare(
                "SELECT commodity_id, value_by, year FROM metal_products ORDER BY commodity_id",
            )
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        assert_eq!(
            kept,
            vec![
                (700, "price".to_string(), Some(2021)),
                (701, "melt".to_string(), None)
            ]
        );
        let dealer: Option<String> = conn
            .query_row(
                "SELECT dealer FROM prices WHERE commodity_id = 700",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(dealer, None);

        let set = |sql: &str| conn.execute(sql, []);
        // Premium needs a kind and an amount, in range for its kind.
        assert!(
            set("UPDATE metal_products SET value_by = 'premium' WHERE commodity_id = 701").is_err()
        );
        assert!(
            set("UPDATE metal_products SET premium_kind = 'percent' WHERE commodity_id = 701")
                .is_err()
        );
        assert!(set("UPDATE metal_products SET premium_kind = 'percent', premium_amount = 100001 WHERE commodity_id = 701").is_err());
        assert!(set("UPDATE metal_products SET premium_kind = 'bogus', premium_amount = 5 WHERE commodity_id = 701").is_err());
        set("UPDATE metal_products SET value_by = 'premium', premium_kind = 'percent', premium_amount = 450 WHERE commodity_id = 701").unwrap();
        set("UPDATE metal_products SET value_by = 'premium', premium_kind = 'per_piece', premium_amount = -2500 WHERE commodity_id = 700").unwrap();
        // Dealer links are https only.
        assert!(set("UPDATE metal_products SET price_url = 'http://dealer.example/p' WHERE commodity_id = 700").is_err());
        set("UPDATE metal_products SET price_url = 'https://dealer.example/p/1' WHERE commodity_id = 700").unwrap();
        // A price may name its dealer, at most 60 characters.
        set("UPDATE prices SET dealer = 'Sample Dealer' WHERE commodity_id = 700").unwrap();
        assert!(set(&format!(
            "UPDATE prices SET dealer = '{}' WHERE commodity_id = 700",
            "x".repeat(61)
        ))
        .is_err());

        let mut stmt = conn.prepare("PRAGMA foreign_key_check").unwrap();
        assert!(stmt.query([]).unwrap().next().unwrap().is_none());
    }

    #[test]
    fn migration_39_adds_data_broker_tables() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        apply_migrations(&mut conn, MIGRATIONS).unwrap();
        assert_eq!(user_version(&conn).unwrap(), LATEST_VERSION);
        let tables = table_names(&conn);
        for t in [
            "privacy_members",
            "privacy_settings",
            "privacy_letters",
            "privacy_outlook",
        ] {
            assert!(tables.contains(&t.to_string()), "missing table {t}");
        }
        let mut stmt = conn.prepare("PRAGMA foreign_key_check").unwrap();
        assert!(stmt.query([]).unwrap().next().unwrap().is_none());
    }

    #[test]
    fn migration_39_keeps_every_existing_row() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        apply_migrations(&mut conn, &MIGRATIONS[..38]).unwrap();
        assert_eq!(user_version(&conn).unwrap(), 38);
        conn.execute_batch(
            "INSERT INTO commodities (id, kind, symbol, name)
                 VALUES (7, 'stock', 'ABCD', 'Abcd Corp');
             INSERT INTO prices (id, commodity_id, date, price, source, fetched_at)
                 VALUES (21, 7, '2026-12-01', 12500000, 'manual', NULL);",
        )
        .unwrap();
        let snapshot = |c: &Connection| -> (i64, i64, i64) {
            (
                c.query_row("SELECT count(*) FROM commodities", [], |r| r.get(0))
                    .unwrap(),
                c.query_row("SELECT count(*) FROM prices", [], |r| r.get(0))
                    .unwrap(),
                c.query_row("SELECT price FROM prices WHERE id = 21", [], |r| r.get(0))
                    .unwrap(),
            )
        };
        let before = snapshot(&conn);
        apply_migrations(&mut conn, &MIGRATIONS[38..39]).unwrap();
        assert_eq!(user_version(&conn).unwrap(), 39);
        assert_eq!(snapshot(&conn), before);
    }

    #[test]
    fn migration_39_constraints_refuse_bad_rows() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        apply_migrations(&mut conn, &MIGRATIONS[..39]).unwrap();
        let member = |consent: &str| {
            conn.execute(
                &format!("INSERT INTO privacy_members (full_name, consent) VALUES ('Sample Person', '{consent}')"),
                [],
            )
        };
        assert!(member("maybe").is_err());
        member("self").unwrap();

        let settings = |id: i64, cap: i64| {
            conn.execute(
                &format!("INSERT INTO privacy_settings (id, daily_cap) VALUES ({id}, {cap})"),
                [],
            )
        };
        assert!(settings(1, 0).is_err());
        assert!(settings(1, 51).is_err());
        settings(1, 10).unwrap();
        assert!(settings(1, 10).is_err());
        assert!(settings(2, 10).is_err());
        let (intro_cap, default_on): (i64, i64) = conn
            .query_row(
                "SELECT daily_cap, include_default_off FROM privacy_settings",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!((intro_cap, default_on), (10, 1));
        assert!(conn
            .execute("UPDATE privacy_settings SET residence_state = 'ca'", [])
            .is_err());

        let outlook = |id: i64, cid: &str| {
            conn.execute(
                &format!("INSERT INTO privacy_outlook (id, connection_id, address) VALUES ({id}, '{cid}', 'sample@example.test')"),
                [],
            )
        };
        outlook(1, "c1").unwrap();
        assert!(outlook(1, "c2").is_err());
        assert!(outlook(2, "c2").is_err());

        let letter = |kind: &str| {
            conn.execute(
                &format!("INSERT INTO privacy_letters (member_id, broker_id, kind, recipient, subject, legal_basis, state)
                 VALUES (1, 'sample-broker', '{kind}', 'privacy@example.test', 'Subject', 'ccpa', 'queued')"),
                [],
            )
        };
        assert!(letter("reminder").is_err());
        letter("direct").unwrap();
        assert!(letter("direct").is_err());
        assert!(conn
            .execute("DELETE FROM privacy_members WHERE id = 1", [])
            .is_err());
    }

    fn letter_sql(kind: &str) -> String {
        format!("INSERT INTO privacy_letters (member_id, broker_id, kind, recipient, subject, legal_basis, state)
             VALUES (1, 'sample-broker', '{kind}', 'privacy@example.test', 'Subject', 'ccpa', 'queued')")
    }

    #[test]
    fn migration_40_upgrades_a_39_book_keeping_letters() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        apply_migrations(&mut conn, &MIGRATIONS[..39]).unwrap();
        conn.execute_batch(
            "INSERT INTO privacy_members (id, full_name, consent) VALUES (1, 'Sample Person', 'self');
             INSERT INTO privacy_settings (id) VALUES (1);",
        )
        .unwrap();
        conn.execute(&letter_sql("direct"), []).unwrap();
        conn.execute(
            "UPDATE privacy_letters SET state = 'sent', sent_at = '2026-01-02T03:04:05Z', due_at = '2026-02-01T00:00:00Z', message_id = 'm-1', law_state = 'CA'",
            [],
        )
        .unwrap();
        apply_migrations(&mut conn, &MIGRATIONS[39..40]).unwrap();
        assert_eq!(user_version(&conn).unwrap(), 40);
        let row: (i64, String, String, String, String, String) = conn
            .query_row(
                "SELECT member_id, broker_id, kind, state, due_at, message_id FROM privacy_letters",
                [],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(
            row,
            (
                1,
                "sample-broker".into(),
                "direct".into(),
                "sent".into(),
                "2026-02-01T00:00:00Z".into(),
                "m-1".into()
            )
        );
        let checked: Option<String> = conn
            .query_row("SELECT replies_checked_at FROM privacy_settings", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert!(checked.is_none());
        let mut stmt = conn.prepare("PRAGMA foreign_key_check").unwrap();
        assert!(stmt.query([]).unwrap().next().unwrap().is_none());
    }

    #[test]
    fn migration_40_letter_kinds_and_uniqueness() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        apply_migrations(&mut conn, MIGRATIONS).unwrap();
        conn.execute(
            "INSERT INTO privacy_members (full_name, consent) VALUES ('Sample Person', 'self')",
            [],
        )
        .unwrap();
        assert!(conn.execute(&letter_sql("other"), []).is_err());
        conn.execute(&letter_sql("direct"), []).unwrap();
        conn.execute(&letter_sql("reminder"), []).unwrap();
        assert!(conn.execute(&letter_sql("reminder"), []).is_err());
        assert!(conn
            .execute("DELETE FROM privacy_members WHERE id = 1", [])
            .is_err());
    }

    fn reply_sql(
        key: &str,
        category: &str,
        decided_by: &str,
        excerpt_len: usize,
        letter: &str,
    ) -> String {
        format!(
            "INSERT INTO privacy_replies (message_key, letter_id, received_at, sender, subject, category, decided_by, authenticated, excerpt)
             VALUES ('{key}', {letter}, '2026-01-02T03:04:05Z', 'privacy@example.test', 'Re: Subject', '{category}', '{decided_by}', 1, '{}')",
            "x".repeat(excerpt_len)
        )
    }

    #[test]
    fn migration_40_reply_checks_and_letter_delete() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        apply_migrations(&mut conn, MIGRATIONS).unwrap();
        conn.execute("INSERT INTO privacy_members (id, full_name, consent) VALUES (1, 'Sample Person', 'self')", [])
            .unwrap();
        conn.execute(&letter_sql("direct"), []).unwrap();
        assert!(conn
            .execute(&reply_sql("k1", "bogus", "rules", 5, "NULL"), [])
            .is_err());
        assert!(conn
            .execute(&reply_sql("k1", "done", "bogus", 5, "NULL"), [])
            .is_err());
        assert!(conn
            .execute(&reply_sql("k1", "done", "rules", 2001, "NULL"), [])
            .is_err());
        conn.execute(&reply_sql("k1", "done", "rules", 2000, "1"), [])
            .unwrap();
        assert!(conn
            .execute(&reply_sql("k1", "done", "rules", 5, "NULL"), [])
            .is_err());
        conn.execute("DELETE FROM privacy_letters WHERE id = 1", [])
            .unwrap();
        let letter: Option<i64> = conn
            .query_row(
                "SELECT letter_id FROM privacy_replies WHERE message_key = 'k1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(letter.is_none());
    }

    fn conn_at_40() -> Connection {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        apply_migrations(&mut conn, &MIGRATIONS[..40]).unwrap();
        conn
    }

    #[test]
    fn migration_41_upgrades_a_40_book_keeping_letters_replies_and_settings() {
        let mut conn = conn_at_40();
        conn.execute_batch(
            "INSERT INTO privacy_members (id, full_name, consent) VALUES (1, 'Sample Person', 'self');
             INSERT INTO privacy_settings (id, daily_cap, replies_checked_at) VALUES (1, 7, '2026-01-01T00:00:00Z');",
        )
        .unwrap();
        conn.execute(&letter_sql("direct"), []).unwrap();
        conn.execute(
            "INSERT INTO privacy_replies (message_key, letter_id, received_at, sender, subject, category, decided_by, authenticated, excerpt)
             VALUES ('k1', 1, '2026-01-02T00:00:00Z', 'a@example.test', 'S', 'done', 'rules', 1, 'x')",
            [],
        )
        .unwrap();
        apply_migrations(&mut conn, &MIGRATIONS[40..41]).unwrap();
        assert_eq!(user_version(&conn).unwrap(), 41);
        let (cap, checked, enabled, notice): (i64, String, i64, Option<String>) = conn
            .query_row(
                "SELECT daily_cap, replies_checked_at, sightings_enabled, sightings_notice_at FROM privacy_settings",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(
            (cap, checked.as_str(), enabled),
            (7, "2026-01-01T00:00:00Z", 0)
        );
        assert!(notice.is_none());
        let (broker, closed, imported): (String, Option<String>, i64) = conn
            .query_row(
                "SELECT broker_id, closed_at, imported FROM privacy_letters",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(broker, "sample-broker");
        assert!(closed.is_none());
        assert_eq!(imported, 0);
        let replies: i64 = conn
            .query_row("SELECT count(*) FROM privacy_replies", [], |r| r.get(0))
            .unwrap();
        assert_eq!(replies, 1);
        let mut stmt = conn.prepare("PRAGMA foreign_key_check").unwrap();
        assert!(stmt.query([]).unwrap().next().unwrap().is_none());
    }

    #[test]
    fn migration_42_adds_nullable_send_as_to_both_outlook_tables() {
        let conn = conn_at_41();
        conn.execute_batch(
            "INSERT INTO businesses (id, name) VALUES (1, 'Acme Test');
             INSERT INTO outlook_connections (business_id, connection_id, address)
               VALUES (1, 'conn-test-0001', 'a@example.test');
             INSERT INTO privacy_outlook (id, connection_id, address)
               VALUES (1, 'conn-test-0002', 'b@example.test');",
        )
        .unwrap();
        for t in ["outlook_connections", "privacy_outlook"] {
            let v: Option<String> = conn
                .query_row(&format!("SELECT send_as FROM {t}"), [], |r| r.get(0))
                .unwrap();
            assert_eq!(v, None, "{t}");
        }
    }

    #[test]
    fn migration_43_adds_sighting_dismissals_keyed_by_member_and_url() {
        let conn = conn_at_41();
        conn.execute_batch(
            "INSERT INTO privacy_sighting_dismissals
               (member_id, url, broker_id, label, status, first_seen_at, last_seen_at, dismissed_at)
               VALUES (1, 'https://example.test/p/1', 'spokeo', 'possible', 'seen',
                       '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z');",
        )
        .unwrap();
        let dup = conn.execute(
            "INSERT INTO privacy_sighting_dismissals
               (member_id, url, broker_id, label, status, first_seen_at, last_seen_at, dismissed_at)
               VALUES (1, 'https://example.test/p/1', 'spokeo', 'possible', 'seen',
                       '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-03T00:00:00Z')",
            [],
        );
        assert!(dup.is_err(), "one dismissal per member and URL");
        conn.execute("DELETE FROM privacy_members WHERE id = 1", [])
            .unwrap();
        let left: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM privacy_sighting_dismissals",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(left, 0, "removed with the member");
    }

    #[test]
    fn migration_44_drops_guardian_consent_and_keeps_referencing_rows() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        apply_migrations(&mut conn, &MIGRATIONS[..43]).unwrap();
        conn.execute_batch(
            "INSERT INTO privacy_members (id, full_name, consent) VALUES
               (1, 'Avery Example', 'self'), (2, 'Casey Example', 'agreed'),
               (3, 'Robin Example', 'guardian'), (4, 'Drew Example', 'none');
             INSERT INTO privacy_letters (id, member_id, broker_id, kind, recipient, subject, legal_basis, state)
               VALUES (1, 3, 'b1', 'direct', 'a@example.test', 's', 'voluntary', 'queued'),
                      (2, 3, 'b2', 'direct', 'a@example.test', 's', 'voluntary', 'sent'),
                      (3, 1, 'b1', 'direct', 'a@example.test', 's', 'voluntary', 'queued');
             INSERT INTO privacy_replies (message_key, letter_id, received_at, sender, subject, category, decided_by, authenticated, excerpt)
               VALUES ('k1', 1, '2026-01-01T00:00:00Z', 'x@example.test', 's', 'done', 'rules', 0, 'ok');
             INSERT INTO privacy_sightings (member_id, broker_id, url, label, status, first_seen_at, last_seen_at)
               VALUES (3, 'b1', 'https://example.test/p/1', 'possible', 'seen', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
             INSERT INTO privacy_searches (member_id, searched_at, hits) VALUES (3, '2026-01-01T00:00:00Z', 1);
             INSERT INTO privacy_sighting_dismissals
               (member_id, url, broker_id, label, status, first_seen_at, last_seen_at, dismissed_at)
               VALUES (3, 'https://example.test/p/1', 'b1', 'possible', 'seen',
                       '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z');",
        )
        .unwrap();
        apply_migrations(&mut conn, MIGRATIONS).unwrap();
        assert_eq!(user_version(&conn).unwrap(), LATEST_VERSION);

        let rows: Vec<(i64, String)> = conn
            .prepare("SELECT id, consent FROM privacy_members ORDER BY id")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        assert_eq!(
            rows,
            vec![
                (1, "self".to_string()),
                (2, "agreed".to_string()),
                (3, "none".to_string()),
                (4, "none".to_string())
            ]
        );
        let letter = |id: i64| -> (String, Option<String>) {
            conn.query_row(
                "SELECT state, error_code FROM privacy_letters WHERE id = ?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap()
        };
        assert_eq!(
            letter(1),
            ("failed".to_string(), Some("no_consent".to_string()))
        );
        assert_eq!(letter(2), ("sent".to_string(), None));
        assert_eq!(letter(3), ("queued".to_string(), None));
        for t in [
            "privacy_replies",
            "privacy_sightings",
            "privacy_searches",
            "privacy_sighting_dismissals",
        ] {
            let n: i64 = conn
                .query_row(&format!("SELECT COUNT(*) FROM {t}"), [], |r| r.get(0))
                .unwrap();
            assert_eq!(n, 1, "{t} row survives");
        }
        assert!(conn
            .execute(
                "INSERT INTO privacy_members (full_name, consent) VALUES ('Sam Example', 'guardian')",
                []
            )
            .is_err());
        conn.execute(
            "INSERT INTO privacy_members (full_name, consent) VALUES ('Sam Example', 'agreed')",
            [],
        )
        .unwrap();
        let mut stmt = conn.prepare("PRAGMA foreign_key_check").unwrap();
        assert!(stmt.query([]).unwrap().next().unwrap().is_none());
    }

    fn conn_at_41() -> Connection {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        apply_migrations(&mut conn, MIGRATIONS).unwrap();
        conn.execute_batch(
            "INSERT INTO privacy_members (id, full_name, consent) VALUES (1, 'Sample Person', 'self');",
        )
        .unwrap();
        conn
    }

    fn sighting_sql(broker: &str, url: &str, label: &str, status: &str, misses: i64) -> String {
        format!(
            "INSERT INTO privacy_sightings (member_id, broker_id, url, label, status, first_seen_at, last_seen_at, misses)
             VALUES (1, '{broker}', '{url}', '{label}', '{status}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', {misses})"
        )
    }

    #[test]
    fn migration_41_sighting_constraints_refuse_bad_rows() {
        let conn = conn_at_41();
        let url = "https://broker.test/p/1";
        conn.execute(&sighting_sql("b1", url, "possible", "seen", 0), [])
            .unwrap();
        // Duplicate (member, broker, url).
        assert!(conn
            .execute(&sighting_sql("b1", url, "likely", "seen", 0), [])
            .is_err());
        // Bad label, bad status, negative misses, empty broker, empty and over-long url.
        assert!(conn
            .execute(
                &sighting_sql("b1", "https://broker.test/2", "sure", "seen", 0),
                []
            )
            .is_err());
        assert!(conn
            .execute(
                &sighting_sql("b1", "https://broker.test/3", "likely", "lost", 0),
                []
            )
            .is_err());
        assert!(conn
            .execute(
                &sighting_sql("b1", "https://broker.test/4", "likely", "seen", -1),
                []
            )
            .is_err());
        assert!(conn
            .execute(
                &sighting_sql("", "https://broker.test/5", "likely", "seen", 0),
                []
            )
            .is_err());
        assert!(conn
            .execute(&sighting_sql("b1", "", "likely", "seen", 0), [])
            .is_err());
        let long = format!("https://broker.test/{}", "a".repeat(2040));
        assert!(conn
            .execute(&sighting_sql("b1", &long, "likely", "seen", 0), [])
            .is_err());
        // A member that does not exist.
        assert!(conn
            .execute(
                "INSERT INTO privacy_sightings (member_id, broker_id, url, label, status, first_seen_at, last_seen_at)
                 VALUES (99, 'b1', 'https://broker.test/9', 'possible', 'seen', 'a', 'b')",
                [],
            )
            .is_err());
        // Every label and status is accepted.
        for (i, (label, status)) in [("confirmed", "gone"), ("likely", "back")]
            .iter()
            .enumerate()
        {
            conn.execute(
                &sighting_sql(
                    "b2",
                    &format!("https://broker.test/ok{i}"),
                    label,
                    status,
                    2,
                ),
                [],
            )
            .unwrap();
        }
    }

    #[test]
    fn migration_41_search_import_and_settings_constraints() {
        let conn = conn_at_41();
        let search = |hits: i64| {
            conn.execute(
                &format!("INSERT INTO privacy_searches (member_id, searched_at, hits, error_code) VALUES (1, '2026-01-01T00:00:00Z', {hits}, NULL)"),
                [],
            )
        };
        search(0).unwrap();
        assert!(search(-1).is_err());
        let import = |col: &str, v: i64, report: &str| {
            conn.execute(
                &format!("INSERT INTO privacy_imports (imported_at, {col}, report) VALUES ('2026-01-01T00:00:00Z', {v}, '{report}')"),
                [],
            )
        };
        import("people_added", 1, "{}").unwrap();
        for col in [
            "people_added",
            "people_replaced",
            "people_kept",
            "letters_added",
            "letters_skipped",
            "not_imported",
        ] {
            assert!(import(col, -1, "{}").is_err(), "{col} accepts negatives");
        }
        assert!(import("people_added", 0, "{not json").is_err());
        conn.execute("INSERT INTO privacy_settings (id) VALUES (1)", [])
            .unwrap();
        assert!(conn
            .execute("UPDATE privacy_settings SET sightings_enabled = 2", [])
            .is_err());
        conn.execute("UPDATE privacy_settings SET sightings_enabled = 1", [])
            .unwrap();
        conn.execute(&letter_sql("direct"), []).unwrap();
        assert!(conn
            .execute("UPDATE privacy_letters SET imported = 2", [])
            .is_err());
        conn.execute(
            "UPDATE privacy_letters SET imported = 1, closed_at = '2026-02-01T00:00:00Z'",
            [],
        )
        .unwrap();
    }

    #[test]
    fn migration_41_deleting_a_member_cascades_sightings_and_searches() {
        let conn = conn_at_41();
        conn.execute(
            &sighting_sql("b1", "https://broker.test/a", "possible", "seen", 0),
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO privacy_searches (member_id, searched_at, hits) VALUES (1, '2026-01-01T00:00:00Z', 1)",
            [],
        )
        .unwrap();
        conn.execute("DELETE FROM privacy_members WHERE id = 1", [])
            .unwrap();
        for table in ["privacy_sightings", "privacy_searches"] {
            let n: i64 = conn
                .query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
                .unwrap();
            assert_eq!(n, 0, "{table} kept rows of a deleted person");
        }
    }

    #[test]
    fn migration_36_allows_keyless_sources_and_keeps_every_row() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        apply_migrations(&mut conn, &MIGRATIONS[..35]).unwrap();
        assert_eq!(user_version(&conn).unwrap(), 35);
        conn.execute_batch(
            "INSERT INTO commodities (id, kind, symbol, name, quote_source, quote_symbol)
                 VALUES (7, 'stock', 'ABCD', 'Abcd Corp', 'alphavantage', 'ABCD'),
                        (8, 'metal', 'XAU', 'Gold', 'goldprice', NULL),
                        (9, 'etf', 'WXYZ', 'Wxyz Fund', 'tiingo', NULL);
             INSERT INTO prices (id, commodity_id, date, price, source, fetched_at)
                 VALUES (21, 7, '2026-12-01', 12500000, 'alphavantage', '2026-12-01T10:00:00Z'),
                        (22, 7, '2026-12-02', 12600000, 'manual', NULL),
                        (23, 8, '2026-12-02', 4000000000, 'goldprice', NULL);
             INSERT INTO accounts (id, name, type, subtype, parent_id, commodity_id)
                 VALUES (900, 'Abcd holding', 'ASSET', NULL,
                         (SELECT id FROM accounts WHERE system_role = 'root_asset'), 7);
             INSERT INTO transactions (id, date, memo, source)
                 VALUES (1, '2026-12-01', 'buy', 'manual');
             INSERT INTO splits (id, transaction_id, account_id, amount_cents, quantity)
                 VALUES (1, 1, 900, 1000, 5000000);
             INSERT INTO lots (id, account_id, commodity_id, open_split_id, open_date,
                               quantity, cost_cents)
                 VALUES (3, 900, 7, 1, '2026-12-01', 5000000, 1000);",
        )
        .unwrap();

        apply_migrations(&mut conn, &MIGRATIONS[35..36]).unwrap();
        assert_eq!(user_version(&conn).unwrap(), 36);

        let sources: Vec<(i64, String)> = conn
            .prepare("SELECT id, quote_source FROM commodities ORDER BY id")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(
            sources,
            vec![
                (7, "yahoo".to_string()),
                (8, "goldprice".to_string()),
                (9, "tiingo".to_string())
            ],
            "alphavantage becomes yahoo, ids and other sources stay"
        );
        let prices: Vec<(i64, i64, String, i64, String)> = conn
            .prepare("SELECT id, commodity_id, date, price, source FROM prices ORDER BY id")
            .unwrap()
            .query_map([], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
            })
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(
            prices,
            vec![
                (
                    21,
                    7,
                    "2026-12-01".to_string(),
                    12_500_000,
                    "alphavantage".to_string()
                ),
                (
                    22,
                    7,
                    "2026-12-02".to_string(),
                    12_600_000,
                    "manual".to_string()
                ),
                (
                    23,
                    8,
                    "2026-12-02".to_string(),
                    4_000_000_000,
                    "goldprice".to_string()
                ),
            ],
            "every price keeps its id, value and source"
        );
        assert!(foreign_key_violations(&conn).unwrap().is_empty());
        let linked: (i64, i64) = conn
            .query_row(
                "SELECT (SELECT commodity_id FROM accounts WHERE id = 900),
                        (SELECT commodity_id FROM lots WHERE id = 3)",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(linked, (7, 7), "account and lot still point at commodity 7");

        // The new sources are accepted; alphavantage is no longer a quote source.
        conn.execute(
            "UPDATE commodities SET quote_source = 'cnbc' WHERE id = 9",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO prices (commodity_id, date, price, source)
             VALUES (9, '2026-12-03', 1, 'yahoo')",
            [],
        )
        .unwrap();
        assert!(conn
            .execute(
                "UPDATE commodities SET quote_source = 'alphavantage' WHERE id = 9",
                []
            )
            .is_err());

        // UNIQUE (commodity_id, date, source) still rejects a duplicate.
        assert!(conn
            .execute(
                "INSERT INTO prices (commodity_id, date, price, source)
                 VALUES (7, '2026-12-02', 5, 'manual')",
                [],
            )
            .is_err());

        // ON DELETE CASCADE on prices still works (nothing else references commodity 8).
        conn.execute("DELETE FROM commodities WHERE id = 8", [])
            .unwrap();
        let left: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM prices WHERE commodity_id = 8",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(left, 0, "deleting a commodity deletes its prices");
        let index_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index'
                 AND name IN ('idx_commodities_kind_symbol', 'idx_prices_commodity_date')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(index_count, 2);
    }

    #[test]
    fn migration_24_creates_payee_aliases() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        apply_migrations(&mut conn, &MIGRATIONS[..23]).unwrap();
        assert_eq!(user_version(&conn).unwrap(), 23);
        conn.execute("INSERT INTO payees (id, name) VALUES (900, 'Acme')", [])
            .unwrap();

        apply_migrations(&mut conn, &MIGRATIONS[23..24]).unwrap();
        assert_eq!(user_version(&conn).unwrap(), 24);
        assert!(table_names(&conn).iter().any(|t| t == "payee_aliases"));
        let kept: i64 = conn
            .query_row("SELECT COUNT(*) FROM payees WHERE id = 900", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(kept, 1, "the upgrade should keep existing payees");

        conn.execute(
            "INSERT INTO payee_aliases (alias_key, payee_id) VALUES ('acme store', 900)",
            [],
        )
        .unwrap();
        assert!(
            conn.execute(
                "INSERT INTO payee_aliases (alias_key, payee_id) VALUES ('', 900)",
                [],
            )
            .is_err(),
            "an empty key should be rejected"
        );
        conn.execute("DELETE FROM payees WHERE id = 900", [])
            .unwrap();
        let left: i64 = conn
            .query_row("SELECT COUNT(*) FROM payee_aliases", [], |r| r.get(0))
            .unwrap();
        assert_eq!(left, 0, "deleting a payee should cascade to its aliases");
    }

    #[test]
    fn migration_23_creates_account_bank_details() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        apply_migrations(&mut conn, &MIGRATIONS[..22]).unwrap();
        assert_eq!(user_version(&conn).unwrap(), 22);
        conn.execute(
            "INSERT INTO accounts (id, name, type, subtype, parent_id)
             VALUES (900, 'Checking', 'ASSET', 'bank',
                     (SELECT id FROM accounts WHERE system_role = 'root_asset'))",
            [],
        )
        .unwrap();

        apply_migrations(&mut conn, &MIGRATIONS[22..23]).unwrap();
        assert_eq!(user_version(&conn).unwrap(), 23);
        assert!(table_names(&conn)
            .iter()
            .any(|t| t == "account_bank_details"));
        let kept: i64 = conn
            .query_row("SELECT COUNT(*) FROM accounts WHERE id = 900", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(kept, 1, "the upgrade should keep existing accounts");

        conn.execute(
            "INSERT INTO account_bank_details (account_id, routing_number, swift_code)
             VALUES (900, '021000021', 'CHASUS33')",
            [],
        )
        .unwrap();
        conn.execute(
            "DELETE FROM account_bank_details WHERE account_id = 900",
            [],
        )
        .unwrap();

        assert!(
            conn.execute(
                "INSERT INTO account_bank_details (account_id, routing_number) VALUES (900, '12345')",
                [],
            )
            .is_err(),
            "a short routing number should be rejected"
        );
        assert!(
            conn.execute(
                "INSERT INTO account_bank_details (account_id, wire_routing_number) VALUES (900, '02100002A')",
                [],
            )
            .is_err(),
            "a non-digit wire routing number should be rejected"
        );
        assert!(
            conn.execute(
                "INSERT INTO account_bank_details (account_id, swift_code) VALUES (900, 'ABC')",
                [],
            )
            .is_err(),
            "a SWIFT code of the wrong length should be rejected"
        );

        conn.execute(
            "INSERT INTO account_bank_details (account_id, account_number) VALUES (900, '123456789')",
            [],
        )
        .unwrap();
        conn.execute("DELETE FROM accounts WHERE id = 900", [])
            .unwrap();
        let left: i64 = conn
            .query_row("SELECT COUNT(*) FROM account_bank_details", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(
            left, 0,
            "deleting an account should cascade to its bank details"
        );
        assert!(foreign_key_violations(&conn).unwrap().is_empty());
    }

    #[test]
    fn v19_book_upgrades_to_v20_with_rows_intact_and_new_columns_defaulted() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        apply_migrations(&mut conn, &MIGRATIONS[..19]).unwrap();
        assert_eq!(user_version(&conn).unwrap(), 19);
        conn.execute(
            "INSERT INTO businesses (id, name, payment_terms_days) VALUES (1, 'Acme', 45)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO customers (id, business_id, name) VALUES (2, 1, 'Globex')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO invoices (id, business_id, customer_id, number, status, issue_date, total_cents)
             VALUES (3, 1, 2, '20260001', 'sent', '2026-01-05', 5000)",
            [],
        )
        .unwrap();

        apply_migrations(&mut conn, &MIGRATIONS[19..20]).unwrap();
        assert_eq!(user_version(&conn).unwrap(), 20);

        let b: (String, i64, i64, String, i64, String, i64, i64) = conn
            .query_row(
                "SELECT name, payment_terms_days, estimate_next_seq, estimate_number_pattern,
                        estimate_valid_days, late_fee_kind, late_fee_value, late_fee_after_days
                 FROM businesses WHERE id = 1",
                [],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                        r.get(7)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(
            b,
            (
                "Acme".to_string(),
                45,
                1,
                "Q-{YYYY}{SEQ:4}".to_string(),
                30,
                "none".to_string(),
                0,
                30
            )
        );
        let nulls: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM businesses WHERE id = 1 AND estimate_seq_year IS NULL
                   AND invoice_email_subject IS NULL AND invoice_email_body IS NULL
                   AND reminder_email_subject IS NULL AND reminder_email_body IS NULL
                   AND estimate_email_subject IS NULL AND estimate_email_body IS NULL",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(nulls, 1);
        let c: (String, i64, i64) = conn
            .query_row(
                "SELECT name, late_fee_override,
                        (late_fee_kind IS NULL AND late_fee_value IS NULL AND late_fee_after_days IS NULL)
                 FROM customers WHERE id = 2",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(c, ("Globex".to_string(), 0, 1));
        let i: (String, i64, i64) = conn
            .query_row(
                "SELECT number, total_cents,
                        (recurring_schedule_id IS NULL AND late_fee_for_invoice_id IS NULL)
                 FROM invoices WHERE id = 3",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(i, ("20260001".to_string(), 5000, 1));
        assert!(foreign_key_violations(&conn).unwrap().is_empty());
    }

    #[test]
    fn v17_book_upgrades_to_v18_with_rows_intact_and_archive_columns_null() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        apply_migrations(&mut conn, &MIGRATIONS[..17]).unwrap();
        assert_eq!(user_version(&conn).unwrap(), 17);
        let account_id: i64 = conn
            .query_row("SELECT id FROM accounts ORDER BY id LIMIT 1", [], |r| {
                r.get(0)
            })
            .unwrap();
        conn.execute(
            "INSERT INTO statement_imports (id, account_id, format, source_file, content_hash,
               period_start, period_end, ledger_balance_cents, ledger_balance_date, created_count,
               linked_count, ignored_count, skipped_count, unparsed_count, imported_at, undone_at)
             VALUES (7, ?1, 'ofx', 'a.ofx', 'abc', '2026-01-01', '2026-01-31', 12345, '2026-01-31',
               2, 3, 4, 5, 6, '2026-02-01 09:30:00', '2026-02-02 10:45:00')",
            [account_id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO import_log (id, source_file, content_hash, row_count)
             VALUES (3, 'b.csv', 'def', 4)",
            [],
        )
        .unwrap();

        apply_migrations(&mut conn, &MIGRATIONS[17..18]).unwrap();
        assert_eq!(user_version(&conn).unwrap(), 18);

        let si: (String, i64, Option<String>, Option<String>) = conn
            .query_row(
                "SELECT content_hash, created_count, archived_path, archived_sha256
                 FROM statement_imports WHERE id = 7",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(si, ("abc".to_string(), 2, None, None));
        let il: (String, Option<String>, Option<String>) = conn
            .query_row(
                "SELECT content_hash, archived_path, archived_sha256 FROM import_log WHERE id = 3",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(il, ("def".to_string(), None, None));
    }

    #[test]
    fn v15_book_upgrades_to_v16_preserving_statement_rows_and_accepting_pdf() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        apply_migrations(&mut conn, &MIGRATIONS[..15]).unwrap();
        assert_eq!(user_version(&conn).unwrap(), 15);
        let account_id: i64 = conn
            .query_row("SELECT id FROM accounts ORDER BY id LIMIT 1", [], |r| {
                r.get(0)
            })
            .unwrap();
        conn.execute(
            "INSERT INTO statement_imports (id, account_id, format, source_file, content_hash,
               period_start, period_end, ledger_balance_cents, ledger_balance_date, created_count,
               linked_count, ignored_count, skipped_count, unparsed_count, imported_at, undone_at)
             VALUES (7, ?1, 'ofx', 'a.ofx', 'abc', '2026-01-01', '2026-01-31', 12345, '2026-01-31',
               2, 3, 4, 5, 6, '2026-02-01 09:30:00', '2026-02-02 10:45:00')",
            [account_id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO statement_import_lines (id, import_id, account_id, line_key, action)
             VALUES (9, 7, ?1, 'k1', 'ignored')",
            [account_id],
        )
        .unwrap();

        apply_migrations(&mut conn, &MIGRATIONS[15..]).unwrap();
        assert_eq!(user_version(&conn).unwrap(), LATEST_VERSION);

        // Every column that existed at v15 survives with its value; the new ones are NULL.
        let row: Vec<String> = conn
            .query_row(
                "SELECT id || '|' || account_id || '|' || format || '|' || source_file || '|' ||
                        content_hash || '|' || period_start || '|' || period_end || '|' ||
                        ledger_balance_cents || '|' || ledger_balance_date || '|' ||
                        created_count || '|' || linked_count || '|' || ignored_count || '|' ||
                        skipped_count || '|' || unparsed_count || '|' || imported_at || '|' ||
                        undone_at
                 FROM statement_imports WHERE id = 7",
                [],
                |r| r.get::<_, String>(0),
            )
            .map(|joined| joined.split('|').map(str::to_string).collect())
            .unwrap();
        assert_eq!(
            row,
            vec![
                "7".to_string(),
                account_id.to_string(),
                "ofx".into(),
                "a.ofx".into(),
                "abc".into(),
                "2026-01-01".into(),
                "2026-01-31".into(),
                "12345".into(),
                "2026-01-31".into(),
                "2".into(),
                "3".into(),
                "4".into(),
                "5".into(),
                "6".into(),
                "2026-02-01 09:30:00".into(),
                "2026-02-02 10:45:00".into(),
            ],
            "existing statement_imports row must survive with every column intact"
        );
        let new_cols: (Option<i64>, Option<String>, Option<String>, Option<String>) = conn
            .query_row(
                "SELECT opening_balance_cents, opening_balance_date, extraction_method, checks_json
                 FROM statement_imports WHERE id = 7",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(new_cols, (None, None, None, None), "new columns are NULL");
        let line_key: String = conn
            .query_row(
                "SELECT line_key FROM statement_import_lines WHERE id = 9 AND import_id = 7",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(line_key, "k1");
        assert!(
            index_names(&conn).contains(&"idx_statement_imports_account".to_string()),
            "idx_statement_imports_account must be recreated"
        );

        conn.execute(
            "INSERT INTO statement_imports (account_id, format, source_file, content_hash,
               opening_balance_cents, opening_balance_date, extraction_method, checks_json)
             VALUES (?1, 'pdf', 'a.pdf', 'def', 100, '2026-01-01', 'text', '{}')",
            [account_id],
        )
        .expect("format='pdf' must be accepted");
        assert!(
            conn.execute(
                "INSERT INTO statement_imports (account_id, format, source_file, content_hash)
                 VALUES (?1, 'xls', 'a', 'b')",
                [account_id],
            )
            .is_err(),
            "unknown format must be rejected"
        );
        assert!(
            conn.execute(
                "INSERT INTO statement_imports (account_id, format, source_file, content_hash,
                   opening_balance_cents) VALUES (?1, 'pdf', 'a', 'b', 5)",
                [account_id],
            )
            .is_err(),
            "opening balance cents without date must be rejected"
        );
        assert!(
            conn.execute(
                "INSERT INTO statement_imports (account_id, format, source_file, content_hash,
                   extraction_method) VALUES (?1, 'pdf', 'a', 'b', 'magic')",
                [account_id],
            )
            .is_err(),
            "unknown extraction method must be rejected"
        );
        let tables = table_names(&conn);
        for name in ["change_set_items", "change_sets", "pdf_layouts"] {
            assert!(tables.iter().any(|t| t == name), "missing table {name}");
        }
        assert!(foreign_key_violations(&conn).unwrap().is_empty());
    }

    #[test]
    fn migration_leaving_fk_violations_is_rolled_back_and_foreign_keys_restored() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        let migrations: &[(i64, &str)] = &[
            (1, "CREATE TABLE parent (id INTEGER PRIMARY KEY);"),
            (
                2,
                "CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent (id));
                 INSERT INTO child (id, parent_id) VALUES (1, 99);",
            ),
        ];

        let err = apply_migrations(&mut conn, migrations)
            .expect_err("a migration leaving an FK violation must fail");
        assert!(
            err.to_string()
                .contains("migration 2 left foreign key violations"),
            "got: {err}"
        );
        assert_eq!(
            user_version(&conn).unwrap(),
            1,
            "migration 2 must roll back"
        );
        let child_exists: bool = conn
            .query_row(
                "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'child')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(!child_exists, "rolled-back DDL must not persist");
        let foreign_keys: i64 = conn
            .query_row("PRAGMA foreign_keys", [], |row| row.get(0))
            .unwrap();
        assert_eq!(foreign_keys, 1, "foreign_keys must be restored ON on error");
    }

    // -- shared-book session hooks -------------------------------------------

    struct SharedFixture {
        book: TempBook,
        share: PathBuf,
    }

    impl SharedFixture {
        fn new(label: &str) -> Self {
            let book = TempBook::new(label);
            let share = book.root.join("share");
            fs::create_dir_all(&share).unwrap();
            Self { book, share }
        }

        fn backups(&self) -> PathBuf {
            self.share.join("backups")
        }

        fn opts(&self, read_only: Option<&str>) -> BookOptions {
            BookOptions {
                kind: BookKind::Shared {
                    shared_path: self.share.join("fin-app.db"),
                },
                read_only: read_only.map(str::to_string),
                backups_dir: Some(self.backups()),
            }
        }

        fn open(&self, read_only: Option<&str>) -> OpenBookState {
            let state = OpenBookState::new();
            open_book_with(&state, &self.book.path, self.opts(read_only))
                .expect("shared open should succeed");
            state
        }
    }

    fn make_v1_book(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let conn = Connection::open(path).unwrap();
        conn.execute_batch(MIGRATIONS[0].1).unwrap();
        conn.pragma_update(None, "user_version", 1).unwrap();
    }

    fn insert_payee(state: &OpenBookState, name: &str) -> Result<ExecResult, BackendError> {
        db_execute_impl(
            state,
            "INSERT INTO payees (name) VALUES (?)",
            &[json!(name)],
        )
    }

    fn files_in(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(dir)
            .map(|rd| {
                rd.map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
                    .collect()
            })
            .unwrap_or_default();
        names.sort();
        names
    }

    fn assert_no_sidecars(dir: &Path) {
        for name in files_in(dir) {
            assert!(
                !(name.ends_with("-wal")
                    || name.ends_with("-shm")
                    || name.ends_with("-journal")
                    || name.ends_with(".tmp")),
                "unexpected sidecar/temp file {name} in {}",
                dir.display()
            );
        }
    }

    #[test]
    fn open_with_shared_kind_writes_premigration_backup_to_custom_dir() {
        let fx = SharedFixture::new("sh-premig");
        make_v1_book(&fx.book.path);

        let state = fx.open(None);

        let backups = files_in(&fx.backups());
        assert_eq!(
            backups.len(),
            1,
            "one pre-migration backup in the share dir"
        );
        assert!(
            !crate::backup::backups_dir_for_book(&fx.book.path).exists(),
            "nothing may land in the local backups folder"
        );
        assert_no_sidecars(&fx.backups());
        assert!(
            has_unsaved_changes(&state).unwrap(),
            "migrated book is dirty"
        );
        assert_eq!(book_kind(&state).unwrap(), Some((fx.opts(None).kind, None)));
    }

    #[test]
    fn open_book_path_returns_the_open_connection_file() {
        let state = OpenBookState::new();
        assert_eq!(open_book_path(&state), None);

        let local = TempBook::new("book-path-local");
        let state = open_session(&local.path_str());
        assert_eq!(open_book_path(&state), Some(local.path.clone()));

        let fx = SharedFixture::new("book-path-shared");
        let state = fx.open(None);
        assert_eq!(open_book_path(&state), Some(fx.book.path.clone()));
    }

    #[test]
    fn open_with_fresh_book_is_not_dirty_and_local_open_is_local_kind() {
        let fx = SharedFixture::new("sh-fresh");
        let state = fx.open(None);
        assert!(!has_unsaved_changes(&state).unwrap());

        let local = TempBook::new("sh-local");
        let state = open_session(&local.path_str());
        assert_eq!(book_kind(&state).unwrap(), Some((BookKind::Local, None)));
        assert!(!has_unsaved_changes(&state).unwrap());
    }

    #[test]
    fn newer_book_is_read_only_for_both_kinds() {
        let fx = SharedFixture::new("sh-newer");
        {
            let state = fx.open(None);
            close_book(&state).unwrap();
            let conn = inspect(&fx.book.path);
            conn.pragma_update(None, "user_version", LATEST_VERSION + 1)
                .unwrap();
        }
        let state = fx.open(None);
        let (_, reason) = book_kind(&state).unwrap().unwrap();
        assert_eq!(reason.as_deref(), Some(NEWER_BOOK_REASON));
        assert!(matches!(
            insert_payee(&state, "x"),
            Err(BackendError::ReadOnlyBook(_))
        ));
        drop(state);

        let state = open_session(&fx.book.path_str());
        assert_eq!(
            book_kind(&state).unwrap(),
            Some((BookKind::Local, Some(NEWER_BOOK_REASON.to_string())))
        );
        assert!(matches!(
            insert_payee(&state, "x"),
            Err(BackendError::ReadOnlyBook(_))
        ));
    }

    #[test]
    fn newer_local_book_reads_work_writes_rejected_and_nothing_changes() {
        let local = TempBook::new("newer-local");
        {
            let state = open_session(&local.path_str());
            insert_payee(&state, "kept").unwrap();
            close_book(&state).unwrap();
            let conn = inspect(&local.path);
            conn.pragma_update(None, "user_version", LATEST_VERSION + 1)
                .unwrap();
        }
        let backups = crate::backup::backups_dir_for_book(&local.path);
        let before = std::fs::read_dir(&backups).map(|d| d.count()).unwrap_or(0);

        let state = open_session(&local.path_str());
        let (_, reason) = book_kind(&state).unwrap().unwrap();
        assert_eq!(reason.as_deref(), Some(NEWER_BOOK_REASON));
        assert_eq!(count(&state, "payees"), 1, "reads work");
        assert!(list_backups_impl(&state).is_ok());

        let ro = |r: Result<(), BackendError>| match r {
            Err(BackendError::ReadOnlyBook(reason)) => assert_eq!(reason, NEWER_BOOK_REASON),
            Err(other) => panic!("expected ReadOnlyBook, got {other}"),
            Ok(()) => panic!("expected ReadOnlyBook, got Ok"),
        };
        ro(insert_payee(&state, "x").map(|_| ()));
        ro(db_batch_impl(
            &state,
            &[BatchStatement {
                sql: "INSERT INTO payees (name) VALUES ('y')".into(),
                params: vec![],
            }],
        )
        .map(|_| ()));
        ro(backup_now_impl(&state, None).map(|_| ()));
        ro(restore_backup_impl(&state, "/nonexistent/backup.db"));
        assert_eq!(count(&state, "payees"), 1);
        drop(state);

        let after = std::fs::read_dir(&backups).map(|d| d.count()).unwrap_or(0);
        assert_eq!(before, after, "no pre-migration backup was created");
        let conn = inspect(&local.path);
        assert_eq!(user_version(&conn).unwrap(), LATEST_VERSION + 1);
        let n: i64 = conn
            .query_row("SELECT COUNT(*) FROM payees", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 1);
    }

    /// F15: a book saved by a newer fin-app (rollback-journal mode, so the
    /// `journal_mode=WAL` PRAGMA would rewrite the header) is opened without
    /// changing a single byte of the file or its modification time.
    #[test]
    fn open_book_with_newer_user_version_does_not_modify_the_file() {
        let book = TempBook::new("newer-bytes");
        fs::create_dir_all(book.path.parent().unwrap()).unwrap();
        {
            let conn = Connection::open(&book.path).unwrap();
            conn.pragma_update(None, "journal_mode", "DELETE").unwrap();
            conn.execute_batch("CREATE TABLE payees (id INTEGER PRIMARY KEY, name TEXT);")
                .unwrap();
            conn.pragma_update(None, "user_version", LATEST_VERSION + 1)
                .unwrap();
        }
        let bytes_before = fs::read(&book.path).unwrap();
        let mtime_before = fs::metadata(&book.path).unwrap().modified().unwrap();

        let state = open_session(&book.path_str());
        let (_, reason) = book_kind(&state).unwrap().unwrap();
        assert_eq!(reason.as_deref(), Some(NEWER_BOOK_REASON));
        drop(state);

        assert_eq!(
            bytes_before,
            fs::read(&book.path).unwrap(),
            "a newer book must not be modified on open (no journal_mode=WAL)"
        );
        assert_eq!(
            mtime_before,
            fs::metadata(&book.path).unwrap().modified().unwrap()
        );
    }

    #[test]
    fn current_local_book_is_writable_without_reason() {
        let local = TempBook::new("current-local");
        let state = open_session(&local.path_str());
        assert_eq!(book_kind(&state).unwrap(), Some((BookKind::Local, None)));
        insert_payee(&state, "x").unwrap();
    }

    #[test]
    fn restoring_a_newer_backup_reopens_read_only() {
        let local = TempBook::new("restore-newer");
        let state = open_session(&local.path_str());
        insert_payee(&state, "a").unwrap();
        let info = backup_now_impl(&state, None).unwrap();
        // Make the backup file itself newer than the app.
        {
            let conn = inspect(Path::new(&info.path));
            conn.pragma_update(None, "user_version", LATEST_VERSION + 1)
                .unwrap();
        }
        restore_backup_impl(&state, &info.path).unwrap();
        let (_, reason) = book_kind(&state).unwrap().unwrap();
        assert_eq!(reason.as_deref(), Some(NEWER_BOOK_REASON));
        assert!(matches!(
            insert_payee(&state, "b"),
            Err(BackendError::ReadOnlyBook(_))
        ));
    }

    #[test]
    fn read_only_rejects_writes_backup_restore_but_allows_reads_and_listing() {
        let fx = SharedFixture::new("sh-ro");
        let state = fx.open(None);
        let info = backup_now_impl(&state, None).unwrap();
        set_read_only(&state, Some("because".into())).unwrap();

        let ro = |r: Result<_, BackendError>| match r {
            Err(BackendError::ReadOnlyBook(reason)) => assert_eq!(reason, "because"),
            Err(other) => panic!("expected ReadOnlyBook, got {other}"),
            Ok(_) => panic!("expected ReadOnlyBook, got Ok"),
        };
        ro(insert_payee(&state, "x").map(|_| ()));
        ro(db_batch_impl(
            &state,
            &[BatchStatement {
                sql: "INSERT INTO payees (name) VALUES ('y')".into(),
                params: vec![],
            }],
        )
        .map(|_| ()));
        ro(backup_now_impl(&state, None).map(|_| ()));
        ro(restore_backup_impl(&state, &info.path));
        assert_eq!(count(&state, "payees"), 0, "no SQL ran");

        let err = with_conn(&state, |conn| {
            select_impl(conn, "INSERT INTO payees (name) VALUES ('z')", &[])
        })
        .expect_err("a write through db_select must fail under query_only");
        assert!(
            err.to_string().to_lowercase().contains("readonly"),
            "got: {err}"
        );

        assert_eq!(list_backups_impl(&state).unwrap().len(), 1);
    }

    #[test]
    fn set_read_only_toggles_and_needs_a_book() {
        let state = OpenBookState::new();
        assert!(matches!(
            set_read_only(&state, Some("r".into())),
            Err(BackendError::NoBookOpen)
        ));
        assert!(matches!(
            has_unsaved_changes(&state),
            Err(BackendError::NoBookOpen)
        ));
        assert!(book_kind(&state).unwrap().is_none());

        let fx = SharedFixture::new("sh-toggle");
        let state = fx.open(None);
        set_read_only(&state, Some("r".into())).unwrap();
        assert!(insert_payee(&state, "x").is_err());
        assert_eq!(book_kind(&state).unwrap().unwrap().1.as_deref(), Some("r"));
        set_read_only(&state, None).unwrap();
        assert_eq!(book_kind(&state).unwrap().unwrap().1, None);
        insert_payee(&state, "x").expect("writable again after clearing");
        with_conn(&state, |conn| {
            select_impl(conn, "INSERT INTO payees (name) VALUES ('ok')", &[]).map(|_| ())
        })
        .expect("query_only cleared");
    }

    #[test]
    fn dirty_tracking_follows_writes_saves_and_failures() {
        let fx = SharedFixture::new("sh-dirty");
        let state = fx.open(None);
        assert!(!has_unsaved_changes(&state).unwrap());

        // Zero rows affected still counts.
        db_execute_impl(&state, "UPDATE payees SET name = 'a' WHERE id = -1", &[]).unwrap();
        assert!(has_unsaved_changes(&state).unwrap());

        with_conn_saving(&state, |_| Ok(())).unwrap();
        assert!(!has_unsaved_changes(&state).unwrap());

        db_batch_impl(
            &state,
            &[BatchStatement {
                sql: "INSERT INTO payees (name) VALUES ('b')".into(),
                params: vec![],
            }],
        )
        .unwrap();
        assert!(has_unsaved_changes(&state).unwrap());

        let err = with_conn_saving(&state, |_| -> Result<(), BackendError> {
            Err(BackendError::Io("boom".into()))
        });
        assert!(err.is_err());
        assert!(
            has_unsaved_changes(&state).unwrap(),
            "a failed save keeps dirty"
        );

        // A failed write leaves a clean book clean.
        with_conn_saving(&state, |_| Ok(())).unwrap();
        assert!(db_execute_impl(&state, "INSERT INTO nope VALUES (1)", &[]).is_err());
        assert!(!has_unsaved_changes(&state).unwrap());
    }

    #[test]
    fn restore_in_shared_session_keeps_mode_and_uses_custom_backups_only() {
        let fx = SharedFixture::new("sh-restore");
        let state = fx.open(None);
        insert_payee(&state, "before").unwrap();
        let info = backup_now_impl(&state, None).unwrap();
        assert!(Path::new(&info.path).starts_with(fx.backups()));
        insert_payee(&state, "after").unwrap();
        with_conn_saving(&state, |_| Ok(())).unwrap();
        assert!(!has_unsaved_changes(&state).unwrap());

        restore_backup_impl(&state, &info.path).expect("restore should succeed");

        assert_eq!(count(&state, "payees"), 1, "restored to the backup content");
        assert!(has_unsaved_changes(&state).unwrap(), "restore marks dirty");
        assert_eq!(
            book_kind(&state).unwrap(),
            Some((fx.opts(None).kind, None)),
            "kind preserved"
        );
        // Safety backup + the manual one, only in the custom dir.
        assert_eq!(list_backups_impl(&state).unwrap().len(), 2);
        assert!(!crate::backup::backups_dir_for_book(&fx.book.path).exists());
        assert_no_sidecars(&fx.backups());
        assert!(
            !files_in(fx.book.path.parent().unwrap())
                .iter()
                .any(|n| n.contains("restore-probe")),
            "probe copy removed"
        );
        insert_payee(&state, "again").expect("still writable");
        assert_eq!(
            count(&state, "payees"),
            2,
            "session backups dir still the custom one"
        );
    }

    #[test]
    fn restore_failure_in_shared_session_reopens_with_same_mode() {
        let fx = SharedFixture::new("sh-restore-fail");
        let state = fx.open(None);
        let info = backup_now_impl(&state, None).unwrap();
        crate::backup::force_next_install_failure();

        let err = restore_backup_impl(&state, &info.path).expect_err("forced failure");
        assert!(matches!(err, BackendError::RestoreFailed(_)), "got {err}");
        assert_eq!(book_kind(&state).unwrap(), Some((fx.opts(None).kind, None)));
        assert!(!crate::backup::backups_dir_for_book(&fx.book.path).exists());
        assert_no_sidecars(&fx.backups());
    }

    #[test]
    fn shared_backup_now_and_migrating_open_leave_no_sidecars_in_share() {
        let fx = SharedFixture::new("sh-sidecars");
        make_v1_book(&fx.book.path);
        let state = fx.open(None);
        backup_now_impl(&state, None).unwrap();
        assert_eq!(
            files_in(&fx.backups()).len(),
            2,
            "precondition: the pre-migration and manual backups are in the share dir"
        );
        assert_no_sidecars(&fx.backups());
    }

    #[test]
    fn close_book_checkpoints_frees_the_slot_and_reports_path() {
        let state = OpenBookState::new();
        assert_eq!(close_book(&state).unwrap(), None);

        let fx = SharedFixture::new("sh-close");
        let state = fx.open(None);
        insert_payee(&state, "x").unwrap();
        // A second idle connection stops SQLite's checkpoint-on-last-close, so
        // only close_book's own checkpoint can empty the WAL.
        let other = inspect(&fx.book.path);
        let seen: i64 = other
            .query_row("SELECT COUNT(*) FROM payees", [], |r| r.get(0))
            .unwrap();
        assert_eq!(seen, 1);
        let wal = PathBuf::from(format!("{}-wal", fx.book.path.display()));
        assert!(
            fs::metadata(&wal).unwrap().len() > 0,
            "precondition: the WAL has bytes before close"
        );
        let closed = close_book(&state).unwrap();
        assert_eq!(closed, Some(fx.book.path.clone()));

        assert!(
            !wal.exists() || fs::metadata(&wal).unwrap().len() == 0,
            "no WAL bytes left after close"
        );
        let conn = inspect(&fx.book.path);
        let n: i64 = conn
            .query_row("SELECT COUNT(*) FROM payees", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 1, "data is in the main file");
        drop(conn);

        assert!(matches!(
            with_conn(&state, |_| Ok(())),
            Err(BackendError::NoBookOpen)
        ));
        open_book_with(&state, &fx.book.path, fx.opts(None)).expect("slot is free again");
    }

    #[test]
    fn open_book_with_enforces_absolute_path_and_single_book() {
        let state = OpenBookState::new();
        assert!(matches!(
            open_book_with(&state, Path::new("rel/book.db"), BookOptions::default()),
            Err(BackendError::PathNotAbsolute(_))
        ));
        let fx = SharedFixture::new("sh-twice");
        let state = fx.open(None);
        assert!(matches!(
            open_book_with(&state, &fx.book.path, fx.opts(None)),
            Err(BackendError::BookAlreadyOpen { .. })
        ));
    }

    #[test]
    fn open_book_impl_attaches_to_a_shared_kind_session() {
        let fx = SharedFixture::new("sh-attach");
        let state = fx.open(Some("ro"));
        let path = fx.book.path_str();
        assert_eq!(open_book_impl(&state, &path).unwrap(), path);
        assert_eq!(
            book_kind(&state).unwrap(),
            Some((fx.opts(None).kind, Some("ro".into()))),
            "attaching leaves the shared session untouched"
        );
        let err = with_conn(&state, |conn| {
            select_impl(conn, "INSERT INTO payees (name) VALUES ('z')", &[])
        })
        .expect_err("a book opened read-only runs under query_only");
        assert!(
            err.to_string().to_lowercase().contains("readonly"),
            "got: {err}"
        );
    }

    #[test]
    fn local_kind_with_custom_backups_dir_uses_it_for_every_backup() {
        let fx = SharedFixture::new("local-custom");
        make_v1_book(&fx.book.path);
        let custom = fx.backups();
        let state = OpenBookState::new();
        open_book_with(
            &state,
            &fx.book.path,
            BookOptions {
                kind: BookKind::Local,
                read_only: None,
                backups_dir: Some(custom.clone()),
            },
        )
        .unwrap();

        assert_eq!(files_in(&custom).len(), 1, "pre-migration backup in custom");
        assert!(!crate::backup::backups_dir_for_book(&fx.book.path).exists());
        assert_eq!(list_backups_impl(&state).unwrap().len(), 1);
        let info = backup_now_impl(&state, None).unwrap();
        assert!(Path::new(&info.path).starts_with(&custom));
        restore_backup_impl(&state, &info.path).expect("restore from the custom dir");
        assert!(!crate::backup::backups_dir_for_book(&fx.book.path).exists());
    }

    // ---- migration 0051 (stable 0.58 schema contract) ----

    fn v50_conn() -> Connection {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        apply_migrations(&mut conn, &MIGRATIONS[..50]).unwrap();
        conn
    }

    fn insert_txn(conn: &Connection, id: i64) {
        conn.execute(
            "INSERT INTO transactions (id, date) VALUES (?1, '2026-03-01')",
            [id],
        )
        .unwrap();
    }

    const GUID_A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const GUID_B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    #[test]
    fn migration_0051_keeps_every_push_link_with_its_book_hash() {
        let mut conn = v50_conn();
        insert_txn(&conn, 1);
        insert_txn(&conn, 2);
        conn.execute_batch(&format!(
            "INSERT INTO gnucash_pushes (id, book_path_hash, backup_path, transaction_count)
               VALUES (1, 'hash-one', '/tmp/b1', 1), (2, 'hash-two', '/tmp/b2', 1);
             INSERT INTO gnucash_push_links (transaction_id, push_id, txn_guid, content_hash)
               VALUES (1, 1, '{GUID_A}', 'c1'), (2, 2, '{GUID_B}', 'c2');"
        ))
        .unwrap();
        apply_migrations(&mut conn, &MIGRATIONS[50..]).unwrap();
        let rows: Vec<(i64, String, String, String)> = conn
            .prepare(
                "SELECT transaction_id, book_path_hash, txn_guid, content_hash
                 FROM gnucash_push_links ORDER BY transaction_id",
            )
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(
            rows,
            vec![
                (1, "hash-one".into(), GUID_A.into(), "c1".into()),
                (2, "hash-two".into(), GUID_B.into(), "c2".into()),
            ]
        );
        assert!(foreign_key_violations(&conn).unwrap().is_empty());
    }

    #[test]
    fn push_links_allow_one_link_per_transaction_and_book() {
        let conn = {
            let mut c = v50_conn();
            apply_migrations(&mut c, &MIGRATIONS[50..]).unwrap();
            c
        };
        insert_txn(&conn, 1);
        conn.execute_batch(
            "INSERT INTO gnucash_pushes (id, book_path_hash, backup_path, transaction_count)
               VALUES (1, 'hash-one', '/tmp/b1', 1), (2, 'hash-two', '/tmp/b2', 1);",
        )
        .unwrap();
        let link = |push: i64, book: &str, guid: &str| {
            conn.execute(
                "INSERT INTO gnucash_push_links
                   (transaction_id, push_id, book_path_hash, txn_guid, content_hash)
                 VALUES (1, ?1, ?2, ?3, 'c')",
                rusqlite::params![push, book, guid],
            )
        };
        link(1, "hash-one", GUID_A).unwrap();
        link(2, "hash-two", GUID_B).unwrap();
        assert!(
            link(1, "hash-one", "cccccccccccccccccccccccccccccccc").is_err(),
            "same (transaction, book) twice"
        );
        insert_txn(&conn, 2);
        let same_guid_other_book = conn.execute(
            "INSERT INTO gnucash_push_links
               (transaction_id, push_id, book_path_hash, txn_guid, content_hash)
             VALUES (2, 2, 'hash-two', ?1, 'c')",
            [GUID_A],
        );
        assert!(same_guid_other_book.is_ok(), "same guid, different book");
        let same_guid_same_book = conn.execute(
            "INSERT INTO gnucash_push_links
               (transaction_id, push_id, book_path_hash, txn_guid, content_hash)
             VALUES (2, 1, 'hash-one', ?1, 'c')",
            [GUID_A],
        );
        assert!(same_guid_same_book.is_err(), "same guid twice in one book");
        let idx: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master
                 WHERE type = 'index' AND name = 'idx_gnucash_push_links_push'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(idx, 1);
    }

    #[test]
    fn migration_0051_adds_month_guess_column_and_backfills_chunk_search() {
        let mut conn = v50_conn();
        conn.execute_batch(
            "INSERT INTO accounts (id, name, type, parent_id)
               VALUES (900, 'Sample Checking', 'ASSET', (SELECT id FROM accounts WHERE system_role = 'root_asset'));
             INSERT INTO statement_files
               (id, account_id, archived_path, sha256, original_name, source)
               VALUES (1, 900, 'a.pdf', 'h1', 'a.pdf', 'upload');
             INSERT INTO statement_chunks (file_id, page, ordinal, text, model, dims, embedding)
               VALUES (1, 1, 0, 'zebra crossing fee', 'm', 1, 'AAAA');",
        )
        .unwrap();
        apply_migrations(&mut conn, &MIGRATIONS[50..]).unwrap();
        let failed: Option<String> = conn
            .query_row(
                "SELECT month_guess_failed_hash FROM statement_files WHERE id = 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(failed, None);
        let hits = |q: &str| -> i64 {
            conn.query_row(
                "SELECT COUNT(*) FROM statement_chunks_fts WHERE statement_chunks_fts MATCH ?1",
                [q],
                |r| r.get(0),
            )
            .unwrap()
        };
        assert_eq!(hits("zebra"), 1, "backfill");
        conn.execute(
            "INSERT INTO statement_chunks (file_id, page, ordinal, text, model, dims, embedding)
             VALUES (1, 1, 1, 'giraffe fee', 'm', 1, 'AAAA')",
            [],
        )
        .unwrap();
        assert_eq!(hits("giraffe"), 1, "insert trigger");
        conn.execute(
            "UPDATE statement_chunks SET text = 'lion fee' WHERE ordinal = 1",
            [],
        )
        .unwrap();
        assert_eq!(hits("giraffe"), 0, "update trigger removes old text");
        assert_eq!(hits("lion"), 1, "update trigger adds new text");
        conn.execute("DELETE FROM statement_chunks WHERE ordinal = 1", [])
            .unwrap();
        assert_eq!(hits("lion"), 0, "delete trigger");
    }

    #[test]
    fn bundled_sqlite_has_fts5() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE VIRTUAL TABLE probe USING fts5(body);
             INSERT INTO probe (body) VALUES ('sample text');",
        )
        .unwrap();
        let n: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM probe WHERE probe MATCH 'sample'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(n, 1);
    }
}
