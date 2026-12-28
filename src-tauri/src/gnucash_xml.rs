//! Read-only GnuCash XML (gzip or plain) book reader.
//!
//! Produces the same [`GnucashBook`] as the SQLite reader for the same book. The file is only
//! ever opened for reading, streamed through `quick_xml` (no DTD / external entity support:
//! a DOCTYPE or an unknown entity is an error) and the decompressed size is capped.

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read};
use std::path::Path;

use flate2::read::GzDecoder;
use quick_xml::events::Event;
use quick_xml::Reader;

use crate::gnucash_book::{
    GnucashBook, GnucashBookAccount, GnucashBookCounts, GnucashBookSplit, GnucashBookTransaction,
    GnucashPrice, GnucashSkippedItem,
};
use crate::gnucash_reader::{
    compute_full_path, is_currency_namespace, normalize_post_date, sort_prices, value_to_cents,
    SKIP_REASON_BUDGET, SKIP_REASON_PRICE_MALFORMED, SKIP_REASON_SCHEDULED, SKIP_REASON_TEMPLATE,
};

/// Largest accepted plain / decompressed document.
const MAX_XML_BYTES: u64 = 512 * 1024 * 1024;

const ERR_PREFIX: &str = "GnuCash XML:";

fn xml_err(detail: impl std::fmt::Display) -> String {
    format!("{ERR_PREFIX} {detail}")
}

/// Fails with an I/O error once more than `remaining` bytes have been read.
struct CappedReader<R> {
    inner: R,
    remaining: u64,
}

impl<R: Read> Read for CappedReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.inner.read(buf)?;
        if n as u64 > self.remaining {
            return Err(io::Error::other("document size exceeds the size limit"));
        }
        self.remaining -= n as u64;
        Ok(n)
    }
}

/// Read a gzip-compressed or plain XML GnuCash book (read-only).
pub(crate) fn read_book_xml(path: &Path) -> Result<GnucashBook, String> {
    read_book_xml_capped(path, MAX_XML_BYTES)
}

fn read_book_xml_capped(path: &Path, cap: u64) -> Result<GnucashBook, String> {
    let file = File::open(path).map_err(|e| xml_err(format!("cannot open file: {e}")))?;
    let mut buffered = BufReader::new(file);
    let gzip = buffered
        .fill_buf()
        .map_err(|e| xml_err(format!("cannot read file: {e}")))?
        .starts_with(&[0x1f, 0x8b]);
    if gzip {
        let decoder = GzDecoder::new(buffered);
        let capped = CappedReader {
            inner: decoder,
            remaining: cap,
        };
        parse_book(BufReader::new(capped), "xml-gzip")
    } else {
        let capped = CappedReader {
            inner: buffered,
            remaining: cap,
        };
        parse_book(BufReader::new(capped), "xml")
    }
}

#[derive(Default)]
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
    template: bool,
}

#[derive(Default)]
struct RawSplit {
    guid: String,
    account_guid: String,
    memo: String,
    action: String,
    reconcile_state: Option<String>,
    value: String,
    /// `split:quantity` as written; the value when absent.
    quantity: Option<String>,
}

/// A `price` element of the `gnc:pricedb`.
#[derive(Default)]
struct RawPrice {
    id: String,
    commodity_space: String,
    commodity: String,
    currency: String,
    time: String,
    source: String,
    value: String,
}

/// A top-level `gnc:commodity` definition (name and CUSIP).
#[derive(Default)]
struct RawCommodity {
    space: String,
    id: String,
    name: String,
    xcode: String,
}

#[derive(Default)]
struct RawTxn {
    guid: String,
    currency_mnemonic: String,
    num: String,
    /// `ts:date` of `trn:date-posted`, as written.
    date_posted: String,
    description: String,
    splits: Vec<RawSplit>,
    template: bool,
}

/// Parse `YYYY-MM-DD HH:MM:SS[ +hhmm]` and return the UTC `YYYY-MM-DD HH:MM:SS` text, the form
/// the SQLite backend stores.
fn ts_to_stored_utc(raw: &str) -> Result<String, String> {
    let malformed = || format!("malformed post_date: {raw}");
    let raw_trim = raw.trim();
    let (stamp, offset) = match raw_trim.split_once(' ') {
        Some((date, rest)) => match rest.split_once(' ') {
            Some((time, off)) => (format!("{date} {time}"), Some(off.trim())),
            None => (raw_trim.to_string(), None),
        },
        None => return Err(malformed()),
    };
    // Validate shape and ranges through the shared normaliser.
    normalize_post_date(&stamp)?;
    let num = |range: std::ops::Range<usize>| stamp[range].parse::<i64>().map_err(|_| malformed());
    let (y, mo, d) = (num(0..4)?, num(5..7)?, num(8..10)?);
    let (h, mi, s) = (num(11..13)?, num(14..16)?, num(17..19)?);
    let offset_secs = match offset {
        None => 0,
        Some(off) => {
            let b = off.as_bytes();
            if b.len() != 5
                || !(b[0] == b'+' || b[0] == b'-')
                || !b[1..].iter().all(u8::is_ascii_digit)
            {
                return Err(malformed());
            }
            let hh: i64 = off[1..3].parse().map_err(|_| malformed())?;
            let mm: i64 = off[3..5].parse().map_err(|_| malformed())?;
            let secs = hh * 3600 + mm * 60;
            if b[0] == b'-' {
                -secs
            } else {
                secs
            }
        }
    };
    let epoch = days_from_civil(y, mo, d) * 86_400 + h * 3600 + mi * 60 + s - offset_secs;
    let days = epoch.div_euclid(86_400);
    let rem = epoch.rem_euclid(86_400);
    let (cy, cm, cd) = civil_from_days(days);
    Ok(format!(
        "{cy:04}-{cm:02}-{cd:02} {:02}:{:02}:{:02}",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    ))
}

/// Days since 1970-01-01 for a proleptic Gregorian date.
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn parse_rational(raw: &str) -> Result<(i64, i64), String> {
    let (n, d) = raw
        .trim()
        .split_once('/')
        .ok_or_else(|| format!("malformed split value: {raw}"))?;
    let n = n
        .trim()
        .parse::<i64>()
        .map_err(|_| format!("malformed split value: {raw}"))?;
    let d = d
        .trim()
        .parse::<i64>()
        .map_err(|_| format!("malformed split value: {raw}"))?;
    Ok((n, d))
}

/// Validate one transaction's splits and convert them; `Err` is the skip reason.
/// Mirrors the SQLite reader (splits ordered by guid, first failure wins).
fn build_splits(
    txn_guid: &str,
    mut raw: Vec<RawSplit>,
    known_accounts: &HashSet<String>,
) -> Result<Vec<GnucashBookSplit>, String> {
    if raw.len() < 2 {
        return Err(format!(
            "transaction {txn_guid} has fewer than 2 splits (malformed)"
        ));
    }
    raw.sort_by(|a, b| a.guid.cmp(&b.guid));
    let mut splits = Vec::with_capacity(raw.len());
    for split in raw {
        if !known_accounts.contains(&split.account_guid) {
            return Err(format!(
                "unknown account guid on split: {}",
                split.account_guid
            ));
        }
        let (num, denom) = parse_rational(&split.value)?;
        let value_cents = value_to_cents(num, denom, 100)?;
        let (quantity_num, quantity_denom) = match &split.quantity {
            Some(q) => parse_rational(q)?,
            None => (num, denom),
        };
        splits.push(GnucashBookSplit {
            split_guid: split.guid,
            account_guid: split.account_guid,
            memo: split.memo,
            action: split.action,
            value_cents,
            reconcile_state: split.reconcile_state.unwrap_or_else(|| "n".to_string()),
            quantity_num,
            quantity_denom,
        });
    }
    Ok(splits)
}

/// Does the element path end with `tail`?
fn ends_with(path: &[String], tail: &[&str]) -> bool {
    path.len() >= tail.len()
        && path[path.len() - tail.len()..]
            .iter()
            .zip(tail)
            .all(|(a, b)| a == b)
}

#[derive(Default)]
struct Collected {
    accounts: Vec<RawAccount>,
    txns: Vec<RawTxn>,
    scheduled: Vec<(String, String)>,
    budgets: Vec<(String, String)>,
    prices: u64,
    price_rows: Vec<RawPrice>,
    commodities: Vec<RawCommodity>,
}

struct Parser {
    path: Vec<String>,
    text: String,
    out: Collected,
    account: Option<RawAccount>,
    txn: Option<RawTxn>,
    split: Option<RawSplit>,
    sx: Option<(String, String)>,
    budget: Option<(String, String)>,
    price: Option<RawPrice>,
    commodity: Option<RawCommodity>,
    slot_key: String,
    slot_value: String,
}

impl Parser {
    fn new() -> Self {
        Parser {
            path: Vec::new(),
            text: String::new(),
            out: Collected::default(),
            account: None,
            txn: None,
            split: None,
            sx: None,
            budget: None,
            price: None,
            commodity: None,
            slot_key: String::new(),
            slot_value: String::new(),
        }
    }

    fn in_template(&self) -> bool {
        self.path.iter().any(|p| p == "gnc:template-transactions")
    }

    fn start(&mut self, name: &str) {
        self.path.push(name.to_string());
        self.text.clear();
        let parent_is = |p: &Parser, n: &str| p.path.len() >= 2 && p.path[p.path.len() - 2] == n;
        match name {
            "gnc:account" => {
                self.account = Some(RawAccount {
                    template: self.in_template(),
                    ..RawAccount::default()
                });
            }
            "gnc:transaction" => {
                self.txn = Some(RawTxn {
                    template: self.in_template(),
                    ..RawTxn::default()
                });
            }
            "trn:split" => self.split = Some(RawSplit::default()),
            "gnc:schedxaction" => self.sx = Some((String::new(), String::new())),
            "gnc:budget" => self.budget = Some((String::new(), String::new())),
            "price" if parent_is(self, "gnc:pricedb") => {
                self.out.prices += 1;
                self.price = Some(RawPrice::default());
            }
            "gnc:commodity" if parent_is(self, "gnc:book") => {
                self.commodity = Some(RawCommodity::default());
            }
            "slot" if ends_with(&self.path, &["act:slots", "slot"]) => {
                self.slot_key.clear();
                self.slot_value.clear();
            }
            _ => {}
        }
    }

    fn end(&mut self, name: &str) {
        let text = std::mem::take(&mut self.text);
        let p = &self.path;
        if let Some(acct) = self.account.as_mut() {
            if ends_with(p, &["gnc:account", "act:name"]) {
                acct.name = text.clone();
            } else if ends_with(p, &["gnc:account", "act:id"]) {
                acct.guid = text.clone();
            } else if ends_with(p, &["gnc:account", "act:type"]) {
                acct.account_type = text.clone();
            } else if ends_with(p, &["gnc:account", "act:parent"]) {
                acct.parent_guid = Some(text.clone());
            } else if ends_with(p, &["gnc:account", "act:description"]) {
                acct.description = text.clone();
            } else if ends_with(p, &["gnc:account", "act:commodity", "cmdty:space"]) {
                acct.namespace = if text == "ISO4217" {
                    "CURRENCY".to_string()
                } else {
                    text.clone()
                };
            } else if ends_with(p, &["gnc:account", "act:commodity", "cmdty:id"]) {
                acct.mnemonic = text.clone();
            } else if ends_with(p, &["gnc:account", "act:commodity-scu"]) {
                acct.scu = text.trim().parse().unwrap_or(0);
            } else if ends_with(p, &["act:slots", "slot", "slot:key"]) {
                self.slot_key = text.clone();
            } else if ends_with(p, &["act:slots", "slot", "slot:value"]) {
                self.slot_value = text.clone();
            } else if ends_with(p, &["act:slots", "slot"]) && self.slot_value.trim() == "true" {
                match self.slot_key.as_str() {
                    "placeholder" => acct.placeholder = true,
                    "hidden" => acct.hidden = true,
                    _ => {}
                }
            }
        }
        if let Some(txn) = self.txn.as_mut() {
            if let Some(split) = self.split.as_mut() {
                if ends_with(p, &["trn:split", "split:id"]) {
                    split.guid = text.clone();
                } else if ends_with(p, &["trn:split", "split:memo"]) {
                    split.memo = text.clone();
                } else if ends_with(p, &["trn:split", "split:action"]) {
                    split.action = text.clone();
                } else if ends_with(p, &["trn:split", "split:reconciled-state"]) {
                    split.reconcile_state = Some(text.clone());
                } else if ends_with(p, &["trn:split", "split:value"]) {
                    split.value = text.clone();
                } else if ends_with(p, &["trn:split", "split:quantity"]) {
                    split.quantity = Some(text.clone());
                } else if ends_with(p, &["trn:split", "split:account"]) {
                    split.account_guid = text.clone();
                }
            } else if ends_with(p, &["gnc:transaction", "trn:id"]) {
                txn.guid = text.clone();
            } else if ends_with(p, &["gnc:transaction", "trn:currency", "cmdty:id"]) {
                txn.currency_mnemonic = text.clone();
            } else if ends_with(p, &["gnc:transaction", "trn:num"]) {
                txn.num = text.clone();
            } else if ends_with(p, &["gnc:transaction", "trn:description"]) {
                txn.description = text.clone();
            } else if ends_with(p, &["trn:date-posted", "ts:date"]) {
                txn.date_posted = text.clone();
            }
        }
        if let Some(price) = self.price.as_mut() {
            if ends_with(p, &["price", "price:id"]) {
                price.id = text.clone();
            } else if ends_with(p, &["price:commodity", "cmdty:space"]) {
                price.commodity_space = text.clone();
            } else if ends_with(p, &["price:commodity", "cmdty:id"]) {
                price.commodity = text.clone();
            } else if ends_with(p, &["price:currency", "cmdty:id"]) {
                price.currency = text.clone();
            } else if ends_with(p, &["price:time", "ts:date"]) {
                price.time = text.clone();
            } else if ends_with(p, &["price", "price:source"]) {
                price.source = text.clone();
            } else if ends_with(p, &["price", "price:value"]) {
                price.value = text.clone();
            }
        }
        if let Some(c) = self.commodity.as_mut() {
            if ends_with(p, &["gnc:commodity", "cmdty:space"]) {
                c.space = text.clone();
            } else if ends_with(p, &["gnc:commodity", "cmdty:id"]) {
                c.id = text.clone();
            } else if ends_with(p, &["gnc:commodity", "cmdty:name"]) {
                c.name = text.clone();
            } else if ends_with(p, &["gnc:commodity", "cmdty:xcode"]) {
                c.xcode = text.clone();
            }
        }
        if let Some(sx) = self.sx.as_mut() {
            if ends_with(p, &["gnc:schedxaction", "sx:id"]) {
                sx.0 = text.clone();
            } else if ends_with(p, &["gnc:schedxaction", "sx:name"]) {
                sx.1 = text.clone();
            }
        } else if let Some(b) = self.budget.as_mut() {
            if ends_with(p, &["gnc:budget", "bgt:id"]) {
                b.0 = text.clone();
            } else if ends_with(p, &["gnc:budget", "bgt:name"]) {
                b.1 = text.clone();
            }
        }
        match name {
            "gnc:account" => {
                if let Some(a) = self.account.take() {
                    self.out.accounts.push(a);
                }
            }
            "trn:split" => {
                if let (Some(s), Some(t)) = (self.split.take(), self.txn.as_mut()) {
                    t.splits.push(s);
                }
            }
            "gnc:transaction" => {
                if let Some(t) = self.txn.take() {
                    self.out.txns.push(t);
                }
            }
            "price" if self.price.is_some() && self.path.len() >= 2 => {
                if let Some(pr) = self.price.take() {
                    self.out.price_rows.push(pr);
                }
            }
            "gnc:commodity" => {
                if let Some(c) = self.commodity.take() {
                    self.out.commodities.push(c);
                }
            }
            "gnc:schedxaction" => {
                if let Some(s) = self.sx.take() {
                    self.out.scheduled.push(s);
                }
            }
            "gnc:budget" => {
                if let Some(b) = self.budget.take() {
                    self.out.budgets.push(b);
                }
            }
            _ => {}
        }
        self.path.pop();
    }
}

/// `ISO4217` is reported as `CURRENCY`, like the account namespace.
fn normalize_namespace(space: &str) -> String {
    if space == "ISO4217" {
        "CURRENCY".to_string()
    } else {
        space.to_string()
    }
}

fn element_name(raw: &str) -> Result<String, String> {
    Ok(raw.to_string())
}

fn parse_book<R: BufRead>(source: R, format: &str) -> Result<GnucashBook, String> {
    let mut reader = Reader::from_reader(source);
    let mut parser = Parser::new();
    let mut buf = Vec::new();
    let mut saw_root_element = false;

    loop {
        let event = reader
            .read_event_into(&mut buf)
            .map_err(|e| xml_err(format!("malformed document: {e}")))?;
        match event {
            Event::Start(e) => {
                saw_root_element = true;
                parser.start(&element_name(e.name().as_ref())?);
            }
            Event::Empty(e) => {
                saw_root_element = true;
                let name = element_name(e.name().as_ref())?;
                parser.start(&name);
                parser.end(&name);
            }
            Event::End(e) => {
                let name = element_name(e.name().as_ref())?;
                parser.end(&name);
            }
            // quick-xml >= 0.38 reports entity references as separate `GeneralRef`
            // events, so `Text` carries only literal character data.
            Event::Text(t) => {
                parser.text.push_str(&t.into_inner());
            }
            Event::GeneralRef(r) => {
                if r.is_char_ref() {
                    let ch = r
                        .resolve_char_ref()
                        .map_err(|e| xml_err(format!("unsupported entity or text: {e}")))?
                        .ok_or_else(|| xml_err("unsupported entity or text: bad char ref"))?;
                    parser.text.push(ch);
                } else {
                    let name = r.into_inner();
                    let resolved =
                        quick_xml::escape::resolve_xml_entity(&name).ok_or_else(|| {
                            xml_err(format!(
                                "unsupported entity or text: unknown entity &{name};"
                            ))
                        })?;
                    parser.text.push_str(resolved);
                }
            }
            Event::CData(c) => {
                parser.text.push_str(&c.into_inner());
            }
            Event::DocType(_) => {
                return Err(xml_err("DOCTYPE declarations are not supported"));
            }
            Event::Eof => break,
            Event::Decl(_) | Event::PI(_) | Event::Comment(_) => {}
        }
        buf.clear();
    }

    if !saw_root_element || !parser.path.is_empty() {
        return Err(xml_err("unexpected end of document (truncated file)"));
    }
    assemble(parser.out, format)
}

fn assemble(c: Collected, format: &str) -> Result<GnucashBook, String> {
    let root_guid = c
        .accounts
        .iter()
        .find(|a| !a.template && a.account_type == "ROOT")
        .map(|a| a.guid.clone())
        .ok_or_else(|| xml_err("no ROOT account found"))?;

    let real: Vec<&RawAccount> = c.accounts.iter().filter(|a| !a.template).collect();
    let names: HashMap<String, String> = real
        .iter()
        .map(|a| (a.guid.clone(), a.name.clone()))
        .collect();
    let parents: HashMap<String, Option<String>> = real
        .iter()
        .map(|a| (a.guid.clone(), a.parent_guid.clone()))
        .collect();
    let types: HashMap<String, String> = real
        .iter()
        .map(|a| (a.guid.clone(), a.account_type.clone()))
        .collect();
    let known_accounts: HashSet<String> = real.iter().map(|a| a.guid.clone()).collect();
    let commodity_info: HashMap<(String, String), &RawCommodity> = c
        .commodities
        .iter()
        .map(|d| (normalize_namespace(&d.space), d.id.clone()))
        .zip(c.commodities.iter())
        .collect();

    let mut accounts: Vec<GnucashBookAccount> = real
        .iter()
        .map(|a| {
            let info = commodity_info.get(&(a.namespace.clone(), a.mnemonic.clone()));
            let security = !a.namespace.is_empty() && !is_currency_namespace(&a.namespace);
            let (cusip, fullname) = match info {
                Some(d) if security => (
                    Some(d.xcode.clone()).filter(|x| !x.trim().is_empty()),
                    d.name.clone(),
                ),
                _ => (None, String::new()),
            };
            GnucashBookAccount {
                guid: a.guid.clone(),
                name: a.name.clone(),
                account_type: a.account_type.clone(),
                parent_guid: a.parent_guid.clone(),
                placeholder: a.placeholder,
                hidden: a.hidden,
                description: a.description.clone(),
                commodity_namespace: a.namespace.clone(),
                commodity_mnemonic: a.mnemonic.clone(),
                commodity_fraction: a.scu,
                full_path: compute_full_path(&a.guid, &names, &parents, &types),
                commodity_cusip: cusip,
                commodity_fullname: fullname,
            }
        })
        .collect();
    accounts.sort_by(|a, b| a.full_path.cmp(&b.full_path).then(a.guid.cmp(&b.guid)));

    let mut transactions: Vec<GnucashBookTransaction> = Vec::new();
    let mut skipped_txns: Vec<(String, GnucashSkippedItem)> = Vec::new();
    let mut template_items: Vec<GnucashSkippedItem> = Vec::new();
    let mut non_template_count: u64 = 0;

    for txn in c.txns {
        if txn.template {
            template_items.push(GnucashSkippedItem {
                kind: "template_transaction".to_string(),
                guid: Some(txn.guid),
                description: txn.description,
                reason: SKIP_REASON_TEMPLATE.to_string(),
            });
            continue;
        }
        non_template_count += 1;

        // The SQLite backend stores the UTC text; use it for both the date and skip ordering.
        let stored = ts_to_stored_utc(&txn.date_posted);
        let sort_key = stored.clone().unwrap_or_else(|_| txn.date_posted.clone());
        let converted = stored
            .and_then(|s| normalize_post_date(&s))
            .and_then(|post_date| {
                build_splits(&txn.guid, txn.splits, &known_accounts)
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
                sort_key,
                GnucashSkippedItem {
                    kind: "transaction".to_string(),
                    guid: Some(txn.guid),
                    description: txn.description,
                    reason,
                },
            )),
        }
    }
    transactions.sort_by(|a, b| {
        a.post_date
            .cmp(&b.post_date)
            .then(a.txn_guid.cmp(&b.txn_guid))
    });
    skipped_txns.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.guid.cmp(&b.1.guid)));
    template_items.sort_by(|a, b| a.guid.cmp(&b.guid));
    let mut scheduled = c.scheduled;
    scheduled.sort();
    let mut budgets = c.budgets;
    budgets.sort();

    let mut skipped: Vec<GnucashSkippedItem> =
        skipped_txns.into_iter().map(|(_, item)| item).collect();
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
    let mut prices: Vec<GnucashPrice> = Vec::new();
    let mut malformed_prices: Vec<GnucashSkippedItem> = Vec::new();
    for row in c.price_rows {
        let converted = ts_to_stored_utc(&row.time)
            .and_then(|stored| normalize_post_date(&stored))
            .and_then(|date| parse_rational(&row.value).map(|(n, d)| (date, n, d)));
        match converted {
            Ok((date, value_num, value_denom))
                if value_denom != 0 && !row.commodity.is_empty() && !row.currency.is_empty() =>
            {
                prices.push(GnucashPrice {
                    commodity: row.commodity,
                    currency: row.currency,
                    date,
                    value_num,
                    value_denom,
                    source: row.source,
                });
            }
            _ => malformed_prices.push(GnucashSkippedItem {
                kind: "price".to_string(),
                guid: Some(row.id),
                description: format!("{}/{} {}", row.commodity, row.currency, row.time),
                reason: SKIP_REASON_PRICE_MALFORMED.to_string(),
            }),
        }
    }
    sort_prices(&mut prices);
    malformed_prices.sort_by(|a, b| a.guid.cmp(&b.guid));
    skipped.extend(malformed_prices);

    let counts = GnucashBookCounts {
        accounts: accounts.len() as u64,
        transactions: non_template_count,
        prices: c.prices,
        scheduled_transactions: scheduled.len() as u64,
        budgets: budgets.len() as u64,
    };

    Ok(GnucashBook {
        format: format.to_string(),
        root_guid,
        accounts,
        transactions,
        skipped,
        counts,
        prices,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gnucash_book::gnucash_read_book;
    use flate2::write::GzEncoder;
    use flate2::Compression;
    use sha2::{Digest, Sha256};
    use std::fs;
    use std::io::Write;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_temp_path(suffix: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("time went backwards")
            .as_nanos();
        std::env::temp_dir().join(format!(
            "fin-app-gnucash-xml-{nanos}-{}-{suffix}",
            std::process::id()
        ))
    }

    fn fixture_dir() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("tests")
            .join("fixtures")
            .join("gnucash")
    }

    fn fixture_xml_path() -> PathBuf {
        fixture_dir().join("full-book.gnucash.xml")
    }

    fn golden(format: &str) -> GnucashBook {
        let raw = fs::read_to_string(fixture_dir().join("full-book-output.json"))
            .expect("golden JSON must exist");
        let mut book: GnucashBook = serde_json::from_str(&raw).expect("golden JSON parses");
        book.format = format.to_string();
        book
    }

    fn gzip_copy(bytes: &[u8], suffix: &str) -> PathBuf {
        let path = unique_temp_path(suffix);
        let mut enc = GzEncoder::new(Vec::new(), Compression::default());
        enc.write_all(bytes).unwrap();
        fs::write(&path, enc.finish().unwrap()).unwrap();
        path
    }

    fn write_temp(content: &str, suffix: &str) -> PathBuf {
        let path = unique_temp_path(suffix);
        fs::write(&path, content).unwrap();
        path
    }

    fn sha(path: &Path) -> Vec<u8> {
        Sha256::digest(fs::read(path).unwrap()).to_vec()
    }

    #[test]
    fn plain_xml_equals_the_golden_book() {
        let book = read_book_xml(&fixture_xml_path()).expect("fixture reads");
        assert_eq!(book, golden("xml"));
    }

    #[test]
    fn gzip_xml_equals_the_golden_book() {
        let gz = gzip_copy(&fs::read(fixture_xml_path()).unwrap(), "book.gnucash");
        let book = read_book_xml(&gz).expect("gzip fixture reads");
        let _ = fs::remove_file(&gz);
        assert_eq!(book, golden("xml-gzip"));
    }

    #[test]
    fn dispatcher_reads_plain_and_gzip_xml() {
        let plain = fixture_xml_path();
        let book = gnucash_read_book(plain.display().to_string()).expect("plain dispatch");
        assert_eq!(book.format, "xml");
        let gz = gzip_copy(&fs::read(&plain).unwrap(), "dispatch.gnucash");
        let book = gnucash_read_book(gz.display().to_string()).expect("gzip dispatch");
        let _ = fs::remove_file(&gz);
        assert_eq!(book.format, "xml-gzip");
    }

    #[test]
    fn reading_does_not_modify_the_file() {
        let copy = unique_temp_path("sha.xml");
        fs::copy(fixture_xml_path(), &copy).unwrap();
        let before = sha(&copy);
        read_book_xml(&copy).expect("reads");
        let after = sha(&copy);
        let _ = fs::remove_file(&copy);
        assert_eq!(before, after);
    }

    #[test]
    fn oversized_gzip_is_refused() {
        let gz = gzip_copy(&vec![b' '; 10_000], "bomb.gnucash");
        let err = read_book_xml_capped(&gz, 1_000).unwrap_err();
        let _ = fs::remove_file(&gz);
        assert!(err.starts_with("GnuCash XML:"), "{err}");
        assert!(err.contains("size limit"), "{err}");
    }

    #[test]
    fn oversized_plain_file_is_refused() {
        let path = write_temp(&fs::read_to_string(fixture_xml_path()).unwrap(), "big.xml");
        let err = read_book_xml_capped(&path, 1_000).unwrap_err();
        let _ = fs::remove_file(&path);
        assert!(err.starts_with("GnuCash XML:"), "{err}");
        assert!(err.contains("size limit"), "{err}");
    }

    #[test]
    fn doctype_without_entities_is_refused() {
        let path = write_temp(
            "<?xml version=\"1.0\"?><!DOCTYPE gnc-v2><gnc-v2><gnc:book/></gnc-v2>",
            "doctype.xml",
        );
        let err = read_book_xml(&path).unwrap_err();
        let _ = fs::remove_file(&path);
        assert!(err.starts_with("GnuCash XML:"), "{err}");
        assert!(err.contains("DOCTYPE"), "{err}");
    }

    fn account_xml(
        guid: &str,
        name: &str,
        kind: &str,
        parent: Option<&str>,
        space: &str,
    ) -> String {
        let commodity = if kind == "ROOT" {
            String::new()
        } else {
            format!(
                "<act:commodity><cmdty:space>{space}</cmdty:space><cmdty:id>USD</cmdty:id></act:commodity>\
                 <act:commodity-scu>100</act:commodity-scu>"
            )
        };
        let parent = parent
            .map(|p| format!("<act:parent type=\"guid\">{p}</act:parent>"))
            .unwrap_or_default();
        format!(
            "<gnc:account><act:name>{name}</act:name><act:id type=\"guid\">{guid}</act:id>\
             <act:type>{kind}</act:type>{commodity}{parent}</gnc:account>"
        )
    }

    /// A transaction with a single split (always skipped: fewer than 2 splits).
    fn lone_txn_xml(guid: &str, date: &str) -> String {
        format!(
            "<gnc:transaction><trn:id type=\"guid\">{guid}</trn:id>\
             <trn:currency><cmdty:space>CURRENCY</cmdty:space><cmdty:id>USD</cmdty:id></trn:currency>\
             <trn:date-posted><ts:date>{date}</ts:date></trn:date-posted>\
             <trn:description>d-{guid}</trn:description>\
             <trn:splits><trn:split><split:id type=\"guid\">s-{guid}</split:id>\
             <split:reconciled-state>n</split:reconciled-state><split:value>1/100</split:value>\
             <split:account type=\"guid\">chk</split:account></trn:split></trn:splits></gnc:transaction>"
        )
    }

    #[test]
    fn skipped_items_follow_the_sqlite_reader_order() {
        let doc = format!(
            "<gnc-v2><gnc:book>{root}{chk}\
             <gnc:template-transactions>{troot}{t_z}{t_a}</gnc:template-transactions>\
             {x_cc}{x_bb}{x_aa}\
             <gnc:schedxaction><sx:id type=\"guid\">sz</sx:id><sx:name>sz</sx:name></gnc:schedxaction>\
             <gnc:schedxaction><sx:id type=\"guid\">sa</sx:id><sx:name>sa</sx:name></gnc:schedxaction>\
             <gnc:budget><bgt:id type=\"guid\">bz</bgt:id><bgt:name>bz</bgt:name></gnc:budget>\
             <gnc:budget><bgt:id type=\"guid\">ba</bgt:id><bgt:name>ba</bgt:name></gnc:budget>\
             <gnc:pricedb><price/></gnc:pricedb>\
             </gnc:book></gnc-v2>",
            root = account_xml("root", "Root Account", "ROOT", None, ""),
            chk = account_xml("chk", "Chk", "BANK", Some("root"), "CURRENCY"),
            troot = account_xml("troot", "Template Root", "ROOT", None, ""),
            // template transactions listed out of guid order
            t_z = lone_txn_xml("tz", "2026-01-01 10:00:00 +0000"),
            t_a = lone_txn_xml("ta", "2026-01-01 10:00:00 +0000"),
            // 08:00 -0500 is 13:00 UTC, i.e. AFTER the two 10:00 UTC ones even though its
            // raw text sorts first.
            x_cc = lone_txn_xml("a0", "2026-03-01 08:00:00 -0500"),
            x_bb = lone_txn_xml("bb", "2026-03-01 10:00:00 +0000"),
            x_aa = lone_txn_xml("aa", "2026-03-01 10:00:00 +0000"),
        );
        let path = write_temp(&doc, "order.xml");
        let book = read_book_xml(&path).unwrap();
        let _ = fs::remove_file(&path);
        let sequence: Vec<(String, String)> = book
            .skipped
            .iter()
            .map(|s| (s.kind.clone(), s.guid.clone().unwrap_or_default()))
            .collect();
        let expected: Vec<(&str, &str)> = vec![
            ("transaction", "aa"),
            ("transaction", "bb"),
            ("transaction", "a0"),
            ("template_transaction", "ta"),
            ("template_transaction", "tz"),
            ("scheduled_transaction", "sa"),
            ("scheduled_transaction", "sz"),
            ("budget", "ba"),
            ("budget", "bz"),
            ("price", ""),
        ];
        let expected: Vec<(String, String)> = expected
            .into_iter()
            .map(|(k, g)| (k.to_string(), g.to_string()))
            .collect();
        assert_eq!(sequence, expected);
    }

    #[test]
    fn iso4217_namespace_maps_to_currency() {
        let doc = format!(
            "<gnc-v2><gnc:book>{}{}</gnc:book></gnc-v2>",
            account_xml("root", "Root Account", "ROOT", None, ""),
            account_xml("chk", "Chk", "BANK", Some("root"), "ISO4217"),
        );
        let path = write_temp(&doc, "iso.xml");
        let book = read_book_xml(&path).unwrap();
        let _ = fs::remove_file(&path);
        let chk = book.accounts.iter().find(|a| a.guid == "chk").unwrap();
        assert_eq!(chk.commodity_namespace, "CURRENCY");
        assert_eq!(chk.commodity_mnemonic, "USD");
    }

    #[test]
    fn doctype_with_external_entity_is_refused() {
        let secret = unique_temp_path("secret.txt");
        fs::write(&secret, "TOP-SECRET").unwrap();
        let doc = format!(
            "<?xml version=\"1.0\"?><!DOCTYPE gnc-v2 [<!ENTITY xxe SYSTEM \"file://{}\">]>\
             <gnc-v2><gnc:book><gnc:account><act:name>&xxe;</act:name></gnc:account></gnc:book></gnc-v2>",
            secret.display()
        );
        let path = write_temp(&doc, "xxe.xml");
        let err = read_book_xml(&path).unwrap_err();
        let _ = fs::remove_file(&path);
        let _ = fs::remove_file(&secret);
        assert!(err.starts_with("GnuCash XML:"), "{err}");
        assert!(!err.contains("TOP-SECRET"), "{err}");
    }

    #[test]
    fn unknown_entity_without_doctype_is_refused() {
        let path = write_temp(
            "<gnc-v2><gnc:book><gnc:account><act:name>&xxe;</act:name></gnc:account></gnc:book></gnc-v2>",
            "entity.xml",
        );
        let err = read_book_xml(&path).unwrap_err();
        let _ = fs::remove_file(&path);
        assert!(err.starts_with("GnuCash XML:"), "{err}");
    }

    #[test]
    fn truncated_and_malformed_xml_are_refused() {
        let full = fs::read_to_string(fixture_xml_path()).unwrap();
        let truncated = write_temp(&full[..full.len() / 2], "trunc.xml");
        let err = read_book_xml(&truncated).unwrap_err();
        let _ = fs::remove_file(&truncated);
        assert!(err.starts_with("GnuCash XML:"), "{err}");

        let mismatched = write_temp("<gnc-v2><a></b></gnc-v2>", "bad.xml");
        let err = read_book_xml(&mismatched).unwrap_err();
        let _ = fs::remove_file(&mismatched);
        assert!(err.starts_with("GnuCash XML:"), "{err}");

        let empty = write_temp("", "empty.xml");
        let err = read_book_xml(&empty).unwrap_err();
        let _ = fs::remove_file(&empty);
        assert!(err.starts_with("GnuCash XML:"), "{err}");
    }

    #[test]
    fn corrupt_gzip_is_refused() {
        let path = unique_temp_path("corrupt.gnucash");
        fs::write(&path, [0x1f_u8, 0x8b, 0x08, 0x00, 0x01, 0x02, 0x03]).unwrap();
        let err = read_book_xml(&path).unwrap_err();
        let _ = fs::remove_file(&path);
        assert!(err.starts_with("GnuCash XML:"), "{err}");
    }

    #[test]
    fn entities_and_character_references_are_decoded() {
        let doc = "<gnc-v2><gnc:book>\
            <gnc:account><act:name>Root</act:name><act:id>r</act:id><act:type>ROOT</act:type></gnc:account>\
            <gnc:account><act:name>A &amp; B &#65;&#x42;</act:name><act:id>a</act:id>\
              <act:type>BANK</act:type><act:parent>r</act:parent></gnc:account>\
            </gnc:book></gnc-v2>";
        let path = write_temp(doc, "entities.xml");
        let book = read_book_xml(&path).unwrap();
        let _ = fs::remove_file(&path);
        assert_eq!(book.accounts[1].name, "A & B AB");
        assert_eq!(book.accounts[1].full_path, "A & B AB");
        assert_eq!(book.accounts[0].commodity_fraction, 0);
    }

    #[test]
    fn unknown_entities_and_invalid_char_refs_are_refused() {
        for (name, body) in [
            ("unknown-entity.xml", "A &nbsp; B"),
            ("zero-char-ref.xml", "A &#0; B"),
            ("bad-char-ref.xml", "A &#xZZ; B"),
        ] {
            let doc = format!(
                "<gnc-v2><gnc:book><gnc:account><act:name>{body}</act:name>\
                 <act:id>r</act:id><act:type>ROOT</act:type></gnc:account></gnc:book></gnc-v2>"
            );
            let path = write_temp(&doc, name);
            let err = read_book_xml(&path).unwrap_err();
            let _ = fs::remove_file(&path);
            assert!(err.starts_with("GnuCash XML:"), "{name}: {err}");
        }
    }

    #[test]
    fn timestamps_convert_to_utc_across_the_date_line() {
        assert_eq!(
            ts_to_stored_utc("2026-02-14 10:59:00 +0000").unwrap(),
            "2026-02-14 10:59:00"
        );
        assert_eq!(
            ts_to_stored_utc("2026-02-14 22:30:00 -0500").unwrap(),
            "2026-02-15 03:30:00"
        );
        assert_eq!(
            ts_to_stored_utc("2026-01-01 00:15:00 +0100").unwrap(),
            "2025-12-31 23:15:00"
        );
        assert!(ts_to_stored_utc("garbage").is_err());
        assert!(ts_to_stored_utc("2026-13-01 00:00:00 +0000").is_err());
    }
}
