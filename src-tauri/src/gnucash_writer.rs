//! GnuCash push payload and the `gnucash_push_transactions` command: a copy-and-swap writer.
//!
//! JSON keys are camelCase and must match `src/core/gnucash-push-types.ts` exactly. The original
//! SQLite book is never written in place: it is probed and checked read-only, backed up, copied to
//! a private temp directory, written and verified there, then atomically replaced by a copy placed
//! beside it. Only `transactions` and `splits` rows are inserted; `slots`, `versions`, `accounts`
//! and every other table are never touched. Any refusal before the rename leaves the original
//! byte-identical. This design (goal Q&A row 8) overrides steps 4 and 6 of the gnucash-data-model
//! skill (no `gnclock` row of our own, no in-place exclusive transaction).

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use rusqlite::{params, types::ValueRef, Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
///
/// `value_denom` is the transaction currency's fraction (100 for USD; the value is integer
/// cents); `quantity_denom` is the account commodity's SCU.
pub struct PushSplit {
    pub account_guid: String,
    pub value_num: i64,
    pub value_denom: i64,
    pub quantity_num: i64,
    pub quantity_denom: i64,
    pub memo: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushTransaction {
    pub local_id: i64,
    /// 32 lowercase hex characters.
    pub txn_guid: String,
    /// ISO 4217 code; resolved with `namespace IN ('CURRENCY','ISO4217')`.
    pub currency_mnemonic: String,
    /// GnuCash 5.x "YYYY-MM-DD HH:MM:SS".
    pub post_date: String,
    pub enter_date: String,
    pub description: String,
    pub num: String,
    pub splits: Vec<PushSplit>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushPayload {
    /// When set and different from the book's `Gnucash` table_version: `unknown_schema`.
    #[serde(default)]
    pub expected_schema_version: Option<i64>,
    pub transactions: Vec<PushTransaction>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushWritten {
    pub local_id: i64,
    pub txn_guid: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushResult {
    pub backup_path: String,
    pub written: Vec<PushWritten>,
    pub verified: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PushRefusalCode {
    Locked,
    UnknownSchema,
    NotSqlite,
    InvalidPayload,
    BackupFailed,
    ChangedDuringPush,
    VerifyFailed,
    WriteFailed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushRefusal {
    pub code: PushRefusalCode,
    pub message: String,
    /// Set only for `verify_failed`, after the book was replaced.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub written: Option<Vec<PushWritten>>,
}

type Refusal<T> = Result<T, PushRefusal>;

fn refuse<T>(code: PushRefusalCode, message: impl Into<String>) -> Refusal<T> {
    Err(PushRefusal {
        code,
        message: message.into(),
        written: None,
    })
}

const SQLITE_MAGIC: &[u8] = b"SQLite format 3\0";

/// Test seams; the command passes `Hooks::default()`.
#[derive(Default)]
struct Hooks<'a> {
    /// Called with the original's path after the tmp copy is verified, right before the re-check.
    before_rehash: Option<&'a dyn Fn(&Path)>,
    /// Called with the original's path right after the rename.
    after_rename: Option<&'a dyn Fn(&Path)>,
    /// Simulate the atomic rename failing.
    fail_rename: bool,
    /// Simulate the staged copy failing part way (leaves a partial tmp file to clean up).
    fail_stage_copy: bool,
    /// Simulate the backup copy failing (leaves a partial backup file to clean up).
    fail_backup: bool,
    /// Parent of the private working directory (default: the system temp dir).
    work_root: Option<&'a Path>,
}

/// Removes the private working directory on every exit path.
struct WorkDir(PathBuf);

impl Drop for WorkDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// Push the payload's transactions into the SQLite GnuCash book at `path`.
#[tauri::command]
pub fn gnucash_push_transactions(
    path: String,
    payload: PushPayload,
) -> Result<PushResult, PushRefusal> {
    push_impl(Path::new(&path), &payload, &Hooks::default())
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn file_sha256(path: &Path) -> std::io::Result<String> {
    let mut file = fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0_u8; 1 << 16];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex(&hasher.finalize()))
}

fn sidecar(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

fn open_ro(path: &Path) -> Result<Connection, rusqlite::Error> {
    Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
}

/// File-level quiet checks. `strict` rejects any `-journal`, `-wal` or `-shm` sidecar, empty or
/// not (R2 and the pre-swap re-check both use it); otherwise only a non-empty `-journal`/`-wal` counts. A WAL header (byte 18 = 2) always does.
fn check_quiet_files(path: &Path, strict: bool) -> Result<(), String> {
    for suffix in ["-journal", "-wal"] {
        let side = sidecar(path, suffix);
        if let Ok(meta) = fs::metadata(&side) {
            if strict || meta.len() > 0 {
                return Err(format!("sidecar file {} exists", side.display()));
            }
        }
    }
    if strict && sidecar(path, "-shm").exists() {
        return Err("sidecar file -shm exists".to_string());
    }
    let mut head = [0_u8; 20];
    let mut file = fs::File::open(path).map_err(|e| format!("cannot read the book: {e}"))?;
    file.read_exact(&mut head)
        .map_err(|e| format!("cannot read the book header: {e}"))?;
    if head[18] == 2 {
        return Err("the book is in WAL mode".to_string());
    }
    Ok(())
}

fn gnclock_rows(conn: &Connection) -> Result<i64, rusqlite::Error> {
    conn.query_row("SELECT COUNT(*) FROM gnclock", [], |r| r.get(0))
}

fn quote_ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn hash_value(h: &mut Sha256, v: ValueRef<'_>) {
    match v {
        ValueRef::Null => h.update(b"N;"),
        ValueRef::Integer(i) => h.update(format!("I{i};").as_bytes()),
        ValueRef::Real(f) => h.update(format!("R{};", f.to_bits()).as_bytes()),
        ValueRef::Text(t) => {
            h.update(format!("T{}:", t.len()).as_bytes());
            h.update(t);
        }
        ValueRef::Blob(b) => {
            h.update(format!("B{}:", b.len()).as_bytes());
            h.update(b);
        }
    }
}

/// Row-dump hash of a query's rows, skipping rows whose first column is in `skip`.
fn dump_digest(
    conn: &Connection,
    sql: &str,
    skip: &HashSet<String>,
) -> Result<(String, i64), String> {
    let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
    let cols = stmt.column_count();
    let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
    let mut h = Sha256::new();
    let mut count = 0_i64;
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        if !skip.is_empty() {
            if let Ok(ValueRef::Text(t)) = row.get_ref(0) {
                if skip.contains(&String::from_utf8_lossy(t).to_string()) {
                    continue;
                }
            }
        }
        for i in 0..cols {
            hash_value(&mut h, row.get_ref(i).map_err(|e| e.to_string())?);
        }
        h.update(b"|");
        count += 1;
    }
    Ok((hex(&h.finalize()), count))
}

struct Snapshot {
    /// Row-dump hash of every table other than transactions/splits, plus `sqlite_master`.
    others: BTreeMap<String, String>,
    txn_hash: String,
    split_hash: String,
    txn_count: i64,
    split_count: i64,
}

/// `skip` holds GUIDs (new transactions and splits) to leave out of the transactions/splits hashes.
fn snapshot(conn: &Connection, skip: &HashSet<String>) -> Result<Snapshot, String> {
    let mut names: Vec<String> = Vec::new();
    {
        let mut stmt = conn
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        for n in rows {
            names.push(n.map_err(|e| e.to_string())?);
        }
    }
    let none = HashSet::new();
    let mut others = BTreeMap::new();
    let master = dump_digest(
        conn,
        "SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY rowid",
        &none,
    )?;
    others.insert("sqlite_master".to_string(), master.0);
    let mut txn = (String::new(), 0);
    let mut spl = (String::new(), 0);
    for name in &names {
        let q = quote_ident(name);
        let ordered = format!("SELECT * FROM {q} ORDER BY rowid");
        let plain = format!("SELECT * FROM {q}");
        let pick = |s: &HashSet<String>| {
            dump_digest(conn, &ordered, s).or_else(|_| dump_digest(conn, &plain, s))
        };
        match name.as_str() {
            "transactions" => txn = pick(skip)?,
            "splits" => spl = pick(skip)?,
            _ => {
                others.insert(name.clone(), pick(&none)?.0);
            }
        }
    }
    let count = |t: &str| -> Result<i64, String> {
        conn.query_row(&format!("SELECT COUNT(*) FROM {t}"), [], |r| r.get(0))
            .map_err(|e| e.to_string())
    };
    Ok(Snapshot {
        others,
        txn_hash: txn.0,
        split_hash: spl.0,
        txn_count: count("transactions")?,
        split_count: count("splits")?,
    })
}

fn utc_stamp() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    // Civil-from-days (Howard Hinnant).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!(
        "{y:04}{m:02}{d:02}-{:02}{:02}{:02}",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

fn backup_target(path: &Path) -> PathBuf {
    let dir = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let stem = path
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "book".to_string());
    let ext = path
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy()))
        .unwrap_or_default();
    let stamp = utc_stamp();
    let mut n = 1;
    loop {
        let suffix = if n == 1 {
            String::new()
        } else {
            format!("-{n}")
        };
        let candidate = dir.join(format!("{stem}.{stamp}{suffix}.fin-app-backup{ext}"));
        if !candidate.exists() {
            return candidate;
        }
        n += 1;
    }
}

/// Greatest common divisor of the magnitudes, or `None` when it does not fit an `i128`
/// (only `i128::MIN` with 0 or itself). `unsigned_abs` never overflows, unlike `abs`.
fn gcd(a: i128, b: i128) -> Option<i128> {
    let (mut a, mut b) = (a.unsigned_abs(), b.unsigned_abs());
    while b != 0 {
        (a, b) = (b, a % b);
    }
    i128::try_from(a).ok()
}

/// Exact rational sum of `value_num / value_denom` over the splits; `None` on overflow.
fn rational_sum(splits: &[PushSplit]) -> Option<(i128, i128)> {
    let (mut n, mut d) = (0_i128, 1_i128);
    for s in splits {
        let sd = i128::from(s.value_denom);
        let nn = n
            .checked_mul(sd)?
            .checked_add(i128::from(s.value_num).checked_mul(d)?)?;
        let dd = d.checked_mul(sd)?;
        let g = gcd(nn, dd)?.max(1);
        (n, d) = (nn / g, dd / g);
    }
    Some((n, d))
}

fn is_guid(s: &str) -> bool {
    s.len() == 32
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn is_gnucash_date(s: &str) -> bool {
    let b = s.as_bytes();
    let shape = b.len() == 19
        && b.iter().enumerate().all(|(i, c)| match i {
            4 | 7 => *c == b'-',
            10 => *c == b' ',
            13 | 16 => *c == b':',
            _ => c.is_ascii_digit(),
        });
    if !shape {
        return false;
    }
    let part = |from: usize, to: usize| s[from..to].parse::<u32>().unwrap_or(u32::MAX);
    let (year, month, day) = (part(0, 4), part(5, 7), part(8, 10));
    let (hour, minute, second) = (part(11, 13), part(14, 16), part(17, 19));
    let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return false,
    };
    (1..=days).contains(&day) && hour < 24 && minute < 60 && second < 60
}

fn invalid<T>(msg: impl Into<String>) -> Refusal<T> {
    refuse(PushRefusalCode::InvalidPayload, msg)
}

fn db_invalid(e: impl std::fmt::Display) -> PushRefusal {
    PushRefusal {
        code: PushRefusalCode::InvalidPayload,
        message: format!("cannot validate the payload against the book: {e}"),
        written: None,
    }
}

fn write_failed(e: impl std::fmt::Display) -> PushRefusal {
    PushRefusal {
        code: PushRefusalCode::WriteFailed,
        message: e.to_string(),
        written: None,
    }
}

type AccountInfo = (Option<String>, i64, i64, i64, Option<i64>);

/// A split with its generated GUID.
struct PlannedSplit {
    guid: String,
}

/// R5: all checks against the working copy, read-only.
fn validate(conn: &Connection, payload: &PushPayload) -> Refusal<Vec<Vec<PlannedSplit>>> {
    if payload.transactions.is_empty() {
        return invalid("the payload has no transactions");
    }
    let template_root: Option<String> = conn
        .query_row("SELECT root_template_guid FROM books LIMIT 1", [], |r| {
            r.get(0)
        })
        .ok();
    let mut seen = HashSet::new();
    let mut planned = Vec::new();
    let mut used_split_guids = HashSet::new();
    for t in &payload.transactions {
        if !is_guid(&t.txn_guid) {
            return invalid(format!(
                "transaction GUID {:?} is not 32 lowercase hex",
                t.txn_guid
            ));
        }
        if !seen.insert(t.txn_guid.clone()) {
            return invalid(format!("transaction GUID {} appears twice", t.txn_guid));
        }
        if !is_gnucash_date(&t.post_date) || !is_gnucash_date(&t.enter_date) {
            return invalid(format!("transaction {} has a malformed date", t.txn_guid));
        }
        if t.splits.is_empty() {
            return invalid(format!("transaction {} has no splits", t.txn_guid));
        }
        if t.splits
            .iter()
            .any(|s| s.value_denom <= 0 || s.quantity_denom <= 0)
        {
            return invalid(format!(
                "transaction {} has a non-positive denominator",
                t.txn_guid
            ));
        }
        // Balance, exact.
        match rational_sum(&t.splits) {
            Some((0, _)) => {}
            Some(_) => return invalid(format!("transaction {} does not balance", t.txn_guid)),
            None => {
                return invalid(format!(
                    "transaction {} overflows the balance check",
                    t.txn_guid
                ))
            }
        }
        // GUID collision.
        let exists: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM transactions WHERE guid = ?1",
                [&t.txn_guid],
                |r| r.get(0),
            )
            .map_err(db_invalid)?;
        if exists > 0 {
            return invalid(format!(
                "transaction GUID {} already exists in the book",
                t.txn_guid
            ));
        }
        // Currency: exactly one commodity.
        let mut stmt = conn
            .prepare(
                "SELECT guid, fraction FROM commodities
                 WHERE mnemonic = ?1 AND namespace IN ('CURRENCY','ISO4217')",
            )
            .map_err(db_invalid)?;
        let currencies: Vec<(String, i64)> = stmt
            .query_map([&t.currency_mnemonic], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(db_invalid)?
            .collect::<Result<_, _>>()
            .map_err(db_invalid)?;
        if currencies.len() != 1 {
            return invalid(format!(
                "currency {:?} resolves to {} commodities, expected exactly 1",
                t.currency_mnemonic,
                currencies.len()
            ));
        }
        let (currency_guid, currency_fraction) = currencies.into_iter().next().unwrap_or_default();
        let mut guids = Vec::new();
        for s in &t.splits {
            let row: Option<AccountInfo> = conn
                .query_row(
                    "SELECT a.commodity_guid, COALESCE(a.placeholder, 0), COALESCE(a.commodity_scu, 0),
                            COALESCE(a.non_std_scu, 0), c.fraction
                     FROM accounts a LEFT JOIN commodities c ON c.guid = a.commodity_guid
                     WHERE a.guid = ?1",
                    [&s.account_guid],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
                )
                .ok();
            let Some((commodity, placeholder, scu, non_std, fraction)) = row else {
                return invalid(format!("account {} does not exist", s.account_guid));
            };
            if placeholder != 0 {
                return invalid(format!("account {} is a placeholder", s.account_guid));
            }
            let (Some(commodity), Some(fraction)) = (commodity, fraction) else {
                return invalid(format!("account {} has no commodity", s.account_guid));
            };
            // Template Root: walk the parent chain.
            let mut cur = Some(s.account_guid.clone());
            for _ in 0..64 {
                let Some(g) = cur else { break };
                if Some(&g) == template_root.as_ref() {
                    return invalid(format!("account {} is under Template Root", s.account_guid));
                }
                cur = conn
                    .query_row(
                        "SELECT parent_guid FROM accounts WHERE guid = ?1",
                        [&g],
                        |r| r.get::<_, Option<String>>(0),
                    )
                    .ok()
                    .flatten();
            }
            // Denominators: value in the currency's fraction; quantity in the account's
            // fraction (its own SCU when the account sets a non-standard one).
            let account_fraction = if non_std != 0 && scu > 0 {
                scu
            } else {
                fraction
            };
            if s.value_denom != currency_fraction {
                return invalid(format!(
                    "value denominator {} differs from the currency fraction {}",
                    s.value_denom, currency_fraction
                ));
            }
            if s.quantity_denom != account_fraction {
                return invalid(format!(
                    "quantity denominator {} differs from account {}'s fraction {}",
                    s.quantity_denom, s.account_guid, account_fraction
                ));
            }
            if commodity == currency_guid
                && i128::from(s.value_num) * i128::from(s.quantity_denom)
                    != i128::from(s.quantity_num) * i128::from(s.value_denom)
            {
                return invalid(format!(
                    "split on account {} must have value equal to quantity",
                    s.account_guid
                ));
            }
            // Fresh split GUID that does not exist yet.
            let guid = loop {
                let g = uuid::Uuid::new_v4().simple().to_string();
                let taken: i64 = conn
                    .query_row("SELECT COUNT(*) FROM splits WHERE guid = ?1", [&g], |r| {
                        r.get(0)
                    })
                    .map_err(db_invalid)?;
                if taken == 0 && used_split_guids.insert(g.clone()) {
                    break g;
                }
            };
            guids.push(PlannedSplit { guid });
        }
        planned.push(guids);
    }
    Ok(planned)
}

fn written_list(payload: &PushPayload) -> Vec<PushWritten> {
    payload
        .transactions
        .iter()
        .map(|t| PushWritten {
            local_id: t.local_id,
            txn_guid: t.txn_guid.clone(),
        })
        .collect()
}

/// R6.
fn write_rows(
    conn: &Connection,
    payload: &PushPayload,
    planned: &[Vec<PlannedSplit>],
) -> Result<(), String> {
    conn.execute_batch("BEGIN EXCLUSIVE")
        .map_err(|e| e.to_string())?;
    let result = (|| -> Result<(), rusqlite::Error> {
        for (t, ps) in payload.transactions.iter().zip(planned) {
            let currency: String = conn.query_row(
                "SELECT guid FROM commodities WHERE mnemonic = ?1 AND namespace IN ('CURRENCY','ISO4217')",
                [&t.currency_mnemonic],
                |r| r.get(0),
            )?;
            conn.execute(
                "INSERT INTO transactions (guid, currency_guid, num, post_date, enter_date, description)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![t.txn_guid, currency, t.num, t.post_date, t.enter_date, t.description],
            )?;
            for (s, p) in t.splits.iter().zip(ps) {
                conn.execute(
                    "INSERT INTO splits (guid, tx_guid, account_guid, memo, action, reconcile_state,
                        reconcile_date, value_num, value_denom, quantity_num, quantity_denom, lot_guid)
                     VALUES (?1, ?2, ?3, ?4, '', 'n', NULL, ?5, ?6, ?7, ?8, NULL)",
                    params![
                        p.guid,
                        t.txn_guid,
                        s.account_guid,
                        s.memo,
                        s.value_num,
                        s.value_denom,
                        s.quantity_num,
                        s.quantity_denom
                    ],
                )?;
            }
        }
        Ok(())
    })();
    match result {
        Ok(()) => conn.execute_batch("COMMIT").map_err(|e| e.to_string()),
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK");
            Err(e.to_string())
        }
    }
}

/// R7 (read-only checks on the working copy).
fn verify_working_copy(
    work: &Path,
    payload: &PushPayload,
    planned: &[Vec<PlannedSplit>],
    pre: &Snapshot,
) -> Result<(), String> {
    let conn = open_ro(work).map_err(|e| e.to_string())?;
    let mut skip = HashSet::new();
    let mut new_splits = 0_i64;
    for (t, ps) in payload.transactions.iter().zip(planned) {
        skip.insert(t.txn_guid.clone());
        let (currency, num, post, enter, desc): (String, String, String, String, String) = conn
            .query_row(
                "SELECT c.mnemonic, t.num, t.post_date, t.enter_date, t.description
                 FROM transactions t JOIN commodities c ON c.guid = t.currency_guid WHERE t.guid = ?1",
                [&t.txn_guid],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .map_err(|e| format!("written transaction {} not found: {e}", t.txn_guid))?;
        if currency != t.currency_mnemonic
            || num != t.num
            || post != t.post_date
            || enter != t.enter_date
            || desc != t.description
        {
            return Err(format!("transaction {} differs after writing", t.txn_guid));
        }
        let mut sum_ok: Vec<PushSplit> = Vec::new();
        for (s, p) in t.splits.iter().zip(ps) {
            skip.insert(p.guid.clone());
            new_splits += 1;
            let got: (String, String, i64, i64, i64, i64, String, String) = conn
                .query_row(
                    "SELECT tx_guid, account_guid, value_num, value_denom, quantity_num, quantity_denom,
                            memo, reconcile_state FROM splits WHERE guid = ?1",
                    [&p.guid],
                    |r| {
                        Ok((
                            r.get(0)?,
                            r.get(1)?,
                            r.get(2)?,
                            r.get(3)?,
                            r.get(4)?,
                            r.get(5)?,
                            r.get(6)?,
                            r.get(7)?,
                        ))
                    },
                )
                .map_err(|e| format!("written split {} not found: {e}", p.guid))?;
            if got
                != (
                    t.txn_guid.clone(),
                    s.account_guid.clone(),
                    s.value_num,
                    s.value_denom,
                    s.quantity_num,
                    s.quantity_denom,
                    s.memo.clone(),
                    "n".to_string(),
                )
            {
                return Err(format!("split {} differs after writing", p.guid));
            }
            sum_ok.push(s.clone());
        }
        if !matches!(rational_sum(&sum_ok), Some((0, _))) {
            return Err(format!(
                "transaction {} is unbalanced after writing",
                t.txn_guid
            ));
        }
    }
    let post = snapshot(&conn, &skip)?;
    if post.others != pre.others {
        let changed: Vec<&String> = post
            .others
            .iter()
            .filter(|(k, v)| pre.others.get(*k) != Some(*v))
            .map(|(k, _)| k)
            .collect();
        return Err(format!(
            "tables changed other than transactions/splits: {changed:?}"
        ));
    }
    if post.txn_hash != pre.txn_hash || post.split_hash != pre.split_hash {
        return Err("pre-existing transactions or splits changed".to_string());
    }
    if post.txn_count != pre.txn_count + payload.transactions.len() as i64
        || post.split_count != pre.split_count + new_splits
    {
        return Err("row counts did not grow by exactly the payload".to_string());
    }
    drop(conn);
    for suffix in ["-journal", "-wal", "-shm"] {
        if sidecar(work, suffix).exists() {
            return Err(format!("working copy left a {suffix} file"));
        }
    }
    check_quiet_files(work, true)
}

fn fsync_file(path: &Path) {
    if let Ok(f) = fs::OpenOptions::new().write(true).open(path) {
        let _ = f.sync_all();
    }
}

fn changed(tmp: &Path, why: &str) -> PushRefusal {
    let _ = fs::remove_file(tmp);
    PushRefusal {
        code: PushRefusalCode::ChangedDuringPush,
        message: format!("The book changed while pushing; nothing was replaced ({why})"),
        written: None,
    }
}

fn push_impl(
    path: &Path,
    payload: &PushPayload,
    hooks: &Hooks<'_>,
) -> Result<PushResult, PushRefusal> {
    // R1 probe.
    let mut head = [0_u8; 16];
    let probed = fs::File::open(path).and_then(|mut f| f.read_exact(&mut head));
    if probed.is_err() || head != SQLITE_MAGIC[..] {
        return refuse(
            PushRefusalCode::NotSqlite,
            "Only SQLite GnuCash books can be written; this file is not a SQLite book",
        );
    }
    let tmp_path = sidecar(path, ".fin-app-tmp");
    let _ = fs::remove_file(&tmp_path);

    // R2 read-only checks.
    let locked_msg = "GnuCash may not have closed the book cleanly; open and close it in GnuCash";
    if check_quiet_files(path, true).is_err() {
        return refuse(PushRefusalCode::Locked, locked_msg);
    }
    {
        let conn = open_ro(path).map_err(|e| PushRefusal {
            code: PushRefusalCode::Locked,
            message: format!("{locked_msg} ({e})"),
            written: None,
        })?;
        match gnclock_rows(&conn) {
            Ok(0) => {}
            Ok(_) => return refuse(PushRefusalCode::Locked, "Close GnuCash first"),
            Err(e) => return refuse(PushRefusalCode::Locked, format!("{locked_msg} ({e})")),
        }
        let version = |name: &str| -> Option<i64> {
            conn.query_row(
                "SELECT table_version FROM versions WHERE table_name = ?1",
                [name],
                |r| r.get(0),
            )
            .ok()
        };
        let resave = version("Gnucash-Resave");
        if resave != Some(crate::gnucash_reader::SUPPORTED_GNUCASH_RESAVE) {
            return refuse(
                PushRefusalCode::UnknownSchema,
                format!("unsupported GnuCash schema version {resave:?}"),
            );
        }
        if let Some(expected) = payload.expected_schema_version {
            let actual = version("Gnucash");
            if actual != Some(expected) {
                return refuse(
                    PushRefusalCode::UnknownSchema,
                    format!(
                        "the book's schema version {actual:?} differs from the expected {expected}"
                    ),
                );
            }
        }
    }
    let h0 = file_sha256(path).map_err(|e| PushRefusal {
        code: PushRefusalCode::Locked,
        message: format!("{locked_msg} ({e})"),
        written: None,
    })?;

    // R3 backup.
    let backup = backup_target(path);
    let backup_ok = crate::backup::copy_contents(path, &backup)
        .map_err(|e| e.to_string())
        .and_then(|_| {
            if hooks.fail_backup {
                return Err("simulated backup failure".to_string());
            }
            // The backup must be on disk before the book is replaced.
            fsync_file(&backup);
            file_sha256(&backup).map_err(|e| e.to_string())
        })
        .map(|h| h == h0);
    match backup_ok {
        Ok(true) => {}
        other => {
            let _ = fs::remove_file(&backup);
            let why = match other {
                Err(e) => e,
                _ => "the backup does not match the book".to_string(),
            };
            return refuse(
                PushRefusalCode::BackupFailed,
                format!("backup failed: {why}"),
            );
        }
    }
    let backup_path = backup.display().to_string();

    // R4 working copy.
    let root = hooks
        .work_root
        .map(Path::to_path_buf)
        .unwrap_or_else(std::env::temp_dir);
    let work_dir = root.join(format!(
        "fin-app-gnucash-push-{}",
        uuid::Uuid::new_v4().simple()
    ));
    fs::create_dir(&work_dir).map_err(write_failed)?;
    let _work_guard = WorkDir(work_dir.clone());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&work_dir, fs::Permissions::from_mode(0o700));
    }
    let work = work_dir.join("book.gnucash");
    crate::backup::copy_contents(path, &work).map_err(write_failed)?;
    if file_sha256(&work).map_err(write_failed)? != h0 {
        return refuse(
            PushRefusalCode::WriteFailed,
            "the working copy does not match the book (it changed while copying); nothing was replaced",
        );
    }

    // R5 pre-validation.
    let (planned, pre) = {
        let conn = open_ro(&work).map_err(write_failed)?;
        let planned = validate(&conn, payload)?;
        let pre = snapshot(&conn, &HashSet::new()).map_err(write_failed)?;
        (planned, pre)
    };

    // R6 write the working copy.
    {
        let conn = Connection::open(&work).map_err(write_failed)?;
        write_rows(&conn, payload, &planned).map_err(write_failed)?;
    }

    // R7 verify the working copy.
    verify_working_copy(&work, payload, &planned, &pre)
        .map_err(|e| write_failed(format!("verification of the written copy failed: {e}")))?;
    let wc_hash = file_sha256(&work).map_err(write_failed)?;

    // R8 swap.
    let staged = if hooks.fail_stage_copy {
        fs::write(&tmp_path, b"partial")
            .and_then(|()| Err(std::io::Error::other("simulated copy failure")))
    } else {
        crate::backup::copy_contents(&work, &tmp_path).map(|_| ())
    };
    if let Err(e) = staged {
        let _ = fs::remove_file(&tmp_path);
        return Err(write_failed(e));
    }
    // Flush the staged bytes before the mode is copied onto the file.
    fsync_file(&tmp_path);
    if let Ok(meta) = fs::metadata(path) {
        let _ = fs::set_permissions(&tmp_path, meta.permissions());
    }
    if file_sha256(&tmp_path).ok().as_deref() != Some(wc_hash.as_str()) {
        let _ = fs::remove_file(&tmp_path);
        return refuse(
            PushRefusalCode::WriteFailed,
            "the staged copy does not match the verified copy",
        );
    }
    if let Some(hook) = hooks.before_rehash {
        hook(path);
    }
    if let Err(why) = check_quiet_files(path, true) {
        return Err(changed(&tmp_path, &why));
    }
    match open_ro(path).map(|c| gnclock_rows(&c)) {
        Ok(Ok(0)) => {}
        Ok(Ok(_)) => return Err(changed(&tmp_path, "GnuCash locked the book")),
        _ => return Err(changed(&tmp_path, "the book cannot be read")),
    }
    if file_sha256(path).ok().as_deref() != Some(h0.as_str()) {
        return Err(changed(&tmp_path, "the book content changed"));
    }
    let renamed = if hooks.fail_rename {
        Err(std::io::Error::other("simulated rename failure"))
    } else {
        fs::rename(&tmp_path, path)
    };
    if let Err(e) = renamed {
        let _ = fs::remove_file(&tmp_path);
        return refuse(
            PushRefusalCode::WriteFailed,
            format!("could not replace the book: {e}"),
        );
    }
    if let Some(dir) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        if let Ok(d) = fs::File::open(dir) {
            let _ = d.sync_all();
        }
    }
    if let Some(hook) = hooks.after_rename {
        hook(path);
    }
    drop(_work_guard);

    // R9 final verify.
    let written = written_list(payload);
    let fail = |why: String| PushRefusal {
        code: PushRefusalCode::VerifyFailed,
        message: format!(
            "The book was replaced but verification failed ({why}); the backup is at {backup_path}"
        ),
        written: Some(written.clone()),
    };
    if file_sha256(path).map_err(|e| fail(e.to_string()))? != wc_hash {
        return Err(fail("the book differs from the verified copy".to_string()));
    }
    let conn = open_ro(path).map_err(|e| fail(e.to_string()))?;
    for t in &payload.transactions {
        let n: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM transactions WHERE guid = ?1",
                [&t.txn_guid],
                |r| r.get(0),
            )
            .map_err(|e| fail(e.to_string()))?;
        if n != 1 {
            return Err(fail(format!("transaction {} is missing", t.txn_guid)));
        }
    }
    Ok(PushResult {
        backup_path,
        written,
        verified: true,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gnucash_book::GnucashBook;

    fn unique(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!(
            "fin-app-writer-test-{}-{}",
            uuid::Uuid::new_v4().simple(),
            name
        ));
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn fixture_sql() -> String {
        fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures/gnucash/full-book.sql"),
        )
        .unwrap()
    }

    /// (book dir, book path, work root)
    fn setup() -> (PathBuf, PathBuf, PathBuf) {
        let dir = unique("book");
        let book = dir.join("test.gnucash");
        Connection::open(&book)
            .unwrap()
            .execute_batch(&fixture_sql())
            .unwrap();
        let root = unique("work");
        (dir, book, root)
    }

    const CHECKING: &str = "a0000000000000000000000000000002";
    const GROCERIES: &str = "a000000000000000000000000000000e";
    const ELECTRIC: &str = "a000000000000000000000000000000d";

    fn split(acct: &str, cents: i64) -> PushSplit {
        PushSplit {
            account_guid: acct.into(),
            value_num: cents,
            value_denom: 100,
            quantity_num: cents,
            quantity_denom: 100,
            memo: String::new(),
        }
    }

    fn txn(id: i64, guid: &str, splits: Vec<PushSplit>) -> PushTransaction {
        PushTransaction {
            local_id: id,
            txn_guid: guid.into(),
            currency_mnemonic: "USD".into(),
            post_date: "2026-03-10 10:59:00".into(),
            enter_date: "2026-03-10 12:00:00".into(),
            description: format!("Pushed {id}"),
            num: String::new(),
            splits,
        }
    }

    const G1: &str = "c0000000000000000000000000000a01";
    const G2: &str = "c0000000000000000000000000000a02";

    fn payload() -> PushPayload {
        PushPayload {
            expected_schema_version: None,
            transactions: vec![
                txn(
                    1,
                    G1,
                    vec![split(CHECKING, -1_067_391), split(GROCERIES, 1_067_391)],
                ),
                txn(
                    2,
                    G2,
                    vec![
                        split(CHECKING, -100),
                        split(GROCERIES, 99),
                        split(ELECTRIC, 1),
                    ],
                ),
            ],
        }
    }

    fn run(
        book: &Path,
        root: &Path,
        p: &PushPayload,
        hooks: Hooks<'_>,
    ) -> Result<PushResult, PushRefusal> {
        let hooks = Hooks {
            work_root: Some(root),
            ..hooks
        };
        push_impl(book, p, &hooks)
    }

    fn sha(p: &Path) -> String {
        file_sha256(p).unwrap()
    }

    fn assert_clean(book: &Path, root: &Path) {
        assert!(!sidecar(book, ".fin-app-tmp").exists(), "tmp file remains");
        assert_eq!(fs::read_dir(root).unwrap().count(), 0, "temp dir remains");
    }

    fn refusal_leaves_identical(
        book: &Path,
        root: &Path,
        p: &PushPayload,
        code: PushRefusalCode,
    ) -> PushRefusal {
        let before = sha(book);
        let err = run(book, root, p, Hooks::default()).unwrap_err();
        assert_eq!(err.code, code, "{}", err.message);
        assert_eq!(sha(book), before, "original changed");
        assert_clean(book, root);
        err
    }

    #[test]
    fn happy_path_round_trips_and_changes_nothing_else() {
        let (dir, book, root) = setup();
        let before_hash = sha(&book);
        let conn = open_ro(&book).unwrap();
        let before = snapshot(&conn, &HashSet::new()).unwrap();
        drop(conn);
        let res = run(&book, &root, &payload(), Hooks::default()).unwrap();
        assert!(res.verified);
        assert_eq!(res.written.len(), 2);
        assert_eq!(res.written[0].local_id, 1);
        assert_eq!(sha(Path::new(&res.backup_path)), before_hash);
        assert!(res.backup_path.contains(".fin-app-backup.gnucash"));
        assert_clean(&book, &root);

        let read: GnucashBook =
            crate::gnucash_book::gnucash_read_book(book.display().to_string()).unwrap();
        let t1 = read.transactions.iter().find(|t| t.txn_guid == G1).unwrap();
        let mut cents: Vec<i64> = t1.splits.iter().map(|s| s.value_cents).collect();
        cents.sort();
        assert_eq!(cents, vec![-1_067_391, 1_067_391]);
        let t2 = read.transactions.iter().find(|t| t.txn_guid == G2).unwrap();
        assert_eq!(t2.splits.len(), 3);
        assert!(t2.splits.iter().any(|s| s.value_cents == 1));
        assert_eq!(t2.description, "Pushed 2");

        let conn = open_ro(&book).unwrap();
        let mut skip: HashSet<String> = [G1.to_string(), G2.to_string()].into();
        let mut stmt = conn
            .prepare("SELECT guid FROM splits WHERE tx_guid IN (?1, ?2)")
            .unwrap();
        for g in stmt.query_map([G1, G2], |r| r.get::<_, String>(0)).unwrap() {
            skip.insert(g.unwrap());
        }
        drop(stmt);
        let after = snapshot(&conn, &skip).unwrap();
        assert_eq!(after.others, before.others);
        assert_eq!(after.txn_hash, before.txn_hash);
        assert_eq!(after.split_hash, before.split_hash);
        assert_eq!(after.txn_count, before.txn_count + 2);
        assert_eq!(after.split_count, before.split_count + 5);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn backup_failure_refuses_and_removes_the_partial_backup() {
        let (dir, book, root) = setup();
        let before = sha(&book);
        let hooks = Hooks {
            fail_backup: true,
            ..Hooks::default()
        };
        let err = run(&book, &root, &payload(), hooks).unwrap_err();
        assert_eq!(
            err.code,
            PushRefusalCode::BackupFailed,
            "wrong refusal code"
        );
        assert!(
            err.message.contains("backup failed"),
            "backup_failed message missing its reason"
        );
        assert_eq!(sha(&book), before, "original changed");
        let leftovers = fs::read_dir(&dir)
            .unwrap()
            .filter(|e| {
                e.as_ref()
                    .unwrap()
                    .file_name()
                    .to_string_lossy()
                    .contains(".fin-app-backup")
            })
            .count();
        assert_eq!(leftovers, 0, "a partial backup remains");
        assert_clean(&book, &root);
    }

    #[test]
    fn gcd_handles_extreme_values_without_panicking() {
        assert_eq!(gcd(12, -18), Some(6));
        assert_eq!(gcd(0, 0), Some(0));
        assert_eq!(gcd(i128::MIN, 6), Some(2));
        assert_eq!(gcd(i128::MIN, 0), None);
    }

    #[test]
    fn dates_must_be_real_calendar_dates() {
        assert!(is_gnucash_date("2024-02-29 10:59:00"));
        assert!(!is_gnucash_date("2026-02-29 10:59:00"));
        assert!(!is_gnucash_date("2026-13-01 10:59:00"));
        assert!(!is_gnucash_date("2026-04-31 10:59:00"));
        assert!(!is_gnucash_date("2026-00-10 10:59:00"));
        assert!(!is_gnucash_date("2026-03-10 24:00:00"));
        assert!(!is_gnucash_date("2026-03-10 10:60:00"));
        assert!(!is_gnucash_date("2026-03-10 10:59:60"));
        assert!(!is_gnucash_date("2100-02-29 10:59:00"));
        assert!(is_gnucash_date("2000-02-29 10:59:00"));
    }

    #[test]
    fn a_leftover_sidecar_message_tells_the_user_to_open_and_close_the_book() {
        let (_d, book, root) = setup();
        fs::write(sidecar(&book, "-journal"), b"").unwrap();
        let err = run(&book, &root, &payload(), Hooks::default()).unwrap_err();
        assert_eq!(err.code, PushRefusalCode::Locked);
        assert!(
            err.message.contains("open and close it in GnuCash"),
            "sidecar message missing the open-and-close hint"
        );
    }

    #[test]
    fn locked_when_gnclock_has_a_row() {
        let (_d, book, root) = setup();
        Connection::open(&book)
            .unwrap()
            .execute("INSERT INTO gnclock VALUES ('host', 1)", [])
            .unwrap();
        refusal_leaves_identical(&book, &root, &payload(), PushRefusalCode::Locked);
    }

    #[test]
    fn locked_when_a_journal_or_wal_header_is_present() {
        let (_d, book, root) = setup();
        fs::write(sidecar(&book, "-journal"), b"hot journal").unwrap();
        refusal_leaves_identical(&book, &root, &payload(), PushRefusalCode::Locked);
        fs::remove_file(sidecar(&book, "-journal")).unwrap();
        let mut bytes = fs::read(&book).unwrap();
        bytes[18] = 2;
        bytes[19] = 2;
        fs::write(&book, bytes).unwrap();
        refusal_leaves_identical(&book, &root, &payload(), PushRefusalCode::Locked);
    }

    #[test]
    fn any_sidecar_even_empty_is_locked_before_a_backup() {
        for suffix in ["-journal", "-wal", "-shm"] {
            let (_d, book, root) = setup();
            fs::write(sidecar(&book, suffix), b"").unwrap();
            let h = sha(&book);
            let err = run(&book, &root, &payload(), Hooks::default()).unwrap_err();
            assert_eq!(err.code, PushRefusalCode::Locked, "{suffix}");
            assert_eq!(sha(&book), h);
            let backups = fs::read_dir(book.parent().unwrap())
                .unwrap()
                .filter(|e| {
                    e.as_ref()
                        .unwrap()
                        .file_name()
                        .to_string_lossy()
                        .contains(".fin-app-backup")
                })
                .count();
            assert_eq!(backups, 0, "{suffix}: a backup was made");
            assert_clean(&book, &root);
        }
    }

    #[test]
    fn failed_stage_copy_removes_the_tmp_file() {
        let (_d, book, root) = setup();
        let h = sha(&book);
        let err = run(
            &book,
            &root,
            &payload(),
            Hooks {
                fail_stage_copy: true,
                ..Hooks::default()
            },
        )
        .unwrap_err();
        assert_eq!(err.code, PushRefusalCode::WriteFailed);
        assert!(!sidecar(&book, ".fin-app-tmp").exists());
        assert_eq!(sha(&book), h);
        assert_clean(&book, &root);
    }

    #[test]
    fn money_market_scu_1000_reads_back_exact_cents() {
        let (dir, book, root) = setup();
        let mm = "a0000000000000000000000000000015";
        let mut p = payload();
        p.transactions.truncate(1);
        p.transactions[0].splits = vec![
            PushSplit {
                account_guid: mm.into(),
                value_num: 1_067_391,
                value_denom: 100,
                quantity_num: 10_673_910,
                quantity_denom: 1000,
                memo: String::new(),
            },
            split(CHECKING, -1_067_391),
        ];
        run(&book, &root, &p, Hooks::default()).unwrap();
        let read: GnucashBook =
            crate::gnucash_book::gnucash_read_book(book.display().to_string()).unwrap();
        let t = read.transactions.iter().find(|t| t.txn_guid == G1).unwrap();
        let s = t.splits.iter().find(|s| s.account_guid == mm).unwrap();
        assert_eq!(s.value_cents, 1_067_391);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn unknown_schema_versions_are_refused() {
        let (_d, book, root) = setup();
        Connection::open(&book)
            .unwrap()
            .execute(
                "UPDATE versions SET table_version = 1 WHERE table_name = 'Gnucash-Resave'",
                [],
            )
            .unwrap();
        refusal_leaves_identical(&book, &root, &payload(), PushRefusalCode::UnknownSchema);
        let (_d2, book2, root2) = setup();
        let mut p = payload();
        p.expected_schema_version = Some(4_000_000);
        refusal_leaves_identical(&book2, &root2, &p, PushRefusalCode::UnknownSchema);
    }

    #[test]
    fn xml_and_gzip_books_are_refused_as_not_sqlite() {
        let dir = unique("xml");
        let root = unique("work");
        let xml = dir.join("b.gnucash");
        fs::write(&xml, b"<?xml version=\"1.0\"?><gnc-v2/>").unwrap();
        refusal_leaves_identical(&xml, &root, &payload(), PushRefusalCode::NotSqlite);
        fs::write(&xml, [0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3]).unwrap();
        refusal_leaves_identical(&xml, &root, &payload(), PushRefusalCode::NotSqlite);
    }

    fn invalid_case(mutate: impl FnOnce(&mut PushPayload), why: &str) {
        let (_d, book, root) = setup();
        let mut p = payload();
        mutate(&mut p);
        let err = refusal_leaves_identical(&book, &root, &p, PushRefusalCode::InvalidPayload);
        assert!(err.message.contains(why), "{} !~ {why}", err.message);
    }

    #[test]
    fn invalid_payloads_are_refused_without_touching_the_book() {
        invalid_case(
            |p| p.transactions[0].splits[1].value_num += 1,
            "does not balance",
        );
        invalid_case(
            |p| {
                p.transactions[0].splits[1].account_guid = "a0000000000000000000000000000001".into()
            },
            "placeholder",
        );
        invalid_case(
            |p| {
                p.transactions[0].splits[1].account_guid = "a00000000000000000000000000000ee".into()
            },
            "does not exist",
        );
        invalid_case(
            |p| {
                p.transactions[0].splits[1].account_guid = "b0000000000000000000000000000001".into()
            },
            "Template Root",
        );
        invalid_case(
            |p| p.transactions[0].currency_mnemonic = "ZZZ".into(),
            "resolves to 0",
        );
        invalid_case(
            |p| p.transactions[0].txn_guid = "e0000000000000000000000000000001".into(),
            "already exists",
        );
        invalid_case(|p| p.transactions[1].txn_guid = G1.into(), "appears twice");
        invalid_case(
            |p| {
                for s in &mut p.transactions[0].splits {
                    s.value_denom = 1000;
                    s.value_num *= 10;
                }
            },
            "currency fraction",
        );
        invalid_case(
            |p| p.transactions[0].splits[0].quantity_num = -5,
            "value equal to quantity",
        );
    }

    #[test]
    fn changed_during_push_replaces_nothing() {
        // Content change.
        let (_d, book, root) = setup();
        let hook = |p: &Path| {
            Connection::open(p)
                .unwrap()
                .execute(
                    "UPDATE accounts SET description = 'edited' WHERE guid = ?1",
                    [CHECKING],
                )
                .unwrap();
        };
        let err = run(
            &book,
            &root,
            &payload(),
            Hooks {
                before_rehash: Some(&hook),
                ..Hooks::default()
            },
        )
        .unwrap_err();
        assert_eq!(err.code, PushRefusalCode::ChangedDuringPush);
        assert_clean(&book, &root);
        let n: i64 = open_ro(&book)
            .unwrap()
            .query_row(
                "SELECT COUNT(*) FROM transactions WHERE guid = ?1",
                [G1],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(n, 0);

        // gnclock row.
        let (_d, book, root) = setup();
        let hook = |p: &Path| {
            Connection::open(p)
                .unwrap()
                .execute("INSERT INTO gnclock VALUES ('h', 2)", [])
                .unwrap();
        };
        let err = run(
            &book,
            &root,
            &payload(),
            Hooks {
                before_rehash: Some(&hook),
                ..Hooks::default()
            },
        )
        .unwrap_err();
        assert_eq!(err.code, PushRefusalCode::ChangedDuringPush);
        assert_clean(&book, &root);

        // -journal sidecar (the book bytes are untouched).
        let (_d, book, root) = setup();
        let h = sha(&book);
        let hook = |p: &Path| fs::write(sidecar(p, "-journal"), b"j").unwrap();
        let err = run(
            &book,
            &root,
            &payload(),
            Hooks {
                before_rehash: Some(&hook),
                ..Hooks::default()
            },
        )
        .unwrap_err();
        assert_eq!(err.code, PushRefusalCode::ChangedDuringPush);
        assert_eq!(sha(&book), h);
        assert_clean(&book, &root);
    }

    #[test]
    fn verify_failed_reports_written_and_backup() {
        let (_d, book, root) = setup();
        let hook = |p: &Path| {
            Connection::open(p)
                .unwrap()
                .execute(
                    "UPDATE accounts SET description = 'late' WHERE guid = ?1",
                    [CHECKING],
                )
                .unwrap();
        };
        let err = run(
            &book,
            &root,
            &payload(),
            Hooks {
                after_rename: Some(&hook),
                ..Hooks::default()
            },
        )
        .unwrap_err();
        assert_eq!(err.code, PushRefusalCode::VerifyFailed);
        let written = err.written.unwrap();
        assert_eq!(written.len(), 2);
        assert!(
            written.iter().any(|w| w.txn_guid == G1) && written.iter().any(|w| w.txn_guid == G2)
        );
        assert!(err.message.contains(".fin-app-backup"));
        assert_clean(&book, &root);
    }

    #[test]
    fn rename_failure_leaves_the_original_intact() {
        let (_d, book, root) = setup();
        let h = sha(&book);
        let err = run(
            &book,
            &root,
            &payload(),
            Hooks {
                fail_rename: true,
                ..Hooks::default()
            },
        )
        .unwrap_err();
        assert_eq!(err.code, PushRefusalCode::WriteFailed);
        assert_eq!(sha(&book), h);
        assert_clean(&book, &root);
    }

    #[test]
    fn backup_names_do_not_collide() {
        let (_d, book, root) = setup();
        let a = run(&book, &root, &payload(), Hooks::default()).unwrap();
        let mut p = payload();
        p.transactions[0].txn_guid = "c0000000000000000000000000000b01".into();
        p.transactions[1].txn_guid = "c0000000000000000000000000000b02".into();
        let b = run(&book, &root, &p, Hooks::default()).unwrap();
        assert_ne!(a.backup_path, b.backup_path);
    }

    #[test]
    fn push_result_and_refusal_with_written_serialize_camel_case() {
        let r = serde_json::to_value(PushResult {
            backup_path: "/b".into(),
            written: vec![PushWritten {
                local_id: 3,
                txn_guid: "g".into(),
            }],
            verified: true,
        })
        .unwrap();
        assert_eq!(r["backupPath"], "/b");
        assert_eq!(r["written"][0]["localId"], 3);
        assert_eq!(r["written"][0]["txnGuid"], "g");
        assert_eq!(r["verified"], true);
        let f = serde_json::to_value(PushRefusal {
            code: PushRefusalCode::VerifyFailed,
            message: "m".into(),
            written: Some(vec![PushWritten {
                local_id: 1,
                txn_guid: "g".into(),
            }]),
        })
        .unwrap();
        assert_eq!(f["code"], "verify_failed");
        assert_eq!(f["written"][0]["txnGuid"], "g");
        let back: PushRefusal = serde_json::from_value(f).unwrap();
        assert_eq!(back.written.unwrap().len(), 1);
    }

    #[test]
    fn payload_and_refusal_use_the_frozen_json_keys() {
        let payload: PushPayload = serde_json::from_str(
            r#"{"transactions":[{"localId":1,"txnGuid":"00000000000000000000000000000001","currencyMnemonic":"USD","postDate":"2026-01-02 10:59:00","enterDate":"2026-01-03 08:00:00","description":"d","num":"","splits":[{"accountGuid":"a","valueNum":-500,"valueDenom":100,"quantityNum":-500,"quantityDenom":100,"memo":""}]}]}"#,
        )
        .unwrap();
        assert_eq!(payload.expected_schema_version, None);
        assert_eq!(payload.transactions[0].splits[0].value_num, -500);
        let refusal = serde_json::to_value(PushRefusal {
            code: PushRefusalCode::ChangedDuringPush,
            message: "m".into(),
            written: None,
        })
        .unwrap();
        assert_eq!(refusal["code"], "changed_during_push");
        assert!(refusal.get("written").is_none());
    }
}
