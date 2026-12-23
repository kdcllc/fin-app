//! Tests of the encrypted book lifecycle: keyed opens, setup and migration, backups and
//! restore, shared sync, lock. All data is invented; every file lives in a temp folder.

use std::path::{Path, PathBuf};

use rusqlite::Connection;
use sha2::{Digest, Sha256};

use super::*;
use crate::book_crypto::device::MemorySecretStore;
use crate::book_crypto::sqlcipher::{is_encrypted_file, open_keyed_connection, VerifySnapshot};
use crate::db::{self, BackendError, OpenBookState};
use crate::shared_book::{self, Env, SharedSession};
use crate::shared_lock;
use crate::shared_sync;
use crate::shared_types::{BookModeName, LocalCopyState, LockIdentity, OpenIntent, RecoveryChoice};

pub(crate) const PASS: &str = "violet-granite-harbor-lantern-92";
pub(crate) const NOW: u64 = 1_800_000_000;

/// One simulated computer: its own book, session, key state, folders and keychain.
pub(crate) struct Machine {
    pub book: OpenBookState,
    pub session: SharedSession,
    pub keys: BookKeyState,
    pub setups: SetupStore,
    pub secrets: MemorySecretStore,
    pub local_root: PathBuf,
    pub app_data: PathBuf,
    pub identity: LockIdentity,
}

impl Machine {
    pub fn new(root: &Path, name: &str) -> Self {
        let local_root = root.join(name).join("local");
        let app_data = root.join(name).join("appdata");
        std::fs::create_dir_all(&local_root).unwrap();
        std::fs::create_dir_all(&app_data).unwrap();
        Self {
            book: OpenBookState::new(),
            session: SharedSession::new(),
            keys: BookKeyState::default(),
            setups: SetupStore::default(),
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

    /// The same computer after a restart: fresh book, session and key state, same folders.
    pub fn restarted(&self) -> Self {
        Self {
            book: OpenBookState::new(),
            session: SharedSession::new(),
            keys: BookKeyState::default(),
            setups: SetupStore::default(),
            secrets: MemorySecretStore::default(),
            local_root: self.local_root.clone(),
            app_data: self.app_data.clone(),
            identity: self.identity.clone(),
        }
    }

    pub fn env(&self) -> Env<'_> {
        Env {
            book: &self.book,
            session: &self.session,
            local_root: &self.local_root,
            identity: &self.identity,
            now_unix: NOW,
        }
    }
}

pub(crate) fn temp_root(tag: &str) -> PathBuf {
    crate::book_crypto::test_dir(tag)
}

pub(crate) fn sha_of(path: &Path) -> String {
    Sha256::digest(std::fs::read(path).unwrap())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

pub(crate) fn insert_payee(book: &OpenBookState, name: &str) {
    db::db_execute_impl(
        book,
        "INSERT INTO payees (name) VALUES (?)",
        &[serde_json::json!(name)],
    )
    .unwrap();
}

pub(crate) fn payee_names(conn: &Connection) -> Vec<String> {
    let mut stmt = conn
        .prepare("SELECT name FROM payees ORDER BY name")
        .unwrap();
    stmt.query_map([], |r| r.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
}

/// A local book at `<root>/book/fin-app.db` with two invented payees, left open.
pub(crate) fn open_local_book(m: &Machine, root: &Path) -> PathBuf {
    let dir = root.join("book");
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("fin-app.db");
    db::open_book_impl(&m.book, path.to_str().unwrap()).unwrap();
    insert_payee(&m.book, "Alder Hardware");
    insert_payee(&m.book, "Birch Bakery");
    path
}

pub(crate) fn groups_for(prepared: &SetupPrepared) -> Vec<String> {
    let groups: Vec<&str> = prepared.recovery_key.split('-').collect();
    prepared
        .confirm_indexes
        .iter()
        .map(|i| groups[*i as usize].to_lowercase())
        .collect()
}

pub(crate) fn options(remember: bool, convenience: bool, other: bool) -> EnableOptions {
    EnableOptions {
        remember_device: remember,
        convenience_copy: convenience,
        other_computer_confirmed: other,
    }
}

pub(crate) fn prepare(m: &Machine, path: &Path) -> CryptoResult<SetupPrepared> {
    prepare_setup_impl(&m.book, &m.setups, path.to_str().unwrap(), PASS, NOW)
}

pub(crate) fn enable(
    m: &Machine,
    prepared: &SetupPrepared,
    opts: &EnableOptions,
) -> CryptoResult<EnableResult> {
    enable_impl(
        &m.env(),
        &m.keys,
        &m.setups,
        &m.app_data,
        &m.secrets,
        &prepared.setup_id,
        &groups_for(prepared),
        opts,
    )
}

/// The key of an encrypted book, derived from its sidecar with the passphrase.
pub(crate) fn unlock_key(path: &Path) -> Dek {
    let header = keys::read_header(&keys::sidecar_path(path)).unwrap();
    keys::unwrap_with_passphrase(&header, PASS).unwrap()
}

pub(crate) fn set_key(m: &Machine, path: &Path) {
    let header = keys::read_header(&keys::sidecar_path(path)).unwrap();
    let dek = keys::unwrap_with_passphrase(&header, PASS).unwrap();
    m.keys.set(UnlockedKey {
        book_id: header.book_id,
        book_path: path.to_path_buf(),
        dek,
    });
}

pub(crate) fn snapshot_plain(path: &Path) -> VerifySnapshot {
    let conn = Connection::open(path).unwrap();
    VerifySnapshot::capture(&conn).unwrap()
}

pub(crate) fn snapshot_keyed(path: &Path, dek: &Dek) -> VerifySnapshot {
    let conn = open_keyed_connection(path, dek, true).unwrap();
    VerifySnapshot::capture(&conn).unwrap()
}

// ---------------------------------------------------------------------------
// Keyed opens, setup and migration
// ---------------------------------------------------------------------------

#[test]
fn enable_encrypts_the_book_and_reports_everything() {
    let root = temp_root("enable");
    let m = Machine::new(&root, "a");
    let path = open_local_book(&m, &root);
    db::close_book(&m.book).unwrap();
    let before = snapshot_plain(&path);
    db::open_book_impl(&m.book, path.to_str().unwrap()).unwrap();

    let prepared = prepare(&m, &path).unwrap();
    assert_eq!(prepared.recovery_key.split('-').count(), 7);
    assert_ne!(prepared.confirm_indexes[0], prepared.confirm_indexes[1]);
    let result = enable(&m, &prepared, &options(true, true, false)).unwrap();

    let head = std::fs::read(&path).unwrap();
    assert_ne!(&head[..16], b"SQLite format 3\0");
    assert!(is_encrypted_file(&path).unwrap());
    let sidecar = keys::read_header(&keys::sidecar_path(&path)).unwrap();
    assert!(keys::mirror_path(&m.app_data, &result.book_id).is_file());
    assert!(sidecar.convenience_enabled);
    assert_eq!(sidecar.book_id, result.book_id);
    assert!(result.device_remembered && result.convenience_stored);
    assert!(Path::new(&result.plaintext_kept_at).is_file());
    assert!(m.keys.is_unlocked());

    // the keyed book is the one open, with equal contents and user_version
    db::close_book(&m.book).unwrap();
    let dek = unlock_key(&path);
    let after = snapshot_keyed(&path, &dek);
    assert_eq!(after, before);
    assert_eq!(after.user_version, db::latest_migration_version());
}

#[test]
fn convenience_flag_follows_the_option() {
    let root = temp_root("conv");
    let m = Machine::new(&root, "a");
    let path = open_local_book(&m, &root);
    let prepared = prepare(&m, &path).unwrap();
    let result = enable(&m, &prepared, &options(false, false, false)).unwrap();
    let sidecar = keys::read_header(&keys::sidecar_path(&path)).unwrap();
    assert!(!sidecar.convenience_enabled);
    assert!(!result.device_remembered && !result.convenience_stored);
}

#[test]
fn device_failures_are_reported_not_fatal() {
    let root = temp_root("devfail");
    let m = Machine::new(&root, "a");
    m.secrets
        .unavailable
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let path = open_local_book(&m, &root);
    let prepared = prepare(&m, &path).unwrap();
    let result = enable(&m, &prepared, &options(true, true, false)).unwrap();
    assert!(!result.device_remembered && !result.convenience_stored);
    assert!(is_encrypted_file(&path).unwrap());
}

#[test]
fn validation_errors() {
    let root = temp_root("validate");
    let m = Machine::new(&root, "a");
    let path = open_local_book(&m, &root);

    let weak = prepare_setup_impl(&m.book, &m.setups, path.to_str().unwrap(), "abc", NOW);
    assert_eq!(weak.unwrap_err().kind, CryptoErrorKind::WeakPassphrase);

    let prepared = prepare(&m, &path).unwrap();
    let mut wrong = groups_for(&prepared);
    wrong[0] = "zzzz".into();
    let e = enable_impl(
        &m.env(),
        &m.keys,
        &m.setups,
        &m.app_data,
        &m.secrets,
        &prepared.setup_id,
        &wrong,
        &options(false, false, false),
    )
    .unwrap_err();
    assert_eq!(e.kind, CryptoErrorKind::RecoveryConfirmMismatch);
    assert!(!is_encrypted_file(&path).unwrap());

    let late = Env {
        now_unix: NOW + 31 * 60,
        ..m.env()
    };
    let e = enable_impl(
        &late,
        &m.keys,
        &m.setups,
        &m.app_data,
        &m.secrets,
        &prepared.setup_id,
        &groups_for(&prepared),
        &options(false, false, false),
    )
    .unwrap_err();
    assert_eq!(e.kind, CryptoErrorKind::SetupExpired);
    let e = enable(&m, &prepared, &options(false, false, false)).unwrap_err();
    assert_eq!(e.kind, CryptoErrorKind::SetupExpired);

    db::set_read_only(&m.book, Some("snapshot".into())).unwrap();
    assert_eq!(
        prepare(&m, &path).unwrap_err().kind,
        CryptoErrorKind::ReadOnly
    );
    db::set_read_only(&m.book, None).unwrap();

    let prepared = prepare(&m, &path).unwrap();
    enable(&m, &prepared, &options(false, false, false)).unwrap();
    assert_eq!(
        prepare(&m, &path).unwrap_err().kind,
        CryptoErrorKind::AlreadyEncrypted
    );
}

#[test]
fn locked_open_changes_nothing_and_keyed_open_works() {
    let root = temp_root("locked");
    let m = Machine::new(&root, "a");
    let path = open_local_book(&m, &root);
    let prepared = prepare(&m, &path).unwrap();
    enable(&m, &prepared, &options(false, false, false)).unwrap();
    db::close_book(&m.book).unwrap();

    let backups = path.parent().unwrap().join("backups");
    let backups_before = std::fs::read_dir(&backups).unwrap().count();
    let before = sha_of(&path);
    let fresh = m.restarted();
    let err = db::open_book_impl(&fresh.book, path.to_str().unwrap()).unwrap_err();
    assert!(matches!(err, BackendError::BookLocked), "{err:?}");
    assert_eq!(sha_of(&path), before);
    assert_eq!(
        std::fs::read_dir(&backups).unwrap().count(),
        backups_before,
        "a locked open makes no pre-migration backup"
    );

    set_key(&fresh, &path);
    db::open_book_impl_keyed(&fresh.book, &fresh.keys, path.to_str().unwrap()).unwrap();
    let names = db::with_conn(&fresh.book, |c| Ok(payee_names(c))).unwrap();
    assert!(names.contains(&"Alder Hardware".to_string()));
}

#[test]
fn stale_migration_temp_is_deleted_at_open() {
    let root = temp_root("stale");
    let m = Machine::new(&root, "a");
    let dir = root.join("book");
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("fin-app.db");
    let tmp = db::migration_temp_path(&path);
    std::fs::write(&tmp, b"half-written").unwrap();
    db::open_book_impl(&m.book, path.to_str().unwrap()).unwrap();
    assert!(!tmp.exists());
}

#[test]
fn an_encrypted_book_at_an_older_schema_is_backed_up_after_keying() {
    let root = temp_root("oldschema");
    let m = Machine::new(&root, "a");
    let path = open_local_book(&m, &root);
    let prepared = prepare(&m, &path).unwrap();
    enable(&m, &prepared, &options(false, false, false)).unwrap();
    db::with_conn(&m.book, |c| {
        c.execute_batch("PRAGMA user_version = 1;")
            .map_err(|e| BackendError::Sqlite(e.to_string()))
    })
    .unwrap();
    db::close_book(&m.book).unwrap();
    let again = m.restarted();
    set_key(&again, &path);
    let r = db::open_book_impl_keyed(&again.book, &again.keys, path.to_str().unwrap());
    assert!(!matches!(r, Err(BackendError::BookLocked)), "{r:?}");
    // the pre-migration backup ran after keying: it is an encrypted file with its header copy
    let backups = path.parent().unwrap().join("backups");
    let encrypted: Vec<PathBuf> = std::fs::read_dir(&backups)
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.extension().is_some_and(|x| x == "db"))
        .filter(|p| is_encrypted_file(p).unwrap())
        .collect();
    assert!(
        !encrypted.is_empty(),
        "an encrypted pre-migration backup exists"
    );
}

// ---------------------------------------------------------------------------
// Backups and restore
// ---------------------------------------------------------------------------

#[test]
fn encrypted_backup_has_a_header_copy_and_retention_removes_both() {
    let root = temp_root("backup");
    let m = Machine::new(&root, "a");
    let path = open_local_book(&m, &root);
    let prepared = prepare(&m, &path).unwrap();
    enable(&m, &prepared, &options(false, false, false)).unwrap();

    let first = db::backup_now_impl(&m.book, Some(1)).unwrap();
    let first_path = PathBuf::from(&first.path);
    assert!(is_encrypted_file(&first_path).unwrap());
    let header = crate::backup::backup_header_path(&first_path);
    assert!(header.is_file());
    insert_payee(&m.book, "Cedar Cafe");
    std::thread::sleep(std::time::Duration::from_millis(1100));
    let second = db::backup_now_impl(&m.book, Some(1)).unwrap();
    assert!(!first_path.exists(), "retention removes the old backup");
    assert!(!header.exists(), "and its header copy");
    assert!(crate::backup::backup_header_path(Path::new(&second.path)).is_file());
    assert_eq!(db::list_backups_impl(&m.book).unwrap().len(), 1);
}

#[test]
fn plaintext_backup_restored_into_an_encrypted_book_ends_encrypted() {
    let root = temp_root("restore");
    let m = Machine::new(&root, "a");
    let path = open_local_book(&m, &root);
    let plain_backup = db::backup_now_impl(&m.book, None).unwrap();
    assert!(!is_encrypted_file(Path::new(&plain_backup.path)).unwrap());
    insert_payee(&m.book, "Cedar Cafe");
    let prepared = prepare(&m, &path).unwrap();
    enable(&m, &prepared, &options(false, false, false)).unwrap();

    db::restore_backup_impl(&m.book, &plain_backup.path).unwrap();
    assert!(is_encrypted_file(&path).unwrap());
    let names = db::with_conn(&m.book, |c| Ok(payee_names(c))).unwrap();
    assert!(names.contains(&"Birch Bakery".to_string()));
    assert!(!names.contains(&"Cedar Cafe".to_string()), "{names:?}");

    // an encrypted backup restores keyed
    insert_payee(&m.book, "Dune Deli");
    let enc_backup = db::backup_now_impl(&m.book, None).unwrap();
    insert_payee(&m.book, "Elm Emporium");
    db::restore_backup_impl(&m.book, &enc_backup.path).unwrap();
    let names = db::with_conn(&m.book, |c| Ok(payee_names(c))).unwrap();
    assert!(names.contains(&"Dune Deli".to_string()));
    assert!(!names.contains(&"Elm Emporium".to_string()));
    assert!(is_encrypted_file(&path).unwrap());
}

#[test]
fn locked_backup_verification_reports_book_locked() {
    let root = temp_root("lockedbackup");
    let m = Machine::new(&root, "a");
    let path = open_local_book(&m, &root);
    let prepared = prepare(&m, &path).unwrap();
    enable(&m, &prepared, &options(false, false, false)).unwrap();
    let b = db::backup_now_impl(&m.book, None).unwrap();
    let err = crate::backup::probe_backup_integrity_keyed(Path::new(&b.path), None).unwrap_err();
    assert!(matches!(err, BackendError::BookLocked));
    let dek = unlock_key(&path);
    crate::backup::probe_backup_integrity_keyed(Path::new(&b.path), Some(&dek)).unwrap();
}

// ---------------------------------------------------------------------------
// Shared books
// ---------------------------------------------------------------------------

pub(crate) struct Shared {
    pub shared_path: PathBuf,
}

/// A shared book with two invented payees, written by `a`; `a` has no book open afterwards.
pub(crate) fn make_shared(a: &Machine, root: &Path) -> Shared {
    let share = root.join("share");
    std::fs::create_dir_all(&share).unwrap();
    open_local_book(a, root);
    let moved = shared_book::move_to_shared_impl(&a.env(), share.to_str().unwrap()).unwrap();
    db::close_book(&a.book).unwrap();
    Shared {
        shared_path: PathBuf::from(moved),
    }
}

pub(crate) fn working_of(m: &Machine, s: &Shared) -> PathBuf {
    shared_sync::working_copy_path(&shared_sync::local_dir_for(&m.local_root, &s.shared_path))
}

fn open_shared(m: &Machine, s: &Shared) -> crate::shared_types::SharedOpenResult {
    shared_book::open_impl(
        &m.env(),
        s.shared_path.to_str().unwrap(),
        OpenIntent::Write,
        None,
    )
    .unwrap()
}

/// Open the shared book on `m` and encrypt it (other computer confirmed).
pub(crate) fn encrypt_shared(m: &Machine, s: &Shared) -> EnableResult {
    open_shared(m, s);
    let working = working_of(m, s);
    let prepared = prepare(m, &working).unwrap();
    enable(m, &prepared, &options(false, false, true)).unwrap()
}

#[test]
fn shared_enable_requires_the_other_computer_confirmation() {
    let root = temp_root("sharedconfirm");
    let a = Machine::new(&root, "a");
    let s = make_shared(&a, &root);
    open_shared(&a, &s);
    let working = working_of(&a, &s);
    let prepared = prepare(&a, &working).unwrap();
    let e = enable(&a, &prepared, &options(false, false, false)).unwrap_err();
    assert_eq!(e.kind, CryptoErrorKind::OtherComputerNotConfirmed);
    assert!(!is_encrypted_file(&working).unwrap());
}

#[test]
fn shared_encrypted_write_back_publishes_file_header_and_record() {
    let root = temp_root("sharedwb");
    let a = Machine::new(&root, "a");
    let s = make_shared(&a, &root);
    encrypt_shared(&a, &s);

    assert!(is_encrypted_file(&s.shared_path).unwrap());
    assert!(keys::sidecar_path(&s.shared_path).is_file());
    let record: serde_json::Value = serde_json::from_slice(
        &std::fs::read(shared_sync::last_write_path(&s.shared_path)).unwrap(),
    )
    .unwrap();
    assert_eq!(record["encrypted"], true);
    assert_eq!(
        record["minAppVersion"],
        crate::shared_types::ENCRYPTED_BOOK_MIN_APP_VERSION
    );
    assert_eq!(record["version"], 1);
    assert!(shared_sync::check_min_app_version_for(&s.shared_path, "0.37.0").is_ok());
    assert!(matches!(
        shared_sync::check_min_app_version_for(&s.shared_path, "0.36.9"),
        Err(BackendError::AppTooOld(_))
    ));
}

#[test]
fn old_last_write_records_parse_and_a_newer_minimum_is_refused_before_the_lock() {
    let root = temp_root("sharedver");
    let a = Machine::new(&root, "a");
    let s = make_shared(&a, &root);
    let old = r#"{"version":1,"fingerprint":{"size":1,"mtimeUnixMs":2,"sha256":"ab"},"computer":"x","writtenUnix":3}"#;
    let rec: crate::shared_types::LastWriteRecord = serde_json::from_str(old).unwrap();
    assert!(!rec.encrypted && rec.min_app_version.is_none());

    let newer = r#"{"version":1,"fingerprint":{"size":1,"mtimeUnixMs":2,"sha256":"ab"},"computer":"x","writtenUnix":3,"encrypted":true,"minAppVersion":"999.0.0"}"#;
    std::fs::write(shared_sync::last_write_path(&s.shared_path), newer).unwrap();
    let before = sha_of(&s.shared_path);
    let err = shared_book::open_impl(
        &a.env(),
        s.shared_path.to_str().unwrap(),
        OpenIntent::Write,
        None,
    )
    .unwrap_err();
    assert!(matches!(err, BackendError::AppTooOld(_)), "{err:?}");
    assert!(shared_lock::read_lock(&s.shared_path).unwrap().is_none());
    assert_eq!(sha_of(&s.shared_path), before);
    assert!(!working_of(&a, &s).exists());
    let ro = shared_book::open_impl(
        &a.env(),
        s.shared_path.to_str().unwrap(),
        OpenIntent::ReadOnly,
        None,
    )
    .unwrap_err();
    assert!(matches!(ro, BackendError::AppTooOld(_)), "{ro:?}");
}

#[test]
fn publish_header_survives_the_next_pull() {
    let root = temp_root("publish");
    let a = Machine::new(&root, "a");
    let s = make_shared(&a, &root);
    encrypt_shared(&a, &s);
    let working = working_of(&a, &s);

    let mut header = keys::read_header(&keys::sidecar_path(&working)).unwrap();
    let dek = unlock_key(&working);
    keys::rewrap_passphrase(&mut header, &dek, "amber-quartz-meadow-ripple-41").unwrap();
    keys::write_header_atomic(&keys::sidecar_path(&working), &header).unwrap();
    publish_header_impl(&a.env()).unwrap();
    assert_eq!(
        sha_of(&keys::sidecar_path(&working)),
        sha_of(&keys::sidecar_path(&s.shared_path))
    );
    shared_book::close_impl(&a.env()).unwrap();
    // lose the working copy's header, then pull again through the gate
    std::fs::remove_file(keys::sidecar_path(&working)).unwrap();
    shared_book::open_impl_keyed(
        &a.env(),
        &a.keys,
        s.shared_path.to_str().unwrap(),
        OpenIntent::Write,
        None,
    )
    .unwrap();
    let after = keys::read_header(&keys::sidecar_path(&working)).unwrap();
    assert!(keys::unwrap_with_passphrase(&after, "amber-quartz-meadow-ripple-41").is_ok());
}

#[test]
fn publish_header_needs_the_lock_in_shared_mode_and_is_a_noop_locally() {
    let root = temp_root("publishlocal");
    let a = Machine::new(&root, "a");
    assert!(publish_header_impl(&a.env()).is_ok());
    let s = make_shared(&a, &root);
    open_shared(&a, &s);
    shared_lock::release(&s.shared_path, &a.identity).unwrap();
    // the lock is gone: the header is not published
    assert!(publish_header_impl(&a.env()).is_err());
    assert!(!keys::sidecar_path(&s.shared_path).exists());
}

#[test]
fn two_computers_share_an_encrypted_book() {
    let root = temp_root("twocomputers");
    let a = Machine::new(&root, "a");
    let s = make_shared(&a, &root);
    encrypt_shared(&a, &s);
    shared_book::close_impl(&a.env()).unwrap();

    // B pulls without a key, unlocks with the passphrase, opens, changes nothing, closes
    let b = Machine::new(&root, "b");
    let shared_str = s.shared_path.to_str().unwrap();
    let opened =
        shared_book::open_impl_keyed(&b.env(), &b.keys, shared_str, OpenIntent::Write, None)
            .unwrap();
    assert!(
        db::book_kind(&b.book).unwrap().is_none(),
        "no connection yet"
    );
    let working_b = PathBuf::from(&opened.local_path);
    set_key(&b, &working_b);
    shared_book::open_book_with_session(&b.book, &b.keys, &b.session, &opened.local_path).unwrap();
    assert!(matches!(
        db::book_kind(&b.book).unwrap().unwrap().0,
        crate::shared_types::BookKind::Shared { .. }
    ));
    shared_book::close_impl(&b.env()).unwrap();
    let local_dir_b = shared_sync::local_dir_for(&b.local_root, &s.shared_path);
    assert_eq!(
        shared_sync::classify_local(&local_dir_b, &s.shared_path).unwrap(),
        LocalCopyState::Clean
    );

    // B changes data and writes back; A pulls and sees it with its held key
    shared_book::open_impl_keyed(&b.env(), &b.keys, shared_str, OpenIntent::Write, None).unwrap();
    insert_payee(&b.book, "Fir Florist");
    shared_book::close_impl(&b.env()).unwrap();
    shared_book::open_impl_keyed(&a.env(), &a.keys, shared_str, OpenIntent::Write, None).unwrap();
    let names = db::with_conn(&a.book, |c| Ok(payee_names(c))).unwrap();
    assert!(names.contains(&"Fir Florist".to_string()), "{names:?}");
}

#[test]
fn keyless_open_defers_checks_and_a_failing_deferred_write_back_leaves_nothing() {
    let root = temp_root("keyless");
    let a = Machine::new(&root, "a");
    let s = make_shared(&a, &root);
    encrypt_shared(&a, &s);
    let working = working_of(&a, &s);
    // A "crashes" with an unsaved change in its working copy (its lock stays on the share)
    insert_payee(&a.book, "Gum Grocer");
    let a2 = a.restarted();
    drop(a);

    let shared_str = s.shared_path.to_str().unwrap();
    let r = shared_book::open_impl(
        &a2.env(),
        shared_str,
        OpenIntent::Write,
        Some(RecoveryChoice::WriteBackLocal),
    )
    .unwrap();
    assert_eq!(PathBuf::from(&r.local_path), working);
    assert!(db::book_kind(&a2.book).unwrap().is_none());
    assert!(shared_lock::read_lock(&s.shared_path).unwrap().is_some());

    // the shared file changes behind the app's back: the deferred write-back must fail
    std::fs::write(&s.shared_path, b"replaced behind the app's back").unwrap();
    set_key(&a2, &working);
    let e = shared_book::open_book_with_session(
        &a2.book,
        &a2.keys,
        &a2.session,
        working.to_str().unwrap(),
    )
    .unwrap_err();
    assert!(matches!(e, BackendError::SharedConflict(_)), "{e:?}");
    assert!(db::book_kind(&a2.book).unwrap().is_none());
    assert_eq!(
        shared_book::status_impl(&a2.env()).unwrap().mode,
        BookModeName::Local
    );
    assert!(shared_lock::read_lock(&s.shared_path).unwrap().is_none());
}

#[test]
fn keyless_deferred_write_back_succeeds_at_the_keyed_open() {
    let root = temp_root("keylessok");
    let a = Machine::new(&root, "a");
    let s = make_shared(&a, &root);
    encrypt_shared(&a, &s);
    let working = working_of(&a, &s);
    insert_payee(&a.book, "Gum Grocer");
    let a2 = a.restarted();
    drop(a);
    let shared_str = s.shared_path.to_str().unwrap();
    shared_book::open_impl(
        &a2.env(),
        shared_str,
        OpenIntent::Write,
        Some(RecoveryChoice::WriteBackLocal),
    )
    .unwrap();
    set_key(&a2, &working);
    shared_book::open_book_with_session(&a2.book, &a2.keys, &a2.session, working.to_str().unwrap())
        .unwrap();
    let (kind, ro) = db::book_kind(&a2.book).unwrap().unwrap();
    assert!(matches!(kind, crate::shared_types::BookKind::Shared { .. }));
    assert!(ro.is_none());
    let local_dir = shared_sync::local_dir_for(&a2.local_root, &s.shared_path);
    shared_book::close_impl(&a2.env()).unwrap();
    assert_eq!(
        shared_sync::classify_local(&local_dir, &s.shared_path).unwrap(),
        LocalCopyState::Clean
    );
}

#[test]
fn keyless_read_only_intents_return_a_path_without_book_locked() {
    let root = temp_root("keylessro");
    let a = Machine::new(&root, "a");
    let s = make_shared(&a, &root);
    encrypt_shared(&a, &s);
    shared_book::close_impl(&a.env()).unwrap();
    let shared_str = s.shared_path.to_str().unwrap();

    let b = Machine::new(&root, "b");
    let r = shared_book::open_impl(&b.env(), shared_str, OpenIntent::ReadOnly, None).unwrap();
    let snap = PathBuf::from(&r.local_path);
    assert!(is_encrypted_file(&snap).unwrap());
    assert!(keys::sidecar_path(&snap).is_file());
    assert!(db::book_kind(&b.book).unwrap().is_none());
    set_key(&b, &snap);
    shared_book::open_book_with_session(&b.book, &b.keys, &b.session, &r.local_path).unwrap();
    let (_, ro) = db::book_kind(&b.book).unwrap().unwrap();
    assert!(ro.is_some(), "the read-only reason survives the keyed open");

    // local copy read-only on A (which has a working copy): byte copy plus header
    let a2 = a.restarted();
    let r =
        shared_book::open_impl(&a2.env(), shared_str, OpenIntent::LocalCopyReadOnly, None).unwrap();
    let snap = PathBuf::from(&r.local_path);
    assert!(is_encrypted_file(&snap).unwrap());
    assert!(keys::sidecar_path(&snap).is_file());
    assert!(db::book_kind(&a2.book).unwrap().is_none());
}

#[test]
fn gate_classifies_an_encrypted_copy_with_a_non_empty_wal_as_unsaved() {
    let root = temp_root("gate");
    let a = Machine::new(&root, "a");
    let s = make_shared(&a, &root);
    encrypt_shared(&a, &s);
    shared_book::close_impl(&a.env()).unwrap();
    let working = working_of(&a, &s);
    let local_dir = shared_sync::local_dir_for(&a.local_root, &s.shared_path);
    assert_eq!(
        shared_sync::classify_local(&local_dir, &s.shared_path).unwrap(),
        LocalCopyState::Clean
    );
    let dek = unlock_key(&working);
    let conn = open_keyed_connection(&working, &dek, false).unwrap();
    conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;")
        .unwrap();
    conn.execute("INSERT INTO payees (name) VALUES ('Hazel Hardware')", [])
        .unwrap();
    let wal = PathBuf::from(format!("{}-wal", working.display()));
    assert!(std::fs::metadata(&wal).unwrap().len() > 0);
    let state = shared_sync::classify_local(&local_dir, &s.shared_path).unwrap();
    assert!(matches!(state, LocalCopyState::Unsaved { .. }), "{state:?}");
    assert!(wal.exists(), "classification never deletes the wal");
    drop(conn);
}

#[test]
fn keyless_keep_shared_conflict_copy_contains_the_unsaved_rows() {
    let root = temp_root("conflict");
    let a = Machine::new(&root, "x");
    let s = make_shared(&a, &root);
    encrypt_shared(&a, &s);
    shared_book::close_impl(&a.env()).unwrap();
    let working = working_of(&a, &s);
    let dek = unlock_key(&working);

    // unsaved rows live in the wal of X's working copy
    let conn = open_keyed_connection(&working, &dek, false).unwrap();
    conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;")
        .unwrap();
    conn.execute("INSERT INTO payees (name) VALUES ('Ivy Imports')", [])
        .unwrap();

    // another computer changes the shared book meanwhile
    let y = Machine::new(&root, "y");
    let shared_str = s.shared_path.to_str().unwrap();
    open_shared(&y, &s);
    let working_y = working_of(&y, &s);
    set_key(&y, &working_y);
    shared_book::open_book_with_session(&y.book, &y.keys, &y.session, working_y.to_str().unwrap())
        .unwrap();
    insert_payee(&y.book, "Juniper Jewelers");
    shared_book::close_impl(&y.env()).unwrap();

    // X restarts keyless and chooses to keep the shared version
    let x2 = a.restarted();
    let r = shared_book::open_impl(
        &x2.env(),
        shared_str,
        OpenIntent::Write,
        Some(RecoveryChoice::KeepShared),
    )
    .unwrap();
    let copy = PathBuf::from(
        r.status
            .conflict_copy_path
            .clone()
            .expect("a conflict copy"),
    );
    assert!(keys::sidecar_path(&copy).is_file());
    drop(conn);
    let c = open_keyed_connection(&copy, &dek, false).unwrap();
    assert!(payee_names(&c).contains(&"Ivy Imports".to_string()));
}

#[test]
fn lock_writes_back_a_dirty_shared_book_and_exit_releases_without_a_key() {
    let root = temp_root("lock");
    let a = Machine::new(&root, "a");
    let s = make_shared(&a, &root);
    encrypt_shared(&a, &s);
    insert_payee(&a.book, "Kelp Kitchen");
    lock_book_impl(&a.env()).unwrap();
    assert!(db::book_kind(&a.book).unwrap().is_none());
    assert!(shared_lock::read_lock(&s.shared_path).unwrap().is_some());
    let working = working_of(&a, &s);
    let dek = unlock_key(&working);
    let share_copy = root.join("share-copy.db");
    std::fs::copy(&s.shared_path, &share_copy).unwrap();
    let c = open_keyed_connection(&share_copy, &dek, true).unwrap();
    assert!(payee_names(&c).contains(&"Kelp Kitchen".to_string()));

    // reopen after unlock reuses the held session
    shared_book::open_book_with_session(&a.book, &a.keys, &a.session, working.to_str().unwrap())
        .unwrap();
    assert!(db::book_kind(&a.book).unwrap().is_some());
    lock_book_impl(&a.env()).unwrap();

    // exit with the book locked: the write-back succeeded, so the lock is released, no key needed
    a.keys.clear();
    shared_book::exit_impl(&a.env()).unwrap();
    assert!(shared_lock::read_lock(&s.shared_path).unwrap().is_none());
}

#[test]
fn a_failed_lock_time_write_back_closes_the_book_and_exit_keeps_the_lock() {
    let root = temp_root("lockfail");
    let a = Machine::new(&root, "a");
    let s = make_shared(&a, &root);
    encrypt_shared(&a, &s);
    insert_payee(&a.book, "Larch Lighting");
    std::fs::write(&s.shared_path, b"replaced").unwrap();
    let err = lock_book_impl(&a.env()).unwrap_err();
    assert_eq!(err.kind, CryptoErrorKind::Sql);
    assert!(
        db::book_kind(&a.book).unwrap().is_none(),
        "connection closed anyway"
    );
    shared_book::exit_impl(&a.env()).unwrap();
    assert!(
        shared_lock::read_lock(&s.shared_path).unwrap().is_some(),
        "exit keeps the lock so the unsaved copy is offered next start"
    );
}

#[test]
fn a_failed_lock_time_write_back_reports_unsaved_and_close_keeps_the_lock() {
    let root = temp_root("lockfailclose");
    let a = Machine::new(&root, "a");
    let s = make_shared(&a, &root);
    encrypt_shared(&a, &s);
    insert_payee(&a.book, "Mulberry Mill");
    let working = working_of(&a, &s);
    let obstacle = working.parent().unwrap().join(".writeback.tmp");
    std::fs::create_dir_all(&obstacle).unwrap();
    assert!(lock_book_impl(&a.env()).is_err());
    assert!(db::book_kind(&a.book).unwrap().is_none());
    let status = shared_book::status_impl(&a.env()).unwrap();
    assert_eq!(
        status.state,
        Some(crate::shared_types::SharedState::Unsaved)
    );
    assert!(
        shared_book::close_impl(&a.env()).is_err(),
        "close is refused"
    );
    assert!(shared_lock::read_lock(&s.shared_path).unwrap().is_some());
    shared_book::exit_impl(&a.env()).unwrap();
    assert!(shared_lock::read_lock(&s.shared_path).unwrap().is_some());

    std::fs::remove_dir_all(&obstacle).unwrap();
    shared_book::open_book_with_session(&a.book, &a.keys, &a.session, working.to_str().unwrap())
        .unwrap();
    shared_book::save_impl(&a.env()).unwrap();
    let dek = unlock_key(&working);
    let share_copy = root.join("share-copy2.db");
    std::fs::copy(&s.shared_path, &share_copy).unwrap();
    let c = open_keyed_connection(&share_copy, &dek, true).unwrap();
    assert!(payee_names(&c).contains(&"Mulberry Mill".to_string()));
}

#[test]
fn move_to_shared_of_an_encrypted_local_book_copies_header_first_and_keeps_it_encrypted() {
    let root = temp_root("moveenc");
    let a = Machine::new(&root, "a");
    let path = open_local_book(&a, &root);
    let prepared = prepare(&a, &path).unwrap();
    enable(&a, &prepared, &options(false, false, false)).unwrap();
    let share = root.join("share");
    std::fs::create_dir_all(&share).unwrap();
    let moved =
        PathBuf::from(shared_book::move_to_shared_impl(&a.env(), share.to_str().unwrap()).unwrap());
    assert!(is_encrypted_file(&moved).unwrap());
    assert_eq!(
        sha_of(&keys::sidecar_path(&moved)),
        sha_of(&keys::sidecar_path(&path))
    );
    let dek = unlock_key(&path);
    let share_copy = root.join("share-copy3.db");
    std::fs::copy(&moved, &share_copy).unwrap();
    let c = open_keyed_connection(&share_copy, &dek, true).unwrap();
    assert!(payee_names(&c).contains(&"Alder Hardware".to_string()));
}

#[test]
fn lock_with_no_book_open_is_ok_and_a_local_book_just_closes() {
    let root = temp_root("locklocal");
    let a = Machine::new(&root, "a");
    lock_book_impl(&a.env()).unwrap();
    let path = open_local_book(&a, &root);
    let prepared = prepare(&a, &path).unwrap();
    enable(&a, &prepared, &options(false, false, false)).unwrap();
    lock_book_impl(&a.env()).unwrap();
    assert!(db::book_kind(&a.book).unwrap().is_none());
}
