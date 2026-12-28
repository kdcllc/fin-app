//! Whole-book GnuCash payload (`GnucashBook`) and the `gnucash_read_book` dispatcher.
//!
//! JSON keys are the serde default snake_case field names and must match
//! `src/core/gnucash-types.ts` exactly. All access is read-only.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::gnucash_reader::{gnucash_probe_book, GnucashBookProbe};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GnucashBookAccount {
    pub guid: String,
    pub name: String,
    pub account_type: String,
    pub parent_guid: Option<String>,
    pub placeholder: bool,
    pub hidden: bool,
    pub description: String,
    pub commodity_namespace: String,
    pub commodity_mnemonic: String,
    pub commodity_fraction: i64,
    pub full_path: String,
    /// CUSIP / exchange code (`cusip` column, `cmdty:xcode`); `None` for currencies or unset.
    #[serde(default)]
    pub commodity_cusip: Option<String>,
    /// Commodity full name (`fullname`, `cmdty:name`); empty for currencies or unset.
    #[serde(default)]
    pub commodity_fullname: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GnucashBookSplit {
    pub split_guid: String,
    pub account_guid: String,
    pub memo: String,
    pub action: String,
    pub value_cents: i64,
    pub reconcile_state: String,
    /// Split quantity as stored: a rational in the account commodity's units.
    #[serde(default)]
    pub quantity_num: i64,
    #[serde(default)]
    pub quantity_denom: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GnucashBookTransaction {
    pub txn_guid: String,
    pub post_date: String,
    pub num: String,
    pub description: String,
    pub currency_mnemonic: String,
    pub splits: Vec<GnucashBookSplit>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GnucashSkippedItem {
    pub kind: String,
    pub guid: Option<String>,
    pub description: String,
    pub reason: String,
}

/// One price-database row: `value` is `commodity` priced in `currency` (mnemonics).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GnucashPrice {
    pub commodity: String,
    pub currency: String,
    /// ISO date `YYYY-MM-DD` (UTC date part).
    pub date: String,
    pub value_num: i64,
    pub value_denom: i64,
    pub source: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GnucashBookCounts {
    pub accounts: u64,
    pub transactions: u64,
    pub prices: u64,
    pub scheduled_transactions: u64,
    pub budgets: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GnucashBook {
    /// `"sqlite"`, `"xml-gzip"` or `"xml"`.
    pub format: String,
    pub root_guid: String,
    pub accounts: Vec<GnucashBookAccount>,
    pub transactions: Vec<GnucashBookTransaction>,
    pub skipped: Vec<GnucashSkippedItem>,
    pub counts: GnucashBookCounts,
    /// The price database (read-only); `counts.prices` still counts every row.
    #[serde(default)]
    pub prices: Vec<GnucashPrice>,
}

/// Read a whole GnuCash book (SQLite, gzip XML or plain XML) read-only.
#[tauri::command]
pub fn gnucash_read_book(path: String) -> Result<GnucashBook, String> {
    read_book_path(&PathBuf::from(path))
}

fn read_book_path(path: &Path) -> Result<GnucashBook, String> {
    match gnucash_probe_book(path.display().to_string()) {
        GnucashBookProbe::Ok { .. } => crate::gnucash_reader::read_book_sqlite(path),
        GnucashBookProbe::Xml => crate::gnucash_xml::read_book_xml(path),
        GnucashBookProbe::Missing => Err(format!("GnuCash book not found: {}", path.display())),
        GnucashBookProbe::Unreadable { detail } => {
            Err(format!("cannot read GnuCash book: {detail}"))
        }
        GnucashBookProbe::UnknownSchema { detail } => {
            Err(format!("unsupported GnuCash schema: {detail}"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    const PROBE_ERROR_PREFIXES: [&str; 3] = [
        "GnuCash book not found:",
        "cannot read GnuCash book:",
        "unsupported GnuCash schema:",
    ];

    fn unique_temp_path(suffix: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("time went backwards")
            .as_nanos();
        std::env::temp_dir().join(format!(
            "fin-app-gnucash-book-{nanos}-{}-{suffix}",
            std::process::id()
        ))
    }

    fn assert_dispatched(result: Result<GnucashBook, String>) {
        if let Err(message) = result {
            assert!(
                !PROBE_ERROR_PREFIXES
                    .iter()
                    .any(|prefix| message.starts_with(prefix)),
                "dispatcher stopped at the probe: {message}"
            );
        }
    }

    #[test]
    fn missing_path_returns_not_found() {
        let path = unique_temp_path("missing.gnucash");
        let err = gnucash_read_book(path.display().to_string()).unwrap_err();
        assert_eq!(err, format!("GnuCash book not found: {}", path.display()));
    }

    #[test]
    fn sqlite_book_dispatches_to_the_sqlite_reader() {
        let path = unique_temp_path("book.db");
        let sql = fs::read_to_string(
            PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("..")
                .join("tests")
                .join("fixtures")
                .join("gnucash")
                .join("fixture-book.sql"),
        )
        .expect("fixture SQL must exist");
        {
            let conn = Connection::open(&path).expect("create temp book");
            conn.execute_batch(&sql).expect("apply fixture SQL");
        }
        assert_dispatched(gnucash_read_book(path.display().to_string()));
        let _ = fs::remove_file(path);
    }

    #[test]
    fn plain_xml_file_dispatches_to_the_xml_reader() {
        let path = unique_temp_path("book.xml");
        fs::write(&path, b"<?xml version=\"1.0\"?><gnc-v2/>").unwrap();
        assert_dispatched(gnucash_read_book(path.display().to_string()));
        let _ = fs::remove_file(path);
    }

    #[test]
    fn gzip_file_dispatches_to_the_xml_reader() {
        let path = unique_temp_path("book.gnucash");
        fs::write(&path, [0x1f_u8, 0x8b, 0x08, 0x00, 0x00, 0x00]).unwrap();
        assert_dispatched(gnucash_read_book(path.display().to_string()));
        let _ = fs::remove_file(path);
    }

    #[test]
    fn book_serializes_with_the_frozen_snake_case_keys() {
        let book = GnucashBook {
            format: "sqlite".to_string(),
            root_guid: "root".to_string(),
            accounts: vec![GnucashBookAccount {
                guid: "a1".to_string(),
                name: "Checking".to_string(),
                account_type: "BANK".to_string(),
                parent_guid: None,
                placeholder: false,
                hidden: false,
                description: String::new(),
                commodity_namespace: "CURRENCY".to_string(),
                commodity_mnemonic: "USD".to_string(),
                commodity_fraction: 100,
                full_path: "Checking".to_string(),
                commodity_cusip: None,
                commodity_fullname: String::new(),
            }],
            transactions: vec![GnucashBookTransaction {
                txn_guid: "t1".to_string(),
                post_date: "2026-01-02".to_string(),
                num: String::new(),
                description: "Test".to_string(),
                currency_mnemonic: "USD".to_string(),
                splits: vec![GnucashBookSplit {
                    split_guid: "s1".to_string(),
                    account_guid: "a1".to_string(),
                    memo: String::new(),
                    action: String::new(),
                    value_cents: -500,
                    reconcile_state: "n".to_string(),
                    quantity_num: -500,
                    quantity_denom: 100,
                }],
            }],
            skipped: vec![GnucashSkippedItem {
                kind: "price".to_string(),
                guid: None,
                description: "p".to_string(),
                reason: "r".to_string(),
            }],
            counts: GnucashBookCounts {
                accounts: 1,
                transactions: 1,
                prices: 1,
                scheduled_transactions: 0,
                budgets: 0,
            },
            prices: vec![GnucashPrice {
                commodity: "EXMP".to_string(),
                currency: "USD".to_string(),
                date: "2026-01-22".to_string(),
                value_num: 10000,
                value_denom: 100,
                source: "user:price-editor".to_string(),
            }],
        };
        let json = serde_json::to_value(&book).unwrap();
        let keys = |v: &serde_json::Value| {
            let mut k: Vec<String> = v.as_object().unwrap().keys().cloned().collect();
            k.sort();
            k
        };
        assert_eq!(
            keys(&json),
            [
                "accounts",
                "counts",
                "format",
                "prices",
                "root_guid",
                "skipped",
                "transactions"
            ]
        );
        assert_eq!(
            keys(&json["accounts"][0]),
            [
                "account_type",
                "commodity_cusip",
                "commodity_fraction",
                "commodity_fullname",
                "commodity_mnemonic",
                "commodity_namespace",
                "description",
                "full_path",
                "guid",
                "hidden",
                "name",
                "parent_guid",
                "placeholder"
            ]
        );
        assert_eq!(
            keys(&json["transactions"][0]),
            [
                "currency_mnemonic",
                "description",
                "num",
                "post_date",
                "splits",
                "txn_guid"
            ]
        );
        assert_eq!(
            keys(&json["transactions"][0]["splits"][0]),
            [
                "account_guid",
                "action",
                "memo",
                "quantity_denom",
                "quantity_num",
                "reconcile_state",
                "split_guid",
                "value_cents"
            ]
        );
        assert_eq!(
            keys(&json["skipped"][0]),
            ["description", "guid", "kind", "reason"]
        );
        assert_eq!(
            keys(&json["counts"]),
            [
                "accounts",
                "budgets",
                "prices",
                "scheduled_transactions",
                "transactions"
            ]
        );
        assert!(json["accounts"][0]["parent_guid"].is_null());
        let back: GnucashBook = serde_json::from_value(json).unwrap();
        assert_eq!(back, book);
    }
}
