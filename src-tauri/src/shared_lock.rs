//! Lock file `fin-app.db.lock` next to a shared book.
//!
//! Pure filesystem code with injected time. The lock is created only if absent
//! (`create_new`), refreshed by its owner, stale after `STALE_AFTER_SECS`
//! without a heartbeat, and released only by its owner.

use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use crate::db::BackendError;
use crate::shared_types::{LockIdentity, LockInfo, LOCK_FILE_VERSION, STALE_AFTER_SECS};

#[derive(Debug, PartialEq)]
pub(crate) enum AcquireOutcome {
    Acquired(LockInfo),
    Held(LockInfo),
}

#[derive(Debug, PartialEq)]
pub(crate) enum HeartbeatOutcome {
    Refreshed(LockInfo),
    Lost(Option<LockInfo>),
}

fn unreachable_err(e: impl std::fmt::Display) -> BackendError {
    BackendError::ShareUnreachable(e.to_string())
}

/// `/s/fin-app.db` -> `/s/fin-app.db.lock`.
pub(crate) fn lock_path_for(shared_path: &Path) -> PathBuf {
    let mut name = shared_path.as_os_str().to_os_string();
    name.push(".lock");
    PathBuf::from(name)
}

fn ensure_parent(lock_path: &Path) -> Result<PathBuf, BackendError> {
    let parent = match lock_path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p.to_path_buf(),
        _ => PathBuf::from("."),
    };
    if parent.is_dir() {
        Ok(parent)
    } else {
        Err(unreachable_err(format!(
            "folder not reachable: {}",
            parent.display()
        )))
    }
}

pub(crate) fn read_lock(shared_path: &Path) -> Result<Option<LockInfo>, BackendError> {
    let lock_path = lock_path_for(shared_path);
    ensure_parent(&lock_path)?;
    let bytes = match fs::read(&lock_path) {
        Ok(b) => b,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(unreachable_err(e)),
    };
    if let Ok(info) = serde_json::from_slice::<LockInfo>(&bytes) {
        return Ok(Some(info));
    }
    let mtime = fs::metadata(&lock_path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    Ok(Some(LockInfo {
        version: 0,
        lock_id: String::new(),
        computer: "unknown (unreadable lock file)".to_string(),
        user: "unknown".to_string(),
        app_version: String::new(),
        pid: 0,
        opened_at_unix: mtime,
        heartbeat_at_unix: mtime,
    }))
}

fn fresh_info(me: &LockIdentity, now_unix: u64) -> LockInfo {
    LockInfo {
        version: LOCK_FILE_VERSION,
        lock_id: me.lock_id.clone(),
        computer: me.computer.clone(),
        user: me.user.clone(),
        app_version: me.app_version.clone(),
        pid: me.pid,
        opened_at_unix: now_unix,
        heartbeat_at_unix: now_unix,
    }
}

fn to_json(info: &LockInfo) -> Result<Vec<u8>, BackendError> {
    serde_json::to_vec_pretty(info).map_err(|e| BackendError::Io(e.to_string()))
}

/// Write `info` through a temp file in the lock's folder, then rename over the lock.
fn write_replace(lock_path: &Path, info: &LockInfo) -> Result<(), BackendError> {
    let parent = ensure_parent(lock_path)?;
    let file_name = lock_path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "fin-app.db.lock".to_string());
    let short: String = info.lock_id.chars().take(8).collect();
    let tmp = parent.join(format!(".{file_name}.{short}.tmp"));
    let result = (|| -> std::io::Result<()> {
        let mut f = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .open(&tmp)?;
        f.write_all(&to_json(info).map_err(|e| std::io::Error::other(format!("{e:?}")))?)?;
        f.sync_all()?;
        drop(f);
        fs::rename(&tmp, lock_path)
    })();
    if let Err(e) = result {
        let _ = fs::remove_file(&tmp);
        return Err(unreachable_err(e));
    }
    Ok(())
}

pub(crate) fn try_acquire(
    shared_path: &Path,
    me: &LockIdentity,
    now_unix: u64,
) -> Result<AcquireOutcome, BackendError> {
    let lock_path = lock_path_for(shared_path);
    ensure_parent(&lock_path)?;
    for _ in 0..3 {
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&lock_path)
        {
            Ok(mut f) => {
                let info = fresh_info(me, now_unix);
                let res = to_json(&info).and_then(|bytes| {
                    f.write_all(&bytes)
                        .and_then(|_| f.sync_all())
                        .map_err(unreachable_err)
                });
                if let Err(e) = res {
                    drop(f);
                    let _ = fs::remove_file(&lock_path);
                    return Err(e);
                }
                return Ok(AcquireOutcome::Acquired(info));
            }
            Err(e) if e.kind() == ErrorKind::AlreadyExists => match read_lock(shared_path)? {
                Some(existing) if existing.lock_id == me.lock_id => {
                    return Ok(AcquireOutcome::Acquired(existing))
                }
                Some(existing) => return Ok(AcquireOutcome::Held(existing)),
                None => continue, // vanished between create and read; retry
            },
            Err(e) => return Err(unreachable_err(e)),
        }
    }
    Err(unreachable_err("lock file kept changing during acquire"))
}

pub(crate) fn is_stale(info: &LockInfo, now_unix: u64) -> bool {
    now_unix > info.heartbeat_at_unix.saturating_add(STALE_AFTER_SECS)
}

pub(crate) fn is_own_computer(info: &LockInfo, me: &LockIdentity) -> bool {
    info.computer == me.computer
        && info.user == me.user
        && me.computer != "unknown-computer"
        && info.lock_id != me.lock_id
}

pub(crate) fn refresh(
    shared_path: &Path,
    me: &LockIdentity,
    now_unix: u64,
) -> Result<HeartbeatOutcome, BackendError> {
    let current = read_lock(shared_path)?;
    let Some(current) = current else {
        return Ok(HeartbeatOutcome::Lost(None));
    };
    if current.lock_id != me.lock_id {
        return Ok(HeartbeatOutcome::Lost(Some(current)));
    }
    let mut updated = current;
    updated.heartbeat_at_unix = now_unix;
    write_replace(&lock_path_for(shared_path), &updated)?;
    match read_lock(shared_path)? {
        Some(info) if info.lock_id == me.lock_id => Ok(HeartbeatOutcome::Refreshed(info)),
        other => Ok(HeartbeatOutcome::Lost(other)),
    }
}

pub(crate) fn take_over(
    shared_path: &Path,
    me: &LockIdentity,
    expected: &LockInfo,
    now_unix: u64,
) -> Result<AcquireOutcome, BackendError> {
    let Some(current) = read_lock(shared_path)? else {
        return try_acquire(shared_path, me, now_unix);
    };
    if current.lock_id != expected.lock_id {
        return Ok(AcquireOutcome::Held(current));
    }
    if !is_stale(&current, now_unix) && !is_own_computer(&current, me) {
        return Err(BackendError::SharedLockHeld {
            computer: current.computer,
            user: current.user,
            since_unix: current.opened_at_unix,
        });
    }
    write_replace(&lock_path_for(shared_path), &fresh_info(me, now_unix))?;
    match read_lock(shared_path)? {
        Some(info) if info.lock_id == me.lock_id => Ok(AcquireOutcome::Acquired(info)),
        Some(other) => Ok(AcquireOutcome::Held(other)),
        None => try_acquire(shared_path, me, now_unix),
    }
}

pub(crate) fn release(shared_path: &Path, me: &LockIdentity) -> Result<(), BackendError> {
    match read_lock(shared_path)? {
        Some(info) if info.lock_id == me.lock_id => {
            match fs::remove_file(lock_path_for(shared_path)) {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
                Err(e) => Err(unreachable_err(e)),
            }
        }
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    static COUNTER: AtomicU32 = AtomicU32::new(0);

    struct TempDir(PathBuf);
    impl TempDir {
        fn new() -> Self {
            let n = COUNTER.fetch_add(1, Ordering::SeqCst);
            let dir = std::env::temp_dir().join(format!(
                "fin-app-lock-test-{}-{}-{}",
                std::process::id(),
                n,
                std::time::SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            fs::create_dir_all(&dir).unwrap();
            TempDir(dir)
        }
        fn shared(&self) -> PathBuf {
            self.0.join("fin-app.db")
        }
        fn no_tmp_left(&self) {
            for entry in fs::read_dir(&self.0).unwrap() {
                let name = entry.unwrap().file_name().to_string_lossy().into_owned();
                assert!(!name.ends_with(".tmp"), "leftover temp file {name}");
            }
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn ident(id_char: char, computer: &str, user: &str) -> LockIdentity {
        LockIdentity {
            lock_id: id_char.to_string().repeat(32),
            computer: computer.into(),
            user: user.into(),
            app_version: "0.4.0".into(),
            pid: 1,
        }
    }
    fn a() -> LockIdentity {
        ident('a', "PC-A", "ana")
    }
    fn b() -> LockIdentity {
        ident('b', "PC-B", "bob")
    }

    fn acquired(o: AcquireOutcome) -> LockInfo {
        match o {
            AcquireOutcome::Acquired(i) => i,
            other => panic!("expected Acquired, got {other:?}"),
        }
    }

    #[test]
    fn lock_path_appends_suffix() {
        assert_eq!(
            lock_path_for(Path::new("/s/fin-app.db")),
            PathBuf::from("/s/fin-app.db.lock")
        );
    }

    #[test]
    fn acquire_on_empty_folder() {
        let d = TempDir::new();
        let info = acquired(try_acquire(&d.shared(), &a(), 1000).unwrap());
        assert_eq!(info.lock_id, a().lock_id);
        assert_eq!(info.version, LOCK_FILE_VERSION);
        assert_eq!(info.opened_at_unix, 1000);
        assert_eq!(info.heartbeat_at_unix, 1000);
        assert_eq!(read_lock(&d.shared()).unwrap(), Some(info));
        d.no_tmp_left();
    }

    #[test]
    fn second_acquire_is_held_and_file_untouched() {
        let d = TempDir::new();
        let a_info = acquired(try_acquire(&d.shared(), &a(), 1000).unwrap());
        let before = fs::read(lock_path_for(&d.shared())).unwrap();
        let out = try_acquire(&d.shared(), &b(), 2000).unwrap();
        assert_eq!(out, AcquireOutcome::Held(a_info));
        assert_eq!(fs::read(lock_path_for(&d.shared())).unwrap(), before);
        d.no_tmp_left();
    }

    #[test]
    fn reacquire_by_owner_is_idempotent() {
        let d = TempDir::new();
        let first = acquired(try_acquire(&d.shared(), &a(), 1000).unwrap());
        let again = acquired(try_acquire(&d.shared(), &a(), 5000).unwrap());
        assert_eq!(first, again);
        d.no_tmp_left();
    }

    fn info_with_heartbeat(hb: u64) -> LockInfo {
        let mut i = fresh_info(&a(), 0);
        i.heartbeat_at_unix = hb;
        i
    }

    #[test]
    fn staleness_boundary() {
        let i = info_with_heartbeat(1000);
        assert!(!is_stale(&i, 1600));
        assert!(is_stale(&i, 1601));
        assert!(!is_stale(&i, 500)); // heartbeat in the future
    }

    #[test]
    fn own_computer_rules() {
        let info = fresh_info(&a(), 0);
        let same_pc = ident('c', "PC-A", "ana");
        assert!(is_own_computer(&info, &same_pc));
        assert!(!is_own_computer(&info, &a())); // same lock id
        assert!(!is_own_computer(&info, &ident('c', "PC-A", "bob")));
        assert!(!is_own_computer(&info, &ident('c', "pc-a", "ana")));
        let u1 = ident('a', "unknown-computer", "ana");
        let u2 = ident('b', "unknown-computer", "ana");
        assert!(!is_own_computer(&fresh_info(&u1, 0), &u2));
    }

    #[test]
    fn unreadable_lock_is_held_then_stale() {
        let d = TempDir::new();
        for garbage in ["", "{\"lockId\":", "not json at all"] {
            fs::write(lock_path_for(&d.shared()), garbage).unwrap();
            let info = read_lock(&d.shared()).unwrap().unwrap();
            assert_eq!(info.version, 0);
            assert_eq!(info.lock_id, "");
            assert_eq!(info.computer, "unknown (unreadable lock file)");
            assert_eq!(info.user, "unknown");
            assert_eq!(info.pid, 0);
            let mtime = info.heartbeat_at_unix;
            assert!(mtime > 0);
            assert_eq!(info.opened_at_unix, mtime);
            assert!(!is_stale(&info, mtime + 600));
            assert!(is_stale(&info, mtime + 601));
            assert!(matches!(
                try_acquire(&d.shared(), &a(), mtime).unwrap(),
                AcquireOutcome::Held(_)
            ));
        }
        d.no_tmp_left();
    }

    #[test]
    fn refresh_updates_heartbeat() {
        let d = TempDir::new();
        acquired(try_acquire(&d.shared(), &a(), 1000).unwrap());
        match refresh(&d.shared(), &a(), 1300).unwrap() {
            HeartbeatOutcome::Refreshed(i) => {
                assert_eq!(i.heartbeat_at_unix, 1300);
                assert_eq!(i.opened_at_unix, 1000);
            }
            other => panic!("{other:?}"),
        }
        assert_eq!(
            read_lock(&d.shared()).unwrap().unwrap().heartbeat_at_unix,
            1300
        );
        d.no_tmp_left();
    }

    #[test]
    fn refresh_when_absent_is_lost_none() {
        let d = TempDir::new();
        assert_eq!(
            refresh(&d.shared(), &a(), 5).unwrap(),
            HeartbeatOutcome::Lost(None)
        );
        assert!(!lock_path_for(&d.shared()).exists());
        d.no_tmp_left();
    }

    #[test]
    fn refresh_after_takeover_is_lost_and_untouched() {
        let d = TempDir::new();
        let a_info = acquired(try_acquire(&d.shared(), &a(), 1000).unwrap());
        let b_info = acquired(take_over(&d.shared(), &b(), &a_info, 2000).unwrap());
        let before = fs::read(lock_path_for(&d.shared())).unwrap();
        assert_eq!(
            refresh(&d.shared(), &a(), 2100).unwrap(),
            HeartbeatOutcome::Lost(Some(b_info))
        );
        assert_eq!(fs::read(lock_path_for(&d.shared())).unwrap(), before);
        d.no_tmp_left();
    }

    #[test]
    fn take_over_fresh_lock_is_refused() {
        let d = TempDir::new();
        acquired(try_acquire(&d.shared(), &a(), 1000).unwrap());
        let a_info = match refresh(&d.shared(), &a(), 1050).unwrap() {
            HeartbeatOutcome::Refreshed(i) => i,
            other => panic!("{other:?}"),
        };
        let err = take_over(&d.shared(), &b(), &a_info, 1100).unwrap_err();
        match err {
            BackendError::SharedLockHeld {
                computer,
                user,
                since_unix,
            } => {
                assert_eq!(computer, "PC-A");
                assert_eq!(user, "ana");
                assert_eq!(since_unix, 1000);
            }
            other => panic!("{other:?}"),
        }
        assert_eq!(read_lock(&d.shared()).unwrap(), Some(a_info));
        d.no_tmp_left();
    }

    #[test]
    fn take_over_stale_lock_succeeds() {
        let d = TempDir::new();
        let a_info = acquired(try_acquire(&d.shared(), &a(), 1000).unwrap());
        let got = acquired(take_over(&d.shared(), &b(), &a_info, 1601).unwrap());
        assert_eq!(got.lock_id, b().lock_id);
        assert_eq!(got.opened_at_unix, 1601);
        assert_eq!(got.heartbeat_at_unix, 1601);
        assert_eq!(read_lock(&d.shared()).unwrap(), Some(got));
        d.no_tmp_left();
    }

    #[test]
    fn take_over_same_computer_fresh_succeeds() {
        let d = TempDir::new();
        let a_info = acquired(try_acquire(&d.shared(), &a(), 1000).unwrap());
        let a2 = ident('c', "PC-A", "ana");
        let got = acquired(take_over(&d.shared(), &a2, &a_info, 1010).unwrap());
        assert_eq!(got.lock_id, a2.lock_id);
        d.no_tmp_left();
    }

    #[test]
    fn take_over_with_changed_lock_is_held() {
        let d = TempDir::new();
        let a_info = acquired(try_acquire(&d.shared(), &a(), 1000).unwrap());
        let c = ident('c', "PC-C", "cy");
        let c_info = acquired(take_over(&d.shared(), &c, &a_info, 2000).unwrap());
        // B still believes A holds the lock (stale expected).
        let out = take_over(&d.shared(), &b(), &a_info, 9000).unwrap();
        assert_eq!(out, AcquireOutcome::Held(c_info.clone()));
        assert_eq!(read_lock(&d.shared()).unwrap(), Some(c_info));
        d.no_tmp_left();
    }

    #[test]
    fn take_over_when_absent_acquires() {
        let d = TempDir::new();
        let expected = fresh_info(&a(), 0);
        let got = acquired(take_over(&d.shared(), &b(), &expected, 50).unwrap());
        assert_eq!(got.lock_id, b().lock_id);
        d.no_tmp_left();
    }

    #[test]
    fn release_rules() {
        let d = TempDir::new();
        release(&d.shared(), &a()).unwrap(); // absent
        acquired(try_acquire(&d.shared(), &a(), 1000).unwrap());
        release(&d.shared(), &b()).unwrap();
        assert!(lock_path_for(&d.shared()).exists());
        release(&d.shared(), &a()).unwrap();
        assert!(!lock_path_for(&d.shared()).exists());
        d.no_tmp_left();
    }

    #[test]
    fn missing_parent_is_share_unreachable() {
        let d = TempDir::new();
        let shared = d.0.join("gone").join("fin-app.db");
        let is_unreach =
            |r: Result<(), BackendError>| matches!(r, Err(BackendError::ShareUnreachable(_)));
        assert!(is_unreach(read_lock(&shared).map(|_| ())));
        assert!(is_unreach(try_acquire(&shared, &a(), 1).map(|_| ())));
        assert!(is_unreach(refresh(&shared, &a(), 1).map(|_| ())));
        assert!(is_unreach(release(&shared, &a())));
        assert!(is_unreach(
            take_over(&shared, &b(), &fresh_info(&a(), 0), 1).map(|_| ())
        ));
        d.no_tmp_left();
    }

    #[test]
    fn write_replace_error_leaves_no_tmp() {
        let d = TempDir::new();
        let lock = lock_path_for(&d.shared());
        fs::create_dir(&lock).unwrap(); // rename(file -> non-empty dir) fails
        fs::write(lock.join("x"), b"x").unwrap();
        let err = write_replace(&lock, &fresh_info(&a(), 1)).unwrap_err();
        assert!(matches!(err, BackendError::ShareUnreachable(_)), "{err:?}");
        d.no_tmp_left();
    }
}
