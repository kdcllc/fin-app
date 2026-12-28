//! Read-only GnuCash SQLite3 book access — probe, account tree, transactions.
//!
//! All opens use `SQLITE_OPEN_READ_ONLY | SQLITE_OPEN_NO_MUTEX`. Never writes to
//! GnuCash files; never touches `slots` or mutates `versions`.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use rusqlite::{types::ValueRef, Connection, OpenFlags};
use serde::Serialize;

use crate::gnucash_book::{
    GnucashBook, GnucashBookAccount, GnucashBookCounts, GnucashBookSplit, GnucashBookTransaction,
    GnucashPrice, GnucashSkippedItem,
};

/// GnuCash 2.6–5.x SQL books carry this `versions` table value for `Gnucash-Resave`.
pub const SUPPORTED_GNUCASH_RESAVE: i64 = 19920;

const SQLITE_MAGIC: &[u8] = b"SQLite format 3\0";
const GZIP_MAGIC: [u8; 2] = [0x1f, 0x8b];
const XML_PREFIX: &[u8] = b"<?xml";

// ---------------------------------------------------------------------------
// IPC payload types — JSON keys must match `src/core/gnucash-types.ts` exactly.
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(tag = "status")]
pub enum GnucashBookProbe {
    #[serde(rename = "ok")]
    Ok {
        #[serde(rename = "schemaVersion")]
        schema_version: i64,
    },
    #[serde(rename = "xml")]
    Xml,
    #[serde(rename = "unknown-schema")]
    UnknownSchema { detail: String },
    #[serde(rename = "missing")]
    Missing,
    #[serde(rename = "unreadable")]
    Unreadable { detail: String },
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct GnucashAccount {
    pub guid: String,
    pub name: String,
    pub account_type: String,
    pub parent_guid: Option<String>,
    pub placeholder: bool,
    pub commodity_mnemonic: String,
    pub commodity_fraction: i64,
    pub full_path: String,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct GnucashSplit {
    pub split_guid: String,
    pub account_guid: String,
    pub memo: String,
    pub value_cents: i64,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct GnucashTransaction {
    pub txn_guid: String,
    pub post_date: String,
    pub description: String,
    pub splits: Vec<GnucashSplit>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct GnucashTransactionError {
    pub txn_guid: String,
    pub post_date: Option<String>,
    pub description: Option<String>,
    pub reason: String,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct GnucashTransactionList {
    pub transactions: Vec<GnucashTransaction>,
    pub errors: Vec<GnucashTransactionError>,
}

// ---------------------------------------------------------------------------
// Internal row types
// ---------------------------------------------------------------------------

type AccountRow = (String, String, String, Option<String>, bool, String, i64);

// ---------------------------------------------------------------------------
// Connection helpers
// ---------------------------------------------------------------------------

fn gnucash_open_flags() -> OpenFlags {
    OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX
}

fn open_gnucash_readonly(path: &Path) -> Result<Connection, String> {
    Connection::open_with_flags(path, gnucash_open_flags())
        .map_err(|e| format!("cannot open GnuCash book read-only: {e}"))
}

fn read_leading_bytes(path: &Path, n: usize) -> Result<Vec<u8>, std::io::Error> {
    use std::io::Read;
    let mut file = std::fs::File::open(path)?;
    let mut buf = vec![0_u8; n];
    let read = file.read(&mut buf)?;
    buf.truncate(read);
    Ok(buf)
}

fn probe_sqlite_schema(conn: &Connection) -> GnucashBookProbe {
    let resave: Result<i64, rusqlite::Error> = conn.query_row(
        "SELECT table_version FROM versions WHERE table_name = 'Gnucash-Resave'",
        [],
        |row| row.get(0),
    );

    let resave = match resave {
        Ok(v) => v,
        Err(e) => {
            return GnucashBookProbe::Unreadable {
                detail: format!("cannot read Gnucash-Resave version: {e}"),
            };
        }
    };

    if resave != SUPPORTED_GNUCASH_RESAVE {
        return GnucashBookProbe::UnknownSchema {
            detail: resave.to_string(),
        };
    }

    let schema_version: i64 = conn
        .query_row(
            "SELECT table_version FROM versions WHERE table_name = 'Gnucash'",
            [],
            |row| row.get(0),
        )
        .unwrap_or(0);

    GnucashBookProbe::Ok { schema_version }
}

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn gnucash_probe_book(path: String) -> GnucashBookProbe {
    probe_book_path(&PathBuf::from(path))
}

fn probe_book_path(path: &Path) -> GnucashBookProbe {
    if !path.exists() {
        return GnucashBookProbe::Missing;
    }

    if path.is_dir() {
        return GnucashBookProbe::Unreadable {
            detail: "path is a directory, not a file".to_string(),
        };
    }

    let head = match read_leading_bytes(path, 16) {
        Ok(b) => b,
        Err(e) => {
            return GnucashBookProbe::Unreadable {
                detail: format!("cannot read file: {e}"),
            };
        }
    };

    if head.starts_with(SQLITE_MAGIC) {
        let conn = match open_gnucash_readonly(path) {
            Ok(c) => c,
            Err(detail) => return GnucashBookProbe::Unreadable { detail },
        };
        return probe_sqlite_schema(&conn);
    }

    if head.len() >= 2 && head[0] == GZIP_MAGIC[0] && head[1] == GZIP_MAGIC[1] {
        return GnucashBookProbe::Xml;
    }

    if head.starts_with(XML_PREFIX) {
        return GnucashBookProbe::Xml;
    }

    GnucashBookProbe::Unreadable {
        detail: "not a recognized GnuCash sqlite3, gzip, or XML book".to_string(),
    }
}

#[tauri::command]
pub fn gnucash_list_accounts(path: String) -> Result<Vec<GnucashAccount>, String> {
    list_accounts_path(&PathBuf::from(path))
}

fn list_accounts_path(path: &Path) -> Result<Vec<GnucashAccount>, String> {
    ensure_supported_book(path)?;
    let conn = open_gnucash_readonly(path)?;

    let root_template_guid: String = conn
        .query_row("SELECT root_template_guid FROM books LIMIT 1", [], |row| {
            row.get(0)
        })
        .map_err(|e| format!("cannot read books table: {e}"))?;

    let mut stmt = conn
        .prepare(
            "SELECT a.guid, a.name, a.account_type, a.parent_guid, a.placeholder,
                    c.mnemonic, c.fraction
             FROM accounts a
             JOIN commodities c ON c.guid = a.commodity_guid",
        )
        .map_err(|e| format!("account query failed: {e}"))?;

    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, i64>(4)? != 0,
                row.get::<_, String>(5)?,
                row.get::<_, i64>(6)?,
            ))
        })
        .map_err(|e| format!("account query failed: {e}"))?;

    let mut raw: Vec<AccountRow> = Vec::new();
    for row in rows {
        raw.push(row.map_err(|e| format!("account row failed: {e}"))?);
    }

    let guid_parent_pairs: Vec<(String, Option<String>)> = raw
        .iter()
        .map(|(g, _, _, p, ..)| (g.clone(), p.clone()))
        .collect();
    let excluded = template_subtree_guids(&guid_parent_pairs, &root_template_guid);

    let name_by_guid: HashMap<String, String> = raw
        .iter()
        .map(|(g, n, ..)| (g.clone(), n.clone()))
        .collect();
    let parent_by_guid: HashMap<String, Option<String>> = raw
        .iter()
        .map(|(g, _, _, p, ..)| (g.clone(), p.clone()))
        .collect();
    let type_by_guid: HashMap<String, String> = raw
        .iter()
        .map(|(g, _, t, ..)| (g.clone(), t.clone()))
        .collect();

    let mut accounts = Vec::new();
    for (guid, name, account_type, parent_guid, placeholder, mnemonic, fraction) in raw {
        if excluded.contains(&guid) {
            continue;
        }
        let full_path = compute_full_path(&guid, &name_by_guid, &parent_by_guid, &type_by_guid);
        accounts.push(GnucashAccount {
            guid,
            name,
            account_type,
            parent_guid,
            placeholder,
            commodity_mnemonic: mnemonic,
            commodity_fraction: fraction,
            full_path,
        });
    }

    accounts.sort_by(|a, b| a.full_path.cmp(&b.full_path));
    Ok(accounts)
}

fn template_subtree_guids(
    accounts: &[(String, Option<String>)],
    root_template_guid: &str,
) -> HashSet<String> {
    let mut excluded = HashSet::new();
    excluded.insert(root_template_guid.to_string());

    let mut changed = true;
    while changed {
        changed = false;
        for (guid, parent) in accounts {
            if excluded.contains(guid) {
                continue;
            }
            if let Some(pg) = parent {
                if excluded.contains(pg.as_str()) && excluded.insert(guid.clone()) {
                    changed = true;
                }
            }
        }
    }

    excluded
}

/// Colon-joined account path, excluding the root. The walk stops at the account whose
/// `account_type` is `ROOT` (real books name it `Root Account`, never by a fixed name).
pub(crate) fn compute_full_path(
    guid: &str,
    names: &HashMap<String, String>,
    parents: &HashMap<String, Option<String>>,
    types: &HashMap<String, String>,
) -> String {
    let mut parts: Vec<String> = Vec::new();
    let mut current = guid.to_string();

    while let Some(name) = names.get(&current) {
        if types.get(&current).is_some_and(|t| t == "ROOT") {
            break;
        }
        parts.push(name.clone());
        match parents.get(&current).and_then(|p| p.clone()) {
            Some(parent) => current = parent,
            None => break,
        }
    }

    parts.reverse();
    parts.join(":")
}

#[tauri::command]
pub fn gnucash_list_transactions(
    path: String,
    account_guids: Vec<String>,
    from: String,
    to: String,
) -> Result<GnucashTransactionList, String> {
    list_transactions_path(&PathBuf::from(path), &account_guids, &from, &to)
}

fn list_transactions_path(
    path: &Path,
    account_guids: &[String],
    from: &str,
    to: &str,
) -> Result<GnucashTransactionList, String> {
    ensure_supported_book(path)?;
    let conn = open_gnucash_readonly(path)?;

    if account_guids.is_empty() {
        return Ok(GnucashTransactionList {
            transactions: Vec::new(),
            errors: Vec::new(),
        });
    }

    let placeholders = account_guids
        .iter()
        .map(|_| "?")
        .collect::<Vec<_>>()
        .join(", ");

    let sql = format!(
        "SELECT DISTINCT t.guid, t.post_date, COALESCE(t.description, '')
         FROM transactions t
         JOIN splits s ON s.tx_guid = t.guid
         WHERE s.account_guid IN ({placeholders})
         ORDER BY t.post_date, t.guid"
    );

    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("transaction query failed: {e}"))?;

    let params: Vec<&dyn rusqlite::ToSql> = account_guids
        .iter()
        .map(|g| g as &dyn rusqlite::ToSql)
        .collect();

    let txn_rows = stmt
        .query_map(params.as_slice(), |row| {
            Ok((
                row.get::<_, String>(0)?,
                read_post_date_column(row, 1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .map_err(|e| format!("transaction query failed: {e}"))?;

    let fraction_by_account = commodity_fractions_by_account(&conn)?;

    let mut transactions = Vec::new();
    let mut errors = Vec::new();

    for row in txn_rows {
        let (txn_guid, raw_post_date, description) =
            row.map_err(|e| format!("transaction row failed: {e}"))?;

        let post_date = match normalize_post_date(&raw_post_date) {
            Ok(d) => d,
            Err(reason) => {
                errors.push(GnucashTransactionError {
                    txn_guid,
                    post_date: Some(raw_post_date),
                    description: Some(description),
                    reason,
                });
                continue;
            }
        };

        if post_date.as_str() < from || post_date.as_str() > to {
            continue;
        }

        match load_transaction_splits(&conn, &txn_guid, &fraction_by_account) {
            Ok(splits) => {
                transactions.push(GnucashTransaction {
                    txn_guid,
                    post_date,
                    description,
                    splits,
                });
            }
            Err(reason) => {
                errors.push(GnucashTransactionError {
                    txn_guid,
                    post_date: Some(post_date),
                    description: Some(description),
                    reason,
                });
            }
        }
    }

    Ok(GnucashTransactionList {
        transactions,
        errors,
    })
}

fn ensure_supported_book(path: &Path) -> Result<(), String> {
    match probe_book_path(path) {
        GnucashBookProbe::Ok { .. } => Ok(()),
        GnucashBookProbe::Missing => Err("GnuCash book file not found".to_string()),
        GnucashBookProbe::Xml => {
            Err("book is XML format; save as sqlite3 in GnuCash (File → Save As)".to_string())
        }
        GnucashBookProbe::UnknownSchema { detail } => {
            Err(format!("unsupported GnuCash schema version: {detail}"))
        }
        GnucashBookProbe::Unreadable { detail } => {
            Err(format!("cannot read GnuCash book: {detail}"))
        }
    }
}

fn read_post_date_column(row: &rusqlite::Row<'_>, idx: usize) -> rusqlite::Result<String> {
    match row.get_ref(idx)? {
        ValueRef::Text(bytes) => Ok(String::from_utf8_lossy(bytes).into_owned()),
        ValueRef::Integer(n) => Ok(n.to_string()),
        other => Err(rusqlite::Error::InvalidColumnType(
            idx,
            "post_date".to_string(),
            other.data_type(),
        )),
    }
}

/// Normalise a stored `post_date` to `YYYY-MM-DD`. Accepts `YYYY-MM-DD HH:MM:SS`
/// (GnuCash 2.7/3.0+), legacy `YYYYMMDDHHMMSS` / `YYYYMMDD` and the INTEGER form (its decimal
/// text); fields are range-checked (month 01-12, day 01-31, hour 00-23, minute/second 00-59).
pub(crate) fn normalize_post_date(raw: &str) -> Result<String, String> {
    let malformed = || format!("malformed post_date: {raw}");
    let bytes = raw.as_bytes();
    // (year, month, day, optional h/m/s) as ASCII digit slices
    let (y, m, d, time): (&str, &str, &str, Option<(&str, &str, &str)>) =
        if bytes.len() == 19 && is_dashed_timestamp(bytes) {
            (
                &raw[0..4],
                &raw[5..7],
                &raw[8..10],
                Some((&raw[11..13], &raw[14..16], &raw[17..19])),
            )
        } else if (bytes.len() == 14 || bytes.len() == 8) && bytes.iter().all(u8::is_ascii_digit) {
            let time = if bytes.len() == 14 {
                Some((&raw[8..10], &raw[10..12], &raw[12..14]))
            } else {
                None
            };
            (&raw[0..4], &raw[4..6], &raw[6..8], time)
        } else {
            return Err(malformed());
        };
    let in_range = |field: &str, lo: u32, hi: u32| {
        field
            .parse::<u32>()
            .map(|n| (lo..=hi).contains(&n))
            .unwrap_or(false)
    };
    let time_ok = time.is_none_or(|(h, mi, sec)| {
        in_range(h, 0, 23) && in_range(mi, 0, 59) && in_range(sec, 0, 59)
    });
    if !(in_range(m, 1, 12) && in_range(d, 1, 31) && time_ok) {
        return Err(malformed());
    }
    Ok(format!("{y}-{m}-{d}"))
}

fn is_dashed_timestamp(b: &[u8]) -> bool {
    b.iter().enumerate().all(|(i, c)| match i {
        4 | 7 => *c == b'-',
        10 => *c == b' ',
        13 | 16 => *c == b':',
        _ => c.is_ascii_digit(),
    })
}

fn commodity_fractions_by_account(conn: &Connection) -> Result<HashMap<String, i64>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT a.guid, c.fraction FROM accounts a
             JOIN commodities c ON c.guid = a.commodity_guid",
        )
        .map_err(|e| format!("commodity lookup failed: {e}"))?;

    let rows = stmt
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        })
        .map_err(|e| format!("commodity lookup failed: {e}"))?;

    let mut map = HashMap::new();
    for row in rows {
        let (guid, fraction) = row.map_err(|e| format!("commodity row failed: {e}"))?;
        map.insert(guid, fraction);
    }
    Ok(map)
}

/// Convert split `value_num`/`value_denom` to signed integer cents using commodity fraction.
pub(crate) fn value_to_cents(
    value_num: i64,
    value_denom: i64,
    commodity_fraction: i64,
) -> Result<i64, String> {
    if value_denom == 0 {
        return Err("split value_denom is zero".to_string());
    }

    let scaled = value_num
        .checked_mul(commodity_fraction)
        .ok_or_else(|| "value overflow during cent conversion".to_string())?;

    if scaled % value_denom != 0 {
        return Err(format!(
            "inexact rational: {value_num}/{value_denom} cannot be represented at fraction {commodity_fraction}"
        ));
    }

    Ok(scaled / value_denom)
}

fn load_transaction_splits(
    conn: &Connection,
    txn_guid: &str,
    fraction_by_account: &HashMap<String, i64>,
) -> Result<Vec<GnucashSplit>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT guid, account_guid, memo, value_num, value_denom
             FROM splits WHERE tx_guid = ?1",
        )
        .map_err(|e| format!("split query failed: {e}"))?;

    let rows = stmt
        .query_map([txn_guid], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, i64>(4)?,
            ))
        })
        .map_err(|e| format!("split query failed: {e}"))?;

    let mut splits = Vec::new();
    for row in rows {
        let (split_guid, account_guid, memo, value_num, value_denom) =
            row.map_err(|e| format!("split row failed: {e}"))?;

        if split_guid.is_empty() {
            return Err("split has empty guid".to_string());
        }

        let fraction = fraction_by_account
            .get(&account_guid)
            .copied()
            .ok_or_else(|| format!("unknown account guid on split: {account_guid}"))?;

        let value_cents = value_to_cents(value_num, value_denom, fraction)?;

        splits.push(GnucashSplit {
            split_guid,
            account_guid,
            memo,
            value_cents,
        });
    }

    if splits.len() < 2 {
        return Err(format!(
            "transaction {txn_guid} has fewer than 2 splits (malformed)"
        ));
    }

    Ok(splits)
}

pub(crate) const SKIP_REASON_TEMPLATE: &str =
    "template transaction of a scheduled transaction (not a real transaction)";
pub(crate) const SKIP_REASON_ORPHAN: &str = "orphan splits: no transaction row";
pub(crate) const SKIP_REASON_SCHEDULED: &str = "scheduled transactions are not imported";
pub(crate) const SKIP_REASON_BUDGET: &str = "budgets are not imported";
/// Reason for a price-database row that cannot be represented (the rest are returned).
pub(crate) const SKIP_REASON_PRICE_MALFORMED: &str = "price row cannot be read";

/// Whether the commodity namespace is a currency (`CURRENCY`, or the legacy `ISO4217`).
pub(crate) fn is_currency_namespace(namespace: &str) -> bool {
    namespace == "CURRENCY" || namespace == "ISO4217"
}

/// Stable order of the price list, identical for both backends.
pub(crate) fn sort_prices(prices: &mut [GnucashPrice]) {
    prices.sort_by(|a, b| {
        (
            &a.date,
            &a.commodity,
            &a.currency,
            &a.source,
            a.value_num,
            a.value_denom,
        )
            .cmp(&(
                &b.date,
                &b.commodity,
                &b.currency,
                &b.source,
                b.value_num,
                b.value_denom,
            ))
    });
}

/// One non-template GnuCash transaction row before its splits are validated.
struct RawTxn {
    guid: String,
    currency_mnemonic: String,
    num: String,
    post_date: String,
    description: String,
}

/// One split row as stored.
struct RawSplit {
    guid: String,
    account_guid: String,
    memo: String,
    action: String,
    reconcile_state: String,
    value_num: i64,
    value_denom: i64,
    quantity_num: i64,
    quantity_denom: i64,
}

fn table_exists(conn: &Connection, name: &str) -> Result<bool, String> {
    conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
        [name],
        |row| row.get::<_, i64>(0),
    )
    .map(|n| n != 0)
    .map_err(|e| format!("cannot inspect GnuCash schema: {e}"))
}

fn count_rows(conn: &Connection, table: &str) -> Result<u64, String> {
    if !table_exists(conn, table)? {
        return Ok(0);
    }
    conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
        row.get::<_, i64>(0)
    })
    .map(|n| n as u64)
    .map_err(|e| format!("cannot count {table}: {e}"))
}

/// `(guid, name)` rows of an optional table (`schedxactions`, `budgets`).
fn optional_guid_name_rows(
    conn: &Connection,
    table: &str,
) -> Result<Vec<(String, String)>, String> {
    if !table_exists(conn, table)? {
        return Ok(Vec::new());
    }
    let mut stmt = conn
        .prepare(&format!(
            "SELECT guid, COALESCE(name, '') FROM {table} ORDER BY guid"
        ))
        .map_err(|e| format!("{table} query failed: {e}"))?;
    let rows = stmt
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|e| format!("{table} query failed: {e}"))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| format!("{table} row failed: {e}"))?);
    }
    Ok(out)
}

/// Validate one transaction's splits and convert them; `Err` is the skip reason.
fn build_book_splits(
    txn_guid: &str,
    raw: Vec<RawSplit>,
    known_accounts: &HashSet<String>,
) -> Result<Vec<GnucashBookSplit>, String> {
    if raw.len() < 2 {
        return Err(format!(
            "transaction {txn_guid} has fewer than 2 splits (malformed)"
        ));
    }
    let mut splits = Vec::with_capacity(raw.len());
    for split in raw {
        if !known_accounts.contains(&split.account_guid) {
            return Err(format!(
                "unknown account guid on split: {}",
                split.account_guid
            ));
        }
        // `value` is in the transaction currency: exact cents, independent of the account scu.
        let value_cents = value_to_cents(split.value_num, split.value_denom, 100)?;
        splits.push(GnucashBookSplit {
            split_guid: split.guid,
            account_guid: split.account_guid,
            memo: split.memo,
            action: split.action,
            value_cents,
            reconcile_state: split.reconcile_state,
            quantity_num: split.quantity_num,
            quantity_denom: split.quantity_denom,
        });
    }
    splits.sort_by(|a, b| a.split_guid.cmp(&b.split_guid));
    Ok(splits)
}

/// Read a whole GnuCash SQLite book (read-only) into a [`GnucashBook`].
pub(crate) fn read_book_sqlite(path: &Path) -> Result<GnucashBook, String> {
    ensure_supported_book(path)?;
    let conn = open_gnucash_readonly(path)?;

    let (root_guid, root_template_guid): (String, String) = conn
        .query_row(
            "SELECT root_account_guid, root_template_guid FROM books LIMIT 1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|e| format!("cannot read books table: {e}"))?;

    // --- accounts (LEFT JOIN: the root has no commodity in real books) ---
    struct RawAccount {
        guid: String,
        name: String,
        account_type: String,
        parent_guid: Option<String>,
        placeholder: bool,
        hidden: bool,
        description: String,
        namespace: String,
        mnemonic: String,
        scu: i64,
        cusip: Option<String>,
        fullname: String,
    }
    let mut stmt = conn
        .prepare(
            "SELECT a.guid, a.name, a.account_type, a.parent_guid,
                    COALESCE(a.placeholder, 0), COALESCE(a.hidden, 0),
                    COALESCE(a.description, ''),
                    COALESCE(c.namespace, ''), COALESCE(c.mnemonic, ''),
                    COALESCE(a.commodity_scu, 0), c.cusip, COALESCE(c.fullname, '')
             FROM accounts a
             LEFT JOIN commodities c ON c.guid = a.commodity_guid",
        )
        .map_err(|e| format!("account query failed: {e}"))?;
    let rows = stmt
        .query_map([], |row| {
            Ok(RawAccount {
                guid: row.get(0)?,
                name: row.get(1)?,
                account_type: row.get(2)?,
                parent_guid: row.get(3)?,
                placeholder: row.get::<_, i64>(4)? != 0,
                hidden: row.get::<_, i64>(5)? != 0,
                description: row.get(6)?,
                namespace: row.get(7)?,
                mnemonic: row.get(8)?,
                scu: row.get(9)?,
                cusip: row.get(10)?,
                fullname: row.get(11)?,
            })
        })
        .map_err(|e| format!("account query failed: {e}"))?;
    let mut raw_accounts = Vec::new();
    for row in rows {
        raw_accounts.push(row.map_err(|e| format!("account row failed: {e}"))?);
    }

    let pairs: Vec<(String, Option<String>)> = raw_accounts
        .iter()
        .map(|a| (a.guid.clone(), a.parent_guid.clone()))
        .collect();
    let template_accounts = template_subtree_guids(&pairs, &root_template_guid);

    let names: HashMap<String, String> = raw_accounts
        .iter()
        .map(|a| (a.guid.clone(), a.name.clone()))
        .collect();
    let parents: HashMap<String, Option<String>> = raw_accounts
        .iter()
        .map(|a| (a.guid.clone(), a.parent_guid.clone()))
        .collect();
    let types: HashMap<String, String> = raw_accounts
        .iter()
        .map(|a| (a.guid.clone(), a.account_type.clone()))
        .collect();

    let mut known_accounts: HashSet<String> = HashSet::new();
    let mut accounts: Vec<GnucashBookAccount> = Vec::new();
    for a in raw_accounts {
        if template_accounts.contains(&a.guid) {
            continue;
        }
        known_accounts.insert(a.guid.clone());
        let full_path = compute_full_path(&a.guid, &names, &parents, &types);
        let currency = is_currency_namespace(&a.namespace);
        let namespace = if a.namespace == "ISO4217" {
            "CURRENCY".to_string()
        } else {
            a.namespace
        };
        // Names and codes are only meaningful for securities (parity with the XML reader).
        let (cusip, fullname) = if currency {
            (None, String::new())
        } else {
            (a.cusip.filter(|c| !c.trim().is_empty()), a.fullname)
        };
        accounts.push(GnucashBookAccount {
            guid: a.guid,
            name: a.name,
            account_type: a.account_type,
            parent_guid: a.parent_guid,
            placeholder: a.placeholder,
            hidden: a.hidden,
            description: a.description,
            commodity_namespace: namespace,
            commodity_mnemonic: a.mnemonic,
            commodity_fraction: a.scu,
            full_path,
            commodity_cusip: cusip,
            commodity_fullname: fullname,
        });
    }
    accounts.sort_by(|a, b| a.full_path.cmp(&b.full_path).then(a.guid.cmp(&b.guid)));

    // --- splits, grouped by transaction ---
    let mut stmt = conn
        .prepare(
            "SELECT guid, tx_guid, account_guid, COALESCE(memo, ''), COALESCE(action, ''),
                    COALESCE(reconcile_state, 'n'), value_num, value_denom,
                    quantity_num, quantity_denom
             FROM splits ORDER BY guid",
        )
        .map_err(|e| format!("split query failed: {e}"))?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(1)?,
                RawSplit {
                    guid: row.get(0)?,
                    account_guid: row.get(2)?,
                    memo: row.get(3)?,
                    action: row.get(4)?,
                    reconcile_state: row.get(5)?,
                    value_num: row.get(6)?,
                    value_denom: row.get(7)?,
                    quantity_num: row.get(8)?,
                    quantity_denom: row.get(9)?,
                },
            ))
        })
        .map_err(|e| format!("split query failed: {e}"))?;
    let mut splits_by_txn: HashMap<String, Vec<RawSplit>> = HashMap::new();
    for row in rows {
        let (tx_guid, split) = row.map_err(|e| format!("split row failed: {e}"))?;
        splits_by_txn.entry(tx_guid).or_default().push(split);
    }

    // --- transactions ---
    let mut stmt = conn
        .prepare(
            "SELECT t.guid, COALESCE(c.mnemonic, ''), COALESCE(t.num, ''), t.post_date,
                    COALESCE(t.description, '')
             FROM transactions t
             LEFT JOIN commodities c ON c.guid = t.currency_guid",
        )
        .map_err(|e| format!("transaction query failed: {e}"))?;
    let rows = stmt
        .query_map([], |row| {
            let post_date = match row.get_ref(3)? {
                ValueRef::Text(bytes) => String::from_utf8_lossy(bytes).into_owned(),
                ValueRef::Integer(n) => n.to_string(),
                _ => String::new(),
            };
            Ok(RawTxn {
                guid: row.get(0)?,
                currency_mnemonic: row.get(1)?,
                num: row.get(2)?,
                post_date,
                description: row.get(4)?,
            })
        })
        .map_err(|e| format!("transaction query failed: {e}"))?;
    let mut raw_txns = Vec::new();
    for row in rows {
        raw_txns.push(row.map_err(|e| format!("transaction row failed: {e}"))?);
    }

    let mut transactions: Vec<GnucashBookTransaction> = Vec::new();
    let mut skipped_txns: Vec<(String, GnucashSkippedItem)> = Vec::new();
    let mut template_items: Vec<GnucashSkippedItem> = Vec::new();
    let mut non_template_count: u64 = 0;

    for txn in raw_txns {
        let raw_splits = splits_by_txn.remove(&txn.guid).unwrap_or_default();
        if raw_splits
            .iter()
            .any(|s| template_accounts.contains(&s.account_guid))
        {
            template_items.push(GnucashSkippedItem {
                kind: "template_transaction".to_string(),
                guid: Some(txn.guid),
                description: txn.description,
                reason: SKIP_REASON_TEMPLATE.to_string(),
            });
            continue;
        }
        non_template_count += 1;

        let converted = normalize_post_date(&txn.post_date).and_then(|post_date| {
            build_book_splits(&txn.guid, raw_splits, &known_accounts)
                .map(|splits| (post_date, splits))
        });
        match converted {
            Ok((post_date, splits)) => transactions.push(GnucashBookTransaction {
                txn_guid: txn.guid,
                post_date,
                num: txn.num,
                description: txn.description,
                currency_mnemonic: txn.currency_mnemonic,
                splits,
            }),
            Err(reason) => skipped_txns.push((
                txn.post_date,
                GnucashSkippedItem {
                    kind: "transaction".to_string(),
                    guid: Some(txn.guid),
                    description: txn.description,
                    reason,
                },
            )),
        }
    }
    // Splits whose transaction row is missing are reported, never dropped silently.
    let mut orphan_guids: Vec<String> = splits_by_txn.into_keys().collect();
    orphan_guids.sort();
    let orphan_items: Vec<GnucashSkippedItem> = orphan_guids
        .into_iter()
        .map(|tx_guid| GnucashSkippedItem {
            kind: "transaction".to_string(),
            guid: Some(tx_guid),
            description: String::new(),
            reason: SKIP_REASON_ORPHAN.to_string(),
        })
        .collect();
    transactions.sort_by(|a, b| {
        a.post_date
            .cmp(&b.post_date)
            .then(a.txn_guid.cmp(&b.txn_guid))
    });
    skipped_txns.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.guid.cmp(&b.1.guid)));
    template_items.sort_by(|a, b| a.guid.cmp(&b.guid));

    // --- other unsupported data ---
    let scheduled = optional_guid_name_rows(&conn, "schedxactions")?;
    let budgets = optional_guid_name_rows(&conn, "budgets")?;
    let price_count = count_rows(&conn, "prices")?;
    let (prices, malformed_prices) = read_prices_sqlite(&conn)?;

    let mut skipped: Vec<GnucashSkippedItem> =
        skipped_txns.into_iter().map(|(_, item)| item).collect();
    skipped.extend(orphan_items);
    skipped.extend(template_items);
    for (guid, name) in &scheduled {
        skipped.push(GnucashSkippedItem {
            kind: "scheduled_transaction".to_string(),
            guid: Some(guid.clone()),
            description: name.clone(),
            reason: SKIP_REASON_SCHEDULED.to_string(),
        });
    }
    for (guid, name) in &budgets {
        skipped.push(GnucashSkippedItem {
            kind: "budget".to_string(),
            guid: Some(guid.clone()),
            description: name.clone(),
            reason: SKIP_REASON_BUDGET.to_string(),
        });
    }
    // Prices are returned in `prices`; only unreadable rows are reported as skipped.
    skipped.extend(malformed_prices);

    let counts = GnucashBookCounts {
        accounts: accounts.len() as u64,
        transactions: non_template_count,
        prices: price_count,
        scheduled_transactions: scheduled.len() as u64,
        budgets: budgets.len() as u64,
    };

    Ok(GnucashBook {
        format: "sqlite".to_string(),
        root_guid,
        accounts,
        transactions,
        skipped,
        counts,
        prices,
    })
}

/// The `prices` table (read-only), as returned prices plus skip items for unreadable rows.
fn read_prices_sqlite(
    conn: &Connection,
) -> Result<(Vec<GnucashPrice>, Vec<GnucashSkippedItem>), String> {
    if !table_exists(conn, "prices")? {
        return Ok((Vec::new(), Vec::new()));
    }
    let mut stmt = conn
        .prepare(
            "SELECT p.guid, COALESCE(c.mnemonic, ''), COALESCE(cur.mnemonic, ''), p.date,
                    COALESCE(p.source, ''), p.value_num, p.value_denom
             FROM prices p
             LEFT JOIN commodities c ON c.guid = p.commodity_guid
             LEFT JOIN commodities cur ON cur.guid = p.currency_guid",
        )
        .map_err(|e| format!("price query failed: {e}"))?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                read_post_date_column(row, 3)?,
                row.get::<_, String>(4)?,
                row.get::<_, i64>(5)?,
                row.get::<_, i64>(6)?,
            ))
        })
        .map_err(|e| format!("price query failed: {e}"))?;
    let mut prices = Vec::new();
    let mut malformed = Vec::new();
    for row in rows {
        let (guid, commodity, currency, raw_date, source, value_num, value_denom) =
            row.map_err(|e| format!("price row failed: {e}"))?;
        match normalize_post_date(&raw_date) {
            Ok(date) if value_denom != 0 && !commodity.is_empty() && !currency.is_empty() => {
                prices.push(GnucashPrice {
                    commodity,
                    currency,
                    date,
                    value_num,
                    value_denom,
                    source,
                });
            }
            _ => malformed.push(GnucashSkippedItem {
                kind: "price".to_string(),
                guid: Some(guid),
                description: format!("{commodity}/{currency} {raw_date}"),
                reason: SKIP_REASON_PRICE_MALFORMED.to_string(),
            }),
        }
    }
    sort_prices(&mut prices);
    malformed.sort_by(|a, b| a.guid.cmp(&b.guid));
    Ok((prices, malformed))
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::OpenFlags;
    use serde_json::Value;
    use sha2::{Digest, Sha256};
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_temp_path(suffix: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("time went backwards")
            .as_nanos();
        std::env::temp_dir().join(format!(
            "fin-app-gnucash-{nanos}-{}-{suffix}",
            std::process::id()
        ))
    }

    fn fixture_sql_path() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("tests")
            .join("fixtures")
            .join("gnucash")
            .join("fixture-book.sql")
    }

    fn build_temp_book() -> PathBuf {
        let book_path = unique_temp_path("book.db");
        let sql = fs::read_to_string(fixture_sql_path()).expect("fixture SQL must exist");
        {
            let conn = Connection::open(&book_path).expect("create temp book");
            conn.execute_batch(&sql).expect("apply fixture SQL");
        }
        book_path
    }

    fn file_sha256(path: &Path) -> String {
        let bytes = fs::read(path).expect("read book bytes");
        Sha256::digest(bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    }

    fn probe_json(probe: &GnucashBookProbe) -> Value {
        serde_json::to_value(probe).expect("probe serializes")
    }

    // --- probe matrix ---

    #[test]
    fn gnucash_probe_sqlite_ok() {
        let book = build_temp_book();
        let probe = gnucash_probe_book(book.display().to_string());
        assert_eq!(
            probe,
            GnucashBookProbe::Ok {
                schema_version: 5_000_000
            }
        );
        let j = probe_json(&probe);
        assert_eq!(j["status"], "ok");
        assert_eq!(j["schemaVersion"], 5_000_000);
        assert!(j.get("schema_version").is_none());
        let _ = fs::remove_file(book);
    }

    #[test]
    fn gnucash_probe_wrong_resave() {
        let book = build_temp_book();
        {
            let conn = Connection::open(&book).expect("open for patch");
            conn.execute(
                "UPDATE versions SET table_version = 19919 WHERE table_name = 'Gnucash-Resave'",
                [],
            )
            .expect("patch resave");
        }
        let probe = gnucash_probe_book(book.display().to_string());
        assert!(matches!(
            probe,
            GnucashBookProbe::UnknownSchema { detail } if detail == "19919"
        ));
        let _ = fs::remove_file(book);
    }

    #[test]
    fn gnucash_probe_missing() {
        let missing = unique_temp_path("missing.db");
        let probe = gnucash_probe_book(missing.display().to_string());
        assert_eq!(probe, GnucashBookProbe::Missing);
    }

    #[test]
    fn gnucash_probe_gzip_xml() {
        let path = unique_temp_path("gzip.gnucash");
        fs::write(&path, [0x1f, 0x8b, 0x08, 0x00]).expect("write gzip magic");
        assert_eq!(
            gnucash_probe_book(path.display().to_string()),
            GnucashBookProbe::Xml
        );
        let _ = fs::remove_file(path);
    }

    #[test]
    fn gnucash_probe_plain_xml() {
        let path = unique_temp_path("plain.xml");
        fs::write(&path, "<?xml version=\"1.0\"?>").expect("write xml prefix");
        assert_eq!(
            gnucash_probe_book(path.display().to_string()),
            GnucashBookProbe::Xml
        );
        let _ = fs::remove_file(path);
    }

    #[test]
    fn gnucash_probe_garbage() {
        let path = unique_temp_path("garbage.bin");
        fs::write(&path, "not a gnucash book").expect("write garbage");
        let probe = gnucash_probe_book(path.display().to_string());
        assert!(matches!(probe, GnucashBookProbe::Unreadable { .. }));
        let _ = fs::remove_file(path);
    }

    #[test]
    fn gnucash_probe_empty_file() {
        let path = unique_temp_path("empty.db");
        fs::write(&path, []).expect("write empty");
        let probe = gnucash_probe_book(path.display().to_string());
        assert!(matches!(probe, GnucashBookProbe::Unreadable { .. }));
        let _ = fs::remove_file(path);
    }

    // --- read-only ---

    #[test]
    fn gnucash_readonly_write_attempt_fails() {
        let book = build_temp_book();
        let conn = open_gnucash_readonly(&book).expect("readonly open");
        let result = conn.execute("INSERT INTO accounts (guid) VALUES ('x')", []);
        assert!(result.is_err(), "write on read-only connection must fail");
        let _ = fs::remove_file(book);
    }

    #[test]
    fn gnucash_readonly_book_bytes_unchanged_after_all_commands() {
        let book = build_temp_book();
        let before = file_sha256(&book);
        let path = book.display().to_string();

        let _ = gnucash_probe_book(path.clone());
        let _ = gnucash_list_accounts(path.clone());
        let _ = gnucash_list_transactions(
            path,
            vec!["a0000000000000000000000000000002".to_string()],
            "2026-01-01".to_string(),
            "2026-02-28".to_string(),
        );

        assert_eq!(before, file_sha256(&book));
        let _ = fs::remove_file(book);
    }

    #[test]
    fn gnucash_open_flags_are_readonly_no_mutex() {
        let flags = gnucash_open_flags();
        assert!(flags.contains(OpenFlags::SQLITE_OPEN_READ_ONLY));
        assert!(flags.contains(OpenFlags::SQLITE_OPEN_NO_MUTEX));
        assert!(!flags.contains(OpenFlags::SQLITE_OPEN_CREATE));
    }

    // --- accounts ---

    #[test]
    fn gnucash_list_accounts_tree_and_paths() {
        let book = build_temp_book();
        let accounts = gnucash_list_accounts(book.display().to_string()).expect("list accounts");

        assert!(!accounts.is_empty());

        let electric = accounts
            .iter()
            .find(|a| a.full_path == "Expenses:Utilities:Electric")
            .expect("Electric account");
        assert_eq!(electric.account_type, "EXPENSE");
        assert_eq!(electric.commodity_fraction, 100);
        assert_eq!(electric.commodity_mnemonic, "USD");

        let checking = accounts
            .iter()
            .find(|a| a.name.contains("9002"))
            .expect("Checking account");
        assert_eq!(checking.account_type, "BANK");
        assert_eq!(checking.full_path, "Assets:Checking …9002");

        let visa = accounts
            .iter()
            .find(|a| a.full_path == "Liabilities:Visa")
            .expect("Visa");
        assert_eq!(visa.account_type, "CREDIT");

        let groceries = accounts
            .iter()
            .find(|a| a.full_path == "Expenses:Groceries")
            .expect("Groceries");
        assert_eq!(groceries.account_type, "EXPENSE");

        let salary = accounts
            .iter()
            .find(|a| a.full_path == "Income:Salary")
            .expect("Salary");
        assert_eq!(salary.account_type, "INCOME");

        for acct in &accounts {
            assert!(!acct.full_path.contains("ROOT-template"));
            assert!(!acct.name.contains("Template Electric"));
        }

        let sample = &accounts[0];
        let j = serde_json::to_value(sample).expect("account json");
        for key in [
            "guid",
            "name",
            "account_type",
            "parent_guid",
            "placeholder",
            "commodity_mnemonic",
            "commodity_fraction",
            "full_path",
        ] {
            assert!(j.get(key).is_some(), "missing key {key}");
        }

        let _ = fs::remove_file(book);
    }

    #[test]
    fn gnucash_fixture_gnclock_empty() {
        let book = build_temp_book();
        let conn = Connection::open(&book).expect("open");
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM gnclock", [], |r| r.get(0))
            .expect("count gnclock");
        assert_eq!(count, 0);
        let _ = fs::remove_file(book);
    }

    // --- transactions ---

    const CHECKING: &str = "a0000000000000000000000000000002";
    const GROCERIES: &str = "a0000000000000000000000000000008";
    const VISA: &str = "a0000000000000000000000000000004";

    #[test]
    fn gnucash_list_transactions_date_normalization() {
        let book = build_temp_book();
        let list = gnucash_list_transactions(
            book.display().to_string(),
            vec![CHECKING.to_string()],
            "2026-01-08".to_string(),
            "2026-01-08".to_string(),
        )
        .expect("list txns");

        let txn = list
            .transactions
            .iter()
            .find(|t| t.description == "Electric bill Jan")
            .expect("Jan 8 electric txn");
        assert_eq!(txn.post_date, "2026-01-08");
        let _ = fs::remove_file(book);
    }

    #[test]
    fn gnucash_list_transactions_windowing() {
        let book = build_temp_book();
        let jan = gnucash_list_transactions(
            book.display().to_string(),
            vec![CHECKING.to_string()],
            "2026-01-01".to_string(),
            "2026-01-31".to_string(),
        )
        .expect("jan txns");
        let feb = gnucash_list_transactions(
            book.display().to_string(),
            vec![CHECKING.to_string()],
            "2026-02-01".to_string(),
            "2026-02-28".to_string(),
        )
        .expect("feb txns");

        assert_eq!(jan.transactions.len(), 7);
        assert_eq!(feb.transactions.len(), 4);
        let _ = fs::remove_file(book);
    }

    #[test]
    fn gnucash_list_transactions_all_splits_pin_a() {
        let book = build_temp_book();
        let list = gnucash_list_transactions(
            book.display().to_string(),
            vec![CHECKING.to_string()],
            "2026-01-10".to_string(),
            "2026-01-10".to_string(),
        )
        .expect("list txns");

        let txn = list
            .transactions
            .iter()
            .find(|t| t.description == "Groceries Jan 10")
            .expect("groceries txn");

        assert_eq!(txn.splits.len(), 2);
        let account_guids: HashSet<_> =
            txn.splits.iter().map(|s| s.account_guid.as_str()).collect();
        assert!(account_guids.contains(CHECKING));
        assert!(account_guids.contains(GROCERIES));
        let _ = fs::remove_file(book);
    }

    #[test]
    fn gnucash_list_transactions_edge_amount_1067391() {
        let book = build_temp_book();
        let list = gnucash_list_transactions(
            book.display().to_string(),
            vec![VISA.to_string()],
            "2026-02-05".to_string(),
            "2026-02-05".to_string(),
        )
        .expect("list txns");

        let txn = list
            .transactions
            .iter()
            .find(|t| t.description == "Large purchase")
            .expect("large purchase");

        let visa_split = txn
            .splits
            .iter()
            .find(|s| s.account_guid == VISA)
            .expect("visa split");
        assert_eq!(visa_split.value_cents, -1_067_391);

        let grocery_split = txn
            .splits
            .iter()
            .find(|s| s.account_guid == GROCERIES)
            .expect("grocery split");
        assert_eq!(grocery_split.value_cents, 1_067_391);
        let _ = fs::remove_file(book);
    }

    #[test]
    fn gnucash_list_transactions_edge_amount_penny() {
        let book = build_temp_book();
        let list = gnucash_list_transactions(
            book.display().to_string(),
            vec![CHECKING.to_string()],
            "2026-01-20".to_string(),
            "2026-01-20".to_string(),
        )
        .expect("list txns");

        let txn = list
            .transactions
            .iter()
            .find(|t| t.description == "Penny purchase")
            .expect("penny txn");

        let checking_split = txn
            .splits
            .iter()
            .find(|s| s.account_guid == CHECKING)
            .expect("checking split");
        assert_eq!(checking_split.value_cents, -1);

        let grocery_split = txn
            .splits
            .iter()
            .find(|s| s.account_guid == GROCERIES)
            .expect("grocery split");
        assert_eq!(grocery_split.value_cents, 1);
        let _ = fs::remove_file(book);
    }

    #[test]
    fn gnucash_list_transactions_inexact_rational_in_errors() {
        let book = build_temp_book();
        let list = gnucash_list_transactions(
            book.display().to_string(),
            vec![CHECKING.to_string()],
            "2026-02-01".to_string(),
            "2026-02-28".to_string(),
        )
        .expect("list txns");

        assert!(!list.transactions.is_empty());
        assert_eq!(list.errors.len(), 1);

        let err = &list.errors[0];
        assert_eq!(err.txn_guid, "t0000000000000000000000000000000d");
        assert_eq!(err.post_date.as_deref(), Some("2026-02-20"));
        assert_eq!(err.description.as_deref(), Some("Inexact rational txn"));
        assert!(err.reason.contains("inexact rational"));

        assert!(!list
            .transactions
            .iter()
            .any(|t| t.txn_guid == "t0000000000000000000000000000000d"));
        let _ = fs::remove_file(book);
    }

    #[test]
    fn gnucash_transaction_list_json_shape() {
        let book = build_temp_book();
        let list = gnucash_list_transactions(
            book.display().to_string(),
            vec![CHECKING.to_string()],
            "2026-01-08".to_string(),
            "2026-01-08".to_string(),
        )
        .expect("list txns");

        let j = serde_json::to_value(&list).expect("json");
        assert!(j.get("transactions").is_some());
        assert!(j.get("errors").is_some());

        let txn = &j["transactions"][0];
        for key in ["txn_guid", "post_date", "description", "splits"] {
            assert!(txn.get(key).is_some(), "missing {key}");
        }
        let split = &txn["splits"][0];
        for key in ["split_guid", "account_guid", "memo", "value_cents"] {
            assert!(split.get(key).is_some(), "missing split key {key}");
        }
        assert!(split["value_cents"].is_i64());

        let _ = fs::remove_file(book);
    }

    #[test]
    fn gnucash_supported_resave_constant() {
        assert_eq!(SUPPORTED_GNUCASH_RESAVE, 19920);
    }

    #[test]
    fn gnucash_value_to_cents_exact_and_inexact() {
        assert_eq!(value_to_cents(-1067391, 100, 100).unwrap(), -1067391);
        assert_eq!(value_to_cents(1, 100, 100).unwrap(), 1);
        assert!(value_to_cents(1, 3, 100).is_err());
        assert!(value_to_cents(1, 0, 100).is_err());
    }

    // --- full-book reader ---

    fn full_book_sql_path() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("tests")
            .join("fixtures")
            .join("gnucash")
            .join("full-book.sql")
    }

    fn golden_path() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("tests")
            .join("fixtures")
            .join("gnucash")
            .join("full-book-output.json")
    }

    fn build_full_book() -> PathBuf {
        let book_path = unique_temp_path("full-book.db");
        let sql = fs::read_to_string(full_book_sql_path()).expect("full-book SQL must exist");
        {
            let conn = Connection::open(&book_path).expect("create temp book");
            conn.execute_batch(&sql).expect("apply full-book SQL");
        }
        book_path
    }

    fn book_json(book: GnucashBook) -> Value {
        serde_json::to_value(book).expect("book json")
    }

    fn golden() -> Value {
        let text = fs::read_to_string(golden_path()).expect("golden output must exist");
        serde_json::from_str(&text).expect("golden is JSON")
    }

    #[test]
    fn full_book_matches_golden() {
        let book = build_full_book();
        let result = read_book_sqlite(&book).expect("read full book");
        let actual = book_json(result);
        if std::env::var("UPDATE_GOLDEN").is_ok() {
            let text = serde_json::to_string_pretty(&actual).expect("golden json");
            fs::write(golden_path(), format!("{text}\n")).expect("write golden");
        }
        assert_eq!(actual, golden());
        let _ = fs::remove_file(book);
    }

    #[test]
    fn full_book_root_has_no_commodity_and_empty_path() {
        let g = golden();
        let accounts = g["accounts"].as_array().unwrap();
        for a in accounts {
            let path = a["full_path"].as_str().unwrap();
            assert!(!path.starts_with("Root Account"), "path {path}");
        }
        let root = accounts
            .iter()
            .find(|a| a["account_type"] == "ROOT")
            .expect("root entry");
        assert_eq!(root["name"], "Root Account");
        assert_eq!(root["full_path"], "");
        assert_eq!(root["commodity_namespace"], "");
        assert_eq!(root["commodity_mnemonic"], "");
        assert_eq!(root["commodity_fraction"], 0);
        assert_eq!(g["root_guid"], root["guid"]);
        assert!(accounts.iter().all(|a| a["name"] != "Template Root"));
    }

    #[test]
    fn normalize_post_date_accepts_both_stored_forms() {
        assert_eq!(
            normalize_post_date("2026-01-08 10:59:00").unwrap(),
            "2026-01-08"
        );
        assert_eq!(normalize_post_date("20260108105900").unwrap(), "2026-01-08");
        assert_eq!(normalize_post_date("20260108").unwrap(), "2026-01-08");
        assert!(normalize_post_date("2026/01/08").is_err());
        assert!(normalize_post_date("garbage").is_err());
        assert!(normalize_post_date("2026-01-08").is_err());
        assert!(normalize_post_date("").is_err());
    }

    #[test]
    fn full_book_read_leaves_file_bytes_unchanged() {
        let book = build_full_book();
        let before = file_sha256(&book);
        read_book_sqlite(&book).expect("read full book");
        assert_eq!(before, file_sha256(&book));
        let _ = fs::remove_file(book);
    }

    #[test]
    fn full_book_every_skip_kind_present_and_counts_reconcile() {
        let book = build_full_book();
        let b = read_book_sqlite(&book).expect("read full book");
        for kind in [
            "transaction",
            "template_transaction",
            "scheduled_transaction",
            "budget",
        ] {
            let item = b
                .skipped
                .iter()
                .find(|i| i.kind == kind)
                .unwrap_or_else(|| panic!("missing skip kind {kind}"));
            assert!(!item.reason.is_empty(), "empty reason for {kind}");
        }
        // Prices are returned, not skipped.
        assert!(b.skipped.iter().all(|i| i.kind != "price"));
        assert_eq!(b.prices.len(), 1);
        let skipped_txns = b.skipped.iter().filter(|i| i.kind == "transaction").count();
        assert_eq!(
            b.counts.transactions as usize,
            b.transactions.len() + skipped_txns
        );
        assert_eq!(b.counts.accounts as usize, b.accounts.len());
        assert_eq!(b.counts.prices, 1);
        assert_eq!(b.counts.scheduled_transactions, 1);
        assert_eq!(b.counts.budgets, 1);
        assert_eq!(b.format, "sqlite");
        let _ = fs::remove_file(book);
    }

    #[test]
    fn full_book_excludes_template_subtree_and_keeps_reconcile_states() {
        let book = build_full_book();
        let b = read_book_sqlite(&book).expect("read full book");
        assert!(b.accounts.iter().all(|a| !a.name.starts_with("Template")));
        let states: HashSet<&str> = b
            .transactions
            .iter()
            .flat_map(|t| t.splits.iter().map(|s| s.reconcile_state.as_str()))
            .collect();
        for st in ["n", "c", "y", "f", "v"] {
            assert!(states.contains(st), "reconcile state {st} missing");
        }
        let _ = fs::remove_file(book);
    }

    #[test]
    fn gnucash_read_book_on_sqlite_returns_the_golden() {
        let book = build_full_book();
        let result = crate::gnucash_book::gnucash_read_book(book.display().to_string())
            .expect("read via command");
        assert_eq!(book_json(result), golden());
        let _ = fs::remove_file(book);
    }

    #[test]
    fn read_book_sqlite_refuses_unsupported_resave() {
        let book = build_full_book();
        {
            let conn = Connection::open(&book).unwrap();
            conn.execute(
                "UPDATE versions SET table_version = 19919 WHERE table_name = 'Gnucash-Resave'",
                [],
            )
            .unwrap();
        }
        let err = read_book_sqlite(&book).unwrap_err();
        assert!(err.contains("unsupported GnuCash schema version"), "{err}");
        let _ = fs::remove_file(book);
    }

    #[test]
    fn read_book_sqlite_reports_iso4217_as_currency_and_tolerates_missing_optional_tables() {
        let book = build_full_book();
        {
            let conn = Connection::open(&book).unwrap();
            conn.execute_batch(
                "UPDATE commodities SET namespace = 'ISO4217' WHERE namespace = 'CURRENCY';
                 DROP TABLE prices; DROP TABLE schedxactions; DROP TABLE budgets;",
            )
            .unwrap();
        }
        let b = read_book_sqlite(&book).expect("read");
        assert!(b
            .accounts
            .iter()
            .filter(|a| !a.commodity_namespace.is_empty())
            .all(|a| a.commodity_namespace == "CURRENCY" || a.account_type == "STOCK"));
        assert_eq!(b.counts.prices, 0);
        assert_eq!(b.counts.scheduled_transactions, 0);
        assert_eq!(b.counts.budgets, 0);
        assert!(b
            .skipped
            .iter()
            .all(|i| i.kind != "price" && i.kind != "scheduled_transaction" && i.kind != "budget"));
        let _ = fs::remove_file(book);
    }

    #[test]
    fn read_book_sqlite_skips_malformed_date_and_single_split_transactions() {
        let book = build_full_book();
        {
            let conn = Connection::open(&book).unwrap();
            conn.execute_batch(
                "UPDATE transactions SET post_date = '2026/01/08' WHERE guid = 'e0000000000000000000000000000002';
                 DELETE FROM splits WHERE tx_guid = 'e0000000000000000000000000000005' AND value_num < 0;",
            )
            .unwrap();
        }
        let b = read_book_sqlite(&book).expect("read");
        let reasons: Vec<&str> = b
            .skipped
            .iter()
            .filter(|i| i.kind == "transaction")
            .map(|i| i.reason.as_str())
            .collect();
        assert!(reasons.iter().any(|r| r.contains("malformed post_date")));
        assert!(reasons.iter().any(|r| r.contains("fewer than 2 splits")));
        assert!(b
            .transactions
            .iter()
            .all(|t| t.txn_guid != "e0000000000000000000000000000002"
                && t.txn_guid != "e0000000000000000000000000000005"));
        let _ = fs::remove_file(book);
    }

    #[test]
    fn read_book_value_cents_ignore_account_scu() {
        // R6a: 1067391/100 on a scu-1000 account is exactly 1067391 cents.
        let book = build_full_book();
        let b = read_book_sqlite(&book).expect("read");
        let t = b
            .transactions
            .iter()
            .find(|t| t.txn_guid == "e000000000000000000000000000000f")
            .expect("money market transfer");
        let mm = t
            .splits
            .iter()
            .find(|s| s.account_guid == "a0000000000000000000000000000015")
            .unwrap();
        assert_eq!(mm.value_cents, 1067391);
        assert_eq!(t.splits.iter().map(|s| s.value_cents).sum::<i64>(), 0);
        let acct = |g: &str| b.accounts.iter().find(|a| a.guid == g).unwrap();
        assert_eq!(
            acct("a0000000000000000000000000000015").commodity_fraction,
            1000
        );
        assert_eq!(
            acct("a0000000000000000000000000000005").commodity_fraction,
            10000
        );
        let _ = fs::remove_file(book);
    }

    #[test]
    fn read_book_brokerage_purchase_balances_in_usd_cents() {
        // R6b: read from full-book.sql, not the golden file.
        let book = build_full_book();
        let b = read_book_sqlite(&book).expect("read");
        let t = b
            .transactions
            .iter()
            .find(|t| t.txn_guid == "e0000000000000000000000000000007")
            .expect("brokerage purchase");
        let mut values: Vec<i64> = t.splits.iter().map(|s| s.value_cents).collect();
        assert_eq!(values.iter().sum::<i64>(), 0);
        values.sort();
        assert_eq!(values, vec![-50000, 50000]);
        let _ = fs::remove_file(book);
    }

    #[test]
    fn read_book_reports_orphan_splits() {
        // R6c
        let book = build_full_book();
        {
            let conn = Connection::open(&book).unwrap();
            conn.execute_batch(
                "INSERT INTO splits (guid, tx_guid, account_guid, memo, action, reconcile_state, value_num, value_denom, quantity_num, quantity_denom)
                 VALUES ('f00000000000000000000000000000a1', 'e0000000000000000000000000000abc', 'a0000000000000000000000000000002', '', '', 'n', 100, 100, 100, 100),
                        ('f00000000000000000000000000000a2', 'e0000000000000000000000000000abc', 'a0000000000000000000000000000003', '', '', 'n', -100, 100, -100, 100);",
            )
            .unwrap();
        }
        let before = {
            let clean = build_full_book();
            let c = read_book_sqlite(&clean).unwrap().counts.transactions;
            let _ = fs::remove_file(clean);
            c
        };
        let b = read_book_sqlite(&book).expect("read");
        let orphans: Vec<&GnucashSkippedItem> = b
            .skipped
            .iter()
            .filter(|i| i.reason == "orphan splits: no transaction row")
            .collect();
        assert_eq!(orphans.len(), 1);
        assert_eq!(orphans[0].kind, "transaction");
        assert_eq!(
            orphans[0].guid.as_deref(),
            Some("e0000000000000000000000000000abc")
        );
        assert_eq!(orphans[0].description, "");
        assert_eq!(b.counts.transactions, before);
        let _ = fs::remove_file(book);
    }

    #[test]
    fn normalize_post_date_range_checks() {
        // R6d
        assert!(normalize_post_date("2026-13-45 99:99:99").is_err());
        assert!(normalize_post_date("20260108garbage").is_err());
        assert!(normalize_post_date("20261301105900").is_err());
        assert!(normalize_post_date("2026-12-32 00:00:00").is_err());
        assert!(normalize_post_date("2026-12-31 24:00:00").is_err());
        assert!(normalize_post_date("20260100").is_err());
        assert_eq!(
            normalize_post_date("2026-12-31 23:59:59").unwrap(),
            "2026-12-31"
        );
    }

    // --- investments fixture (SQLite and XML describe the same invented book) ---

    fn fixture_path(name: &str) -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("tests")
            .join("fixtures")
            .join("gnucash")
            .join(name)
    }

    fn build_investments_book() -> PathBuf {
        let book_path = unique_temp_path("investments-book.db");
        let sql = fs::read_to_string(fixture_path("investments-book.sql"))
            .expect("investments SQL must exist");
        {
            let conn = Connection::open(&book_path).expect("create temp book");
            conn.execute_batch(&sql).expect("apply investments SQL");
        }
        book_path
    }

    #[test]
    fn investments_fixture_sqlite_and_xml_return_the_same_book() {
        let db = build_investments_book();
        let sqlite = read_book_sqlite(&db).expect("sqlite reads");
        let _ = fs::remove_file(db);
        let mut xml =
            crate::gnucash_xml::read_book_xml(&fixture_path("investments-book.gnucash.xml"))
                .expect("xml reads");
        assert_eq!(xml.format, "xml");
        xml.format = "sqlite".to_string();
        assert_eq!(sqlite.accounts, xml.accounts);
        assert_eq!(sqlite.transactions, xml.transactions);
        assert_eq!(sqlite.prices, xml.prices);
        assert_eq!(sqlite.skipped, xml.skipped);
        assert_eq!(sqlite.counts, xml.counts);
        assert_eq!(sqlite, xml);
    }

    #[test]
    fn investments_fixture_returns_commodity_details_quantities_and_prices() {
        let db = build_investments_book();
        let b = read_book_sqlite(&db).expect("read");
        let _ = fs::remove_file(db);
        let acct = |name: &str| b.accounts.iter().find(|a| a.name == name).expect(name);
        let acme = acct("ACME");
        assert_eq!(acme.commodity_namespace, "NASDAQ");
        assert_eq!(acme.commodity_cusip.as_deref(), Some("ZZ0000ACME1"));
        assert_eq!(acme.commodity_fullname, "Acme Widgets Inc");
        assert_eq!(acme.full_path, "Assets:Brokerage:ACME");
        assert_eq!(acct("FAKEX").commodity_namespace, "FUND");
        let checking = acct("Checking");
        assert_eq!(checking.commodity_cusip, None);
        assert_eq!(checking.commodity_fullname, "");
        // Quantity is read with its denominator (40.025 shares at fraction 100000).
        let buy = b
            .transactions
            .iter()
            .flat_map(|t| t.splits.iter())
            .find(|s| s.split_guid == format!("f{:0>31}", "9"))
            .expect("fund buy split");
        assert_eq!((buy.quantity_num, buy.quantity_denom), (4_002_500, 100_000));
        assert_eq!(buy.value_cents, 100_000);
        assert_eq!(b.prices.len(), 3);
        assert_eq!(b.counts.prices, 3);
        assert_eq!(
            (
                b.prices[0].commodity.as_str(),
                b.prices[0].currency.as_str()
            ),
            ("ACME", "USD")
        );
        assert_eq!(b.prices[0].date, "2026-03-02");
        assert_eq!(
            (b.prices[0].value_num, b.prices[0].value_denom),
            (1500, 100)
        );
        assert!(b.skipped.iter().all(|i| i.kind != "price"));
    }

    #[test]
    fn investments_fixture_is_opened_read_only() {
        let db = build_investments_book();
        let before = file_sha256(&db);
        read_book_sqlite(&db).expect("read");
        assert_eq!(before, file_sha256(&db));
        let conn = open_gnucash_readonly(&db).expect("open");
        assert!(conn.execute("DELETE FROM prices", []).is_err());
        let _ = fs::remove_file(db);
    }

    #[test]
    fn build_book_splits_reports_unknown_account_and_overflow() {
        // R6e
        let known: HashSet<String> = ["a1".to_string(), "a2".to_string()].into();
        let split = |guid: &str, acct: &str, num: i64, denom: i64| RawSplit {
            guid: guid.to_string(),
            account_guid: acct.to_string(),
            memo: String::new(),
            action: String::new(),
            reconcile_state: "n".to_string(),
            value_num: num,
            value_denom: denom,
            quantity_num: num,
            quantity_denom: denom,
        };
        let err = build_book_splits(
            "t",
            vec![split("s1", "a1", 100, 100), split("s2", "nope", -100, 100)],
            &known,
        )
        .unwrap_err();
        assert_eq!(err, "unknown account guid on split: nope");
        let err = build_book_splits(
            "t",
            vec![split("s1", "a1", i64::MAX, 100), split("s2", "a2", -1, 100)],
            &known,
        )
        .unwrap_err();
        assert_eq!(err, "value overflow during cent conversion");
    }
}
