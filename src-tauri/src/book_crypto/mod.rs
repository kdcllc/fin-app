//! Encryption of the book at rest: key material, SQLCipher helpers, the device keychain
//! store and the frozen command surface other tasks build against.
//!
//! Secrets never appear in `Debug`, errors, logs or files other than the key header.

// Scaffold: items are consumed by the lifecycle, session and UI tasks that follow.
#![allow(dead_code)]

pub mod device;
pub mod keys;
pub mod lifecycle;
pub mod session;
pub mod sqlcipher;

#[cfg(test)]
mod integration_tests;
#[cfg(test)]
mod spike_tests;

use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use secrecy::{ExposeSecret, SecretBox};
use serde::{Deserialize, Serialize, Serializer};
use zeroize::Zeroize;

/// Event name emitted when the book locks.
pub const LOCKED_EVENT: &str = "security://locked";

// ---------------------------------------------------------------------------
// Data key
// ---------------------------------------------------------------------------

/// The 32-byte data-encryption key of a book. Not `Clone`; zeroized on drop.
pub struct Dek(SecretBox<[u8; 32]>);

impl Dek {
    /// A fresh random key.
    pub fn generate() -> Result<Self, BookCryptoError> {
        let mut bytes = [0u8; 32];
        getrandom::fill(&mut bytes)
            .map_err(|_| BookCryptoError::new(CryptoErrorKind::Io, "no secure random source"))?;
        Ok(Self::from_bytes(bytes))
    }

    /// Wrap raw key bytes (the input array is wiped).
    pub fn from_bytes(mut bytes: [u8; 32]) -> Self {
        let secret = SecretBox::init_with_mut(|b: &mut [u8; 32]| b.copy_from_slice(&bytes));
        bytes.zeroize();
        Self(secret)
    }

    /// The raw key bytes. Keep the borrow short.
    pub fn expose(&self) -> &[u8; 32] {
        self.0.expose_secret()
    }
}

impl fmt::Debug for Dek {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Dek(<redacted>)")
    }
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/// The error kinds `security_*` commands report (serialized snake_case).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CryptoErrorKind {
    WrongSecret,
    BookLocked,
    HeaderMissing,
    HeaderInvalid,
    NotEncrypted,
    AlreadyEncrypted,
    WeakPassphrase,
    RecoveryConfirmMismatch,
    OtherComputerNotConfirmed,
    SetupExpired,
    NotUnlocked,
    ReadOnly,
    Keychain,
    Io,
    Sql,
    MigrationFailed,
    AppTooOld,
    NotImplemented,
}

/// An error of the encryption module: `{ "kind": "<snake_case>", "message": "<text>" }`.
/// The message never holds a secret or financial data.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct BookCryptoError {
    pub kind: CryptoErrorKind,
    pub message: String,
}

impl BookCryptoError {
    pub fn new(kind: CryptoErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }

    pub fn wrong_secret() -> Self {
        Self::new(
            CryptoErrorKind::WrongSecret,
            "the passphrase or key is wrong",
        )
    }

    pub fn not_implemented(what: &str) -> Self {
        Self::new(
            CryptoErrorKind::NotImplemented,
            format!("{what} is not implemented yet"),
        )
    }

    pub fn header_invalid(message: impl Into<String>) -> Self {
        Self::new(CryptoErrorKind::HeaderInvalid, message)
    }
}

impl fmt::Display for BookCryptoError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for BookCryptoError {}

impl Serialize for BookCryptoError {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeStruct;
        let mut st = serializer.serialize_struct("BookCryptoError", 2)?;
        st.serialize_field("kind", &self.kind)?;
        st.serialize_field("message", &self.message)?;
        st.end()
    }
}

impl From<rusqlite::Error> for BookCryptoError {
    fn from(e: rusqlite::Error) -> Self {
        Self::new(CryptoErrorKind::Sql, e.to_string())
    }
}

impl From<std::io::Error> for BookCryptoError {
    fn from(e: std::io::Error) -> Self {
        Self::new(CryptoErrorKind::Io, e.to_string())
    }
}

impl From<crate::db::BackendError> for BookCryptoError {
    fn from(e: crate::db::BackendError) -> Self {
        use crate::db::BackendError as B;
        let kind = match &e {
            B::BookLocked => CryptoErrorKind::BookLocked,
            B::AppTooOld(_) => CryptoErrorKind::AppTooOld,
            B::ReadOnlyBook(_) => CryptoErrorKind::ReadOnly,
            B::Io(_) => CryptoErrorKind::Io,
            _ => CryptoErrorKind::Sql,
        };
        Self::new(kind, e.to_string())
    }
}

// ---------------------------------------------------------------------------
// Managed state
// ---------------------------------------------------------------------------

/// The key of the unlocked book, held in memory only.
pub struct UnlockedKey {
    pub book_id: String,
    pub book_path: PathBuf,
    pub dek: Dek,
}

impl fmt::Debug for UnlockedKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("UnlockedKey")
            .field("book_id", &self.book_id)
            .field("book_path", &self.book_path)
            .field("dek", &"<redacted>")
            .finish()
    }
}

/// Tauri managed state: the key of the unlocked book, if any.
#[derive(Default)]
pub struct BookKeyState(Mutex<Option<UnlockedKey>>);

impl BookKeyState {
    fn guard(&self) -> MutexGuard<'_, Option<UnlockedKey>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Hold `key`, replacing (and wiping) any earlier one.
    pub fn set(&self, key: UnlockedKey) {
        *self.guard() = Some(key);
    }

    /// Drop (and wipe) the held key.
    pub fn clear(&self) {
        *self.guard() = None;
    }

    pub fn is_unlocked(&self) -> bool {
        self.guard().is_some()
    }

    /// Run `f` with the held key when it belongs to the book at `path`.
    pub fn with_key_for<R>(&self, path: &Path, f: impl FnOnce(&UnlockedKey) -> R) -> Option<R> {
        self.guard().as_ref().filter(|k| k.book_path == path).map(f)
    }

    /// Run `f` with the held key whatever book it belongs to.
    pub fn with_key<R>(&self, f: impl FnOnce(&UnlockedKey) -> R) -> Option<R> {
        self.guard().as_ref().map(f)
    }
}

// ---------------------------------------------------------------------------
// DTOs
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecurityStatus {
    pub encrypted: bool,
    pub header_found: bool,
    pub book_id: Option<String>,
    pub unlocked: bool,
    pub device_remembered: bool,
    pub convenience_copy: bool,
    pub convenience_enabled: bool,
    pub idle_minutes: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PassphraseCheck {
    pub acceptable: bool,
    pub score: u8,
    pub feedback: Option<String>,
}

/// The recovery key is shown once; `Debug` hides it.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupPrepared {
    pub setup_id: String,
    pub book_id: String,
    /// 7 groups of 4 characters joined by `-`.
    pub recovery_key: String,
    /// Two distinct group indexes, each in `0..=6`.
    pub confirm_indexes: [u8; 2],
    pub created_unix: u64,
}

impl fmt::Debug for SetupPrepared {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SetupPrepared")
            .field("setup_id", &self.setup_id)
            .field("book_id", &self.book_id)
            .field("recovery_key", &"<redacted>")
            .field("confirm_indexes", &self.confirm_indexes)
            .field("created_unix", &self.created_unix)
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnableOptions {
    pub remember_device: bool,
    pub convenience_copy: bool,
    pub other_computer_confirmed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnableResult {
    pub book_id: String,
    pub plaintext_kept_at: String,
    pub device_remembered: bool,
    pub convenience_stored: bool,
}

/// How the user unlocks. The secret is wiped by the caller where it can be.
#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum UnlockMethod {
    Passphrase { secret: String },
    Recovery { secret: String },
    Convenience,
}

impl fmt::Debug for UnlockMethod {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Passphrase { .. } => f.write_str("UnlockMethod::Passphrase(<redacted>)"),
            Self::Recovery { .. } => f.write_str("UnlockMethod::Recovery(<redacted>)"),
            Self::Convenience => f.write_str("UnlockMethod::Convenience"),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnlockResult {
    pub book_id: String,
    pub must_set_new_passphrase: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LockReason {
    Idle,
    OsLock,
    Sleep,
    Manual,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LockedEvent {
    pub reason: LockReason,
}

/// A fresh empty folder under the system temp dir (tests only; callers may leave it).
#[cfg(test)]
pub(crate) fn test_dir(tag: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!(
        "fin-app-{tag}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&d).expect("test dir");
    d
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dek_and_unlocked_key_debug_redact() {
        let dek = Dek::from_bytes([7u8; 32]);
        assert_eq!(format!("{dek:?}"), "Dek(<redacted>)");
        let key = UnlockedKey {
            book_id: "b".into(),
            book_path: PathBuf::from("/x/fin-app.db"),
            dek,
        };
        let text = format!("{key:?}");
        assert!(text.contains("<redacted>"));
        assert!(!text.contains("07"));
    }

    #[test]
    fn dek_generate_is_random_and_32_bytes() {
        let a = Dek::generate().unwrap();
        let b = Dek::generate().unwrap();
        assert_ne!(a.expose(), b.expose());
        assert_eq!(a.expose().len(), 32);
    }

    #[test]
    fn error_serializes_as_kind_and_message() {
        let e = BookCryptoError::new(CryptoErrorKind::ReadOnly, "nope");
        let v = serde_json::to_value(&e).unwrap();
        assert_eq!(v, serde_json::json!({"kind":"read_only","message":"nope"}));
        let all = [
            (CryptoErrorKind::WrongSecret, "wrong_secret"),
            (CryptoErrorKind::BookLocked, "book_locked"),
            (CryptoErrorKind::HeaderMissing, "header_missing"),
            (CryptoErrorKind::HeaderInvalid, "header_invalid"),
            (CryptoErrorKind::NotEncrypted, "not_encrypted"),
            (CryptoErrorKind::AlreadyEncrypted, "already_encrypted"),
            (CryptoErrorKind::WeakPassphrase, "weak_passphrase"),
            (
                CryptoErrorKind::RecoveryConfirmMismatch,
                "recovery_confirm_mismatch",
            ),
            (
                CryptoErrorKind::OtherComputerNotConfirmed,
                "other_computer_not_confirmed",
            ),
            (CryptoErrorKind::SetupExpired, "setup_expired"),
            (CryptoErrorKind::NotUnlocked, "not_unlocked"),
            (CryptoErrorKind::ReadOnly, "read_only"),
            (CryptoErrorKind::Keychain, "keychain"),
            (CryptoErrorKind::Io, "io"),
            (CryptoErrorKind::Sql, "sql"),
            (CryptoErrorKind::MigrationFailed, "migration_failed"),
            (CryptoErrorKind::AppTooOld, "app_too_old"),
            (CryptoErrorKind::NotImplemented, "not_implemented"),
        ];
        for (kind, text) in all {
            assert_eq!(serde_json::to_value(kind).unwrap(), serde_json::json!(text));
        }
    }

    #[test]
    fn conversions_map_kinds() {
        let io: BookCryptoError = std::io::Error::other("x").into();
        assert_eq!(io.kind, CryptoErrorKind::Io);
        let sql: BookCryptoError = rusqlite::Error::InvalidQuery.into();
        assert_eq!(sql.kind, CryptoErrorKind::Sql);
        let locked: BookCryptoError = crate::db::BackendError::BookLocked.into();
        assert_eq!(locked.kind, CryptoErrorKind::BookLocked);
    }

    #[test]
    fn key_state_set_clear_and_path_match() {
        let state = BookKeyState::default();
        assert!(!state.is_unlocked());
        state.set(UnlockedKey {
            book_id: "id".into(),
            book_path: PathBuf::from("/a/fin-app.db"),
            dek: Dek::from_bytes([1u8; 32]),
        });
        assert!(state.is_unlocked());
        let hit = state.with_key_for(Path::new("/a/fin-app.db"), |k| k.book_id.clone());
        assert_eq!(hit.as_deref(), Some("id"));
        assert!(state
            .with_key_for(Path::new("/b/fin-app.db"), |_| ())
            .is_none());
        state.clear();
        assert!(!state.is_unlocked());
    }

    #[test]
    fn dtos_use_camel_case_and_tagged_unlock_method() {
        let v = serde_json::to_value(UnlockResult {
            book_id: "b".into(),
            must_set_new_passphrase: true,
        })
        .unwrap();
        assert_eq!(
            v,
            serde_json::json!({"bookId":"b","mustSetNewPassphrase":true})
        );
        let m: UnlockMethod =
            serde_json::from_str(r#"{"kind":"passphrase","secret":"s"}"#).unwrap();
        assert!(matches!(m, UnlockMethod::Passphrase { .. }));
        let c: UnlockMethod = serde_json::from_str(r#"{"kind":"convenience"}"#).unwrap();
        assert!(matches!(c, UnlockMethod::Convenience));
        assert_eq!(
            serde_json::to_value(LockReason::OsLock).unwrap(),
            serde_json::json!("os_lock")
        );
        assert_eq!(LOCKED_EVENT, "security://locked");
        let dbg = format!(
            "{:?}",
            UnlockMethod::Passphrase {
                secret: "hunter".into()
            }
        );
        assert!(!dbg.contains("hunter"));
    }
}
