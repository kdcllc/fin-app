//! Data-broker sightings, back end: the Tavily API key (OS password store), one Tavily web
//! search, and a read-only reader for the standalone project's export folder.
//!
//! Commands (contract: `tests/fixtures/data-brokers-ipc.json`):
//! `data_brokers_tavily_key_status`, `data_brokers_tavily_set_key`,
//! `data_brokers_tavily_clear_key`, `data_brokers_tavily_search`, `data_brokers_read_export`.
//!
//! Rules: the key is never returned, logged or put in an error; the only request is one
//! `POST https://api.tavily.com/search`, no redirect followed; page text goes back to the
//! caller for matching and is never stored or logged here; the export reader never writes and
//! never follows a symlink. Error messages are fixed text.

use std::fmt;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use futures_util::future::BoxFuture;
use serde::Serialize;
use serde_json::{json, Value};
use tauri::State;
use url::Url;

use crate::outlook_store::{KeyringStore, SecretStore, StoreError};

/// The one endpoint ever requested.
pub const TAVILY_URL: &str = "https://api.tavily.com/search";
/// Password-store entry of the Tavily key (distinct from every other entry).
pub const TAVILY_KEY_ENTRY: &str = "data-brokers.tavily";
/// Largest total of page text kept from one search (bytes), counted after each field is cut to
/// its limit.
pub const MAX_BODY_BYTES: usize = 2 * 1024 * 1024;
/// Hard ceiling on the raw Tavily response body read (bytes); bounds memory. 20 results with
/// full page text fit well under it.
pub const MAX_RAW_BODY_BYTES: usize = 32 * 1024 * 1024;
/// The one catalog source ever fetched (the same text as `CATALOG_SOURCE_URL` in
/// `src/core/privacy/data-broker-catalog-refresh.ts`); never a parameter.
pub const CATALOG_URL: &str = "https://raw.githubusercontent.com/gary23w/f-ck_data_brokers/main/src/fuck_data_brokers/data/brokers.json";
/// Largest catalog body read, in bytes.
pub const MAX_CATALOG_BYTES: usize = 4 * 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(30);

const MAX_KEY_CHARS: usize = 200;
const MAX_QUERY_CHARS: usize = 400;
const MAX_DOMAINS: usize = 20;
const MAX_RESULTS: u32 = 20;
const MAX_URL_CHARS: usize = 2048;
const MAX_TITLE_CHARS: usize = 300;
const MAX_CONTENT_CHARS: usize = 2000;
const MAX_RAW_CHARS: usize = 20_000;

/// Export reader limits.
const MAX_EXPORT_FILES: usize = 50;
const MAX_EXPORT_FILE_BYTES: u64 = 2 * 1024 * 1024;
const EXPORT_SUBFOLDERS: [&str; 3] = ["settings", "requests", "sightings"];

// ------------------------------------------------------------------ errors

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    NoKey,
    InvalidKey,
    Quota,
    Busy,
    Offline,
    Rejected,
    TooLarge,
    InvalidRequest,
    StoreFailed,
}

/// The one error the commands return. The message is fixed text: never the key, query,
/// answer or a path.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DataBrokersError {
    pub code: ErrorCode,
    pub message: String,
}

impl DataBrokersError {
    pub fn new(code: ErrorCode) -> Self {
        let message = match code {
            ErrorCode::NoKey => "No Tavily API key is stored. Add one in the settings.",
            ErrorCode::InvalidKey => "Tavily did not accept the API key.",
            ErrorCode::Quota => "The Tavily plan or rate limit is used up. Try again later.",
            ErrorCode::Busy => "Tavily is busy. Try again later.",
            ErrorCode::Offline => "Could not reach Tavily. Check the internet connection.",
            ErrorCode::Rejected => "Tavily refused the request or answered in an unexpected way.",
            ErrorCode::TooLarge => "Tavily's answer was too large to read.",
            ErrorCode::InvalidRequest => "The search request is not valid.",
            ErrorCode::StoreFailed => "The password store could not be used.",
        };
        Self {
            code,
            message: message.to_string(),
        }
    }
}

impl fmt::Display for DataBrokersError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

fn invalid_key() -> DataBrokersError {
    DataBrokersError::new(ErrorCode::InvalidKey)
}

// ------------------------------------------------------------------ transport

/// One POST. No `Debug`: it holds the key.
pub struct TavilyPost {
    pub url: String,
    pub bearer: String,
    pub body: String,
}

/// A response: status and body text (at most [`MAX_RAW_BODY_BYTES`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TavilyReply {
    pub status: u16,
    pub body: String,
}

/// Why no response came back. Never carries the transport error's text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NetError {
    Offline,
    TooLarge,
    Failed,
}

/// Sends the POST (and the one catalog GET); tests inject a fake.
pub trait TavilyTransport: Send + Sync {
    fn post(&self, req: TavilyPost) -> BoxFuture<'_, Result<TavilyReply, NetError>>;
    /// One GET of `url`; the body is capped at `max_bytes` (`NetError::TooLarge` over it).
    fn get(&self, url: String, max_bytes: usize) -> BoxFuture<'_, Result<TavilyReply, NetError>>;
}

/// Production transport: HTTPS only, no redirect, 30 s, body capped.
pub struct ReqwestTransport {
    client: Option<reqwest::Client>,
}

impl ReqwestTransport {
    pub fn new() -> Self {
        Self::build(true, TIMEOUT)
    }

    /// Same limits with an injectable timeout; `https_only = false` (tests, local stub) also
    /// ignores any system proxy.
    fn build(https_only: bool, timeout: Duration) -> Self {
        let mut builder = reqwest::Client::builder()
            .https_only(https_only)
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .timeout(timeout)
            .user_agent(concat!("fin-app/", env!("CARGO_PKG_VERSION")));
        if !https_only {
            builder = builder.no_proxy();
        }
        Self {
            client: builder.build().ok(),
        }
    }
}

impl Default for ReqwestTransport {
    fn default() -> Self {
        Self::new()
    }
}

/// Maps a transport error to a code only: its `Display` can include the URL.
fn net_error(e: &reqwest::Error) -> NetError {
    if e.is_connect() || e.is_timeout() || e.is_request() {
        NetError::Offline
    } else {
        NetError::Failed
    }
}

impl TavilyTransport for ReqwestTransport {
    fn post(&self, req: TavilyPost) -> BoxFuture<'_, Result<TavilyReply, NetError>> {
        Box::pin(async move {
            let client = self.client.as_ref().ok_or(NetError::Failed)?;
            let mut resp = client
                .post(req.url)
                .bearer_auth(req.bearer)
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .body(req.body)
                .send()
                .await
                .map_err(|e| net_error(&e))?;
            read_reply(&mut resp, MAX_RAW_BODY_BYTES).await
        })
    }

    fn get(&self, url: String, max_bytes: usize) -> BoxFuture<'_, Result<TavilyReply, NetError>> {
        Box::pin(async move {
            let client = self.client.as_ref().ok_or(NetError::Failed)?;
            let mut resp = client.get(url).send().await.map_err(|e| net_error(&e))?;
            read_reply(&mut resp, max_bytes).await
        })
    }
}

/// Status and body text of a response, the body capped at `max_bytes`.
async fn read_reply(
    resp: &mut reqwest::Response,
    max_bytes: usize,
) -> Result<TavilyReply, NetError> {
    let status = resp.status().as_u16();
    if resp.content_length().is_some_and(|n| n > max_bytes as u64) {
        return Err(NetError::TooLarge);
    }
    let mut buf: Vec<u8> = Vec::new();
    // A failure while the body streams in (dropped connection, timeout) is a network error.
    while let Some(chunk) = resp.chunk().await.map_err(|_| NetError::Offline)? {
        if buf.len() + chunk.len() > max_bytes {
            return Err(NetError::TooLarge);
        }
        buf.extend_from_slice(&chunk);
    }
    // A body that is not text is treated as an unreadable answer.
    let body = String::from_utf8(buf).map_err(|_| NetError::Failed)?;
    Ok(TavilyReply { status, body })
}

// ------------------------------------------------------------------ state

pub struct DataBrokersState {
    transport: Arc<dyn TavilyTransport>,
    store: Arc<dyn SecretStore>,
}

impl DataBrokersState {
    pub fn production() -> Self {
        Self::with(Arc::new(ReqwestTransport::new()), Arc::new(KeyringStore))
    }

    pub(crate) fn with(transport: Arc<dyn TavilyTransport>, store: Arc<dyn SecretStore>) -> Self {
        Self { transport, store }
    }
}

// ------------------------------------------------------------------ key

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct KeyStatus {
    pub stored: bool,
}

async fn store_call<T: Send + 'static>(
    store: &Arc<dyn SecretStore>,
    f: impl FnOnce(&dyn SecretStore) -> Result<T, StoreError> + Send + 'static,
) -> Result<T, DataBrokersError> {
    let store = Arc::clone(store);
    tokio::task::spawn_blocking(move || f(&*store))
        .await
        .map_err(|_| DataBrokersError::new(ErrorCode::StoreFailed))?
        .map_err(|_| DataBrokersError::new(ErrorCode::StoreFailed))
}

/// The stored key, trimmed. A missing, empty or non-text entry is "no key".
async fn read_key(store: &Arc<dyn SecretStore>) -> Result<Option<String>, DataBrokersError> {
    let bytes = store_call(store, |s| s.get(TAVILY_KEY_ENTRY)).await?;
    Ok(bytes
        .and_then(|b| String::from_utf8(b).ok())
        .map(|k| k.trim().to_string())
        .filter(|k| !k.is_empty()))
}

pub(crate) async fn key_status_with(
    state: &DataBrokersState,
) -> Result<KeyStatus, DataBrokersError> {
    // No password store at all means nothing is stored.
    match store_call_raw(&state.store, |s| s.get(TAVILY_KEY_ENTRY)).await? {
        Ok(Some(b)) => Ok(KeyStatus {
            stored: String::from_utf8(b).is_ok_and(|k| !k.trim().is_empty()),
        }),
        Ok(None) | Err(StoreError::NoStore) => Ok(KeyStatus { stored: false }),
        Err(StoreError::Failed(_)) => Err(DataBrokersError::new(ErrorCode::StoreFailed)),
    }
}

async fn store_call_raw<T: Send + 'static>(
    store: &Arc<dyn SecretStore>,
    f: impl FnOnce(&dyn SecretStore) -> Result<T, StoreError> + Send + 'static,
) -> Result<Result<T, StoreError>, DataBrokersError> {
    let store = Arc::clone(store);
    tokio::task::spawn_blocking(move || f(&*store))
        .await
        .map_err(|_| DataBrokersError::new(ErrorCode::StoreFailed))
}

pub(crate) async fn set_key_with(
    state: &DataBrokersState,
    key: &str,
) -> Result<(), DataBrokersError> {
    let key = key.trim();
    if key.is_empty()
        || key.chars().count() > MAX_KEY_CHARS
        || key.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(invalid_key());
    }
    let bytes = key.as_bytes().to_vec();
    store_call(&state.store, move |s| s.set(TAVILY_KEY_ENTRY, &bytes)).await
}

pub(crate) async fn clear_key_with(state: &DataBrokersState) -> Result<(), DataBrokersError> {
    store_call(&state.store, |s| s.delete(TAVILY_KEY_ENTRY)).await
}

// ------------------------------------------------------------------ search

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TavilyHit {
    pub url: String,
    pub title: String,
    pub content: String,
    pub raw_content: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TavilySearchResult {
    pub results: Vec<TavilyHit>,
    /// Results dropped for a URL that is not http(s) or is too long, or a malformed entry.
    pub dropped: u32,
    /// True when any text field was cut to its limit.
    pub truncated: bool,
}

/// A lower-case host, same rule as the core `HOST_RE` (labels of `[a-z0-9-]`, no leading or
/// trailing hyphen) plus the DNS length limits.
fn valid_host(host: &str) -> bool {
    if host.is_empty() || host.len() > 253 {
        return false;
    }
    host.split('.').all(|label| {
        let b = label.as_bytes();
        !b.is_empty()
            && b.len() <= 63
            && b.iter()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
            && b[0] != b'-'
            && b[b.len() - 1] != b'-'
    })
}

fn invalid_request() -> DataBrokersError {
    DataBrokersError::new(ErrorCode::InvalidRequest)
}

fn cut(text: &str, max: usize, truncated: &mut bool) -> String {
    if text.chars().count() <= max {
        text.to_string()
    } else {
        *truncated = true;
        text.chars().take(max).collect()
    }
}

fn parse_results(body: &str) -> Result<TavilySearchResult, DataBrokersError> {
    let rejected = || DataBrokersError::new(ErrorCode::Rejected);
    let value: Value = serde_json::from_str(body).map_err(|_| rejected())?;
    let items = value
        .get("results")
        .and_then(Value::as_array)
        .ok_or_else(rejected)?;
    let mut out = TavilySearchResult {
        results: Vec::new(),
        dropped: 0,
        truncated: false,
    };
    let mut kept_bytes = 0usize;
    for item in items {
        let url = item
            .get("url")
            .and_then(Value::as_str)
            .filter(|u| u.chars().count() <= MAX_URL_CHARS)
            .filter(|u| {
                Url::parse(u)
                    .map(|p| matches!(p.scheme(), "http" | "https"))
                    .unwrap_or(false)
            });
        let Some(url) = url else {
            out.dropped += 1;
            continue;
        };
        let text = |key: &str| item.get(key).and_then(Value::as_str).unwrap_or("");
        let raw = item.get("raw_content").and_then(Value::as_str);
        let mut cut_any = false;
        let hit = TavilyHit {
            url: url.to_string(),
            title: cut(text("title"), MAX_TITLE_CHARS, &mut cut_any),
            content: cut(text("content"), MAX_CONTENT_CHARS, &mut cut_any),
            raw_content: raw.map(|r| cut(r, MAX_RAW_CHARS, &mut cut_any)),
        };
        out.truncated |= cut_any;
        kept_bytes += hit.url.len()
            + hit.title.len()
            + hit.content.len()
            + hit.raw_content.as_ref().map_or(0, String::len);
        if kept_bytes > MAX_BODY_BYTES {
            return Err(DataBrokersError::new(ErrorCode::TooLarge));
        }
        out.results.push(hit);
    }
    Ok(out)
}

pub(crate) async fn search_with(
    state: &DataBrokersState,
    query: &str,
    include_domains: &[String],
    max_results: u32,
) -> Result<TavilySearchResult, DataBrokersError> {
    // Validate everything before the key is read or a request is made.
    let query_len = query.chars().count();
    if query_len == 0
        || query_len > MAX_QUERY_CHARS
        || include_domains.len() > MAX_DOMAINS
        || !include_domains.iter().all(|d| valid_host(d))
        || !(1..=MAX_RESULTS).contains(&max_results)
    {
        return Err(invalid_request());
    }
    let key = read_key(&state.store)
        .await?
        .ok_or_else(|| DataBrokersError::new(ErrorCode::NoKey))?;
    let mut body = json!({
        "query": query,
        "max_results": max_results,
        "search_depth": "basic",
        "include_answer": false,
        "include_raw_content": true,
    });
    if !include_domains.is_empty() {
        body["include_domains"] = json!(include_domains);
    }
    let reply = state
        .transport
        .post(TavilyPost {
            url: TAVILY_URL.to_string(),
            bearer: key,
            body: body.to_string(),
        })
        .await
        .map_err(|e| {
            DataBrokersError::new(match e {
                NetError::Offline => ErrorCode::Offline,
                NetError::TooLarge => ErrorCode::TooLarge,
                NetError::Failed => ErrorCode::Rejected,
            })
        })?;
    match reply.status {
        200..=299 => parse_results(&reply.body),
        401 | 403 => Err(invalid_key()),
        429 | 432 | 433 => Err(DataBrokersError::new(ErrorCode::Quota)),
        // 434: Tavily's flex-tier capacity is out; retry later.
        434 | 500..=599 => Err(DataBrokersError::new(ErrorCode::Busy)),
        _ => Err(DataBrokersError::new(ErrorCode::Rejected)),
    }
}

/// One GET of the fixed catalog URL; returns the body text only. Errors are codes, never the
/// transport's text or the body.
pub(crate) async fn fetch_catalog_with(
    state: &DataBrokersState,
) -> Result<String, DataBrokersError> {
    let reply = state
        .transport
        .get(CATALOG_URL.to_string(), MAX_CATALOG_BYTES)
        .await
        .map_err(|e| {
            DataBrokersError::new(match e {
                NetError::Offline => ErrorCode::Offline,
                NetError::TooLarge => ErrorCode::TooLarge,
                NetError::Failed => ErrorCode::Rejected,
            })
        })?;
    match reply.status {
        200..=299 => Ok(reply.body),
        500..=599 => Err(DataBrokersError::new(ErrorCode::Busy)),
        _ => Err(DataBrokersError::new(ErrorCode::Rejected)),
    }
}

// ------------------------------------------------------------------ export reader

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ExportFile {
    pub path: String,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ExportSkipped {
    pub path: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ExportRead {
    pub files: Vec<ExportFile>,
    pub skipped: Vec<ExportSkipped>,
}

fn allowed_extension(name: &str) -> bool {
    Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| matches!(e.to_ascii_lowercase().as_str(), "yaml" | "yml" | "json"))
}

fn skip(out: &mut ExportRead, rel: String, reason: &str) {
    out.skipped.push(ExportSkipped {
        path: rel,
        reason: reason.to_string(),
    });
}

/// Opens a file for reading without following a final symlink (Unix: `O_NOFOLLOW`, so a
/// link swapped in after the metadata check fails to open). Elsewhere a plain open; the
/// caller's `symlink_metadata` check applies.
fn open_no_follow(path: &Path) -> std::io::Result<fs::File> {
    let mut opts = fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    opts.open(path)
}

/// Reads one file through an `O_NOFOLLOW` handle and re-checks the opened handle's metadata.
fn read_file_checked(path: &Path, out: &mut ExportRead, rel: String) {
    let file = match open_no_follow(path) {
        Ok(f) => f,
        Err(e) => {
            // ELOOP: the name is a symlink (or became one since the check).
            #[cfg(unix)]
            let link = e.raw_os_error() == Some(libc::ELOOP);
            #[cfg(not(unix))]
            let link = false;
            skip(out, rel, if link { "symlink" } else { "unreadable" });
            return;
        }
    };
    match file.metadata() {
        Ok(m) if m.is_file() && m.len() <= MAX_EXPORT_FILE_BYTES => {}
        Ok(m) if m.is_file() => return skip(out, rel, "too_large"),
        Ok(_) => return skip(out, rel, "not_a_file"),
        Err(_) => return skip(out, rel, "unreadable"),
    }
    let mut buf = Vec::new();
    if file
        .take(MAX_EXPORT_FILE_BYTES + 1)
        .read_to_end(&mut buf)
        .is_err()
    {
        skip(out, rel, "unreadable");
    } else if buf.len() as u64 > MAX_EXPORT_FILE_BYTES {
        skip(out, rel, "too_large");
    } else {
        match String::from_utf8(buf) {
            Ok(text) => out.files.push(ExportFile { path: rel, text }),
            Err(_) => skip(out, rel, "not_text"),
        }
    }
}

/// Reads the files of one folder level; `prefix` is "" or "settings/". Directories found
/// here are skipped (`too_deep`); at the top level the three known subfolders are returned
/// for the caller to read. Every file past the file limit is listed as `file_limit`; a name
/// that is not UTF-8 is listed (lossy) as `non_utf8_name` and not read.
fn read_level(dir: &Path, prefix: &str, out: &mut ExportRead) {
    let Ok(rd) = fs::read_dir(dir) else {
        skip(out, prefix.trim_end_matches('/').to_string(), "unreadable");
        return;
    };
    let mut names: Vec<std::ffi::OsString> =
        rd.filter_map(|e| e.ok()).map(|e| e.file_name()).collect();
    names.sort();
    for os_name in names {
        let Some(name) = os_name.to_str().map(str::to_string) else {
            let lossy = os_name.to_string_lossy();
            skip(out, format!("{prefix}{lossy}"), "non_utf8_name");
            continue;
        };
        let rel = format!("{prefix}{name}");
        let path = dir.join(&os_name);
        let Ok(meta) = fs::symlink_metadata(&path) else {
            skip(out, rel, "unreadable");
            continue;
        };
        let ft = meta.file_type();
        if ft.is_symlink() {
            skip(out, rel, "symlink");
        } else if ft.is_dir() {
            // Known subfolders are handled by the caller; any other folder is not read.
            if prefix.is_empty() && EXPORT_SUBFOLDERS.contains(&name.as_str()) {
                continue;
            }
            skip(out, rel, "too_deep");
        } else if !ft.is_file() {
            skip(out, rel, "not_a_file");
        } else if !allowed_extension(&name) {
            skip(out, rel, "other_type");
        } else if meta.len() > MAX_EXPORT_FILE_BYTES {
            skip(out, rel, "too_large");
        } else if out.files.len() >= MAX_EXPORT_FILES {
            skip(out, rel, "file_limit");
        } else {
            read_file_checked(&path, out, rel);
        }
    }
}

/// Reads a source-export folder. Read-only; the folder must exist and be a directory.
pub(crate) fn read_export_dir(dir: &str) -> Result<ExportRead, DataBrokersError> {
    let root: PathBuf = fs::canonicalize(dir).map_err(|_| invalid_request())?;
    if !root.is_dir() {
        return Err(invalid_request());
    }
    let mut out = ExportRead {
        files: Vec::new(),
        skipped: Vec::new(),
    };
    read_level(&root, "", &mut out);
    for sub in EXPORT_SUBFOLDERS {
        let path = root.join(sub);
        match fs::symlink_metadata(&path) {
            // A symlinked subfolder was already reported (and not entered) by the top level.
            Ok(m) if m.file_type().is_dir() => read_level(&path, &format!("{sub}/"), &mut out),
            _ => {}
        }
    }
    Ok(out)
}

// ------------------------------------------------------------------ commands

#[tauri::command]
pub async fn data_brokers_tavily_key_status(
    state: State<'_, DataBrokersState>,
) -> Result<KeyStatus, DataBrokersError> {
    key_status_with(&state).await
}

#[tauri::command]
pub async fn data_brokers_tavily_set_key(
    state: State<'_, DataBrokersState>,
    key: String,
) -> Result<(), DataBrokersError> {
    set_key_with(&state, &key).await
}

#[tauri::command]
pub async fn data_brokers_tavily_clear_key(
    state: State<'_, DataBrokersState>,
) -> Result<(), DataBrokersError> {
    clear_key_with(&state).await
}

#[tauri::command]
pub async fn data_brokers_tavily_search(
    state: State<'_, DataBrokersState>,
    query: String,
    include_domains: Vec<String>,
    max_results: u32,
) -> Result<TavilySearchResult, DataBrokersError> {
    search_with(&state, &query, &include_domains, max_results).await
}

#[tauri::command]
pub async fn data_brokers_fetch_catalog(
    state: State<'_, DataBrokersState>,
) -> Result<String, DataBrokersError> {
    fetch_catalog_with(&state).await
}

#[tauri::command]
pub async fn data_brokers_read_export(dir: String) -> Result<ExportRead, DataBrokersError> {
    tokio::task::spawn_blocking(move || read_export_dir(&dir))
        .await
        .map_err(|_| DataBrokersError::new(ErrorCode::Rejected))?
}

// ------------------------------------------------------------------ tests

#[cfg(test)]
mod tests {
    use super::*;
    use crate::outlook_store::testing::MemoryStore;
    use std::sync::Mutex;

    const KEY: &str = "tvly-fixture-key-0001";

    struct Sent {
        url: String,
        bearer: String,
        body: Value,
    }

    struct FakeTransport {
        gets: Mutex<Vec<(String, usize)>>,
        sent: Mutex<Vec<Sent>>,
        answer: Mutex<Result<TavilyReply, NetError>>,
    }

    impl FakeTransport {
        fn new(answer: Result<TavilyReply, NetError>) -> Arc<Self> {
            Arc::new(Self {
                gets: Mutex::new(Vec::new()),
                sent: Mutex::new(Vec::new()),
                answer: Mutex::new(answer),
            })
        }
        fn count(&self) -> usize {
            self.sent.lock().unwrap().len()
        }
    }

    impl TavilyTransport for FakeTransport {
        fn post(&self, req: TavilyPost) -> BoxFuture<'_, Result<TavilyReply, NetError>> {
            self.sent.lock().unwrap().push(Sent {
                url: req.url,
                bearer: req.bearer,
                body: serde_json::from_str(&req.body).unwrap(),
            });
            let answer = self.answer.lock().unwrap().clone();
            Box::pin(async move { answer })
        }
        fn get(
            &self,
            url: String,
            max_bytes: usize,
        ) -> BoxFuture<'_, Result<TavilyReply, NetError>> {
            self.gets.lock().unwrap().push((url, max_bytes));
            let answer = self.answer.lock().unwrap().clone();
            Box::pin(async move { answer })
        }
    }

    fn reply(status: u16, body: &str) -> Result<TavilyReply, NetError> {
        Ok(TavilyReply {
            status,
            body: body.to_string(),
        })
    }

    fn state_with(
        answer: Result<TavilyReply, NetError>,
        key: Option<&str>,
    ) -> (DataBrokersState, Arc<FakeTransport>, Arc<MemoryStore>) {
        let transport = FakeTransport::new(answer);
        let store = Arc::new(MemoryStore::default());
        if let Some(k) = key {
            store
                .map
                .lock()
                .unwrap()
                .insert(TAVILY_KEY_ENTRY.to_string(), k.as_bytes().to_vec());
        }
        let state = DataBrokersState::with(transport.clone(), store.clone());
        (state, transport, store)
    }

    fn domains(d: &[&str]) -> Vec<String> {
        d.iter().map(|s| s.to_string()).collect()
    }

    const OK_BODY: &str = r#"{"results":[{"url":"https://people.test/a","title":"A","content":"c","raw_content":"page"}]}"#;

    #[tokio::test]
    async fn one_post_to_the_tavily_host_with_the_exact_body() {
        let (state, transport, _) = state_with(reply(200, OK_BODY), Some(KEY));
        let out = search_with(&state, "Sample Person Town", &domains(&["people.test"]), 5)
            .await
            .unwrap();
        assert_eq!(out.results.len(), 1);
        assert_eq!(out.results[0].raw_content.as_deref(), Some("page"));
        assert_eq!(out.dropped, 0);
        assert!(!out.truncated);
        let sent = transport.sent.lock().unwrap();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].url, "https://api.tavily.com/search");
        assert_eq!(sent[0].bearer, KEY);
        assert_eq!(
            sent[0].body,
            json!({
                "query": "Sample Person Town",
                "max_results": 5,
                "search_depth": "basic",
                "include_answer": false,
                "include_raw_content": true,
                "include_domains": ["people.test"],
            })
        );
    }

    #[tokio::test]
    async fn include_domains_is_left_out_when_empty() {
        let (state, transport, _) = state_with(reply(200, OK_BODY), Some(KEY));
        search_with(&state, "q", &[], 3).await.unwrap();
        let sent = transport.sent.lock().unwrap();
        assert!(sent[0].body.get("include_domains").is_none());
    }

    #[tokio::test]
    async fn no_key_means_no_request() {
        let (state, transport, _) = state_with(reply(200, OK_BODY), None);
        let err = search_with(&state, "q", &[], 3).await.unwrap_err();
        assert_eq!(err.code, ErrorCode::NoKey);
        assert_eq!(transport.count(), 0);
    }

    #[tokio::test]
    async fn no_password_store_is_store_failed_without_a_request() {
        let transport = FakeTransport::new(reply(200, OK_BODY));
        let state = DataBrokersState::with(transport.clone(), Arc::new(MemoryStore::unavailable()));
        let err = search_with(&state, "q", &[], 3).await.unwrap_err();
        assert_eq!(err.code, ErrorCode::StoreFailed);
        assert_eq!(transport.count(), 0);
        let err = set_key_with(&state, KEY).await.unwrap_err();
        assert_eq!(err.code, ErrorCode::StoreFailed);
        assert!(!key_status_with(&state).await.unwrap().stored);
    }

    #[tokio::test]
    async fn invalid_input_means_no_request() {
        let (state, transport, _) = state_with(reply(200, OK_BODY), Some(KEY));
        let long_query = "q".repeat(401);
        let many: Vec<String> = (0..21).map(|i| format!("h{i}.test")).collect();
        let cases: Vec<(&str, Vec<String>, u32)> = vec![
            ("", vec![], 5),
            (long_query.as_str(), vec![], 5),
            ("q", vec![], 0),
            ("q", vec![], 21),
            ("q", many, 5),
            ("q", domains(&["Upper.test"]), 5),
            ("q", domains(&["a b.test"]), 5),
            ("q", domains(&["-bad.test"]), 5),
            ("q", domains(&["bad-.test"]), 5),
            ("q", domains(&["a..test"]), 5),
            ("q", domains(&["https://a.test"]), 5),
            ("q", domains(&[""]), 5),
        ];
        for (q, d, n) in cases {
            let err = search_with(&state, q, &d, n).await.unwrap_err();
            assert_eq!(err.code, ErrorCode::InvalidRequest, "query {q:?} {d:?} {n}");
        }
        assert_eq!(transport.count(), 0);
        // Edge values that are valid.
        search_with(&state, &"q".repeat(400), &domains(&["a-b.c1.test"]), 20)
            .await
            .unwrap();
        assert_eq!(transport.count(), 1);
    }

    #[tokio::test]
    async fn fetch_catalog_makes_one_get_to_the_fixed_url_with_the_cap() {
        let (state, transport, _) = state_with(reply(200, "{\"brokers\":{}}"), None);
        let body = fetch_catalog_with(&state).await.unwrap();
        assert_eq!(body, "{\"brokers\":{}}");
        let gets = transport.gets.lock().unwrap();
        assert_eq!(gets.len(), 1);
        assert_eq!(gets[0].0, CATALOG_URL);
        assert!(CATALOG_URL.starts_with("https://"));
        assert_eq!(gets[0].1, 4 * 1024 * 1024);
        // GET only: no POST was made.
        assert_eq!(transport.count(), 0);
    }

    #[tokio::test]
    async fn fetch_catalog_maps_failures_to_codes_without_text() {
        let secret = "SECRET-BODY-TEXT";
        let cases: Vec<(Result<TavilyReply, NetError>, ErrorCode)> = vec![
            (reply(404, secret), ErrorCode::Rejected),
            (reply(302, secret), ErrorCode::Rejected),
            (reply(403, secret), ErrorCode::Rejected),
            (reply(429, secret), ErrorCode::Rejected),
            (reply(503, secret), ErrorCode::Busy),
            (Err(NetError::Offline), ErrorCode::Offline),
            (Err(NetError::TooLarge), ErrorCode::TooLarge),
            (Err(NetError::Failed), ErrorCode::Rejected),
        ];
        for (answer, code) in cases {
            let (state, transport, _) = state_with(answer.clone(), None);
            let err = fetch_catalog_with(&state).await.unwrap_err();
            assert_eq!(err.code, code, "answer {answer:?}");
            assert!(!err.message.contains(secret));
            assert_eq!(transport.gets.lock().unwrap().len(), 1);
        }
    }

    #[test]
    fn the_catalog_url_matches_the_core_constant() {
        let core = include_str!("../../src/core/privacy/data-broker-catalog-refresh.ts");
        assert!(core.contains("export const CATALOG_SOURCE_URL"));
        assert!(core.contains(&format!("\"{CATALOG_URL}\"")));
    }

    #[tokio::test]
    async fn statuses_and_transport_failures_map_to_their_codes() {
        let cases: Vec<(Result<TavilyReply, NetError>, ErrorCode)> = vec![
            (reply(302, OK_BODY), ErrorCode::Rejected),
            (reply(307, OK_BODY), ErrorCode::Rejected),
            (reply(401, ""), ErrorCode::InvalidKey),
            (reply(403, ""), ErrorCode::InvalidKey),
            (reply(429, ""), ErrorCode::Quota),
            (reply(432, ""), ErrorCode::Quota),
            (reply(433, ""), ErrorCode::Quota),
            (reply(500, ""), ErrorCode::Busy),
            (reply(503, ""), ErrorCode::Busy),
            (reply(404, ""), ErrorCode::Rejected),
            (reply(200, "not json"), ErrorCode::Rejected),
            (reply(200, r#"{"answer":"x"}"#), ErrorCode::Rejected),
            (reply(200, r#"{"results":"x"}"#), ErrorCode::Rejected),
            (Err(NetError::Offline), ErrorCode::Offline),
            (Err(NetError::TooLarge), ErrorCode::TooLarge),
            (Err(NetError::Failed), ErrorCode::Rejected),
        ];
        for (answer, code) in cases {
            let (state, transport, _) = state_with(answer.clone(), Some(KEY));
            let err = search_with(&state, "q", &[], 3).await.unwrap_err();
            assert_eq!(err.code, code, "answer {answer:?}");
            assert_eq!(transport.count(), 1);
        }
    }

    #[tokio::test]
    async fn the_key_never_appears_in_any_error() {
        let answers = vec![
            reply(401, KEY),
            reply(200, KEY),
            reply(500, KEY),
            Err(NetError::Offline),
        ];
        for answer in answers {
            let (state, _, _) = state_with(answer, Some(KEY));
            let err = search_with(&state, "q", &[], 3).await.unwrap_err();
            let shown = format!("{err} {err:?} {}", serde_json::to_string(&err).unwrap());
            assert!(!shown.contains(KEY));
        }
        let (state, _, _) = state_with(reply(200, OK_BODY), None);
        let bad = format!("{KEY} with space");
        let err = set_key_with(&state, &bad).await.unwrap_err();
        let shown = format!("{err} {err:?}");
        assert!(!shown.contains("tvly-fixture"));
        // The status never carries it either.
        set_key_with(&state, KEY).await.unwrap();
        let status = key_status_with(&state).await.unwrap();
        assert!(!format!("{status:?}").contains(KEY));
        assert!(status.stored);
    }

    #[tokio::test]
    async fn results_are_filtered_and_capped() {
        let long = |n: usize| "x".repeat(n);
        let body = json!({"results": [
            {"url": "ftp://files.test/a", "title": "t", "content": "c"},
            {"url": "javascript:alert(1)", "title": "t", "content": "c"},
            {"title": "no url"},
            {"url": format!("https://people.test/{}", long(2040)), "title": "t"},
            "not an object",
            {"url": "http://ok.test/1", "title": long(400), "content": long(2500), "raw_content": long(25000)},
            {"url": "https://ok.test/2", "title": "t", "content": "c", "raw_content": null},
            {"url": "https://ok.test/3"},
        ]})
        .to_string();
        let (state, _, _) = state_with(reply(200, &body), Some(KEY));
        let out = search_with(&state, "q", &[], 10).await.unwrap();
        assert_eq!(out.dropped, 5);
        assert!(out.truncated);
        assert_eq!(out.results.len(), 3);
        let first = &out.results[0];
        assert_eq!(first.title.chars().count(), 300);
        assert_eq!(first.content.chars().count(), 2000);
        assert_eq!(first.raw_content.as_ref().unwrap().chars().count(), 20_000);
        assert!(out.results[1].raw_content.is_none());
        assert_eq!(out.results[2].title, "");
        assert_eq!(out.results[2].content, "");
        // Not truncated when nothing was cut.
        let (state, _, _) = state_with(reply(200, OK_BODY), Some(KEY));
        assert!(!search_with(&state, "q", &[], 1).await.unwrap().truncated);
    }

    #[tokio::test]
    async fn key_commands_validate_store_and_clear() {
        let (state, transport, store) = state_with(reply(200, OK_BODY), None);
        assert!(!key_status_with(&state).await.unwrap().stored);
        let long = "k".repeat(201);
        for bad in ["", "   ", "a b", "a\tb", "a\nb", "a\u{7}b", long.as_str()] {
            let err = set_key_with(&state, bad).await.unwrap_err();
            assert_eq!(err.code, ErrorCode::InvalidKey, "{bad:?}");
        }
        assert!(store.keys().is_empty());
        set_key_with(&state, &format!("  {KEY}\n")).await.unwrap();
        assert_eq!(store.keys(), vec![TAVILY_KEY_ENTRY.to_string()]);
        assert_eq!(
            store.map.lock().unwrap().get(TAVILY_KEY_ENTRY).unwrap(),
            KEY.as_bytes()
        );
        set_key_with(&state, &"k".repeat(200)).await.unwrap();
        assert!(key_status_with(&state).await.unwrap().stored);
        clear_key_with(&state).await.unwrap();
        assert!(!key_status_with(&state).await.unwrap().stored);
        clear_key_with(&state).await.unwrap();
        assert_eq!(transport.count(), 0);
    }

    // ---- export reader

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(tag: &str) -> Self {
            let p = std::env::temp_dir().join(format!(
                "fin-app-data-brokers-{tag}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            fs::create_dir_all(&p).unwrap();
            Self(p)
        }
        fn write(&self, rel: &str, bytes: &[u8]) {
            let p = self.0.join(rel);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, bytes).unwrap();
        }
        fn path(&self) -> &str {
            self.0.to_str().unwrap()
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn reasons(r: &ExportRead) -> Vec<(String, String)> {
        let mut v: Vec<_> = r
            .skipped
            .iter()
            .map(|s| (s.path.clone(), s.reason.clone()))
            .collect();
        v.sort();
        v
    }

    #[test]
    fn export_reader_reads_allowed_files_and_skips_the_rest_with_reasons() {
        let d = TempDir::new("export");
        d.write("config.yaml", b"a: 1");
        d.write("other.yml", b"b: 2");
        d.write("data.JSON", b"{}");
        d.write("notes.txt", b"nope");
        d.write("settings/s.yaml", b"s: 1");
        d.write("requests/r.json", b"[]");
        d.write("sightings/x.yml", b"x: 1");
        d.write("settings/deeper/y.yaml", b"y: 1");
        d.write("elsewhere/z.yaml", b"z: 1");
        d.write("requests/bad.yaml", &[0xff, 0xfe, 0x00]);
        d.write("requests/readme.md", b"nope");
        let out = read_export_dir(d.path()).unwrap();
        let mut paths: Vec<_> = out.files.iter().map(|f| f.path.as_str()).collect();
        paths.sort();
        assert_eq!(
            paths,
            vec![
                "config.yaml",
                "data.JSON",
                "other.yml",
                "requests/r.json",
                "settings/s.yaml",
                "sightings/x.yml"
            ]
        );
        assert_eq!(
            out.files
                .iter()
                .find(|f| f.path == "config.yaml")
                .unwrap()
                .text,
            "a: 1"
        );
        assert_eq!(
            reasons(&out),
            vec![
                ("elsewhere".to_string(), "too_deep".to_string()),
                ("notes.txt".to_string(), "other_type".to_string()),
                ("requests/bad.yaml".to_string(), "not_text".to_string()),
                ("requests/readme.md".to_string(), "other_type".to_string()),
                ("settings/deeper".to_string(), "too_deep".to_string()),
            ]
        );
    }

    #[test]
    fn export_reader_skips_oversize_files_and_stops_at_fifty() {
        let d = TempDir::new("limits");
        d.write("big.yaml", &vec![b'a'; 2 * 1024 * 1024 + 1]);
        d.write("edge.yaml", &vec![b'a'; 2 * 1024 * 1024]);
        for i in 0..60 {
            d.write(&format!("requests/r{i:02}.json"), b"{}");
        }
        let out = read_export_dir(d.path()).unwrap();
        assert_eq!(out.files.len(), 50);
        assert!(out.files.iter().any(|f| f.path == "edge.yaml"));
        assert!(out
            .skipped
            .iter()
            .any(|s| s.path == "big.yaml" && s.reason == "too_large"));
        // 61 readable-sized candidates (edge + 60), 50 kept: every one past the cap is listed.
        let limit: Vec<_> = out
            .skipped
            .iter()
            .filter(|s| s.reason == "file_limit")
            .collect();
        assert_eq!(limit.len(), 11);
        assert_eq!(out.files.len() + limit.len(), 61);
    }

    #[cfg(unix)]
    #[test]
    fn export_reader_reports_non_utf8_names_instead_of_dropping_them() {
        use std::os::unix::ffi::OsStrExt;
        let d = TempDir::new("nonutf8");
        d.write("ok.yaml", b"a: 1");
        let bad = std::ffi::OsStr::from_bytes(b"bad-\xff\xfe.yaml");
        fs::write(d.0.join(bad), b"b: 2").unwrap();
        let out = read_export_dir(d.path()).unwrap();
        assert_eq!(out.files.len(), 1);
        assert_eq!(out.files[0].path, "ok.yaml");
        assert_eq!(out.skipped.len(), 1);
        assert_eq!(out.skipped[0].reason, "non_utf8_name");
        assert!(out.skipped[0].path.starts_with("bad-"));
    }

    #[cfg(unix)]
    #[test]
    fn export_reader_opens_with_no_follow_so_a_swapped_in_link_is_not_read() {
        let d = TempDir::new("nofollow");
        let outside = TempDir::new("nofollow-out");
        outside.write("secret.yaml", b"secret: 1");
        d.write("real.yaml", b"r: 1");
        std::os::unix::fs::symlink(outside.0.join("secret.yaml"), d.0.join("swap.yaml")).unwrap();
        // The open itself refuses the link (the check/open race window is closed).
        let err = open_no_follow(&d.0.join("swap.yaml")).unwrap_err();
        assert_eq!(err.raw_os_error(), Some(libc::ELOOP));
        assert!(open_no_follow(&d.0.join("real.yaml")).is_ok());
        // Direct read of a path that is a link after the metadata check: skipped, never read.
        let mut out = ExportRead {
            files: Vec::new(),
            skipped: Vec::new(),
        };
        read_file_checked(&d.0.join("swap.yaml"), &mut out, "swap.yaml".to_string());
        assert!(out.files.is_empty());
        assert_eq!(
            reasons(&out),
            vec![("swap.yaml".to_string(), "symlink".to_string())]
        );
        // A non-regular file behind the handle is refused by the handle's metadata.
        let mut out = ExportRead {
            files: Vec::new(),
            skipped: Vec::new(),
        };
        read_file_checked(&d.0, &mut out, "dir".to_string());
        assert_eq!(
            reasons(&out),
            vec![("dir".to_string(), "not_a_file".to_string())]
        );
    }

    // ---- production transport limits, against a local stub (no network)

    use std::io::Write as _;
    use std::net::TcpListener;

    /// One-connection local server: reads the request head, then runs `respond` on the socket.
    fn stub(
        respond: impl FnOnce(&mut std::net::TcpStream) + Send + 'static,
    ) -> (String, TcpListener) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/x", listener.local_addr().unwrap());
        let l2 = listener.try_clone().unwrap();
        std::thread::spawn(move || {
            if let Ok((mut sock, _)) = l2.accept() {
                let mut head = Vec::new();
                let mut b = [0u8; 1];
                while !head.ends_with(b"\r\n\r\n") && sock.read(&mut b).unwrap_or(0) == 1 {
                    head.push(b[0]);
                }
                respond(&mut sock);
            }
        });
        (url, listener)
    }

    #[tokio::test]
    async fn transport_does_not_follow_redirects() {
        let (target, target_listener) = stub(|_| {});
        target_listener.set_nonblocking(true).unwrap();
        let location = target.clone();
        let (url, _l) = stub(move |s| {
            let _ = write!(
                s,
                "HTTP/1.1 302 Found\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
        });
        let t = ReqwestTransport::build(false, Duration::from_secs(5));
        let reply = t.get(url, 1024).await.unwrap();
        assert_eq!(reply.status, 302);
        std::thread::sleep(Duration::from_millis(100));
        // Nobody connected to the redirect target.
        assert!(target_listener.accept().is_err());
    }

    #[tokio::test]
    async fn transport_enforces_the_body_cap_with_and_without_a_length() {
        let t = ReqwestTransport::build(false, Duration::from_secs(5));
        let (url, _l) = stub(|s| {
            let _ = write!(
                s,
                "HTTP/1.1 200 OK\r\nContent-Length: 100\r\nConnection: close\r\n\r\n{}",
                "a".repeat(100)
            );
        });
        assert_eq!(t.get(url, 50).await.unwrap_err(), NetError::TooLarge);
        // No Content-Length: the streamed total is counted.
        let (url, _l) = stub(|s| {
            let _ = write!(
                s,
                "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{}",
                "a".repeat(100)
            );
        });
        assert_eq!(t.get(url, 50).await.unwrap_err(), NetError::TooLarge);
        // Within the cap it is returned whole.
        let (url, _l) = stub(|s| {
            let _ = write!(
                s,
                "HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello"
            );
        });
        let ok = t.get(url, 50).await.unwrap();
        assert_eq!((ok.status, ok.body.as_str()), (200, "hello"));
    }

    fn post_to(url: String) -> TavilyPost {
        TavilyPost {
            url,
            bearer: "test-key".to_string(),
            // Empty: the stub reads only the request head, and unread body bytes would reset the
            // connection when it closes.
            body: String::new(),
        }
    }

    #[tokio::test]
    async fn post_reads_a_raw_body_over_the_parsed_cap_whole_and_refuses_one_over_the_raw_ceiling()
    {
        let t = ReqwestTransport::build(false, Duration::from_secs(10));
        // 20 results of 120 000 characters of raw page text: about 2.3 MiB, over MAX_BODY_BYTES
        // but well under the raw ceiling, so the whole body must come back.
        let big = "x".repeat(20 * 120_000);
        assert!(big.len() > MAX_BODY_BYTES && big.len() < MAX_RAW_BODY_BYTES);
        let expected = big.clone();
        let (url, _l) = stub(move |s| {
            let _ = write!(
                s,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                big.len()
            );
            let _ = s.write_all(big.as_bytes());
        });
        let reply = t.post(post_to(url)).await.unwrap();
        assert_eq!(reply.status, 200);
        assert_eq!(reply.body.len(), expected.len());
        assert_eq!(reply.body, expected);
        // A declared length over the raw ceiling is refused before any body is read.
        let (url, _l) = stub(|s| {
            let _ = write!(
                s,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                MAX_RAW_BODY_BYTES + 1
            );
        });
        assert_eq!(t.post(post_to(url)).await.unwrap_err(), NetError::TooLarge);
    }

    #[tokio::test]
    async fn transport_times_out_and_maps_a_mid_body_drop_to_a_network_error() {
        let t = ReqwestTransport::build(false, Duration::from_millis(300));
        let (url, _l) = stub(|_s| std::thread::sleep(Duration::from_millis(1500)));
        let started = std::time::Instant::now();
        assert_eq!(t.get(url, 1024).await.unwrap_err(), NetError::Offline);
        assert!(started.elapsed() < Duration::from_millis(1200));
        // Declared 1000 bytes, only 10 sent, then the connection closes.
        let t = ReqwestTransport::build(false, Duration::from_secs(5));
        let (url, _l) = stub(|s| {
            let _ = write!(
                s,
                "HTTP/1.1 200 OK\r\nContent-Length: 1000\r\nConnection: close\r\n\r\n0123456789"
            );
        });
        assert_eq!(t.get(url, 4096).await.unwrap_err(), NetError::Offline);
    }

    #[tokio::test]
    async fn production_transport_refuses_plain_http() {
        let (url, _l) = stub(|_| {});
        let t = ReqwestTransport::new();
        assert!(t.get(url, 1024).await.is_err());
    }

    #[tokio::test]
    async fn the_size_cap_counts_the_kept_text_not_the_raw_body() {
        // 20 pages of 120k chars: raw body ~2.4 MB (over the old 2 MB cap), kept text ~400 KB.
        let page = "p".repeat(120_000);
        let items: Vec<Value> = (0..20)
            .map(|i| json!({"url": format!("https://people.test/{i}"), "title": "t", "content": "c", "raw_content": page}))
            .collect();
        let body = json!({ "results": items }).to_string();
        assert!(body.len() > 2 * 1024 * 1024);
        let (state, _, _) = state_with(reply(200, &body), Some(KEY));
        let out = search_with(&state, "q", &[], 20).await.unwrap();
        assert_eq!(out.results.len(), 20);
        assert!(out.truncated);
        assert_eq!(out.results[0].raw_content.as_ref().unwrap().len(), 20_000);
    }

    #[tokio::test]
    async fn status_434_is_busy() {
        let (state, _, _) = state_with(reply(434, ""), Some(KEY));
        let err = search_with(&state, "q", &[], 3).await.unwrap_err();
        assert_eq!(err.code, ErrorCode::Busy);
    }

    #[cfg(unix)]
    #[test]
    fn export_reader_never_follows_a_symlink() {
        let d = TempDir::new("links");
        let outside = TempDir::new("outside");
        outside.write("secret.yaml", b"secret: 1");
        outside.write("sub/in.yaml", b"in: 1");
        d.write("real.yaml", b"r: 1");
        std::os::unix::fs::symlink(outside.0.join("secret.yaml"), d.0.join("link.yaml")).unwrap();
        std::os::unix::fs::symlink(outside.0.join("sub"), d.0.join("settings")).unwrap();
        let out = read_export_dir(d.path()).unwrap();
        let paths: Vec<_> = out.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, vec!["real.yaml"]);
        assert_eq!(
            reasons(&out),
            vec![
                ("link.yaml".to_string(), "symlink".to_string()),
                ("settings".to_string(), "symlink".to_string()),
            ]
        );
        // A folder given as a symlink to a directory is canonicalized, not refused.
        let link_root = TempDir::new("linkroot");
        let via = link_root.0.join("via");
        std::os::unix::fs::symlink(&d.0, &via).unwrap();
        assert_eq!(
            read_export_dir(via.to_str().unwrap()).unwrap().files.len(),
            1
        );
    }

    #[test]
    fn export_reader_needs_an_existing_directory_and_writes_nothing() {
        let d = TempDir::new("missing");
        let err = read_export_dir(d.0.join("nope").to_str().unwrap()).unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidRequest);
        d.write("f.yaml", b"a: 1");
        let err = read_export_dir(d.0.join("f.yaml").to_str().unwrap()).unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidRequest);
        // Reading leaves the folder as it was.
        d.write("settings/s.yaml", b"s: 1");
        let before: Vec<_> = walk(&d.0);
        read_export_dir(d.path()).unwrap();
        assert_eq!(walk(&d.0), before);
    }

    fn walk(p: &Path) -> Vec<(PathBuf, u64)> {
        let mut out = Vec::new();
        for e in fs::read_dir(p).unwrap().flatten() {
            let m = e.metadata().unwrap();
            out.push((e.path(), m.len()));
            if m.is_dir() {
                out.extend(walk(&e.path()));
            }
        }
        out.sort();
        out
    }
}
