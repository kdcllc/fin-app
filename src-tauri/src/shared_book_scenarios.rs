//! End-to-end shared-book scenario tests (owned by task 10).
//!
//! Two "computers" (A and B) share one temp "share" folder; each has its own
//! local root, book state, session and `LockIdentity`. Time is injected via
//! `Env::now_unix`. SQLite never opens a file under the share: share contents
//! are read through a plain file copy in a scratch folder.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OpenFlags};

use crate::db::{self, BackendError, OpenBookState};
use crate::shared_book::{
    close_impl, move_to_shared_impl, open_impl, probe_impl, save_impl, status_impl, tick, Env,
    SharedSession,
};
use crate::shared_lock;
use crate::shared_sync;
use crate::shared_types::{
    LocalCopyState, LockIdentity, OpenIntent, RecoveryChoice, SharedBookStatus, SharedOpenResult,
    SharedProbe, SharedState,
};

const T0: u64 = 2_000_000;
static COUNTER: AtomicU32 = AtomicU32::new(0);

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
            "fin-app-scenarios-{}-{n}-{nanos}",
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
    fn disconnect(&self) {
        fs::rename(self.share_dir(), self.root.join("share-away")).unwrap();
    }
    fn reconnect(&self) {
        fs::rename(self.root.join("share-away"), self.share_dir()).unwrap();
    }
    fn sha(&self, path: &Path) -> String {
        shared_sync::fingerprint(path).unwrap().sha256
    }
    /// Rows of `t_x` in a book file, read from a scratch copy.
    fn rows(&self, file: &Path) -> Vec<String> {
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let copy = self.root.join("scratch").join(format!("copy-{n}.db"));
        fs::copy(file, &copy).unwrap();
        let conn = Connection::open_with_flags(&copy, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let mut stmt = conn.prepare("SELECT v FROM t_x ORDER BY rowid").unwrap();
        let out: Vec<String> = stmt
            .query_map([], |r| r.get(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        out
    }
    fn conflict_files(&self) -> Vec<PathBuf> {
        let Ok(entries) = fs::read_dir(self.share_dir().join("conflicts")) else {
            return Vec::new();
        };
        entries
            .map(|e| e.unwrap().path())
            .filter(|p| p.extension().is_some_and(|e| e == "db"))
            .collect()
    }
    /// R5: no SQLite sidecar or temp file anywhere under the share tree.
    fn assert_share_clean(&self, step: &str) {
        fn walk(dir: &Path, bad: &mut Vec<PathBuf>) {
            for entry in fs::read_dir(dir).unwrap() {
                let p = entry.unwrap().path();
                if p.is_dir() {
                    walk(&p, bad);
                    continue;
                }
                let name = p.file_name().unwrap().to_string_lossy().into_owned();
                if name.ends_with("-wal")
                    || name.ends_with("-shm")
                    || name.ends_with("-journal")
                    || name.ends_with(".tmp")
                {
                    bad.push(p);
                }
            }
        }
        let mut bad = Vec::new();
        walk(&self.share_dir(), &mut bad);
        assert!(
            bad.is_empty(),
            "after {step}: stray files on share: {bad:?}"
        );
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

fn v(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| s.to_string()).collect()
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
    fn insert(&self, val: &str) {
        self.exec(&format!("INSERT INTO t_x (v) VALUES ('{val}')"))
            .unwrap();
    }
    fn status(&self, now: u64) -> SharedBookStatus {
        status_impl(&self.env(now)).unwrap()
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

/// A shared book holding `t_x` with the row `base`; no lock afterwards.
fn seeded(fx: &Fx) {
    let s = actor(fx, "seed", 'f', "PC-S", "sam");
    s.write(fx, T0 - 100);
    s.exec("CREATE TABLE t_x (v TEXT)").unwrap();
    s.insert("base");
    s.close(T0 - 90).unwrap();
    assert!(fx.book().is_file());
    assert!(!fx.lock().exists());
    fx.assert_share_clean("seed");
}

// ---------------------------------------------------------------------------
// R1 + R5: S-A hand-over (with backup and restore on the share)
// ---------------------------------------------------------------------------

#[test]
fn s_a_hand_over_between_two_computers() {
    let fx = Fx::new();
    seeded(&fx);
    let a = actor_a(&fx);
    let b = actor_b(&fx);

    // A opens Write, inserts, saves.
    a.write(&fx, T0);
    fx.assert_share_clean("A open");
    a.insert("a1");
    let st = a.save(T0 + 1).unwrap();
    assert_eq!(st.state, Some(SharedState::Saved));
    assert_eq!(fx.rows(&fx.book()), v(&["base", "a1"]));
    fx.assert_share_clean("A save");

    // Backup while A holds the book, then a later edit that restore reverts.
    let backup = db::backup_now_impl(&a.book, None).unwrap();
    assert!(Path::new(&backup.path).starts_with(fx.share_dir().join("backups")));
    fx.assert_share_clean("A backup");
    a.insert("oops");
    a.save(T0 + 2).unwrap();
    assert_eq!(fx.rows(&fx.book()), v(&["base", "a1", "oops"]));
    db::restore_backup_impl(&a.book, &backup.path).unwrap();
    assert_eq!(a.working_rows(), v(&["base", "a1"]));
    fx.assert_share_clean("A restore");
    a.save(T0 + 3).unwrap();
    assert_eq!(fx.rows(&fx.book()), v(&["base", "a1"]));
    fx.assert_share_clean("A save after restore");

    // B sees A's fresh lock and opens read-only with A's rows.
    let p = b.probe(&fx, T0 + 10);
    assert_eq!(p.lock.as_ref().unwrap().lock_id, a.id.lock_id);
    assert_eq!(p.lock.as_ref().unwrap().computer, "PC-A");
    assert!(!p.lock_stale && !p.lock_is_own_computer);
    fx.assert_share_clean("B probe");
    let err = b.open(&fx, OpenIntent::Write, None, T0 + 11).unwrap_err();
    assert!(matches!(err, BackendError::SharedLockHeld { .. }));
    fx.assert_share_clean("B write rejected");
    let r = b.open(&fx, OpenIntent::ReadOnly, None, T0 + 12).unwrap();
    assert_eq!(r.status.state, Some(SharedState::ReadOnly));
    assert_eq!(b.working_rows(), v(&["base", "a1"]));
    assert!(matches!(
        b.exec("INSERT INTO t_x (v) VALUES ('x')").unwrap_err(),
        BackendError::ReadOnlyBook(_)
    ));
    fx.assert_share_clean("B read-only open");
    b.close(T0 + 13).unwrap();
    assert_eq!(
        shared_lock::read_lock(&fx.book()).unwrap().unwrap().lock_id,
        a.id.lock_id,
        "closing a read-only view leaves A's lock"
    );
    fx.assert_share_clean("B read-only");
    assert_eq!(fx.rows(&fx.book()), v(&["base", "a1"]));

    // A closes: lock gone.
    let st = a.close(T0 + 20).unwrap();
    assert_eq!(st.mode, crate::shared_types::BookModeName::Local);
    assert!(!fx.lock().exists());
    fx.assert_share_clean("A close");
    assert_eq!(fx.rows(&fx.book()), v(&["base", "a1"]));

    // B opens Write, edits, closes.
    b.write(&fx, T0 + 30);
    fx.assert_share_clean("B open");
    assert_eq!(b.working_rows(), v(&["base", "a1"]));
    b.insert("b1");
    b.close(T0 + 31).unwrap();
    assert!(!fx.lock().exists());
    assert_eq!(fx.rows(&fx.book()), v(&["base", "a1", "b1"]));
    fx.assert_share_clean("B close");

    // A reopens Write and reads B's edits.
    a.write(&fx, T0 + 40);
    fx.assert_share_clean("A reopen");
    assert_eq!(a.working_rows(), v(&["base", "a1", "b1"]));
    a.close(T0 + 41).unwrap();
    assert!(!fx.lock().exists());
    fx.assert_share_clean("A reopen close");
    assert_eq!(fx.rows(&fx.book()), v(&["base", "a1", "b1"]));
}

// ---------------------------------------------------------------------------
// R2: S-B crash and stale take-over
// ---------------------------------------------------------------------------

/// A edits and crashes; B takes over (stale), edits and closes. Returns A's
/// restarted process (new lock id, same computer/user, same local root).
fn crashed_and_diverged(fx: &Fx) -> Actor {
    seeded(fx);
    let a = actor_a(fx);
    a.write(fx, T0);
    a.insert("a-edit");
    drop(a); // no close, no save
    assert!(fx.lock().exists());
    fx.assert_share_clean("A crash");
    let b = actor_b(fx);
    // At exactly the threshold the lock is not yet stale.
    assert!(!b.probe(fx, T0 + 600).lock_stale);
    assert!(b.probe(fx, T0 + 601).lock_stale);
    b.open(fx, OpenIntent::TakeOver, None, T0 + 601).unwrap();
    fx.assert_share_clean("B take-over");
    b.insert("b-edit");
    b.close(T0 + 602).unwrap();
    assert!(!fx.lock().exists());
    fx.assert_share_clean("B take-over close");
    actor(fx, "a", 'c', "PC-A", "ana")
}

#[test]
fn s_b_crash_probe_reports_unsaved_with_changed_shared() {
    let fx = Fx::new();
    let a2 = crashed_and_diverged(&fx);
    assert_ne!(a2.id.lock_id, 'a'.to_string().repeat(32));
    let p = a2.probe(&fx, T0 + 700);
    assert!(
        matches!(
            p.local,
            LocalCopyState::Unsaved {
                shared_unchanged: false,
                ..
            }
        ),
        "{:?}",
        p.local
    );
    assert!(p.has_local_copy && p.lock.is_none());
    fx.assert_share_clean("A restart probe");
    // No choice, no open, no lock.
    let err = a2.open(&fx, OpenIntent::Write, None, T0 + 701).unwrap_err();
    assert!(matches!(err, BackendError::SharedConflict(_)));
    assert!(!fx.lock().exists());
    fx.assert_share_clean("A restart open without a choice");
}

#[test]
fn s_b_keep_shared_shows_b_data_and_conflict_copy_holds_a_edits() {
    let fx = Fx::new();
    let a2 = crashed_and_diverged(&fx);
    let shared_before = fx.sha(&fx.book());
    let r = a2
        .open(
            &fx,
            OpenIntent::Write,
            Some(RecoveryChoice::KeepShared),
            T0 + 700,
        )
        .unwrap();
    assert_eq!(a2.working_rows(), v(&["base", "b-edit"]));
    assert_eq!(fx.sha(&fx.book()), shared_before, "shared untouched");
    let files = fx.conflict_files();
    assert_eq!(files.len(), 1);
    assert_eq!(fx.rows(&files[0]), v(&["base", "a-edit"]));
    assert_eq!(
        r.status.conflict_copy_path.as_deref(),
        Some(files[0].to_str().unwrap())
    );
    fx.assert_share_clean("keep shared");
}

#[test]
fn s_b_keep_local_writes_a_data_and_conflict_copy_holds_b() {
    let fx = Fx::new();
    let a2 = crashed_and_diverged(&fx);
    let r = a2
        .open(
            &fx,
            OpenIntent::Write,
            Some(RecoveryChoice::KeepLocal),
            T0 + 700,
        )
        .unwrap();
    assert_eq!(fx.rows(&fx.book()), v(&["base", "a-edit"]));
    let files = fx.conflict_files();
    assert_eq!(files.len(), 1);
    assert_eq!(fx.rows(&files[0]), v(&["base", "b-edit"]));
    assert_eq!(r.status.state, Some(SharedState::Saved));
    assert_eq!(
        shared_lock::read_lock(&fx.book()).unwrap().unwrap().lock_id,
        a2.id.lock_id
    );
    fx.assert_share_clean("keep local");
}

// ---------------------------------------------------------------------------
// R3: S-C lost lock while running
// ---------------------------------------------------------------------------

#[test]
fn s_c_lost_lock_freezes_a_and_keeps_b_version_on_the_share() {
    let fx = Fx::new();
    seeded(&fx);
    let a = actor_a(&fx);
    let b = actor_b(&fx);
    a.write(&fx, T0);
    a.insert("a-dirty");
    assert_eq!(a.status(T0 + 1).state, Some(SharedState::Unsaved));
    fx.assert_share_clean("A open and edit");

    b.open(&fx, OpenIntent::TakeOver, None, T0 + 601).unwrap();
    fx.assert_share_clean("B take-over");
    b.insert("b-edit");
    b.save(T0 + 602).unwrap();
    let b_version = fx.sha(&fx.book());
    assert_eq!(fx.rows(&fx.book()), v(&["base", "b-edit"]));
    fx.assert_share_clean("B save");

    a.tick(T0 + 603);
    fx.assert_share_clean("A tick");
    let st = a.status(T0 + 603);
    assert_eq!(st.state, Some(SharedState::LockLost));
    assert_eq!(st.lock_holder.as_ref().unwrap().lock_id, b.id.lock_id);
    assert!(matches!(
        a.exec("INSERT INTO t_x (v) VALUES ('late')").unwrap_err(),
        BackendError::ReadOnlyBook(_)
    ));
    assert!(matches!(
        a.save(T0 + 604).unwrap_err(),
        BackendError::ReadOnlyBook(_)
    ));
    let files = fx.conflict_files();
    assert_eq!(files.len(), 1, "A's unsaved edits kept as a conflict copy");
    assert_eq!(fx.rows(&files[0]), v(&["base", "a-dirty"]));
    assert_eq!(st.conflict_copy_path.as_deref(), files[0].to_str());
    assert_eq!(fx.sha(&fx.book()), b_version, "shared equals B's version");
    assert_eq!(
        shared_lock::read_lock(&fx.book()).unwrap().unwrap().lock_id,
        b.id.lock_id,
        "A never removes B's lock"
    );
    fx.assert_share_clean("lock lost");
}

// ---------------------------------------------------------------------------
// R4: S-D share outage
// ---------------------------------------------------------------------------

#[test]
fn s_d_share_outage_keeps_working_locally_then_writes_back() {
    let fx = Fx::new();
    seeded(&fx);
    let a = actor_a(&fx);
    a.write(&fx, T0);
    a.insert("offline-edit");
    fx.assert_share_clean("A open and edit");
    fx.disconnect();

    a.tick(T0 + 301);
    assert_eq!(
        a.status(T0 + 301).state,
        Some(SharedState::ShareUnreachable)
    );
    a.insert("still-allowed");
    assert_eq!(
        a.working_rows(),
        v(&["base", "offline-edit", "still-allowed"])
    );

    fx.reconnect();
    fx.assert_share_clean("share restored");
    assert_eq!(fx.rows(&fx.book()), v(&["base"]), "nothing written yet");
    a.tick(T0 + 361);
    let st = a.status(T0 + 361);
    assert_eq!(st.state, Some(SharedState::Saved));
    assert_eq!(st.last_write_back_unix, Some(T0 + 361));
    assert_eq!(
        fx.rows(&fx.book()),
        v(&["base", "offline-edit", "still-allowed"])
    );
    fx.assert_share_clean("outage recovered");
}

// ---------------------------------------------------------------------------
// R4a: S-E move then open
// ---------------------------------------------------------------------------

#[test]
fn s_e_move_to_shared_then_open_in_a_new_process() {
    let fx = Fx::new();
    let a = actor_a(&fx);
    let local = fx.root.join("local-book").join("fin-app.db");
    db::open_book_impl(&a.book, local.to_str().unwrap()).unwrap();
    a.exec("CREATE TABLE t_x (v TEXT)").unwrap();
    a.insert("one");
    a.insert("two");
    let moved = move_to_shared_impl(&a.env(T0), fx.share_dir().to_str().unwrap()).unwrap();
    assert_eq!(moved, fx.path());
    assert_eq!(fx.rows(&fx.book()), v(&["one", "two"]));
    assert!(!fx.lock().exists());
    fx.assert_share_clean("move");

    // New process, same identity A, fresh session and local root.
    let a2 = actor(&fx, "a-restart", 'a', "PC-A", "ana");
    let r = a2.open(&fx, OpenIntent::Write, None, T0 + 10).unwrap();
    assert_eq!(r.status.state, Some(SharedState::Saved));
    assert_eq!(a2.working_rows(), v(&["one", "two"]));
    let lock = shared_lock::read_lock(&fx.book()).unwrap().unwrap();
    assert_eq!(lock.lock_id, a.id.lock_id);
    assert_eq!(lock.computer, "PC-A");
    fx.assert_share_clean("open after move");
    a2.close(T0 + 11).unwrap();
    assert!(!fx.lock().exists());
    fx.assert_share_clean("close after move");
}

// ---------------------------------------------------------------------------
// R6: payload round-trips with the TypeScript wrappers
// ---------------------------------------------------------------------------

fn ts_interface_keys(name: &str) -> Vec<String> {
    let src = include_str!("../../src/shared-book.ts");
    let head = format!("export interface {name} {{");
    let start = src
        .find(&head)
        .unwrap_or_else(|| panic!("no interface {name}"));
    let body = &src[start + head.len()..];
    let body = &body[..body.find("\n}").unwrap()];
    let mut keys: Vec<String> = body
        .lines()
        .filter_map(|l| l.trim().split_once(':').map(|(k, _)| k.trim().to_string()))
        .filter(|k| !k.is_empty())
        .collect();
    keys.sort();
    keys
}

fn json_keys(value: &serde_json::Value) -> Vec<String> {
    let mut keys: Vec<String> = value.as_object().unwrap().keys().cloned().collect();
    keys.sort();
    keys
}

#[test]
fn ts_payloads_deserialize_into_command_argument_types() {
    let open: serde_json::Value = serde_json::from_str(
        r#"{"path":"/s/fin-app.db","intent":"take_over","recovery":"keep_local"}"#,
    )
    .unwrap();
    assert_eq!(open["path"].as_str().unwrap(), "/s/fin-app.db");
    let intent: OpenIntent = serde_json::from_value(open["intent"].clone()).unwrap();
    let recovery: Option<RecoveryChoice> =
        serde_json::from_value(open["recovery"].clone()).unwrap();
    assert_eq!(intent, OpenIntent::TakeOver);
    assert_eq!(recovery, Some(RecoveryChoice::KeepLocal));

    let write: serde_json::Value =
        serde_json::from_str(r#"{"intent":"write","recovery":null}"#).unwrap();
    let intent: OpenIntent = serde_json::from_value(write["intent"].clone()).unwrap();
    let recovery: Option<RecoveryChoice> =
        serde_json::from_value(write["recovery"].clone()).unwrap();
    assert_eq!(intent, OpenIntent::Write);
    assert_eq!(recovery, None);

    let mv: serde_json::Value = serde_json::from_str(r#"{"targetDir":"/s"}"#).unwrap();
    let target: String = serde_json::from_value(mv["targetDir"].clone()).unwrap();
    assert_eq!(target, "/s");

    // Every spelling the TS unions declare is accepted.
    for s in ["write", "take_over", "read_only", "local_copy_read_only"] {
        serde_json::from_value::<OpenIntent>(serde_json::json!(s)).unwrap();
    }
    for s in [
        "write_back_local",
        "discard_local",
        "keep_local",
        "keep_shared",
    ] {
        serde_json::from_value::<RecoveryChoice>(serde_json::json!(s)).unwrap();
    }
    assert!(serde_json::from_value::<OpenIntent>(serde_json::json!("takeOver")).is_err());
}

#[test]
fn rust_status_and_probe_serialize_to_the_ts_field_sets() {
    let fx = Fx::new();
    seeded(&fx);
    let a = actor_a(&fx);
    let r = a.write(&fx, T0);
    let probe = a.probe(&fx, T0 + 1);

    let status_json = serde_json::to_value(&r.status).unwrap();
    assert_eq!(
        json_keys(&status_json),
        ts_interface_keys("SharedBookStatus")
    );
    let probe_json = serde_json::to_value(&probe).unwrap();
    assert_eq!(json_keys(&probe_json), ts_interface_keys("SharedProbe"));
    let lock_json = serde_json::to_value(probe.lock.as_ref().unwrap()).unwrap();
    assert_eq!(json_keys(&lock_json), ts_interface_keys("LockInfo"));
    let open_json = serde_json::to_value(&r).unwrap();
    assert_eq!(json_keys(&open_json), ts_interface_keys("SharedOpenResult"));
    // The nested enum shapes the TS code switches on.
    assert_eq!(status_json["state"], "saved");
    assert_eq!(status_json["mode"], "shared");
    assert_eq!(probe_json["local"]["kind"], "clean");
    // A value serialized by Rust parses back losslessly.
    let back: SharedProbe = serde_json::from_value(probe_json).unwrap();
    assert_eq!(back, probe);
}
