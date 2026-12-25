//! Local working copy and write-back of a shared book.
//!
//! SQLite never opens a file on the share: copies are made with `VACUUM INTO`
//! a local temp file and then plain-copied, hashed and renamed into place.

use std::ffi::OsString;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OpenFlags};
use sha2::{Digest, Sha256};

use crate::backup;
use crate::db::BackendError;
use crate::shared_types::{
    Fingerprint, LastWriteRecord, LocalCopyState, SyncState, LAST_WRITE_VERSION,
    SYNC_STATE_VERSION, WRITE_BACK_SAFETY_RETENTION,
};

fn io_err(e: std::io::Error) -> BackendError {
    BackendError::Io(e.to_string())
}

fn sql_err(e: rusqlite::Error) -> BackendError {
    BackendError::Sqlite(e.to_string())
}

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut name: OsString = path.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

fn parent_of(path: &Path) -> PathBuf {
    match path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p.to_path_buf(),
        _ => PathBuf::from("."),
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Streamed (64 KiB) size and SHA-256 hex of a file.
fn sha256_file(path: &Path) -> Result<(u64, String), BackendError> {
    let mut file = File::open(path).map_err(io_err)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let n = file.read(&mut buf).map_err(io_err)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        total += n as u64;
    }
    Ok((total, hex(&hasher.finalize())))
}

fn remove_with_sidecars(path: &Path) {
    let _ = fs::remove_file(path);
    for ext in ["-wal", "-shm", "-journal"] {
        let _ = fs::remove_file(with_suffix(path, ext));
    }
}

/// Copy `from` to `to`, fsync it, and verify the SHA-256 equals `expected_sha`.
fn copy_synced_verified(from: &Path, to: &Path, expected_sha: &str) -> Result<(), BackendError> {
    let ctx = |e: std::io::Error| BackendError::Io(format!("copy to {}: {e}", to.display()));
    backup::copy_contents(from, to).map_err(ctx)?;
    fs::OpenOptions::new()
        .write(true)
        .open(to)
        .and_then(|f| f.sync_all())
        .map_err(ctx)?;
    let (_, sha) = sha256_file(to)?;
    if sha != expected_sha {
        return Err(BackendError::Io("copy verification failed".into()));
    }
    Ok(())
}

fn checkpoint(conn: &Connection) -> Result<(), BackendError> {
    conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
        .map_err(sql_err)
}

/// Encrypted same-key copy of a keyed connection (never a raw `VACUUM INTO`).
fn copy_encrypted_into(conn: &Connection, dest: &Path) -> Result<(), BackendError> {
    crate::book_crypto::sqlcipher::copy_encrypted(conn, dest)
        .map_err(|e| BackendError::Sqlite(e.message))
}

/// SHA-256 hex of a file.
pub(crate) fn sha256_of(path: &Path) -> Result<String, BackendError> {
    sha256_file(path).map(|(_, sha)| sha)
}

/// Record the working copy's current hash in the sync state (after the first keyed open of a
/// just-pulled, unmodified encrypted copy changed header bytes).
pub(crate) fn rerecord_local_hash(
    local_dir: &Path,
    working: &Path,
    state: &mut SyncState,
) -> Result<(), BackendError> {
    let sha = sha256_of(working)?;
    if sha != state.local_sha256 {
        state.local_sha256 = sha;
        write_sync_state(local_dir, state)?;
    }
    Ok(())
}

fn is_encrypted(path: &Path) -> Result<bool, BackendError> {
    backup::is_encrypted(path)
}

/// Path of the key-header sidecar of a book file (`<book>.keys`).
fn header_of(book: &Path) -> PathBuf {
    crate::book_crypto::keys::sidecar_path(book)
}

/// Copy `from` to `to` atomically (temp + fsync + rename) and verify the SHA-256.
fn copy_atomic_verified(from: &Path, to: &Path) -> Result<(), BackendError> {
    let (_, sha) = sha256_file(from)?;
    let tmp = with_suffix(to, ".tmp");
    let _ = fs::remove_file(&tmp);
    let result = copy_synced_verified(from, &tmp, &sha)
        .and_then(|()| fs::rename(&tmp, to).map_err(io_err))
        .and_then(|()| {
            let (_, now) = sha256_file(to)?;
            if now == sha {
                Ok(())
            } else {
                Err(BackendError::Io("header copy verification failed".into()))
            }
        });
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

/// Copy the local key header of `working` to the share (`<shared>.keys`) when the book is
/// encrypted. Atomic, verified by SHA-256. Missing local header: nothing to copy.
pub(crate) fn publish_header_to_share(
    working: &Path,
    shared_path: &Path,
) -> Result<(), BackendError> {
    let local = header_of(working);
    if !local.is_file() {
        return Err(BackendError::Io("the key header file is missing".into()));
    }
    copy_atomic_verified(&local, &header_of(shared_path))
}

fn vacuum_into(conn: &Connection, dest: &Path) -> Result<(), BackendError> {
    let dest_str = dest
        .to_str()
        .ok_or_else(|| BackendError::Io("path is not valid UTF-8".into()))?;
    conn.execute("VACUUM INTO ?1", [dest_str])
        .map(|_| ())
        .map_err(sql_err)
}

fn integrity_ok_local(path: &Path) -> Result<(), BackendError> {
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| BackendError::BackupNotValid(e.to_string()))?;
    let result: String = conn
        .query_row("PRAGMA integrity_check", [], |r| r.get(0))
        .map_err(|e| BackendError::BackupNotValid(e.to_string()))?;
    if result != "ok" {
        return Err(BackendError::BackupNotValid(format!(
            "integrity_check returned {result}"
        )));
    }
    Ok(())
}

pub(crate) fn local_dir_for(local_root: &Path, shared_path: &Path) -> PathBuf {
    let digest = Sha256::digest(shared_path.to_string_lossy().as_bytes());
    local_root.join("shared-books").join(&hex(&digest)[..16])
}

pub(crate) fn working_copy_path(local_dir: &Path) -> PathBuf {
    local_dir.join("fin-app.db")
}

pub(crate) fn readonly_snapshot_path(local_dir: &Path) -> PathBuf {
    local_dir.join("readonly").join("fin-app.db")
}

fn sync_state_path(local_dir: &Path) -> PathBuf {
    local_dir.join("sync-state.json")
}

pub(crate) fn fingerprint(path: &Path) -> Result<Fingerprint, BackendError> {
    let meta_and_file = File::open(path).and_then(|f| f.metadata().map(|m| (f, m)));
    let (_file, meta) = match meta_and_file {
        Ok(v) => v,
        Err(e) => {
            if !parent_of(path).is_dir() {
                return Err(BackendError::ShareUnreachable(format!(
                    "{}: {e}",
                    path.display()
                )));
            }
            return Err(io_err(e));
        }
    };
    let mtime_unix_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let (size, sha256) = sha256_file(path)?;
    Ok(Fingerprint {
        size,
        mtime_unix_ms,
        sha256,
    })
}

pub(crate) fn read_sync_state(local_dir: &Path) -> Result<Option<SyncState>, BackendError> {
    let path = sync_state_path(local_dir);
    let bytes = match fs::read(&path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(io_err(e)),
    };
    match serde_json::from_slice::<SyncState>(&bytes) {
        Ok(state) => Ok(Some(state)),
        Err(_) => {
            // Never silently trusted: move the unreadable file aside.
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs();
            let bad = local_dir.join(format!("sync-state.json.bad-{now}"));
            fs::rename(&path, &bad).map_err(io_err)?;
            Ok(None)
        }
    }
}

pub(crate) fn write_sync_state(local_dir: &Path, state: &SyncState) -> Result<(), BackendError> {
    fs::create_dir_all(local_dir).map_err(io_err)?;
    let path = sync_state_path(local_dir);
    let tmp = with_suffix(&path, ".tmp");
    let result = (|| -> Result<(), BackendError> {
        let json = serde_json::to_vec_pretty(state)
            .map_err(|e| BackendError::Io(format!("sync state serialize: {e}")))?;
        let mut file = File::create(&tmp).map_err(io_err)?;
        file.write_all(&json).map_err(io_err)?;
        file.sync_all().map_err(io_err)?;
        drop(file);
        fs::rename(&tmp, &path).map_err(io_err)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

pub(crate) fn last_write_path(shared_path: &Path) -> PathBuf {
    with_suffix(shared_path, ".lastwrite.json")
}

fn write_last_write(
    shared_path: &Path,
    fp: &Fingerprint,
    computer: &str,
    now_unix: u64,
    encrypted: bool,
) -> Result<(), BackendError> {
    let record = LastWriteRecord {
        version: LAST_WRITE_VERSION,
        fingerprint: fp.clone(),
        computer: computer.to_string(),
        written_unix: now_unix,
        encrypted,
        min_app_version: encrypted
            .then(|| crate::shared_types::ENCRYPTED_BOOK_MIN_APP_VERSION.to_string()),
    };
    let path = last_write_path(shared_path);
    let tmp = with_suffix(&path, ".tmp");
    let result = (|| -> Result<(), BackendError> {
        let json = serde_json::to_vec_pretty(&record)
            .map_err(|e| BackendError::Io(format!("last-write serialize: {e}")))?;
        let mut file = File::create(&tmp).map_err(io_err)?;
        file.write_all(&json).map_err(io_err)?;
        file.sync_all().map_err(io_err)?;
        drop(file);
        fs::rename(&tmp, &path).map_err(io_err)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

fn remove_last_write(shared_path: &Path) {
    let _ = fs::remove_file(last_write_path(shared_path));
}

/// The record on the share, or `None` when it is missing or unreadable.
fn read_last_write(shared_path: &Path) -> Option<LastWriteRecord> {
    let bytes = fs::read(last_write_path(shared_path)).ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn version_parts(v: &str) -> Vec<u64> {
    v.split(['.', '-', '+'])
        .map_while(|p| p.parse::<u64>().ok())
        .collect()
}

/// Refuse a shared book whose last-write record needs a newer fin-app than this one.
/// Runs before the lock is taken or anything is copied.
pub(crate) fn check_min_app_version(shared_path: &Path) -> Result<(), BackendError> {
    check_min_app_version_for(shared_path, env!("CARGO_PKG_VERSION"))
}

pub(crate) fn check_min_app_version_for(
    shared_path: &Path,
    this_version: &str,
) -> Result<(), BackendError> {
    let Some(required) = read_last_write(shared_path).and_then(|r| r.min_app_version) else {
        return Ok(());
    };
    if version_parts(&required) > version_parts(this_version) {
        return Err(BackendError::AppTooOld(required));
    }
    Ok(())
}

/// True when the shared file differs from this computer's last sync AND from
/// what fin-app last wrote there, so it was replaced outside fin-app. A
/// missing or unreadable record (older shares) never counts.
pub(crate) fn replaced_outside_fin_app(
    local_dir: &Path,
    shared_path: &Path,
) -> Result<bool, BackendError> {
    let Some(state) = read_sync_state(local_dir)? else {
        return Ok(false);
    };
    let Some(record) = read_last_write(shared_path) else {
        return Ok(false);
    };
    let current = fingerprint(shared_path)?;
    Ok(!current.same_content(&state.shared_fingerprint)
        && !current.same_content(&record.fingerprint))
}

pub(crate) fn pull_shared(
    shared_path: &Path,
    dest: &Path,
    lock_id: &str,
    now_unix: u64,
) -> Result<SyncState, BackendError> {
    let fp = fingerprint(shared_path)?;
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(io_err)?;
    }
    let tmp = with_suffix(dest, ".pull.tmp");
    let result = pull_into_temp(shared_path, &tmp, &fp).and_then(|()| {
        backup::delete_wal_shm_sidecars(dest)?;
        fs::rename(&tmp, dest).map_err(io_err)
    });
    remove_with_sidecars(&tmp);
    result?;
    // The key header travels with an encrypted book (atomic, SHA-256 verified).
    let share_header = header_of(shared_path);
    if is_encrypted(dest)? && share_header.is_file() {
        copy_atomic_verified(&share_header, &header_of(dest))?;
    }
    let (_, local_sha256) = sha256_file(dest)?;
    Ok(SyncState {
        version: SYNC_STATE_VERSION,
        shared_path: shared_path.to_string_lossy().into_owned(),
        shared_fingerprint: fp,
        local_sha256,
        last_sync_unix: now_unix,
        lock_id: lock_id.to_string(),
    })
}

fn pull_into_temp(shared_path: &Path, tmp: &Path, fp: &Fingerprint) -> Result<(), BackendError> {
    remove_with_sidecars(tmp);
    fs::copy(shared_path, tmp).map_err(io_err)?;
    let (_, sha) = sha256_file(tmp)?;
    if sha != fp.sha256 {
        return Err(BackendError::Io("copy verification failed".into()));
    }
    // An encrypted copy is verified by the hash alone; the SQLite-level check runs at the
    // next keyed open.
    // (A damaged plain file also lacks the SQLite header, so the key header on the share
    // is what marks a book as encrypted here.)
    if is_encrypted(tmp)? && header_of(shared_path).is_file() {
        return Ok(());
    }
    // Integrity first, on its own read-only connection (a checkpoint on a
    // connection that already ran integrity_check reports "table is locked").
    integrity_ok_local(tmp)?;
    let conn = Connection::open(tmp).map_err(|e| BackendError::BackupNotValid(e.to_string()))?;
    // Bake the WAL header into the bytes we hash, as opening the book would.
    // A book saved by a newer fin-app (a higher user_version, or a newer or unknown module
    // row) is opened without any write (db.rs), so its bytes are hashed as they are.
    if !crate::db::book_is_newer(&conn)? {
        conn.pragma_update(None, "journal_mode", "WAL")
            .map_err(sql_err)?;
    }
    checkpoint(&conn)?;
    conn.close().map_err(|(_, e)| sql_err(e))?;
    for ext in ["-wal", "-shm"] {
        let _ = fs::remove_file(with_suffix(tmp, ext));
    }
    Ok(())
}

pub(crate) fn classify_local(
    local_dir: &Path,
    shared_path: &Path,
) -> Result<LocalCopyState, BackendError> {
    let working = working_copy_path(local_dir);
    if !working.is_file() {
        return Ok(LocalCopyState::None);
    }
    let Some(state) = read_sync_state(local_dir)? else {
        return Ok(LocalCopyState::None);
    };
    if state.shared_path != shared_path.to_string_lossy() {
        return Ok(LocalCopyState::None);
    }
    let shared_now = match fingerprint(shared_path) {
        Ok(fp) => Some(fp),
        Err(BackendError::Io(_)) => None,
        Err(e) => return Err(e),
    };
    let encrypted = is_encrypted(&working)?;
    if encrypted {
        // No key at the gate: hashes only, SQLite is never opened. A non-empty `-wal` is
        // unsaved local work, never Clean.
        let wal_len = fs::metadata(with_suffix(&working, "-wal"))
            .map(|m| m.len())
            .unwrap_or(0);
        if wal_len == 0 && sha256_file(&working)?.1 == state.local_sha256 {
            return Ok(LocalCopyState::Clean);
        }
    } else {
        {
            let conn = Connection::open(&working).map_err(sql_err)?;
            checkpoint(&conn)?;
            conn.close().map_err(|(_, e)| sql_err(e))?;
        }
        let (_, sha) = sha256_file(&working)?;
        if sha == state.local_sha256 {
            return Ok(LocalCopyState::Clean);
        }
    }
    let local_modified_unix = fs::metadata(&working)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    Ok(LocalCopyState::Unsaved {
        shared_unchanged: shared_now
            .map(|fp| fp.same_content(&state.shared_fingerprint))
            .unwrap_or(false),
        local_modified_unix,
    })
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn write_back(
    conn: &Connection,
    local_dir: &Path,
    shared_path: &Path,
    expected_shared: Option<&Fingerprint>,
    lock_id: &str,
    computer: &str,
    now_unix: u64,
    precheck: &dyn Fn() -> Result<(), BackendError>,
) -> Result<SyncState, BackendError> {
    let share_dir = parent_of(shared_path);
    let exists = shared_path.exists();
    // (a) conflict check
    match expected_shared {
        Some(expected) => {
            let current = match fingerprint(shared_path) {
                Ok(fp) => fp,
                Err(BackendError::Io(m)) if !exists => {
                    return Err(BackendError::SharedConflict(format!(
                        "the shared book is missing: {m}"
                    )))
                }
                Err(e) => return Err(e),
            };
            if !current.same_content(expected) {
                return Err(BackendError::SharedConflict(
                    "the shared file differs from the last synced copy".into(),
                ));
            }
        }
        None => {
            if exists {
                return Err(BackendError::SharedConflict(
                    "a shared book already exists at the target".into(),
                ));
            }
            if !share_dir.is_dir() {
                return Err(BackendError::ShareUnreachable(
                    share_dir.display().to_string(),
                ));
            }
        }
    }
    // (b) safety copy of the previous shared file
    if exists {
        backup::backup_closed_file(
            shared_path,
            &share_dir.join("backups").join("write-back"),
            "fin-app",
            WRITE_BACK_SAFETY_RETENTION,
        )?;
    }
    fs::create_dir_all(local_dir).map_err(io_err)?;
    let local_tmp = local_dir.join(".writeback.tmp");
    let id8: String = lock_id.chars().take(8).collect();
    let share_tmp = share_dir.join(format!(".fin-app.db.{id8}.tmp"));
    let result = write_back_steps(
        conn,
        local_dir,
        shared_path,
        &local_tmp,
        &share_tmp,
        lock_id,
        computer,
        now_unix,
        precheck,
    );
    remove_with_sidecars(&local_tmp);
    if result.is_err() {
        let _ = fs::remove_file(&share_tmp);
    }
    result
}

#[allow(clippy::too_many_arguments)]
fn write_back_steps(
    conn: &Connection,
    local_dir: &Path,
    shared_path: &Path,
    local_tmp: &Path,
    share_tmp: &Path,
    lock_id: &str,
    computer: &str,
    now_unix: u64,
    precheck: &dyn Fn() -> Result<(), BackendError>,
) -> Result<SyncState, BackendError> {
    // (c) consistent local copy
    checkpoint(conn)?;
    remove_with_sidecars(local_tmp);
    let working = working_copy_path(local_dir);
    let encrypted = is_encrypted(&working)?;
    if encrypted {
        // The keyed connection writes an encrypted copy; its content is checked by the hash
        // below and by a quick_check of the live (keyed) book.
        let quick: String = conn
            .query_row("PRAGMA quick_check", [], |r| r.get(0))
            .map_err(sql_err)?;
        if quick != "ok" {
            return Err(BackendError::BackupNotValid(format!(
                "quick_check returned {quick}"
            )));
        }
        copy_encrypted_into(conn, local_tmp)?;
    } else {
        vacuum_into(conn, local_tmp)?;
        integrity_ok_local(local_tmp)?;
    }
    let (_, local_tmp_sha) = sha256_file(local_tmp)?;
    // (d) copy to the share temp and verify
    let _ = fs::remove_file(share_tmp);
    copy_synced_verified(local_tmp, share_tmp, &local_tmp_sha)?;
    // (e) caller's lock-ownership check
    precheck()?;
    // (e2) the key header first, so the share never holds an encrypted file without it
    if encrypted && header_of(&working).is_file() {
        copy_atomic_verified(&header_of(&working), &header_of(shared_path))?;
    }
    // (f) atomic replace
    fs::rename(share_tmp, shared_path)
        .map_err(|e| BackendError::Io(format!("replace {}: {e}", shared_path.display())))?;
    let shared_fingerprint = fingerprint(shared_path)?;
    // (f2) last-write record: best effort, never fails the write-back
    if let Err(e) = write_last_write(
        shared_path,
        &shared_fingerprint,
        computer,
        now_unix,
        encrypted,
    ) {
        eprintln!("shared book: could not write the last-write record: {e}");
        remove_last_write(shared_path);
    }
    // (g) record the sync
    let (_, local_sha256) = sha256_file(&working_copy_path(local_dir))?;
    let state = SyncState {
        version: SYNC_STATE_VERSION,
        shared_path: shared_path.to_string_lossy().into_owned(),
        shared_fingerprint,
        local_sha256,
        last_sync_unix: now_unix,
        lock_id: lock_id.to_string(),
    };
    write_sync_state(local_dir, &state)?;
    Ok(state)
}

pub(crate) fn snapshot_file(source_db: &Path, dest: &Path) -> Result<(), BackendError> {
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(io_err)?;
    }
    remove_with_sidecars(dest);
    let _ = fs::remove_file(header_of(dest));
    if is_encrypted(source_db)? {
        // An encrypted book is copied as bytes (file, non-empty `-wal`, key header); no
        // SQLite open, so no key is needed. The caller's source is closed or checkpointed.
        let result = copy_encrypted_set(source_db, dest);
        if result.is_err() {
            remove_with_sidecars(dest);
            let _ = fs::remove_file(header_of(dest));
        }
        return result;
    }
    let result = (|| -> Result<(), BackendError> {
        let conn = Connection::open_with_flags(source_db, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(sql_err)?;
        vacuum_into(&conn, dest)?;
        conn.close().map_err(|(_, e)| sql_err(e))
    })();
    if result.is_err() {
        remove_with_sidecars(dest);
    }
    result
}

/// Byte-copy an encrypted book and what travels with it: the non-empty `-wal` and the key
/// header, each verified by SHA-256.
fn copy_encrypted_set(source: &Path, dest: &Path) -> Result<(), BackendError> {
    let (_, sha) = sha256_file(source)?;
    copy_synced_verified(source, dest, &sha)?;
    let wal = with_suffix(source, "-wal");
    if fs::metadata(&wal).map(|m| m.len() > 0).unwrap_or(false) {
        let (_, wal_sha) = sha256_file(&wal)?;
        copy_synced_verified(&wal, &with_suffix(dest, "-wal"), &wal_sha)?;
    }
    let header = header_of(source);
    if header.is_file() {
        let (_, h_sha) = sha256_file(&header)?;
        copy_synced_verified(&header, &header_of(dest), &h_sha)?;
    }
    Ok(())
}

fn sanitize_computer(computer: &str) -> String {
    let cleaned: String = computer
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() {
        "unknown".into()
    } else {
        cleaned
    }
}

fn compact_utc(now_unix: u64) -> String {
    backup::format_utc_iso8601(UNIX_EPOCH + Duration::from_secs(now_unix))
        .chars()
        .filter(|c| *c != '-' && *c != ':')
        .collect()
}

fn unique_target(dir: &Path, stem: &str) -> PathBuf {
    let mut candidate = dir.join(format!("{stem}.db"));
    let mut n = 1;
    while candidate.exists() {
        candidate = dir.join(format!("{stem}-{n}.db"));
        n += 1;
    }
    candidate
}

pub(crate) fn save_conflict_copy(
    source_db: &Path,
    shared_path: &Path,
    local_dir: &Path,
    computer: &str,
    now_unix: u64,
) -> Result<PathBuf, BackendError> {
    fs::create_dir_all(local_dir).map_err(io_err)?;
    let local_tmp = local_dir.join(".conflict.tmp");
    remove_with_sidecars(&local_tmp);
    let stem = format!(
        "fin-app-{}-{}",
        sanitize_computer(computer),
        compact_utc(now_unix)
    );
    let result = (|| -> Result<PathBuf, BackendError> {
        if is_encrypted(source_db)? {
            copy_encrypted_set(source_db, &local_tmp)?;
        } else if source_db == shared_path {
            let (_, src_sha) = sha256_file(source_db)?;
            fs::copy(source_db, &local_tmp).map_err(io_err)?;
            let (_, copy_sha) = sha256_file(&local_tmp)?;
            if copy_sha != src_sha {
                return Err(BackendError::Io("copy verification failed".into()));
            }
        } else {
            snapshot_file(source_db, &local_tmp)?;
        }
        let (_, tmp_sha) = sha256_file(&local_tmp)?;
        match place_on_share(&local_tmp, &tmp_sha, shared_path, &stem) {
            Ok(path) => Ok(path),
            Err(_) => {
                let dir = local_dir.join("conflicts");
                fs::create_dir_all(&dir).map_err(io_err)?;
                let target = unique_target(&dir, &stem);
                fs::rename(&local_tmp, &target).map_err(io_err)?;
                move_companions(&local_tmp, &target)?;
                Ok(target)
            }
        }
    })();
    remove_with_sidecars(&local_tmp);
    let _ = fs::remove_file(header_of(&local_tmp));
    result
}

fn place_on_share(
    local_tmp: &Path,
    sha: &str,
    shared_path: &Path,
    stem: &str,
) -> Result<PathBuf, BackendError> {
    let share_dir = parent_of(shared_path);
    if !share_dir.is_dir() {
        return Err(BackendError::ShareUnreachable(
            share_dir.display().to_string(),
        ));
    }
    let dir = share_dir.join("conflicts");
    fs::create_dir_all(&dir).map_err(io_err)?;
    let target = unique_target(&dir, stem);
    let share_tmp = dir.join(format!(".{stem}.tmp"));
    copy_verify_rename(local_tmp, &share_tmp, &target, sha)?;
    // An encrypted conflict copy brings its `-wal` and key header along.
    for (from, to) in [
        (with_suffix(local_tmp, "-wal"), with_suffix(&target, "-wal")),
        (header_of(local_tmp), header_of(&target)),
    ] {
        if from.is_file() {
            let (_, companion_sha) = sha256_file(&from)?;
            let companion_tmp = dir.join(format!(".{stem}.companion.tmp"));
            copy_verify_rename(&from, &companion_tmp, &to, &companion_sha)?;
        }
    }
    Ok(target)
}

/// Rename the `-wal` and key header that sit next to `from` to sit next to `to`.
fn move_companions(from: &Path, to: &Path) -> Result<(), BackendError> {
    for (a, b) in [
        (with_suffix(from, "-wal"), with_suffix(to, "-wal")),
        (header_of(from), header_of(to)),
    ] {
        if a.is_file() {
            fs::rename(&a, &b).map_err(io_err)?;
        }
    }
    Ok(())
}

/// Copy a local file to a share temp, verify it, and rename it to `target`.
/// The share temp is removed on every error path.
fn copy_verify_rename(
    local_tmp: &Path,
    share_tmp: &Path,
    target: &Path,
    sha: &str,
) -> Result<(), BackendError> {
    let _ = fs::remove_file(share_tmp);
    let result = copy_synced_verified(local_tmp, share_tmp, sha)
        .and_then(|()| fs::rename(share_tmp, target).map_err(io_err));
    if result.is_err() {
        let _ = fs::remove_file(share_tmp);
    }
    result
}

pub(crate) fn copy_book_to_share(
    conn: &Connection,
    target_dir: &Path,
) -> Result<PathBuf, BackendError> {
    if !target_dir.is_dir() {
        return Err(BackendError::ShareUnreachable(
            target_dir.display().to_string(),
        ));
    }
    let target = target_dir.join("fin-app.db");
    let lock = target_dir.join("fin-app.db.lock");
    for existing in [&target, &lock] {
        if existing.exists() {
            return Err(BackendError::SharedTargetExists(
                existing.display().to_string(),
            ));
        }
    }
    let book_path = conn
        .path()
        .filter(|p| !p.is_empty())
        .ok_or_else(|| BackendError::Io("the open book has no file path".into()))?;
    let local_tmp = parent_of(Path::new(book_path)).join(".fin-app.move.tmp");
    let share_tmp = target_dir.join(".fin-app.db.move.tmp");
    let result = (|| -> Result<(), BackendError> {
        remove_with_sidecars(&local_tmp);
        let encrypted = is_encrypted(Path::new(book_path))?;
        if encrypted {
            copy_encrypted_into(conn, &local_tmp)?;
        } else {
            vacuum_into(conn, &local_tmp)?;
            integrity_ok_local(&local_tmp)?;
        }
        let (_, sha) = sha256_file(&local_tmp)?;
        if encrypted {
            let header = header_of(Path::new(book_path));
            if header.is_file() {
                copy_atomic_verified(&header, &header_of(&target))?;
            }
        }
        copy_verify_rename(&local_tmp, &share_tmp, &target, &sha)
    })();
    remove_with_sidecars(&local_tmp);
    result?;
    Ok(std::path::absolute(&target).unwrap_or(target))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    static COUNTER: AtomicU32 = AtomicU32::new(0);

    struct Tmp {
        root: PathBuf,
    }

    impl Tmp {
        fn new() -> Self {
            let n = COUNTER.fetch_add(1, Ordering::SeqCst);
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let root = std::env::temp_dir().join(format!(
                "fin-app-shared-sync-{}-{n}-{nanos}",
                std::process::id()
            ));
            fs::create_dir_all(root.join("share")).unwrap();
            fs::create_dir_all(root.join("local")).unwrap();
            fs::create_dir_all(root.join("scratch")).unwrap();
            Tmp { root }
        }
        fn share(&self) -> PathBuf {
            self.root.join("share")
        }
        fn local(&self) -> PathBuf {
            self.root.join("local")
        }
        fn shared_book(&self) -> PathBuf {
            self.share().join("fin-app.db")
        }
    }

    impl Drop for Tmp {
        fn drop(&mut self) {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(self.share(), fs::Permissions::from_mode(0o755));
            }
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn make_book(path: &Path, rows: &[&str]) {
        let conn = Connection::open(path).unwrap();
        conn.execute_batch("CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, v TEXT);")
            .unwrap();
        for r in rows {
            conn.execute("INSERT INTO t (v) VALUES (?1)", [r]).unwrap();
        }
    }

    /// Shared file as write-back makes it: a VACUUM INTO of a local book.
    fn make_shared(tmp: &Tmp, rows: &[&str]) -> PathBuf {
        let src = tmp
            .root
            .join("scratch")
            .join(format!("src-{}.db", COUNTER.fetch_add(1, Ordering::SeqCst)));
        make_book(&src, rows);
        let conn = Connection::open(&src).unwrap();
        let shared = tmp.shared_book();
        let _ = fs::remove_file(&shared);
        vacuum_into(&conn, &shared).unwrap();
        shared
    }

    fn open_as_app(path: &Path) -> Connection {
        let conn = Connection::open(path).unwrap();
        conn.query_row("PRAGMA journal_mode=WAL", [], |r| r.get::<_, String>(0))
            .unwrap();
        conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        conn
    }

    fn open_and_close_as_app(path: &Path) {
        let conn = open_as_app(path);
        let _: i64 = conn
            .query_row("SELECT count(*) FROM t", [], |r| r.get(0))
            .unwrap();
        checkpoint(&conn).unwrap();
        conn.close().unwrap();
    }

    fn rows_of(path: &Path) -> Vec<String> {
        let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let mut stmt = conn.prepare("SELECT v FROM t ORDER BY id").unwrap();
        stmt.query_map([], |r| r.get(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect()
    }

    /// Fails if a SQLite sidecar or a leftover temp file exists under `dir`.
    fn assert_clean_dir(dir: &Path) {
        assert_clean(dir, true);
    }

    /// Local dirs may legitimately hold WAL sidecars of the working copy.
    fn assert_no_tmp(dir: &Path) {
        assert_clean(dir, false);
    }

    fn assert_clean(dir: &Path, sidecars_too: bool) {
        fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
            for entry in fs::read_dir(dir).unwrap() {
                let p = entry.unwrap().path();
                if p.is_dir() {
                    walk(&p, out);
                } else {
                    out.push(p);
                }
            }
        }
        let mut files = Vec::new();
        walk(dir, &mut files);
        for f in files {
            let name = f.file_name().unwrap().to_string_lossy().into_owned();
            assert!(
                !(name.ends_with(".tmp")
                    || (sidecars_too
                        && (name.ends_with("-wal")
                            || name.ends_with("-shm")
                            || name.ends_with("-journal")))),
                "unexpected file {}",
                f.display()
            );
        }
    }

    fn pulled(tmp: &Tmp) -> (PathBuf, PathBuf, SyncState) {
        let shared = make_shared(tmp, &["a", "b"]);
        let dir = local_dir_for(&tmp.local(), &shared);
        let working = working_copy_path(&dir);
        let state = pull_shared(&shared, &working, "lockid1234567890", 100).expect("pull");
        write_sync_state(&dir, &state).unwrap();
        (shared, dir, state)
    }

    #[test]
    fn layout_paths() {
        let shared = Path::new("/net/share/fin-app.db");
        let dir = local_dir_for(Path::new("/root"), shared);
        let expected = hex(&Sha256::digest(b"/net/share/fin-app.db"));
        assert_eq!(
            dir,
            PathBuf::from("/root/shared-books").join(&expected[..16])
        );
        assert_eq!(working_copy_path(&dir), dir.join("fin-app.db"));
        assert_eq!(
            readonly_snapshot_path(&dir),
            dir.join("readonly/fin-app.db")
        );
    }

    #[test]
    fn fingerprint_reports_size_hash_and_errors() {
        let tmp = Tmp::new();
        let f = tmp.share().join("x.bin");
        fs::write(&f, b"hello").unwrap();
        let fp = fingerprint(&f).unwrap();
        assert_eq!(fp.size, 5);
        assert_eq!(
            fp.sha256,
            "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
        );
        assert!(fp.mtime_unix_ms > 0);
        assert!(matches!(
            fingerprint(&tmp.share().join("missing")),
            Err(BackendError::Io(_))
        ));
        assert!(matches!(
            fingerprint(&tmp.root.join("no-such-dir").join("x")),
            Err(BackendError::ShareUnreachable(_))
        ));
    }

    #[test]
    fn pull_then_app_open_is_clean() {
        let tmp = Tmp::new();
        let (shared, dir, state) = pulled(&tmp);
        assert_eq!(state.version, SYNC_STATE_VERSION);
        assert_eq!(state.last_sync_unix, 100);
        assert_eq!(state.shared_fingerprint, fingerprint(&shared).unwrap());
        assert_eq!(rows_of(&working_copy_path(&dir)), vec!["a", "b"]);
        open_and_close_as_app(&working_copy_path(&dir));
        assert_eq!(
            classify_local(&dir, &shared).unwrap(),
            LocalCopyState::Clean
        );
        assert_clean_dir(&tmp.share());
        assert_no_tmp(&dir);
        // The pulled copy already carries the WAL header (bytes 18/19 = 2).
        let bytes = fs::read(working_copy_path(&dir)).unwrap();
        assert_eq!((bytes[18], bytes[19]), (2, 2));
    }

    #[test]
    fn pull_of_a_book_with_a_newer_module_row_gets_no_wal_header() {
        let tmp = Tmp::new();
        let shared = make_shared(&tmp, &["a"]);
        {
            // user_version stays at 0; only a module row is newer than this build knows.
            let conn = Connection::open(&shared).unwrap();
            conn.execute_batch(
                "CREATE TABLE module_schema (module_id TEXT PRIMARY KEY, version INTEGER NOT NULL);
                 INSERT INTO module_schema VALUES ('business', 9999);",
            )
            .unwrap();
        }
        let dir = local_dir_for(&tmp.local(), &shared);
        let working = working_copy_path(&dir);
        pull_shared(&shared, &working, "lockid1234567890", 100).expect("pull");
        let bytes = fs::read(&working).unwrap();
        assert_ne!(
            (bytes[18], bytes[19]),
            (2, 2),
            "a newer book is hashed as it is"
        );
    }

    #[test]
    fn pull_rejects_corrupt_shared_and_leaves_dest() {
        let tmp = Tmp::new();
        let shared = tmp.shared_book();
        fs::write(&shared, vec![0x41u8; 8192]).unwrap();
        let dest = tmp.local().join("dest").join("fin-app.db");
        fs::create_dir_all(dest.parent().unwrap()).unwrap();
        fs::write(&dest, b"original").unwrap();
        let err = pull_shared(&shared, &dest, "lock", 1).unwrap_err();
        assert!(matches!(err, BackendError::BackupNotValid(_)), "{err:?}");
        assert_eq!(fs::read(&dest).unwrap(), b"original");
        assert_no_tmp(dest.parent().unwrap());
        assert_clean_dir(&tmp.share());
    }

    #[test]
    fn classify_none_clean_unsaved() {
        let tmp = Tmp::new();
        let shared = make_shared(&tmp, &["a"]);
        let dir = local_dir_for(&tmp.local(), &shared);
        assert_eq!(classify_local(&dir, &shared).unwrap(), LocalCopyState::None);

        let (shared, dir, _) = pulled(&tmp);
        assert_eq!(
            classify_local(&dir, &shared).unwrap(),
            LocalCopyState::Clean
        );

        // different shared path in the sync state -> None
        assert_eq!(
            classify_local(&dir, &tmp.share().join("other.db")).unwrap(),
            LocalCopyState::None
        );

        // local change, shared unchanged
        let conn = open_as_app(&working_copy_path(&dir));
        conn.execute("INSERT INTO t (v) VALUES ('local')", [])
            .unwrap();
        // uncheckpointed WAL change must be detected while the connection is open
        let state = classify_local(&dir, &shared).unwrap();
        assert!(
            matches!(
                state,
                LocalCopyState::Unsaved {
                    shared_unchanged: true,
                    ..
                }
            ),
            "{state:?}"
        );
        drop(conn);

        // shared replaced by different bytes
        make_shared(&tmp, &["zzz"]);
        let state = classify_local(&dir, &shared).unwrap();
        assert!(
            matches!(
                state,
                LocalCopyState::Unsaved {
                    shared_unchanged: false,
                    ..
                }
            ),
            "{state:?}"
        );

        // shared missing counts as changed
        fs::remove_file(&shared).unwrap();
        assert!(matches!(
            classify_local(&dir, &shared).unwrap(),
            LocalCopyState::Unsaved {
                shared_unchanged: false,
                ..
            }
        ));
        assert_clean_dir(&tmp.share());
        // unreachable share
        let gone = tmp.root.join("gone").join("fin-app.db");
        let mut st = read_sync_state(&dir).unwrap().unwrap();
        st.shared_path = gone.to_string_lossy().into_owned();
        write_sync_state(&dir, &st).unwrap();
        assert!(matches!(
            classify_local(&dir, &gone),
            Err(BackendError::ShareUnreachable(_))
        ));
    }

    #[test]
    fn write_back_success() {
        let tmp = Tmp::new();
        let (shared, dir, state) = pulled(&tmp);
        let previous = fs::read(&shared).unwrap();
        let conn = open_as_app(&working_copy_path(&dir));
        conn.execute("INSERT INTO t (v) VALUES ('c')", []).unwrap();
        let new_state = write_back(
            &conn,
            &dir,
            &shared,
            Some(&state.shared_fingerprint),
            "lockid1234567890",
            "pc",
            200,
            &|| Ok(()),
        )
        .unwrap();
        assert_eq!(new_state.last_sync_unix, 200);
        assert_eq!(new_state.shared_fingerprint, fingerprint(&shared).unwrap());
        assert_eq!(read_sync_state(&dir).unwrap().unwrap(), new_state);
        // shared bytes equal a VACUUM INTO of the working copy, in rollback mode
        let reference = tmp.root.join("scratch").join("ref.db");
        vacuum_into(&conn, &reference).unwrap();
        assert_eq!(fs::read(&shared).unwrap(), fs::read(&reference).unwrap());
        let bytes = fs::read(&shared).unwrap();
        assert_eq!((bytes[18], bytes[19]), (1, 1));
        assert_eq!(rows_of(&shared), vec!["a", "b", "c"]);
        // previous file is in backups/write-back
        let backups: Vec<_> = fs::read_dir(tmp.share().join("backups/write-back"))
            .unwrap()
            .map(|e| e.unwrap().path())
            .collect();
        assert_eq!(backups.len(), 1);
        assert_eq!(fs::read(&backups[0]).unwrap(), previous);
        drop(conn);
        assert_eq!(
            classify_local(&dir, &shared).unwrap(),
            LocalCopyState::Clean
        );
        assert_no_tmp(&dir);
        let mut names: Vec<_> = fs::read_dir(tmp.share())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        assert_eq!(
            names,
            vec!["backups", "fin-app.db", "fin-app.db.lastwrite.json"]
        );
        assert_clean_dir(&tmp.share());
    }

    #[test]
    fn write_back_conflict_and_precheck_leave_shared_untouched() {
        let tmp = Tmp::new();
        let (shared, dir, state) = pulled(&tmp);
        let conn = open_as_app(&working_copy_path(&dir));
        conn.execute("INSERT INTO t (v) VALUES ('c')", []).unwrap();

        // expected None on an existing shared file
        let before = fs::read(&shared).unwrap();
        let err = write_back(
            &conn,
            &dir,
            &shared,
            None,
            "lockid1234567890",
            "pc",
            1,
            &|| Ok(()),
        )
        .unwrap_err();
        assert!(matches!(err, BackendError::SharedConflict(_)), "{err:?}");

        // precheck failure
        let err = write_back(
            &conn,
            &dir,
            &shared,
            Some(&state.shared_fingerprint),
            "lockid1234567890",
            "pc",
            1,
            &|| Err(BackendError::LockLost),
        )
        .unwrap_err();
        assert!(matches!(err, BackendError::LockLost), "{err:?}");
        assert_eq!(fs::read(&shared).unwrap(), before);
        assert_no_tmp(&dir);
        let leftovers: Vec<_> = fs::read_dir(tmp.share())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "{leftovers:?}");

        // shared modified by someone else
        let count_backups = || {
            fs::read_dir(tmp.share().join("backups/write-back"))
                .unwrap()
                .count()
        };
        let backups_before = count_backups();
        let other = make_shared(&tmp, &["other"]);
        let changed = fs::read(&other).unwrap();
        let err = write_back(
            &conn,
            &dir,
            &shared,
            Some(&state.shared_fingerprint),
            "lockid1234567890",
            "pc",
            1,
            &|| Ok(()),
        )
        .unwrap_err();
        assert!(matches!(err, BackendError::SharedConflict(_)), "{err:?}");
        assert_eq!(
            err.to_string()
                .matches("the shared book changed since it was copied")
                .count(),
            1
        );
        assert_eq!(fs::read(&shared).unwrap(), changed);
        assert_eq!(count_backups(), backups_before, "conflict must not back up");
        assert_no_tmp(&dir);
        assert_clean_dir(&tmp.share());
    }

    #[test]
    fn write_back_first_write_of_new_book() {
        let tmp = Tmp::new();
        let dir = tmp.local().join("d");
        fs::create_dir_all(&dir).unwrap();
        let working = working_copy_path(&dir);
        make_book(&working, &["x"]);
        let conn = open_as_app(&working);
        let shared = tmp.shared_book();
        let state = write_back(&conn, &dir, &shared, None, "abc", "pc", 5, &|| Ok(())).unwrap();
        assert_eq!(rows_of(&shared), vec!["x"]);
        assert_eq!(state.shared_fingerprint, fingerprint(&shared).unwrap());
        assert!(!tmp.share().join("backups").exists());
        assert_clean_dir(&tmp.share());
    }

    #[test]
    fn snapshot_leaves_source_bytes_unchanged() {
        let tmp = Tmp::new();
        let (_, dir, _) = pulled(&tmp);
        let working = working_copy_path(&dir);
        let conn = open_as_app(&working);
        conn.execute("INSERT INTO t (v) VALUES ('wal-only')", [])
            .unwrap();
        let before = fs::read(&working).unwrap();
        let dest = readonly_snapshot_path(&dir);
        snapshot_file(&working, &dest).unwrap();
        assert_eq!(fs::read(&working).unwrap(), before);
        assert_eq!(rows_of(&dest), vec!["a", "b", "wal-only"]);
        // replacing an existing snapshot works
        snapshot_file(&working, &dest).unwrap();
        assert_no_tmp(dest.parent().unwrap());
    }

    #[test]
    fn conflict_copy_on_share_from_shared_and_from_working() {
        let tmp = Tmp::new();
        let (shared, dir, _) = pulled(&tmp);
        let p1 = save_conflict_copy(&shared, &shared, &dir, "OFFICE PC/1", 1_800_000_000).unwrap();
        assert_eq!(p1.parent().unwrap(), tmp.share().join("conflicts"));
        let name = p1.file_name().unwrap().to_string_lossy().into_owned();
        assert_eq!(name, "fin-app-OFFICE_PC_1-20270115T080000Z.db");
        assert_eq!(fs::read(&p1).unwrap(), fs::read(&shared).unwrap());
        let p2 = save_conflict_copy(
            &working_copy_path(&dir),
            &shared,
            &dir,
            "OFFICE PC/1",
            1_800_000_000,
        )
        .unwrap();
        assert_eq!(
            p2.file_name().unwrap().to_string_lossy(),
            "fin-app-OFFICE_PC_1-20270115T080000Z-1.db"
        );
        assert_eq!(rows_of(&p2), vec!["a", "b"]);
        assert_no_tmp(&dir);
        assert_clean_dir(&tmp.share());
    }

    #[cfg(unix)]
    #[test]
    fn conflict_copy_falls_back_to_local_when_share_read_only() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = Tmp::new();
        let (shared, dir, _) = pulled(&tmp);
        fs::set_permissions(tmp.share(), fs::Permissions::from_mode(0o555)).unwrap();
        if fs::write(tmp.share().join(".probe"), b"x").is_ok() {
            return; // running as root: permissions are not enforced
        }
        let p = save_conflict_copy(&working_copy_path(&dir), &shared, &dir, "pc", 10).unwrap();
        assert!(p.starts_with(dir.join("conflicts")), "{}", p.display());
        assert_eq!(rows_of(&p), vec!["a", "b"]);
        assert!(!dir.join(".conflict.tmp").exists());
        assert_clean_dir(&tmp.share());
    }

    #[test]
    fn conflict_copy_failure_leaves_no_temp() {
        let tmp = Tmp::new();
        let (shared, dir, _) = pulled(&tmp);
        let missing = tmp.local().join("missing.db");
        assert!(save_conflict_copy(&missing, &shared, &dir, "pc", 1).is_err());
        assert!(!dir.join(".conflict.tmp").exists());
        assert_no_tmp(&dir);
        assert_clean_dir(&tmp.share());
    }

    #[test]
    fn copy_book_to_share_and_refusals() {
        let tmp = Tmp::new();
        let book_dir = tmp.local().join("book");
        fs::create_dir_all(&book_dir).unwrap();
        let book = book_dir.join("fin-app.db");
        make_book(&book, &["m"]);
        let conn = open_as_app(&book);
        let target_dir = tmp.share().join("new");
        fs::create_dir_all(&target_dir).unwrap();
        let path = copy_book_to_share(&conn, &target_dir).unwrap();
        assert!(path.is_absolute());
        assert_eq!(path.file_name().unwrap(), "fin-app.db");
        assert_eq!(rows_of(&path), vec!["m"]);
        assert_clean_dir(&target_dir);
        assert!(!book_dir.join(".fin-app.move.tmp").exists());
        // target exists
        assert!(matches!(
            copy_book_to_share(&conn, &target_dir),
            Err(BackendError::SharedTargetExists(_))
        ));
        // lock exists
        let lock_dir = tmp.share().join("locked");
        fs::create_dir_all(&lock_dir).unwrap();
        fs::write(lock_dir.join("fin-app.db.lock"), b"{}").unwrap();
        assert!(matches!(
            copy_book_to_share(&conn, &lock_dir),
            Err(BackendError::SharedTargetExists(_))
        ));
        assert!(!lock_dir.join("fin-app.db").exists());
        // forced failure: a directory squats on the share temp name
        let bad_dir = tmp.share().join("bad");
        fs::create_dir_all(bad_dir.join(".fin-app.db.move.tmp")).unwrap();
        assert!(copy_book_to_share(&conn, &bad_dir).is_err());
        assert!(!bad_dir.join("fin-app.db").exists());
        assert!(!book_dir.join(".fin-app.move.tmp").exists());
    }

    #[test]
    fn copy_verification_rejects_wrong_hash() {
        let tmp = Tmp::new();
        let a = tmp.local().join("a.bin");
        let b = tmp.local().join("b.bin");
        fs::write(&a, b"hello").unwrap();
        let err = copy_synced_verified(&a, &b, &"0".repeat(64)).unwrap_err();
        assert!(
            matches!(&err, BackendError::Io(m) if m == "copy verification failed"),
            "{err:?}"
        );
        let (_, good) = sha256_file(&a).unwrap();
        copy_synced_verified(&a, &b, &good).unwrap();

        let shared = make_shared(&tmp, &["a"]);
        let mut fp = fingerprint(&shared).unwrap();
        fp.sha256 = "0".repeat(64);
        let pull_tmp = tmp.local().join("x.pull.tmp");
        let err = pull_into_temp(&shared, &pull_tmp, &fp).unwrap_err();
        assert!(
            matches!(&err, BackendError::Io(m) if m == "copy verification failed"),
            "{err:?}"
        );
        assert_clean_dir(&tmp.share());
    }

    #[test]
    fn share_temp_removed_when_verification_fails() {
        let tmp = Tmp::new();
        let local_tmp = tmp.local().join("src.tmp-data");
        fs::write(&local_tmp, b"data").unwrap();
        let shared = tmp.shared_book();
        let wrong = "0".repeat(64);
        // place_on_share (conflict copies)
        assert!(place_on_share(&local_tmp, &wrong, &shared, "stem").is_err());
        assert_clean_dir(&tmp.share());
        // shared helper used by copy_book_to_share
        let share_tmp = tmp.share().join(".x.move.tmp");
        let target = tmp.share().join("fin-app.db");
        assert!(copy_verify_rename(&local_tmp, &share_tmp, &target, &wrong).is_err());
        assert!(!share_tmp.exists());
        assert!(!target.exists());
        assert_clean_dir(&tmp.share());
    }

    #[test]
    fn conflict_copy_failure_after_temp_exists_removes_it() {
        let tmp = Tmp::new();
        let (shared, dir, _) = pulled(&tmp);
        fs::write(tmp.share().join("conflicts"), b"x").unwrap();
        fs::write(dir.join("conflicts"), b"x").unwrap();
        let err = save_conflict_copy(&working_copy_path(&dir), &shared, &dir, "pc", 1);
        assert!(err.is_err());
        assert!(!dir.join(".conflict.tmp").exists());
        assert_clean_dir(&tmp.share());
    }

    #[test]
    fn pull_removes_stale_dest_sidecars() {
        let tmp = Tmp::new();
        let (shared, dir, _) = pulled(&tmp);
        let working = working_copy_path(&dir);
        let wal = with_suffix(&working, "-wal");
        let aside = tmp.root.join("scratch").join("stale-wal");
        let conn = open_as_app(&working);
        conn.execute("INSERT INTO t (v) VALUES ('local')", [])
            .unwrap();
        fs::copy(&wal, &aside).unwrap();
        drop(conn);
        fs::copy(&aside, &wal).unwrap();
        pull_shared(&shared, &working, "lockid1234567890", 300).unwrap();
        assert!(!wal.exists(), "stale -wal must be removed");
        assert_eq!(rows_of(&working), vec!["a", "b"]);
        assert_clean_dir(&tmp.share());
    }

    #[test]
    fn pull_fails_when_a_stale_sidecar_cannot_be_removed() {
        let tmp = Tmp::new();
        let (shared, dir, _) = pulled(&tmp);
        let working = working_copy_path(&dir);
        let before = fs::read(&working).unwrap();
        // a directory squatting on the -wal name cannot be removed with remove_file
        fs::create_dir(with_suffix(&working, "-wal")).unwrap();
        let err = pull_shared(&shared, &working, "lockid1234567890", 300).unwrap_err();
        assert!(matches!(err, BackendError::Io(_)), "{err:?}");
        assert_eq!(fs::read(&working).unwrap(), before);
        assert!(!with_suffix(&working, ".pull.tmp").exists());
        assert_clean_dir(&tmp.share());
    }

    #[test]
    fn write_back_expected_some_and_shared_missing_is_conflict() {
        let tmp = Tmp::new();
        let (shared, dir, state) = pulled(&tmp);
        let conn = open_as_app(&working_copy_path(&dir));
        fs::remove_file(&shared).unwrap();
        let err = write_back(
            &conn,
            &dir,
            &shared,
            Some(&state.shared_fingerprint),
            "lockid1234567890",
            "pc",
            1,
            &|| Ok(()),
        )
        .unwrap_err();
        assert!(matches!(err, BackendError::SharedConflict(_)), "{err:?}");
        assert!(!shared.exists());
        assert_clean_dir(&tmp.share());
        assert!(!tmp.share().join("backups").exists());
    }

    #[test]
    fn write_back_other_io_error_propagates_as_io() {
        let tmp = Tmp::new();
        let (shared, dir, state) = pulled(&tmp);
        let conn = open_as_app(&working_copy_path(&dir));
        // the shared path exists but cannot be read as a file
        fs::remove_file(&shared).unwrap();
        fs::create_dir(&shared).unwrap();
        let err = write_back(
            &conn,
            &dir,
            &shared,
            Some(&state.shared_fingerprint),
            "lockid1234567890",
            "pc",
            1,
            &|| Ok(()),
        )
        .unwrap_err();
        assert!(matches!(err, BackendError::Io(_)), "{err:?}");
        assert!(!tmp.share().join("backups").exists());
        assert_clean_dir(&tmp.share());
    }

    #[test]
    fn copy_book_to_share_missing_target_dir_is_unreachable() {
        let tmp = Tmp::new();
        let book = tmp.local().join("fin-app.db");
        make_book(&book, &["m"]);
        let conn = open_as_app(&book);
        let missing = tmp.share().join("not-mounted").join("sub");
        let err = copy_book_to_share(&conn, &missing).unwrap_err();
        assert!(matches!(err, BackendError::ShareUnreachable(_)), "{err:?}");
        assert!(!tmp.share().join("not-mounted").exists());
        assert!(!tmp.local().join(".fin-app.move.tmp").exists());
        assert_clean_dir(&tmp.share());
    }

    #[test]
    fn corrupt_sync_state_is_moved_aside() {
        let tmp = Tmp::new();
        let dir = tmp.local().join("d");
        fs::create_dir_all(&dir).unwrap();
        assert_eq!(read_sync_state(&dir).unwrap(), None);
        fs::write(dir.join("sync-state.json"), b"{not json").unwrap();
        assert_eq!(read_sync_state(&dir).unwrap(), None);
        assert!(!dir.join("sync-state.json").exists());
        let bad: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.starts_with("sync-state.json.bad-"))
            .collect();
        assert_eq!(bad.len(), 1);
    }

    #[test]
    fn sync_state_roundtrip_leaves_no_temp() {
        let tmp = Tmp::new();
        let dir = tmp.local().join("d");
        let state = SyncState {
            version: SYNC_STATE_VERSION,
            shared_path: "/s/fin-app.db".into(),
            shared_fingerprint: Fingerprint {
                size: 1,
                mtime_unix_ms: 2,
                sha256: "a".repeat(64),
            },
            local_sha256: "b".repeat(64),
            last_sync_unix: 3,
            lock_id: "id".into(),
        };
        write_sync_state(&dir, &state).unwrap();
        assert_eq!(read_sync_state(&dir).unwrap(), Some(state));
        assert_no_tmp(&dir);
    }

    #[test]
    fn write_back_records_the_last_write_and_survives_a_record_failure() {
        let tmp = Tmp::new();
        let (shared, dir, state) = pulled(&tmp);
        let conn = open_as_app(&working_copy_path(&dir));
        conn.execute("INSERT INTO t (v) VALUES ('c')", []).unwrap();
        let s1 = write_back(
            &conn,
            &dir,
            &shared,
            Some(&state.shared_fingerprint),
            "lockid1234567890",
            "pc",
            200,
            &|| Ok(()),
        )
        .unwrap();
        let rec = read_last_write(&shared).expect("record written");
        assert_eq!(rec.fingerprint, s1.shared_fingerprint);
        assert_eq!(rec.computer, "pc");
        assert_eq!(rec.written_unix, 200);
        assert_eq!(rec.version, LAST_WRITE_VERSION);

        // Block the record's temp file: the write-back still succeeds and the
        // earlier record is gone.
        let tmp_record = with_suffix(&last_write_path(&shared), ".tmp");
        fs::create_dir(&tmp_record).unwrap();
        conn.execute("INSERT INTO t (v) VALUES ('d')", []).unwrap();
        let s2 = write_back(
            &conn,
            &dir,
            &shared,
            Some(&s1.shared_fingerprint),
            "lockid1234567890",
            "pc",
            300,
            &|| Ok(()),
        )
        .unwrap();
        assert_eq!(s2.last_sync_unix, 300);
        assert!(!last_write_path(&shared).exists());
        assert!(!replaced_outside_fin_app(&dir, &shared).unwrap());
    }
}
