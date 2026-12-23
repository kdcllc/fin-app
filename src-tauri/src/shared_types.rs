//! Frozen contract types for shared books (a book on a network share worked on
//! as a local copy, guarded by a lock file). Tasks 02-08 build against these.

use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Heartbeat refresh cadence (seconds).
pub const HEARTBEAT_INTERVAL_SECS: u64 = 60;
/// A lock whose heartbeat is older than this is stale (seconds).
pub const STALE_AFTER_SECS: u64 = 600;
/// Minimum seconds between automatic write-backs when dirty.
pub const WRITE_BACK_INTERVAL_SECS: u64 = 300;
/// Number of write-back safety copies kept on the share.
pub const WRITE_BACK_SAFETY_RETENTION: u32 = 5;
/// Version of the lock-file JSON.
pub const LOCK_FILE_VERSION: u32 = 1;
/// Version of the `sync-state.json` file.
pub const SYNC_STATE_VERSION: u32 = 1;
/// Version of the `fin-app.db.lastwrite.json` record on the share.
pub const LAST_WRITE_VERSION: u32 = 1;
/// Oldest fin-app that can open an encrypted book. Raise it only when the
/// encrypted format changes.
pub(crate) const ENCRYPTED_BOOK_MIN_APP_VERSION: &str = "0.37.0";

/// The lock-file JSON (`fin-app.db.lock`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LockInfo {
    pub version: u32,
    /// 32 lowercase hex characters.
    pub lock_id: String,
    pub computer: String,
    pub user: String,
    pub app_version: String,
    pub pid: u32,
    pub opened_at_unix: u64,
    pub heartbeat_at_unix: u64,
}

/// Who this app process is, for lock purposes. Not serialized.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LockIdentity {
    pub lock_id: String,
    pub computer: String,
    pub user: String,
    pub app_version: String,
    pub pid: u32,
}

fn first_line_of_hostname_file() -> Option<String> {
    let text = std::fs::read_to_string("/etc/hostname").ok()?;
    let line = text.lines().next()?.trim().to_string();
    (!line.is_empty()).then_some(line)
}

fn hostname_command() -> Option<String> {
    let output = std::process::Command::new("hostname").output().ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    (!text.is_empty()).then_some(text)
}

fn non_empty_env(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

impl LockIdentity {
    /// Identity of this process: computer name, user, pid and a fresh lock id.
    pub fn current(app_version: &str, seed_path: &Path) -> LockIdentity {
        let computer = non_empty_env("COMPUTERNAME")
            .or_else(|| non_empty_env("HOSTNAME"))
            .or_else(first_line_of_hostname_file)
            .or_else(hostname_command)
            .unwrap_or_else(|| "unknown-computer".to_string());
        let user = non_empty_env("USERNAME")
            .or_else(|| non_empty_env("USER"))
            .unwrap_or_else(|| "unknown-user".to_string());
        let pid = std::process::id();
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let mut hasher = Sha256::new();
        hasher.update(pid.to_string().as_bytes());
        hasher.update(nanos.to_string().as_bytes());
        hasher.update(computer.as_bytes());
        hasher.update(seed_path.display().to_string().as_bytes());
        let hex: String = hasher
            .finalize()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        LockIdentity {
            lock_id: hex[..32].to_string(),
            computer,
            user,
            app_version: app_version.to_string(),
            pid,
        }
    }
}

/// Size + content hash (+ informational mtime) of a file.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Fingerprint {
    pub size: u64,
    pub mtime_unix_ms: u64,
    /// 64 lowercase hex characters.
    pub sha256: String,
}

impl Fingerprint {
    /// Conflict equality: `size` + `sha256`; `mtime` is informational.
    pub fn same_content(&self, other: &Fingerprint) -> bool {
        self.size == other.size && self.sha256 == other.sha256
    }
}

/// The `sync-state.json` file.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncState {
    pub version: u32,
    pub shared_path: String,
    pub shared_fingerprint: Fingerprint,
    pub local_sha256: String,
    pub last_sync_unix: u64,
    pub lock_id: String,
}

/// The `fin-app.db.lastwrite.json` record on the share: what the last
/// fin-app write-back left there.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LastWriteRecord {
    pub version: u32,
    pub fingerprint: Fingerprint,
    pub computer: String,
    pub written_unix: u64,
    /// The shared file is an encrypted book (older records: false).
    #[serde(default)]
    pub encrypted: bool,
    /// Oldest fin-app version that can open the book (set for encrypted books).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_app_version: Option<String>,
}

/// State of the local working copy relative to the last sync.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum LocalCopyState {
    /// No working copy or sync-state for this share.
    None,
    Clean,
    #[serde(rename_all = "camelCase")]
    Unsaved {
        shared_unchanged: bool,
        local_modified_unix: u64,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedProbe {
    pub shared_path: String,
    pub reachable: bool,
    pub exists: bool,
    pub lock: Option<LockInfo>,
    pub lock_stale: bool,
    pub lock_is_own_computer: bool,
    pub local: LocalCopyState,
    pub has_local_copy: bool,
    /// This app process already has this shared book open (page reload).
    pub open_here: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OpenIntent {
    Write,
    TakeOver,
    ReadOnly,
    LocalCopyReadOnly,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecoveryChoice {
    WriteBackLocal,
    DiscardLocal,
    KeepLocal,
    KeepShared,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SharedState {
    Saved,
    Unsaved,
    ReadOnly,
    LockLost,
    ShareUnreachable,
    Conflict,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BookModeName {
    Local,
    Shared,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedBookStatus {
    pub mode: BookModeName,
    pub shared_path: Option<String>,
    pub local_path: Option<String>,
    /// `None` in local mode.
    pub state: Option<SharedState>,
    pub last_write_back_unix: Option<u64>,
    pub read_only_reason: Option<String>,
    pub lock_holder: Option<LockInfo>,
    pub last_error: Option<String>,
    pub conflict_copy_path: Option<String>,
    /// `unsaved_changes`, `shared_replaced`, or `None` when no copy was made.
    pub conflict_copy_reason: Option<String>,
}

impl SharedBookStatus {
    /// The local-mode status: every option `None`.
    pub fn local() -> SharedBookStatus {
        SharedBookStatus {
            mode: BookModeName::Local,
            shared_path: None,
            local_path: None,
            state: None,
            last_write_back_unix: None,
            read_only_reason: None,
            lock_holder: None,
            last_error: None,
            conflict_copy_path: None,
            conflict_copy_reason: None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedOpenResult {
    pub local_path: String,
    pub status: SharedBookStatus,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BookKind {
    Local,
    Shared { shared_path: PathBuf },
}

#[derive(Clone, Debug)]
pub struct BookOptions {
    pub kind: BookKind,
    /// `Some(reason)` opens the book read-only.
    pub read_only: Option<String>,
    /// `None` = `backups/` next to the opened file.
    pub backups_dir: Option<PathBuf>,
}

impl Default for BookOptions {
    fn default() -> Self {
        BookOptions {
            kind: BookKind::Local,
            read_only: None,
            backups_dir: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::de::DeserializeOwned;

    fn roundtrip<T: Serialize + DeserializeOwned + PartialEq + std::fmt::Debug>(
        value: &T,
        literal: &str,
    ) {
        let expected: serde_json::Value = serde_json::from_str(literal).unwrap();
        assert_eq!(serde_json::to_value(value).unwrap(), expected);
        let back: T = serde_json::from_str(literal).unwrap();
        assert_eq!(&back, value);
    }

    fn lock() -> LockInfo {
        LockInfo {
            version: 1,
            lock_id: "0123456789abcdef0123456789abcdef".into(),
            computer: "OFFICE-PC".into(),
            user: "ana".into(),
            app_version: "0.4.0".into(),
            pid: 42,
            opened_at_unix: 100,
            heartbeat_at_unix: 160,
        }
    }

    const LOCK_JSON: &str = r#"{"version":1,"lockId":"0123456789abcdef0123456789abcdef","computer":"OFFICE-PC","user":"ana","appVersion":"0.4.0","pid":42,"openedAtUnix":100,"heartbeatAtUnix":160}"#;

    fn fp() -> Fingerprint {
        Fingerprint {
            size: 10,
            mtime_unix_ms: 20,
            sha256: "a".repeat(64),
        }
    }

    fn fp_json() -> String {
        format!(
            r#"{{"size":10,"mtimeUnixMs":20,"sha256":"{}"}}"#,
            "a".repeat(64)
        )
    }

    #[test]
    fn constants_match_contract() {
        assert_eq!(HEARTBEAT_INTERVAL_SECS, 60);
        assert_eq!(STALE_AFTER_SECS, 600);
        assert_eq!(WRITE_BACK_INTERVAL_SECS, 300);
        assert_eq!(WRITE_BACK_SAFETY_RETENTION, 5);
        assert_eq!(LOCK_FILE_VERSION, 1);
        assert_eq!(SYNC_STATE_VERSION, 1);
    }

    #[test]
    fn lock_info_roundtrip() {
        roundtrip(&lock(), LOCK_JSON);
    }

    #[test]
    fn fingerprint_roundtrip_and_same_content_ignores_mtime() {
        roundtrip(&fp(), &fp_json());
        let mut other = fp();
        other.mtime_unix_ms = 999;
        assert!(fp().same_content(&other));
        other.size = 11;
        assert!(!fp().same_content(&other));
        let mut other = fp();
        other.sha256 = "b".repeat(64);
        assert!(!fp().same_content(&other));
    }

    #[test]
    fn sync_state_roundtrip() {
        let state = SyncState {
            version: 1,
            shared_path: "/s/fin-app.db".into(),
            shared_fingerprint: fp(),
            local_sha256: "c".repeat(64),
            last_sync_unix: 7,
            lock_id: "id".into(),
        };
        let literal = format!(
            r#"{{"version":1,"sharedPath":"/s/fin-app.db","sharedFingerprint":{},"localSha256":"{}","lastSyncUnix":7,"lockId":"id"}}"#,
            fp_json(),
            "c".repeat(64)
        );
        roundtrip(&state, &literal);
    }

    #[test]
    fn local_copy_state_roundtrip() {
        roundtrip(&LocalCopyState::None, r#"{"kind":"none"}"#);
        roundtrip(&LocalCopyState::Clean, r#"{"kind":"clean"}"#);
        roundtrip(
            &LocalCopyState::Unsaved {
                shared_unchanged: true,
                local_modified_unix: 5,
            },
            r#"{"kind":"unsaved","sharedUnchanged":true,"localModifiedUnix":5}"#,
        );
    }

    #[test]
    fn shared_probe_roundtrip() {
        let probe = SharedProbe {
            shared_path: "/s/fin-app.db".into(),
            reachable: true,
            exists: true,
            lock: Some(lock()),
            lock_stale: false,
            lock_is_own_computer: true,
            local: LocalCopyState::Clean,
            has_local_copy: true,
            open_here: false,
        };
        let literal = format!(
            r#"{{"sharedPath":"/s/fin-app.db","reachable":true,"exists":true,"lock":{LOCK_JSON},"lockStale":false,"lockIsOwnComputer":true,"local":{{"kind":"clean"}},"hasLocalCopy":true,"openHere":false}}"#
        );
        roundtrip(&probe, &literal);
    }

    #[test]
    fn intent_and_recovery_spellings() {
        for (v, s) in [
            (OpenIntent::Write, "write"),
            (OpenIntent::TakeOver, "take_over"),
            (OpenIntent::ReadOnly, "read_only"),
            (OpenIntent::LocalCopyReadOnly, "local_copy_read_only"),
        ] {
            roundtrip(&v, &format!("\"{s}\""));
        }
        for (v, s) in [
            (RecoveryChoice::WriteBackLocal, "write_back_local"),
            (RecoveryChoice::DiscardLocal, "discard_local"),
            (RecoveryChoice::KeepLocal, "keep_local"),
            (RecoveryChoice::KeepShared, "keep_shared"),
        ] {
            roundtrip(&v, &format!("\"{s}\""));
        }
    }

    #[test]
    fn shared_state_and_mode_spellings() {
        for (v, s) in [
            (SharedState::Saved, "saved"),
            (SharedState::Unsaved, "unsaved"),
            (SharedState::ReadOnly, "read_only"),
            (SharedState::LockLost, "lock_lost"),
            (SharedState::ShareUnreachable, "share_unreachable"),
            (SharedState::Conflict, "conflict"),
        ] {
            roundtrip(&v, &format!("\"{s}\""));
        }
        roundtrip(&BookModeName::Local, "\"local\"");
        roundtrip(&BookModeName::Shared, "\"shared\"");
    }

    #[test]
    fn status_and_open_result_roundtrip() {
        let local = SharedBookStatus::local();
        roundtrip(
            &local,
            r#"{"mode":"local","sharedPath":null,"localPath":null,"state":null,"lastWriteBackUnix":null,"readOnlyReason":null,"lockHolder":null,"lastError":null,"conflictCopyPath":null,"conflictCopyReason":null}"#,
        );
        let status = SharedBookStatus {
            mode: BookModeName::Shared,
            shared_path: Some("/s/fin-app.db".into()),
            local_path: Some("/l/fin-app.db".into()),
            state: Some(SharedState::ShareUnreachable),
            last_write_back_unix: Some(9),
            read_only_reason: Some("why".into()),
            lock_holder: Some(lock()),
            last_error: Some("e".into()),
            conflict_copy_path: Some("/c.db".into()),
            conflict_copy_reason: Some("shared_replaced".into()),
        };
        let status_json = format!(
            r#"{{"mode":"shared","sharedPath":"/s/fin-app.db","localPath":"/l/fin-app.db","state":"share_unreachable","lastWriteBackUnix":9,"readOnlyReason":"why","lockHolder":{LOCK_JSON},"lastError":"e","conflictCopyPath":"/c.db","conflictCopyReason":"shared_replaced"}}"#
        );
        roundtrip(&status, &status_json);
        let result = SharedOpenResult {
            local_path: "/l/fin-app.db".into(),
            status,
        };
        roundtrip(
            &result,
            &format!(r#"{{"localPath":"/l/fin-app.db","status":{status_json}}}"#),
        );
    }

    #[test]
    fn book_options_default_is_local() {
        let opts = BookOptions::default();
        assert_eq!(opts.kind, BookKind::Local);
        assert!(opts.read_only.is_none());
        assert!(opts.backups_dir.is_none());
    }

    #[test]
    fn lock_identity_current_is_well_formed() {
        let me = LockIdentity::current("0.4.0", Path::new("/s/fin-app.db"));
        assert_eq!(me.lock_id.len(), 32);
        assert!(me
            .lock_id
            .chars()
            .all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c)));
        assert!(!me.computer.is_empty());
        assert!(!me.user.is_empty());
        assert_eq!(me.app_version, "0.4.0");
        assert_eq!(me.pid, std::process::id());
    }
}
