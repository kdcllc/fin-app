//! Enabling encryption on a book (setup, migration with verification and crash safety),
//! locking it, and publishing the key header of a shared book.
//!
//! Secrets never appear in errors or logs. The two setup commands are thin wrappers over
//! `_impl` functions that take a `&dyn SecretStore` so tests inject an in-memory store.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use tauri::{AppHandle, Manager, State};
use zeroize::Zeroizing;

use super::keys::{self, KeyHeader, RecoveryKey};
use super::sqlcipher::{self, VerifySnapshot};
use super::{
    device, BookCryptoError, BookKeyState, CryptoErrorKind, Dek, EnableOptions, EnableResult,
    SetupPrepared, UnlockedKey,
};
use crate::db::{self, OpenBookState};
use crate::outlook_store::{KeyringStore, SecretStore};
use crate::shared_book::{self, Env, SharedSession};
use crate::shared_types::BookKind;

/// A prepared setup lives this long.
const SETUP_TTL_SECS: u64 = 30 * 60;

type CryptoResult<T> = Result<T, BookCryptoError>;

fn err(kind: CryptoErrorKind, message: impl Into<String>) -> BookCryptoError {
    BookCryptoError::new(kind, message)
}

fn migration_failed(step: &str, why: impl std::fmt::Display) -> BookCryptoError {
    err(
        CryptoErrorKind::MigrationFailed,
        format!("encryption stopped at {step}: {why}"),
    )
}

// ---------------------------------------------------------------------------
// Pending setups
// ---------------------------------------------------------------------------

struct Pending {
    path: PathBuf,
    dek: Dek,
    header: KeyHeader,
    recovery_display: Zeroizing<String>,
    passphrase: Zeroizing<String>,
    confirm_indexes: [u8; 2],
    created_unix: u64,
}

/// Prepared setups held in memory under a random id.
#[derive(Default)]
pub(crate) struct SetupStore(Mutex<HashMap<String, Pending>>);

impl SetupStore {
    fn guard(&self) -> std::sync::MutexGuard<'_, HashMap<String, Pending>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }
}

fn global_setups() -> &'static SetupStore {
    static STORE: OnceLock<SetupStore> = OnceLock::new();
    STORE.get_or_init(SetupStore::default)
}

fn now_unix() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// The open book must be writable and plaintext; returns its path and kind.
fn require_plain_writable(book: &OpenBookState) -> CryptoResult<(PathBuf, BookKind)> {
    let (kind, read_only) =
        db::book_kind(book)?.ok_or_else(|| err(CryptoErrorKind::Io, "no book is open"))?;
    if read_only.is_some() {
        return Err(err(
            CryptoErrorKind::ReadOnly,
            "the book is open read-only; encryption needs a writable book",
        ));
    }
    let path =
        db::open_book_path(book).ok_or_else(|| err(CryptoErrorKind::Io, "no book is open"))?;
    if sqlcipher::is_encrypted_file(&path)? {
        return Err(err(
            CryptoErrorKind::AlreadyEncrypted,
            "this book is already encrypted",
        ));
    }
    Ok((path, kind))
}

fn random_confirm_indexes() -> CryptoResult<[u8; 2]> {
    let mut b = [0u8; 2];
    getrandom::fill(&mut b).map_err(|_| err(CryptoErrorKind::Io, "no secure random source"))?;
    let first = b[0] % 7;
    let step = 1 + b[1] % 6; // 1..=6, so the second index differs from the first
    Ok([first, (first + step) % 7])
}

pub(crate) fn prepare_setup_impl(
    book: &OpenBookState,
    setups: &SetupStore,
    path: &str,
    passphrase: &str,
    now: u64,
) -> CryptoResult<SetupPrepared> {
    let (open_path, _kind) = require_plain_writable(book)?;
    if open_path != Path::new(path) {
        return Err(err(
            CryptoErrorKind::Io,
            "the path is not the book that is open",
        ));
    }
    if !keys::check_passphrase(passphrase).acceptable {
        return Err(err(
            CryptoErrorKind::WeakPassphrase,
            "choose a longer or less common passphrase",
        ));
    }
    let dek = Dek::generate()?;
    let recovery = RecoveryKey::generate()?;
    let header = keys::new_header(&dek, passphrase, &recovery, false)?;
    let display = recovery.to_display();
    let confirm_indexes = random_confirm_indexes()?;
    let setup_id = uuid::Uuid::new_v4().to_string();
    let prepared = SetupPrepared {
        setup_id: setup_id.clone(),
        book_id: header.book_id.clone(),
        recovery_key: display.clone(),
        confirm_indexes,
        created_unix: now,
    };
    let mut map = setups.guard();
    map.retain(|_, p| now.saturating_sub(p.created_unix) <= SETUP_TTL_SECS);
    map.insert(
        setup_id,
        Pending {
            path: open_path,
            dek,
            header,
            recovery_display: Zeroizing::new(display),
            passphrase: Zeroizing::new(passphrase.to_string()),
            confirm_indexes,
            created_unix: now,
        },
    );
    Ok(prepared)
}

/// Normalize a typed recovery group: trimmed, upper case, no spaces or hyphens.
fn normalize_group(g: &str) -> String {
    g.chars()
        .filter(|c| !c.is_whitespace() && *c != '-')
        .collect::<String>()
        .to_uppercase()
}

fn confirm_matches(p: &Pending, confirm_groups: &[String]) -> bool {
    let groups: Vec<&str> = p.recovery_display.split('-').collect();
    if confirm_groups.len() != 2 {
        return false;
    }
    p.confirm_indexes
        .iter()
        .zip(confirm_groups)
        .all(|(idx, typed)| {
            groups
                .get(*idx as usize)
                .is_some_and(|g| normalize_group(g) == normalize_group(typed))
        })
}

// ---------------------------------------------------------------------------
// Fault injection (tests): stop as if the process died, no cleanup runs
// ---------------------------------------------------------------------------

/// Boundaries of `security_enable` where a test can simulate the process dying.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum FaultStep {
    S1,
    S2,
    S3,
    S4,
    /// After the plaintext copy and closing the connection, before the rename.
    S5a,
    /// After the rename, before the old plaintext `-wal`/`-shm` are removed.
    S5aRenamed,
    S5b,
    S6,
    S7,
    S8,
    /// The write of `.enc.tmp` fails (disk full); cleanup runs as for any failure.
    DiskFull,
}

#[cfg(test)]
std::thread_local! {
    static FAULT: std::cell::Cell<Option<FaultStep>> = const { std::cell::Cell::new(None) };
}

#[cfg(test)]
pub(crate) fn set_fault(step: Option<FaultStep>) {
    FAULT.with(|f| f.set(step));
}

#[cfg(test)]
fn crash_at(step: FaultStep) -> bool {
    FAULT.with(|f| f.get()) == Some(step)
}

#[cfg(not(test))]
fn crash_at(_step: FaultStep) -> bool {
    false
}

/// How `migrate` ended early: a simulated crash (no cleanup) or a real failure.
enum Stop {
    Crash,
    Fail(BookCryptoError),
}

impl From<BookCryptoError> for Stop {
    fn from(e: BookCryptoError) -> Self {
        Stop::Fail(e)
    }
}

fn crash_error() -> BookCryptoError {
    err(CryptoErrorKind::Io, "simulated crash")
}

// ---------------------------------------------------------------------------
// Enable
// ---------------------------------------------------------------------------

fn remove_plain_sidecars(path: &Path) {
    for ext in ["-wal", "-shm"] {
        let mut s = path.as_os_str().to_owned();
        s.push(ext);
        let _ = std::fs::remove_file(PathBuf::from(s));
    }
}

fn unique_premigration_path(path: &Path) -> PathBuf {
    let mut base = path.as_os_str().to_owned();
    base.push(".plaintext-premigration");
    let base = PathBuf::from(base);
    let mut candidate = base.clone();
    let mut n = 1;
    while candidate.exists() {
        let mut s = base.as_os_str().to_owned();
        s.push(format!("-{n}"));
        candidate = PathBuf::from(s);
        n += 1;
    }
    candidate
}

fn sync_path(path: &Path) -> std::io::Result<()> {
    std::fs::OpenOptions::new()
        .write(true)
        .open(path)?
        .sync_all()
}

fn cipher_checks(conn: &rusqlite::Connection) -> CryptoResult<()> {
    let integrity: String = conn.query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
    if integrity != "ok" {
        return Err(err(
            CryptoErrorKind::Sql,
            "the encrypted book failed integrity_check",
        ));
    }
    let mut stmt = conn.prepare("PRAGMA cipher_integrity_check")?;
    let mut rows = stmt.query([])?;
    if rows.next()?.is_some() {
        return Err(err(
            CryptoErrorKind::Sql,
            "the encrypted book failed cipher_integrity_check",
        ));
    }
    Ok(())
}

/// Steps 1-6 under one hold of the book mutex. Returns where the plaintext copy was kept.
fn migrate(
    env: &Env,
    keys_state: &BookKeyState,
    p: &Pending,
    app_data_dir: &Path,
    options: &EnableOptions,
    shared: bool,
) -> Result<PathBuf, Stop> {
    let mut slot = db::lock_slot(env.book);
    let path = slot
        .path()
        .ok_or_else(|| err(CryptoErrorKind::Io, "no book is open"))?;
    if path != p.path || slot.read_only().is_some() {
        return Err(Stop::Fail(err(
            CryptoErrorKind::Io,
            "the open book changed since the setup was prepared",
        )));
    }

    // 1. verified plaintext backup through the existing backup path
    slot.backup()
        .map_err(|e| migration_failed("step 1 (backup)", e))?;
    if crash_at(FaultStep::S1) {
        return Err(Stop::Crash);
    }

    // 2. checkpoint and snapshot
    let conn = slot
        .conn()
        .ok_or_else(|| err(CryptoErrorKind::Io, "no book is open"))?;
    conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
        .map_err(|e| migration_failed("step 2 (checkpoint)", e))?;
    let snapshot =
        VerifySnapshot::capture(conn).map_err(|e| migration_failed("step 2 (snapshot)", e))?;
    if crash_at(FaultStep::S2) {
        return Err(Stop::Crash);
    }

    // 3. encrypted copy beside the book, verified against the snapshot
    let tmp = db::migration_temp_path(&path);
    let _ = std::fs::remove_file(&tmp);
    let exported = (|| -> CryptoResult<()> {
        if crash_at(FaultStep::DiskFull) {
            let _ = std::fs::write(&tmp, b"partial");
            return Err(err(CryptoErrorKind::Io, "no space left on the device"));
        }
        sqlcipher::export_encrypted(conn, &tmp, &p.dek)?;
        sqlcipher::verify_encrypted(&tmp, &p.dek, &snapshot)
    })();
    if let Err(e) = exported {
        let _ = std::fs::remove_file(&tmp);
        return Err(Stop::Fail(migration_failed("step 3 (encrypted copy)", e)));
    }
    if crash_at(FaultStep::S3) {
        return Err(Stop::Crash);
    }

    // 4. header: sidecar and app-data mirror, re-read and unwrapped with the passphrase
    let mut header = p.header.clone();
    keys::set_convenience_enabled(&mut header, options.convenience_copy);
    let sidecar = keys::sidecar_path(&path);
    let mirror = keys::mirror_path(app_data_dir, &header.book_id);
    let wrote = (|| -> CryptoResult<()> {
        keys::write_header_atomic(&sidecar, &header)?;
        keys::write_header_atomic(&mirror, &header)?;
        let read_back = keys::read_header(&sidecar)?;
        let unwrapped = keys::unwrap_with_passphrase(&read_back, &p.passphrase)?;
        if unwrapped.expose() != p.dek.expose() {
            return Err(err(
                CryptoErrorKind::HeaderInvalid,
                "key header does not match",
            ));
        }
        Ok(())
    })();
    if let Err(e) = wrote {
        let _ = std::fs::remove_file(&tmp);
        let _ = std::fs::remove_file(&sidecar);
        let _ = std::fs::remove_file(&mirror);
        return Err(Stop::Fail(migration_failed("step 4 (key header)", e)));
    }
    if crash_at(FaultStep::S4) {
        return Err(Stop::Crash);
    }

    // 5a. keep the plaintext, close, replace the book atomically
    let kept = unique_premigration_path(&path);
    let copied = crate::backup::copy_contents(&path, &kept)
        .and_then(|_| sync_path(&kept))
        .map_err(|e| e.to_string());
    if let Err(e) = copied {
        let _ = std::fs::remove_file(&kept);
        let _ = std::fs::remove_file(&tmp);
        return Err(Stop::Fail(migration_failed("step 5a (plaintext copy)", e)));
    }
    let closed = slot
        .close()
        .ok_or_else(|| err(CryptoErrorKind::Io, "no book is open"))?;
    if crash_at(FaultStep::S5a) {
        return Err(Stop::Crash);
    }
    if let Err(e) = std::fs::rename(&tmp, &path) {
        let _ = std::fs::remove_file(&tmp);
        let _ = slot.reopen(&closed, false, None);
        return Err(Stop::Fail(migration_failed(
            "step 5a (replace the book)",
            e,
        )));
    }
    if crash_at(FaultStep::S5aRenamed) {
        return Err(Stop::Crash);
    }

    // From here the encrypted book is in place: failures reopen it keyed if they can.
    remove_plain_sidecars(&path);
    if crash_at(FaultStep::S5b) {
        return Err(Stop::Crash);
    }

    // 6. set the key, reopen keyed, check
    keys_state.set(UnlockedKey {
        book_id: header.book_id.clone(),
        book_path: path.clone(),
        dek: db::copy_dek(&p.dek),
    });
    let reopened = slot
        .reopen(&closed, shared, Some(&p.dek))
        .map_err(|e| e.to_string())
        .and_then(|()| {
            let conn = slot.conn().ok_or_else(|| "no book is open".to_string())?;
            cipher_checks(conn).map_err(|e| e.message)
        });
    if let Err(why) = reopened {
        if !slot.is_open() {
            let _ = slot.reopen(&closed, false, Some(&p.dek));
        }
        return Err(Stop::Fail(migration_failed("step 6 (reopen)", why)));
    }
    if crash_at(FaultStep::S6) {
        return Err(Stop::Crash);
    }
    Ok(kept)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn enable_impl(
    env: &Env,
    keys_state: &BookKeyState,
    setups: &SetupStore,
    app_data_dir: &Path,
    secrets: &dyn SecretStore,
    setup_id: &str,
    confirm_groups: &[String],
    options: &EnableOptions,
) -> CryptoResult<EnableResult> {
    let now = env.now_unix;
    let mut map = setups.guard();
    let Some(p) = map.get(setup_id) else {
        return Err(err(
            CryptoErrorKind::SetupExpired,
            "the setup expired; start again",
        ));
    };
    if now.saturating_sub(p.created_unix) > SETUP_TTL_SECS {
        map.remove(setup_id);
        return Err(err(
            CryptoErrorKind::SetupExpired,
            "the setup expired; start again",
        ));
    }
    if !confirm_matches(p, confirm_groups) {
        return Err(err(
            CryptoErrorKind::RecoveryConfirmMismatch,
            "the recovery key groups do not match",
        ));
    }
    let (_, kind) = require_plain_writable(env.book)?;
    let shared = matches!(kind, BookKind::Shared { .. });
    if shared && !options.other_computer_confirmed {
        return Err(err(
            CryptoErrorKind::OtherComputerNotConfirmed,
            "confirm that your other computer will be updated first",
        ));
    }

    let kept = match migrate(env, keys_state, p, app_data_dir, options, shared) {
        Ok(kept) => kept,
        Err(Stop::Crash) => return Err(crash_error()),
        Err(Stop::Fail(e)) => return Err(e),
    };

    // 7. shared mode: immediate write-back of the encrypted file and header
    if shared {
        if let Err(e) = shared_book::save_impl(env) {
            return Err(migration_failed(
                "step 7 (write back to the shared folder)",
                e,
            ));
        }
    }
    if crash_at(FaultStep::S7) {
        return Err(crash_error());
    }

    // 8. device cache and convenience copy: failures are reported, never fatal
    let book_id = p.header.book_id.clone();
    let device_remembered =
        options.remember_device && device::remember_device(secrets, &book_id, &p.dek).is_ok();
    let convenience_stored =
        options.convenience_copy && device::store_convenience(secrets, &book_id, &p.dek).is_ok();
    if crash_at(FaultStep::S8) {
        return Err(crash_error());
    }
    map.remove(setup_id);
    Ok(EnableResult {
        book_id,
        plaintext_kept_at: kept.to_string_lossy().into_owned(),
        device_remembered,
        convenience_stored,
    })
}

fn app_data_dir(app: &AppHandle) -> CryptoResult<PathBuf> {
    app.path()
        .app_data_dir()
        .map_err(|e| err(CryptoErrorKind::Io, e.to_string()))
}

/// Prepare enabling encryption: generate the data key and recovery key, hold the pending
/// setup, and return the recovery key to show once.
#[tauri::command(async)]
pub fn security_prepare_setup(
    book: State<'_, OpenBookState>,
    _keys: State<'_, BookKeyState>,
    path: String,
    passphrase: String,
) -> Result<SetupPrepared, BookCryptoError> {
    prepare_setup_impl(&book, global_setups(), &path, &passphrase, now_unix())
}

/// Confirm the recovery key and convert the book to an encrypted one.
#[tauri::command(async)]
pub fn security_enable(
    app: AppHandle,
    book: State<'_, OpenBookState>,
    keys: State<'_, BookKeyState>,
    setup_id: String,
    confirm_groups: Vec<String>,
    options: EnableOptions,
) -> Result<EnableResult, BookCryptoError> {
    let data_dir = app_data_dir(&app)?;
    let session = app.state::<SharedSession>();
    shared_book::with_env(&app, &book, &session, |env| {
        enable_impl(
            env,
            &keys,
            global_setups(),
            &data_dir,
            &KeyringStore,
            &setup_id,
            &confirm_groups,
            &options,
        )
    })
}

// ---------------------------------------------------------------------------
// Lock and publish
// ---------------------------------------------------------------------------

/// Close the open book: checkpoint, write a dirty shared book back, drop the connection.
/// The caller clears the key. No book open: `Ok(())`.
pub fn lock_book(app: &AppHandle) -> Result<(), BookCryptoError> {
    let book = app.state::<OpenBookState>();
    let session = app.state::<SharedSession>();
    shared_book::with_env(app, &book, &session, shared_book::lock_impl).map_err(Into::into)
}

/// Testable core of [`lock_book`].
pub(crate) fn lock_book_impl(env: &Env) -> Result<(), BookCryptoError> {
    shared_book::lock_impl(env).map_err(Into::into)
}

/// Copy the local key header sidecar to the share. Local books: `Ok(())`.
pub fn publish_header(app: &AppHandle) -> Result<(), BookCryptoError> {
    let book = app.state::<OpenBookState>();
    let session = app.state::<SharedSession>();
    shared_book::with_env(app, &book, &session, shared_book::publish_header_impl)
        .map_err(Into::into)
}

/// Testable core of [`publish_header`].
pub(crate) fn publish_header_impl(env: &Env) -> Result<(), BookCryptoError> {
    shared_book::publish_header_impl(env).map_err(Into::into)
}

#[cfg(test)]
#[path = "lifecycle_tests.rs"]
mod lifecycle_tests;

#[cfg(test)]
#[path = "migration_fault_tests.rs"]
mod migration_fault_tests;
