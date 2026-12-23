//! SQLCipher helpers: keying a connection, opening a keyed book, detecting encrypted files,
//! encrypted export and copy, and content verification.

use std::fs;
use std::io::Read;
use std::path::Path;

use rusqlite::{Connection, OpenFlags};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use super::{BookCryptoError, CryptoErrorKind, Dek};

const SQLITE_MAGIC: &[u8; 16] = b"SQLite format 3\0";

fn hex_key(dek: &Dek) -> Zeroizing<String> {
    let mut s = String::with_capacity(64);
    for b in dek.expose() {
        s.push_str(&format!("{b:02x}"));
    }
    Zeroizing::new(s)
}

/// Key a fresh connection: `PRAGMA key` first, then the cipher settings, then a probe read
/// (failure means a wrong key or a file that is not an encrypted book: `wrong_secret`).
pub fn apply_key(conn: &Connection, dek: &Dek) -> Result<(), BookCryptoError> {
    let hex = hex_key(dek);
    let pragma = Zeroizing::new(format!("PRAGMA key = \"x'{}'\";", hex.as_str()));
    conn.execute_batch(&pragma)?;
    conn.execute_batch(
        "PRAGMA cipher_compatibility = 4;\
         PRAGMA cipher_memory_security = ON;\
         PRAGMA temp_store = MEMORY;\
         PRAGMA secure_delete = ON;",
    )?;
    conn.query_row("SELECT count(*) FROM sqlite_master", [], |r| {
        r.get::<_, i64>(0)
    })
    .map_err(|_| BookCryptoError::wrong_secret())?;
    let version: String = conn
        .query_row("PRAGMA cipher_version", [], |r| r.get(0))
        .unwrap_or_default();
    if version.is_empty() {
        return Err(BookCryptoError::new(
            CryptoErrorKind::Sql,
            "this build of SQLite has no encryption support",
        ));
    }
    Ok(())
}

/// Open an existing encrypted book with its key. Read-only opens use read-only flags and
/// run no header-changing PRAGMA. The file is never created.
pub fn open_keyed_connection(
    path: &Path,
    dek: &Dek,
    read_only: bool,
) -> Result<Connection, BookCryptoError> {
    let flags = if read_only {
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX
    } else {
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX
    };
    let conn = Connection::open_with_flags(path, flags)?;
    apply_key(&conn, dek)?;
    Ok(conn)
}

/// Whether the file looks encrypted: it exists, is at least 16 bytes and does not start with
/// the plain SQLite header. Missing, empty or plain files are `false`.
pub fn is_encrypted_file(path: &Path) -> std::io::Result<bool> {
    let mut f = match fs::File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e),
    };
    let mut head = [0u8; 16];
    let mut n = 0;
    while n < 16 {
        let read = f.read(&mut head[n..])?;
        if read == 0 {
            break;
        }
        n += read;
    }
    Ok(n >= 16 && &head != SQLITE_MAGIC)
}

fn sync_file(path: &Path) -> Result<(), BookCryptoError> {
    fs::OpenOptions::new().write(true).open(path)?.sync_all()?;
    Ok(())
}

fn refuse_existing(dest: &Path) -> Result<(), BookCryptoError> {
    if dest.exists() {
        return Err(BookCryptoError::new(
            CryptoErrorKind::Io,
            "the destination file already exists",
        ));
    }
    Ok(())
}

/// Write an encrypted copy of a plain (unkeyed) connection's main database to `dest`:
/// ATTACH with the key, `sqlcipher_export`, copy `user_version` (the export does not),
/// DETACH, fsync. `dest` must not exist.
pub fn export_encrypted(
    plain_conn: &Connection,
    dest: &Path,
    dek: &Dek,
) -> Result<(), BookCryptoError> {
    refuse_existing(dest)?;
    let dest_text = dest.to_string_lossy().into_owned();
    let key_text = Zeroizing::new(format!("x'{}'", hex_key(dek).as_str()));
    let user_version: i64 = plain_conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    plain_conn.execute(
        "ATTACH DATABASE ?1 AS fin_enc KEY ?2",
        rusqlite::params![dest_text, key_text.as_str()],
    )?;
    let result = (|| -> Result<(), BookCryptoError> {
        plain_conn.query_row("SELECT sqlcipher_export('fin_enc')", [], |_| Ok(()))?;
        plain_conn.execute_batch(&format!("PRAGMA fin_enc.user_version = {user_version};"))?;
        Ok(())
    })();
    let detach = plain_conn.execute_batch("DETACH DATABASE fin_enc;");
    if let Err(e) = result {
        let _ = fs::remove_file(dest);
        return Err(e);
    }
    detach?;
    sync_file(dest)?;
    Ok(())
}

/// Same-key encrypted copy of a keyed connection's main database to `dest` (which must not
/// exist).
///
/// Path chosen: `VACUUM INTO`. Spike (1) proved that on this build (SQLCipher 4, vendored
/// OpenSSL) a `VACUUM INTO` from a keyed connection writes a file encrypted with the same
/// key that `is_encrypted_file` recognises and `verify_encrypted` accepts.
pub fn copy_encrypted(keyed_conn: &Connection, dest: &Path) -> Result<(), BookCryptoError> {
    copy_encrypted_impl(keyed_conn, dest)
}

fn copy_encrypted_impl(keyed_conn: &Connection, dest: &Path) -> Result<(), BookCryptoError> {
    refuse_existing(dest)?;
    let dest_text = dest.to_string_lossy().into_owned();
    if let Err(e) = keyed_conn.execute("VACUUM INTO ?1", [dest_text]) {
        let _ = fs::remove_file(dest);
        return Err(e.into());
    }
    sync_file(dest)?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

/// What a book holds: per-table row counts in name order, a SHA-256 over an ordered dump of
/// every table, and `user_version`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifySnapshot {
    pub table_counts: Vec<(String, i64)>,
    pub content_sha256: String,
    pub user_version: i64,
}

fn quote_ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

impl VerifySnapshot {
    pub fn capture(conn: &Connection) -> Result<Self, BookCryptoError> {
        let mut names_stmt = conn.prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' \
             ORDER BY name",
        )?;
        let names: Vec<String> = names_stmt
            .query_map([], |r| r.get(0))?
            .collect::<Result<_, _>>()?;
        drop(names_stmt);
        let mut hasher = Sha256::new();
        let mut counts = Vec::with_capacity(names.len());
        for name in &names {
            let q = quote_ident(name);
            let count: i64 =
                conn.query_row(&format!("SELECT count(*) FROM {q}"), [], |r| r.get(0))?;
            counts.push((name.clone(), count));
            hasher.update(b"T");
            hasher.update(name.as_bytes());
            hasher.update(count.to_le_bytes());
            let stmt = conn.prepare(&format!("SELECT * FROM {q}"))?;
            let cols = stmt.column_count();
            let order: Vec<String> = (1..=cols).map(|i| i.to_string()).collect();
            drop(stmt);
            let order_by = if order.is_empty() {
                String::new()
            } else {
                format!(" ORDER BY {}", order.join(","))
            };
            let mut stmt = conn.prepare(&format!("SELECT * FROM {q}{order_by}"))?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                hasher.update(b"R");
                for i in 0..cols {
                    use rusqlite::types::ValueRef;
                    match row.get_ref(i)? {
                        ValueRef::Null => hasher.update(b"n"),
                        ValueRef::Integer(v) => {
                            hasher.update(b"i");
                            hasher.update(v.to_le_bytes());
                        }
                        ValueRef::Real(v) => {
                            hasher.update(b"r");
                            hasher.update(v.to_le_bytes());
                        }
                        ValueRef::Text(t) => {
                            hasher.update(b"t");
                            hasher.update((t.len() as u64).to_le_bytes());
                            hasher.update(t);
                        }
                        ValueRef::Blob(b) => {
                            hasher.update(b"b");
                            hasher.update((b.len() as u64).to_le_bytes());
                            hasher.update(b);
                        }
                    }
                }
            }
        }
        let user_version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        let digest = hasher.finalize();
        Ok(Self {
            table_counts: counts,
            content_sha256: digest.iter().map(|b| format!("{b:02x}")).collect(),
            user_version,
        })
    }
}

fn migration_failed(why: &str) -> BookCryptoError {
    BookCryptoError::new(CryptoErrorKind::MigrationFailed, why)
}

/// Check an encrypted file against the snapshot of its source: probe, `integrity_check`,
/// `cipher_integrity_check` and equal contents. Any failure is `migration_failed`.
pub fn verify_encrypted(
    path: &Path,
    dek: &Dek,
    snapshot: &VerifySnapshot,
) -> Result<(), BookCryptoError> {
    let conn = open_keyed_connection(path, dek, true)
        .map_err(|_| migration_failed("the encrypted copy cannot be opened with its key"))?;
    let integrity: String = conn
        .query_row("PRAGMA integrity_check", [], |r| r.get(0))
        .map_err(|_| migration_failed("the encrypted copy failed the integrity check"))?;
    if integrity != "ok" {
        return Err(migration_failed(
            "the encrypted copy failed the integrity check",
        ));
    }
    let mut stmt = conn
        .prepare("PRAGMA cipher_integrity_check")
        .map_err(|_| migration_failed("the encrypted copy failed the cipher check"))?;
    let mut rows = stmt
        .query([])
        .map_err(|_| migration_failed("the encrypted copy failed the cipher check"))?;
    if rows
        .next()
        .map_err(|_| migration_failed("the encrypted copy failed the cipher check"))?
        .is_some()
    {
        return Err(migration_failed(
            "the encrypted copy failed the cipher check",
        ));
    }
    drop(rows);
    drop(stmt);
    let actual = VerifySnapshot::capture(&conn)
        .map_err(|_| migration_failed("the encrypted copy cannot be read back"))?;
    if &actual != snapshot {
        return Err(migration_failed(
            "the encrypted copy does not match the original",
        ));
    }
    Ok(())
}
