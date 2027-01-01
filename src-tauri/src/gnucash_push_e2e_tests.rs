//! Cross-language push end-to-end (Rust half): the payload JSON is produced by the real TS planner
//! (`tests/core/gnucash-push-e2e.test.ts`); it is written into a temp copy of the invented fixture
//! book through the push command and re-read with the book reader. Invented data only.

use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::Connection;

use crate::gnucash_book::{gnucash_read_book, GnucashBook};
use crate::gnucash_writer::{gnucash_push_transactions, PushPayload};

fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../tests/fixtures/gnucash")
        .join(name)
}

/// Removes the temp directory on drop, so it goes away even when an assert panics.
struct TempDirGuard(PathBuf);

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn gnucash_push_e2e_writes_the_ts_payload_and_reads_it_back() {
    let payload: PushPayload =
        serde_json::from_str(&fs::read_to_string(fixture("push-payload.json")).unwrap()).unwrap();
    assert_eq!(payload.transactions.len(), 3);

    let dir = std::env::temp_dir().join(format!(
        "fin-app-push-e2e-{}",
        uuid::Uuid::new_v4().simple()
    ));
    fs::create_dir_all(&dir).unwrap();
    let _guard = TempDirGuard(dir.clone());
    let book = dir.join("e2e.gnucash");
    Connection::open(&book)
        .unwrap()
        .execute_batch(&fs::read_to_string(fixture("full-book.sql")).unwrap())
        .unwrap();
    let before: GnucashBook = gnucash_read_book(book.display().to_string()).unwrap();

    let result = gnucash_push_transactions(book.display().to_string(), payload.clone()).unwrap();
    assert!(result.verified);
    assert_eq!(result.written.len(), 3);
    assert!(Path::new(&result.backup_path).exists());

    let after: GnucashBook = gnucash_read_book(book.display().to_string()).unwrap();
    assert_eq!(after.transactions.len(), before.transactions.len() + 3);
    for pushed in &payload.transactions {
        let read = after
            .transactions
            .iter()
            .find(|t| t.txn_guid == pushed.txn_guid)
            .expect("pushed transaction is in the book");
        assert_eq!(read.description, pushed.description);
        assert_eq!(read.num, pushed.num);
        assert_eq!(read.post_date[..10], pushed.post_date[..10]);
        let mut want: Vec<(String, i64)> = pushed
            .splits
            .iter()
            .map(|s| (s.account_guid.clone(), s.value_num))
            .collect();
        let mut got: Vec<(String, i64)> = read
            .splits
            .iter()
            .map(|s| (s.account_guid.clone(), s.value_cents))
            .collect();
        want.sort();
        got.sort();
        assert_eq!(got, want, "{}", pushed.description);
    }

    // The Money Market account has a 1000 SCU: the quantity is stored in thousandths.
    let mm = after
        .transactions
        .iter()
        .find(|t| t.txn_guid == payload.transactions[2].txn_guid)
        .unwrap()
        .splits
        .iter()
        .find(|s| s.account_guid == "a0000000000000000000000000000015")
        .unwrap();
    assert_eq!(
        (mm.value_cents, mm.quantity_num, mm.quantity_denom),
        (250_000, 2_500_000, 1000)
    );
}
