//! Unlock, lock, idle timer and device memory.
//!
//! The command bodies are thin wrappers over `*_core` functions that take their collaborators
//! (secret store, header publisher, clocks, locker) explicitly, so tests run without an app.
//! Passphrases and recovery keys are moved into `Zeroizing<String>` at once and never logged;
//! the data key never leaves `BookKeyState`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime};

use tauri::{AppHandle, Emitter, Manager, State};
use zeroize::Zeroizing;

use super::keys::{self, KeyHeader, RecoveryKey};
use super::{
    device, lifecycle, sqlcipher, BookCryptoError, BookKeyState, CryptoErrorKind, Dek, LockReason,
    LockedEvent, SecurityStatus, UnlockMethod, UnlockResult, UnlockedKey, LOCKED_EVENT,
};
use crate::outlook_store::{KeyringStore, SecretStore};

#[path = "os_events.rs"]
pub mod os_events;
#[cfg(test)]
#[path = "session_tests.rs"]
mod session_tests;

/// Idle minutes before the first `security_set_idle_minutes`.
pub const DEFAULT_IDLE_MINUTES: u32 = 15;
/// Largest accepted idle setting.
pub const MAX_IDLE_MINUTES: u32 = 60;
/// Failed attempts in a row before the pause starts.
pub const MAX_FAILURES: u32 = 5;
/// The pause after `MAX_FAILURES`, counted from the last failure.
pub const BACKOFF: Duration = Duration::from_secs(30);
/// Seconds between background checks.
pub const TICK_SECONDS: u64 = 15;
/// Wall-clock gain over the monotonic clock that counts as a sleep.
pub const SLEEP_JUMP: Duration = Duration::from_secs(120);

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

struct Failures {
    count: u32,
    last: Instant,
}

struct Inner {
    idle_minutes: u32,
    last_activity: Instant,
    failures: HashMap<PathBuf, Failures>,
    must_set_new: bool,
    last_tick: Option<(Instant, SystemTime)>,
}

/// Runtime state of the unlock session (idle timer, failure counter, pending passphrase).
pub struct SessionState {
    inner: Mutex<Inner>,
}

impl Default for SessionState {
    fn default() -> Self {
        Self {
            inner: Mutex::new(Inner {
                idle_minutes: DEFAULT_IDLE_MINUTES,
                last_activity: Instant::now(),
                failures: HashMap::new(),
                must_set_new: false,
                last_tick: None,
            }),
        }
    }
}

impl SessionState {
    fn guard(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn idle_minutes(&self) -> u32 {
        self.guard().idle_minutes
    }

    /// `0` = never; values above 60 become 60.
    pub fn set_idle_minutes(&self, minutes: u32) {
        self.guard().idle_minutes = minutes.min(MAX_IDLE_MINUTES);
    }

    pub fn touch(&self, now: Instant) {
        self.guard().last_activity = now;
    }

    /// `Err` with the pause message when the path is paused at `now`.
    fn check_backoff(&self, path: &Path, now: Instant) -> Result<(), BookCryptoError> {
        let g = self.guard();
        if let Some(f) = g.failures.get(path) {
            if f.count >= MAX_FAILURES {
                let since = now.saturating_duration_since(f.last);
                if since < BACKOFF {
                    let left = (BACKOFF - since).as_secs_f64().ceil() as u64;
                    return Err(BookCryptoError::new(
                        CryptoErrorKind::WrongSecret,
                        format!("too many attempts; try again in {left} seconds"),
                    ));
                }
            }
        }
        Ok(())
    }

    fn record_failure(&self, path: &Path, now: Instant) {
        let mut g = self.guard();
        let f = g.failures.entry(path.to_path_buf()).or_insert(Failures {
            count: 0,
            last: now,
        });
        f.count += 1;
        f.last = now;
    }

    fn reset_failures(&self, path: &Path) {
        self.guard().failures.remove(path);
    }

    fn set_must_set_new(&self, v: bool) {
        self.guard().must_set_new = v;
    }

    fn must_set_new(&self) -> bool {
        self.guard().must_set_new
    }

    /// One background check: records the tick and says whether to lock.
    pub fn tick(&self, now: Instant, wall: SystemTime, holds_key: bool) -> Option<LockReason> {
        let mut g = self.guard();
        let (mono_delta, wall_delta) = match g.last_tick {
            Some((m, w)) => (
                now.saturating_duration_since(m),
                wall.duration_since(w).unwrap_or(Duration::ZERO),
            ),
            None => (Duration::ZERO, Duration::ZERO),
        };
        g.last_tick = Some((now, wall));
        tick_decision(
            holds_key,
            g.idle_minutes,
            now.saturating_duration_since(g.last_activity),
            mono_delta,
            wall_delta,
        )
    }
}

/// The pure lock decision of one tick. Nothing locks while no key is held.
pub fn tick_decision(
    holds_key: bool,
    idle_minutes: u32,
    since_activity: Duration,
    mono_delta: Duration,
    wall_delta: Duration,
) -> Option<LockReason> {
    if !holds_key {
        return None;
    }
    if wall_delta > mono_delta + SLEEP_JUMP {
        return Some(LockReason::Sleep);
    }
    if idle_minutes != 0 && since_activity >= Duration::from_secs(u64::from(idle_minutes) * 60) {
        return Some(LockReason::Idle);
    }
    None
}

// ---------------------------------------------------------------------------
// Collaborators
// ---------------------------------------------------------------------------

/// What the core functions need from the outside.
pub(crate) struct Env<'a> {
    pub app_data_dir: &'a Path,
    pub store: &'a dyn SecretStore,
    /// `lifecycle::publish_header(app)` in production.
    pub publish: &'a dyn Fn() -> Result<(), BookCryptoError>,
    pub now: Instant,
}

fn log_line(what: &str, e: &BookCryptoError) {
    // Kind and plain message only: errors of this module hold no secret.
    eprintln!("book security: {what}: {:?}: {}", e.kind, e.message);
}

fn clone_dek(dek: &Dek) -> Dek {
    Dek::from_bytes(*dek.expose())
}

// ---------------------------------------------------------------------------
// Core functions
// ---------------------------------------------------------------------------

fn first_header(path: &Path, app_data_dir: &Path) -> Option<KeyHeader> {
    keys::find_headers(path, app_data_dir).into_iter().next()
}

pub(crate) fn status_core(
    env: &Env,
    key_state: &BookKeyState,
    session: &SessionState,
    path: &Path,
) -> SecurityStatus {
    let encrypted = sqlcipher::is_encrypted_file(path).unwrap_or(false);
    let idle_minutes = session.idle_minutes();
    let mut status = SecurityStatus {
        encrypted,
        header_found: false,
        book_id: None,
        unlocked: false,
        device_remembered: false,
        convenience_copy: false,
        convenience_enabled: false,
        idle_minutes,
    };
    if !encrypted {
        return status;
    }
    status.unlocked = key_state.with_key_for(path, |_| ()).is_some();
    if let Some(h) = first_header(path, env.app_data_dir) {
        status.header_found = true;
        status.device_remembered = device::has_device(env.store, &h.book_id).unwrap_or(false);
        status.convenience_copy = device::has_convenience(env.store, &h.book_id).unwrap_or(false);
        status.convenience_enabled = h.convenience_enabled;
        status.book_id = Some(h.book_id);
    }
    status
}

/// Accept `dek` for `header` only when the key check passes and a read-only keyed open works.
fn accept(header: &KeyHeader, dek: &Dek, path: &Path) -> bool {
    keys::verify_key_check(header, dek) && sqlcipher::open_keyed_connection(path, dek, true).is_ok()
}

pub(crate) fn unlock_core(
    env: &Env,
    key_state: &BookKeyState,
    session: &SessionState,
    path: &Path,
    method: UnlockMethod,
    remember: bool,
) -> Result<UnlockResult, BookCryptoError> {
    session.check_backoff(path, env.now)?;
    let headers = keys::find_headers(path, env.app_data_dir);
    if headers.is_empty() {
        return Err(BookCryptoError::new(
            CryptoErrorKind::HeaderMissing,
            "the key header file was not found",
        ));
    }
    let is_passphrase = matches!(method, UnlockMethod::Passphrase { .. });
    enum Secret {
        Passphrase(Zeroizing<String>),
        Recovery(Option<RecoveryKey>),
        Convenience,
    }
    let secret = match method {
        UnlockMethod::Passphrase { secret } => Secret::Passphrase(Zeroizing::new(secret)),
        UnlockMethod::Recovery { secret } => {
            let secret = Zeroizing::new(secret);
            Secret::Recovery(RecoveryKey::parse(&secret).ok())
        }
        UnlockMethod::Convenience => Secret::Convenience,
    };
    let mut found: Option<(KeyHeader, Dek)> = None;
    for h in headers {
        let dek = match &secret {
            Secret::Passphrase(p) => keys::unwrap_with_passphrase(&h, p).ok(),
            Secret::Recovery(Some(k)) => keys::unwrap_with_recovery(&h, k).ok(),
            Secret::Recovery(None) => None,
            Secret::Convenience => device::recall_convenience(env.store, &h.book_id)
                .ok()
                .flatten(),
        };
        if let Some(dek) = dek {
            if accept(&h, &dek, path) {
                found = Some((h, dek));
                break;
            }
        }
    }
    let Some((header, dek)) = found else {
        session.record_failure(path, env.now);
        return Err(BookCryptoError::wrong_secret());
    };
    session.reset_failures(path);
    let result = finish_unlock(env, key_state, session, path, &header, dek, remember);
    session.set_must_set_new(!is_passphrase);
    Ok(UnlockResult {
        book_id: result,
        must_set_new_passphrase: !is_passphrase,
    })
}

/// Hold the key, refresh the mirror, remember the device and apply the convenience rule.
/// Returns the book id.
fn finish_unlock(
    env: &Env,
    key_state: &BookKeyState,
    session: &SessionState,
    path: &Path,
    header: &KeyHeader,
    dek: Dek,
    remember: bool,
) -> String {
    let book_id = header.book_id.clone();
    if remember {
        if let Err(e) = device::remember_device(env.store, &book_id, &dek) {
            log_line("remember this computer", &e);
        }
    }
    apply_convenience_rule(env, header, &dek);
    key_state.set(UnlockedKey {
        book_id: book_id.clone(),
        book_path: path.to_path_buf(),
        dek,
    });
    let mirror = keys::mirror_path(env.app_data_dir, &book_id);
    if let Err(e) = keys::write_header_atomic(&mirror, header) {
        log_line("refresh key header mirror", &e);
    }
    session.touch(env.now);
    book_id
}

/// Header says convenience is on and this computer has no copy: store one. Header says off
/// and this computer has one: delete it. Failures are logged and never fail the unlock.
fn apply_convenience_rule(env: &Env, header: &KeyHeader, dek: &Dek) {
    let have = device::has_convenience(env.store, &header.book_id).unwrap_or(false);
    let outcome = if header.convenience_enabled && !have {
        device::store_convenience(env.store, &header.book_id, dek)
    } else if !header.convenience_enabled && have {
        device::forget_convenience(env.store, &header.book_id)
    } else {
        Ok(())
    };
    if let Err(e) = outcome {
        log_line("convenience copy", &e);
    }
}

pub(crate) fn unlock_device_core(
    env: &Env,
    key_state: &BookKeyState,
    session: &SessionState,
    path: &Path,
) -> Result<Option<UnlockResult>, BookCryptoError> {
    for h in keys::find_headers(path, env.app_data_dir) {
        let dek = match device::recall_device(env.store, &h.book_id) {
            Ok(Some(d)) => d,
            Ok(None) => continue,
            Err(e) => {
                log_line("read device key", &e);
                continue;
            }
        };
        if accept(&h, &dek, path) {
            session.reset_failures(path);
            let book_id = finish_unlock(env, key_state, session, path, &h, dek, false);
            session.set_must_set_new(false);
            return Ok(Some(UnlockResult {
                book_id,
                must_set_new_passphrase: false,
            }));
        }
        if let Err(e) = device::forget_device(env.store, &h.book_id) {
            log_line("forget stale device key", &e);
        }
    }
    Ok(None)
}

fn held_key(key_state: &BookKeyState) -> Result<(String, PathBuf, Dek), BookCryptoError> {
    key_state
        .with_key(|k| (k.book_id.clone(), k.book_path.clone(), clone_dek(&k.dek)))
        .ok_or_else(|| BookCryptoError::new(CryptoErrorKind::NotUnlocked, "the book is locked"))
}

/// Read this book's header (sidecar, else the mirror), change it, write sidecar and mirror
/// atomically, then publish.
fn rewrite_header(
    env: &Env,
    book_id: &str,
    path: &Path,
    change: impl FnOnce(&mut KeyHeader) -> Result<(), BookCryptoError>,
) -> Result<(), BookCryptoError> {
    let mut header = keys::read_header(&keys::sidecar_path(path))
        .ok()
        .filter(|h| h.book_id == book_id)
        .or_else(|| keys::read_header(&keys::mirror_path(env.app_data_dir, book_id)).ok())
        .ok_or_else(|| {
            BookCryptoError::new(
                CryptoErrorKind::HeaderMissing,
                "the key header file was not found",
            )
        })?;
    change(&mut header)?;
    keys::write_header_atomic(&keys::sidecar_path(path), &header)?;
    keys::write_header_atomic(&keys::mirror_path(env.app_data_dir, book_id), &header)?;
    (env.publish)()
}

fn rewrap(
    env: &Env,
    book_id: &str,
    path: &Path,
    dek: &Dek,
    new_passphrase: &str,
) -> Result<(), BookCryptoError> {
    if !keys::check_passphrase(new_passphrase).acceptable {
        return Err(BookCryptoError::new(
            CryptoErrorKind::WeakPassphrase,
            "the new passphrase is too weak",
        ));
    }
    rewrite_header(env, book_id, path, |h| {
        keys::rewrap_passphrase(h, dek, new_passphrase)
    })
}

pub(crate) fn set_new_passphrase_core(
    env: &Env,
    key_state: &BookKeyState,
    session: &SessionState,
    new_passphrase: String,
) -> Result<(), BookCryptoError> {
    let new_passphrase = Zeroizing::new(new_passphrase);
    let (book_id, path, dek) = held_key(key_state)?;
    if !session.must_set_new() {
        return Err(BookCryptoError::new(
            CryptoErrorKind::NotUnlocked,
            "no new passphrase is being asked for",
        ));
    }
    rewrap(env, &book_id, &path, &dek, &new_passphrase)?;
    session.set_must_set_new(false);
    Ok(())
}

pub(crate) fn change_passphrase_core(
    env: &Env,
    key_state: &BookKeyState,
    session: &SessionState,
    current: String,
    new_passphrase: String,
) -> Result<(), BookCryptoError> {
    let current = Zeroizing::new(current);
    let new_passphrase = Zeroizing::new(new_passphrase);
    let (book_id, path, dek) = held_key(key_state)?;
    let header = keys::read_header(&keys::sidecar_path(&path))
        .ok()
        .filter(|h| h.book_id == book_id)
        .or_else(|| keys::read_header(&keys::mirror_path(env.app_data_dir, &book_id)).ok())
        .ok_or_else(|| {
            BookCryptoError::new(
                CryptoErrorKind::HeaderMissing,
                "the key header file was not found",
            )
        })?;
    keys::unwrap_with_passphrase(&header, &current)?;
    rewrap(env, &book_id, &path, &dek, &new_passphrase)?;
    session.set_must_set_new(false);
    Ok(())
}

pub(crate) fn set_convenience_core(
    env: &Env,
    key_state: &BookKeyState,
    enabled: bool,
) -> Result<(), BookCryptoError> {
    let (book_id, path, dek) = held_key(key_state)?;
    rewrite_header(env, &book_id, &path, |h| {
        keys::set_convenience_enabled(h, enabled);
        Ok(())
    })?;
    let outcome = if enabled {
        device::store_convenience(env.store, &book_id, &dek)
    } else {
        device::forget_convenience(env.store, &book_id)
    };
    if let Err(e) = outcome {
        log_line("convenience copy", &e);
    }
    Ok(())
}

pub(crate) fn forget_device_core(
    env: &Env,
    path: &Path,
    include_convenience: bool,
) -> Result<(), BookCryptoError> {
    let Some(h) = first_header(path, env.app_data_dir) else {
        return Err(BookCryptoError::new(
            CryptoErrorKind::HeaderMissing,
            "the key header file was not found",
        ));
    };
    device::forget_device(env.store, &h.book_id)?;
    if include_convenience {
        device::forget_convenience(env.store, &h.book_id)?;
    }
    Ok(())
}

/// Lock: `locker` (closes the book), then wipe the key, then tell the UI. The key is
/// cleared and the event emitted even when `locker` fails; its error is returned.
pub(crate) fn lock_core(
    key_state: &BookKeyState,
    locker: &dyn Fn() -> Result<(), BookCryptoError>,
    emit: &dyn Fn(LockReason),
    reason: LockReason,
) -> Result<(), BookCryptoError> {
    let result = locker();
    key_state.clear();
    emit(reason);
    result
}

/// Lock for an automatic reason, only while a key is held. Returns whether it locked.
pub(crate) fn auto_lock(
    key_state: &BookKeyState,
    locker: &dyn Fn() -> Result<(), BookCryptoError>,
    emit: &dyn Fn(LockReason),
    reason: LockReason,
) -> bool {
    if !key_state.is_unlocked() {
        return false;
    }
    if let Err(e) = lock_core(key_state, locker, emit, reason) {
        log_line("lock", &e);
    }
    true
}

// ---------------------------------------------------------------------------
// App wiring
// ---------------------------------------------------------------------------

fn app_lock(app: &AppHandle, reason: LockReason) -> Result<(), BookCryptoError> {
    let keys = app.state::<BookKeyState>();
    lock_core(
        &keys,
        &|| lifecycle::lock_book(app),
        &|r| {
            let _ = app.emit(LOCKED_EVENT, LockedEvent { reason: r });
        },
        reason,
    )
}

fn app_auto_lock(app: &AppHandle, reason: LockReason) -> bool {
    let keys = app.state::<BookKeyState>();
    auto_lock(
        &keys,
        &|| lifecycle::lock_book(app),
        &|r| {
            let _ = app.emit(LOCKED_EVENT, LockedEvent { reason: r });
        },
        reason,
    )
}

/// Run `f` with an `Env` for the app and its two managed states.
fn with_env<R>(
    app: &AppHandle,
    f: impl FnOnce(&Env, &BookKeyState, &SessionState) -> Result<R, BookCryptoError>,
) -> Result<R, BookCryptoError> {
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|_| BookCryptoError::new(CryptoErrorKind::Io, "no app data folder"))?;
    let store = KeyringStore;
    let publish = || lifecycle::publish_header(app);
    let env = Env {
        app_data_dir: &app_data_dir,
        store: &store,
        publish: &publish,
        now: Instant::now(),
    };
    let keys = app.state::<BookKeyState>();
    let session = app.state::<SessionState>();
    f(&env, &keys, &session)
}

/// Run `f` on a worker thread (Argon2id must not block the UI thread).
async fn blocking<R: Send + 'static>(
    app: &AppHandle,
    f: impl FnOnce(&Env, &BookKeyState, &SessionState) -> Result<R, BookCryptoError> + Send + 'static,
) -> Result<R, BookCryptoError> {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || with_env(&app, f))
        .await
        .map_err(|_| BookCryptoError::new(CryptoErrorKind::Io, "the unlock worker stopped"))?
}

/// Start the idle timer and OS-event watchers. Called once from `setup`.
pub fn start(app: &AppHandle) {
    let tick_app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(TICK_SECONDS));
        loop {
            interval.tick().await;
            let app = tick_app.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || {
                let holds = app.state::<BookKeyState>().is_unlocked();
                let reason =
                    app.state::<SessionState>()
                        .tick(Instant::now(), SystemTime::now(), holds);
                if let Some(reason) = reason {
                    app_auto_lock(&app, reason);
                }
            })
            .await;
        }
    });
    let event_app = app.clone();
    let sink: os_events::OsEventSink = Arc::new(move |event| {
        let app = event_app.clone();
        let holds = app.state::<BookKeyState>().is_unlocked();
        os_events::dispatch(event, holds, |reason| {
            app_auto_lock(&app, reason);
        });
    });
    os_events::start_all(os_events::platform_sources(app), sink);
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

#[tauri::command]
#[allow(unused_variables)]
pub fn security_status(
    app: AppHandle,
    keys: State<'_, BookKeyState>,
    session: State<'_, SessionState>,
    path: String,
) -> Result<SecurityStatus, BookCryptoError> {
    with_env(&app, |env, k, s| {
        Ok(status_core(env, k, s, Path::new(&path)))
    })
}

#[tauri::command]
#[allow(unused_variables)]
pub async fn security_unlock(
    app: AppHandle,
    keys: State<'_, BookKeyState>,
    session: State<'_, SessionState>,
    path: String,
    method: UnlockMethod,
    remember: bool,
) -> Result<UnlockResult, BookCryptoError> {
    blocking(&app, move |env, k, s| {
        unlock_core(env, k, s, Path::new(&path), method, remember)
    })
    .await
}

#[tauri::command]
#[allow(unused_variables)]
pub async fn security_unlock_device(
    app: AppHandle,
    keys: State<'_, BookKeyState>,
    session: State<'_, SessionState>,
    path: String,
) -> Result<Option<UnlockResult>, BookCryptoError> {
    blocking(&app, move |env, k, s| {
        unlock_device_core(env, k, s, Path::new(&path))
    })
    .await
}

#[tauri::command]
#[allow(unused_variables)]
pub async fn security_set_new_passphrase(
    app: AppHandle,
    keys: State<'_, BookKeyState>,
    session: State<'_, SessionState>,
    new_passphrase: String,
) -> Result<(), BookCryptoError> {
    blocking(&app, move |env, k, s| {
        set_new_passphrase_core(env, k, s, new_passphrase)
    })
    .await
}

#[tauri::command]
#[allow(unused_variables)]
pub async fn security_change_passphrase(
    app: AppHandle,
    keys: State<'_, BookKeyState>,
    session: State<'_, SessionState>,
    current: String,
    new_passphrase: String,
) -> Result<(), BookCryptoError> {
    blocking(&app, move |env, k, s| {
        change_passphrase_core(env, k, s, current, new_passphrase)
    })
    .await
}

#[tauri::command]
#[allow(unused_variables)]
pub fn security_set_convenience(
    app: AppHandle,
    keys: State<'_, BookKeyState>,
    session: State<'_, SessionState>,
    enabled: bool,
) -> Result<(), BookCryptoError> {
    with_env(&app, |env, k, _| set_convenience_core(env, k, enabled))
}

#[tauri::command]
#[allow(unused_variables)]
pub fn security_lock(
    app: AppHandle,
    keys: State<'_, BookKeyState>,
    session: State<'_, SessionState>,
) -> Result<(), BookCryptoError> {
    app_lock(&app, LockReason::Manual)
}

#[tauri::command]
pub fn security_activity(session: State<'_, SessionState>) {
    session.touch(Instant::now());
}

#[tauri::command]
pub fn security_set_idle_minutes(session: State<'_, SessionState>, minutes: u32) {
    session.set_idle_minutes(minutes);
}

#[tauri::command]
#[allow(unused_variables)]
pub fn security_forget_device(
    app: AppHandle,
    keys: State<'_, BookKeyState>,
    session: State<'_, SessionState>,
    path: String,
    include_convenience: bool,
) -> Result<(), BookCryptoError> {
    with_env(&app, |env, _, _| {
        forget_device_core(env, Path::new(&path), include_convenience)
    })
}
