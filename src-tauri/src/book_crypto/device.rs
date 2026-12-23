//! The device keychain store: the data key cached in the operating system's password store
//! so this computer can unlock without typing, and the optional convenience copy.
//!
//! Entries: `book-dek:<bookId>` (device cache) and `book-recovery:<bookId>` (convenience
//! copy). Each value is the 32 raw key bytes; a wrong-length value reads as absent and is
//! deleted.

use crate::outlook_store::{SecretStore, StoreError};

use super::{BookCryptoError, CryptoErrorKind, Dek};

fn device_key(book_id: &str) -> String {
    format!("book-dek:{book_id}")
}

fn convenience_key(book_id: &str) -> String {
    format!("book-recovery:{book_id}")
}

fn map_err(e: StoreError) -> BookCryptoError {
    match e {
        StoreError::NoStore => BookCryptoError::new(
            CryptoErrorKind::Keychain,
            if crate::snap::is_snap() {
                "the operating system password store is not available; to allow it, run: sudo snap connect fin-app:password-manager-service"
            } else {
                "the operating system password store is not available"
            },
        ),
        StoreError::Failed(m) => BookCryptoError::new(CryptoErrorKind::Keychain, m),
    }
}

fn put(store: &dyn SecretStore, key: &str, dek: &Dek) -> Result<(), BookCryptoError> {
    store.set(key, dek.expose()).map_err(map_err)
}

fn recall(store: &dyn SecretStore, key: &str) -> Result<Option<Dek>, BookCryptoError> {
    match store.get(key).map_err(map_err)? {
        None => Ok(None),
        Some(bytes) if bytes.len() == 32 => {
            let mut a = [0u8; 32];
            a.copy_from_slice(&bytes);
            Ok(Some(Dek::from_bytes(a)))
        }
        Some(_) => {
            store.delete(key).map_err(map_err)?;
            Ok(None)
        }
    }
}

fn drop_entry(store: &dyn SecretStore, key: &str) -> Result<(), BookCryptoError> {
    store.delete(key).map_err(map_err)
}

pub fn remember_device(
    store: &dyn SecretStore,
    book_id: &str,
    dek: &Dek,
) -> Result<(), BookCryptoError> {
    put(store, &device_key(book_id), dek)
}

pub fn recall_device(
    store: &dyn SecretStore,
    book_id: &str,
) -> Result<Option<Dek>, BookCryptoError> {
    recall(store, &device_key(book_id))
}

pub fn forget_device(store: &dyn SecretStore, book_id: &str) -> Result<(), BookCryptoError> {
    drop_entry(store, &device_key(book_id))
}

pub fn has_device(store: &dyn SecretStore, book_id: &str) -> Result<bool, BookCryptoError> {
    Ok(recall_device(store, book_id)?.is_some())
}

pub fn store_convenience(
    store: &dyn SecretStore,
    book_id: &str,
    dek: &Dek,
) -> Result<(), BookCryptoError> {
    put(store, &convenience_key(book_id), dek)
}

pub fn recall_convenience(
    store: &dyn SecretStore,
    book_id: &str,
) -> Result<Option<Dek>, BookCryptoError> {
    recall(store, &convenience_key(book_id))
}

pub fn forget_convenience(store: &dyn SecretStore, book_id: &str) -> Result<(), BookCryptoError> {
    drop_entry(store, &convenience_key(book_id))
}

pub fn has_convenience(store: &dyn SecretStore, book_id: &str) -> Result<bool, BookCryptoError> {
    Ok(recall_convenience(store, book_id)?.is_some())
}

/// In-memory password store for tests of every task.
#[cfg(test)]
#[derive(Default)]
pub(crate) struct MemorySecretStore {
    map: std::sync::Mutex<std::collections::HashMap<String, Vec<u8>>>,
    /// When set, every call fails with `NoStore`.
    pub(crate) unavailable: std::sync::atomic::AtomicBool,
}

#[cfg(test)]
impl MemorySecretStore {
    fn check(&self) -> Result<(), StoreError> {
        if self.unavailable.load(std::sync::atomic::Ordering::SeqCst) {
            Err(StoreError::NoStore)
        } else {
            Ok(())
        }
    }

    pub(crate) fn raw_set(&self, key: &str, value: &[u8]) {
        self.map
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(key.to_string(), value.to_vec());
    }

    pub(crate) fn contains(&self, key: &str) -> bool {
        self.map
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains_key(key)
    }
}

#[cfg(test)]
impl SecretStore for MemorySecretStore {
    fn get(&self, key: &str) -> Result<Option<Vec<u8>>, StoreError> {
        self.check()?;
        Ok(self
            .map
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(key)
            .cloned())
    }

    fn set(&self, key: &str, value: &[u8]) -> Result<(), StoreError> {
        self.check()?;
        self.raw_set(key, value);
        Ok(())
    }

    fn delete(&self, key: &str) -> Result<(), StoreError> {
        self.check()?;
        self.map
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(key);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn device_and_convenience_round_trip_independently() {
        let store = MemorySecretStore::default();
        let dek = Dek::from_bytes([5u8; 32]);
        assert!(!has_device(&store, "b1").unwrap());
        remember_device(&store, "b1", &dek).unwrap();
        assert!(has_device(&store, "b1").unwrap());
        assert!(!has_convenience(&store, "b1").unwrap());
        assert!(store.contains("book-dek:b1"));
        assert_eq!(
            recall_device(&store, "b1").unwrap().unwrap().expose(),
            dek.expose()
        );
        store_convenience(&store, "b1", &dek).unwrap();
        assert!(store.contains("book-recovery:b1"));
        assert_eq!(
            recall_convenience(&store, "b1").unwrap().unwrap().expose(),
            dek.expose()
        );
        forget_device(&store, "b1").unwrap();
        assert!(recall_device(&store, "b1").unwrap().is_none());
        assert!(has_convenience(&store, "b1").unwrap());
        forget_convenience(&store, "b1").unwrap();
        assert!(!has_convenience(&store, "b1").unwrap());
        // other book unaffected
        remember_device(&store, "b2", &dek).unwrap();
        assert!(!has_device(&store, "b1").unwrap());
        assert!(has_device(&store, "b2").unwrap());
    }

    #[test]
    fn wrong_length_entry_reads_absent_and_is_deleted() {
        let store = MemorySecretStore::default();
        store.raw_set("book-dek:b1", b"short");
        store.raw_set("book-recovery:b1", &[0u8; 33]);
        assert!(recall_device(&store, "b1").unwrap().is_none());
        assert!(!store.contains("book-dek:b1"));
        assert!(!has_convenience(&store, "b1").unwrap());
        assert!(!store.contains("book-recovery:b1"));
    }

    #[test]
    fn keychain_errors_map_to_keychain_kind() {
        let store = MemorySecretStore::default();
        store
            .unavailable
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let dek = Dek::from_bytes([1u8; 32]);
        assert_eq!(
            remember_device(&store, "b", &dek).unwrap_err().kind,
            CryptoErrorKind::Keychain
        );
        assert_eq!(
            recall_device(&store, "b").unwrap_err().kind,
            CryptoErrorKind::Keychain
        );
        assert_eq!(
            forget_convenience(&store, "b").unwrap_err().kind,
            CryptoErrorKind::Keychain
        );
    }
}
