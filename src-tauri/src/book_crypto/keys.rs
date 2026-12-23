//! Key header: the data key (DEK) wrapped by a passphrase slot (Argon2id) and a recovery
//! slot (printed key), stored as JSON next to the book (`<book>.keys`) with a mirror in the
//! app data folder. Also the recovery-key text format and passphrase strength check.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use argon2::{Algorithm, Argon2, Params, Version};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use chacha20poly1305::aead::Payload;
use chacha20poly1305::{aead::Aead, KeyInit, XChaCha20Poly1305, XNonce};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use sha2::{Digest, Sha256};
use zeroize::{Zeroize, Zeroizing};

use super::{BookCryptoError, CryptoErrorKind, Dek, PassphraseCheck};

pub const HEADER_FORMAT: &str = "fin-app-keys";
pub const HEADER_VERSION: u32 = 1;
const KEY_CHECK_LABEL: &[u8] = b"fin-app key check";
const RECOVERY_INFO: &[u8] = b"fin-app/recovery/v1";
const CROCKFORD: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/// Minimum passphrase length in characters.
pub const MIN_PASSPHRASE_CHARS: usize = 12;

// ---------------------------------------------------------------------------
// Header types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct KdfParams {
    pub m_kib: u32,
    pub t: u32,
    pub p: u32,
}

impl KdfParams {
    /// Starting (and minimum) cost of calibration.
    pub const START: KdfParams = KdfParams {
        m_kib: 65_536,
        t: 3,
        p: 4,
    };
    /// Largest memory cost calibration reaches.
    pub const MAX_M_KIB: u32 = 262_144;
    /// Cheap parameters for unit tests only.
    #[cfg(test)]
    pub const TEST_FAST: KdfParams = KdfParams {
        m_kib: 64,
        t: 1,
        p: 1,
    };
}

/// One wrapped copy of the DEK. Unknown kinds are kept as raw JSON.
#[derive(Debug, Clone, PartialEq)]
pub enum Slot {
    Passphrase(PassphraseSlot),
    Recovery(RecoverySlot),
    Unknown(serde_json::Value),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PassphraseSlot {
    pub kind: String,
    pub m_kib: u32,
    pub t: u32,
    pub p: u32,
    pub salt: String,
    pub nonce: String,
    pub wrapped: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoverySlot {
    pub kind: String,
    pub salt: String,
    pub nonce: String,
    pub wrapped: String,
}

impl Serialize for Slot {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self {
            Slot::Passphrase(v) => v.serialize(s),
            Slot::Recovery(v) => v.serialize(s),
            Slot::Unknown(v) => v.serialize(s),
        }
    }
}

impl<'de> Deserialize<'de> for Slot {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        use serde::de::Error;
        let v = serde_json::Value::deserialize(d)?;
        match v.get("kind").and_then(|k| k.as_str()) {
            Some("passphrase") => serde_json::from_value(v)
                .map(Slot::Passphrase)
                .map_err(D::Error::custom),
            Some("recovery") => serde_json::from_value(v)
                .map(Slot::Recovery)
                .map_err(D::Error::custom),
            _ => Ok(Slot::Unknown(v)),
        }
    }
}

/// Key header v1 (the JSON file). Unknown fields are ignored on read.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyHeader {
    pub format: String,
    pub version: u32,
    pub book_id: String,
    pub created_unix: u64,
    pub convenience_enabled: bool,
    pub key_check: String,
    pub slots: Vec<Slot>,
}

// ---------------------------------------------------------------------------
// Randomness and encoding helpers
// ---------------------------------------------------------------------------

fn random_bytes<const N: usize>() -> Result<[u8; N], BookCryptoError> {
    let mut b = [0u8; N];
    getrandom::fill(&mut b)
        .map_err(|_| BookCryptoError::new(CryptoErrorKind::Io, "no secure random source"))?;
    Ok(b)
}

fn now_unix() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn b64_decode(s: &str, len: usize) -> Result<Vec<u8>, BookCryptoError> {
    let v = B64
        .decode(s)
        .map_err(|_| BookCryptoError::header_invalid("a key header field is not valid base64"))?;
    if len != 0 && v.len() != len {
        return Err(BookCryptoError::header_invalid(
            "a key header field has the wrong length",
        ));
    }
    Ok(v)
}

fn aad(book_id: &str, slot_kind: &str) -> Vec<u8> {
    let mut v = book_id.as_bytes().to_vec();
    v.extend_from_slice(slot_kind.as_bytes());
    v
}

fn crypto_fail() -> BookCryptoError {
    BookCryptoError::new(CryptoErrorKind::Io, "key wrapping failed")
}

fn wrap(kek: &[u8; 32], dek: &Dek, aad: &[u8]) -> Result<([u8; 24], Vec<u8>), BookCryptoError> {
    let cipher = XChaCha20Poly1305::new_from_slice(kek).map_err(|_| crypto_fail())?;
    let nonce_bytes = random_bytes::<24>()?;
    let nonce = XNonce::try_from(&nonce_bytes[..]).map_err(|_| crypto_fail())?;
    let ct = cipher
        .encrypt(
            &nonce,
            Payload {
                msg: dek.expose(),
                aad,
            },
        )
        .map_err(|_| crypto_fail())?;
    Ok((nonce_bytes, ct))
}

fn unwrap_dek(
    kek: &[u8; 32],
    nonce: &str,
    wrapped: &str,
    aad: &[u8],
) -> Result<Dek, BookCryptoError> {
    let nonce_bytes = b64_decode(nonce, 24)?;
    let ct = b64_decode(wrapped, 0)?;
    let cipher = XChaCha20Poly1305::new_from_slice(kek).map_err(|_| crypto_fail())?;
    let nonce = XNonce::try_from(&nonce_bytes[..]).map_err(|_| crypto_fail())?;
    let mut plain = cipher
        .decrypt(&nonce, Payload { msg: &ct, aad })
        .map_err(|_| BookCryptoError::wrong_secret())?;
    let result = if plain.len() == 32 {
        let mut a = [0u8; 32];
        a.copy_from_slice(&plain);
        Ok(Dek::from_bytes(a))
    } else {
        Err(BookCryptoError::wrong_secret())
    };
    plain.zeroize();
    result
}

// ---------------------------------------------------------------------------
// Argon2id
// ---------------------------------------------------------------------------

fn derive_passphrase_kek(
    passphrase: &str,
    salt: &[u8],
    params: &KdfParams,
) -> Result<Zeroizing<[u8; 32]>, BookCryptoError> {
    // Bounds guard a tampered header from asking for absurd memory or time.
    if params.m_kib < 8 * params.p.max(1)
        || params.m_kib > 1 << 20
        || params.t == 0
        || params.t > 32
        || params.p == 0
        || params.p > 16
    {
        return Err(BookCryptoError::header_invalid(
            "key header cost parameters are out of range",
        ));
    }
    let p = Params::new(params.m_kib, params.t, params.p, Some(32))
        .map_err(|_| BookCryptoError::header_invalid("key header cost parameters are invalid"))?;
    let argon = Argon2::new(Algorithm::Argon2id, Version::V0x13, p);
    let mut out = Zeroizing::new([0u8; 32]);
    argon
        .hash_password_into(passphrase.as_bytes(), salt, &mut *out)
        .map_err(|_| crypto_fail())?;
    Ok(out)
}

/// Calibrate with a caller-supplied timer (`measure` runs one derivation at the given cost).
pub fn calibrate_with(mut measure: impl FnMut(&KdfParams) -> Duration) -> KdfParams {
    let mut params = KdfParams::START;
    while measure(&params) < Duration::from_millis(500) && params.m_kib < KdfParams::MAX_M_KIB {
        params.m_kib = (params.m_kib * 2).min(KdfParams::MAX_M_KIB);
    }
    params
}

/// Pick Argon2id cost for this computer: start at 64 MiB, t = 3, p = 4 and double the
/// memory (up to 256 MiB) while one derivation takes under 500 ms. Never below the start.
pub fn calibrate() -> KdfParams {
    calibrate_with(|p| {
        let mut salt = [0u8; 16];
        if getrandom::fill(&mut salt).is_err() {
            // No randomness: measure with the start params, never a constant salt.
            return Duration::from_millis(500);
        }
        let started = Instant::now();
        let _ = derive_passphrase_kek("calibration", &salt, p);
        started.elapsed()
    })
}

fn production_params() -> KdfParams {
    #[cfg(test)]
    {
        KdfParams::TEST_FAST
    }
    #[cfg(not(test))]
    {
        calibrate()
    }
}

// ---------------------------------------------------------------------------
// Recovery key
// ---------------------------------------------------------------------------

/// A 128-bit recovery key. Shown to the user as 28 characters in 7 groups of 4.
pub struct RecoveryKey([u8; 16]);

impl Drop for RecoveryKey {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

impl std::fmt::Debug for RecoveryKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("RecoveryKey(<redacted>)")
    }
}

fn b32_encode(bytes: &[u8]) -> String {
    let mut out = String::new();
    let mut acc: u32 = 0;
    let mut bits = 0u32;
    for &b in bytes {
        acc = (acc << 8) | u32::from(b);
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            out.push(CROCKFORD[((acc >> bits) & 31) as usize] as char);
        }
        acc &= (1 << bits) - 1;
    }
    if bits > 0 {
        out.push(CROCKFORD[((acc << (5 - bits)) & 31) as usize] as char);
    }
    out
}

fn b32_value(c: char) -> Option<u32> {
    CROCKFORD
        .iter()
        .position(|&x| x as char == c)
        .map(|p| p as u32)
}

/// First 10 bits of SHA-256 of the key bytes, as 2 Crockford characters.
fn checksum_chars(key: &[u8; 16]) -> String {
    let d = Sha256::digest(key);
    b32_encode(&d[..2])[..2].to_string()
}

impl RecoveryKey {
    pub fn generate() -> Result<Self, BookCryptoError> {
        Ok(Self(random_bytes::<16>()?))
    }

    pub fn from_bytes(bytes: [u8; 16]) -> Self {
        Self(bytes)
    }

    pub fn as_bytes(&self) -> &[u8; 16] {
        &self.0
    }

    /// 28 characters (26 key + 2 checksum) as 7 groups of 4 joined by `-`.
    pub fn to_display(&self) -> String {
        let mut text = b32_encode(&self.0); // 26 chars; the last has 2 zero padding bits
        text.push_str(&checksum_chars(&self.0));
        text.as_bytes()
            .chunks(4)
            .map(|c| String::from_utf8_lossy(c).into_owned())
            .collect::<Vec<_>>()
            .join("-")
    }

    /// Parse typed input: ignores case, spaces and hyphens; `I`/`L` read as `1`, `O` as `0`.
    /// A bad length, character, checksum or non-zero padding is `wrong_secret`.
    pub fn parse(input: &str) -> Result<Self, BookCryptoError> {
        let norm: Vec<char> = input
            .chars()
            .filter(|c| !c.is_whitespace() && *c != '-')
            .map(|c| match c.to_ascii_uppercase() {
                'I' | 'L' => '1',
                'O' => '0',
                other => other,
            })
            .collect();
        if norm.len() != 28 {
            return Err(BookCryptoError::wrong_secret());
        }
        let mut vals = Vec::with_capacity(28);
        for c in &norm {
            vals.push(b32_value(*c).ok_or_else(BookCryptoError::wrong_secret)?);
        }
        let mut bytes = [0u8; 16];
        let mut acc: u32 = 0;
        let mut bits = 0u32;
        let mut idx = 0usize;
        for &v in &vals[..26] {
            acc = (acc << 5) | v;
            bits += 5;
            if bits >= 8 {
                bits -= 8;
                bytes[idx] = ((acc >> bits) & 0xFF) as u8;
                idx += 1;
                acc &= (1 << bits) - 1;
            }
        }
        // 26 * 5 = 130 bits: 16 bytes and 2 padding bits that must be zero.
        if idx != 16 || acc != 0 {
            return Err(BookCryptoError::wrong_secret());
        }
        let expected = checksum_chars(&bytes);
        let got: String = norm[26..].iter().collect();
        if expected != got {
            bytes.zeroize();
            return Err(BookCryptoError::wrong_secret());
        }
        let key = Self(bytes);
        bytes.zeroize();
        Ok(key)
    }
}

fn recovery_kek(key: &RecoveryKey, salt: &[u8]) -> Result<Zeroizing<[u8; 32]>, BookCryptoError> {
    let hk = Hkdf::<Sha256>::new(Some(salt), key.as_bytes());
    let mut out = Zeroizing::new([0u8; 32]);
    hk.expand(RECOVERY_INFO, &mut *out)
        .map_err(|_| crypto_fail())?;
    Ok(out)
}

// ---------------------------------------------------------------------------
// Header operations
// ---------------------------------------------------------------------------

fn key_check_value(dek: &Dek) -> Result<Hmac<Sha256>, BookCryptoError> {
    let mut mac =
        <Hmac<Sha256> as KeyInit>::new_from_slice(dek.expose()).map_err(|_| crypto_fail())?;
    mac.update(KEY_CHECK_LABEL);
    Ok(mac)
}

fn make_passphrase_slot(
    book_id: &str,
    dek: &Dek,
    passphrase: &str,
) -> Result<PassphraseSlot, BookCryptoError> {
    let params = production_params();
    let salt = random_bytes::<16>()?;
    let kek = derive_passphrase_kek(passphrase, &salt, &params)?;
    let (nonce, wrapped) = wrap(&kek, dek, &aad(book_id, "passphrase"))?;
    Ok(PassphraseSlot {
        kind: "passphrase".into(),
        m_kib: params.m_kib,
        t: params.t,
        p: params.p,
        salt: B64.encode(salt),
        nonce: B64.encode(nonce),
        wrapped: B64.encode(wrapped),
    })
}

fn make_recovery_slot(
    book_id: &str,
    dek: &Dek,
    key: &RecoveryKey,
) -> Result<RecoverySlot, BookCryptoError> {
    let salt = random_bytes::<16>()?;
    let kek = recovery_kek(key, &salt)?;
    let (nonce, wrapped) = wrap(&kek, dek, &aad(book_id, "recovery"))?;
    Ok(RecoverySlot {
        kind: "recovery".into(),
        salt: B64.encode(salt),
        nonce: B64.encode(nonce),
        wrapped: B64.encode(wrapped),
    })
}

/// Build a v1 header with a fresh book id, a passphrase slot and a recovery slot.
pub fn new_header(
    dek: &Dek,
    passphrase: &str,
    recovery_key: &RecoveryKey,
    convenience_enabled: bool,
) -> Result<KeyHeader, BookCryptoError> {
    let book_id = uuid::Uuid::new_v4().to_string();
    let check = key_check_value(dek)?.finalize().into_bytes();
    Ok(KeyHeader {
        format: HEADER_FORMAT.into(),
        version: HEADER_VERSION,
        slots: vec![
            Slot::Passphrase(make_passphrase_slot(&book_id, dek, passphrase)?),
            Slot::Recovery(make_recovery_slot(&book_id, dek, recovery_key)?),
        ],
        book_id,
        created_unix: now_unix(),
        convenience_enabled,
        key_check: B64.encode(check),
    })
}

/// Whether `dek` matches the header's key check.
pub fn verify_key_check(header: &KeyHeader, dek: &Dek) -> bool {
    let Ok(expected) = b64_decode(&header.key_check, 0) else {
        return false;
    };
    match key_check_value(dek) {
        Ok(mac) => mac.verify_slice(&expected).is_ok(),
        Err(_) => false,
    }
}

fn check_dek(header: &KeyHeader, dek: Dek) -> Result<Dek, BookCryptoError> {
    if verify_key_check(header, &dek) {
        Ok(dek)
    } else {
        Err(BookCryptoError::wrong_secret())
    }
}

pub fn unwrap_with_passphrase(
    header: &KeyHeader,
    passphrase: &str,
) -> Result<Dek, BookCryptoError> {
    let slot = header
        .slots
        .iter()
        .find_map(|s| match s {
            Slot::Passphrase(p) => Some(p),
            _ => None,
        })
        .ok_or_else(|| BookCryptoError::header_invalid("the key header has no passphrase slot"))?;
    let salt = b64_decode(&slot.salt, 16)?;
    let params = KdfParams {
        m_kib: slot.m_kib,
        t: slot.t,
        p: slot.p,
    };
    let kek = derive_passphrase_kek(passphrase, &salt, &params)?;
    let dek = unwrap_dek(
        &kek,
        &slot.nonce,
        &slot.wrapped,
        &aad(&header.book_id, "passphrase"),
    )?;
    check_dek(header, dek)
}

pub fn unwrap_with_recovery(header: &KeyHeader, key: &RecoveryKey) -> Result<Dek, BookCryptoError> {
    let slot = header
        .slots
        .iter()
        .find_map(|s| match s {
            Slot::Recovery(r) => Some(r),
            _ => None,
        })
        .ok_or_else(|| BookCryptoError::header_invalid("the key header has no recovery slot"))?;
    let salt = b64_decode(&slot.salt, 16)?;
    let kek = recovery_kek(key, &salt)?;
    let dek = unwrap_dek(
        &kek,
        &slot.nonce,
        &slot.wrapped,
        &aad(&header.book_id, "recovery"),
    )?;
    check_dek(header, dek)
}

/// Replace the passphrase slot (new salt, nonce and calibrated cost); other slots stay.
pub fn rewrap_passphrase(
    header: &mut KeyHeader,
    dek: &Dek,
    new_passphrase: &str,
) -> Result<(), BookCryptoError> {
    if !verify_key_check(header, dek) {
        return Err(BookCryptoError::wrong_secret());
    }
    let fresh = Slot::Passphrase(make_passphrase_slot(&header.book_id, dek, new_passphrase)?);
    let mut replaced = false;
    let mut slots = Vec::with_capacity(header.slots.len());
    for s in header.slots.drain(..) {
        match s {
            Slot::Passphrase(_) if replaced => {}
            Slot::Passphrase(_) => {
                replaced = true;
                slots.push(fresh.clone());
            }
            other => slots.push(other),
        }
    }
    if !replaced {
        slots.push(fresh);
    }
    header.slots = slots;
    Ok(())
}

pub fn set_convenience_enabled(header: &mut KeyHeader, enabled: bool) {
    header.convenience_enabled = enabled;
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

/// `<book_path>.keys` (for `fin-app.db`: `fin-app.db.keys`).
pub fn sidecar_path(book_path: &Path) -> PathBuf {
    let mut s = book_path.as_os_str().to_os_string();
    s.push(".keys");
    PathBuf::from(s)
}

/// `<app_data_dir>/key-headers/<bookId>.keys`.
pub fn mirror_path(app_data_dir: &Path, book_id: &str) -> PathBuf {
    app_data_dir
        .join("key-headers")
        .join(format!("{book_id}.keys"))
}

/// Write the header next to its destination (temp file, fsync, rename).
pub fn write_header_atomic(path: &Path, header: &KeyHeader) -> Result<(), BookCryptoError> {
    let parent = path.parent().ok_or_else(|| {
        BookCryptoError::new(CryptoErrorKind::Io, "key header path has no folder")
    })?;
    fs::create_dir_all(parent)?;
    let json = serde_json::to_vec_pretty(header).map_err(|_| {
        BookCryptoError::new(CryptoErrorKind::Io, "key header could not be encoded")
    })?;
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let tmp = parent.join(format!(".{name}.tmp"));
    {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(&json)?;
        f.sync_all()?;
    }
    if let Err(e) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(e.into());
    }
    #[cfg(unix)]
    if let Ok(dir) = fs::File::open(parent) {
        let _ = dir.sync_all();
    }
    Ok(())
}

/// Read and validate a header file. Missing is `header_missing`; a newer version is
/// `app_too_old`; anything else wrong is `header_invalid`.
pub fn read_header(path: &Path) -> Result<KeyHeader, BookCryptoError> {
    let bytes = match fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(BookCryptoError::new(
                CryptoErrorKind::HeaderMissing,
                "the key header file was not found",
            ))
        }
        Err(e) => return Err(e.into()),
    };
    let header: KeyHeader = serde_json::from_slice(&bytes)
        .map_err(|_| BookCryptoError::header_invalid("the key header file is not valid"))?;
    if header.format != HEADER_FORMAT {
        return Err(BookCryptoError::header_invalid(
            "the key header file has an unknown format",
        ));
    }
    if header.version > HEADER_VERSION {
        return Err(BookCryptoError::new(
            CryptoErrorKind::AppTooOld,
            "this book needs a newer fin-app",
        ));
    }
    if header.version == 0 || uuid::Uuid::parse_str(&header.book_id).is_err() {
        return Err(BookCryptoError::header_invalid(
            "the key header file is not valid",
        ));
    }
    Ok(header)
}

/// Every valid header for a book: the sidecar first (when valid), then every valid mirror
/// in `<app_data_dir>/key-headers/` in file-name order. Invalid files are skipped; an empty
/// result is for the caller to report as `header_missing`.
pub fn find_headers(book_path: &Path, app_data_dir: &Path) -> Vec<KeyHeader> {
    let mut found = Vec::new();
    if let Ok(h) = read_header(&sidecar_path(book_path)) {
        found.push(h);
    }
    let dir = app_data_dir.join("key-headers");
    if let Ok(rd) = fs::read_dir(&dir) {
        let mut files: Vec<PathBuf> = rd
            .filter_map(|e| e.ok().map(|e| e.path()))
            .filter(|p| p.extension().is_some_and(|x| x == "keys"))
            .collect();
        files.sort();
        for f in files {
            if let Ok(h) = read_header(&f) {
                found.push(h);
            }
        }
    }
    found
}

// ---------------------------------------------------------------------------
// Passphrase strength
// ---------------------------------------------------------------------------

/// Acceptable iff at least 12 characters and zxcvbn score 3 or more.
pub fn check_passphrase(passphrase: &str) -> PassphraseCheck {
    // zxcvbn is slow on very long input; the first 100 characters decide the score.
    let sample: String = passphrase.chars().take(100).collect();
    let entropy = zxcvbn::zxcvbn(&sample, &[]);
    let score: u8 = match entropy.score() {
        zxcvbn::Score::Zero => 0,
        zxcvbn::Score::One => 1,
        zxcvbn::Score::Two => 2,
        zxcvbn::Score::Three => 3,
        _ => 4,
    };
    let long_enough = passphrase.chars().count() >= MIN_PASSPHRASE_CHARS;
    let feedback = entropy
        .feedback()
        .and_then(|f| f.warning())
        .map(|w| w.to_string());
    PassphraseCheck {
        acceptable: long_enough && score >= 3,
        score,
        feedback,
    }
}

#[tauri::command]
pub fn security_check_passphrase(passphrase: String) -> Result<PassphraseCheck, BookCryptoError> {
    Ok(check_passphrase(&passphrase))
}

#[cfg(test)]
mod tests {
    use super::*;

    const PASS: &str = "correct horse battery staple 42";

    fn header() -> (Dek, RecoveryKey, KeyHeader) {
        let dek = Dek::from_bytes([9u8; 32]);
        let rk = RecoveryKey::from_bytes([3u8; 16]);
        let h = new_header(&dek, PASS, &rk, false).unwrap();
        (dek, rk, h)
    }

    #[test]
    fn round_trip_passphrase_recovery_and_flag() {
        let (dek, rk, mut h) = header();
        assert_eq!(h.format, "fin-app-keys");
        assert_eq!(h.version, 1);
        assert!(uuid::Uuid::parse_str(&h.book_id).is_ok());
        assert_eq!(
            unwrap_with_passphrase(&h, PASS).unwrap().expose(),
            dek.expose()
        );
        assert_eq!(
            unwrap_with_recovery(&h, &rk).unwrap().expose(),
            dek.expose()
        );
        assert!(verify_key_check(&h, &dek));
        assert!(!verify_key_check(&h, &Dek::from_bytes([1u8; 32])));
        assert!(!h.convenience_enabled);
        set_convenience_enabled(&mut h, true);
        assert!(h.convenience_enabled);
        // JSON field names are camelCase
        let v = serde_json::to_value(&h).unwrap();
        for k in [
            "bookId",
            "createdUnix",
            "convenienceEnabled",
            "keyCheck",
            "slots",
        ] {
            assert!(v.get(k).is_some(), "missing {k}");
        }
        assert_eq!(v["slots"][0]["kind"], "passphrase");
        assert!(v["slots"][0].get("mKib").is_some());
    }

    #[test]
    fn wrong_secrets_are_wrong_secret() {
        let (_, _, h) = header();
        assert_eq!(
            unwrap_with_passphrase(&h, "not the passphrase")
                .unwrap_err()
                .kind,
            CryptoErrorKind::WrongSecret
        );
        let other = RecoveryKey::from_bytes([4u8; 16]);
        assert_eq!(
            unwrap_with_recovery(&h, &other).unwrap_err().kind,
            CryptoErrorKind::WrongSecret
        );
    }

    #[test]
    fn tampered_slot_or_aad_fails() {
        let (_, rk, mut h) = header();
        // flip a wrapped byte
        if let Slot::Passphrase(p) = &mut h.slots[0] {
            let mut w = B64.decode(&p.wrapped).unwrap();
            w[0] ^= 1;
            p.wrapped = B64.encode(w);
        }
        assert_eq!(
            unwrap_with_passphrase(&h, PASS).unwrap_err().kind,
            CryptoErrorKind::WrongSecret
        );
        // changing the book id breaks the AAD of the (untouched) recovery slot
        let (_, rk2, mut h2) = header();
        h2.book_id = uuid::Uuid::new_v4().to_string();
        assert_eq!(
            unwrap_with_recovery(&h2, &rk2).unwrap_err().kind,
            CryptoErrorKind::WrongSecret
        );
        assert_eq!(
            unwrap_with_passphrase(&h2, PASS).unwrap_err().kind,
            CryptoErrorKind::WrongSecret
        );
        let _ = rk;
    }

    #[test]
    fn rewrap_changes_passphrase_and_keeps_other_slots() {
        let (dek, rk, mut h) = header();
        let unknown = serde_json::json!({"kind":"future","blob":"abc"});
        h.slots.push(Slot::Unknown(unknown.clone()));
        let old_recovery = h.slots[1].clone();
        rewrap_passphrase(&mut h, &dek, "a brand new long passphrase 77").unwrap();
        assert_eq!(
            unwrap_with_passphrase(&h, "a brand new long passphrase 77")
                .unwrap()
                .expose(),
            dek.expose()
        );
        assert!(unwrap_with_passphrase(&h, PASS).is_err());
        assert_eq!(h.slots[1], old_recovery);
        assert_eq!(
            unwrap_with_recovery(&h, &rk).unwrap().expose(),
            dek.expose()
        );
        assert_eq!(h.slots.last(), Some(&Slot::Unknown(unknown)));
        // wrong dek refuses
        assert!(rewrap_passphrase(&mut h, &Dek::from_bytes([0u8; 32]), "x").is_err());
    }

    #[test]
    fn unknown_slots_and_fields_survive_a_file_round_trip() {
        let (_, _, mut h) = header();
        h.slots.push(Slot::Unknown(
            serde_json::json!({"kind":"hardware","x":[1,2]}),
        ));
        let dir = tempfile_dir("keys-roundtrip");
        let path = dir.join("fin-app.db.keys");
        write_header_atomic(&path, &h).unwrap();
        // add an unknown top-level field by hand
        let mut v: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        v["extra"] = serde_json::json!(true);
        fs::write(&path, serde_json::to_vec(&v).unwrap()).unwrap();
        let back = read_header(&path).unwrap();
        assert_eq!(back, h);
        assert!(!dir.join(".fin-app.db.keys.tmp").exists());
    }

    #[test]
    fn recovery_key_format_and_parsing() {
        let rk = RecoveryKey::from_bytes([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
        let shown = rk.to_display();
        assert_eq!(shown, RECOVERY_VECTOR);
        let groups: Vec<&str> = shown.split('-').collect();
        assert_eq!(groups.len(), 7);
        assert!(groups.iter().all(|g| g.len() == 4));
        assert_eq!(
            RecoveryKey::parse(&shown).unwrap().as_bytes(),
            rk.as_bytes()
        );
        // tolerant: case, spaces, hyphens, I/L/O
        let messy = shown
            .to_lowercase()
            .replace('-', "  ")
            .replace('1', "l")
            .replace('0', "o");
        assert_eq!(
            RecoveryKey::parse(&messy).unwrap().as_bytes(),
            rk.as_bytes()
        );
        // random keys round trip
        for _ in 0..50 {
            let k = RecoveryKey::generate().unwrap();
            assert_eq!(
                RecoveryKey::parse(&k.to_display()).unwrap().as_bytes(),
                k.as_bytes()
            );
        }
    }

    /// Shared with `tests/book-security.test.ts`.
    const RECOVERY_VECTOR: &str = "000G-40R4-0M30-E209-185G-R38E-1WQS";

    #[test]
    fn recovery_key_rejects_typos_and_padding() {
        let rk = RecoveryKey::from_bytes([5u8; 16]);
        let shown = rk.to_display();
        // one-char typo in the key part
        let mut chars: Vec<char> = shown.chars().collect();
        chars[0] = if chars[0] == '2' { '3' } else { '2' };
        let typo: String = chars.into_iter().collect();
        assert_eq!(
            RecoveryKey::parse(&typo).unwrap_err().kind,
            CryptoErrorKind::WrongSecret
        );
        // wrong length
        assert!(RecoveryKey::parse(&shown[..shown.len() - 2]).is_err());
        // non-zero padding: bump the 26th char's low bits and fix nothing else
        let norm: String = shown.replace('-', "");
        let mut c: Vec<char> = norm.chars().collect();
        let v = b32_value(c[25]).unwrap() | 1;
        c[25] = CROCKFORD[v as usize] as char;
        let padded: String = c.into_iter().collect();
        assert_eq!(
            RecoveryKey::parse(&padded).unwrap_err().kind,
            CryptoErrorKind::WrongSecret
        );
        // U is not in the alphabet
        assert!(RecoveryKey::parse(&"U".repeat(28)).is_err());
    }

    #[test]
    fn nonzero_padding_with_valid_checksum_is_rejected() {
        // Build a 28-char string whose 26-char key part has non-zero padding but a checksum
        // computed over the decoded bytes: still rejected, so each key has one spelling.
        let key = [0xAAu8; 16];
        let mut text = b32_encode(&key);
        let last = b32_value(text.chars().last().unwrap()).unwrap() | 2;
        text.pop();
        text.push(CROCKFORD[last as usize] as char);
        text.push_str(&checksum_chars(&key));
        assert_eq!(
            RecoveryKey::parse(&text).unwrap_err().kind,
            CryptoErrorKind::WrongSecret
        );
    }

    #[test]
    fn calibration_doubles_until_slow_and_never_below_start() {
        // always fast: climbs to the cap
        let p = calibrate_with(|_| Duration::from_millis(1));
        assert_eq!(p.m_kib, KdfParams::MAX_M_KIB);
        assert_eq!((p.t, p.p), (3, 4));
        // always slow: stays at the start
        let p = calibrate_with(|_| Duration::from_secs(2));
        assert_eq!(p, KdfParams::START);
        // slow from the second step on: stops there
        let mut calls = 0;
        let p = calibrate_with(|_| {
            calls += 1;
            if calls >= 2 {
                Duration::from_secs(1)
            } else {
                Duration::from_millis(10)
            }
        });
        assert_eq!(p.m_kib, 131_072);
    }

    #[test]
    fn out_of_range_cost_parameters_are_rejected() {
        let (_, _, mut h) = header();
        if let Slot::Passphrase(p) = &mut h.slots[0] {
            p.m_kib = u32::MAX;
        }
        assert_eq!(
            unwrap_with_passphrase(&h, PASS).unwrap_err().kind,
            CryptoErrorKind::HeaderInvalid
        );
    }

    #[test]
    fn find_headers_orders_sidecar_first_and_skips_invalid() {
        let dir = tempfile_dir("keys-find");
        let book = dir.join("book").join("fin-app.db");
        fs::create_dir_all(book.parent().unwrap()).unwrap();
        let app = dir.join("app");
        let (_, _, h) = header();
        write_header_atomic(&sidecar_path(&book), &h).unwrap();
        write_header_atomic(&mirror_path(&app, &h.book_id), &h).unwrap();
        fs::write(app.join("key-headers").join("zzz.keys"), b"not json").unwrap();
        let found = find_headers(&book, &app);
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].book_id, h.book_id);
        // no sidecar: mirror alone
        fs::remove_file(sidecar_path(&book)).unwrap();
        assert_eq!(find_headers(&book, &app).len(), 1);
        // nothing: empty
        assert!(find_headers(&book, &dir.join("nope")).is_empty());
        assert_eq!(
            read_header(&sidecar_path(&book)).unwrap_err().kind,
            CryptoErrorKind::HeaderMissing
        );
        assert_eq!(
            sidecar_path(Path::new("/x/fin-app.db")),
            PathBuf::from("/x/fin-app.db.keys")
        );
    }

    #[test]
    fn newer_header_version_is_app_too_old() {
        let (_, _, mut h) = header();
        h.version = 2;
        let dir = tempfile_dir("keys-newer");
        let p = dir.join("a.keys");
        write_header_atomic(&p, &h).unwrap();
        assert_eq!(
            read_header(&p).unwrap_err().kind,
            CryptoErrorKind::AppTooOld
        );
    }

    #[test]
    fn passphrase_check_rules() {
        let weak = check_passphrase("password");
        assert!(!weak.acceptable);
        let short = check_passphrase("Xq9!z");
        assert!(!short.acceptable);
        let ok = check_passphrase("violet-anvil-quiet-harbor-7391");
        assert!(ok.acceptable);
        assert!(ok.score >= 3 && ok.score <= 4);
        // long but weak is not acceptable
        let long_weak = check_passphrase("passwordpassword");
        assert!(!long_weak.acceptable);
        assert!(security_check_passphrase("aaaaaaaaaaaaaaaa".into()).is_ok());
    }

    fn tempfile_dir(tag: &str) -> PathBuf {
        crate::book_crypto::test_dir(tag)
    }
}
