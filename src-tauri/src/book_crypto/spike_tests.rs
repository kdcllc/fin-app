//! Spike tests: how SQLCipher behaves on this build. Temp dirs and invented data only.
//! Outcomes are recorded in `contract.md` (spike results).

use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::Connection;
use sha2::{Digest, Sha256};

use super::sqlcipher::{
    copy_encrypted, export_encrypted, is_encrypted_file, open_keyed_connection, verify_encrypted,
    VerifySnapshot,
};
use super::{test_dir, CryptoErrorKind, Dek};
use crate::db::{self, OpenBookState};

fn sha_file(path: &Path) -> String {
    let bytes = fs::read(path).unwrap();
    Sha256::digest(&bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// A plain book migrated by the real runner, plus invented rows in an extra table.
fn plain_fixture(dir: &Path) -> PathBuf {
    let path = dir.join("fin-app.db");
    let state = OpenBookState::new();
    db::open_book_impl(&state, path.to_str().unwrap()).unwrap();
    db::close_book(&state).unwrap();
    let conn = Connection::open(&path).unwrap();
    conn.execute_batch(
        "CREATE TABLE spike_extra(id INTEGER PRIMARY KEY, note TEXT, cents INTEGER, blob BLOB);
         INSERT INTO spike_extra(note, cents, blob) VALUES ('alpha', 1250, x'0102'), ('beta', -4075, NULL), ('gamma', 0, x'ff');",
    )
    .unwrap();
    path
}

fn encrypted_fixture(dir: &Path, dek: &Dek) -> (PathBuf, VerifySnapshot) {
    let plain = plain_fixture(dir);
    let conn = Connection::open(&plain).unwrap();
    let snap = VerifySnapshot::capture(&conn).unwrap();
    let enc = dir.join("enc.db");
    export_encrypted(&conn, &enc, dek).unwrap();
    (enc, snap)
}

#[test]
fn spike_1_vacuum_into_from_keyed_connection_is_encrypted_and_verifies() {
    let dir = test_dir("spike1");
    let dek = Dek::from_bytes([11u8; 32]);
    let (enc, snap) = encrypted_fixture(&dir, &dek);
    let conn = open_keyed_connection(&enc, &dek, false).unwrap();
    let out = dir.join("vacuumed.db");
    conn.execute("VACUUM INTO ?1", [out.to_string_lossy().into_owned()])
        .unwrap();
    let encrypted = is_encrypted_file(&out).unwrap();
    let verified = verify_encrypted(&out, &dek, &snap).is_ok();
    eprintln!("SPIKE1 vacuum_into encrypted={encrypted} verified={verified}");
    assert!(
        encrypted,
        "SPIKE1 RESULT: VACUUM INTO output is NOT encrypted"
    );
    assert!(
        verified,
        "SPIKE1 RESULT: VACUUM INTO output does not verify with the same key"
    );
}

#[test]
fn spike_2_plaintext_db_opens_unkeyed_in_wal_mode() {
    let dir = test_dir("spike2");
    let plain = plain_fixture(&dir);
    let conn = Connection::open(&plain).unwrap();
    let mode: String = conn
        .query_row("PRAGMA journal_mode = WAL", [], |r| r.get(0))
        .unwrap();
    assert_eq!(mode.to_lowercase(), "wal");
    conn.execute(
        "INSERT INTO spike_extra(note, cents) VALUES ('delta', 5)",
        [],
    )
    .unwrap();
    let n: i64 = conn
        .query_row("SELECT count(*) FROM spike_extra", [], |r| r.get(0))
        .unwrap();
    assert_eq!(n, 4);
    assert!(!is_encrypted_file(&plain).unwrap());
}

#[test]
fn spike_3_wrong_dek_is_wrong_secret_and_leaves_file_unchanged() {
    let dir = test_dir("spike3");
    let dek = Dek::from_bytes([11u8; 32]);
    let wrong = Dek::from_bytes([12u8; 32]);
    let (enc, _) = encrypted_fixture(&dir, &dek);
    let before = sha_file(&enc);
    for read_only in [true, false] {
        let err = open_keyed_connection(&enc, &wrong, read_only).unwrap_err();
        assert_eq!(err.kind, CryptoErrorKind::WrongSecret);
    }
    assert_eq!(sha_file(&enc), before);
    // the right key still opens it
    assert!(open_keyed_connection(&enc, &dek, true).is_ok());
}

#[test]
fn spike_4_build_has_temp_store_2() {
    let conn = Connection::open_in_memory().unwrap();
    let mut stmt = conn.prepare("PRAGMA compile_options").unwrap();
    let opts: Vec<String> = stmt
        .query_map([], |r| r.get(0))
        .unwrap()
        .map(|r| r.unwrap())
        .collect();
    assert!(
        opts.iter().any(|o| o == "TEMP_STORE=2"),
        "compile options: {opts:?}"
    );
}

#[test]
fn spike_5_export_keeps_user_version_of_the_real_runner() {
    let dir = test_dir("spike5");
    let dek = Dek::from_bytes([13u8; 32]);
    let (enc, _) = encrypted_fixture(&dir, &dek);
    let latest = db::MIGRATIONS[db::MIGRATIONS.len() - 1].0;
    let conn = open_keyed_connection(&enc, &dek, true).unwrap();
    let v: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(v, latest);
}

#[test]
fn spike_6_copy_encrypted_round_trips() {
    let dir = test_dir("spike6");
    let dek = Dek::from_bytes([14u8; 32]);
    let (enc, snap) = encrypted_fixture(&dir, &dek);
    let conn = open_keyed_connection(&enc, &dek, false).unwrap();
    let copy = dir.join("copy.db");
    copy_encrypted(&conn, &copy).unwrap();
    assert!(is_encrypted_file(&copy).unwrap());
    verify_encrypted(&copy, &dek, &snap).unwrap();
    // refuses an existing destination
    assert_eq!(
        copy_encrypted(&conn, &copy).unwrap_err().kind,
        CryptoErrorKind::Io
    );
    // a wrong-content snapshot is migration_failed
    let mut bad = snap.clone();
    bad.table_counts[0].1 += 1;
    assert_eq!(
        verify_encrypted(&copy, &dek, &bad).unwrap_err().kind,
        CryptoErrorKind::MigrationFailed
    );
    // a wrong key is migration_failed too
    assert_eq!(
        verify_encrypted(&copy, &Dek::from_bytes([1u8; 32]), &snap)
            .unwrap_err()
            .kind,
        CryptoErrorKind::MigrationFailed
    );
}

#[test]
fn spike_7_rw_keyed_open_with_wal_pragma_on_a_wal_copy() {
    let dir = test_dir("spike7");
    let dek = Dek::from_bytes([15u8; 32]);
    let (enc, _) = encrypted_fixture(&dir, &dek);
    let copy = dir.join("copy.db");
    {
        let conn = open_keyed_connection(&enc, &dek, false).unwrap();
        copy_encrypted(&conn, &copy).unwrap();
    }
    // make the copy WAL (this legitimately rewrites the header once)
    {
        let conn = open_keyed_connection(&copy, &dek, false).unwrap();
        let mode: String = conn
            .query_row("PRAGMA journal_mode = WAL", [], |r| r.get(0))
            .unwrap();
        assert_eq!(mode.to_lowercase(), "wal");
    }
    let before = sha_file(&copy);
    {
        let conn = open_keyed_connection(&copy, &dek, false).unwrap();
        let mode: String = conn
            .query_row("PRAGMA journal_mode = WAL", [], |r| r.get(0))
            .unwrap();
        assert_eq!(mode.to_lowercase(), "wal");
    }
    let changed = sha_file(&copy) != before;
    eprintln!("SPIKE7 wal_pragma_changes_bytes={changed}");
    assert!(!changed, "SPIKE7 RESULT: bytes changed");
}
