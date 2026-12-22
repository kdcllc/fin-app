//! Fault injection for `security_enable`: the process "dies" at every step boundary and a
//! fresh state must find exactly one openable book with equal contents.

use super::lifecycle_tests::*;
use super::*;
use crate::book_crypto::sqlcipher::is_encrypted_file;
use crate::db::{self, BackendError};

const BOUNDARIES: [FaultStep; 10] = [
    FaultStep::S1,
    FaultStep::S2,
    FaultStep::S3,
    FaultStep::S4,
    FaultStep::S5a,
    FaultStep::S5aRenamed,
    FaultStep::S5b,
    FaultStep::S6,
    FaultStep::S7,
    FaultStep::S8,
];

/// Open the book with a fresh state the way the next start would and compare its contents
/// with `before`. Returns whether it was the encrypted book.
fn reopen_and_compare(m: &Machine, path: &std::path::Path, before: &VerifySnapshot) -> bool {
    let fresh = m.restarted();
    let tmp = db::migration_temp_path(path);
    let encrypted = is_encrypted_file(path).unwrap();
    if encrypted {
        let locked = db::open_book_impl(&fresh.book, path.to_str().unwrap()).unwrap_err();
        assert!(matches!(locked, BackendError::BookLocked), "{locked:?}");
        set_key(&fresh, path);
        db::open_book_impl_keyed(&fresh.book, &fresh.keys, path.to_str().unwrap()).unwrap();
    } else {
        db::open_book_impl(&fresh.book, path.to_str().unwrap()).unwrap();
    }
    assert!(!tmp.exists(), "a stale .enc.tmp is deleted at open");
    let actual = db::with_conn(&fresh.book, |c| {
        VerifySnapshot::capture(c).map_err(|e| BackendError::Sqlite(e.message))
    })
    .unwrap();
    assert_eq!(&actual, before, "contents differ after a crash");
    encrypted
}

fn run_boundary(step: FaultStep, expect_crash_error: bool) -> bool {
    let root = temp_root("fault");
    let m = Machine::new(&root, "a");
    let path = open_local_book(&m, &root);
    db::close_book(&m.book).unwrap();
    let before = snapshot_plain(&path);
    db::open_book_impl(&m.book, path.to_str().unwrap()).unwrap();

    let prepared = prepare(&m, &path).unwrap();
    set_fault(Some(step));
    let result = enable(&m, &prepared, &options(false, false, false));
    set_fault(None);
    assert!(result.is_err(), "{step:?} must stop the enable");
    if expect_crash_error {
        assert_eq!(result.unwrap_err().message, "simulated crash");
    }
    let m2 = m.restarted();
    drop(m);
    reopen_and_compare(&m2, &path, &before)
}

#[test]
fn a_crash_at_every_boundary_leaves_exactly_one_openable_book() {
    let mut outcomes = Vec::new();
    for step in BOUNDARIES {
        outcomes.push((step, run_boundary(step, true)));
    }
    // before the rename the plaintext book survives; from the rename on, the encrypted one
    for (step, encrypted) in outcomes {
        let expect = !matches!(
            step,
            FaultStep::S1 | FaultStep::S2 | FaultStep::S3 | FaultStep::S4 | FaultStep::S5a
        );
        assert_eq!(encrypted, expect, "{step:?}");
    }
}

#[test]
fn disk_full_while_writing_the_encrypted_copy_leaves_the_plaintext_book() {
    let root = temp_root("diskfull");
    let m = Machine::new(&root, "a");
    let path = open_local_book(&m, &root);
    db::close_book(&m.book).unwrap();
    let before = snapshot_plain(&path);
    db::open_book_impl(&m.book, path.to_str().unwrap()).unwrap();
    let prepared = prepare(&m, &path).unwrap();
    set_fault(Some(FaultStep::DiskFull));
    let result = enable(&m, &prepared, &options(false, false, false));
    set_fault(None);
    let e = result.unwrap_err();
    assert_eq!(e.kind, CryptoErrorKind::MigrationFailed);
    assert!(e.message.contains("step 3"), "{}", e.message);
    // cleanup ran: the temp file is gone and the plaintext book is still open and unchanged
    assert!(!db::migration_temp_path(&path).exists());
    assert!(!is_encrypted_file(&path).unwrap());
    assert!(!m.keys.is_unlocked());
    let names = db::with_conn(&m.book, |c| Ok(payee_names(c))).unwrap();
    assert_eq!(names.len(), 2);
    let m2 = m.restarted();
    drop(m);
    assert!(!reopen_and_compare(&m2, &path, &before));
}

#[test]
fn migrating_a_fixture_keeps_the_user_version_and_runs_no_migration_again() {
    let root = temp_root("golden");
    let m = Machine::new(&root, "a");
    let path = open_local_book(&m, &root);
    let latest = db::latest_migration_version();
    let prepared = prepare(&m, &path).unwrap();
    enable(&m, &prepared, &options(false, false, false)).unwrap();
    db::close_book(&m.book).unwrap();

    let backups = path.parent().unwrap().join("backups");
    let count_before = std::fs::read_dir(&backups).unwrap().count();
    let again = m.restarted();
    set_key(&again, &path);
    db::open_book_impl_keyed(&again.book, &again.keys, path.to_str().unwrap()).unwrap();
    let version = db::with_conn(&again.book, |c| db::user_version(c)).unwrap();
    assert_eq!(version, latest);
    assert_eq!(
        std::fs::read_dir(&backups).unwrap().count(),
        count_before,
        "a second open runs no migration, so no pre-migration backup is made"
    );
    assert!(!db::has_unsaved_changes(&again.book).unwrap());
}
