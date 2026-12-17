//! Password-store access for the Outlook sign-in.
//!
//! Only the refresh token is stored. Windows limits one entry to 2560 bytes and Microsoft
//! tokens can be longer, so a token is split over several entries. A small head entry
//! (`<id>`) names the generation, the number of parts and a checksum; it is written last,
//! so a crash halfway leaves the previous token readable and never a joined wrong one.
//! Parts of the two generations (`a`, `b`) use different keys and alternate on each save.

use keyring::Entry;
use sha2::{Digest, Sha256};

/// Service name of every entry.
pub const SERVICE: &str = "fin-app";
/// Largest value of one entry, in bytes.
pub const MAX_ENTRY_BYTES: usize = 2560;

/// Why the password store could not be used.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StoreError {
    /// No password store (Linux without Secret Service, or it is locked).
    NoStore,
    /// Anything else; the text is plain and holds no secret.
    Failed(String),
}

/// Raw access to named secrets. `get` of a missing key is `Ok(None)`; `delete` of a missing
/// key is `Ok(())`.
pub trait SecretStore: Send + Sync {
    fn get(&self, key: &str) -> Result<Option<Vec<u8>>, StoreError>;
    fn set(&self, key: &str, value: &[u8]) -> Result<(), StoreError>;
    fn delete(&self, key: &str) -> Result<(), StoreError>;
}

/// The operating system's password store.
pub struct KeyringStore;

fn map_keyring(e: keyring::Error) -> StoreError {
    use keyring::Error as E;
    match e {
        E::NoDefaultStore | E::NoStorageAccess(_) | E::PlatformFailure(_) => StoreError::NoStore,
        E::TooLong(_, _) => StoreError::Failed("a stored value is too long".into()),
        _ => StoreError::Failed("the password store gave an unexpected answer".into()),
    }
}

impl SecretStore for KeyringStore {
    fn get(&self, key: &str) -> Result<Option<Vec<u8>>, StoreError> {
        let entry = Entry::new(SERVICE, key).map_err(map_keyring)?;
        match entry.get_secret() {
            Ok(v) => Ok(Some(v)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(map_keyring(e)),
        }
    }

    fn set(&self, key: &str, value: &[u8]) -> Result<(), StoreError> {
        Entry::new(SERVICE, key)
            .map_err(map_keyring)?
            .set_secret(value)
            .map_err(map_keyring)
    }

    fn delete(&self, key: &str) -> Result<(), StoreError> {
        match Entry::new(SERVICE, key)
            .map_err(map_keyring)?
            .delete_credential()
        {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(map_keyring(e)),
        }
    }
}

/// Whether a connection id has the shape the app makes: 8 to 64 of `[A-Za-z0-9_-]`.
pub fn valid_connection_id(id: &str) -> bool {
    (8..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn part_key(id: &str, generation: char, n: usize) -> String {
    format!("{id}.{generation}.{n}")
}

fn checksum(token: &[u8]) -> String {
    let digest = Sha256::digest(token);
    digest[..8].iter().map(|b| format!("{b:02x}")).collect()
}

struct Head {
    generation: char,
    parts: usize,
    len: usize,
    sum: String,
}

fn encode_head(h: &Head) -> String {
    format!("v1:{}:{}:{}:{}", h.generation, h.parts, h.len, h.sum)
}

fn decode_head(bytes: &[u8]) -> Option<Head> {
    let text = std::str::from_utf8(bytes).ok()?;
    let mut it = text.split(':');
    if it.next()? != "v1" {
        return None;
    }
    let generation = it
        .next()?
        .chars()
        .next()
        .filter(|c| matches!(c, 'a' | 'b'))?;
    let parts = it.next()?.parse().ok()?;
    let len = it.next()?.parse().ok()?;
    let sum = it.next()?.to_string();
    if it.next().is_some() {
        return None;
    }
    Some(Head {
        generation,
        parts,
        len,
        sum,
    })
}

/// Remove every part of one generation, stopping at the first missing one.
fn clear_generation(store: &dyn SecretStore, id: &str, generation: char) -> Result<(), StoreError> {
    let mut n = 0;
    while store.get(&part_key(id, generation, n))?.is_some() {
        store.delete(&part_key(id, generation, n))?;
        n += 1;
    }
    Ok(())
}

/// Store (or replace) the refresh token of one connection.
pub fn save_token(store: &dyn SecretStore, id: &str, token: &str) -> Result<(), StoreError> {
    let old = store.get(id)?.and_then(|b| decode_head(&b));
    let generation = match &old {
        Some(h) if h.generation == 'a' => 'b',
        _ => 'a',
    };
    // Leftovers of an earlier crash in the generation about to be used.
    clear_generation(store, id, generation)?;
    let bytes = token.as_bytes();
    let chunks: Vec<&[u8]> = bytes.chunks(MAX_ENTRY_BYTES).collect();
    for (n, chunk) in chunks.iter().enumerate() {
        store.set(&part_key(id, generation, n), chunk)?;
    }
    let head = Head {
        generation,
        parts: chunks.len(),
        len: bytes.len(),
        sum: checksum(bytes),
    };
    // The head is the switch: until it is written the old token is still the stored one.
    store.set(id, encode_head(&head).as_bytes())?;
    if let Some(old) = old {
        clear_generation(store, id, old.generation)?;
    }
    Ok(())
}

/// The stored refresh token; `None` when absent or when the stored parts do not add up.
pub fn load_token(store: &dyn SecretStore, id: &str) -> Result<Option<String>, StoreError> {
    let Some(head) = store.get(id)?.and_then(|b| decode_head(&b)) else {
        return Ok(None);
    };
    let mut joined = Vec::with_capacity(head.len);
    for n in 0..head.parts {
        let Some(part) = store.get(&part_key(id, head.generation, n))? else {
            return Ok(None);
        };
        joined.extend_from_slice(&part);
    }
    if joined.len() != head.len || checksum(&joined) != head.sum {
        return Ok(None);
    }
    Ok(String::from_utf8(joined).ok())
}

/// Whether a sign-in is stored (a readable, consistent token).
pub fn has_token(store: &dyn SecretStore, id: &str) -> Result<bool, StoreError> {
    Ok(load_token(store, id)?.is_some())
}

/// Remove the sign-in and every part; a missing one succeeds.
pub fn delete_token(store: &dyn SecretStore, id: &str) -> Result<(), StoreError> {
    store.delete(id)?;
    clear_generation(store, id, 'a')?;
    clear_generation(store, id, 'b')
}

#[cfg(test)]
pub(crate) mod testing {
    use super::*;
    use std::collections::HashMap;
    use std::sync::Mutex;

    /// In-memory store with the same per-entry limit as Windows and an optional crash point.
    #[derive(Default)]
    pub struct MemoryStore {
        pub map: Mutex<HashMap<String, Vec<u8>>>,
        /// Number of further writes that succeed; the next one fails (a simulated crash).
        pub writes_left: Mutex<Option<usize>>,
        pub unavailable: bool,
    }

    impl MemoryStore {
        pub fn unavailable() -> Self {
            Self {
                unavailable: true,
                ..Self::default()
            }
        }
        pub fn keys(&self) -> Vec<String> {
            let mut k: Vec<String> = self.map.lock().unwrap().keys().cloned().collect();
            k.sort();
            k
        }
    }

    impl SecretStore for MemoryStore {
        fn get(&self, key: &str) -> Result<Option<Vec<u8>>, StoreError> {
            if self.unavailable {
                return Err(StoreError::NoStore);
            }
            Ok(self.map.lock().unwrap().get(key).cloned())
        }
        fn set(&self, key: &str, value: &[u8]) -> Result<(), StoreError> {
            if self.unavailable {
                return Err(StoreError::NoStore);
            }
            assert!(value.len() <= MAX_ENTRY_BYTES, "entry over the limit");
            if let Some(n) = self.writes_left.lock().unwrap().as_mut() {
                if *n == 0 {
                    return Err(StoreError::Failed("simulated crash".into()));
                }
                *n -= 1;
            }
            self.map
                .lock()
                .unwrap()
                .insert(key.to_string(), value.to_vec());
            Ok(())
        }
        fn delete(&self, key: &str) -> Result<(), StoreError> {
            if self.unavailable {
                return Err(StoreError::NoStore);
            }
            self.map.lock().unwrap().remove(key);
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::testing::MemoryStore;
    use super::*;

    const ID: &str = "conn-test-0001";

    fn long_token(len: usize) -> String {
        (0..len).map(|i| (b'a' + (i % 26) as u8) as char).collect()
    }

    #[test]
    fn long_token_is_split_in_limit_sized_parts_and_joined() {
        let store = MemoryStore::default();
        let token = long_token(6000);
        save_token(&store, ID, &token).unwrap();
        // head plus 3 parts (2560 + 2560 + 880)
        assert_eq!(store.keys().len(), 4);
        assert_eq!(load_token(&store, ID).unwrap().as_deref(), Some(&*token));
        assert!(has_token(&store, ID).unwrap());
    }

    #[test]
    fn short_token_is_one_part() {
        let store = MemoryStore::default();
        save_token(&store, ID, "short-token").unwrap();
        assert_eq!(store.keys().len(), 2);
        assert_eq!(
            load_token(&store, ID).unwrap().as_deref(),
            Some("short-token")
        );
    }

    #[test]
    fn replacing_long_with_short_leaves_no_old_part() {
        let store = MemoryStore::default();
        save_token(&store, ID, &long_token(7000)).unwrap();
        save_token(&store, ID, "tiny").unwrap();
        assert_eq!(store.keys().len(), 2, "keys: {:?}", store.keys());
        assert_eq!(load_token(&store, ID).unwrap().as_deref(), Some("tiny"));
        save_token(&store, ID, &long_token(5200)).unwrap();
        assert_eq!(load_token(&store, ID).unwrap().unwrap().len(), 5200);
        assert_eq!(store.keys().len(), 4);
    }

    #[test]
    fn crash_between_parts_never_yields_a_wrong_token() {
        let old = long_token(5000);
        for allowed in 0..4 {
            let store = MemoryStore::default();
            save_token(&store, ID, &old).unwrap();
            *store.writes_left.lock().unwrap() = Some(allowed);
            let new = "N".repeat(6000);
            assert!(save_token(&store, ID, &new).is_err());
            *store.writes_left.lock().unwrap() = None;
            // Parts written, head not yet: the old token is still the stored one.
            assert_eq!(
                load_token(&store, ID).unwrap().as_deref(),
                Some(&*old),
                "after {allowed} writes"
            );
            // The next save cleans up and works.
            save_token(&store, ID, "after").unwrap();
            assert_eq!(load_token(&store, ID).unwrap().as_deref(), Some("after"));
            assert_eq!(store.keys().len(), 2, "keys: {:?}", store.keys());
        }
    }

    #[test]
    fn damaged_parts_read_as_no_sign_in() {
        let store = MemoryStore::default();
        save_token(&store, ID, &long_token(4000)).unwrap();
        let part = store
            .keys()
            .into_iter()
            .find(|k| k.ends_with(".a.1"))
            .unwrap();
        store.map.lock().unwrap().insert(part, b"xxxx".to_vec());
        assert_eq!(load_token(&store, ID).unwrap(), None);
        assert!(!has_token(&store, ID).unwrap());
    }

    #[test]
    fn delete_removes_everything_and_missing_succeeds() {
        let store = MemoryStore::default();
        save_token(&store, ID, &long_token(9000)).unwrap();
        save_token(&store, "other-conn-01", "keep").unwrap();
        delete_token(&store, ID).unwrap();
        assert_eq!(store.keys().len(), 2, "only the other connection remains");
        assert_eq!(load_token(&store, ID).unwrap(), None);
        delete_token(&store, ID).unwrap();
        delete_token(&store, "never-saved-01").unwrap();
    }

    #[test]
    fn no_password_store_is_a_typed_error() {
        let store = MemoryStore::unavailable();
        assert_eq!(save_token(&store, ID, "x"), Err(StoreError::NoStore));
        assert_eq!(load_token(&store, ID), Err(StoreError::NoStore));
        assert_eq!(has_token(&store, ID), Err(StoreError::NoStore));
        assert_eq!(delete_token(&store, ID), Err(StoreError::NoStore));
    }

    #[test]
    fn connection_id_pattern_is_strict() {
        assert!(valid_connection_id("abcDEF12-_xyz"));
        assert!(!valid_connection_id("short"));
        assert!(!valid_connection_id("has space here"));
        assert!(!valid_connection_id("a/b/c/d/e/f/g/h"));
        assert!(!valid_connection_id(&"a".repeat(65)));
        assert!(!valid_connection_id("../../etc/passwd"));
    }
}
