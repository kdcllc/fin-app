//! Cross-task integration scenarios: the encrypted-book lifecycle (task 02) and the unlock
//! session (task 03) driven together through their inner functions. Every computer is a
//! `Machine` with its own book, session, key state, folders and in-memory keychain; the share
//! is a temp folder. All data is invented.

use std::cell::RefCell;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

use rusqlite::Connection;
use sha2::{Digest, Sha256};

use super::device::MemorySecretStore;
use super::keys::{self, RecoveryKey};
use super::lifecycle::{self, SetupStore};
use super::session::{self, Env as SEnv, SessionState};
use super::sqlcipher::{is_encrypted_file, open_keyed_connection};
use super::{
    test_dir, BookCryptoError, BookKeyState, CryptoErrorKind, Dek, EnableOptions, EnableResult,
    LockReason, SetupPrepared, UnlockMethod, UnlockResult,
};
use crate::db::{self, BackendError, OpenBookState};
use crate::shared_book::{self, Env, SharedSession};
use crate::shared_lock;
use crate::shared_sync;
use crate::shared_types::{BookKind, LocalCopyState, LockIdentity, OpenIntent, RecoveryChoice};

const PASS: &str = "violet-granite-harbor-lantern-92";
const NEW_PASS: &str = "copper-meadow-ripple-saddle-88";
const NOW: u64 = 1_800_000_000;

type CResult<T> = Result<T, BookCryptoError>;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/// One simulated computer. The keychain survives a restart; everything in memory does not.
struct Machine {
    book: OpenBookState,
    shared: SharedSession,
    keys: BookKeyState,
    setups: SetupStore,
    ssession: SessionState,
    secrets: MemorySecretStore,
    local_root: PathBuf,
    app_data: PathBuf,
    identity: LockIdentity,
}

impl Machine {
    fn new(root: &Path, name: &str) -> Self {
        let local_root = root.join(name).join("local");
        let app_data = root.join(name).join("appdata");
        std::fs::create_dir_all(&local_root).unwrap();
        std::fs::create_dir_all(&app_data).unwrap();
        Self {
            book: OpenBookState::new(),
            shared: SharedSession::new(),
            keys: BookKeyState::default(),
            setups: SetupStore::default(),
            ssession: SessionState::default(),
            secrets: MemorySecretStore::default(),
            local_root,
            app_data,
            identity: LockIdentity {
                lock_id: format!("lock-{name}"),
                computer: name.to_string(),
                user: "tester".into(),
                app_version: "0.0.0".into(),
                pid: 1,
            },
        }
    }

    /// App restart: fresh in-memory state, same folders and same keychain.
    fn restart(&mut self) {
        self.book = OpenBookState::new();
        self.shared = SharedSession::new();
        self.keys = BookKeyState::default();
        self.setups = SetupStore::default();
        self.ssession = SessionState::default();
    }

    fn env(&self) -> Env<'_> {
        Env {
            book: &self.book,
            session: &self.shared,
            local_root: &self.local_root,
            identity: &self.identity,
            now_unix: NOW,
        }
    }

    /// Run `f` with a session `Env` whose publisher is this machine's real shared publish.
    fn sess<R>(&self, now: Instant, f: impl FnOnce(&SEnv) -> R) -> R {
        let publish = || lifecycle::publish_header_impl(&self.env());
        let env = SEnv {
            app_data_dir: &self.app_data,
            store: &self.secrets,
            publish: &publish,
            now,
        };
        f(&env)
    }

    fn unlock(
        &self,
        path: &Path,
        method: UnlockMethod,
        remember: bool,
        now: Instant,
    ) -> CResult<UnlockResult> {
        self.sess(now, |e| {
            session::unlock_core(e, &self.keys, &self.ssession, path, method, remember)
        })
    }

    fn unlock_pass(
        &self,
        path: &Path,
        pass: &str,
        remember: bool,
        now: Instant,
    ) -> CResult<UnlockResult> {
        let method = UnlockMethod::Passphrase {
            secret: pass.into(),
        };
        self.unlock(path, method, remember, now)
    }

    fn unlock_device(&self, path: &Path, now: Instant) -> CResult<Option<UnlockResult>> {
        self.sess(now, |e| {
            session::unlock_device_core(e, &self.keys, &self.ssession, path)
        })
    }

    fn status(&self, path: &Path, now: Instant) -> super::SecurityStatus {
        self.sess(now, |e| {
            session::status_core(e, &self.keys, &self.ssession, path)
        })
    }

    fn lock(&self, emitted: &RefCell<Vec<LockReason>>, reason: LockReason) -> CResult<()> {
        session::lock_core(
            &self.keys,
            &|| lifecycle::lock_book_impl(&self.env()),
            &|r| emitted.borrow_mut().push(r),
            reason,
        )
    }

    fn open_keyed(&self, path: &Path) -> Result<String, BackendError> {
        shared_book::open_book_with_session(
            &self.book,
            &self.keys,
            &self.shared,
            path.to_str().unwrap(),
        )
    }

    fn payees(&self) -> Vec<String> {
        db::with_conn(&self.book, |c| Ok(payee_names(c))).unwrap()
    }
}

fn sha_of(path: &Path) -> String {
    Sha256::digest(std::fs::read(path).unwrap())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn payee_names(conn: &Connection) -> Vec<String> {
    let mut stmt = conn
        .prepare("SELECT name FROM payees ORDER BY name")
        .unwrap();
    stmt.query_map([], |r| r.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
}

fn insert_payee(book: &OpenBookState, name: &str) {
    db::db_execute_impl(
        book,
        "INSERT INTO payees (name) VALUES (?)",
        &[serde_json::json!(name)],
    )
    .unwrap();
}

fn opts(remember: bool, convenience: bool, other: bool) -> EnableOptions {
    EnableOptions {
        remember_device: remember,
        convenience_copy: convenience,
        other_computer_confirmed: other,
    }
}

fn groups_for(p: &SetupPrepared) -> Vec<String> {
    let groups: Vec<&str> = p.recovery_key.split('-').collect();
    p.confirm_indexes
        .iter()
        .map(|i| groups[*i as usize].to_lowercase())
        .collect()
}

/// A plaintext local book at `<root>/book/fin-app.db` with two invented payees, left open.
fn open_local_book(m: &Machine, root: &Path) -> PathBuf {
    let dir = root.join("book");
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("fin-app.db");
    db::open_book_impl(&m.book, path.to_str().unwrap()).unwrap();
    insert_payee(&m.book, "Alder Hardware");
    insert_payee(&m.book, "Birch Bakery");
    path
}

fn enable(m: &Machine, path: &Path, o: &EnableOptions) -> (SetupPrepared, EnableResult) {
    let prepared =
        lifecycle::prepare_setup_impl(&m.book, &m.setups, path.to_str().unwrap(), PASS, NOW)
            .unwrap();
    let result = lifecycle::enable_impl(
        &m.env(),
        &m.keys,
        &m.setups,
        &m.app_data,
        &m.secrets,
        &prepared.setup_id,
        &groups_for(&prepared),
        o,
    )
    .unwrap();
    (prepared, result)
}

struct Shared {
    path: PathBuf,
}

impl Shared {
    fn str(&self) -> &str {
        self.path.to_str().unwrap()
    }
}

fn working_of(m: &Machine, s: &Shared) -> PathBuf {
    shared_sync::working_copy_path(&shared_sync::local_dir_for(&m.local_root, &s.path))
}

/// A plaintext shared book (two payees) written by `a`; `a` has no book open afterwards.
fn make_shared(a: &Machine, root: &Path) -> Shared {
    let share = root.join("share");
    std::fs::create_dir_all(&share).unwrap();
    open_local_book(a, root);
    let moved = shared_book::move_to_shared_impl(&a.env(), share.to_str().unwrap()).unwrap();
    db::close_book(&a.book).unwrap();
    Shared {
        path: PathBuf::from(moved),
    }
}

/// Open the shared book on `a` for writing and encrypt it. `a` keeps the book open.
fn encrypt_shared(a: &Machine, s: &Shared, o: &EnableOptions) -> SetupPrepared {
    shared_book::open_impl_keyed(&a.env(), &a.keys, s.str(), OpenIntent::Write, None).unwrap();
    let working = working_of(a, s);
    enable(a, &working, o).0
}

fn open_write(
    m: &Machine,
    s: &Shared,
    choice: Option<RecoveryChoice>,
) -> Result<PathBuf, BackendError> {
    shared_book::open_impl_keyed(&m.env(), &m.keys, s.str(), OpenIntent::Write, choice)
        .map(|r| PathBuf::from(r.local_path))
}

/// The rows of the book file at `path` (read from a copy, so the original stays untouched).
fn payees_of_file(root: &Path, tag: &str, path: &Path, pass: &str) -> Vec<String> {
    let header = keys::read_header(&keys::sidecar_path(path)).unwrap();
    let dek: Dek = keys::unwrap_with_passphrase(&header, pass).unwrap();
    let copy = root.join(format!("{tag}.db"));
    std::fs::copy(path, &copy).unwrap();
    payee_names(&open_keyed_connection(&copy, &dek, true).unwrap())
}

fn has_payee(names: &[String], name: &str) -> bool {
    names.iter().any(|n| n == name)
}

// ---------------------------------------------------------------------------
// Scenario 1: local round trip
// ---------------------------------------------------------------------------

#[test]
fn scenario_1_local_round_trip_restart_device_unlock_idle_lock_and_passphrase_unlock() {
    let root = test_dir("it-local");
    let mut m = Machine::new(&root, "a");
    let path = open_local_book(&m, &root);
    let (_prepared, result) = enable(&m, &path, &opts(true, true, false));
    assert!(result.device_remembered && result.convenience_stored);
    assert!(is_encrypted_file(&path).unwrap());
    db::close_book(&m.book).unwrap();

    // restart: nothing in memory, the keychain remembers this computer
    m.restart();
    let t0 = Instant::now();
    let err = db::open_book_impl_keyed(&m.book, &m.keys, path.to_str().unwrap()).unwrap_err();
    assert!(matches!(err, BackendError::BookLocked), "{err:?}");
    let st = m.status(&path, t0);
    assert!(st.encrypted && st.header_found && !st.unlocked && st.device_remembered);

    let unlocked = m
        .unlock_device(&path, t0)
        .unwrap()
        .expect("device key unlocks");
    assert!(!unlocked.must_set_new_passphrase);
    assert!(m.keys.is_unlocked());
    db::open_book_impl_keyed(&m.book, &m.keys, path.to_str().unwrap()).unwrap();
    let rows = vec!["Alder Hardware".to_string(), "Birch Bakery".to_string()];
    assert_eq!(m.payees(), rows);

    // idle tick: not yet at 14 minutes, locks at 16 (the default timeout is 15)
    let wall = SystemTime::now();
    assert_eq!(
        m.ssession
            .tick(t0 + Duration::from_secs(14 * 60), wall, true),
        None
    );
    let reason = m
        .ssession
        .tick(t0 + Duration::from_secs(16 * 60), wall, true);
    assert_eq!(reason, Some(LockReason::Idle));
    let emitted = RefCell::new(Vec::new());
    let locked = session::auto_lock(
        &m.keys,
        &|| lifecycle::lock_book_impl(&m.env()),
        &|r| emitted.borrow_mut().push(r),
        reason.unwrap(),
    );
    assert!(locked);
    assert_eq!(*emitted.borrow(), vec![LockReason::Idle]);
    assert!(!m.keys.is_unlocked(), "the key is cleared");
    assert!(
        db::book_kind(&m.book).unwrap().is_none(),
        "the connection is closed"
    );
    assert!(matches!(
        db::db_execute_impl(&m.book, "INSERT INTO payees (name) VALUES ('x')", &[]),
        Err(BackendError::NoBookOpen)
    ));
    assert!(db::with_conn(&m.book, |c| Ok(payee_names(c))).is_err());
    // nothing locks again while no key is held
    assert_eq!(
        m.ssession
            .tick(t0 + Duration::from_secs(40 * 60), wall, false),
        None
    );

    // passphrase unlock after the lock, then the rows are back
    let later = t0 + Duration::from_secs(17 * 60);
    m.unlock_pass(&path, PASS, false, later).unwrap();
    db::open_book_impl_keyed(&m.book, &m.keys, path.to_str().unwrap()).unwrap();
    assert_eq!(m.payees(), rows);
}

// ---------------------------------------------------------------------------
// Scenario 2: two computers, shared
// ---------------------------------------------------------------------------

#[test]
fn scenario_2_two_computers_share_an_encrypted_book() {
    let root = test_dir("it-two");
    let mut a = Machine::new(&root, "a");
    let s = make_shared(&a, &root);
    encrypt_shared(&a, &s, &opts(true, true, true));
    shared_book::close_impl(&a.env()).unwrap();

    // the share holds the encrypted book, its header and a record that gates old apps
    assert!(is_encrypted_file(&s.path).unwrap());
    assert!(keys::sidecar_path(&s.path).is_file());
    let record: serde_json::Value =
        serde_json::from_slice(&std::fs::read(shared_sync::last_write_path(&s.path)).unwrap())
            .unwrap();
    assert_eq!(record["encrypted"], true);
    assert_eq!(
        record["minAppVersion"],
        crate::shared_types::ENCRYPTED_BOOK_MIN_APP_VERSION
    );

    // B: fresh keychain, no key; the shared open returns a path without BookLocked
    let b = Machine::new(&root, "b");
    let t0 = Instant::now();
    let local =
        open_write(&b, &s, None).expect("keyless shared open does not fail with BookLocked");
    assert_eq!(local, working_of(&b, &s));
    assert!(
        db::book_kind(&b.book).unwrap().is_none(),
        "no connection without a key"
    );
    let st = b.status(&local, t0);
    assert!(st.encrypted && st.header_found && !st.device_remembered && !st.unlocked);

    // B unlocks with the passphrase (remember on) and attaches as Shared
    b.unlock_pass(&local, PASS, true, t0).unwrap();
    assert!(b.status(&local, t0).device_remembered);
    b.open_keyed(&local).unwrap();
    assert!(matches!(
        db::book_kind(&b.book).unwrap().unwrap().0,
        BookKind::Shared { .. }
    ));
    shared_book::close_impl(&b.env()).unwrap();
    let local_dir_b = shared_sync::local_dir_for(&b.local_root, &s.path);
    assert_eq!(
        shared_sync::classify_local(&local_dir_b, &s.path).unwrap(),
        LocalCopyState::Clean
    );

    // B edits and writes back
    open_write(&b, &s, None).unwrap();
    b.open_keyed(&local).unwrap();
    insert_payee(&b.book, "Fir Florist");
    shared_book::close_impl(&b.env()).unwrap();
    assert!(has_payee(
        &payees_of_file(&root, "share-after-b", &s.path, PASS),
        "Fir Florist"
    ));

    // A restarts, pulls, unlocks with its remembered device key and sees B's edit
    a.restart();
    let a_local = open_write(&a, &s, None).unwrap();
    assert!(db::book_kind(&a.book).unwrap().is_none());
    assert!(a.unlock_device(&a_local, t0).unwrap().is_some());
    a.open_keyed(&a_local).unwrap();
    let names = a.payees();
    assert!(has_payee(&names, "Fir Florist"), "{names:?}");
    assert!(has_payee(&names, "Alder Hardware"), "{names:?}");
}

// ---------------------------------------------------------------------------
// Scenario 3: forgotten passphrase
// ---------------------------------------------------------------------------

#[test]
fn scenario_3_convenience_unlock_new_passphrase_is_published_and_old_one_stops_working() {
    let root = test_dir("it-forgot");
    let mut a = Machine::new(&root, "a");
    let s = make_shared(&a, &root);
    let prepared = encrypt_shared(&a, &s, &opts(true, true, true));
    shared_book::close_impl(&a.env()).unwrap();
    let t0 = Instant::now();

    // B's first (passphrase) unlock stores the convenience copy the header asks for
    let mut b = Machine::new(&root, "b");
    let b_local = open_write(&b, &s, None).unwrap();
    assert!(
        keys::read_header(&keys::sidecar_path(&b_local))
            .unwrap()
            .convenience_enabled
    );
    b.unlock_pass(&b_local, PASS, true, t0).unwrap();
    assert!(b.status(&b_local, t0).convenience_copy);

    // forgot the passphrase: convenience unlock demands a new one
    b.keys.clear();
    let conv = b
        .unlock(&b_local, UnlockMethod::Convenience, false, t0)
        .unwrap();
    assert!(conv.must_set_new_passphrase);
    assert!(b.keys.is_unlocked());
    b.sess(t0, |e| {
        session::set_new_passphrase_core(e, &b.keys, &b.ssession, NEW_PASS.into())
    })
    .unwrap();
    // no data change, no explicit write-back: the header is on the share already
    assert_eq!(
        sha_of(&keys::sidecar_path(&b_local)),
        sha_of(&keys::sidecar_path(&s.path))
    );
    // asking again is refused: the passphrase was already set
    assert!(b
        .sess(t0, |e| {
            session::set_new_passphrase_core(e, &b.keys, &b.ssession, NEW_PASS.into())
        })
        .is_err());

    // B closes and reopens through the gate: the new header survives the pull
    b.open_keyed(&b_local).unwrap();
    shared_book::close_impl(&b.env()).unwrap();
    open_write(&b, &s, None).unwrap();
    let hb = keys::read_header(&keys::sidecar_path(&b_local)).unwrap();
    assert!(keys::unwrap_with_passphrase(&hb, NEW_PASS).is_ok());
    assert!(keys::unwrap_with_passphrase(&hb, PASS).is_err());
    shared_book::close_impl(&b.env()).unwrap();
    b.restart();

    // A forgets its device key, pulls and unlocks with the new passphrase
    a.restart();
    let a_local = open_write(&a, &s, None).unwrap();
    a.sess(t0, |e| session::forget_device_core(e, &a_local, false))
        .unwrap();
    assert!(!a.status(&a_local, t0).device_remembered);
    assert!(a.unlock_device(&a_local, t0).unwrap().is_none());
    a.unlock_pass(&a_local, NEW_PASS, false, t0).unwrap();
    a.keys.clear();

    // the old passphrase fails on both computers
    let old_a = a.unlock_pass(&a_local, PASS, false, t0).unwrap_err();
    assert_eq!(old_a.kind, CryptoErrorKind::WrongSecret);
    let old_b = b.unlock_pass(&b_local, PASS, false, t0).unwrap_err();
    assert_eq!(old_b.kind, CryptoErrorKind::WrongSecret);

    // the recovery key still works on both
    let rec = || UnlockMethod::Recovery {
        secret: prepared.recovery_key.clone(),
    };
    assert!(
        a.unlock(&a_local, rec(), false, t0)
            .unwrap()
            .must_set_new_passphrase
    );
    assert!(
        b.unlock(&b_local, rec(), false, t0)
            .unwrap()
            .must_set_new_passphrase
    );
    // and the new passphrase opens B too
    b.keys.clear();
    b.unlock_pass(&b_local, NEW_PASS, false, t0).unwrap();
}

// ---------------------------------------------------------------------------
// Scenario 4: lock and exit with a shared book
// ---------------------------------------------------------------------------

#[test]
fn scenario_4a_lock_writes_back_and_exit_releases_the_share_lock_without_a_key() {
    let root = test_dir("it-lock");
    let a = Machine::new(&root, "a");
    let s = make_shared(&a, &root);
    encrypt_shared(&a, &s, &opts(false, false, true));
    insert_payee(&a.book, "Kelp Kitchen");
    assert!(!has_payee(
        &payees_of_file(&root, "before-lock", &s.path, PASS),
        "Kelp Kitchen"
    ));

    let emitted = RefCell::new(Vec::new());
    a.lock(&emitted, LockReason::Manual).unwrap();
    assert_eq!(*emitted.borrow(), vec![LockReason::Manual]);
    assert!(!a.keys.is_unlocked());
    assert!(db::book_kind(&a.book).unwrap().is_none());
    assert!(has_payee(
        &payees_of_file(&root, "after-lock", &s.path, PASS),
        "Kelp Kitchen"
    ));
    assert!(
        shared_lock::read_lock(&s.path).unwrap().is_some(),
        "the locked session still holds the share"
    );

    // exit with no key anywhere: the write-back already happened, the lock goes
    shared_book::exit_impl(&a.env()).unwrap();
    assert!(shared_lock::read_lock(&s.path).unwrap().is_none());
}

#[test]
fn scenario_4b_a_failed_write_back_at_lock_keeps_the_lock_and_offers_the_unsaved_copy() {
    let root = test_dir("it-lockfail");
    let mut a = Machine::new(&root, "a");
    let s = make_shared(&a, &root);
    encrypt_shared(&a, &s, &opts(false, false, true));
    insert_payee(&a.book, "Larch Lighting");
    let working = working_of(&a, &s);
    // the write-back cannot stage its temp file: stands in for an unwritable share
    let obstacle = working.parent().unwrap().join(".writeback.tmp");
    std::fs::create_dir_all(&obstacle).unwrap();
    let share_before = sha_of(&s.path);

    let emitted = RefCell::new(Vec::new());
    let err = a.lock(&emitted, LockReason::Idle).unwrap_err();
    assert!(!err.message.is_empty());
    assert!(
        !a.keys.is_unlocked(),
        "the key is cleared even though the lock failed"
    );
    assert_eq!(
        *emitted.borrow(),
        vec![LockReason::Idle],
        "the UI is told anyway"
    );
    assert!(db::book_kind(&a.book).unwrap().is_none());
    assert_eq!(sha_of(&s.path), share_before, "the share was not changed");

    // exit keeps the share lock so the unsaved copy is offered next start
    shared_book::exit_impl(&a.env()).unwrap();
    assert!(shared_lock::read_lock(&s.path).unwrap().is_some());

    a.restart();
    std::fs::remove_dir_all(&obstacle).unwrap();
    let e = open_write(&a, &s, None).unwrap_err();
    assert!(
        matches!(e, BackendError::SharedConflict(_)),
        "the unsaved copy is offered: {e:?}"
    );
    let local = open_write(&a, &s, Some(RecoveryChoice::WriteBackLocal)).unwrap();
    assert_eq!(local, working);
    let t0 = Instant::now();
    a.unlock_pass(&local, PASS, false, t0).unwrap();
    a.open_keyed(&local).unwrap();
    assert!(
        has_payee(&a.payees(), "Larch Lighting"),
        "the unsaved edit survived"
    );
    shared_book::save_impl(&a.env()).unwrap();
    assert!(has_payee(
        &payees_of_file(&root, "recovered", &s.path, PASS),
        "Larch Lighting"
    ));
}

// ---------------------------------------------------------------------------
// Scenario 5: version gate
// ---------------------------------------------------------------------------

#[test]
fn scenario_5_a_book_that_needs_a_newer_app_is_refused_before_the_lock() {
    let root = test_dir("it-gate");
    let a = Machine::new(&root, "a");
    let s = make_shared(&a, &root);
    encrypt_shared(&a, &s, &opts(false, false, true));
    shared_book::close_impl(&a.env()).unwrap();
    assert!(shared_lock::read_lock(&s.path).unwrap().is_none());

    let newer = r#"{"version":1,"fingerprint":{"size":1,"mtimeUnixMs":2,"sha256":"ab"},"computer":"x","writtenUnix":3,"encrypted":true,"minAppVersion":"999.0.0"}"#;
    std::fs::write(shared_sync::last_write_path(&s.path), newer).unwrap();
    let before = sha_of(&s.path);

    let b = Machine::new(&root, "b");
    for intent in [
        OpenIntent::Write,
        OpenIntent::TakeOver,
        OpenIntent::ReadOnly,
    ] {
        let err =
            shared_book::open_impl_keyed(&b.env(), &b.keys, s.str(), intent, None).unwrap_err();
        assert!(matches!(err, BackendError::AppTooOld(_)), "{err:?}");
        assert!(
            shared_lock::read_lock(&s.path).unwrap().is_none(),
            "no lock was taken"
        );
    }
    assert!(!working_of(&b, &s).exists(), "nothing was pulled");
    assert_eq!(sha_of(&s.path), before);
    let kind = BookCryptoError::from(BackendError::AppTooOld("9".into())).kind;
    assert_eq!(kind, CryptoErrorKind::AppTooOld);
}

// ---------------------------------------------------------------------------
// Scenario 6: wrong secrets never change files
// ---------------------------------------------------------------------------

fn listing(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

#[test]
fn scenario_6_wrong_secrets_leave_book_and_headers_byte_identical() {
    let root = test_dir("it-wrong");
    let mut m = Machine::new(&root, "a");
    let path = open_local_book(&m, &root);
    let (_prepared, result) = enable(&m, &path, &opts(false, false, false));
    db::close_book(&m.book).unwrap();
    m.restart();

    let sidecar = keys::sidecar_path(&path);
    let mirror = keys::mirror_path(&m.app_data, &result.book_id);
    let book_dir = path.parent().unwrap().to_path_buf();
    let snap = || {
        (
            sha_of(&path),
            sha_of(&sidecar),
            sha_of(&mirror),
            listing(&book_dir),
        )
    };
    let before = snap();
    let t0 = Instant::now();

    let wrong_pass = m
        .unlock_pass(&path, "not-the-passphrase-at-all-77", false, t0)
        .unwrap_err();
    assert_eq!(wrong_pass.kind, CryptoErrorKind::WrongSecret);
    let other_key = RecoveryKey::generate().unwrap().to_display();
    let wrong_rec = m
        .unlock(
            &path,
            UnlockMethod::Recovery { secret: other_key },
            false,
            t0,
        )
        .unwrap_err();
    assert_eq!(wrong_rec.kind, CryptoErrorKind::WrongSecret);
    let junk_rec = m
        .unlock(
            &path,
            UnlockMethod::Recovery {
                secret: "nonsense".into(),
            },
            false,
            t0,
        )
        .unwrap_err();
    assert_eq!(junk_rec.kind, CryptoErrorKind::WrongSecret);
    let no_conv = m
        .unlock(&path, UnlockMethod::Convenience, false, t0)
        .unwrap_err();
    assert_eq!(no_conv.kind, CryptoErrorKind::WrongSecret);

    assert!(!m.keys.is_unlocked());
    assert_eq!(snap(), before, "wrong secrets must not change any file");
}
