//! Live price quotes (phase 2 of the investment module).
//!
//! The only place fin-app talks to a price service: Tiingo (daily closes of stocks, ETFs and
//! mutual funds), goldprice.dev (gold, silver, platinum and palladium spot) and Alpha Vantage
//! (the fallback). Every request goes through an injected [`QuoteFetcher`]; every quote number
//! is read from the raw JSON text into an exact decimal string (never through `f64`); a
//! per-computer [`UsageLedger`] keeps each provider inside its free tier across restarts; API
//! keys live in the operating system's password store (`outlook_store`).
//!
//! Commands (contract: `tests/fixtures/price-quotes-ipc.json`): `price_quotes_key_status`,
//! `price_quotes_set_key`, `price_quotes_clear_key`, `price_quotes_fetch`,
//! `price_quotes_usage`. Nothing here logs, and no message holds a key, a URL or response text.

use std::collections::BTreeMap;
use std::fmt;
use std::io;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use futures_util::future::BoxFuture;
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use tauri::State;
use url::Url;

use crate::db::{self, OpenBookState};
use crate::outlook_store::{KeyringStore, SecretStore, StoreError};

/// Fixed hosts; nothing else is ever requested.
pub const TIINGO_HOST: &str = "api.tiingo.com";
pub const GOLDPRICE_HOST: &str = "api.goldprice.dev";
pub const ALPHAVANTAGE_HOST: &str = "www.alphavantage.co";

/// Largest response body read, in bytes; a larger one is `bad_response`.
pub const MAX_BODY_BYTES: usize = 1024 * 1024;
/// Most symbols in one `price_quotes_fetch` call (after duplicates are removed).
pub const MAX_SYMBOLS: usize = 50;
/// The metal symbols, priced per troy ounce in US dollars.
pub const METALS: [&str; 4] = ["XAU", "XAG", "XPT", "XPD"];
/// File name of the usage ledger in `app_local_data_dir()`.
pub const USAGE_FILE: &str = "price-quotes-usage.json";

const MINUTE: u64 = 60;
const HOUR: u64 = 3_600;
const DAY: u64 = 86_400;
/// How long a provider stays blocked after a 429 without `Retry-After`, or after a damaged
/// ledger file.
const DEFAULT_BLOCK_SECS: u64 = HOUR;
/// Upper bound on a `Retry-After` wait, so a bogus header cannot block a provider for ever.
const MAX_RETRY_AFTER_SECS: u64 = 31 * DAY;

// ------------------------------------------------------------------ providers

/// A price service.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    Tiingo,
    Goldprice,
    Alphavantage,
}

impl Provider {
    /// Fixed order of `price_quotes_usage` rows.
    pub const ALL: [Provider; 3] = [
        Provider::Tiingo,
        Provider::Goldprice,
        Provider::Alphavantage,
    ];

    fn parse(id: &str) -> Result<Self, QuoteError> {
        match id {
            "tiingo" => Ok(Self::Tiingo),
            "goldprice" => Ok(Self::Goldprice),
            "alphavantage" => Ok(Self::Alphavantage),
            _ => Err(QuoteError::with_message(
                ErrorCode::InvalidInput,
                "The price service must be tiingo, goldprice or alphavantage.",
            )),
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Tiingo => "Tiingo",
            Self::Goldprice => "goldprice.dev",
            Self::Alphavantage => "Alpha Vantage",
        }
    }

    /// Entry name in the password store (service `fin-app`).
    pub fn key_entry(self) -> &'static str {
        match self {
            Self::Tiingo => "price-quotes.tiingo",
            Self::Goldprice => "price-quotes.goldprice",
            Self::Alphavantage => "price-quotes.alphavantage",
        }
    }
}

// ------------------------------------------------------------------ errors

/// Codes of a command error (the whole call failed).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    InvalidInput,
    NoKey,
    NoPasswordStore,
    BookReadOnly,
    BudgetExhausted,
    RateLimited,
    Unauthorized,
    Offline,
    BadResponse,
    Failed,
}

/// The one error the commands return. The message is short, plain and never holds a key, a
/// URL or response text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuoteError {
    pub code: ErrorCode,
    pub message: String,
    pub retry_after_secs: Option<u64>,
}

impl QuoteError {
    pub fn new(code: ErrorCode) -> Self {
        use ErrorCode::*;
        let message = match code {
            InvalidInput => "The request to the price service is not valid.",
            NoKey => "No API key for this price service is saved on this computer.",
            NoPasswordStore => {
                "This computer has no unlocked password store to keep price service keys in."
            }
            BookReadOnly => "Prices are fetched only when the book is open for editing.",
            BudgetExhausted => "The free limit of this price service is used up for now.",
            RateLimited => "The price service asks to wait before trying again.",
            Unauthorized => "The price service did not accept the API key.",
            Offline => "Could not reach the price service. Check the internet connection.",
            BadResponse => "The price service sent an answer that could not be read.",
            Failed => "Fetching prices failed.",
        };
        Self {
            code,
            message: message.to_string(),
            retry_after_secs: None,
        }
    }

    fn with_message(code: ErrorCode, message: &str) -> Self {
        Self {
            message: message.to_string(),
            ..Self::new(code)
        }
    }

    fn waiting(code: ErrorCode, secs: u64) -> Self {
        Self {
            retry_after_secs: Some(secs.max(1)),
            ..Self::new(code)
        }
    }
}

impl fmt::Display for QuoteError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

/// Codes of a per-symbol failure (the call went on with the other symbols).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FailureCode {
    NotFound,
    NoPrice,
    NotAvailable,
    BadResponse,
    BudgetExhausted,
}

// ------------------------------------------------------------------ contract shapes

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Quote {
    pub symbol: String,
    /// Canonical decimal `^(0|[1-9][0-9]*)(\.[0-9]*[1-9])?$`, greater than zero.
    pub price: String,
    /// `YYYY-MM-DD`.
    pub date: String,
    pub as_of: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Failure {
    pub symbol: String,
    pub code: FailureCode,
    pub message: String,
}

impl Failure {
    pub(crate) fn new(provider: Provider, symbol: &str, code: FailureCode) -> Self {
        let p = provider.label();
        let message = match code {
            FailureCode::NotFound => format!("{p} has no prices for {symbol}."),
            FailureCode::NoPrice => format!("{p} gave no price for {symbol}."),
            FailureCode::NotAvailable => format!("{p} does not offer a price for {symbol}."),
            FailureCode::BadResponse => {
                format!("{p} sent an answer for {symbol} that could not be read.")
            }
            FailureCode::BudgetExhausted => {
                format!("The free {p} limit is used up; {symbol} was not asked for.")
            }
        };
        Self {
            symbol: symbol.to_string(),
            code,
            message,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageWindow {
    /// `minute`, `hour`, `day`, `month` or `symbols this month`.
    pub label: String,
    pub limit: u64,
    pub used: u64,
    /// RFC 3339 UTC: when the oldest counted request leaves a rolling window (now when none
    /// is counted), or the start of the next UTC month for monthly windows.
    pub resets_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageRow {
    pub provider: Provider,
    pub keyed: bool,
    pub windows: Vec<UsageWindow>,
    pub blocked_until: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchResult {
    pub provider: Provider,
    pub quotes: Vec<Quote>,
    pub failures: Vec<Failure>,
    pub usage: UsageRow,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyFlags {
    pub tiingo: bool,
    pub goldprice: bool,
    pub alphavantage: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyStatus {
    pub store_available: bool,
    pub keys: KeyFlags,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageReport {
    pub providers: Vec<UsageRow>,
}

// ------------------------------------------------------------------ dates (UTC, no crate)

fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (i64::from(m) + 9) % 12;
    let doy = (153 * mp + 2) / 5 + i64::from(d) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn civil(t: u64) -> (i64, u32, u32) {
    civil_from_days((t / DAY) as i64)
}

fn month_start(t: u64) -> u64 {
    let (y, m, _) = civil(t);
    days_from_civil(y, m, 1) as u64 * DAY
}

fn next_month_start(t: u64) -> u64 {
    let (y, m, _) = civil(t);
    let (y, m) = if m == 12 { (y + 1, 1) } else { (y, m + 1) };
    days_from_civil(y, m, 1) as u64 * DAY
}

fn next_day_start(t: u64) -> u64 {
    (t / DAY + 1) * DAY
}

fn rfc3339(t: u64) -> String {
    let (y, m, d) = civil(t);
    let s = t % DAY;
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        s / HOUR,
        s % HOUR / MINUTE,
        s % MINUTE
    )
}

fn utc_date(t: u64) -> String {
    let (y, m, d) = civil(t);
    format!("{y:04}-{m:02}-{d:02}")
}

fn month_key(t: u64) -> String {
    let (y, m, _) = civil(t);
    format!("{y:04}-{m:02}")
}

/// Whether `s` is exactly a real calendar date `YYYY-MM-DD`.
fn valid_date(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return false;
    }
    let digits = |r: std::ops::Range<usize>| -> Option<u32> {
        let part = &s[r];
        if part.bytes().all(|c| c.is_ascii_digit()) {
            part.parse().ok()
        } else {
            None
        }
    };
    let (Some(y), Some(m), Some(d)) = (digits(0..4), digits(5..7), digits(8..10)) else {
        return false;
    };
    if !(1..=12).contains(&m) || d == 0 {
        return false;
    }
    let (ny, nm) = if m == 12 {
        (i64::from(y) + 1, 1)
    } else {
        (i64::from(y), m + 1)
    };
    let days_in_month = days_from_civil(ny, nm, 1) - days_from_civil(i64::from(y), m, 1);
    i64::from(d) <= days_in_month
}

/// The first 10 characters of a timestamp, when they are a real date.
fn date_prefix(s: &str) -> Option<&str> {
    s.get(..10).filter(|d| valid_date(d))
}

// ------------------------------------------------------------------ decimals

/// Why a quote number was not taken.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PriceError {
    /// Zero or `null`: the provider has no price.
    NoPrice,
    /// Anything else that is not a positive decimal within bounds.
    Bad,
}

/// Exact decimal string of a JSON number token or JSON string (with its quotes), never
/// through `f64`. Accepts `^[0-9]+(\.[0-9]+)?([eE][+-]?[0-9]+)?$` inside optional quotes,
/// applies the exponent by moving the decimal point and returns the canonical form
/// `^(0|[1-9][0-9]*)(\.[0-9]*[1-9])?$`. Zero and `null` are [`PriceError::NoPrice`];
/// negative, `NaN`, more than 30 significant digits, an exponent beyond ±30 or a value whose
/// magnitude lies beyond 10^±30 are [`PriceError::Bad`].
pub fn normalize_decimal(raw: &str) -> Result<String, PriceError> {
    use PriceError::{Bad, NoPrice};
    let raw = raw.trim();
    if raw == "null" {
        return Err(NoPrice);
    }
    if raw.len() > 80 {
        return Err(Bad);
    }
    let text = match raw.strip_prefix('"') {
        Some(rest) => rest.strip_suffix('"').ok_or(Bad)?,
        None => raw,
    };
    let all_digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let (mantissa, exponent) = match text.find(['e', 'E']) {
        Some(i) => (&text[..i], Some(&text[i + 1..])),
        None => (text, None),
    };
    let (int, frac) = match mantissa.split_once('.') {
        Some((i, f)) => (i, f),
        None => (mantissa, ""),
    };
    if !all_digits(int) || (mantissa.contains('.') && !all_digits(frac)) {
        return Err(Bad);
    }
    let exp: i64 = match exponent {
        None => 0,
        Some(e) => {
            let (negative, digits) = match e.as_bytes().first() {
                Some(b'+') => (false, &e[1..]),
                Some(b'-') => (true, &e[1..]),
                _ => (false, e),
            };
            if !all_digits(digits) || digits.len() > 4 {
                return Err(Bad);
            }
            let v: i64 = digits.parse().map_err(|_| Bad)?;
            if v > 30 {
                return Err(Bad);
            }
            if negative {
                -v
            } else {
                v
            }
        }
    };
    let mut digits: Vec<u8> = int.bytes().chain(frac.bytes()).collect();
    // Position of the decimal point within `digits`.
    let mut point = int.len() as i64 + exp;
    let leading = digits.iter().take_while(|&&b| b == b'0').count();
    digits.drain(..leading);
    point -= leading as i64;
    while digits.last() == Some(&b'0') {
        digits.pop();
    }
    if digits.is_empty() {
        return Err(NoPrice);
    }
    if digits.len() > 30 || !(-30..=31).contains(&point) {
        return Err(Bad);
    }
    let digits = String::from_utf8(digits).map_err(|_| Bad)?;
    let len = digits.len() as i64;
    Ok(if point <= 0 {
        format!("0.{}{digits}", "0".repeat((-point) as usize))
    } else if point >= len {
        format!("{digits}{}", "0".repeat((point - len) as usize))
    } else {
        let (a, b) = digits.split_at(point as usize);
        format!("{a}.{b}")
    })
}

fn read_price(raw: Option<&RawValue>) -> Result<String, FailureCode> {
    match raw {
        None => Err(FailureCode::NoPrice),
        Some(r) => normalize_decimal(r.get()).map_err(|e| match e {
            PriceError::NoPrice => FailureCode::NoPrice,
            PriceError::Bad => FailureCode::BadResponse,
        }),
    }
}

// ------------------------------------------------------------------ fetcher

/// One GET. `headers` holds only what the provider needs (its auth header, if any); the key
/// may be in it or in the URL, so this type has no `Debug`.
pub struct HttpGet {
    pub url: Url,
    pub headers: Vec<(String, String)>,
}

/// A response: status, body text (at most [`MAX_BODY_BYTES`]) and `Retry-After` seconds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpReply {
    pub status: u16,
    pub body: String,
    pub retry_after_secs: Option<u64>,
}

/// Why no response came back. Never carries the transport error's text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NetError {
    /// Connect error, DNS failure, timeout, connection dropped.
    Offline,
    /// The body was too large or not UTF-8.
    BadResponse,
    /// Anything else.
    Failed,
}

/// Sends a GET; tests inject a fake.
pub trait QuoteFetcher: Send + Sync {
    fn get(&self, req: HttpGet) -> BoxFuture<'_, Result<HttpReply, NetError>>;
}

/// The production fetcher: one `reqwest::Client`, HTTPS only, no redirects.
pub struct ReqwestFetcher {
    client: Option<reqwest::Client>,
}

impl ReqwestFetcher {
    pub fn new() -> Self {
        let client = reqwest::Client::builder()
            .https_only(true)
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(20))
            .user_agent(concat!("fin-app/", env!("CARGO_PKG_VERSION")))
            .build()
            .ok();
        Self { client }
    }
}

impl Default for ReqwestFetcher {
    fn default() -> Self {
        Self::new()
    }
}

/// Maps a transport error to a code only: its `Display` can include the URL, and the Alpha
/// Vantage URL carries the key.
fn net_error(e: &reqwest::Error) -> NetError {
    if e.is_connect() || e.is_timeout() || e.is_request() {
        NetError::Offline
    } else if e.is_body() || e.is_decode() {
        NetError::BadResponse
    } else {
        NetError::Failed
    }
}

impl QuoteFetcher for ReqwestFetcher {
    fn get(&self, req: HttpGet) -> BoxFuture<'_, Result<HttpReply, NetError>> {
        Box::pin(async move {
            let client = self.client.as_ref().ok_or(NetError::Failed)?;
            let mut builder = client.get(req.url);
            for (name, value) in &req.headers {
                builder = builder.header(name.as_str(), value.as_str());
            }
            let mut resp = builder.send().await.map_err(|e| net_error(&e))?;
            let status = resp.status().as_u16();
            let retry_after_secs = resp
                .headers()
                .get(reqwest::header::RETRY_AFTER)
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.trim().parse().ok());
            if resp
                .content_length()
                .is_some_and(|n| n > MAX_BODY_BYTES as u64)
            {
                return Err(NetError::BadResponse);
            }
            let mut buf: Vec<u8> = Vec::new();
            while let Some(chunk) = resp.chunk().await.map_err(|e| net_error(&e))? {
                if buf.len() + chunk.len() > MAX_BODY_BYTES {
                    return Err(NetError::BadResponse);
                }
                buf.extend_from_slice(&chunk);
            }
            let body = String::from_utf8(buf).map_err(|_| NetError::BadResponse)?;
            Ok(HttpReply {
                status,
                body,
                retry_after_secs,
            })
        })
    }
}

// ------------------------------------------------------------------ requests

fn base_url(host: &str) -> Result<Url, QuoteError> {
    Url::parse(&format!("https://{host}/")).map_err(|_| QuoteError::new(ErrorCode::Failed))
}

fn tiingo_request(symbol: &str, key: &str) -> Result<HttpGet, QuoteError> {
    let mut url = base_url(TIINGO_HOST)?;
    url.path_segments_mut()
        .map_err(|_| QuoteError::new(ErrorCode::Failed))?
        .extend(["tiingo", "daily", &symbol.to_ascii_lowercase(), "prices"]);
    Ok(HttpGet {
        url,
        headers: vec![("authorization".to_string(), format!("Token {key}"))],
    })
}

fn goldprice_request(key: Option<&str>) -> Result<HttpGet, QuoteError> {
    let mut url = base_url(GOLDPRICE_HOST)?;
    url.set_path("v1/prices");
    let headers = match key {
        Some(k) => vec![("authorization".to_string(), format!("Bearer {k}"))],
        None => vec![],
    };
    Ok(HttpGet { url, headers })
}

fn alphavantage_request(function: &str, symbol: &str, key: &str) -> Result<HttpGet, QuoteError> {
    let mut url = base_url(ALPHAVANTAGE_HOST)?;
    url.set_path("query");
    url.query_pairs_mut()
        .append_pair("function", function)
        .append_pair("symbol", &symbol.to_ascii_uppercase())
        .append_pair("apikey", key);
    Ok(HttpGet {
        url,
        headers: vec![],
    })
}

fn is_metal(symbol: &str) -> bool {
    METALS.contains(&symbol)
}

fn valid_security(symbol: &str) -> bool {
    let b = symbol.as_bytes();
    (1..=16).contains(&b.len())
        && b[0].is_ascii_alphanumeric()
        && b[1..]
            .iter()
            .all(|&c| c.is_ascii_alphanumeric() || c == b'.' || c == b'-')
}

/// Checks every symbol for the provider and removes duplicates (case-insensitive, first kept).
fn validate_symbols(provider: Provider, symbols: &[String]) -> Result<Vec<String>, QuoteError> {
    let invalid = || {
        QuoteError::with_message(
            ErrorCode::InvalidInput,
            "Give 1 to 50 symbols: tickers of up to 16 letters, digits, dots or dashes, or the metals XAU, XAG, XPT and XPD.",
        )
    };
    let mut out: Vec<String> = Vec::new();
    for s in symbols {
        let ok = match provider {
            Provider::Goldprice => is_metal(s),
            Provider::Tiingo => valid_security(s),
            Provider::Alphavantage => is_metal(s) || valid_security(s),
        };
        if !ok {
            return Err(invalid());
        }
        if !out.iter().any(|o| o.eq_ignore_ascii_case(s)) {
            out.push(s.clone());
        }
    }
    if out.is_empty() || out.len() > MAX_SYMBOLS {
        return Err(invalid());
    }
    Ok(out)
}

// ------------------------------------------------------------------ adapters

/// What one answer means for one symbol.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Parsed {
    Quote(Quote),
    Fail(FailureCode),
    /// The key was refused: the whole call stops.
    Unauthorized,
    /// The provider is blocked until this unix time.
    RateLimited(u64),
}

fn retry_until(provider: Provider, retry_after: Option<u64>, now: u64) -> u64 {
    match retry_after {
        Some(s) => now.saturating_add(s.min(MAX_RETRY_AFTER_SECS)),
        None if provider == Provider::Alphavantage => next_day_start(now),
        None => now + DEFAULT_BLOCK_SECS,
    }
}

#[derive(Deserialize)]
struct TiingoRow {
    date: Option<String>,
    close: Option<Box<RawValue>>,
}

fn parse_tiingo(symbol: &str, reply: &HttpReply, now: u64) -> Parsed {
    match reply.status {
        200 => {}
        400 | 404 => return Parsed::Fail(FailureCode::NotFound),
        401 | 403 => return Parsed::Unauthorized,
        429 => {
            return Parsed::RateLimited(retry_until(Provider::Tiingo, reply.retry_after_secs, now))
        }
        _ => return Parsed::Fail(FailureCode::BadResponse),
    }
    let Ok(rows) = serde_json::from_str::<Vec<TiingoRow>>(&reply.body) else {
        return Parsed::Fail(FailureCode::BadResponse);
    };
    let mut best: Option<(&str, &TiingoRow)> = None;
    for row in &rows {
        let Some(full) = row.date.as_deref().filter(|d| date_prefix(d).is_some()) else {
            return Parsed::Fail(FailureCode::BadResponse);
        };
        if best.is_none_or(|(d, _)| full > d) {
            best = Some((full, row));
        }
    }
    let Some((full, row)) = best else {
        return Parsed::Fail(FailureCode::NoPrice);
    };
    match read_price(row.close.as_deref()) {
        Ok(price) => Parsed::Quote(Quote {
            symbol: symbol.to_string(),
            price,
            date: full[..10].to_string(),
            as_of: None,
        }),
        Err(code) => Parsed::Fail(code),
    }
}

#[derive(Deserialize)]
struct GoldEnvelope {
    symbols: Vec<GoldRow>,
}

#[derive(Deserialize)]
struct GoldRow {
    symbol: Option<String>,
    quote_currency: Option<String>,
    unit: Option<String>,
    contract_type: Option<String>,
    price: Option<Box<RawValue>>,
    computed_at: Option<String>,
}

/// Why a goldprice.dev answer stops the whole call.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GoldStop {
    Unauthorized,
    RateLimited(u64),
}

fn parse_goldprice(
    metals: &[String],
    reply: &HttpReply,
    now: u64,
) -> Result<Vec<Result<Quote, FailureCode>>, GoldStop> {
    let all = |code: FailureCode| Ok(metals.iter().map(|_| Err(code)).collect());
    match reply.status {
        200 => {}
        401 => return Err(GoldStop::Unauthorized),
        403 => return all(FailureCode::NotAvailable),
        429 => {
            return Err(GoldStop::RateLimited(retry_until(
                Provider::Goldprice,
                reply.retry_after_secs,
                now,
            )))
        }
        _ => return all(FailureCode::BadResponse),
    }
    let Ok(envelope) = serde_json::from_str::<GoldEnvelope>(&reply.body) else {
        return all(FailureCode::BadResponse);
    };
    let results = metals
        .iter()
        .map(|metal| {
            let spot = format!("{metal}-USD-SPOT");
            let row = envelope.symbols.iter().find(|r| {
                r.symbol
                    .as_deref()
                    .is_some_and(|s| s == metal.as_str() || s == spot)
                    && r.quote_currency.as_deref() == Some("USD")
                    && r.contract_type.as_deref() == Some("spot")
                    && r.unit.as_deref() == Some("troy_ounce")
            });
            let Some(row) = row else {
                return Err(FailureCode::NotAvailable);
            };
            let price = read_price(row.price.as_deref())?;
            let (date, as_of) = match row.computed_at.as_deref() {
                None => (utc_date(now), None),
                Some(at) => {
                    let date = date_prefix(at).ok_or(FailureCode::BadResponse)?;
                    (date.to_string(), Some(at.to_string()))
                }
            };
            Ok(Quote {
                symbol: metal.clone(),
                price,
                date,
                as_of,
            })
        })
        .collect();
    Ok(results)
}

type JsonObject = BTreeMap<String, Box<RawValue>>;

fn json_object(raw: &str) -> Option<JsonObject> {
    serde_json::from_str(raw).ok()
}

fn json_string(raw: &RawValue) -> Option<String> {
    serde_json::from_str(raw.get()).ok()
}

fn parse_alphavantage(symbol: &str, reply: &HttpReply, now: u64) -> Parsed {
    match reply.status {
        200 => {}
        401 | 403 => return Parsed::Unauthorized,
        429 => {
            return Parsed::RateLimited(retry_until(
                Provider::Alphavantage,
                reply.retry_after_secs,
                now,
            ))
        }
        _ => return Parsed::Fail(FailureCode::BadResponse),
    }
    let Some(top) = json_object(&reply.body) else {
        return Parsed::Fail(FailureCode::BadResponse);
    };
    if top.contains_key("Information") || top.contains_key("Note") {
        return Parsed::RateLimited(next_day_start(now));
    }
    if top.contains_key("Error Message") {
        return Parsed::Fail(FailureCode::NotFound);
    }
    let quote = |price: String, date: String, as_of: Option<String>| {
        Parsed::Quote(Quote {
            symbol: symbol.to_string(),
            price,
            date,
            as_of,
        })
    };
    if is_metal(symbol) {
        // `price` at the top level or one object level down; `timestamp` beside it.
        let holder = if top.contains_key("price") {
            Some(top)
        } else {
            top.values()
                .filter_map(|v| json_object(v.get()))
                .find(|o| o.contains_key("price"))
        };
        let Some(holder) = holder else {
            return Parsed::Fail(FailureCode::BadResponse);
        };
        let price = match read_price(holder.get("price").map(|b| &**b)) {
            Ok(p) => p,
            Err(code) => return Parsed::Fail(code),
        };
        let stamp = holder
            .get("timestamp")
            .and_then(|t| json_string(t))
            .filter(|t| date_prefix(t).is_some());
        return match stamp {
            Some(at) => quote(price, at[..10].to_string(), Some(at)),
            None => quote(price, utc_date(now), None),
        };
    }
    let Some(global) = top.get("Global Quote").and_then(|g| json_object(g.get())) else {
        return Parsed::Fail(FailureCode::BadResponse);
    };
    if global.is_empty() {
        return Parsed::Fail(FailureCode::NotFound);
    }
    let price = match read_price(global.get("05. price").map(|b| &**b)) {
        Ok(p) => p,
        Err(code) => return Parsed::Fail(code),
    };
    let Some(date) = global
        .get("07. latest trading day")
        .and_then(|d| json_string(d))
        .filter(|d| valid_date(d))
    else {
        return Parsed::Fail(FailureCode::BadResponse);
    };
    quote(price, date, None)
}

// ------------------------------------------------------------------ budget ledger

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
struct Req {
    at: u64,
    keyed: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProviderLog {
    requests: Vec<Req>,
    blocked_until: Option<u64>,
    /// `YYYY-MM` of `symbols` (Tiingo's distinct-symbol count).
    symbols_month: Option<String>,
    symbols: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
struct LedgerData {
    version: u32,
    tiingo: ProviderLog,
    goldprice: ProviderLog,
    alphavantage: ProviderLog,
}

#[derive(Debug, Clone, Copy)]
enum Span {
    Rolling(u64),
    Month,
}

#[derive(Debug, Clone, Copy)]
enum Count {
    All,
    Keyed,
    Keyless,
    MonthSymbols,
}

#[derive(Debug, Clone, Copy)]
struct Limit {
    label: &'static str,
    span: Span,
    count: Count,
    limit: u64,
}

const fn lim(label: &'static str, span: Span, count: Count, limit: u64) -> Limit {
    Limit {
        label,
        span,
        count,
        limit,
    }
}

const TIINGO_LIMITS: [Limit; 3] = [
    lim("hour", Span::Rolling(HOUR), Count::All, 50),
    lim("day", Span::Rolling(DAY), Count::All, 1_000),
    lim("symbols this month", Span::Month, Count::MonthSymbols, 500),
];
const GOLD_KEYLESS_LIMITS: [Limit; 2] = [
    lim("minute", Span::Rolling(MINUTE), Count::All, 10),
    lim("hour", Span::Rolling(HOUR), Count::Keyless, 100),
];
const GOLD_KEYED_LIMITS: [Limit; 2] = [
    lim("minute", Span::Rolling(MINUTE), Count::All, 10),
    lim("month", Span::Month, Count::Keyed, 5_000),
];
const ALPHAVANTAGE_LIMITS: [Limit; 1] = [lim("day", Span::Rolling(DAY), Count::All, 25)];

fn limits(provider: Provider, keyed: bool) -> &'static [Limit] {
    match provider {
        Provider::Tiingo => &TIINGO_LIMITS,
        Provider::Goldprice if keyed => &GOLD_KEYED_LIMITS,
        Provider::Goldprice => &GOLD_KEYLESS_LIMITS,
        Provider::Alphavantage => &ALPHAVANTAGE_LIMITS,
    }
}

/// Per-computer request counts of every provider, persisted as JSON so the free tiers hold
/// across restarts. Times are unix seconds; the clock is always passed in.
#[derive(Debug)]
pub struct UsageLedger {
    path: PathBuf,
    data: LedgerData,
}

impl UsageLedger {
    /// Reads the ledger at `path`. A missing file is an empty ledger; an unreadable or
    /// damaged one is replaced and every provider is blocked for 60 minutes (fail closed).
    pub fn load(path: PathBuf, now: u64) -> Self {
        let read = match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice::<LedgerData>(&bytes).ok(),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Some(LedgerData::default()),
            Err(_) => None,
        };
        match read {
            Some(data) => Self { path, data },
            None => {
                let mut ledger = Self {
                    path,
                    data: LedgerData::default(),
                };
                for p in Provider::ALL {
                    ledger.block(p, now + DEFAULT_BLOCK_SECS);
                }
                // Best effort: if the replacement cannot be written, the block still holds
                // for this session and the damaged file blocks again on the next start.
                let _ = ledger.save();
                ledger
            }
        }
    }

    /// Writes the ledger atomically (temp file, then rename).
    pub fn save(&self) -> io::Result<()> {
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let mut data = self.data.clone();
        data.version = 1;
        let bytes = serde_json::to_vec(&data).map_err(io::Error::other)?;
        let tmp = self.path.with_extension("json.tmp");
        std::fs::write(&tmp, bytes)?;
        std::fs::rename(&tmp, &self.path)
    }

    fn log(&self, provider: Provider) -> &ProviderLog {
        match provider {
            Provider::Tiingo => &self.data.tiingo,
            Provider::Goldprice => &self.data.goldprice,
            Provider::Alphavantage => &self.data.alphavantage,
        }
    }

    fn log_mut(&mut self, provider: Provider) -> &mut ProviderLog {
        match provider {
            Provider::Tiingo => &mut self.data.tiingo,
            Provider::Goldprice => &mut self.data.goldprice,
            Provider::Alphavantage => &mut self.data.alphavantage,
        }
    }

    /// Times of the requests one limit counts, oldest first.
    fn counted(&self, provider: Provider, limit: &Limit, now: u64) -> Vec<u64> {
        let month = month_start(now);
        let mut times: Vec<u64> = self
            .log(provider)
            .requests
            .iter()
            .filter(|r| match limit.span {
                // A request leaves a rolling window `secs` after it was sent.
                Span::Rolling(secs) => r.at.saturating_add(secs) > now,
                Span::Month => r.at >= month,
            })
            .filter(|r| match limit.count {
                Count::All | Count::MonthSymbols => true,
                Count::Keyed => r.keyed,
                Count::Keyless => !r.keyed,
            })
            .map(|r| r.at)
            .collect();
        times.sort_unstable();
        times
    }

    fn month_symbols(&self, provider: Provider, now: u64) -> &[String] {
        let log = self.log(provider);
        if log.symbols_month.as_deref() == Some(month_key(now).as_str()) {
            &log.symbols
        } else {
            &[]
        }
    }

    fn used(&self, provider: Provider, limit: &Limit, now: u64) -> u64 {
        match limit.count {
            Count::MonthSymbols => self.month_symbols(provider, now).len() as u64,
            _ => self.counted(provider, limit, now).len() as u64,
        }
    }

    /// `Ok` when one more request (for `symbol`, where a distinct-symbol limit applies) stays
    /// inside every limit; otherwise the seconds until it would.
    pub fn check(
        &self,
        provider: Provider,
        keyed: bool,
        symbol: Option<&str>,
        now: u64,
    ) -> Result<(), u64> {
        let mut free_at = self
            .log(provider)
            .blocked_until
            .filter(|&until| until > now)
            .unwrap_or(now);
        for limit in limits(provider, keyed) {
            let at = match limit.count {
                Count::MonthSymbols => {
                    let known = self.month_symbols(provider, now);
                    let counted = symbol.is_some_and(|s| known.iter().any(|k| k == s));
                    if counted || (known.len() as u64) < limit.limit {
                        continue;
                    }
                    next_month_start(now)
                }
                _ => {
                    let times = self.counted(provider, limit, now);
                    let used = times.len() as u64;
                    if used < limit.limit {
                        continue;
                    }
                    match limit.span {
                        Span::Month => next_month_start(now),
                        // The request that must leave the window for one more to fit.
                        Span::Rolling(secs) => times[(used - limit.limit) as usize] + secs,
                    }
                }
            };
            free_at = free_at.max(at);
        }
        if free_at > now {
            Err(free_at - now)
        } else {
            Ok(())
        }
    }

    /// Counts a request that was just sent, and drops entries older than every window.
    pub fn record(&mut self, provider: Provider, keyed: bool, symbol: Option<&str>, now: u64) {
        let keep_from = now.saturating_sub(DAY).min(month_start(now));
        let month = month_key(now);
        let log = self.log_mut(provider);
        log.requests.retain(|r| r.at >= keep_from);
        log.requests.push(Req { at: now, keyed });
        if let Some(s) = symbol {
            if log.symbols_month.as_deref() != Some(month.as_str()) {
                log.symbols_month = Some(month);
                log.symbols.clear();
            }
            if !log.symbols.iter().any(|k| k == s) {
                log.symbols.push(s.to_string());
            }
        }
    }

    /// Refuses every request of `provider` until `until`.
    pub fn block(&mut self, provider: Provider, until: u64) {
        let log = self.log_mut(provider);
        log.blocked_until = Some(log.blocked_until.unwrap_or(0).max(until));
    }

    /// The contract's usage row for `provider` in the given key mode.
    pub fn row(&self, provider: Provider, keyed: bool, now: u64) -> UsageRow {
        let windows = limits(provider, keyed)
            .iter()
            .map(|limit| {
                let resets = match limit.span {
                    Span::Month => next_month_start(now),
                    Span::Rolling(secs) => self
                        .counted(provider, limit, now)
                        .first()
                        .map_or(now, |oldest| oldest + secs),
                };
                UsageWindow {
                    label: limit.label.to_string(),
                    limit: limit.limit,
                    used: self.used(provider, limit, now),
                    resets_at: rfc3339(resets),
                }
            })
            .collect();
        UsageRow {
            provider,
            keyed,
            windows,
            blocked_until: self
                .log(provider)
                .blocked_until
                .filter(|&until| until > now)
                .map(rfc3339),
        }
    }
}

// ------------------------------------------------------------------ keys

/// What the password store holds for one provider. No `Debug`: it may hold the key.
enum KeyRead {
    Key(String),
    Missing,
    NoStore,
}

fn store_failed() -> QuoteError {
    QuoteError::with_message(ErrorCode::Failed, "The password store could not be used.")
}

async fn store_call<T: Send + 'static>(
    store: &Arc<dyn SecretStore>,
    f: impl FnOnce(&dyn SecretStore) -> Result<T, StoreError> + Send + 'static,
) -> Result<Result<T, StoreError>, QuoteError> {
    let store = Arc::clone(store);
    tokio::task::spawn_blocking(move || f(&*store))
        .await
        .map_err(|_| store_failed())
}

async fn read_key(store: &Arc<dyn SecretStore>, provider: Provider) -> Result<KeyRead, QuoteError> {
    let entry = provider.key_entry();
    match store_call(store, move |s| s.get(entry)).await? {
        Ok(Some(bytes)) => Ok(match String::from_utf8(bytes) {
            Ok(k) if !k.trim().is_empty() => KeyRead::Key(k.trim().to_string()),
            _ => KeyRead::Missing,
        }),
        Ok(None) => Ok(KeyRead::Missing),
        Err(StoreError::NoStore) => Ok(KeyRead::NoStore),
        Err(StoreError::Failed(_)) => Err(store_failed()),
    }
}

fn store_error(e: StoreError) -> QuoteError {
    match e {
        StoreError::NoStore => QuoteError::new(ErrorCode::NoPasswordStore),
        StoreError::Failed(_) => store_failed(),
    }
}

/// A key as saved: trimmed, 8 to 128 visible ASCII characters (no spaces).
fn checked_key(key: &str) -> Result<String, QuoteError> {
    let key = key.trim();
    if (8..=128).contains(&key.len()) && key.bytes().all(|b| b.is_ascii_graphic()) {
        Ok(key.to_string())
    } else {
        Err(QuoteError::with_message(
            ErrorCode::InvalidInput,
            "An API key must be 8 to 128 visible ASCII characters with no spaces.",
        ))
    }
}

pub(crate) async fn set_key_with(
    state: &PriceQuotesState,
    provider: &str,
    key: &str,
) -> Result<(), QuoteError> {
    let provider = Provider::parse(provider)?;
    let key = checked_key(key)?;
    let entry = provider.key_entry();
    store_call(&state.store, move |s| s.set(entry, key.as_bytes()))
        .await?
        .map_err(store_error)
}

pub(crate) async fn clear_key_with(
    state: &PriceQuotesState,
    provider: &str,
) -> Result<(), QuoteError> {
    let provider = Provider::parse(provider)?;
    let entry = provider.key_entry();
    store_call(&state.store, move |s| s.delete(entry))
        .await?
        .map_err(store_error)
}

pub(crate) async fn key_status_with(state: &PriceQuotesState) -> Result<KeyStatus, QuoteError> {
    let mut keys = KeyFlags::default();
    for provider in Provider::ALL {
        let set = match read_key(&state.store, provider).await? {
            KeyRead::Key(_) => true,
            KeyRead::Missing => false,
            KeyRead::NoStore => {
                return Ok(KeyStatus {
                    store_available: false,
                    keys: KeyFlags::default(),
                })
            }
        };
        match provider {
            Provider::Tiingo => keys.tiingo = set,
            Provider::Goldprice => keys.goldprice = set,
            Provider::Alphavantage => keys.alphavantage = set,
        }
    }
    Ok(KeyStatus {
        store_available: true,
        keys,
    })
}

// ------------------------------------------------------------------ state and fetch

/// Managed state: the fetcher, the password store and the usage ledger. The ledger is loaded
/// on first use (its folder comes from the command's `AppHandle`) and its lock is held for a
/// whole fetch, so two fetches cannot both spend the last unit of a budget.
pub struct PriceQuotesState {
    fetcher: Arc<dyn QuoteFetcher>,
    store: Arc<dyn SecretStore>,
    ledger: tokio::sync::Mutex<Option<UsageLedger>>,
}

impl PriceQuotesState {
    pub fn production() -> Self {
        Self::with(Arc::new(ReqwestFetcher::new()), Arc::new(KeyringStore))
    }

    pub(crate) fn with(fetcher: Arc<dyn QuoteFetcher>, store: Arc<dyn SecretStore>) -> Self {
        Self {
            fetcher,
            store,
            ledger: tokio::sync::Mutex::new(None),
        }
    }
}

impl fmt::Debug for PriceQuotesState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PriceQuotesState")
            .field(
                "ledger_loaded",
                &self.ledger.try_lock().map(|g| g.is_some()).ok(),
            )
            .finish_non_exhaustive()
    }
}

fn loaded(
    slot: &mut Option<UsageLedger>,
    path: impl FnOnce() -> Option<PathBuf>,
    now: u64,
) -> Result<&mut UsageLedger, QuoteError> {
    if slot.is_none() {
        let path = path().ok_or_else(|| {
            QuoteError::with_message(ErrorCode::Failed, "The app data folder was not found.")
        })?;
        *slot = Some(UsageLedger::load(path, now));
    }
    slot.as_mut()
        .ok_or_else(|| QuoteError::new(ErrorCode::Failed))
}

enum Gate {
    Reply(HttpReply),
    Refused(u64),
    Net(NetError),
}

/// Checks the budget, sends, then records the request (success or failure) and saves.
async fn gated_get(
    ledger: &mut UsageLedger,
    fetcher: &dyn QuoteFetcher,
    provider: Provider,
    keyed: bool,
    budget_symbol: Option<&str>,
    req: HttpGet,
    now: u64,
) -> Gate {
    if let Err(wait) = ledger.check(provider, keyed, budget_symbol, now) {
        return Gate::Refused(wait);
    }
    let result = fetcher.get(req).await;
    ledger.record(provider, keyed, budget_symbol, now);
    // Best effort: the in-memory count still guards this session.
    let _ = ledger.save();
    match result {
        Ok(reply) => Gate::Reply(reply),
        Err(e) => Gate::Net(e),
    }
}

fn net_command_error(e: NetError) -> QuoteError {
    match e {
        NetError::Offline => QuoteError::new(ErrorCode::Offline),
        NetError::BadResponse => QuoteError::new(ErrorCode::BadResponse),
        NetError::Failed => QuoteError::new(ErrorCode::Failed),
    }
}

#[derive(Default)]
struct Batch {
    quotes: Vec<Quote>,
    failures: Vec<Failure>,
}

impl Batch {
    fn fail(&mut self, provider: Provider, symbol: &str, code: FailureCode) {
        self.failures.push(Failure::new(provider, symbol, code));
    }

    fn exhaust(&mut self, provider: Provider, rest: &[String]) {
        for s in rest {
            self.fail(provider, s, FailureCode::BudgetExhausted);
        }
    }
}

/// Tiingo and Alpha Vantage: one request per symbol. The clock is read again for every
/// request, so each one is checked and recorded at its own time.
async fn run_per_symbol(
    provider: Provider,
    fetcher: &dyn QuoteFetcher,
    ledger: &mut UsageLedger,
    symbols: &[String],
    key: &str,
    clock: Clock<'_>,
) -> Result<Batch, QuoteError> {
    let mut batch = Batch::default();
    let mut sent_any = false;
    for (i, symbol) in symbols.iter().enumerate() {
        let now = clock();
        let (req, budget_symbol) = match provider {
            Provider::Tiingo => (
                tiingo_request(symbol, key)?,
                Some(symbol.to_ascii_lowercase()),
            ),
            Provider::Alphavantage if matches!(symbol.as_str(), "XPT" | "XPD") => {
                batch.fail(provider, symbol, FailureCode::NotAvailable);
                continue;
            }
            Provider::Alphavantage if is_metal(symbol) => {
                (alphavantage_request("GOLD_SILVER_SPOT", symbol, key)?, None)
            }
            Provider::Alphavantage => (alphavantage_request("GLOBAL_QUOTE", symbol, key)?, None),
            Provider::Goldprice => return Err(QuoteError::new(ErrorCode::Failed)),
        };
        let answered_before = sent_any;
        match gated_get(
            ledger,
            fetcher,
            provider,
            true,
            budget_symbol.as_deref(),
            req,
            now,
        )
        .await
        {
            Gate::Refused(wait) => {
                if !sent_any {
                    return Err(QuoteError::waiting(ErrorCode::BudgetExhausted, wait));
                }
                batch.exhaust(provider, &symbols[i..]);
                break;
            }
            Gate::Net(NetError::BadResponse) => {
                sent_any = true;
                batch.fail(provider, symbol, FailureCode::BadResponse);
            }
            Gate::Net(e) => return Err(net_command_error(e)),
            Gate::Reply(reply) => {
                sent_any = true;
                let parsed = match provider {
                    Provider::Tiingo => parse_tiingo(symbol, &reply, now),
                    _ => parse_alphavantage(symbol, &reply, now),
                };
                match parsed {
                    Parsed::Quote(q) => batch.quotes.push(q),
                    Parsed::Fail(code) => batch.fail(provider, symbol, code),
                    Parsed::Unauthorized => return Err(QuoteError::new(ErrorCode::Unauthorized)),
                    Parsed::RateLimited(until) => {
                        ledger.block(provider, until);
                        let _ = ledger.save();
                        if !answered_before {
                            return Err(QuoteError::waiting(
                                ErrorCode::RateLimited,
                                until.saturating_sub(now),
                            ));
                        }
                        batch.exhaust(provider, &symbols[i..]);
                        break;
                    }
                }
            }
        }
    }
    Ok(batch)
}

/// goldprice.dev: one request for every metal.
async fn run_goldprice(
    fetcher: &dyn QuoteFetcher,
    ledger: &mut UsageLedger,
    metals: &[String],
    key: Option<&str>,
    clock: Clock<'_>,
) -> Result<Batch, QuoteError> {
    let provider = Provider::Goldprice;
    let mut batch = Batch::default();
    let req = goldprice_request(key)?;
    let now = clock();
    let reply = match gated_get(ledger, fetcher, provider, key.is_some(), None, req, now).await {
        Gate::Refused(wait) => {
            return Err(QuoteError::waiting(ErrorCode::BudgetExhausted, wait));
        }
        Gate::Net(NetError::BadResponse) => {
            for m in metals {
                batch.fail(provider, m, FailureCode::BadResponse);
            }
            return Ok(batch);
        }
        Gate::Net(e) => return Err(net_command_error(e)),
        Gate::Reply(reply) => reply,
    };
    match parse_goldprice(metals, &reply, now) {
        Ok(results) => {
            for (metal, result) in metals.iter().zip(results) {
                match result {
                    Ok(q) => batch.quotes.push(q),
                    Err(code) => batch.fail(provider, metal, code),
                }
            }
            Ok(batch)
        }
        Err(GoldStop::Unauthorized) => Err(QuoteError::new(ErrorCode::Unauthorized)),
        Err(GoldStop::RateLimited(until)) => {
            ledger.block(provider, until);
            let _ = ledger.save();
            Err(QuoteError::waiting(
                ErrorCode::RateLimited,
                until.saturating_sub(now),
            ))
        }
    }
}

/// The time source of a fetch, in unix seconds. Read after the ledger lock is held and
/// again before every request, never once up front (tests pass a fake clock).
pub(crate) type Clock<'a> = &'a (dyn Fn() -> u64 + Send + Sync);

/// `price_quotes_fetch` without the book check (tests of the adapters and the budget).
pub(crate) async fn fetch_checked(
    state: &PriceQuotesState,
    ledger_path: impl FnOnce() -> Option<PathBuf>,
    provider: &str,
    symbols: &[String],
    clock: Clock<'_>,
) -> Result<FetchResult, QuoteError> {
    let provider = Provider::parse(provider)?;
    let symbols = validate_symbols(provider, symbols)?;
    let key = match (provider, read_key(&state.store, provider).await?) {
        (_, KeyRead::Key(k)) => Some(k),
        // No key, or no password store at all: goldprice.dev is a keyless call.
        (Provider::Goldprice, KeyRead::Missing | KeyRead::NoStore) => None,
        (_, KeyRead::Missing) => return Err(QuoteError::new(ErrorCode::NoKey)),
        (_, KeyRead::NoStore) => return Err(QuoteError::new(ErrorCode::NoPasswordStore)),
    };
    let keyed = key.is_some();
    let mut slot = state.ledger.lock().await;
    // The clock is read only now: waiting on the lock must not date requests early.
    let ledger = loaded(&mut slot, ledger_path, clock())?;
    let fetcher = &*state.fetcher;
    let batch = match (provider, key.as_deref()) {
        (Provider::Goldprice, key) => run_goldprice(fetcher, ledger, &symbols, key, clock).await?,
        (_, Some(key)) => run_per_symbol(provider, fetcher, ledger, &symbols, key, clock).await?,
        (_, None) => return Err(QuoteError::new(ErrorCode::NoKey)),
    };
    Ok(FetchResult {
        provider,
        quotes: batch.quotes,
        failures: batch.failures,
        usage: ledger.row(provider, keyed, clock()),
    })
}

/// `price_quotes_fetch`: only a book open for editing fetches.
pub(crate) async fn fetch_with(
    state: &PriceQuotesState,
    book: &OpenBookState,
    ledger_path: impl FnOnce() -> Option<PathBuf>,
    provider: &str,
    symbols: &[String],
    clock: Clock<'_>,
) -> Result<FetchResult, QuoteError> {
    match db::book_kind(book) {
        Ok(Some((_, None))) => {}
        Ok(_) => return Err(QuoteError::new(ErrorCode::BookReadOnly)),
        Err(_) => return Err(QuoteError::new(ErrorCode::Failed)),
    }
    fetch_checked(state, ledger_path, provider, symbols, clock).await
}

pub(crate) async fn usage_with(
    state: &PriceQuotesState,
    ledger_path: impl FnOnce() -> Option<PathBuf>,
    now: u64,
) -> Result<UsageReport, QuoteError> {
    let mut keyed = Vec::new();
    for provider in Provider::ALL {
        keyed.push(matches!(
            read_key(&state.store, provider).await,
            Ok(KeyRead::Key(_))
        ));
    }
    let mut slot = state.ledger.lock().await;
    let ledger = loaded(&mut slot, ledger_path, now)?;
    Ok(UsageReport {
        providers: Provider::ALL
            .iter()
            .zip(keyed)
            .map(|(&p, k)| ledger.row(p, k, now))
            .collect(),
    })
}

// ------------------------------------------------------------------ commands

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn usage_path(app: &tauri::AppHandle) -> Option<PathBuf> {
    use tauri::Manager;
    app.path()
        .app_local_data_dir()
        .ok()
        .map(|dir| dir.join(USAGE_FILE))
}

#[tauri::command]
pub async fn price_quotes_key_status(
    state: State<'_, PriceQuotesState>,
) -> Result<KeyStatus, QuoteError> {
    key_status_with(&state).await
}

#[tauri::command]
pub async fn price_quotes_set_key(
    state: State<'_, PriceQuotesState>,
    provider: String,
    key: String,
) -> Result<(), QuoteError> {
    set_key_with(&state, &provider, &key).await
}

#[tauri::command]
pub async fn price_quotes_clear_key(
    state: State<'_, PriceQuotesState>,
    provider: String,
) -> Result<(), QuoteError> {
    clear_key_with(&state, &provider).await
}

#[tauri::command]
pub async fn price_quotes_fetch(
    app: tauri::AppHandle,
    state: State<'_, PriceQuotesState>,
    book: State<'_, OpenBookState>,
    provider: String,
    symbols: Vec<String>,
) -> Result<FetchResult, QuoteError> {
    fetch_with(
        &state,
        &book,
        || usage_path(&app),
        &provider,
        &symbols,
        &now_secs,
    )
    .await
}

#[tauri::command]
pub async fn price_quotes_usage(
    app: tauri::AppHandle,
    state: State<'_, PriceQuotesState>,
) -> Result<UsageReport, QuoteError> {
    usage_with(&state, || usage_path(&app), now_secs()).await
}

// ------------------------------------------------------------------ tests

#[cfg(test)]
mod tests {
    use super::*;
    use crate::outlook_store::testing::MemoryStore;
    use crate::shared_types::BookOptions;
    use std::sync::Mutex;

    /// Invented key; every test value here is invented.
    const KEY: &str = "fixture-tiingo-key-0001";

    fn at(y: i64, mo: u32, d: u32, h: u64, mi: u64, s: u64) -> u64 {
        days_from_civil(y, mo, d) as u64 * DAY + h * HOUR + mi * MINUTE + s
    }

    /// 2026-12-18T15:00:00Z.
    fn t0() -> u64 {
        at(2026, 12, 18, 15, 0, 0)
    }

    fn syms(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let dir = std::env::temp_dir().join(format!(
                "fin-app-price-quotes-{label}-{nanos}-{}",
                std::process::id()
            ));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn ledger(&self) -> PathBuf {
            self.0.join(USAGE_FILE)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    struct Sent {
        url: Url,
        headers: Vec<(String, String)>,
    }

    type Responder = Box<dyn Fn(&Url) -> Result<HttpReply, NetError> + Send + Sync>;

    /// Records every request and answers from a closure; never touches the network.
    struct FakeFetcher {
        sent: Mutex<Vec<Sent>>,
        respond: Responder,
    }

    impl FakeFetcher {
        fn new(
            respond: impl Fn(&Url) -> Result<HttpReply, NetError> + Send + Sync + 'static,
        ) -> Arc<Self> {
            Arc::new(Self {
                sent: Mutex::new(Vec::new()),
                respond: Box::new(respond),
            })
        }
        fn calls(&self) -> usize {
            self.sent.lock().unwrap().len()
        }
    }

    impl QuoteFetcher for FakeFetcher {
        fn get(&self, req: HttpGet) -> BoxFuture<'_, Result<HttpReply, NetError>> {
            let answer = (self.respond)(&req.url);
            self.sent.lock().unwrap().push(Sent {
                url: req.url,
                headers: req.headers,
            });
            Box::pin(async move { answer })
        }
    }

    fn reply(status: u16, body: &str) -> Result<HttpReply, NetError> {
        Ok(HttpReply {
            status,
            body: body.to_string(),
            retry_after_secs: None,
        })
    }

    /// The ticker of a Tiingo URL, upper-cased.
    fn tiingo_ticker(url: &Url) -> String {
        url.path_segments()
            .and_then(|mut s| s.nth(2))
            .unwrap_or_default()
            .to_ascii_uppercase()
    }

    fn query(url: &Url, name: &str) -> Option<String> {
        url.query_pairs()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.into_owned())
    }

    const TIINGO_OK: &str =
        r#"[{"date":"2026-12-18T00:00:00.000Z","close":123.4567,"adjClose":1.5}]"#;

    fn always_tiingo_ok() -> Arc<FakeFetcher> {
        FakeFetcher::new(|_| reply(200, TIINGO_OK))
    }

    fn keyed_store(providers: &[Provider]) -> Arc<MemoryStore> {
        let store = MemoryStore::default();
        for p in providers {
            store.set(p.key_entry(), KEY.as_bytes()).unwrap();
        }
        Arc::new(store)
    }

    struct Rig {
        fetcher: Arc<FakeFetcher>,
        store: Arc<MemoryStore>,
        state: PriceQuotesState,
        dir: TempDir,
    }

    impl Rig {
        fn new(label: &str, fetcher: Arc<FakeFetcher>, store: Arc<MemoryStore>) -> Self {
            let state = PriceQuotesState::with(fetcher.clone(), store.clone());
            Self {
                fetcher,
                store,
                state,
                dir: TempDir::new(label),
            }
        }

        fn keyed(label: &str, fetcher: Arc<FakeFetcher>) -> Self {
            Self::new(label, fetcher, keyed_store(&Provider::ALL))
        }

        async fn fetch(
            &self,
            provider: &str,
            symbols: &[&str],
            now: u64,
        ) -> Result<FetchResult, QuoteError> {
            let path = self.dir.ledger();
            fetch_checked(
                &self.state,
                move || Some(path),
                provider,
                &syms(symbols),
                &move || now,
            )
            .await
        }

        async fn usage(&self, state: &PriceQuotesState, now: u64) -> UsageReport {
            let path = self.dir.ledger();
            usage_with(state, move || Some(path), now).await.unwrap()
        }

        /// A new state over the same store and fetcher: the app after a restart.
        fn restarted(&self) -> PriceQuotesState {
            PriceQuotesState::with(self.fetcher.clone(), self.store.clone())
        }

        /// Fills the ledger file before the state first loads it.
        fn prefill(&self, f: impl FnOnce(&mut UsageLedger)) {
            let mut ledger = UsageLedger::load(self.dir.ledger(), 0);
            f(&mut ledger);
            ledger.save().unwrap();
        }
    }

    fn code_of(r: &Result<FetchResult, QuoteError>) -> Option<ErrorCode> {
        r.as_ref().err().map(|e| e.code)
    }

    fn failure_codes(r: &FetchResult) -> Vec<(String, FailureCode)> {
        r.failures
            .iter()
            .map(|f| (f.symbol.clone(), f.code))
            .collect()
    }

    // ---------------------------------------------------------------- decimals and dates

    #[test]
    fn normalize_decimal_gives_exact_canonical_strings() {
        let cases = [
            ("\"4012.75\"", "4012.75"),
            ("123.4500", "123.45"),
            ("1.5e2", "150"),
            ("2.5E-3", "0.0025"),
            ("\"1.25E+1\"", "12.5"),
            ("007.50", "7.5"),
            ("100", "100"),
            ("0.5", "0.5"),
            (
                "123456789012345678901234567890",
                "123456789012345678901234567890",
            ),
        ];
        for (raw, want) in cases {
            assert_eq!(normalize_decimal(raw).as_deref(), Ok(want), "{raw}");
        }
    }

    #[test]
    fn normalize_decimal_refuses_zero_negative_text_and_out_of_range() {
        use PriceError::{Bad, NoPrice};
        let cases = [
            ("0", NoPrice),
            ("0.000", NoPrice),
            ("\"0\"", NoPrice),
            ("null", NoPrice),
            ("-1", Bad),
            ("\"abc\"", Bad),
            ("1e400", Bad),
            ("1e31", Bad),
            ("NaN", Bad),
            ("\"NaN\"", Bad),
            ("1234567890123456789012345678901", Bad),
            ("1.", Bad),
            (".5", Bad),
            ("\"1.5", Bad),
            ("", Bad),
            ("1e", Bad),
            ("true", Bad),
        ];
        for (raw, want) in cases {
            assert_eq!(normalize_decimal(raw), Err(want), "{raw}");
        }
    }

    #[test]
    fn utc_calendar_helpers_match_known_instants() {
        assert_eq!(at(1970, 1, 1, 0, 0, 0), 0);
        // 2000-03-01T00:00:00Z, a known unix time across a leap February.
        assert_eq!(at(2000, 3, 1, 0, 0, 0), 951_868_800);
        assert_eq!(rfc3339(951_868_800 + 3_723), "2000-03-01T01:02:03Z");
        assert_eq!(utc_date(951_868_799), "2000-02-29");
        assert_eq!(
            next_month_start(at(2026, 12, 31, 23, 59, 59)),
            at(2027, 1, 1, 0, 0, 0)
        );
        assert_eq!(rfc3339(next_month_start(t0())), "2027-01-01T00:00:00Z");
        assert_eq!(
            month_start(at(2028, 2, 29, 12, 0, 0)),
            at(2028, 2, 1, 0, 0, 0)
        );
        assert_eq!(rfc3339(next_day_start(t0())), "2026-12-19T00:00:00Z");
        assert!(valid_date("2028-02-29"));
        assert!(!valid_date("2027-02-29"));
        assert!(!valid_date("2026-13-01"));
        assert!(!valid_date("2026-12-32"));
        assert!(!valid_date("2026-1-018"));
        for day in [-800_000i64, -1, 0, 59, 10_957, 20_805, 900_000] {
            let (y, m, d) = civil_from_days(day);
            assert_eq!(days_from_civil(y, m, d), day);
        }
    }

    // ---------------------------------------------------------------- Tiingo

    #[tokio::test]
    async fn tiingo_takes_the_close_of_the_latest_row() {
        let body = r#"[
            {"date":"2026-12-16T00:00:00.000Z","close":119.1,"adjClose":2.5},
            {"date":"2026-12-18T00:00:00.000Z","close":123.4567,"adjClose":3.5},
            {"date":"2026-12-17T00:00:00.000Z","close":"121.00","adjClose":4.5}
        ]"#;
        let rig = Rig::keyed("tiingo-good", FakeFetcher::new(move |_| reply(200, body)));
        let r = rig.fetch("tiingo", &["ABCD"], t0()).await.unwrap();
        assert_eq!(
            r.quotes,
            vec![Quote {
                symbol: "ABCD".into(),
                price: "123.4567".into(),
                date: "2026-12-18".into(),
                as_of: None,
            }]
        );
        assert!(r.failures.is_empty());
        let sent = rig.fetcher.sent.lock().unwrap();
        assert_eq!(
            sent[0].url.as_str(),
            "https://api.tiingo.com/tiingo/daily/abcd/prices"
        );
        assert_eq!(
            sent[0].headers,
            vec![("authorization".to_string(), format!("Token {KEY}"))]
        );
    }

    #[tokio::test]
    async fn tiingo_empty_rows_or_null_close_is_no_price() {
        let fetcher = FakeFetcher::new(|url| match tiingo_ticker(url).as_str() {
            "ABCD" => reply(200, "[]"),
            _ => reply(200, r#"[{"date":"2026-12-18T00:00:00.000Z","close":null}]"#),
        });
        let rig = Rig::keyed("tiingo-noprice", fetcher);
        let r = rig.fetch("tiingo", &["ABCD", "WXYZ"], t0()).await.unwrap();
        assert!(r.quotes.is_empty());
        assert_eq!(
            failure_codes(&r),
            vec![
                ("ABCD".into(), FailureCode::NoPrice),
                ("WXYZ".into(), FailureCode::NoPrice)
            ]
        );
    }

    #[tokio::test]
    async fn tiingo_400_and_404_are_not_found_for_that_symbol() {
        let fetcher = FakeFetcher::new(|url| match tiingo_ticker(url).as_str() {
            "ABCD" => reply(404, r#"{"detail":"Not found."}"#),
            "WXYZ" => reply(400, r#"{"detail":"Error"}"#),
            _ => reply(200, TIINGO_OK),
        });
        let rig = Rig::keyed("tiingo-notfound", fetcher);
        let r = rig
            .fetch("tiingo", &["ABCD", "WXYZ", "QRST"], t0())
            .await
            .unwrap();
        assert_eq!(r.quotes.len(), 1);
        assert_eq!(r.quotes[0].symbol, "QRST");
        assert_eq!(
            failure_codes(&r),
            vec![
                ("ABCD".into(), FailureCode::NotFound),
                ("WXYZ".into(), FailureCode::NotFound)
            ]
        );
        assert_eq!(r.failures[1].message, "Tiingo has no prices for WXYZ.");
    }

    #[tokio::test]
    async fn tiingo_401_or_403_stops_the_call_as_unauthorized() {
        for status in [401, 403] {
            let fetcher = FakeFetcher::new(move |url| match tiingo_ticker(url).as_str() {
                "ABCD" => reply(200, TIINGO_OK),
                _ => reply(status, r#"{"detail":"Invalid token."}"#),
            });
            let rig = Rig::keyed("tiingo-unauth", fetcher);
            let r = rig.fetch("tiingo", &["ABCD", "WXYZ", "QRST"], t0()).await;
            assert_eq!(code_of(&r), Some(ErrorCode::Unauthorized), "{status}");
            assert_eq!(rig.fetcher.calls(), 2, "the batch stops at {status}");
        }
    }

    #[tokio::test]
    async fn tiingo_429_blocks_the_provider_for_an_hour_by_default() {
        let rig = Rig::keyed("tiingo-429", FakeFetcher::new(|_| reply(429, "slow down")));
        let r = rig.fetch("tiingo", &["ABCD"], t0()).await.unwrap_err();
        assert_eq!(r.code, ErrorCode::RateLimited);
        assert_eq!(r.retry_after_secs, Some(3_600));
        let blocked = rig
            .fetch("tiingo", &["ABCD"], t0() + 3_599)
            .await
            .unwrap_err();
        assert_eq!(blocked.code, ErrorCode::BudgetExhausted);
        assert_eq!(blocked.retry_after_secs, Some(1));
        assert_eq!(rig.fetcher.calls(), 1, "no request while blocked");
        let _ = rig.fetch("tiingo", &["ABCD"], t0() + 3_600).await;
        assert_eq!(rig.fetcher.calls(), 2, "the block ends after an hour");
    }

    #[tokio::test]
    async fn tiingo_429_part_way_returns_what_it_has() {
        let fetcher = FakeFetcher::new(|url| match tiingo_ticker(url).as_str() {
            "ABCD" => reply(200, TIINGO_OK),
            _ => reply(429, ""),
        });
        let rig = Rig::keyed("tiingo-429-partway", fetcher);
        let r = rig
            .fetch("tiingo", &["ABCD", "WXYZ", "QRST"], t0())
            .await
            .unwrap();
        assert_eq!(r.quotes.len(), 1);
        assert_eq!(
            failure_codes(&r),
            vec![
                ("WXYZ".into(), FailureCode::BudgetExhausted),
                ("QRST".into(), FailureCode::BudgetExhausted)
            ]
        );
        assert_eq!(rig.fetcher.calls(), 2);
        assert!(r.usage.blocked_until.is_some());
    }

    #[tokio::test]
    async fn tiingo_malformed_bodies_and_other_statuses_are_bad_response() {
        let fetcher = FakeFetcher::new(|url| match tiingo_ticker(url).as_str() {
            "ABCD" => reply(200, "{not json"),
            "WXYZ" => reply(500, "Internal Server Error"),
            "QRST" => reply(200, r#"{"detail":"an object, not rows"}"#),
            "LMNO" => reply(200, r#"[{"date":"yesterday","close":1.5}]"#),
            _ => reply(200, r#"[{"date":"2026-12-18T00:00:00.000Z","close":-4.5}]"#),
        });
        let rig = Rig::keyed("tiingo-bad", fetcher);
        let r = rig
            .fetch("tiingo", &["ABCD", "WXYZ", "QRST", "LMNO", "EFGH"], t0())
            .await
            .unwrap();
        assert!(r.quotes.is_empty());
        assert!(r
            .failures
            .iter()
            .all(|f| f.code == FailureCode::BadResponse));
        assert_eq!(r.failures.len(), 5);
    }

    // ---------------------------------------------------------------- goldprice.dev

    const GOLD_BODY: &str = r#"{"symbols":[
        {"symbol":"XAU","quote_currency":"EUR","unit":"troy_ounce","contract_type":"spot","price":"3555.10","computed_at":"2026-12-18T14:45:00+00:00"},
        {"symbol":"XAU-USD-SPOT","quote_currency":"USD","unit":"troy_ounce","contract_type":"spot","price":"4012.75","is_stale":false,"computed_at":"2026-12-18T14:45:00.221118+00:00"},
        {"symbol":"XAG","quote_currency":"USD","unit":"gram","contract_type":"spot","price":"1.10"},
        {"symbol":"XAG","quote_currency":"USD","unit":"troy_ounce","contract_type":"futures","price":"33.00"},
        {"symbol":"XAG","quote_currency":"USD","unit":"troy_ounce","contract_type":"spot","price":31.205}
    ],"delayed_minutes":15}"#;

    #[tokio::test]
    async fn goldprice_reads_usd_spot_troy_ounce_rows_from_one_request() {
        let rig = Rig::new(
            "gold-good",
            FakeFetcher::new(|_| reply(200, GOLD_BODY)),
            Arc::new(MemoryStore::default()),
        );
        let r = rig
            .fetch("goldprice", &["XAU", "XAG", "XPT"], t0())
            .await
            .unwrap();
        assert_eq!(rig.fetcher.calls(), 1, "one request whatever the metals");
        assert_eq!(
            r.quotes,
            vec![
                Quote {
                    symbol: "XAU".into(),
                    price: "4012.75".into(),
                    date: "2026-12-18".into(),
                    as_of: Some("2026-12-18T14:45:00.221118+00:00".into()),
                },
                Quote {
                    symbol: "XAG".into(),
                    price: "31.205".into(),
                    date: "2026-12-18".into(),
                    as_of: None,
                },
            ]
        );
        assert_eq!(
            failure_codes(&r),
            vec![("XPT".into(), FailureCode::NotAvailable)]
        );
        let sent = rig.fetcher.sent.lock().unwrap();
        assert_eq!(sent[0].url.as_str(), "https://api.goldprice.dev/v1/prices");
        assert!(sent[0].headers.is_empty(), "no key, no auth header");
        assert!(!r.usage.keyed);
    }

    #[tokio::test]
    async fn goldprice_without_computed_at_dates_the_quote_today_utc() {
        let body = r#"{"symbols":[{"symbol":"XPD","quote_currency":"USD","unit":"troy_ounce","contract_type":"spot","price":"987.6"}]}"#;
        let rig = Rig::new(
            "gold-today",
            FakeFetcher::new(move |_| reply(200, body)),
            Arc::new(MemoryStore::default()),
        );
        let now = at(2026, 12, 19, 0, 30, 0);
        let r = rig.fetch("goldprice", &["XPD"], now).await.unwrap();
        assert_eq!(r.quotes[0].date, "2026-12-19");
        assert_eq!(r.quotes[0].as_of, None);
    }

    #[tokio::test]
    async fn goldprice_with_a_key_sends_a_bearer_header_and_counts_keyed() {
        let rig = Rig::keyed("gold-keyed", FakeFetcher::new(|_| reply(200, GOLD_BODY)));
        let r = rig.fetch("goldprice", &["XAU"], t0()).await.unwrap();
        let sent = rig.fetcher.sent.lock().unwrap();
        assert_eq!(
            sent[0].headers,
            vec![("authorization".to_string(), format!("Bearer {KEY}"))]
        );
        assert!(r.usage.keyed);
        let labels: Vec<&str> = r.usage.windows.iter().map(|w| w.label.as_str()).collect();
        assert_eq!(labels, ["minute", "month"]);
    }

    #[tokio::test]
    async fn goldprice_status_codes_map_as_specified() {
        let cases: [(u16, &str, Result<FailureCode, ErrorCode>); 7] = [
            (
                401,
                r#"{"code":"invalid_api_key"}"#,
                Err(ErrorCode::Unauthorized),
            ),
            (
                403,
                r#"{"code":"plan_gated"}"#,
                Ok(FailureCode::NotAvailable),
            ),
            (
                400,
                r#"{"code":"invalid_symbol"}"#,
                Ok(FailureCode::BadResponse),
            ),
            (
                422,
                r#"{"code":"validation_error"}"#,
                Ok(FailureCode::BadResponse),
            ),
            (500, "Internal Server Error", Ok(FailureCode::BadResponse)),
            (200, "<html>", Ok(FailureCode::BadResponse)),
            (
                200,
                r#"{"symbols":[{"symbol":"XAU","quote_currency":"USD","unit":"troy_ounce","contract_type":"spot","price":"0.00"},{"symbol":"XAG","quote_currency":"USD","unit":"troy_ounce","contract_type":"spot","price":"0"}]}"#,
                Ok(FailureCode::NoPrice),
            ),
        ];
        for (status, body, want) in cases {
            let rig = Rig::keyed(
                "gold-status",
                FakeFetcher::new(move |_| reply(status, body)),
            );
            let r = rig.fetch("goldprice", &["XAU", "XAG"], t0()).await;
            match want {
                Err(code) => assert_eq!(code_of(&r), Some(code), "{status}"),
                Ok(code) => {
                    let r = r.unwrap();
                    assert!(r.quotes.is_empty(), "{status}");
                    assert_eq!(
                        failure_codes(&r),
                        vec![("XAU".into(), code), ("XAG".into(), code)],
                        "{status} {body}"
                    );
                }
            }
        }
    }

    #[tokio::test]
    async fn goldprice_429_with_retry_after_120_blocks_for_120_seconds() {
        let fetcher = FakeFetcher::new(|_| {
            Ok(HttpReply {
                status: 429,
                body: r#"{"code":"rate_limited"}"#.into(),
                retry_after_secs: Some(120),
            })
        });
        let rig = Rig::keyed("gold-429", fetcher);
        let e = rig.fetch("goldprice", &["XAU"], t0()).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::RateLimited);
        assert_eq!(e.retry_after_secs, Some(120));
        let e = rig
            .fetch("goldprice", &["XAU"], t0() + 119)
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::BudgetExhausted);
        assert_eq!(e.retry_after_secs, Some(1));
        assert_eq!(rig.fetcher.calls(), 1);
        let _ = rig.fetch("goldprice", &["XAU"], t0() + 120).await;
        assert_eq!(rig.fetcher.calls(), 2, "free again after 120 s");
    }

    // ---------------------------------------------------------------- Alpha Vantage

    #[tokio::test]
    async fn alphavantage_global_quote_reads_price_and_trading_day() {
        let body = r#"{"Global Quote":{"01. symbol":"ABCD","02. open":"1.0","05. price":"123.4500","07. latest trading day":"2026-12-18"}}"#;
        let rig = Rig::keyed("av-good", FakeFetcher::new(move |_| reply(200, body)));
        let r = rig.fetch("alphavantage", &["abcd"], t0()).await.unwrap();
        assert_eq!(
            r.quotes,
            vec![Quote {
                symbol: "abcd".into(),
                price: "123.45".into(),
                date: "2026-12-18".into(),
                as_of: None,
            }]
        );
        let sent = rig.fetcher.sent.lock().unwrap();
        let url = &sent[0].url;
        assert_eq!(url.host_str(), Some(ALPHAVANTAGE_HOST));
        assert_eq!(url.path(), "/query");
        assert_eq!(query(url, "function").as_deref(), Some("GLOBAL_QUOTE"));
        assert_eq!(query(url, "symbol").as_deref(), Some("ABCD"));
        assert_eq!(query(url, "apikey").as_deref(), Some(KEY));
        assert!(sent[0].headers.is_empty());
    }

    #[tokio::test]
    async fn alphavantage_empty_quote_or_error_message_is_not_found() {
        let fetcher = FakeFetcher::new(|url| match query(url, "symbol").as_deref() {
            Some("ABCD") => reply(200, r#"{"Global Quote":{}}"#),
            _ => reply(200, r#"{"Error Message":"Invalid API call."}"#),
        });
        let rig = Rig::keyed("av-notfound", fetcher);
        let r = rig
            .fetch("alphavantage", &["ABCD", "WXYZ"], t0())
            .await
            .unwrap();
        assert_eq!(
            failure_codes(&r),
            vec![
                ("ABCD".into(), FailureCode::NotFound),
                ("WXYZ".into(), FailureCode::NotFound)
            ]
        );
    }

    #[tokio::test]
    async fn alphavantage_information_or_note_blocks_until_next_midnight_utc() {
        for key in ["Information", "Note"] {
            let body = format!(r#"{{"{key}":"The daily limit was reached."}}"#);
            let rig = Rig::keyed("av-info", FakeFetcher::new(move |_| reply(200, &body)));
            let e = rig
                .fetch("alphavantage", &["ABCD"], t0())
                .await
                .unwrap_err();
            assert_eq!(e.code, ErrorCode::RateLimited, "{key}");
            assert_eq!(e.retry_after_secs, Some(9 * HOUR), "{key}: 15:00 to 00:00");
            let usage = rig.usage(&rig.state, t0()).await;
            assert_eq!(
                usage.providers[2].blocked_until.as_deref(),
                Some("2026-12-19T00:00:00Z")
            );
            let e = rig
                .fetch("alphavantage", &["ABCD"], at(2026, 12, 18, 23, 59, 59))
                .await
                .unwrap_err();
            assert_eq!(e.code, ErrorCode::BudgetExhausted);
            assert_eq!(rig.fetcher.calls(), 1);
        }
    }

    #[tokio::test]
    async fn alphavantage_metals_read_price_at_top_or_one_level_down() {
        let fetcher = FakeFetcher::new(|url| match query(url, "symbol").as_deref() {
            Some("XAU") => reply(
                200,
                r#"{"price":"4012.75","unit":"troy_ounce","timestamp":"2026-12-18 14:00:00"}"#,
            ),
            _ => reply(
                200,
                r#"{"meta":"x","data":{"price":31.2,"timestamp":"not a time"}}"#,
            ),
        });
        let rig = Rig::keyed("av-metals", fetcher);
        let r = rig
            .fetch("alphavantage", &["XAU", "XPT", "XAG", "XPD"], t0())
            .await
            .unwrap();
        assert_eq!(rig.fetcher.calls(), 2, "XPT and XPD need no request");
        assert_eq!(
            r.quotes,
            vec![
                Quote {
                    symbol: "XAU".into(),
                    price: "4012.75".into(),
                    date: "2026-12-18".into(),
                    as_of: Some("2026-12-18 14:00:00".into()),
                },
                Quote {
                    symbol: "XAG".into(),
                    price: "31.2".into(),
                    date: "2026-12-18".into(),
                    as_of: None,
                },
            ]
        );
        assert_eq!(
            failure_codes(&r),
            vec![
                ("XPT".into(), FailureCode::NotAvailable),
                ("XPD".into(), FailureCode::NotAvailable)
            ]
        );
        let sent = rig.fetcher.sent.lock().unwrap();
        assert_eq!(
            query(&sent[0].url, "function").as_deref(),
            Some("GOLD_SILVER_SPOT")
        );
        assert_eq!(query(&sent[0].url, "symbol").as_deref(), Some("XAU"));
    }

    #[tokio::test]
    async fn alphavantage_bad_bodies_and_statuses() {
        let fetcher = FakeFetcher::new(|url| match query(url, "symbol").as_deref() {
            Some("ABCD") => reply(200, "{bad"),
            Some("WXYZ") => reply(200, r#"{"Global Quote":{"05. price":"1.5"}}"#),
            Some("QRST") => reply(503, "busy"),
            Some("XAU") => reply(200, r#"{"unexpected":"shape"}"#),
            _ => reply(
                200,
                r#"{"Global Quote":{"05. price":"0.0000","07. latest trading day":"2026-12-18"}}"#,
            ),
        });
        let rig = Rig::keyed("av-bad", fetcher);
        let r = rig
            .fetch(
                "alphavantage",
                &["ABCD", "WXYZ", "QRST", "XAU", "LMNO"],
                t0(),
            )
            .await
            .unwrap();
        assert_eq!(
            failure_codes(&r),
            vec![
                ("ABCD".into(), FailureCode::BadResponse),
                ("WXYZ".into(), FailureCode::BadResponse),
                ("QRST".into(), FailureCode::BadResponse),
                ("XAU".into(), FailureCode::BadResponse),
                ("LMNO".into(), FailureCode::NoPrice)
            ]
        );
        let rig = Rig::keyed("av-401", FakeFetcher::new(|_| reply(401, "")));
        let r = rig.fetch("alphavantage", &["ABCD"], t0()).await;
        assert_eq!(code_of(&r), Some(ErrorCode::Unauthorized));
    }

    // ---------------------------------------------------------------- what leaves the machine

    #[tokio::test]
    async fn requests_go_only_to_the_three_hosts_with_only_symbol_and_auth() {
        let fetcher = FakeFetcher::new(|url| match url.host_str() {
            Some(TIINGO_HOST) => reply(200, TIINGO_OK),
            Some(GOLDPRICE_HOST) => reply(200, GOLD_BODY),
            _ => reply(200, r#"{"Global Quote":{}}"#),
        });
        let rig = Rig::keyed("hosts", fetcher);
        rig.fetch("tiingo", &["ABCD", "WX.Y-Z"], t0())
            .await
            .unwrap();
        rig.fetch("goldprice", &["XAU", "XAG"], t0()).await.unwrap();
        rig.fetch("alphavantage", &["ABCD", "XAU"], t0())
            .await
            .unwrap();
        let sent = rig.fetcher.sent.lock().unwrap();
        assert_eq!(sent.len(), 5);
        for s in sent.iter() {
            let host = s.url.host_str().unwrap();
            assert!(
                [TIINGO_HOST, GOLDPRICE_HOST, ALPHAVANTAGE_HOST].contains(&host),
                "{host}"
            );
            assert_eq!(s.url.scheme(), "https");
            assert_eq!(s.url.port(), None);
            assert!(s.url.username().is_empty() && s.url.password().is_none());
            assert_eq!(s.url.fragment(), None);
            for (name, _) in &s.headers {
                assert_eq!(name, "authorization", "only the auth header is set");
            }
            let pairs: Vec<String> = s.url.query_pairs().map(|(k, _)| k.into_owned()).collect();
            match host {
                TIINGO_HOST => {
                    let segs: Vec<&str> = s.url.path_segments().unwrap().collect();
                    assert_eq!(segs.len(), 4);
                    assert_eq!((segs[0], segs[1], segs[3]), ("tiingo", "daily", "prices"));
                    assert!(["abcd", "wx.y-z"].contains(&segs[2]));
                    assert!(pairs.is_empty());
                    assert_eq!(s.headers.len(), 1);
                }
                GOLDPRICE_HOST => {
                    assert_eq!(s.url.path(), "/v1/prices");
                    assert!(pairs.is_empty(), "no symbol query");
                    assert_eq!(s.headers.len(), 1);
                }
                _ => {
                    assert_eq!(s.url.path(), "/query");
                    assert_eq!(pairs, ["function", "symbol", "apikey"]);
                    assert!(s.headers.is_empty());
                }
            }
        }
    }

    // ---------------------------------------------------------------- budget

    fn fill(ledger: &mut UsageLedger, p: Provider, keyed: bool, times: impl Iterator<Item = u64>) {
        for t in times {
            assert_eq!(
                ledger.check(p, keyed, Some("abcd"), t),
                Ok(()),
                "precondition at {t}"
            );
            ledger.record(p, keyed, (p == Provider::Tiingo).then_some("abcd"), t);
        }
    }

    #[tokio::test]
    async fn the_51st_tiingo_request_in_an_hour_is_refused_without_a_request() {
        let rig = Rig::keyed("budget-tiingo-hour", always_tiingo_ok());
        rig.prefill(|l| fill(l, Provider::Tiingo, true, t0()..t0() + 50));
        let e = rig
            .fetch("tiingo", &["ABCD"], t0() + 100)
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::BudgetExhausted);
        assert_eq!(e.retry_after_secs, Some(3_500));
        assert_eq!(rig.fetcher.calls(), 0);
        let e = rig
            .fetch("tiingo", &["ABCD"], t0() + 3_599)
            .await
            .unwrap_err();
        assert_eq!(e.retry_after_secs, Some(1));
        rig.fetch("tiingo", &["ABCD"], t0() + 3_600).await.unwrap();
        assert_eq!(
            rig.fetcher.calls(),
            1,
            "the window frees as the clock moves on"
        );
    }

    #[tokio::test]
    async fn the_1001st_tiingo_request_in_24_hours_is_refused() {
        let start = at(2026, 12, 10, 0, 0, 0);
        let rig = Rig::keyed("budget-tiingo-day", always_tiingo_ok());
        // 75 s apart: at most 48 an hour, so the hourly window never refuses first.
        rig.prefill(|l| {
            fill(
                l,
                Provider::Tiingo,
                true,
                (0..1_000).map(|i| start + i * 75),
            )
        });
        let now = start + 75_000;
        let e = rig.fetch("tiingo", &["ABCD"], now).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::BudgetExhausted);
        assert_eq!(e.retry_after_secs, Some(DAY - 75_000));
        assert_eq!(rig.fetcher.calls(), 0);
        rig.fetch("tiingo", &["ABCD"], start + DAY).await.unwrap();
        assert_eq!(rig.fetcher.calls(), 1, "next day goes through");
    }

    #[tokio::test]
    async fn the_501st_distinct_tiingo_symbol_in_a_month_is_refused() {
        let start = at(2026, 12, 2, 0, 0, 0);
        let rig = Rig::keyed("budget-tiingo-symbols", always_tiingo_ok());
        rig.prefill(|l| {
            for i in 0..500u64 {
                let t = start + i * 75;
                let s = format!("s{i:03}");
                assert_eq!(l.check(Provider::Tiingo, true, Some(&s), t), Ok(()));
                l.record(Provider::Tiingo, true, Some(&s), t);
            }
        });
        let now = start + 500 * 75;
        let e = rig.fetch("tiingo", &["NEWX"], now).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::BudgetExhausted);
        assert_eq!(e.retry_after_secs, Some(at(2027, 1, 1, 0, 0, 0) - now));
        assert_eq!(rig.fetcher.calls(), 0);
        rig.fetch("tiingo", &["S007"], now).await.unwrap();
        assert_eq!(
            rig.fetcher.calls(),
            1,
            "a symbol counted this month is not new"
        );
        rig.fetch("tiingo", &["NEWX"], at(2027, 1, 1, 0, 0, 0))
            .await
            .unwrap();
        assert_eq!(rig.fetcher.calls(), 2, "next month goes through");
    }

    #[tokio::test]
    async fn the_11th_goldprice_request_in_a_minute_is_refused() {
        let rig = Rig::new(
            "budget-gold-minute",
            FakeFetcher::new(|_| reply(200, GOLD_BODY)),
            Arc::new(MemoryStore::default()),
        );
        rig.prefill(|l| fill(l, Provider::Goldprice, false, t0()..t0() + 10));
        let e = rig
            .fetch("goldprice", &["XAU"], t0() + 30)
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::BudgetExhausted);
        assert_eq!(e.retry_after_secs, Some(30));
        assert_eq!(rig.fetcher.calls(), 0);
        rig.fetch("goldprice", &["XAU"], t0() + 60).await.unwrap();
        assert_eq!(rig.fetcher.calls(), 1);
    }

    #[tokio::test]
    async fn the_101st_keyless_goldprice_request_in_an_hour_is_refused() {
        let rig = Rig::new(
            "budget-gold-hour",
            FakeFetcher::new(|_| reply(200, GOLD_BODY)),
            Arc::new(MemoryStore::default()),
        );
        // 7 s apart: at most 9 a minute.
        rig.prefill(|l| {
            fill(
                l,
                Provider::Goldprice,
                false,
                (0..100).map(|i| t0() + i * 7),
            )
        });
        let e = rig
            .fetch("goldprice", &["XAU"], t0() + 700)
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::BudgetExhausted);
        assert_eq!(e.retry_after_secs, Some(2_900));
        assert_eq!(rig.fetcher.calls(), 0);
        let r = rig
            .fetch("goldprice", &["XAU"], t0() + 3_600)
            .await
            .unwrap();
        assert_eq!(rig.fetcher.calls(), 1);
        assert_eq!(
            r.usage.windows[1].used, 100,
            "99 still in the hour plus this one"
        );
    }

    #[tokio::test]
    async fn the_5001st_keyed_goldprice_request_in_a_month_is_refused() {
        let start = at(2026, 12, 1, 0, 0, 0);
        let rig = Rig::keyed(
            "budget-gold-month",
            FakeFetcher::new(|_| reply(200, GOLD_BODY)),
        );
        // 60 s apart: the minute window never refuses first.
        rig.prefill(|l| {
            fill(
                l,
                Provider::Goldprice,
                true,
                (0..5_000).map(|i| start + i * 60),
            )
        });
        let now = start + 300_000;
        let e = rig.fetch("goldprice", &["XAU"], now).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::BudgetExhausted);
        assert_eq!(e.retry_after_secs, Some(at(2027, 1, 1, 0, 0, 0) - now));
        let e = rig
            .fetch("goldprice", &["XAU"], at(2026, 12, 31, 23, 59, 0))
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::BudgetExhausted);
        assert_eq!(rig.fetcher.calls(), 0);
        rig.fetch("goldprice", &["XAU"], at(2027, 1, 1, 0, 0, 0))
            .await
            .unwrap();
        assert_eq!(rig.fetcher.calls(), 1, "next month goes through");
    }

    #[tokio::test]
    async fn the_26th_alphavantage_request_in_24_hours_is_refused() {
        let body = r#"{"Global Quote":{"05. price":"10.5","07. latest trading day":"2026-12-18"}}"#;
        let rig = Rig::keyed("budget-av", FakeFetcher::new(move |_| reply(200, body)));
        rig.prefill(|l| {
            fill(
                l,
                Provider::Alphavantage,
                true,
                (0..25).map(|i| t0() + i * 60),
            )
        });
        let e = rig
            .fetch("alphavantage", &["ABCD"], t0() + 2_000)
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::BudgetExhausted);
        assert_eq!(e.retry_after_secs, Some(DAY - 2_000));
        assert_eq!(rig.fetcher.calls(), 0);
        rig.fetch("alphavantage", &["ABCD"], t0() + DAY)
            .await
            .unwrap();
        assert_eq!(rig.fetcher.calls(), 1);
    }

    #[tokio::test]
    async fn a_budget_that_runs_out_part_way_marks_the_rest_budget_exhausted() {
        let body = r#"{"Global Quote":{"05. price":"10.5","07. latest trading day":"2026-12-18"}}"#;
        let rig = Rig::keyed(
            "budget-partway",
            FakeFetcher::new(move |_| reply(200, body)),
        );
        rig.prefill(|l| fill(l, Provider::Alphavantage, true, (0..24).map(|i| t0() + i)));
        let r = rig
            .fetch("alphavantage", &["ABCD", "WXYZ", "QRST"], t0() + 100)
            .await
            .unwrap();
        assert_eq!(r.quotes.len(), 1);
        assert_eq!(
            failure_codes(&r),
            vec![
                ("WXYZ".into(), FailureCode::BudgetExhausted),
                ("QRST".into(), FailureCode::BudgetExhausted)
            ]
        );
        assert_eq!(rig.fetcher.calls(), 1);
        assert_eq!(r.usage.windows[0].used, 25);
    }

    /// A fake clock in unix seconds that tests move by hand.
    fn fake_clock(start: u64) -> Arc<std::sync::atomic::AtomicU64> {
        Arc::new(std::sync::atomic::AtomicU64::new(start))
    }

    fn read(clock: &std::sync::atomic::AtomicU64) -> u64 {
        clock.load(std::sync::atomic::Ordering::SeqCst)
    }

    async fn recorded_times(rig: &Rig, provider: Provider) -> Vec<u64> {
        let slot = rig.state.ledger.lock().await;
        let ledger = slot.as_ref().expect("the ledger was loaded");
        ledger.log(provider).requests.iter().map(|r| r.at).collect()
    }

    #[tokio::test]
    async fn each_request_is_recorded_at_its_own_time_not_the_start_of_the_call() {
        // Every request takes 40 minutes of clock time, so the second one is sent at +40m.
        let clock = fake_clock(t0());
        let ticking = clock.clone();
        let fetcher = FakeFetcher::new(move |_| {
            ticking.fetch_add(40 * MINUTE, std::sync::atomic::Ordering::SeqCst);
            reply(200, TIINGO_OK)
        });
        let rig = Rig::keyed("budget-own-time", fetcher);
        let path = rig.dir.ledger();
        let c = clock.clone();
        let r = fetch_checked(
            &rig.state,
            move || Some(path),
            "tiingo",
            &syms(&["ABCD", "WXYZ"]),
            &move || read(&c),
        )
        .await
        .unwrap();
        assert_eq!(r.quotes.len(), 2);
        assert_eq!(
            recorded_times(&rig, Provider::Tiingo).await,
            vec![t0(), t0() + 40 * MINUTE]
        );
        // At +80m only the second request is still inside the 60-minute window; dated at
        // the start of the call, both would have left it and the window would free early.
        assert_eq!(r.usage.windows[0].label, "hour");
        assert_eq!(r.usage.windows[0].used, 1);
        let usage = rig.usage(&rig.state, t0() + 70 * MINUTE).await;
        assert_eq!(usage.providers[0].windows[0].used, 1);
    }

    #[tokio::test]
    async fn the_clock_is_read_after_waiting_for_the_ledger_lock() {
        let clock = fake_clock(t0());
        let rig = Rig::keyed("budget-lock-wait", always_tiingo_ok());
        let path = rig.dir.ledger();
        let held = rig.state.ledger.lock().await;
        let c = clock.clone();
        let now = move || read(&c);
        let symbols = syms(&["ABCD"]);
        let fetch = fetch_checked(&rig.state, move || Some(path), "tiingo", &symbols, &now);
        let release = async {
            // Another call held the ledger for five minutes.
            clock.fetch_add(5 * MINUTE, std::sync::atomic::Ordering::SeqCst);
            drop(held);
        };
        let (r, ()) = tokio::join!(fetch, release);
        r.unwrap();
        assert_eq!(
            recorded_times(&rig, Provider::Tiingo).await,
            vec![t0() + 5 * MINUTE]
        );
    }

    #[tokio::test]
    async fn counts_survive_a_restart_through_the_json_file() {
        let rig = Rig::keyed("budget-reload", always_tiingo_ok());
        let first = at(2026, 12, 19, 1, 0, 0);
        rig.fetch("tiingo", &["ABCD", "WXYZ"], first).await.unwrap();
        assert!(rig.dir.ledger().is_file());
        let later = at(2026, 12, 19, 1, 30, 0);
        let usage = rig.usage(&rig.restarted(), later).await;
        let tiingo = &usage.providers[0];
        assert_eq!(tiingo.provider, Provider::Tiingo);
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../../tests/fixtures/price-quotes-ipc.json"))
                .unwrap();
        assert_eq!(
            serde_json::to_value(tiingo).unwrap(),
            fixture["commands"]["price_quotes_fetch"]["result"]["usage"],
            "the reloaded counts give the fixture's usage row"
        );
    }

    #[tokio::test]
    async fn a_damaged_ledger_file_blocks_every_provider_for_an_hour() {
        let rig = Rig::keyed("budget-damaged", always_tiingo_ok());
        std::fs::write(rig.dir.ledger(), b"{damaged").unwrap();
        let e = rig.fetch("tiingo", &["ABCD"], t0()).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::BudgetExhausted);
        assert_eq!(e.retry_after_secs, Some(3_600));
        let e = rig
            .fetch("goldprice", &["XAU"], t0() + 10)
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::BudgetExhausted);
        assert_eq!(rig.fetcher.calls(), 0);
        let replaced = std::fs::read(rig.dir.ledger()).unwrap();
        assert!(serde_json::from_slice::<LedgerData>(&replaced).is_ok());
        rig.fetch("tiingo", &["ABCD"], t0() + 3_600).await.unwrap();
        assert_eq!(rig.fetcher.calls(), 1);
    }

    #[tokio::test]
    async fn concurrent_fetches_cannot_both_spend_the_last_unit() {
        let body = r#"{"Global Quote":{"05. price":"10.5","07. latest trading day":"2026-12-18"}}"#;
        let rig = Rig::keyed(
            "budget-concurrent",
            FakeFetcher::new(move |_| reply(200, body)),
        );
        rig.prefill(|l| fill(l, Provider::Alphavantage, true, (0..24).map(|i| t0() + i)));
        let (a, b) = tokio::join!(
            rig.fetch("alphavantage", &["ABCD"], t0() + 100),
            rig.fetch("alphavantage", &["WXYZ"], t0() + 100)
        );
        assert_eq!(rig.fetcher.calls(), 1);
        let refused = [&a, &b]
            .iter()
            .filter(|r| code_of(r) == Some(ErrorCode::BudgetExhausted))
            .count();
        assert_eq!(refused, 1);
    }

    // ---------------------------------------------------------------- keys

    #[tokio::test]
    async fn keys_set_status_clear_round_trip_on_a_memory_store() {
        let rig = Rig::new("keys", always_tiingo_ok(), Arc::new(MemoryStore::default()));
        let status = key_status_with(&rig.state).await.unwrap();
        assert!(status.store_available);
        assert_eq!(status.keys, KeyFlags::default());
        set_key_with(&rig.state, "tiingo", &format!("  {KEY}  "))
            .await
            .unwrap();
        let status = key_status_with(&rig.state).await.unwrap();
        assert!(status.keys.tiingo && !status.keys.goldprice && !status.keys.alphavantage);
        assert_eq!(
            rig.store.get("price-quotes.tiingo").unwrap().as_deref(),
            Some(KEY.as_bytes()),
            "saved trimmed"
        );
        set_key_with(&rig.state, "tiingo", "fixture-tiingo-key-0002")
            .await
            .unwrap();
        assert_eq!(
            rig.store.get("price-quotes.tiingo").unwrap().as_deref(),
            Some(&b"fixture-tiingo-key-0002"[..]),
            "saving replaces"
        );
        clear_key_with(&rig.state, "tiingo").await.unwrap();
        let status = key_status_with(&rig.state).await.unwrap();
        assert!(!status.keys.tiingo);
        assert!(rig.store.keys().is_empty());
    }

    #[tokio::test]
    async fn set_key_rejects_bad_keys_without_echoing_them() {
        let rig = Rig::new(
            "keys-bad",
            always_tiingo_ok(),
            Arc::new(MemoryStore::default()),
        );
        let long = "k".repeat(129);
        for bad in [
            "fixture",
            "fixture key-0001",
            long.as_str(),
            "fixture-клю-01",
            "",
        ] {
            let e = set_key_with(&rig.state, "tiingo", bad).await.unwrap_err();
            assert_eq!(e.code, ErrorCode::InvalidInput, "{bad:?}");
            assert!(bad.is_empty() || !e.message.contains(bad));
        }
        assert!(rig.store.keys().is_empty());
        set_key_with(&rig.state, "tiingo", "fixture8")
            .await
            .unwrap();
        set_key_with(&rig.state, "goldprice", &"k".repeat(128))
            .await
            .unwrap();
        let e = set_key_with(&rig.state, "yahoo", KEY).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::InvalidInput);
    }

    #[tokio::test]
    async fn without_a_password_store_keys_report_unavailable_and_writes_fail() {
        let rig = Rig::new(
            "keys-nostore",
            always_tiingo_ok(),
            Arc::new(MemoryStore::unavailable()),
        );
        let status = key_status_with(&rig.state).await.unwrap();
        assert_eq!(
            status,
            KeyStatus {
                store_available: false,
                keys: KeyFlags::default()
            }
        );
        let e = set_key_with(&rig.state, "tiingo", KEY).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::NoPasswordStore);
        let e = clear_key_with(&rig.state, "tiingo").await.unwrap_err();
        assert_eq!(e.code, ErrorCode::NoPasswordStore);
        let usage = rig.usage(&rig.state, t0()).await;
        assert!(!usage.providers[1].keyed, "goldprice is keyless");
    }

    #[tokio::test]
    async fn a_missing_key_is_no_key_for_tiingo_and_alphavantage() {
        let rig = Rig::new(
            "keys-missing",
            always_tiingo_ok(),
            Arc::new(MemoryStore::default()),
        );
        for p in ["tiingo", "alphavantage"] {
            let r = rig.fetch(p, &["ABCD"], t0()).await;
            assert_eq!(code_of(&r), Some(ErrorCode::NoKey), "{p}");
        }
        assert_eq!(rig.fetcher.calls(), 0);
    }

    #[tokio::test]
    async fn a_known_key_never_appears_in_errors_results_or_debug_output() {
        let fetcher = FakeFetcher::new(|url| {
            let sym = match url.host_str() {
                Some(TIINGO_HOST) => tiingo_ticker(url),
                Some(GOLDPRICE_HOST) => "GOLD".into(),
                _ => query(url, "symbol").unwrap_or_default(),
            };
            match sym.as_str() {
                "OK" => reply(200, TIINGO_OK),
                "UNAU" => reply(401, KEY),
                "FORB" => reply(403, KEY),
                "GONE" => reply(404, KEY),
                "SLOW" => reply(429, KEY),
                "BOOM" => reply(500, KEY),
                "JUNK" => reply(200, &format!("{{{KEY}")),
                "OFFL" => Err(NetError::Offline),
                "HUGE" => Err(NetError::BadResponse),
                "FAIL" => Err(NetError::Failed),
                "INFO" => reply(200, &format!(r#"{{"Information":"{KEY}"}}"#)),
                "ERRM" => reply(200, &format!(r#"{{"Error Message":"{KEY}"}}"#)),
                "GOLD" => reply(401, KEY),
                _ => reply(200, r#"{"Global Quote":{}}"#),
            }
        });
        let rig = Rig::keyed("secrecy", fetcher);
        let cases: [(&str, &[&str]); 15] = [
            ("tiingo", &["OK"]),
            ("tiingo", &["OK", "UNAU"]),
            ("tiingo", &["FORB"]),
            ("tiingo", &["GONE", "BOOM", "JUNK", "HUGE"]),
            ("tiingo", &["OFFL"]),
            ("tiingo", &["FAIL"]),
            ("tiingo", &["SLOW"]),
            ("tiingo", &["OK"]),
            ("goldprice", &["XAU"]),
            ("alphavantage", &["ERRM", "GONE"]),
            ("alphavantage", &["UNAU"]),
            ("alphavantage", &["INFO"]),
            ("alphavantage", &["ABCD"]),
            ("alphavantage", &["bad symbol"]),
            ("nowhere", &["ABCD"]),
        ];
        let mut seen = Vec::new();
        for (provider, symbols) in cases {
            let r = rig.fetch(provider, symbols, t0()).await;
            let text = match &r {
                Ok(ok) => serde_json::to_string(ok).unwrap(),
                Err(e) => format!("{} {e}", serde_json::to_string(e).unwrap()),
            };
            let all = format!("{text} {r:?} {:?}", rig.state);
            assert!(!all.contains(KEY), "{provider} {symbols:?}: {all}");
            assert!(!all.contains("apikey") && !all.contains("https://"));
            if let Err(e) = &r {
                seen.push(e.code);
            }
        }
        // Every command-error path the fetch can take was exercised.
        for code in [
            ErrorCode::Unauthorized,
            ErrorCode::Offline,
            ErrorCode::Failed,
            ErrorCode::RateLimited,
            ErrorCode::BudgetExhausted,
            ErrorCode::InvalidInput,
        ] {
            assert!(seen.contains(&code), "{code:?} not exercised");
        }
        let status = key_status_with(&rig.state).await.unwrap();
        assert!(!format!("{status:?}").contains(KEY));
        assert!(!serde_json::to_string(&rig.usage(&rig.state, t0()).await)
            .unwrap()
            .contains(KEY));
        let e = set_key_with(&rig.state, "tiingo", &format!("{KEY} x"))
            .await
            .unwrap_err();
        assert!(!format!("{e:?} {e}").contains(KEY));
    }

    // ---------------------------------------------------------------- book and store

    fn open_book(dir: &TempDir, read_only: Option<&str>) -> OpenBookState {
        let state = OpenBookState::new();
        db::open_book_with(
            &state,
            &dir.0.join("book.db"),
            BookOptions {
                read_only: read_only.map(str::to_string),
                ..BookOptions::default()
            },
        )
        .unwrap();
        state
    }

    #[tokio::test]
    async fn no_book_or_a_read_only_book_is_book_read_only_without_a_request() {
        let rig = Rig::keyed("book", always_tiingo_ok());
        let path = rig.dir.ledger();
        let symbols = syms(&["ABCD"]);
        let none = OpenBookState::new();
        let r = fetch_with(
            &rig.state,
            &none,
            || Some(path.clone()),
            "tiingo",
            &symbols,
            &t0,
        )
        .await;
        assert_eq!(code_of(&r), Some(ErrorCode::BookReadOnly));
        let read_only = open_book(&TempDir::new("book-ro"), Some("shared copy"));
        let r = fetch_with(
            &rig.state,
            &read_only,
            || Some(path.clone()),
            "tiingo",
            &symbols,
            &t0,
        )
        .await;
        assert_eq!(code_of(&r), Some(ErrorCode::BookReadOnly));
        assert_eq!(rig.fetcher.calls(), 0);
        assert!(!path.exists(), "no budget use");
        let writable = open_book(&TempDir::new("book-rw"), None);
        fetch_with(
            &rig.state,
            &writable,
            || Some(path.clone()),
            "tiingo",
            &symbols,
            &t0,
        )
        .await
        .unwrap();
        assert_eq!(rig.fetcher.calls(), 1);
    }

    #[tokio::test]
    async fn without_a_password_store_goldprice_is_keyless_and_the_others_refuse() {
        let fetcher = FakeFetcher::new(|_| reply(200, GOLD_BODY));
        let rig = Rig::new("nostore", fetcher, Arc::new(MemoryStore::unavailable()));
        let r = rig.fetch("goldprice", &["XAU"], t0()).await.unwrap();
        assert_eq!(r.quotes.len(), 1);
        assert!(!r.usage.keyed);
        let windows: Vec<(&str, u64)> = r
            .usage
            .windows
            .iter()
            .map(|w| (w.label.as_str(), w.used))
            .collect();
        assert_eq!(windows, [("minute", 1), ("hour", 1)], "keyless windows");
        assert!(rig.fetcher.sent.lock().unwrap()[0]
            .headers
            .iter()
            .all(|(n, _)| !n.eq_ignore_ascii_case("authorization")));
        let before = rig.usage(&rig.state, t0()).await;
        for p in ["tiingo", "alphavantage"] {
            let r = rig.fetch(p, &["ABCD"], t0()).await;
            assert_eq!(code_of(&r), Some(ErrorCode::NoPasswordStore), "{p}");
        }
        assert_eq!(rig.fetcher.calls(), 1);
        assert_eq!(rig.usage(&rig.state, t0()).await, before, "usage unchanged");
    }

    #[tokio::test]
    async fn invalid_symbols_are_refused_before_any_request_or_budget_use() {
        let rig = Rig::keyed("invalid", always_tiingo_ok());
        let fifty_one: Vec<String> = (0..51).map(|i| format!("T{i}")).collect();
        let fifty_one: Vec<&str> = fifty_one.iter().map(String::as_str).collect();
        let cases: [(&str, &[&str]); 9] = [
            ("tiingo", &[]),
            ("tiingo", &["AB CD"]),
            ("tiingo", &["-ABC"]),
            ("tiingo", &["ABCDEFGHIJKLMNOPQ"]),
            ("tiingo", &["ABCD", "../x"]),
            ("tiingo", &fifty_one),
            ("goldprice", &["GOLD"]),
            ("goldprice", &["xau"]),
            ("yahoo", &["ABCD"]),
        ];
        for (p, s) in cases {
            let r = rig.fetch(p, s, t0()).await;
            assert_eq!(code_of(&r), Some(ErrorCode::InvalidInput), "{p} {s:?}");
        }
        assert_eq!(rig.fetcher.calls(), 0);
        assert!(!rig.dir.ledger().exists());
    }

    #[tokio::test]
    async fn duplicate_symbols_are_asked_once() {
        let rig = Rig::keyed("dupes", always_tiingo_ok());
        let r = rig
            .fetch("tiingo", &["ABCD", "abcd", "ABCD"], t0())
            .await
            .unwrap();
        assert_eq!(rig.fetcher.calls(), 1);
        assert_eq!(r.quotes.len(), 1);
    }
}
