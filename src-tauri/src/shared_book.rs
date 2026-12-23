//! Shared-book session and Tauri commands.
//!
//! Composes the lock file (`shared_lock`), the working-copy sync
//! (`shared_sync`) and the book session hooks (`db`) into six commands and a
//! background heartbeat. Every command has an `_impl` taking an [`Env`] with
//! injected dependencies (book state, session, local root, identity, clock) so
//! the whole flow is testable without a Tauri runtime.
//!
//! Lock ordering: the session mutex is always taken before the book mutex
//! (the `db` helpers lock the book internally; `db_execute` and friends never
//! touch the session).

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tauri::{AppHandle, Manager, State};

use crate::book_crypto::BookKeyState;
use crate::db::{self, BackendError, OpenBookState};
use crate::shared_lock::{self, AcquireOutcome, HeartbeatOutcome};
use crate::shared_sync;
use crate::shared_types::{
    BookKind, BookModeName, BookOptions, Fingerprint, LocalCopyState, LockIdentity, LockInfo,
    OpenIntent, RecoveryChoice, SharedBookStatus, SharedOpenResult, SharedProbe, SharedState,
    SyncState, HEARTBEAT_INTERVAL_SECS, WRITE_BACK_INTERVAL_SECS,
};

const LOCK_LOST_REASON: &str = "another computer took over the shared book";
const MOVED_REASON: &str = "the book was moved to the shared folder; restart fin-app to open it";
const LOCAL_COPY_REASON: &str = "the shared folder cannot be reached; showing the last local copy";
const REASON_UNSAVED: &str = "unsaved_changes";
const REASON_SHARED_REPLACED: &str = "shared_replaced";
const CHOOSE_RECOVERY: &str = "choose how to recover the unsaved local changes";

/// Open shared book of this process (lock identity, timers, status).
pub(crate) struct SharedCtx {
    pub(crate) shared_path: PathBuf,
    pub(crate) local_dir: PathBuf,
    /// The book file the connection is open on (working copy or read-only snapshot).
    pub(crate) local_path: PathBuf,
    pub(crate) identity: LockIdentity,
    pub(crate) state: SharedState,
    pub(crate) holds_lock: bool,
    pub(crate) sync: Option<SyncState>,
    pub(crate) last_heartbeat_unix: u64,
    pub(crate) last_write_back_unix: Option<u64>,
    pub(crate) opened_at_unix: u64,
    pub(crate) read_only_reason: Option<String>,
    pub(crate) lock_holder: Option<LockInfo>,
    pub(crate) last_error: Option<String>,
    pub(crate) conflict_copy_path: Option<String>,
    pub(crate) conflict_copy_reason: Option<String>,
    /// A close failed and no write-back has succeeded since; the app-exit hook
    /// then leaves the lock and book alone (the user chose to keep them).
    pub(crate) close_failed: bool,
    /// Steps of an open that wait for the first keyed open (encrypted book opened with no key).
    pub(crate) deferred: Option<Deferred>,
    /// The book was locked (connection closed); the session keeps its share lock.
    pub(crate) locked: bool,
    /// The write-back at lock time failed: the next keyed open marks the book unsaved.
    pub(crate) needs_write_back: bool,
}

/// What an open of an encrypted shared book with no key leaves for the keyed open.
pub(crate) struct Deferred {
    write_back_after_open: Option<Option<Fingerprint>>,
    new_book: bool,
}

/// Managed state for the open shared book, if any.
pub struct SharedSession(Mutex<Option<SharedCtx>>);

impl SharedSession {
    pub fn new() -> Self {
        Self(Mutex::new(None))
    }
}

impl Default for SharedSession {
    fn default() -> Self {
        Self::new()
    }
}

/// Injected dependencies of every `_impl`.
pub(crate) struct Env<'a> {
    pub(crate) book: &'a OpenBookState,
    pub(crate) session: &'a SharedSession,
    pub(crate) local_root: &'a Path,
    pub(crate) identity: &'a LockIdentity,
    pub(crate) now_unix: u64,
}

fn lock_session(session: &SharedSession) -> MutexGuard<'_, Option<SharedCtx>> {
    session.0.lock().unwrap_or_else(|e| e.into_inner())
}

fn parent_of(path: &Path) -> PathBuf {
    match path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p.to_path_buf(),
        _ => PathBuf::from("."),
    }
}

fn folder_reachable(shared_path: &Path) -> bool {
    parent_of(shared_path).read_dir().is_ok()
}

fn require_absolute(path: &str) -> Result<PathBuf, BackendError> {
    let p = PathBuf::from(path);
    if p.is_absolute() {
        Ok(p)
    } else {
        Err(BackendError::PathNotAbsolute(path.to_string()))
    }
}

fn held_err(info: &LockInfo) -> BackendError {
    BackendError::SharedLockHeld {
        computer: info.computer.clone(),
        user: info.user.clone(),
        since_unix: info.opened_at_unix,
    }
}

fn is_dirty(env: &Env) -> bool {
    db::has_unsaved_changes(env.book).unwrap_or(false)
}

fn status_of(env: &Env, ctx: &SharedCtx) -> SharedBookStatus {
    let state = if ctx.state == SharedState::Saved && (ctx.needs_write_back || is_dirty(env)) {
        SharedState::Unsaved
    } else {
        ctx.state
    };
    SharedBookStatus {
        mode: BookModeName::Shared,
        shared_path: Some(ctx.shared_path.to_string_lossy().into_owned()),
        local_path: Some(ctx.local_path.to_string_lossy().into_owned()),
        state: Some(state),
        last_write_back_unix: ctx.last_write_back_unix,
        read_only_reason: ctx.read_only_reason.clone(),
        lock_holder: ctx.lock_holder.clone(),
        last_error: ctx.last_error.clone(),
        conflict_copy_path: ctx.conflict_copy_path.clone(),
        conflict_copy_reason: ctx.conflict_copy_reason.clone(),
    }
}

fn open_result(env: &Env, ctx: &SharedCtx) -> SharedOpenResult {
    SharedOpenResult {
        local_path: ctx.local_path.to_string_lossy().into_owned(),
        status: status_of(env, ctx),
    }
}

// ---------------------------------------------------------------------------
// probe / status
// ---------------------------------------------------------------------------

pub(crate) fn probe_impl(env: &Env, path: &str) -> Result<SharedProbe, BackendError> {
    let shared_path = require_absolute(path)?;
    let open_here = lock_session(env.session)
        .as_ref()
        .is_some_and(|ctx| ctx.shared_path == shared_path);
    let local_dir = shared_sync::local_dir_for(env.local_root, &shared_path);
    let has_local_copy = shared_sync::working_copy_path(&local_dir).is_file();
    let mut reachable = folder_reachable(&shared_path);
    let mut lock = None;
    if reachable {
        match shared_lock::read_lock(&shared_path) {
            Ok(l) => lock = l,
            Err(_) => reachable = false,
        }
    }
    let exists = reachable && shared_path.exists();
    let local = if reachable {
        shared_sync::classify_local(&local_dir, &shared_path)?
    } else {
        LocalCopyState::None
    };
    let lock_stale = lock
        .as_ref()
        .is_some_and(|l| shared_lock::is_stale(l, env.now_unix));
    let lock_is_own_computer = lock
        .as_ref()
        .is_some_and(|l| shared_lock::is_own_computer(l, env.identity));
    Ok(SharedProbe {
        shared_path: path.to_string(),
        reachable,
        exists,
        lock,
        lock_stale,
        lock_is_own_computer,
        local,
        has_local_copy,
        open_here,
    })
}

pub(crate) fn status_impl(env: &Env) -> Result<SharedBookStatus, BackendError> {
    let guard = lock_session(env.session);
    Ok(match guard.as_ref() {
        Some(ctx) => status_of(env, ctx),
        None => {
            // Lock order: session (held above) before book.
            let mut status = SharedBookStatus::local();
            if let Some((_, reason)) = db::book_kind(env.book)? {
                status.read_only_reason = reason;
            }
            status
        }
    })
}

// ---------------------------------------------------------------------------
// open
// ---------------------------------------------------------------------------

/// Open with no key held: an encrypted book follows the keyless path.
#[cfg(test)]
pub(crate) fn open_impl(
    env: &Env,
    path: &str,
    intent: OpenIntent,
    recovery: Option<RecoveryChoice>,
) -> Result<SharedOpenResult, BackendError> {
    open_impl_keyed(env, &BookKeyState::default(), path, intent, recovery)
}

pub(crate) fn open_impl_keyed(
    env: &Env,
    keys: &BookKeyState,
    path: &str,
    intent: OpenIntent,
    recovery: Option<RecoveryChoice>,
) -> Result<SharedOpenResult, BackendError> {
    let shared_path = require_absolute(path)?;
    let mut guard = lock_session(env.session);
    if let Some(ctx) = guard.as_ref() {
        if ctx.shared_path == shared_path {
            return Ok(open_result(env, ctx));
        }
        return Err(BackendError::BookAlreadyOpen {
            open_path: ctx.local_path.display().to_string(),
        });
    }
    if db::book_kind(env.book)?.is_some() {
        let open_path = db::with_conn(env.book, |conn| {
            Ok(conn.path().unwrap_or_default().to_string())
        })?;
        return Err(BackendError::BookAlreadyOpen { open_path });
    }
    // A book that needs a newer fin-app is refused before any lock or copy, for every intent.
    shared_sync::check_min_app_version(&shared_path)?;
    let ctx = match intent {
        OpenIntent::Write | OpenIntent::TakeOver => {
            open_for_write(env, keys, &shared_path, intent, recovery)?
        }
        OpenIntent::ReadOnly => open_shared_read_only(env, keys, &shared_path)?,
        OpenIntent::LocalCopyReadOnly => open_local_copy_read_only(env, keys, &shared_path)?,
    };
    let result = open_result(env, &ctx);
    *guard = Some(ctx);
    Ok(result)
}

fn shared_options(shared_path: &Path, read_only: Option<String>, backups: PathBuf) -> BookOptions {
    BookOptions {
        kind: BookKind::Shared {
            shared_path: shared_path.to_path_buf(),
        },
        read_only,
        backups_dir: Some(backups),
    }
}

fn open_for_write(
    env: &Env,
    keys: &BookKeyState,
    shared_path: &Path,
    intent: OpenIntent,
    recovery: Option<RecoveryChoice>,
) -> Result<SharedCtx, BackendError> {
    if !folder_reachable(shared_path) {
        return Err(BackendError::ShareUnreachable(
            parent_of(shared_path).display().to_string(),
        ));
    }
    // A book that needs a newer fin-app is refused before the lock or any copy.
    shared_sync::check_min_app_version(shared_path)?;
    let lock = acquire(env, shared_path, intent)?;
    match open_locked(env, keys, shared_path, recovery, lock) {
        Ok(ctx) => Ok(ctx),
        Err(e) => {
            // No book stays open and no lock stays held after a failed open.
            let _ = db::close_book(env.book);
            let _ = shared_lock::release(shared_path, env.identity);
            Err(e)
        }
    }
}

fn acquire(env: &Env, shared_path: &Path, intent: OpenIntent) -> Result<LockInfo, BackendError> {
    let me = env.identity;
    let outcome = if intent == OpenIntent::TakeOver {
        match shared_lock::read_lock(shared_path)? {
            // Never take over this session's own live lock (acquire is idempotent).
            Some(cur) if cur.lock_id != me.lock_id => {
                shared_lock::take_over(shared_path, me, &cur, env.now_unix)?
            }
            _ => shared_lock::try_acquire(shared_path, me, env.now_unix)?,
        }
    } else {
        shared_lock::try_acquire(shared_path, me, env.now_unix)?
    };
    match outcome {
        AcquireOutcome::Acquired(info) => Ok(info),
        AcquireOutcome::Held(info) => Err(held_err(&info)),
    }
}

fn remove_book_files(path: &Path) {
    let _ = std::fs::remove_file(path);
    for ext in ["-wal", "-shm", "-journal"] {
        let mut name = path.as_os_str().to_owned();
        name.push(ext);
        let _ = std::fs::remove_file(PathBuf::from(name));
    }
}

/// Keep an unknown working copy before a pull replaces it: a conflict copy
/// next to the share, or (when it is not a readable database) the file moved
/// aside under `<local_dir>/conflicts/unreadable-<now>.db`.
fn preserve_unknown_working_copy(
    working: &Path,
    shared_path: &Path,
    local_dir: &Path,
    computer: &str,
    now: u64,
) -> Result<PathBuf, BackendError> {
    if let Ok(copy) =
        shared_sync::save_conflict_copy(working, shared_path, local_dir, computer, now)
    {
        return Ok(copy);
    }
    let dir = local_dir.join("conflicts");
    std::fs::create_dir_all(&dir).map_err(|e| BackendError::Io(e.to_string()))?;
    let target = dir.join(format!("unreadable-{now}.db"));
    std::fs::rename(working, &target).map_err(|e| BackendError::Io(e.to_string()))?;
    for ext in ["-wal", "-shm", "-journal"] {
        let mut from = working.as_os_str().to_owned();
        from.push(ext);
        let from = PathBuf::from(from);
        if from.exists() {
            let mut to = target.as_os_str().to_owned();
            to.push(ext);
            std::fs::rename(&from, PathBuf::from(to))
                .map_err(|e| BackendError::Io(e.to_string()))?;
        }
    }
    Ok(target)
}

/// Lock held: recover the local copy, open it, and write back when recovery
/// requires it. On error the caller releases the lock and closes the book.
fn open_locked(
    env: &Env,
    keys: &BookKeyState,
    shared_path: &Path,
    recovery: Option<RecoveryChoice>,
    lock: LockInfo,
) -> Result<SharedCtx, BackendError> {
    let me = env.identity;
    let now = env.now_unix;
    let local_dir = shared_sync::local_dir_for(env.local_root, shared_path);
    let working = shared_sync::working_copy_path(&local_dir);
    let mut conflict_copy: Option<PathBuf> = None;
    let mut conflict_copy_reason: Option<String> = None;
    let mut sync: Option<SyncState> = None;
    // `Some(expected)`: write back right after opening with that expectation.
    let mut write_back_after_open: Option<Option<Fingerprint>> = None;
    let mut new_book = false;

    if !shared_path.exists() {
        if working.exists() || shared_sync::read_sync_state(&local_dir)?.is_some() {
            return Err(BackendError::SharedBookMissing(
                shared_path.display().to_string(),
            ));
        }
        new_book = true;
        write_back_after_open = Some(None);
    } else {
        let pull = |sync: &mut Option<SyncState>| -> Result<(), BackendError> {
            let st = shared_sync::pull_shared(shared_path, &working, &me.lock_id, now)?;
            shared_sync::write_sync_state(&local_dir, &st)?;
            *sync = Some(st);
            Ok(())
        };
        match shared_sync::classify_local(&local_dir, shared_path)? {
            LocalCopyState::Clean => {
                if shared_sync::replaced_outside_fin_app(&local_dir, shared_path)? {
                    // The clean copy would be lost to the pull: keep it first.
                    // A failure aborts the open before the working copy is touched.
                    conflict_copy = Some(shared_sync::save_conflict_copy(
                        &working,
                        shared_path,
                        &local_dir,
                        &me.computer,
                        now,
                    )?);
                    conflict_copy_reason = Some(REASON_SHARED_REPLACED.to_string());
                }
                pull(&mut sync)?
            }
            LocalCopyState::None => {
                // A working copy without a matching sync state is unknown: keep
                // a copy of it before the pull replaces it.
                if working.is_file() {
                    conflict_copy = Some(preserve_unknown_working_copy(
                        &working,
                        shared_path,
                        &local_dir,
                        &me.computer,
                        now,
                    )?);
                }
                pull(&mut sync)?
            }
            LocalCopyState::Unsaved {
                shared_unchanged: true,
                ..
            } => match recovery {
                Some(RecoveryChoice::WriteBackLocal) => {
                    let st = shared_sync::read_sync_state(&local_dir)?
                        .ok_or_else(|| BackendError::Io("sync state is missing".into()))?;
                    write_back_after_open = Some(Some(st.shared_fingerprint.clone()));
                    sync = Some(st);
                }
                Some(RecoveryChoice::DiscardLocal) => pull(&mut sync)?,
                _ => return Err(BackendError::SharedConflict(CHOOSE_RECOVERY.into())),
            },
            LocalCopyState::Unsaved {
                shared_unchanged: false,
                ..
            } => match recovery {
                Some(RecoveryChoice::KeepLocal) => {
                    conflict_copy = Some(shared_sync::save_conflict_copy(
                        shared_path,
                        shared_path,
                        &local_dir,
                        &me.computer,
                        now,
                    )?);
                    let fp = shared_sync::fingerprint(shared_path)?;
                    write_back_after_open = Some(Some(fp));
                    sync = shared_sync::read_sync_state(&local_dir)?;
                }
                Some(RecoveryChoice::KeepShared) => {
                    conflict_copy = Some(shared_sync::save_conflict_copy(
                        &working,
                        shared_path,
                        &local_dir,
                        &me.computer,
                        now,
                    )?);
                    pull(&mut sync)?;
                }
                _ => return Err(BackendError::SharedConflict(CHOOSE_RECOVERY.into())),
            },
        }
    }

    if conflict_copy.is_some() && conflict_copy_reason.is_none() {
        conflict_copy_reason = Some(REASON_UNSAVED.to_string());
    }

    let mut ctx = SharedCtx {
        shared_path: shared_path.to_path_buf(),
        local_dir,
        local_path: working.clone(),
        identity: me.clone(),
        state: SharedState::Saved,
        holds_lock: true,
        sync,
        last_heartbeat_unix: now,
        last_write_back_unix: None,
        opened_at_unix: now,
        read_only_reason: None,
        lock_holder: Some(lock),
        last_error: None,
        conflict_copy_path: conflict_copy.map(|p| p.to_string_lossy().into_owned()),
        conflict_copy_reason,
        close_failed: false,
        deferred: None,
        locked: false,
        needs_write_back: false,
    };

    let encrypted = crate::backup::is_encrypted(&working)?;
    let dek = keys.with_key_for(&working, |k| db::copy_dek(&k.dek));
    if encrypted && dek.is_none() {
        // No key held: the session holds the lock with no connection. The read-only check
        // and the write-back wait for the first keyed open of this path.
        ctx.deferred = Some(Deferred {
            write_back_after_open,
            new_book,
        });
        return Ok(ctx);
    }
    let pristine = encrypted && is_pristine(&ctx);
    db::open_book_with_dek(
        env.book,
        &working,
        shared_options(shared_path, None, parent_of(shared_path).join("backups")),
        dek.as_ref(),
    )?;
    after_open(env, &mut ctx, write_back_after_open, new_book, pristine)?;
    Ok(ctx)
}

/// True when the working copy is byte-equal to the copy last synced (a just-pulled,
/// unmodified encrypted copy).
fn is_pristine(ctx: &SharedCtx) -> bool {
    let Some(sync) = ctx.sync.as_ref() else {
        return false;
    };
    ctx.local_path.is_file()
        && shared_sync::sha256_of(&ctx.local_path)
            .map(|sha| sha == sync.local_sha256)
            .unwrap_or(false)
}

/// Steps that follow a successful open of the book: the newer-schema check and the
/// write-back the recovery or a new book asked for. For an encrypted copy that was pristine
/// the first keyed open (which switches the file to WAL) re-records the local hash so the
/// copy does not look modified.
fn after_open(
    env: &Env,
    ctx: &mut SharedCtx,
    write_back_after_open: Option<Option<Fingerprint>>,
    new_book: bool,
    pristine: bool,
) -> Result<(), BackendError> {
    let (_, read_only) = db::book_kind(env.book)?.ok_or(BackendError::NoBookOpen)?;
    if let Some(reason) = read_only {
        // Newer schema: open read-only and give the lock back.
        shared_lock::release(&ctx.shared_path, &ctx.identity)?;
        ctx.state = SharedState::ReadOnly;
        ctx.holds_lock = false;
        ctx.read_only_reason = Some(reason);
        ctx.lock_holder = None;
        return Ok(());
    }

    if pristine && !is_dirty(env) {
        // Fixes the sync state's local hash (header bytes the keyed open wrote).
        db::with_conn(env.book, |conn| {
            conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
                .map_err(|e| BackendError::Sqlite(e.to_string()))
        })?;
        if let Some(sync) = ctx.sync.as_mut() {
            shared_sync::rerecord_local_hash(&ctx.local_dir, &ctx.local_path, sync)?;
        }
    }

    if let Some(expected) = write_back_after_open {
        if let Err(e) = do_write_back(env, ctx, expected) {
            if new_book {
                let _ = db::close_book(env.book);
                remove_book_files(&ctx.local_path);
            }
            return Err(e);
        }
    }
    Ok(())
}

fn read_only_reason_for(lock: Option<&LockInfo>) -> String {
    match lock {
        Some(l) => format!("in use on {} ({})", l.computer, l.user),
        None => "opened as a snapshot".to_string(),
    }
}

/// Open a read-only snapshot when a key is held; with none, the encrypted snapshot stays
/// closed until the first keyed `open_book` of its path.
fn open_snapshot_if_keyed(
    env: &Env,
    keys: &BookKeyState,
    snapshot: &Path,
    opts: BookOptions,
) -> Result<(), BackendError> {
    if crate::backup::is_encrypted(snapshot)? {
        let Some(dek) = keys.with_key(|k| db::copy_dek(&k.dek)) else {
            return Ok(());
        };
        return db::open_book_with_dek(env.book, snapshot, opts, Some(&dek));
    }
    db::open_book_with(env.book, snapshot, opts)
}

fn open_shared_read_only(
    env: &Env,
    keys: &BookKeyState,
    shared_path: &Path,
) -> Result<SharedCtx, BackendError> {
    if !folder_reachable(shared_path) {
        return Err(BackendError::ShareUnreachable(
            parent_of(shared_path).display().to_string(),
        ));
    }
    if !shared_path.exists() {
        return Err(BackendError::SharedBookMissing(
            shared_path.display().to_string(),
        ));
    }
    let lock = shared_lock::read_lock(shared_path)?;
    let local_dir = shared_sync::local_dir_for(env.local_root, shared_path);
    let snapshot = shared_sync::readonly_snapshot_path(&local_dir);
    shared_sync::pull_shared(shared_path, &snapshot, &env.identity.lock_id, env.now_unix)?;
    let reason = read_only_reason_for(lock.as_ref());
    open_snapshot_if_keyed(
        env,
        keys,
        &snapshot,
        shared_options(
            shared_path,
            Some(reason.clone()),
            local_dir.join("readonly").join("backups"),
        ),
    )?;
    Ok(read_only_ctx(
        env,
        shared_path,
        local_dir,
        snapshot,
        reason,
        lock,
    ))
}

fn open_local_copy_read_only(
    env: &Env,
    keys: &BookKeyState,
    shared_path: &Path,
) -> Result<SharedCtx, BackendError> {
    let local_dir = shared_sync::local_dir_for(env.local_root, shared_path);
    let working = shared_sync::working_copy_path(&local_dir);
    if !working.is_file() {
        return Err(BackendError::Io(
            "no local copy of this shared book".to_string(),
        ));
    }
    let snapshot = shared_sync::readonly_snapshot_path(&local_dir);
    shared_sync::snapshot_file(&working, &snapshot)?;
    let reason = LOCAL_COPY_REASON.to_string();
    open_snapshot_if_keyed(
        env,
        keys,
        &snapshot,
        shared_options(
            shared_path,
            Some(reason.clone()),
            local_dir.join("readonly").join("backups"),
        ),
    )?;
    Ok(read_only_ctx(
        env,
        shared_path,
        local_dir,
        snapshot,
        reason,
        None,
    ))
}

fn read_only_ctx(
    env: &Env,
    shared_path: &Path,
    local_dir: PathBuf,
    local_path: PathBuf,
    reason: String,
    lock_holder: Option<LockInfo>,
) -> SharedCtx {
    SharedCtx {
        shared_path: shared_path.to_path_buf(),
        local_dir,
        local_path,
        identity: env.identity.clone(),
        state: SharedState::ReadOnly,
        holds_lock: false,
        sync: None,
        last_heartbeat_unix: env.now_unix,
        last_write_back_unix: None,
        opened_at_unix: env.now_unix,
        read_only_reason: Some(reason),
        lock_holder,
        last_error: None,
        conflict_copy_path: None,
        conflict_copy_reason: None,
        close_failed: false,
        deferred: None,
        locked: false,
        needs_write_back: false,
    }
}

// ---------------------------------------------------------------------------
// write-back, lock loss
// ---------------------------------------------------------------------------

/// Write the open book back to the share with an explicit expectation of the
/// shared file, reflecting the outcome in the context (R8).
fn do_write_back(
    env: &Env,
    ctx: &mut SharedCtx,
    expected: Option<Fingerprint>,
) -> Result<(), BackendError> {
    let lock_id = env.identity.lock_id.clone();
    let shared = ctx.shared_path.clone();
    // Lock ownership is re-read immediately before the shared file is replaced.
    let precheck = || -> Result<(), BackendError> {
        match shared_lock::read_lock(&shared)? {
            Some(info) if info.lock_id == lock_id => Ok(()),
            _ => Err(BackendError::LockLost),
        }
    };
    let result = db::with_conn_saving(env.book, |conn| {
        shared_sync::write_back(
            conn,
            &ctx.local_dir,
            &ctx.shared_path,
            expected.as_ref(),
            &lock_id,
            &env.identity.computer,
            env.now_unix,
            &precheck,
        )
    });
    match result {
        Ok(state) => {
            ctx.sync = Some(state);
            ctx.last_write_back_unix = Some(env.now_unix);
            ctx.state = SharedState::Saved;
            ctx.last_error = None;
            ctx.close_failed = false;
            Ok(())
        }
        Err(BackendError::LockLost) => {
            mark_lock_lost(env, ctx, None);
            Err(BackendError::LockLost)
        }
        Err(e) => {
            match &e {
                BackendError::SharedConflict(_) => ctx.state = SharedState::Conflict,
                BackendError::ShareUnreachable(_) => ctx.state = SharedState::ShareUnreachable,
                _ => {}
            }
            ctx.last_error = Some(e.to_string());
            Err(e)
        }
    }
}

fn write_back_step(env: &Env, ctx: &mut SharedCtx) -> Result<(), BackendError> {
    let expected = ctx.sync.as_ref().map(|s| s.shared_fingerprint.clone());
    do_write_back(env, ctx, expected)
}

/// The lock is gone: freeze the book read-only and keep unsaved edits as a
/// conflict copy. Never writes back again in this session.
fn mark_lock_lost(env: &Env, ctx: &mut SharedCtx, holder: Option<LockInfo>) {
    if ctx.state == SharedState::LockLost {
        return;
    }
    if let Err(e) = db::set_read_only(env.book, Some(LOCK_LOST_REASON.to_string())) {
        ctx.last_error = Some(e.to_string());
    }
    ctx.state = SharedState::LockLost;
    ctx.holds_lock = false;
    ctx.read_only_reason = Some(LOCK_LOST_REASON.to_string());
    ctx.lock_holder = holder.or_else(|| {
        shared_lock::read_lock(&ctx.shared_path)
            .ok()
            .flatten()
            .filter(|info| info.lock_id != ctx.identity.lock_id)
    });
    if is_dirty(env) {
        if crate::backup::is_encrypted(&ctx.local_path).unwrap_or(false) {
            // The encrypted conflict copy is a byte copy: flush the `-wal` into the file first.
            let _ = db::with_conn(env.book, |conn| {
                conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
                    .map_err(|e| BackendError::Sqlite(e.to_string()))
            });
        }
        match shared_sync::save_conflict_copy(
            &ctx.local_path,
            &ctx.shared_path,
            &ctx.local_dir,
            &ctx.identity.computer,
            env.now_unix,
        ) {
            Ok(copy) => {
                ctx.conflict_copy_path = Some(copy.to_string_lossy().into_owned());
                ctx.conflict_copy_reason = Some(REASON_UNSAVED.to_string());
            }
            Err(e) => ctx.last_error = Some(e.to_string()),
        }
    }
}

fn read_only_error(ctx: &SharedCtx) -> BackendError {
    BackendError::ReadOnlyBook(ctx.read_only_reason.clone().unwrap_or_default())
}

// ---------------------------------------------------------------------------
// save / close / tick
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// keyed open under a session, lock, publish header
// ---------------------------------------------------------------------------

/// The `open_book` command: attach to the book at `path`. When the shared session holds a
/// context for `path` with no connection (encrypted book opened keyless, or locked), the
/// book is opened keyed with the session's options and the deferred steps run now; any
/// failure closes the book, releases the share lock and clears the session.
pub(crate) fn open_book_with_session(
    book: &OpenBookState,
    keys: &BookKeyState,
    session: &SharedSession,
    path: &str,
) -> Result<String, BackendError> {
    let book_path = require_absolute(path)?;
    let mut guard = lock_session(session);
    let waiting = guard
        .as_ref()
        .is_some_and(|ctx| ctx.local_path == book_path)
        && db::book_kind(book)?.is_none();
    if !waiting {
        return db::open_book_impl_keyed(book, keys, path);
    }
    let Some(ctx) = guard.as_mut() else {
        return db::open_book_impl_keyed(book, keys, path);
    };
    let working = shared_sync::working_copy_path(&ctx.local_dir);
    let backups = if ctx.local_path == working {
        parent_of(&ctx.shared_path).join("backups")
    } else {
        ctx.local_dir.join("readonly").join("backups")
    };
    let encrypted = crate::backup::is_encrypted(&book_path)?;
    let dek = if encrypted {
        keys.with_key_for(&book_path, |k| db::copy_dek(&k.dek))
            .or_else(|| keys.with_key(|k| db::copy_dek(&k.dek)))
    } else {
        None
    };
    let opts = shared_options(&ctx.shared_path, ctx.read_only_reason.clone(), backups);
    let pristine = encrypted && ctx.deferred.is_some() && is_pristine(ctx);
    db::open_book_with_dek(book, &book_path, opts, dek.as_ref())?;
    ctx.locked = false;
    if ctx.needs_write_back {
        let _ = db::mark_dirty(book);
        ctx.needs_write_back = false;
    }
    if let Some(deferred) = ctx.deferred.take() {
        let identity = ctx.identity.clone();
        let local_dir = ctx.local_dir.clone();
        let env = Env {
            book,
            session,
            local_root: &local_dir,
            identity: &identity,
            now_unix: unix_now(),
        };
        if let Err(e) = after_open(
            &env,
            ctx,
            deferred.write_back_after_open,
            deferred.new_book,
            pristine,
        ) {
            let holds = ctx.holds_lock;
            let shared = ctx.shared_path.clone();
            let _ = db::close_book(book);
            if holds {
                let _ = shared_lock::release(&shared, &identity);
            }
            *guard = None;
            return Err(e);
        }
    }
    Ok(path.to_string())
}

/// Lock the open book: checkpoint, write a dirty shared book back now, drop the connection.
/// The shared session keeps its share lock and remembers it is locked. A failed write-back
/// still closes the connection, returns the error and keeps the unsaved state (the exit
/// backstop then leaves the lock for the recovery flow).
pub(crate) fn lock_impl(env: &Env) -> Result<(), BackendError> {
    let mut guard = lock_session(env.session);
    if db::book_kind(env.book)?.is_none() {
        return Ok(());
    }
    let mut write_err = None;
    if let Some(ctx) = guard.as_mut() {
        if ctx.holds_lock
            && !matches!(ctx.state, SharedState::ReadOnly | SharedState::LockLost)
            && is_dirty(env)
        {
            if let Err(e) = write_back_step(env, ctx) {
                ctx.close_failed = true;
                ctx.needs_write_back = true;
                write_err = Some(e);
            }
        }
        ctx.locked = true;
    }
    db::drop_book(env.book);
    match write_err {
        Some(e) => Err(e),
        None => Ok(()),
    }
}

/// Copy the local key header to the share under the held share lock (shared mode only).
pub(crate) fn publish_header_impl(env: &Env) -> Result<(), BackendError> {
    let guard = lock_session(env.session);
    let Some(ctx) = guard.as_ref() else {
        return Ok(());
    };
    if !ctx.holds_lock {
        return Err(BackendError::Io(
            "the share lock is not held; the key header was not published".into(),
        ));
    }
    match shared_lock::read_lock(&ctx.shared_path)? {
        Some(info) if info.lock_id == env.identity.lock_id => {}
        _ => return Err(BackendError::LockLost),
    }
    shared_sync::publish_header_to_share(&ctx.local_path, &ctx.shared_path)
}

pub(crate) fn save_impl(env: &Env) -> Result<SharedBookStatus, BackendError> {
    let mut guard = lock_session(env.session);
    let ctx = guard.as_mut().ok_or(BackendError::NotSharedBook)?;
    if !ctx.holds_lock || matches!(ctx.state, SharedState::ReadOnly | SharedState::LockLost) {
        return Err(read_only_error(ctx));
    }
    write_back_step(env, ctx)?;
    Ok(status_of(env, ctx))
}

pub(crate) fn close_impl(env: &Env) -> Result<SharedBookStatus, BackendError> {
    let mut guard = lock_session(env.session);
    if guard.is_none() {
        db::close_book(env.book)?;
        return Ok(SharedBookStatus::local());
    }
    let result = close_session(env, &mut guard);
    if result.is_err() {
        if let Some(ctx) = guard.as_mut() {
            ctx.close_failed = true;
        }
    }
    result
}

fn close_session(
    env: &Env,
    guard: &mut MutexGuard<'_, Option<SharedCtx>>,
) -> Result<SharedBookStatus, BackendError> {
    let Some(ctx) = guard.as_mut() else {
        return Ok(SharedBookStatus::local());
    };
    if !ctx.holds_lock {
        db::close_book(env.book)?;
        **guard = None;
        return Ok(SharedBookStatus::local());
    }
    if ctx.needs_write_back && db::book_kind(env.book)?.is_none() {
        // The lock-time write-back failed and the book is locked: keep the lock and session.
        return Err(BackendError::Io(
            "the book has unsaved changes that could not be written back; unlock it and save first"
                .to_string(),
        ));
    }
    let mut attempts = 0;
    while is_dirty(env) {
        if attempts == 3 {
            return Err(BackendError::Io(
                "the book kept changing while closing".to_string(),
            ));
        }
        attempts += 1;
        write_back_step(env, ctx)?;
    }
    // Close before releasing: a failed checkpoint keeps the book open and the
    // lock held, so the session is never half-closed.
    db::close_book(env.book)?;
    if let Err(e) = shared_lock::release(&ctx.shared_path, env.identity) {
        eprintln!("shared book: could not release the lock: {e}");
    }
    **guard = None;
    Ok(SharedBookStatus::local())
}

/// App-exit backstop: write back and release best-effort, unless a failed
/// close left the lock deliberately kept (or no shared book is open).
pub(crate) fn exit_impl(env: &Env) -> Result<(), BackendError> {
    {
        let guard = lock_session(env.session);
        match guard.as_ref() {
            None => return Ok(()),
            Some(ctx) if ctx.close_failed => return Ok(()),
            Some(_) => {}
        }
    }
    close_impl(env).map(|_| ())
}

pub(crate) fn tick(env: &Env) {
    let mut guard = lock_session(env.session);
    let Some(ctx) = guard.as_mut() else {
        return;
    };
    if !ctx.holds_lock || matches!(ctx.state, SharedState::ReadOnly | SharedState::LockLost) {
        return;
    }
    let now = env.now_unix;
    if now.saturating_sub(ctx.last_heartbeat_unix) >= HEARTBEAT_INTERVAL_SECS {
        match shared_lock::refresh(&ctx.shared_path, &ctx.identity, now) {
            Ok(HeartbeatOutcome::Refreshed(info)) => {
                ctx.last_heartbeat_unix = now;
                ctx.lock_holder = Some(info);
                if ctx.state == SharedState::ShareUnreachable {
                    ctx.state = SharedState::Saved;
                    ctx.last_error = None;
                }
            }
            Ok(HeartbeatOutcome::Lost(holder)) => {
                mark_lock_lost(env, ctx, holder);
                return;
            }
            Err(e) => {
                if matches!(e, BackendError::ShareUnreachable(_)) {
                    ctx.state = SharedState::ShareUnreachable;
                }
                ctx.last_error = Some(e.to_string());
            }
        }
    }
    let since = ctx.last_write_back_unix.unwrap_or(ctx.opened_at_unix);
    if ctx.state != SharedState::Conflict
        && is_dirty(env)
        && now.saturating_sub(since) >= WRITE_BACK_INTERVAL_SECS
    {
        // The outcome is reflected in the context; the next tick retries.
        let _ = write_back_step(env, ctx);
    }
}

// ---------------------------------------------------------------------------
// move to shared
// ---------------------------------------------------------------------------

pub(crate) fn move_to_shared_impl(env: &Env, target_dir: &str) -> Result<String, BackendError> {
    let guard = lock_session(env.session);
    let session_open = guard.is_some();
    match db::book_kind(env.book)? {
        None => return Err(BackendError::NoBookOpen),
        Some((BookKind::Shared { .. }, _)) => {
            return Err(BackendError::SharedConflict(
                "the book is already shared".into(),
            ))
        }
        Some((BookKind::Local, _)) if session_open => {
            return Err(BackendError::SharedConflict(
                "the book is already shared".into(),
            ))
        }
        Some((BookKind::Local, Some(reason))) if reason == db::NEWER_BOOK_REASON => {
            return Err(BackendError::ReadOnlyBook(reason))
        }
        Some((BookKind::Local, _)) => {}
    }
    let target = require_absolute(target_dir)?;
    let new_path = db::with_conn(env.book, |conn| {
        shared_sync::copy_book_to_share(conn, &target)
    })?;
    // No edit may land in the old local book before the restart.
    db::set_read_only(env.book, Some(MOVED_REASON.to_string()))?;
    Ok(new_path.to_string_lossy().into_owned())
}

// ---------------------------------------------------------------------------
// Tauri wiring
// ---------------------------------------------------------------------------

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

static IDENTITY: OnceLock<LockIdentity> = OnceLock::new();

pub(crate) fn with_env<T, E: From<BackendError>>(
    app: &AppHandle,
    book: &OpenBookState,
    session: &SharedSession,
    f: impl FnOnce(&Env) -> Result<T, E>,
) -> Result<T, E> {
    let local_root = app
        .path()
        .app_local_data_dir()
        .map_err(|e| BackendError::Io(e.to_string()))?;
    let identity = IDENTITY.get_or_init(|| {
        LockIdentity::current(&app.package_info().version.to_string(), &local_root)
    });
    let env = Env {
        book,
        session,
        local_root: &local_root,
        identity,
        now_unix: unix_now(),
    };
    f(&env)
}

/// Called on `RunEvent::Exit`: never panics, never blocks the exit on errors.
pub(crate) fn on_app_exit(app: &AppHandle) {
    let outcome = catch_unwind(AssertUnwindSafe(|| {
        let book = app.state::<OpenBookState>();
        let session = app.state::<SharedSession>();
        with_env(app, &book, &session, exit_impl)
    }));
    match outcome {
        Ok(Ok(())) => {}
        Ok(Err(e)) => eprintln!("shared book: exit write-back failed: {e}"),
        Err(_) => eprintln!("shared book: exit hook panicked"),
    }
}

/// Background loop: heartbeat the lock and write back when due. A panic in a
/// tick is caught and logged; the loop never holds the session mutex while
/// sleeping.
pub(crate) fn heartbeat_loop(app: AppHandle) {
    loop {
        std::thread::sleep(Duration::from_secs(HEARTBEAT_INTERVAL_SECS));
        let outcome = catch_unwind(AssertUnwindSafe(|| {
            let book = app.state::<OpenBookState>();
            let session = app.state::<SharedSession>();
            with_env::<(), BackendError>(&app, &book, &session, |env| {
                tick(env);
                Ok(())
            })
        }));
        match outcome {
            Ok(Ok(())) => {}
            Ok(Err(e)) => eprintln!("shared book heartbeat failed: {e}"),
            Err(_) => eprintln!("shared book heartbeat tick panicked"),
        }
    }
}

#[tauri::command(async)]
pub fn shared_book_probe(
    app: tauri::AppHandle,
    book: State<'_, OpenBookState>,
    session: State<'_, SharedSession>,
    path: String,
) -> Result<SharedProbe, BackendError> {
    with_env(&app, &book, &session, |env| probe_impl(env, &path))
}

#[tauri::command(async)]
pub fn shared_book_open(
    app: tauri::AppHandle,
    book: State<'_, OpenBookState>,
    session: State<'_, SharedSession>,
    keys: State<'_, BookKeyState>,
    path: String,
    intent: OpenIntent,
    recovery: Option<RecoveryChoice>,
) -> Result<SharedOpenResult, BackendError> {
    with_env(&app, &book, &session, |env| {
        open_impl_keyed(env, &keys, &path, intent, recovery)
    })
}

#[tauri::command(async)]
pub fn shared_book_status(
    app: tauri::AppHandle,
    book: State<'_, OpenBookState>,
    session: State<'_, SharedSession>,
) -> Result<SharedBookStatus, BackendError> {
    with_env(&app, &book, &session, status_impl)
}

#[tauri::command(async)]
pub fn shared_book_save(
    app: tauri::AppHandle,
    book: State<'_, OpenBookState>,
    session: State<'_, SharedSession>,
) -> Result<SharedBookStatus, BackendError> {
    with_env(&app, &book, &session, save_impl)
}

#[tauri::command(async)]
pub fn shared_book_close(
    app: tauri::AppHandle,
    book: State<'_, OpenBookState>,
    session: State<'_, SharedSession>,
) -> Result<SharedBookStatus, BackendError> {
    with_env(&app, &book, &session, close_impl)
}

#[tauri::command(async)]
pub fn move_book_to_shared(
    app: tauri::AppHandle,
    book: State<'_, OpenBookState>,
    session: State<'_, SharedSession>,
    target_dir: String,
) -> Result<String, BackendError> {
    with_env(&app, &book, &session, |env| {
        move_to_shared_impl(env, &target_dir)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::{Connection, OpenFlags};
    use std::fs;
    use std::sync::atomic::{AtomicU32, Ordering};

    const T0: u64 = 1_000_000;
    static COUNTER: AtomicU32 = AtomicU32::new(0);

    /// Temp root holding `share/`, `scratch/` and one local root per actor.
    struct Fx {
        root: PathBuf,
    }

    impl Fx {
        fn new() -> Fx {
            let n = COUNTER.fetch_add(1, Ordering::SeqCst);
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let root = std::env::temp_dir().join(format!(
                "fin-app-shared-book-{}-{n}-{nanos}",
                std::process::id()
            ));
            fs::create_dir_all(root.join("share")).unwrap();
            fs::create_dir_all(root.join("scratch")).unwrap();
            Fx { root }
        }
        fn share_dir(&self) -> PathBuf {
            self.root.join("share")
        }
        fn book(&self) -> PathBuf {
            self.share_dir().join("fin-app.db")
        }
        fn lock(&self) -> PathBuf {
            self.share_dir().join("fin-app.db.lock")
        }
        fn path(&self) -> String {
            self.book().to_string_lossy().into_owned()
        }
        /// Take the share folder away (and back) to simulate an outage.
        fn disconnect(&self) {
            fs::rename(self.share_dir(), self.root.join("share-away")).unwrap();
        }
        fn reconnect(&self) {
            fs::rename(self.root.join("share-away"), self.share_dir()).unwrap();
        }
        fn sha(&self, path: &Path) -> String {
            shared_sync::fingerprint(path).unwrap().sha256
        }
        /// Rows of `t_x` in a book file, read from a scratch copy (SQLite never
        /// opens a file under the share).
        fn rows(&self, file: &Path) -> Vec<String> {
            let n = COUNTER.fetch_add(1, Ordering::SeqCst);
            let copy = self.root.join("scratch").join(format!("copy-{n}.db"));
            fs::copy(file, &copy).unwrap();
            let conn =
                Connection::open_with_flags(&copy, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
            let mut stmt = conn.prepare("SELECT v FROM t_x ORDER BY rowid").unwrap();
            let out: Vec<String> = stmt
                .query_map([], |r| r.get(0))
                .unwrap()
                .map(|r| r.unwrap())
                .collect();
            out
        }
        fn conflict_files(&self) -> Vec<PathBuf> {
            let dir = self.share_dir().join("conflicts");
            let Ok(entries) = fs::read_dir(&dir) else {
                return Vec::new();
            };
            entries
                .map(|e| e.unwrap().path())
                .filter(|p| p.extension().is_some_and(|e| e == "db"))
                .collect()
        }
    }

    impl Drop for Fx {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    struct Actor {
        id: LockIdentity,
        root: PathBuf,
        book: OpenBookState,
        session: SharedSession,
    }

    fn actor(fx: &Fx, name: &str, id_char: char, computer: &str, user: &str) -> Actor {
        let root = fx.root.join(format!("local-{name}"));
        fs::create_dir_all(&root).unwrap();
        Actor {
            id: LockIdentity {
                lock_id: id_char.to_string().repeat(32),
                computer: computer.into(),
                user: user.into(),
                app_version: "0.4.0".into(),
                pid: 1,
            },
            root,
            book: OpenBookState::new(),
            session: SharedSession::new(),
        }
    }

    fn actor_a(fx: &Fx) -> Actor {
        actor(fx, "a", 'a', "PC-A", "ana")
    }

    fn actor_b(fx: &Fx) -> Actor {
        actor(fx, "b", 'b', "PC-B", "bob")
    }

    impl Actor {
        fn env(&self, now: u64) -> Env<'_> {
            Env {
                book: &self.book,
                session: &self.session,
                local_root: &self.root,
                identity: &self.id,
                now_unix: now,
            }
        }
        fn open(
            &self,
            fx: &Fx,
            intent: OpenIntent,
            recovery: Option<RecoveryChoice>,
            now: u64,
        ) -> Result<SharedOpenResult, BackendError> {
            open_impl(&self.env(now), &fx.path(), intent, recovery)
        }
        fn write(&self, fx: &Fx, now: u64) -> SharedOpenResult {
            self.open(fx, OpenIntent::Write, None, now).unwrap()
        }
        fn probe(&self, fx: &Fx, now: u64) -> SharedProbe {
            probe_impl(&self.env(now), &fx.path()).unwrap()
        }
        fn exec(&self, sql: &str) -> Result<db::ExecResult, BackendError> {
            db::db_execute_impl(&self.book, sql, &[])
        }
        fn insert(&self, v: &str) {
            self.exec(&format!("INSERT INTO t_x (v) VALUES ('{v}')"))
                .unwrap();
        }
        fn status(&self, now: u64) -> SharedBookStatus {
            status_impl(&self.env(now)).unwrap()
        }
        fn state(&self, now: u64) -> Option<SharedState> {
            self.status(now).state
        }
        fn tick(&self, now: u64) {
            tick(&self.env(now));
        }
        fn save(&self, now: u64) -> Result<SharedBookStatus, BackendError> {
            save_impl(&self.env(now))
        }
        fn close(&self, now: u64) -> Result<SharedBookStatus, BackendError> {
            close_impl(&self.env(now))
        }
        fn exit(&self, now: u64) -> Result<(), BackendError> {
            exit_impl(&self.env(now))
        }
        fn book_open(&self) -> bool {
            db::book_kind(&self.book).unwrap().is_some()
        }
        fn working_rows(&self) -> Vec<String> {
            db::with_conn(&self.book, |c| {
                let mut stmt = c.prepare("SELECT v FROM t_x ORDER BY rowid")?;
                let out: Vec<String> = stmt
                    .query_map([], |r| r.get(0))?
                    .map(|r| r.unwrap())
                    .collect();
                Ok(out)
            })
            .unwrap()
        }
    }

    /// A shared book holding table `t_x` with the row `base`; no lock, no local copies
    /// besides the seeding actor's own.
    fn seeded(fx: &Fx) {
        let s = actor(fx, "seed", 'f', "PC-S", "sam");
        s.write(fx, T0 - 100);
        s.exec("CREATE TABLE t_x (v TEXT)").unwrap();
        s.insert("base");
        s.close(T0 - 90).unwrap();
        assert!(fx.book().is_file());
        assert!(!fx.lock().exists());
    }

    fn backups_in(dir: &Path) -> usize {
        fs::read_dir(dir).map(|d| d.count()).unwrap_or(0)
    }

    // ---- probe -----------------------------------------------------------

    #[test]
    fn probe_empty_share_and_unreachable_and_relative() {
        let fx = Fx::new();
        let a = actor_a(&fx);
        let p = a.probe(&fx, T0);
        assert!(p.reachable && !p.exists && !p.has_local_copy && !p.open_here);
        assert!(p.lock.is_none() && !p.lock_stale && !p.lock_is_own_computer);
        assert_eq!(p.local, LocalCopyState::None);

        let p = probe_impl(&a.env(T0), "/nonexistent-fin-app-dir/fin-app.db").unwrap();
        assert!(!p.reachable && !p.exists && p.lock.is_none());
        assert_eq!(p.local, LocalCopyState::None);

        let err = probe_impl(&a.env(T0), "relative/fin-app.db").unwrap_err();
        assert!(matches!(err, BackendError::PathNotAbsolute(_)));
        assert!(!fx.lock().exists(), "probe never writes to the share");
    }

    #[test]
    fn probe_held_stale_and_own_computer() {
        let fx = Fx::new();
        seeded(&fx);
        let a = actor_a(&fx);
        a.write(&fx, T0);
        let b = actor_b(&fx);
        let p = b.probe(&fx, T0 + 10);
        assert!(p.exists && p.reachable);
        assert_eq!(p.lock.as_ref().unwrap().lock_id, a.id.lock_id);
        assert!(!p.lock_stale && !p.lock_is_own_computer && !p.open_here);
        let p = b.probe(&fx, T0 + 601);
        assert!(p.lock_stale);
        assert!(a.probe(&fx, T0 + 10).open_here);
        // Same computer and user, different process.
        let a2 = actor(&fx, "a2", 'c', "PC-A", "ana");
        let p = a2.probe(&fx, T0 + 10);
        assert!(p.lock_is_own_computer && !p.lock_stale);
    }

    // ---- open ------------------------------------------------------------

    #[test]
    fn new_shared_book_on_empty_share_is_created_and_written_back() {
        let fx = Fx::new();
        let a = actor_a(&fx);
        let r = a.write(&fx, T0);
        assert_eq!(r.status.state, Some(SharedState::Saved));
        assert_eq!(r.status.mode, BookModeName::Shared);
        assert!(fx.book().is_file(), "written back immediately");
        let lock = shared_lock::read_lock(&fx.book()).unwrap().unwrap();
        assert_eq!(lock.lock_id, a.id.lock_id);
        let local_dir = shared_sync::local_dir_for(&a.root, &fx.book());
        assert!(shared_sync::working_copy_path(&local_dir).is_file());
        let sync = shared_sync::read_sync_state(&local_dir).unwrap().unwrap();
        assert_eq!(sync.shared_fingerprint.sha256, fx.sha(&fx.book()));
        assert_eq!(r.status.last_write_back_unix, Some(T0));
        // The backups folder of a shared book lives on the share.
        let info = db::backup_now_impl(&a.book, None).unwrap();
        assert!(Path::new(&info.path).starts_with(fx.share_dir().join("backups")));
    }

    #[test]
    fn second_computer_write_is_lock_held_and_read_only_rejects_edits() {
        let fx = Fx::new();
        seeded(&fx);
        let a = actor_a(&fx);
        a.write(&fx, T0);
        let b = actor_b(&fx);
        let err = b.open(&fx, OpenIntent::Write, None, T0 + 5).unwrap_err();
        match &err {
            BackendError::SharedLockHeld { computer, user, .. } => {
                assert_eq!((computer.as_str(), user.as_str()), ("PC-A", "ana"));
            }
            other => panic!("expected SharedLockHeld, got {other:?}"),
        }
        assert!(err.to_string().starts_with("the shared book is in use on"));
        assert!(!b.book_open());
        assert_eq!(
            shared_lock::read_lock(&fx.book()).unwrap().unwrap().lock_id,
            a.id.lock_id,
            "lock untouched"
        );

        let r = b.open(&fx, OpenIntent::ReadOnly, None, T0 + 6).unwrap();
        assert_eq!(r.status.state, Some(SharedState::ReadOnly));
        assert_eq!(
            r.status.read_only_reason.as_deref(),
            Some("in use on PC-A (ana)")
        );
        assert_eq!(r.status.lock_holder.as_ref().unwrap().lock_id, a.id.lock_id);
        assert!(r.local_path.contains("readonly"));
        let err = b.exec("INSERT INTO t_x (v) VALUES ('nope')").unwrap_err();
        assert!(matches!(err, BackendError::ReadOnlyBook(_)));
        assert_eq!(b.working_rows(), vec!["base".to_string()]);
    }

    #[test]
    fn read_only_without_lock_has_plain_reason() {
        let fx = Fx::new();
        seeded(&fx);
        let b = actor_b(&fx);
        let r = b.open(&fx, OpenIntent::ReadOnly, None, T0).unwrap();
        assert_eq!(
            r.status.read_only_reason.as_deref(),
            Some("opened as a snapshot")
        );
        assert!(r.status.lock_holder.is_none());
        assert!(!fx.lock().exists());
        assert!(b.save(T0).is_err());
    }

    #[test]
    fn reopen_same_path_returns_same_session_and_changes_nothing() {
        let fx = Fx::new();
        seeded(&fx);
        let a = actor_a(&fx);
        let first = a.write(&fx, T0);
        a.insert("dirty");
        let lock_bytes = fs::read(fx.lock()).unwrap();
        let shared_sha = fx.sha(&fx.book());
        let again = a
            .open(
                &fx,
                OpenIntent::ReadOnly,
                Some(RecoveryChoice::DiscardLocal),
                T0 + 5,
            )
            .unwrap();
        assert_eq!(again.local_path, first.local_path);
        assert_eq!(again.status.state, Some(SharedState::Unsaved));
        assert_eq!(fs::read(fx.lock()).unwrap(), lock_bytes);
        assert_eq!(fx.sha(&fx.book()), shared_sha);
        assert!(db::has_unsaved_changes(&a.book).unwrap());
        assert_eq!(
            a.working_rows(),
            vec!["base".to_string(), "dirty".to_string()]
        );
        assert!(a.probe(&fx, T0 + 6).open_here);
        // A different shared path is refused.
        let other = fx.share_dir().join("other.db");
        let err =
            open_impl(&a.env(T0), other.to_str().unwrap(), OpenIntent::Write, None).unwrap_err();
        assert!(matches!(err, BackendError::BookAlreadyOpen { .. }));
    }

    #[test]
    fn open_with_another_book_open_is_refused_before_locking() {
        let fx = Fx::new();
        seeded(&fx);
        let a = actor_a(&fx);
        let local = fx.root.join("local-book.db");
        db::open_book_impl(&a.book, local.to_str().unwrap()).unwrap();
        let err = a.open(&fx, OpenIntent::Write, None, T0).unwrap_err();
        assert!(matches!(err, BackendError::BookAlreadyOpen { .. }));
        assert!(!fx.lock().exists());
        assert!(a.book_open(), "the other book stays open");
    }

    #[test]
    fn open_errors_leave_no_lock_and_no_book() {
        let fx = Fx::new();
        seeded(&fx);
        // Unsaved local edits with no recovery choice.
        let a = actor_a(&fx);
        a.write(&fx, T0);
        a.insert("local-only");
        drop(a);
        let a = actor(&fx, "a", 'c', "PC-A", "ana");
        let err = a
            .open(&fx, OpenIntent::TakeOver, None, T0 + 30)
            .unwrap_err();
        assert!(matches!(err, BackendError::SharedConflict(_)));
        assert!(!fx.lock().exists(), "taken-over lock is released again");
        assert!(!a.book_open());
        assert!(a.session.0.lock().unwrap().is_none());
        // An unreachable share fails before any lock is touched.
        fx.disconnect();
        let err = a.open(&fx, OpenIntent::Write, None, T0 + 31).unwrap_err();
        assert!(matches!(err, BackendError::ShareUnreachable(_)));
        assert!(!a.book_open());
        fx.reconnect();
        assert!(!fx.lock().exists());
    }

    #[test]
    fn newer_schema_opens_read_only_without_lock() {
        let fx = Fx::new();
        seeded(&fx);
        let scratch = fx.root.join("scratch").join("newer.db");
        fs::copy(fx.book(), &scratch).unwrap();
        {
            let conn = Connection::open(&scratch).unwrap();
            conn.pragma_update(None, "user_version", 9999).unwrap();
        }
        fs::copy(&scratch, fx.book()).unwrap();
        let a = actor_a(&fx);
        let r = a.write(&fx, T0);
        assert_eq!(r.status.state, Some(SharedState::ReadOnly));
        assert!(r
            .status
            .read_only_reason
            .as_deref()
            .unwrap()
            .contains("newer version"));
        assert!(!fx.lock().exists());
        assert!(matches!(
            a.exec("INSERT INTO t_x (v) VALUES ('x')").unwrap_err(),
            BackendError::ReadOnlyBook(_)
        ));
        assert!(matches!(
            a.save(T0).unwrap_err(),
            BackendError::ReadOnlyBook(_)
        ));
        a.close(T0 + 1).unwrap();
        assert!(!a.book_open());
    }

    #[test]
    fn missing_shared_file_with_local_copy_is_reported_and_nothing_changes() {
        let fx = Fx::new();
        seeded(&fx);
        let a = actor_a(&fx);
        a.write(&fx, T0);
        a.close(T0 + 1).unwrap();
        let local_dir = shared_sync::local_dir_for(&a.root, &fx.book());
        let working = shared_sync::working_copy_path(&local_dir);
        let working_sha = fx.sha(&working);
        let sync_before = shared_sync::read_sync_state(&local_dir).unwrap();
        fs::remove_file(fx.book()).unwrap();

        let err = a.open(&fx, OpenIntent::Write, None, T0 + 2).unwrap_err();
        assert!(matches!(err, BackendError::SharedBookMissing(_)), "{err:?}");
        assert!(!fx.book().exists(), "no shared file created");
        assert!(!fx.lock().exists());
        assert!(!a.book_open());
        assert_eq!(fx.sha(&working), working_sha);
        assert_eq!(
            shared_sync::read_sync_state(&local_dir).unwrap(),
            sync_before
        );
        // The probe reports the same folder as reachable but empty.
        let p = a.probe(&fx, T0 + 3);
        assert!(p.reachable && !p.exists && p.has_local_copy);
    }

    #[test]
    fn local_copy_read_only_with_share_removed() {
        let fx = Fx::new();
        seeded(&fx);
        let a = actor_a(&fx);
        // No working copy yet.
        let err = a
            .open(&fx, OpenIntent::LocalCopyReadOnly, None, T0)
            .unwrap_err();
        assert!(matches!(&err, BackendError::Io(m) if m == "no local copy of this shared book"));
        a.write(&fx, T0);
        a.insert("kept");
        a.close(T0 + 1).unwrap();
        fx.disconnect();
        let r = a
            .open(&fx, OpenIntent::LocalCopyReadOnly, None, T0 + 2)
            .unwrap();
        assert_eq!(r.status.state, Some(SharedState::ReadOnly));
        assert_eq!(
            r.status.read_only_reason.as_deref(),
            Some("the shared folder cannot be reached; showing the last local copy")
        );
        assert_eq!(
            a.working_rows(),
            vec!["base".to_string(), "kept".to_string()]
        );
        assert!(matches!(
            a.exec("DELETE FROM t_x").unwrap_err(),
            BackendError::ReadOnlyBook(_)
        ));
        fx.reconnect();
    }

    // ---- clean baseline --------------------------------------------------

    #[test]
    fn open_without_edits_then_close_or_drop_reopens_clean() {
        let fx = Fx::new();
        seeded(&fx);
        let a = actor_a(&fx);
        a.write(&fx, T0);
        a.close(T0 + 1).unwrap();
        assert_eq!(a.probe(&fx, T0 + 2).local, LocalCopyState::Clean);
        // Dropped session: no close, lock left behind.
        a.write(&fx, T0 + 3);
        drop(a);
        let a2 = actor(&fx, "a", 'c', "PC-A", "ana");
        let p = a2.probe(&fx, T0 + 4);
        assert_eq!(p.local, LocalCopyState::Clean);
        assert!(p.lock_is_own_computer);
        let r = a2.open(&fx, OpenIntent::TakeOver, None, T0 + 5).unwrap();
        assert_eq!(r.status.state, Some(SharedState::Saved));
    }

    // ---- write-back timing ----------------------------------------------

    #[test]
    fn unsaved_status_and_timed_write_back() {
        let fx = Fx::new();
        seeded(&fx);
        let a = actor_a(&fx);
        a.write(&fx, T0);
        assert_eq!(a.state(T0), Some(SharedState::Saved));
        a.insert("edit");
        assert_eq!(a.state(T0 + 1), Some(SharedState::Unsaved));
        let before = fx.sha(&fx.book());
        let wb = fx.share_dir().join("backups").join("write-back");
        let wb_before = backups_in(&wb);

        a.tick(T0 + 299);
        assert_eq!(fx.sha(&fx.book()), before, "no write-back at +299 s");
        assert_eq!(a.state(T0 + 299), Some(SharedState::Unsaved));

        a.tick(T0 + 300);
        assert_ne!(fx.sha(&fx.book()), before, "write-back at +300 s");
        assert_eq!(backups_in(&wb), wb_before + 1);
        assert_eq!(a.state(T0 + 300), Some(SharedState::Saved));
        assert_eq!(a.status(T0 + 300).last_write_back_unix, Some(T0 + 300));
        assert_eq!(
            fx.rows(&fx.book()),
            vec!["base".to_string(), "edit".to_string()]
        );
        // The heartbeat moved with the ticks.
        let lock = shared_lock::read_lock(&fx.book()).unwrap().unwrap();
        assert_eq!(lock.heartbeat_at_unix, T0 + 299);
    }

    #[test]
    fn save_writes_immediately() {
        let fx = Fx::new();
        seeded(&fx);
        let a = actor_a(&fx);
        a.write(&fx, T0);
        a.insert("now");
        let before = fx.sha(&fx.book());
        let st = a.save(T0 + 2).unwrap();
        assert_eq!(st.state, Some(SharedState::Saved));
        assert_ne!(fx.sha(&fx.book()), before);
        assert_eq!(
            fx.rows(&fx.book()),
            vec!["base".to_string(), "now".to_string()]
        );
        // Not a shared session.
        let local = actor_b(&fx);
        assert!(matches!(
            local.save(T0).unwrap_err(),
            BackendError::NotSharedBook
        ));
    }

    #[test]
    fn unreachable_share_sets_state_and_recovers_on_next_refresh() {
        let fx = Fx::new();
        seeded(&fx);
        let a = actor_a(&fx);
        a.write(&fx, T0);
        a.insert("edit");
        fx.disconnect();
        a.tick(T0 + 60);
        assert_eq!(a.state(T0 + 60), Some(SharedState::ShareUnreachable));
        assert!(a.status(T0 + 60).last_error.is_some());
        // Write-back is retried (and fails) while unreachable; the book stays dirty.
        a.tick(T0 + 400);
        assert_eq!(a.state(T0 + 400), Some(SharedState::ShareUnreachable));
        assert!(db::has_unsaved_changes(&a.book).unwrap());
        fx.reconnect();
        a.tick(T0 + 460);
        assert_eq!(a.state(T0 + 460), Some(SharedState::Saved));
        assert_eq!(
            fx.rows(&fx.book()),
            vec!["base".to_string(), "edit".to_string()]
        );
    }

    #[test]
    fn conflict_state_stops_automatic_write_backs() {
        let fx = Fx::new();
        seeded(&fx);
        let a = actor_a(&fx);
        a.write(&fx, T0);
        a.insert("edit");
        // Someone replaces the shared file behind the lock.
        fs::write(fx.book(), b"replaced by someone else").unwrap();
        a.tick(T0 + 300);
        assert_eq!(a.state(T0 + 300), Some(SharedState::Conflict));
        assert!(a.status(T0 + 300).last_error.is_some());
        // No further automatic write-backs, and the book stays dirty.
        a.tick(T0 + 900);
        assert_eq!(a.state(T0 + 900), Some(SharedState::Conflict));
        assert_eq!(fs::read(fx.book()).unwrap(), b"replaced by someone else");
        assert!(db::has_unsaved_changes(&a.book).unwrap());
        // An explicit save reports the conflict too, and close keeps the session.
        assert!(matches!(
            a.save(T0 + 901).unwrap_err(),
            BackendError::SharedConflict(_)
        ));
        assert!(a.close(T0 + 902).is_err());
        assert!(a.book_open());
    }

    // ---- lock loss -------------------------------------------------------

    #[test]
    fn take_over_makes_next_tick_lock_lost_with_conflict_copy() {
        let fx = Fx::new();
        seeded(&fx);
        let a = actor_a(&fx);
        a.write(&fx, T0);
        a.insert("a-unsaved");
        let b = actor_b(&fx);
        // Not yet stale: refused.
        assert!(matches!(
            b.open(&fx, OpenIntent::TakeOver, None, T0 + 600)
                .unwrap_err(),
            BackendError::SharedLockHeld { .. }
        ));
        b.open(&fx, OpenIntent::TakeOver, None, T0 + 601).unwrap();
        a.tick(T0 + 602);
        let st = a.status(T0 + 602);
        assert_eq!(st.state, Some(SharedState::LockLost));
        assert_eq!(st.lock_holder.unwrap().lock_id, b.id.lock_id);
        assert_eq!(
            st.read_only_reason.as_deref(),
            Some("another computer took over the shared book")
        );
        assert!(matches!(
            a.exec("INSERT INTO t_x (v) VALUES ('x')").unwrap_err(),
            BackendError::ReadOnlyBook(_)
        ));
        let copy = PathBuf::from(st.conflict_copy_path.expect("conflict copy"));
        assert!(copy.is_file());
        assert_eq!(
            fx.rows(&copy),
            vec!["base".to_string(), "a-unsaved".to_string()]
        );
        // B's lock is untouched and A never writes back again.
        assert_eq!(
            shared_lock::read_lock(&fx.book()).unwrap().unwrap().lock_id,
            b.id.lock_id
        );
        let before = fx.sha(&fx.book());
        a.tick(T0 + 1200);
        assert_eq!(fx.sha(&fx.book()), before);
        assert!(matches!(
            a.save(T0 + 1201).unwrap_err(),
            BackendError::ReadOnlyBook(_)
        ));
        // Closing a lost session closes the book and leaves B's lock alone.
        a.close(T0 + 1202).unwrap();
        assert!(!a.book_open());
        assert_eq!(
            shared_lock::read_lock(&fx.book()).unwrap().unwrap().lock_id,
            b.id.lock_id
        );
    }

    #[test]
    fn save_after_take_over_is_blocked_by_the_ownership_check() {
        let fx = Fx::new();
        seeded(&fx);
        let a = actor_a(&fx);
        a.write(&fx, T0);
        a.insert("a-edit");
        let b = actor_b(&fx);
        b.open(&fx, OpenIntent::TakeOver, None, T0 + 601).unwrap();
        let before = fx.sha(&fx.book());
        // A has not ticked yet: the write-back precheck must still catch it.
        let err = a.save(T0 + 602).unwrap_err();
        assert!(matches!(err, BackendError::LockLost), "{err:?}");
        assert_eq!(fx.sha(&fx.book()), before, "shared file untouched");
        assert_eq!(a.state(T0 + 602), Some(SharedState::LockLost));
        assert!(a.status(T0 + 602).conflict_copy_path.is_some());
        assert!(matches!(
            a.exec("INSERT INTO t_x (v) VALUES ('x')").unwrap_err(),
            BackendError::ReadOnlyBook(_)
        ));
    }

    #[test]
    fn lock_removed_counts_as_lost() {
        let fx = Fx::new();
        seeded(&fx);
        let a = actor_a(&fx);
        a.write(&fx, T0);
        fs::remove_file(fx.lock()).unwrap();
        a.tick(T0 + 60);
        assert_eq!(a.state(T0 + 60), Some(SharedState::LockLost));
        assert!(a.status(T0 + 60).lock_holder.is_none());
    }

    // ---- close -----------------------------------------------------------

    #[test]
    fn close_writes_back_and_releases_the_lock() {
        let fx = Fx::new();
        seeded(&fx);
        let a = actor_a(&fx);
        a.write(&fx, T0);
        a.insert("closing");
        let st = a.close(T0 + 10).unwrap();
        assert_eq!(st.mode, BookModeName::Local);
        assert!(!fx.lock().exists());
        assert!(!a.book_open());
        assert!(a.session.0.lock().unwrap().is_none());
        assert_eq!(
            fx.rows(&fx.book()),
            vec!["base".to_string(), "closing".to_string()]
        );
        assert_eq!(a.probe(&fx, T0 + 11).local, LocalCopyState::Clean);
        // Closing with nothing open is fine.
        assert_eq!(a.close(T0 + 12).unwrap().mode, BookModeName::Local);
    }

    #[test]
    fn close_failure_keeps_lock_session_and_book() {
        let fx = Fx::new();
        seeded(&fx);
        let a = actor_a(&fx);
        a.write(&fx, T0);
        a.insert("unsaved");
        fx.disconnect();
        let err = a.close(T0 + 10).unwrap_err();
        assert!(matches!(err, BackendError::ShareUnreachable(_)), "{err:?}");
        fx.reconnect();
        assert!(a.book_open());
        assert!(db::has_unsaved_changes(&a.book).unwrap());
        assert_eq!(a.status(T0 + 11).mode, BookModeName::Shared);
        assert_eq!(
            shared_lock::read_lock(&fx.book()).unwrap().unwrap().lock_id,
            a.id.lock_id,
            "lock kept"
        );
        assert_eq!(a.state(T0 + 11), Some(SharedState::ShareUnreachable));
        // Once reachable again the close succeeds.
        a.close(T0 + 12).unwrap();
        assert!(!fx.lock().exists());
        assert_eq!(
            fx.rows(&fx.book()),
            vec!["base".to_string(), "unsaved".to_string()]
        );
    }

    // ---- crash recovery --------------------------------------------------

    #[test]
    fn crash_recovery_probe_write_and_take_over_choices() {
        let fx = Fx::new();
        seeded(&fx);
        let a = actor_a(&fx);
        a.write(&fx, T0);
        a.insert("crash-edit");
        let before = fx.sha(&fx.book());
        drop(a); // crash: no close, lock stays

        let a2 = actor(&fx, "a", 'c', "PC-A", "ana");
        let p = a2.probe(&fx, T0 + 30);
        assert!(p.lock_is_own_computer && !p.lock_stale);
        assert!(matches!(
            p.local,
            LocalCopyState::Unsaved {
                shared_unchanged: true,
                ..
            }
        ));
        let err = a2.open(&fx, OpenIntent::Write, None, T0 + 31).unwrap_err();
        assert!(matches!(err, BackendError::SharedLockHeld { .. }));
        assert!(
            fx.lock().exists(),
            "A's old lock untouched by a refused Write"
        );

        let err = a2
            .open(&fx, OpenIntent::TakeOver, None, T0 + 32)
            .unwrap_err();
        assert!(matches!(err, BackendError::SharedConflict(_)));
        assert!(!fx.lock().exists(), "lock released after the failed open");
        assert!(!a2.book_open());
        assert_eq!(fx.sha(&fx.book()), before);

        let r = a2
            .open(
                &fx,
                OpenIntent::TakeOver,
                Some(RecoveryChoice::WriteBackLocal),
                T0 + 40,
            )
            .unwrap();
        assert_eq!(r.status.state, Some(SharedState::Saved));
        assert_ne!(fx.sha(&fx.book()), before);
        assert_eq!(
            fx.rows(&fx.book()),
            vec!["base".to_string(), "crash-edit".to_string()]
        );
        assert_eq!(
            shared_lock::read_lock(&fx.book()).unwrap().unwrap().lock_id,
            a2.id.lock_id
        );
    }

    #[test]
    fn crash_recovery_discard_local_pulls_the_shared_book() {
        let fx = Fx::new();
        seeded(&fx);
        let a = actor_a(&fx);
        a.write(&fx, T0);
        a.insert("discard-me");
        drop(a);
        let a2 = actor(&fx, "a", 'c', "PC-A", "ana");
        a2.open(
            &fx,
            OpenIntent::TakeOver,
            Some(RecoveryChoice::DiscardLocal),
            T0 + 40,
        )
        .unwrap();
        assert_eq!(a2.working_rows(), vec!["base".to_string()]);
        assert_eq!(fx.rows(&fx.book()), vec!["base".to_string()]);
    }

    /// A edits and crashes; B takes over, edits and closes (shared changed).
    /// Returns A's restarted process (new identity, same local root).
    fn diverged(fx: &Fx) -> Actor {
        seeded(fx);
        let a = actor_a(fx);
        a.write(fx, T0);
        a.insert("a-edit");
        drop(a);
        let b = actor_b(fx);
        b.open(fx, OpenIntent::TakeOver, None, T0 + 601).unwrap();
        b.insert("b-edit");
        b.close(T0 + 602).unwrap();
        assert!(!fx.lock().exists());
        actor(fx, "a", 'c', "PC-A", "ana")
    }

    #[test]
    fn diverged_without_choice_is_a_conflict() {
        let fx = Fx::new();
        let a2 = diverged(&fx);
        let p = a2.probe(&fx, T0 + 700);
        assert!(matches!(
            p.local,
            LocalCopyState::Unsaved {
                shared_unchanged: false,
                ..
            }
        ));
        let err = a2.open(&fx, OpenIntent::Write, None, T0 + 700).unwrap_err();
        assert!(matches!(err, BackendError::SharedConflict(_)));
        assert!(!fx.lock().exists());
        assert!(!a2.book_open());
        // A choice that does not fit the situation is not accepted either.
        let err = a2
            .open(
                &fx,
                OpenIntent::Write,
                Some(RecoveryChoice::WriteBackLocal),
                T0 + 701,
            )
            .unwrap_err();
        assert!(matches!(err, BackendError::SharedConflict(_)));
        assert!(fx.conflict_files().is_empty());
    }

    #[test]
    fn keep_local_saves_the_shared_version_and_writes_back_local() {
        let fx = Fx::new();
        let a2 = diverged(&fx);
        let r = a2
            .open(
                &fx,
                OpenIntent::Write,
                Some(RecoveryChoice::KeepLocal),
                T0 + 700,
            )
            .unwrap();
        let files = fx.conflict_files();
        assert_eq!(files.len(), 1);
        assert_eq!(
            fx.rows(&files[0]),
            vec!["base".to_string(), "b-edit".to_string()]
        );
        assert_eq!(
            r.status.conflict_copy_path.as_deref(),
            Some(files[0].to_str().unwrap())
        );
        assert_eq!(
            fx.rows(&fx.book()),
            vec!["base".to_string(), "a-edit".to_string()]
        );
        assert_eq!(r.status.state, Some(SharedState::Saved));
    }

    #[test]
    fn keep_shared_saves_the_local_version_and_pulls_shared() {
        let fx = Fx::new();
        let a2 = diverged(&fx);
        let shared_before = fx.sha(&fx.book());
        let r = a2
            .open(
                &fx,
                OpenIntent::Write,
                Some(RecoveryChoice::KeepShared),
                T0 + 700,
            )
            .unwrap();
        let files = fx.conflict_files();
        assert_eq!(files.len(), 1);
        assert_eq!(
            fx.rows(&files[0]),
            vec!["base".to_string(), "a-edit".to_string()]
        );
        assert_eq!(
            r.status.conflict_copy_path.as_deref(),
            Some(files[0].to_str().unwrap())
        );
        assert_eq!(fx.sha(&fx.book()), shared_before, "shared untouched");
        assert_eq!(
            a2.working_rows(),
            vec!["base".to_string(), "b-edit".to_string()]
        );
        assert_eq!(r.status.state, Some(SharedState::Saved));
    }

    // ---- move to shared --------------------------------------------------

    #[test]
    fn move_to_shared_copies_and_freezes_the_local_book() {
        let fx = Fx::new();
        let a = actor_a(&fx);
        let local = fx.root.join("local-book").join("fin-app.db");
        db::open_book_impl(&a.book, local.to_str().unwrap()).unwrap();
        a.exec("CREATE TABLE t_x (v TEXT)").unwrap();
        a.insert("moved");
        let target = fx.share_dir();
        let moved = move_to_shared_impl(&a.env(T0), target.to_str().unwrap()).unwrap();
        assert!(Path::new(&moved).ends_with("fin-app.db"));
        assert_eq!(fx.rows(Path::new(&moved)), vec!["moved".to_string()]);
        let err = a.exec("INSERT INTO t_x (v) VALUES ('late')").unwrap_err();
        assert!(matches!(&err, BackendError::ReadOnlyBook(r) if r.contains("restart fin-app")));
        // A second move finds the book at the target.
        let err = move_to_shared_impl(&a.env(T0), target.to_str().unwrap()).unwrap_err();
        assert!(matches!(err, BackendError::SharedTargetExists(_)));
    }

    fn make_newer_local(a: &Actor, local: &Path) {
        db::open_book_impl(&a.book, local.to_str().unwrap()).unwrap();
        db::close_book(&a.book).unwrap();
        let conn = Connection::open(local).unwrap();
        let v: i64 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        conn.pragma_update(None, "user_version", v + 1).unwrap();
        drop(conn);
        db::open_book_impl(&a.book, local.to_str().unwrap()).unwrap();
    }

    #[test]
    fn local_status_reports_the_newer_book_reason() {
        let fx = Fx::new();
        let a = actor_a(&fx);
        assert_eq!(a.status(T0), SharedBookStatus::local(), "no book open");
        let local = fx.root.join("local-book").join("fin-app.db");
        db::open_book_impl(&a.book, local.to_str().unwrap()).unwrap();
        assert_eq!(a.status(T0), SharedBookStatus::local(), "writable book");
        db::close_book(&a.book).unwrap();
        make_newer_local(&a, &local);
        let status = a.status(T0);
        assert_eq!(
            status.read_only_reason.as_deref(),
            Some(db::NEWER_BOOK_REASON)
        );
        let expected = SharedBookStatus {
            read_only_reason: status.read_only_reason.clone(),
            ..SharedBookStatus::local()
        };
        assert_eq!(status, expected);
    }

    #[test]
    fn move_to_shared_rejects_a_newer_local_book_before_copying() {
        let fx = Fx::new();
        let a = actor_a(&fx);
        let local = fx.root.join("local-book").join("fin-app.db");
        make_newer_local(&a, &local);
        let target = fx.share_dir();
        let err = move_to_shared_impl(&a.env(T0), target.to_str().unwrap()).unwrap_err();
        assert!(matches!(&err, BackendError::ReadOnlyBook(r) if r == db::NEWER_BOOK_REASON));
        assert!(!fx.book().exists(), "nothing was copied to the share");
    }

    #[test]
    fn failed_move_leaves_the_book_writable() {
        let fx = Fx::new();
        seeded(&fx); // the target already holds a book
        let a = actor_a(&fx);
        let local = fx.root.join("local-book").join("fin-app.db");
        db::open_book_impl(&a.book, local.to_str().unwrap()).unwrap();
        a.exec("CREATE TABLE t_x (v TEXT)").unwrap();
        let err = move_to_shared_impl(&a.env(T0), fx.share_dir().to_str().unwrap()).unwrap_err();
        assert!(matches!(err, BackendError::SharedTargetExists(_)));
        a.insert("still-writable");
        assert_eq!(a.working_rows(), vec!["still-writable".to_string()]);
    }

    #[test]
    fn move_to_shared_preconditions() {
        let fx = Fx::new();
        seeded(&fx);
        let a = actor_a(&fx);
        let target = fx.share_dir();
        let t = target.to_str().unwrap();
        assert!(matches!(
            move_to_shared_impl(&a.env(T0), t).unwrap_err(),
            BackendError::NoBookOpen
        ));
        a.write(&fx, T0);
        assert!(matches!(
            move_to_shared_impl(&a.env(T0), t).unwrap_err(),
            BackendError::SharedConflict(_)
        ));
        a.close(T0 + 1).unwrap();
        let local = fx.root.join("local-book").join("fin-app.db");
        db::open_book_impl(&a.book, local.to_str().unwrap()).unwrap();
        assert!(matches!(
            move_to_shared_impl(&a.env(T0), "relative/dir").unwrap_err(),
            BackendError::PathNotAbsolute(_)
        ));
    }

    #[test]
    fn refresh_restores_saved_state_when_the_share_is_back() {
        let fx = Fx::new();
        seeded(&fx);
        let a = actor_a(&fx);
        a.write(&fx, T0);
        fx.disconnect();
        a.tick(T0 + 60);
        assert_eq!(a.state(T0 + 60), Some(SharedState::ShareUnreachable));
        fx.reconnect();
        a.tick(T0 + 120);
        // Nothing was dirty, so only the refresh can have restored the state.
        assert!(!db::has_unsaved_changes(&a.book).unwrap());
        let st = a.status(T0 + 120);
        assert_eq!(st.state, Some(SharedState::Saved));
        assert!(st.last_error.is_none());
        assert_eq!(st.last_write_back_unix, None, "no write-back ran");
    }

    #[test]
    fn tick_is_a_no_op_for_a_read_only_session() {
        let fx = Fx::new();
        seeded(&fx);
        let a = actor_a(&fx);
        a.write(&fx, T0);
        let b = actor_b(&fx);
        b.open(&fx, OpenIntent::ReadOnly, None, T0 + 1).unwrap();
        let before = b.status(T0 + 1);
        assert_eq!(before.state, Some(SharedState::ReadOnly));
        let lock_bytes = fs::read(fx.lock()).unwrap();
        b.tick(T0 + 400);
        assert_eq!(b.status(T0 + 400), before);
        assert_eq!(fs::read(fx.lock()).unwrap(), lock_bytes);
    }

    #[test]
    fn take_over_of_own_live_lock_reacquires_it() {
        let fx = Fx::new();
        seeded(&fx);
        let a = actor_a(&fx);
        a.write(&fx, T0);
        // The session is gone but this process's lock is still on the share
        // (a release that failed on close).
        *a.session.0.lock().unwrap() = None;
        db::close_book(&a.book).unwrap();
        assert_eq!(
            shared_lock::read_lock(&fx.book()).unwrap().unwrap().lock_id,
            a.id.lock_id
        );
        let r = a.open(&fx, OpenIntent::TakeOver, None, T0 + 5).unwrap();
        assert_eq!(r.status.state, Some(SharedState::Saved));
        assert_eq!(
            shared_lock::read_lock(&fx.book()).unwrap().unwrap().lock_id,
            a.id.lock_id
        );
    }

    #[test]
    fn failed_first_write_back_of_a_new_book_leaves_nothing_behind() {
        let fx = Fx::new();
        let a = actor_a(&fx);
        // A folder squatting on the share temp name makes the first write-back fail.
        let squat = fx.share_dir().join(".fin-app.db.aaaaaaaa.tmp");
        fs::create_dir(&squat).unwrap();
        let err = a.open(&fx, OpenIntent::Write, None, T0).unwrap_err();
        assert!(matches!(err, BackendError::Io(_)), "{err:?}");
        assert!(!fx.lock().exists());
        assert!(!a.book_open());
        assert!(!fx.book().exists());
        let local_dir = shared_sync::local_dir_for(&a.root, &fx.book());
        assert!(!shared_sync::working_copy_path(&local_dir).exists());
        // With the obstacle gone the same open creates the book.
        fs::remove_dir(&squat).unwrap();
        let r = a.write(&fx, T0 + 1);
        assert_eq!(r.status.state, Some(SharedState::Saved));
        assert!(fx.book().is_file());
    }

    // ---- app-exit hook ---------------------------------------------------

    fn lock_is(fx: &Fx, a: &Actor) -> bool {
        shared_lock::read_lock(&fx.book())
            .unwrap()
            .is_some_and(|l| l.lock_id == a.id.lock_id)
    }

    #[test]
    fn exit_hook_writes_back_and_releases() {
        let fx = Fx::new();
        seeded(&fx);
        let a = actor_a(&fx);
        a.write(&fx, T0);
        a.insert("at-exit");
        a.exit(T0 + 10).unwrap();
        assert_eq!(
            fx.rows(&fx.book()),
            vec!["base".to_string(), "at-exit".to_string()]
        );
        assert!(!fx.lock().exists());
        assert!(a.session.0.lock().unwrap().is_none());
        assert!(!a.book_open());
    }

    #[test]
    fn exit_hook_keeps_lock_when_share_is_gone() {
        let fx = Fx::new();
        seeded(&fx);
        let a = actor_a(&fx);
        a.write(&fx, T0);
        a.insert("unsaved");
        let before = fx.sha(&fx.book());
        fx.disconnect();
        let err = a.exit(T0 + 10).unwrap_err();
        assert!(matches!(err, BackendError::ShareUnreachable(_)), "{err:?}");
        fx.reconnect();
        assert!(lock_is(&fx, &a), "lock kept");
        assert!(a.book_open());
        assert!(db::has_unsaved_changes(&a.book).unwrap());
        assert_eq!(fx.sha(&fx.book()), before);
        assert_eq!(fx.rows(&fx.book()), vec!["base".to_string()]);
    }

    /// A closed-and-failed session with the share back again.
    fn failed_close(fx: &Fx) -> Actor {
        seeded(fx);
        let a = actor_a(fx);
        a.write(fx, T0);
        a.insert("unsaved");
        fx.disconnect();
        assert!(a.close(T0 + 10).is_err());
        fx.reconnect();
        a
    }

    #[test]
    fn exit_hook_after_failed_close_is_a_no_op() {
        let fx = Fx::new();
        let a = failed_close(&fx);
        let before = fx.sha(&fx.book());
        a.exit(T0 + 20).unwrap();
        assert_eq!(fx.sha(&fx.book()), before, "no write-back");
        assert_eq!(fx.rows(&fx.book()), vec!["base".to_string()]);
        assert!(lock_is(&fx, &a));
        assert!(a.session.0.lock().unwrap().is_some());
        assert!(a.book_open());
        assert!(db::has_unsaved_changes(&a.book).unwrap());
    }

    #[test]
    fn exit_hook_runs_again_after_a_later_successful_write_back() {
        let fx = Fx::new();
        let a = failed_close(&fx);
        a.exit(T0 + 20).unwrap();
        a.save(T0 + 30).unwrap();
        a.insert("later");
        a.exit(T0 + 40).unwrap();
        assert_eq!(
            fx.rows(&fx.book()),
            vec![
                "base".to_string(),
                "unsaved".to_string(),
                "later".to_string()
            ]
        );
        assert!(!fx.lock().exists());
        assert!(!a.book_open());
    }

    #[test]
    fn exit_hook_without_session_is_a_no_op() {
        let fx = Fx::new();
        seeded(&fx);
        let before = fx.sha(&fx.book());
        let a = actor_a(&fx);
        a.exit(T0).unwrap();
        assert!(!fx.lock().exists());
        assert_eq!(fx.sha(&fx.book()), before);
        // A local book stays open.
        let local = fx.root.join("scratch").join("local.db");
        db::open_book_with(&a.book, &local, BookOptions::default()).unwrap();
        a.exit(T0 + 1).unwrap();
        assert!(a.book_open(), "a local book is not closed by the hook");
    }

    #[test]
    fn exit_hook_read_only_session_leaves_the_share_alone() {
        let fx = Fx::new();
        seeded(&fx);
        let a = actor_a(&fx);
        a.write(&fx, T0);
        let b = actor_b(&fx);
        let r = b.open(&fx, OpenIntent::ReadOnly, None, T0 + 5).unwrap();
        assert_eq!(r.status.state, Some(SharedState::ReadOnly));
        let before = fx.sha(&fx.book());
        b.exit(T0 + 10).unwrap();
        assert!(lock_is(&fx, &a));
        assert_eq!(fx.sha(&fx.book()), before);
        assert!(b.session.0.lock().unwrap().is_none());
    }

    #[test]
    fn pull_over_unknown_working_copy_snapshots_it_first() {
        let fx = Fx::new();
        seeded(&fx);
        let a = actor_a(&fx);
        a.write(&fx, T0);
        a.insert("edit");
        let local_dir = shared_sync::local_dir_for(&a.root, &fx.book());
        drop(a); // crash
        fs::remove_file(local_dir.join("sync-state.json")).unwrap();
        let a2 = actor(&fx, "a", 'c', "PC-A", "ana");
        let r = a2.open(&fx, OpenIntent::TakeOver, None, T0 + 30).unwrap();
        let copies = fx.conflict_files();
        assert_eq!(copies.len(), 1, "{copies:?}");
        assert_eq!(
            fx.rows(&copies[0]),
            vec!["base".to_string(), "edit".to_string()]
        );
        assert_eq!(
            r.status.conflict_copy_path.as_deref(),
            Some(copies[0].to_string_lossy().as_ref())
        );
        assert_eq!(a2.working_rows(), fx.rows(&fx.book()));
    }

    #[test]
    fn pull_over_unreadable_unknown_working_copy_moves_it_aside() {
        let fx = Fx::new();
        seeded(&fx);
        let a = actor_a(&fx);
        a.write(&fx, T0);
        a.close(T0 + 5).unwrap();
        let local_dir = shared_sync::local_dir_for(&a.root, &fx.book());
        let working = shared_sync::working_copy_path(&local_dir);
        fs::write(&working, b"not a database").unwrap();
        fs::remove_file(local_dir.join("sync-state.json")).unwrap();
        let r = a.open(&fx, OpenIntent::Write, None, T0 + 30).unwrap();
        let aside: Vec<PathBuf> = fs::read_dir(local_dir.join("conflicts"))
            .unwrap()
            .map(|e| e.unwrap().path())
            .collect();
        assert_eq!(aside.len(), 1, "{aside:?}");
        let name = aside[0].file_name().unwrap().to_string_lossy().into_owned();
        assert!(
            name.starts_with("unreadable-") && name.ends_with(".db"),
            "{name}"
        );
        assert_eq!(fs::read(&aside[0]).unwrap(), b"not a database");
        assert_eq!(
            r.status.conflict_copy_path.as_deref(),
            Some(aside[0].to_string_lossy().as_ref())
        );
        assert!(fx.conflict_files().is_empty());
        assert_eq!(a.working_rows(), fx.rows(&fx.book()));
    }

    // ---- shared file replaced outside fin-app ------------------------------

    /// A closed with rows [base, a-row]; a different valid book holding
    /// [other] is then copied over the shared file.
    fn replaced_share(fx: &Fx) -> Actor {
        seeded(fx);
        let a = actor_a(fx);
        a.write(fx, T0);
        a.insert("a-row");
        a.close(T0 + 10).unwrap();
        let other = Fx::new();
        let o = actor(&other, "o", 'e', "PC-O", "olga");
        o.write(&other, T0);
        o.exec("CREATE TABLE t_x (v TEXT)").unwrap();
        o.insert("other");
        o.close(T0 + 10).unwrap();
        fs::copy(other.book(), fx.book()).unwrap();
        a
    }

    #[test]
    fn replaced_shared_file_keeps_the_clean_local_copy() {
        let fx = Fx::new();
        let a = replaced_share(&fx);
        let r = a.open(&fx, OpenIntent::Write, None, T0 + 100).unwrap();
        let files = fx.conflict_files();
        assert_eq!(files.len(), 1);
        assert_eq!(
            fx.rows(&files[0]),
            vec!["base".to_string(), "a-row".to_string()]
        );
        assert_eq!(
            r.status.conflict_copy_path.as_deref(),
            Some(files[0].to_str().unwrap())
        );
        assert_eq!(
            r.status.conflict_copy_reason.as_deref(),
            Some("shared_replaced")
        );
        assert_eq!(a.working_rows(), vec!["other".to_string()]);
    }

    #[test]
    fn normal_handoff_makes_no_conflict_copy() {
        let fx = Fx::new();
        seeded(&fx);
        let a = actor_a(&fx);
        a.write(&fx, T0);
        a.close(T0 + 10).unwrap();
        let b = actor_b(&fx);
        b.write(&fx, T0 + 20);
        b.insert("b-row");
        b.close(T0 + 30).unwrap();
        let r = a.open(&fx, OpenIntent::Write, None, T0 + 40).unwrap();
        assert!(fx.conflict_files().is_empty());
        assert_eq!(r.status.conflict_copy_path, None);
        assert_eq!(r.status.conflict_copy_reason, None);
        assert_eq!(
            a.working_rows(),
            vec!["base".to_string(), "b-row".to_string()]
        );
    }

    #[test]
    fn replaced_shared_file_without_a_record_makes_no_copy() {
        let fx = Fx::new();
        let a = replaced_share(&fx);
        fs::remove_file(shared_sync::last_write_path(&fx.book())).unwrap();
        let r = a.open(&fx, OpenIntent::Write, None, T0 + 100).unwrap();
        assert!(fx.conflict_files().is_empty());
        assert_eq!(r.status.conflict_copy_reason, None);
        assert_eq!(a.working_rows(), vec!["other".to_string()]);
    }

    #[test]
    fn unchanged_shared_file_makes_no_copy() {
        let fx = Fx::new();
        seeded(&fx);
        let a = actor_a(&fx);
        a.write(&fx, T0);
        a.close(T0 + 10).unwrap();
        let r = a.open(&fx, OpenIntent::Write, None, T0 + 20).unwrap();
        assert!(fx.conflict_files().is_empty());
        assert_eq!(r.status.conflict_copy_reason, None);
    }

    #[test]
    fn failed_conflict_copy_aborts_the_open_and_keeps_the_working_copy() {
        let fx = Fx::new();
        let a = replaced_share(&fx);
        let local_dir = shared_sync::local_dir_for(&a.root, &fx.book());
        let working = shared_sync::working_copy_path(&local_dir);
        let before = fx.sha(&working);
        // Block both conflict folders with plain files.
        fs::write(fx.share_dir().join("conflicts"), b"x").unwrap();
        fs::write(local_dir.join("conflicts"), b"x").unwrap();
        let err = a.open(&fx, OpenIntent::Write, None, T0 + 100);
        assert!(err.is_err());
        assert_eq!(fx.sha(&working), before);
        assert!(!fx.lock().exists(), "the lock is released");
    }
}
