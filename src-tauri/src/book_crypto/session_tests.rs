//! Tests of the unlock session: unlock methods, backoff, passphrase changes, the convenience
//! rule, lock and the automatic-lock decisions. Fixtures are invented and live in temp dirs.

use std::cell::{Cell, RefCell};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant, SystemTime};

use super::os_events::{self, OsEvent, OsEventSink, OsLockSource};
use super::*;
use crate::book_crypto::device::MemorySecretStore;
use crate::book_crypto::keys::{new_header, write_header_atomic, RecoveryKey};
use crate::book_crypto::test_dir;

const PASS: &str = "violet harbor lantern quarry 417";
const NEW_PASS: &str = "copper meadow ripple saddle 882";

struct Fx {
    book: PathBuf,
    app_dir: PathBuf,
    store: MemorySecretStore,
    recovery: RecoveryKey,
    dek_bytes: [u8; 32],
    book_id: String,
    publishes: AtomicUsize,
    publish_fails: Cell<bool>,
    keys: BookKeyState,
    session: SessionState,
    t0: Instant,
}

impl Fx {
    fn new(convenience: bool) -> Fx {
        let dir = test_dir("session");
        let book = dir.join("fin-app.db");
        let app_dir = dir.join("appdata");
        let dek_bytes = [9u8; 32];
        let dek = Dek::from_bytes(dek_bytes);
        let conn = rusqlite::Connection::open(&book).unwrap();
        sqlcipher::apply_key(&conn, &dek).unwrap();
        conn.execute_batch("CREATE TABLE t(x INTEGER); INSERT INTO t VALUES (7);")
            .unwrap();
        drop(conn);
        let recovery = RecoveryKey::from_bytes([3u8; 16]);
        let header = new_header(&dek, PASS, &recovery, convenience).unwrap();
        write_header_atomic(&keys::sidecar_path(&book), &header).unwrap();
        Fx {
            book,
            app_dir,
            store: MemorySecretStore::default(),
            recovery,
            dek_bytes,
            book_id: header.book_id.clone(),
            publishes: AtomicUsize::new(0),
            publish_fails: Cell::new(false),
            keys: BookKeyState::default(),
            session: SessionState::default(),
            t0: Instant::now(),
        }
    }

    fn header(&self) -> KeyHeader {
        keys::read_header(&keys::sidecar_path(&self.book)).unwrap()
    }

    fn run<R>(&self, at: Duration, f: impl FnOnce(&Env) -> R) -> R {
        let publish = || {
            self.publishes.fetch_add(1, Ordering::SeqCst);
            if self.publish_fails.get() {
                Err(BookCryptoError::new(
                    CryptoErrorKind::Io,
                    "share unavailable",
                ))
            } else {
                Ok(())
            }
        };
        let env = Env {
            app_data_dir: &self.app_dir,
            store: &self.store,
            publish: &publish,
            now: self.t0 + at,
        };
        f(&env)
    }

    fn unlock(
        &self,
        method: UnlockMethod,
        remember: bool,
    ) -> Result<UnlockResult, BookCryptoError> {
        self.unlock_at(Duration::ZERO, method, remember)
    }

    fn unlock_at(
        &self,
        at: Duration,
        method: UnlockMethod,
        remember: bool,
    ) -> Result<UnlockResult, BookCryptoError> {
        self.run(at, |env| {
            unlock_core(env, &self.keys, &self.session, &self.book, method, remember)
        })
    }

    fn pass(secret: &str) -> UnlockMethod {
        UnlockMethod::Passphrase {
            secret: secret.into(),
        }
    }

    fn recovery_method(&self) -> UnlockMethod {
        UnlockMethod::Recovery {
            secret: self.recovery.to_display(),
        }
    }
}

fn kind<T: std::fmt::Debug>(r: Result<T, BookCryptoError>) -> CryptoErrorKind {
    r.expect_err("expected an error").kind
}

// --- status ---------------------------------------------------------------

#[test]
fn status_plaintext_and_missing_books_report_all_false() {
    let fx = Fx::new(false);
    let plain = fx.book.with_file_name("plain.db");
    rusqlite::Connection::open(&plain)
        .unwrap()
        .execute_batch("CREATE TABLE t(x);")
        .unwrap();
    for path in [plain, fx.book.with_file_name("missing.db")] {
        let s = fx.run(Duration::ZERO, |env| {
            status_core(env, &fx.keys, &fx.session, &path)
        });
        assert!(!s.encrypted && !s.header_found && !s.unlocked);
        assert!(s.book_id.is_none() && !s.device_remembered && !s.convenience_copy);
        assert!(!s.convenience_enabled);
        assert_eq!(s.idle_minutes, 15);
    }
}

#[test]
fn status_encrypted_book_reports_header_and_flags() {
    let fx = Fx::new(true);
    let st = |fx: &Fx| {
        fx.run(Duration::ZERO, |e| {
            status_core(e, &fx.keys, &fx.session, &fx.book)
        })
    };
    let s = st(&fx);
    assert!(s.encrypted && s.header_found && !s.unlocked);
    assert_eq!(s.book_id.as_deref(), Some(fx.book_id.as_str()));
    assert!(s.convenience_enabled && !s.device_remembered && !s.convenience_copy);
    fx.unlock(Fx::pass(PASS), true).unwrap();
    let s = st(&fx);
    assert!(s.unlocked && s.device_remembered && s.convenience_copy);
}

// --- unlock ---------------------------------------------------------------

#[test]
fn unlock_with_passphrase_and_wrong_secrets() {
    let fx = Fx::new(false);
    assert_eq!(
        kind(fx.unlock(Fx::pass("not the passphrase"), false)),
        CryptoErrorKind::WrongSecret
    );
    assert!(!fx.keys.is_unlocked());
    let r = fx.unlock(Fx::pass(PASS), false).unwrap();
    assert_eq!(r.book_id, fx.book_id);
    assert!(!r.must_set_new_passphrase);
    assert!(fx
        .keys
        .with_key_for(&fx.book, |k| *k.dek.expose() == fx.dek_bytes)
        .unwrap());
    assert!(
        !fx.store.contains(&format!("book-dek:{}", fx.book_id)),
        "remember=false stores nothing"
    );
    assert!(
        keys::mirror_path(&fx.app_dir, &fx.book_id).exists(),
        "mirror refreshed"
    );
}

#[test]
fn unlock_with_recovery_key_needs_new_passphrase_and_remember_stores_device_key() {
    let fx = Fx::new(false);
    let wrong = UnlockMethod::Recovery {
        secret: RecoveryKey::from_bytes([4u8; 16]).to_display(),
    };
    assert_eq!(kind(fx.unlock(wrong, false)), CryptoErrorKind::WrongSecret);
    let garbage = UnlockMethod::Recovery {
        secret: "zzz".into(),
    };
    assert_eq!(
        kind(fx.unlock(garbage, false)),
        CryptoErrorKind::WrongSecret
    );
    let r = fx.unlock(fx.recovery_method(), true).unwrap();
    assert!(r.must_set_new_passphrase);
    assert!(fx.store.contains(&format!("book-dek:{}", fx.book_id)));
}

#[test]
fn unlock_with_convenience_copy() {
    let fx = Fx::new(true);
    assert_eq!(
        kind(fx.unlock(UnlockMethod::Convenience, false)),
        CryptoErrorKind::WrongSecret
    );
    device::store_convenience(&fx.store, &fx.book_id, &Dek::from_bytes(fx.dek_bytes)).unwrap();
    let r = fx.unlock(UnlockMethod::Convenience, false).unwrap();
    assert!(r.must_set_new_passphrase);
    assert!(fx.keys.is_unlocked());
}

#[test]
fn unlock_without_any_header_is_header_missing() {
    let fx = Fx::new(false);
    std::fs::remove_file(keys::sidecar_path(&fx.book)).unwrap();
    assert_eq!(
        kind(fx.unlock(Fx::pass(PASS), false)),
        CryptoErrorKind::HeaderMissing
    );
}

#[test]
fn a_header_of_another_book_is_skipped() {
    let fx = Fx::new(false);
    let other = new_header(
        &Dek::from_bytes([1u8; 32]),
        PASS,
        &RecoveryKey::from_bytes([8u8; 16]),
        false,
    )
    .unwrap();
    // sorts before nothing in particular; the sidecar is tried first, then mirrors.
    write_header_atomic(&keys::mirror_path(&fx.app_dir, &other.book_id), &other).unwrap();
    std::fs::remove_file(keys::sidecar_path(&fx.book)).unwrap();
    // only the other book's header is left: same passphrase unwraps a DEK the file rejects.
    assert_eq!(
        kind(fx.unlock(Fx::pass(PASS), false)),
        CryptoErrorKind::WrongSecret
    );
}

// --- backoff --------------------------------------------------------------

#[test]
fn backoff_refuses_the_sixth_attempt_then_recovers_after_30_seconds() {
    let fx = Fx::new(false);
    let at = |s: u64| Duration::from_secs(s);
    for i in 0..5 {
        assert_eq!(
            kind(fx.unlock_at(at(i), Fx::pass("wrong one"), false)),
            CryptoErrorKind::WrongSecret
        );
    }
    // The correct passphrase inside the pause is refused without trying it.
    let e = fx.unlock_at(at(10), Fx::pass(PASS), false).unwrap_err();
    assert_eq!(e.kind, CryptoErrorKind::WrongSecret);
    assert!(
        e.message.starts_with("too many attempts; try again in "),
        "{}",
        e.message
    );
    assert!(e.message.ends_with(" seconds"));
    assert!(!fx.keys.is_unlocked());
    // After the pause the right passphrase works and the counter is reset.
    fx.unlock_at(at(40), Fx::pass(PASS), false).unwrap();
    fx.keys.clear();
    assert_eq!(
        kind(fx.unlock_at(at(41), Fx::pass("wrong one"), false)),
        CryptoErrorKind::WrongSecret
    );
    fx.unlock_at(at(42), Fx::pass(PASS), false).unwrap();
}

// --- unlock from the device key --------------------------------------------

#[test]
fn unlock_device_none_stale_and_valid() {
    let fx = Fx::new(false);
    let dev = |fx: &Fx| {
        fx.run(Duration::ZERO, |e| {
            unlock_device_core(e, &fx.keys, &fx.session, &fx.book)
        })
        .unwrap()
    };
    assert!(dev(&fx).is_none());
    let key = format!("book-dek:{}", fx.book_id);
    fx.store.raw_set(&key, &[5u8; 32]);
    assert!(dev(&fx).is_none(), "stale key gives None");
    assert!(!fx.store.contains(&key), "stale key forgotten");
    assert!(!fx.keys.is_unlocked());
    device::remember_device(&fx.store, &fx.book_id, &Dek::from_bytes(fx.dek_bytes)).unwrap();
    let r = dev(&fx).expect("valid device key unlocks");
    assert_eq!(r.book_id, fx.book_id);
    assert!(!r.must_set_new_passphrase);
    assert!(fx.keys.is_unlocked());
}

// --- passphrase changes ------------------------------------------------------

#[test]
fn set_new_passphrase_after_recovery_unlock() {
    let fx = Fx::new(false);
    let set = |fx: &Fx, p: &str| {
        fx.run(Duration::ZERO, |e| {
            set_new_passphrase_core(e, &fx.keys, &fx.session, p.into())
        })
    };
    assert_eq!(
        kind(set(&fx, NEW_PASS)),
        CryptoErrorKind::NotUnlocked,
        "locked"
    );
    fx.unlock(Fx::pass(PASS), false).unwrap();
    assert_eq!(
        kind(set(&fx, NEW_PASS)),
        CryptoErrorKind::NotUnlocked,
        "passphrase unlock"
    );
    fx.keys.clear();
    fx.unlock(fx.recovery_method(), false).unwrap();
    assert_eq!(kind(set(&fx, "short")), CryptoErrorKind::WeakPassphrase);
    assert_eq!(fx.publishes.load(Ordering::SeqCst), 0);
    set(&fx, NEW_PASS).unwrap();
    assert_eq!(
        fx.publishes.load(Ordering::SeqCst),
        1,
        "publisher called once"
    );
    assert_eq!(
        kind(set(&fx, NEW_PASS)),
        CryptoErrorKind::NotUnlocked,
        "only once"
    );
    // Old passphrase stops, new works, recovery still works, same file opens.
    fx.keys.clear();
    assert_eq!(
        kind(fx.unlock(Fx::pass(PASS), false)),
        CryptoErrorKind::WrongSecret
    );
    fx.unlock(Fx::pass(NEW_PASS), false).unwrap();
    fx.keys.clear();
    fx.unlock_at(Duration::from_secs(60), fx.recovery_method(), false)
        .unwrap();
    assert!(fx
        .keys
        .with_key_for(&fx.book, |k| *k.dek.expose() == fx.dek_bytes)
        .unwrap());
    sqlcipher::open_keyed_connection(&fx.book, &Dek::from_bytes(fx.dek_bytes), true).unwrap();
    assert_eq!(
        keys::read_header(&keys::mirror_path(&fx.app_dir, &fx.book_id)).unwrap(),
        fx.header()
    );
}

#[test]
fn change_passphrase_and_publish_failure_is_returned() {
    let fx = Fx::new(false);
    let change = |fx: &Fx, cur: &str, new: &str| {
        fx.run(Duration::ZERO, |e| {
            change_passphrase_core(e, &fx.keys, &fx.session, cur.into(), new.into())
        })
    };
    assert_eq!(
        kind(change(&fx, PASS, NEW_PASS)),
        CryptoErrorKind::NotUnlocked
    );
    fx.unlock(Fx::pass(PASS), false).unwrap();
    assert_eq!(
        kind(change(&fx, "nope nope nope", NEW_PASS)),
        CryptoErrorKind::WrongSecret
    );
    assert_eq!(
        kind(change(&fx, PASS, "short")),
        CryptoErrorKind::WeakPassphrase
    );
    assert_eq!(fx.publishes.load(Ordering::SeqCst), 0);
    fx.publish_fails.set(true);
    assert_eq!(
        kind(change(&fx, PASS, NEW_PASS)),
        CryptoErrorKind::Io,
        "publish failure returned"
    );
    assert_eq!(fx.publishes.load(Ordering::SeqCst), 1);
    fx.publish_fails.set(false);
    change(&fx, NEW_PASS, "otter basil crystal ferry 305").unwrap();
    assert_eq!(fx.publishes.load(Ordering::SeqCst), 2);
    fx.keys.clear();
    fx.unlock(Fx::pass("otter basil crystal ferry 305"), false)
        .unwrap();
}

// --- convenience rule -----------------------------------------------------------

#[test]
fn convenience_copy_follows_the_header_on_each_computer() {
    let a = Fx::new(true);
    a.unlock(Fx::pass(PASS), false).unwrap();
    assert!(
        a.store.contains(&format!("book-recovery:{}", a.book_id)),
        "computer A stores a copy"
    );

    // Computer B: same shared book and header, its own app data dir and store.
    let b_store = MemorySecretStore::default();
    let b_dir = a.app_dir.with_file_name("appdata-b");
    let b_keys = BookKeyState::default();
    let b_session = SessionState::default();
    let b_publish = || Ok(());
    let b_env = |now| Env {
        app_data_dir: &b_dir,
        store: &b_store,
        publish: &b_publish,
        now,
    };
    unlock_core(
        &b_env(a.t0),
        &b_keys,
        &b_session,
        &a.book,
        Fx::pass(PASS),
        false,
    )
    .unwrap();
    let b_key = format!("book-recovery:{}", a.book_id);
    assert!(b_store.contains(&b_key), "computer B stores its own copy");
    b_keys.clear();

    // Turn it off on A: A's copy goes, the flag is saved, the header is published.
    a.run(Duration::ZERO, |e| set_convenience_core(e, &a.keys, false))
        .unwrap();
    assert!(!a.store.contains(&format!("book-recovery:{}", a.book_id)));
    assert!(!a.header().convenience_enabled);
    assert_eq!(a.publishes.load(Ordering::SeqCst), 1);
    a.publish_fails.set(true);
    assert_eq!(
        kind(a.run(Duration::ZERO, |e| set_convenience_core(e, &a.keys, false))),
        CryptoErrorKind::Io,
        "publish failure returned"
    );
    a.publish_fails.set(false);
    let s = a.run(Duration::ZERO, |e| {
        status_core(e, &a.keys, &a.session, &a.book)
    });
    assert!(!s.convenience_enabled && !s.convenience_copy);

    // B deletes its copy on its next unlock.
    unlock_core(
        &b_env(a.t0),
        &b_keys,
        &b_session,
        &a.book,
        Fx::pass(PASS),
        false,
    )
    .unwrap();
    assert!(!b_store.contains(&b_key));

    // Turn it on again: copy stored here, B follows.
    a.run(Duration::ZERO, |e| set_convenience_core(e, &a.keys, true))
        .unwrap();
    assert!(a.store.contains(&format!("book-recovery:{}", a.book_id)));
    b_keys.clear();
    unlock_core(
        &b_env(a.t0),
        &b_keys,
        &b_session,
        &a.book,
        Fx::pass(PASS),
        false,
    )
    .unwrap();
    assert!(b_store.contains(&b_key));
}

#[test]
fn set_convenience_requires_unlock_and_unavailable_keychain_does_not_fail_unlock() {
    let fx = Fx::new(true);
    assert_eq!(
        kind(fx.run(Duration::ZERO, |e| set_convenience_core(e, &fx.keys, false))),
        CryptoErrorKind::NotUnlocked
    );
    fx.store.unavailable.store(true, Ordering::SeqCst);
    fx.unlock(Fx::pass(PASS), true).unwrap();
    assert!(fx.keys.is_unlocked());
}

#[test]
fn forget_device_removes_device_key_and_convenience_only_on_request() {
    let fx = Fx::new(true);
    fx.unlock(Fx::pass(PASS), true).unwrap();
    let dev = format!("book-dek:{}", fx.book_id);
    let conv = format!("book-recovery:{}", fx.book_id);
    fx.run(Duration::ZERO, |e| forget_device_core(e, &fx.book, false))
        .unwrap();
    assert!(!fx.store.contains(&dev) && fx.store.contains(&conv));
    fx.run(Duration::ZERO, |e| forget_device_core(e, &fx.book, true))
        .unwrap();
    assert!(!fx.store.contains(&conv));
}

// --- lock -----------------------------------------------------------------------

fn held() -> BookKeyState {
    let k = BookKeyState::default();
    k.set(UnlockedKey {
        book_id: "b".into(),
        book_path: PathBuf::from("/x/fin-app.db"),
        dek: Dek::from_bytes([2u8; 32]),
    });
    k
}

#[test]
fn lock_clears_key_calls_locker_then_emits_even_when_locker_fails() {
    let keys = held();
    let log = RefCell::new(Vec::new());
    let ok = || {
        log.borrow_mut().push("lock".to_string());
        Ok(())
    };
    let emit = |r: LockReason| log.borrow_mut().push(format!("emit {r:?}"));
    lock_core(&keys, &ok, &emit, LockReason::Manual).unwrap();
    assert!(!keys.is_unlocked());
    assert_eq!(*log.borrow(), ["lock", "emit Manual"]);
    // Idempotent.
    lock_core(&keys, &ok, &emit, LockReason::Manual).unwrap();

    let keys = held();
    let failing = || Err(BookCryptoError::new(CryptoErrorKind::Io, "disk full"));
    let seen = Cell::new(None);
    let e = lock_core(&keys, &failing, &|r| seen.set(Some(r)), LockReason::Manual).unwrap_err();
    assert_eq!(e.kind, CryptoErrorKind::Io);
    assert!(!keys.is_unlocked());
    assert_eq!(seen.get(), Some(LockReason::Manual));
}

#[test]
fn auto_lock_only_fires_while_a_key_is_held() {
    let calls = Cell::new(0);
    let locker = || {
        calls.set(calls.get() + 1);
        Ok(())
    };
    let reasons = RefCell::new(Vec::new());
    let emit = |r| reasons.borrow_mut().push(r);
    let plain = BookKeyState::default();
    for r in [LockReason::Idle, LockReason::Sleep, LockReason::OsLock] {
        assert!(!auto_lock(&plain, &locker, &emit, r));
    }
    assert_eq!(calls.get(), 0, "a plaintext book is never locked");
    assert!(reasons.borrow().is_empty());
    for r in [LockReason::Idle, LockReason::Sleep, LockReason::OsLock] {
        let keys = held();
        assert!(auto_lock(&keys, &locker, &emit, r));
        assert!(!keys.is_unlocked());
    }
    assert_eq!(calls.get(), 3);
    assert_eq!(
        *reasons.borrow(),
        [LockReason::Idle, LockReason::Sleep, LockReason::OsLock]
    );
}

// --- idle and sleep decisions ----------------------------------------------------

#[test]
fn tick_decision_rules() {
    let s = Duration::from_secs;
    let none = Duration::ZERO;
    // Idle
    assert_eq!(
        tick_decision(true, 15, s(15 * 60), s(15), s(15)),
        Some(LockReason::Idle)
    );
    assert_eq!(tick_decision(true, 15, s(15 * 60 - 1), s(15), s(15)), None);
    assert_eq!(
        tick_decision(true, 0, s(99_999), s(15), s(15)),
        None,
        "0 = never"
    );
    // Sleep: wall clock ran far ahead of the monotonic one.
    assert_eq!(
        tick_decision(true, 0, none, s(15), s(15 + 121)),
        Some(LockReason::Sleep)
    );
    assert_eq!(tick_decision(true, 0, none, s(15), s(15 + 120)), None);
    // No key: never.
    assert_eq!(tick_decision(false, 1, s(9999), s(15), s(9999)), None);
}

#[test]
fn session_tick_uses_injected_clocks_and_clamps_idle_minutes() {
    let st = SessionState::default();
    assert_eq!(st.idle_minutes(), 15);
    st.set_idle_minutes(500);
    assert_eq!(st.idle_minutes(), 60);
    st.set_idle_minutes(1);
    let t0 = Instant::now();
    let w0 = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000);
    st.touch(t0);
    assert_eq!(st.tick(t0, w0, true), None);
    let t1 = t0 + Duration::from_secs(15);
    assert_eq!(st.tick(t1, w0 + Duration::from_secs(15), true), None);
    // The wall clock jumps 10 minutes while the monotonic clock moved 15 s: sleep.
    let t2 = t1 + Duration::from_secs(15);
    assert_eq!(
        st.tick(t2, w0 + Duration::from_secs(630), true),
        Some(LockReason::Sleep)
    );
    // A minute without activity: idle.
    let t3 = t0 + Duration::from_secs(60);
    assert_eq!(
        st.tick(t3, w0 + Duration::from_secs(660), true),
        Some(LockReason::Idle)
    );
    // Activity resets the timer; no key held never locks.
    st.touch(t3);
    assert_eq!(
        st.tick(
            t3 + Duration::from_secs(30),
            w0 + Duration::from_secs(690),
            true
        ),
        None
    );
    assert_eq!(
        st.tick(
            t3 + Duration::from_secs(600),
            w0 + Duration::from_secs(1290),
            false
        ),
        None
    );
}

// --- OS events --------------------------------------------------------------------

struct FakeSource {
    events: Vec<OsEvent>,
    fail: bool,
}

impl OsLockSource for FakeSource {
    fn start(&self, sink: OsEventSink) -> Result<(), String> {
        if self.fail {
            return Err("no bus".into());
        }
        for e in &self.events {
            sink(*e);
        }
        Ok(())
    }
}

#[test]
fn os_events_lock_with_the_right_reason_and_never_without_a_key() {
    use std::sync::{Arc, Mutex};
    let locked: Arc<Mutex<Vec<LockReason>>> = Arc::default();
    for holds in [true, false] {
        let sink_locked = locked.clone();
        let sink: OsEventSink = Arc::new(move |ev| {
            os_events::dispatch(ev, holds, |r| sink_locked.lock().unwrap().push(r));
        });
        os_events::start_all(
            vec![
                Box::new(FakeSource {
                    events: vec![OsEvent::ScreenLocked, OsEvent::Sleeping],
                    fail: false,
                }),
                Box::new(FakeSource {
                    events: vec![],
                    fail: true,
                }),
            ],
            sink,
        );
    }
    assert_eq!(
        *locked.lock().unwrap(),
        [LockReason::OsLock, LockReason::Sleep]
    );
}

#[test]
fn nothing_secret_in_session_error_text() {
    let fx = Fx::new(false);
    let e = fx.unlock(Fx::pass("hunter2 hunter2"), false).unwrap_err();
    assert!(!e.message.contains("hunter2"));
    let _ = Path::new("");
}
