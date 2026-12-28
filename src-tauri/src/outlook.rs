//! Outlook (Microsoft Graph) sign-in and sending.
//!
//! Commands: `outlook_connect`, `outlook_cancel_connect`, `outlook_send`,
//! `outlook_disconnect`, `outlook_has_sign_in`, and the read-only `outlook_list_messages`. Only the refresh token is stored (in the
//! operating system's password store, see `outlook_store`); access tokens live in memory
//! for one call. Endpoints are fixed; only tests can point at others.

use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde::{Deserialize, Serialize};
use tauri::State;
use tokio_util::sync::CancellationToken;

use crate::db::OpenBookState;
use crate::outlook_auth::{
    self as auth, Callback, OAuthErrorBody, OAuthFailure, Pkce, Secret, TokenResponse, TokenSet,
    WaitError,
};
use crate::outlook_store::{self as vault, KeyringStore, SecretStore, StoreError};

/// Largest serialized sendMail body, in bytes (about 2.9 MB of files after base64).
pub const MAX_BODY_BYTES: usize = 4_000_000;
const GRAPH_BASE: &str = "https://graph.microsoft.com/v1.0";

// ------------------------------------------------------------------ errors

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    InvalidClientId,
    Cancelled,
    Timeout,
    Denied,
    AdminApproval,
    SignInExpired,
    NoPasswordStore,
    Offline,
    Busy,
    TooLarge,
    BadAttachment,
    BadAddress,
    SendUnknown,
    Rejected,
    NeedsReadPermission,
}

/// The one error the commands return. The message is short, plain and never holds a token,
/// code, verifier, request body or server answer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutlookError {
    pub code: ErrorCode,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after_secs: Option<u64>,
}

impl OutlookError {
    pub fn new(code: ErrorCode) -> Self {
        use ErrorCode::*;
        let message = match code {
            InvalidClientId => "The application (client) ID is not valid. It looks like 00000000-0000-0000-0000-000000000000.",
            Cancelled => "Sign-in was cancelled.",
            Timeout => "Sign-in took too long. Try again.",
            Denied => "Sign-in was declined.",
            AdminApproval => "Your organization needs an administrator to approve this app.",
            SignInExpired => "The Outlook sign-in has expired. Connect again.",
            NoPasswordStore => "This computer has no unlocked password store to keep the sign-in in.",
            Offline => "Could not reach Microsoft. Check the internet connection.",
            Busy => "Microsoft asks to try again later.",
            TooLarge => "The message and its files are too large to send.",
            BadAttachment => "A file to attach is not in the invoice archive or cannot be read.",
            BadAddress => "An email address is not valid.",
            SendUnknown => "The message may have been sent. Check Sent Items before trying again.",
            Rejected => "Microsoft refused the request.",
            NeedsReadPermission => "This sign-in cannot read mail yet. Sign in again to allow reading broker replies.",
        };
        Self {
            code,
            message: message.to_string(),
            retry_after_secs: None,
        }
    }

    fn rejected_with(message: &str) -> Self {
        Self {
            message: message.to_string(),
            ..Self::new(ErrorCode::Rejected)
        }
    }

    fn rejected_status(status: u16) -> Self {
        Self {
            message: format!("Microsoft refused the request (HTTP {status})."),
            ..Self::new(ErrorCode::Rejected)
        }
    }
}

impl fmt::Display for OutlookError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

fn store_err(e: StoreError) -> OutlookError {
    match e {
        StoreError::NoStore => OutlookError::new(ErrorCode::NoPasswordStore),
        StoreError::Failed(m) => OutlookError::rejected_with(&format!("Password store: {m}.")),
    }
}

fn failure_error(f: OAuthFailure, status: u16) -> OutlookError {
    match f {
        OAuthFailure::Denied => OutlookError::new(ErrorCode::Denied),
        OAuthFailure::AdminApproval => OutlookError::new(ErrorCode::AdminApproval),
        OAuthFailure::SignInExpired => OutlookError::new(ErrorCode::SignInExpired),
        OAuthFailure::Other => OutlookError::rejected_status(status),
    }
}

// ------------------------------------------------------------------ environment

/// Where the requests go. Fixed to Microsoft in `Endpoints::production`.
pub struct Endpoints {
    authorize: String,
    token: String,
    graph: String,
}

impl Endpoints {
    pub fn production() -> Self {
        Self {
            authorize: auth::AUTHORIZE_URL.to_string(),
            token: auth::TOKEN_URL.to_string(),
            graph: GRAPH_BASE.to_string(),
        }
    }
}

/// Everything one call needs; tests build their own with a fake server and a memory store.
pub struct Env {
    endpoints: Endpoints,
    client: reqwest::Client,
    store: Arc<dyn SecretStore>,
    wait: Duration,
    /// Pause between looks at Sent Items after a tracked send.
    lookup_delay: Duration,
}

impl Env {
    pub fn production() -> Result<Self, OutlookError> {
        let client = reqwest::Client::builder()
            .https_only(true)
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(120))
            .build()
            .map_err(|_| OutlookError::rejected_with("Could not start the network client."))?;
        Ok(Self {
            endpoints: Endpoints::production(),
            client,
            store: Arc::new(KeyringStore),
            wait: auth::CONNECT_TIMEOUT,
            lookup_delay: SENT_LOOKUP_DELAY,
        })
    }

    #[cfg(test)]
    fn for_test(base: &str, store: Arc<dyn SecretStore>, wait: Duration) -> Self {
        Self {
            endpoints: Endpoints {
                authorize: format!("{base}/authorize"),
                token: format!("{base}/token"),
                graph: format!("{base}/v1.0"),
            },
            client: reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(5))
                .timeout(Duration::from_secs(10))
                .build()
                .unwrap(),
            store,
            wait,
            lookup_delay: Duration::from_millis(5),
        }
    }
}

async fn blocking<T: Send + 'static>(
    store: &Arc<dyn SecretStore>,
    f: impl FnOnce(&dyn SecretStore) -> Result<T, StoreError> + Send + 'static,
) -> Result<T, OutlookError> {
    let store = Arc::clone(store);
    tokio::task::spawn_blocking(move || f(&*store))
        .await
        .map_err(|_| OutlookError::rejected_with("The password store call failed."))?
        .map_err(store_err)
}

/// A request that never reached Microsoft is `offline`; anything else after it left is not
/// known to have failed.
fn transport_error(e: &reqwest::Error) -> OutlookError {
    if e.is_connect() {
        OutlookError::new(ErrorCode::Offline)
    } else {
        OutlookError::new(ErrorCode::SendUnknown)
    }
}

fn retry_after(resp: &reqwest::Response) -> Option<u64> {
    resp.headers()
        .get(reqwest::header::RETRY_AFTER)?
        .to_str()
        .ok()?
        .trim()
        .parse()
        .ok()
}

fn busy_error(resp: &reqwest::Response) -> OutlookError {
    OutlookError {
        retry_after_secs: retry_after(resp),
        ..OutlookError::new(ErrorCode::Busy)
    }
}

// ------------------------------------------------------------------ token requests

/// POST a form to the token endpoint. Any transport failure is `offline` here: nothing
/// sent to this endpoint has an effect that could be repeated by mistake.
///
/// With `read` set (the read path only) a consent failure becomes `needs_read_permission`.
async fn token_request(
    env: &Env,
    form: &[(&str, &str)],
    read: bool,
) -> Result<TokenSet, OutlookError> {
    let resp = env
        .client
        .post(&env.endpoints.token)
        .form(form)
        .send()
        .await
        .map_err(|_| OutlookError::new(ErrorCode::Offline))?;
    let status = resp.status();
    if status.is_success() {
        let parsed: TokenResponse = resp
            .json()
            .await
            .map_err(|_| OutlookError::rejected_status(status.as_u16()))?;
        return Ok(parsed.into());
    }
    if matches!(status.as_u16(), 429 | 503) {
        return Err(busy_error(&resp));
    }
    let code = status.as_u16();
    let body: OAuthErrorBody = resp.json().await.unwrap_or_default();
    if read && auth::is_consent_failure(&body.error, &body.error_description) {
        return Err(OutlookError::new(ErrorCode::NeedsReadPermission));
    }
    Err(failure_error(
        auth::classify_oauth_error(&body.error, &body.error_description),
        code,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MeResponse {
    display_name: Option<String>,
    mail: Option<String>,
    user_principal_name: Option<String>,
}

async fn read_me(env: &Env, access: &Secret) -> Result<ConnectResult, OutlookError> {
    let url = format!(
        "{}/me?$select=displayName,mail,userPrincipalName",
        env.endpoints.graph
    );
    let resp = env
        .client
        .get(url)
        .bearer_auth(access.expose())
        .send()
        .await
        .map_err(|_| OutlookError::new(ErrorCode::Offline))?;
    let status = resp.status();
    if matches!(status.as_u16(), 429 | 503) {
        return Err(busy_error(&resp));
    }
    if !status.is_success() {
        return Err(OutlookError::rejected_status(status.as_u16()));
    }
    let me: MeResponse = resp
        .json()
        .await
        .map_err(|_| OutlookError::rejected_status(status.as_u16()))?;
    let non_empty = |s: Option<String>| s.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let address = non_empty(me.mail)
        .or_else(|| non_empty(me.user_principal_name))
        .ok_or_else(|| OutlookError::rejected_with("Microsoft did not give an email address."))?;
    Ok(ConnectResult {
        address,
        name: non_empty(me.display_name),
    })
}

// ------------------------------------------------------------------ connect

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectResult {
    pub address: String,
    pub name: Option<String>,
}

/// The sign-in in progress, if any. A new sign-in cancels the previous one.
#[derive(Default)]
pub struct OutlookState {
    current: Mutex<Option<(u64, CancellationToken)>>,
    counter: AtomicU64,
}

impl OutlookState {
    fn begin(&self) -> (u64, CancellationToken) {
        let id = self.counter.fetch_add(1, Ordering::SeqCst) + 1;
        let token = CancellationToken::new();
        let mut cur = self.current.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((_, old)) = cur.replace((id, token.clone())) {
            old.cancel();
        }
        (id, token)
    }

    fn finish(&self, id: u64) {
        let mut cur = self.current.lock().unwrap_or_else(|e| e.into_inner());
        if cur.as_ref().is_some_and(|(cid, _)| *cid == id) {
            *cur = None;
        }
    }

    pub fn cancel(&self) {
        let mut cur = self.current.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((_, token)) = cur.take() {
            token.cancel();
        }
    }
}

struct GateGuard<'a>(&'a OutlookState, u64);

impl Drop for GateGuard<'_> {
    fn drop(&mut self) {
        self.0.finish(self.1);
    }
}

pub type Browser = dyn Fn(&str) -> Result<(), String> + Send + Sync;

fn check_connection_id(id: &str) -> Result<(), OutlookError> {
    if vault::valid_connection_id(id) {
        Ok(())
    } else {
        Err(OutlookError::rejected_with(
            "The connection id is not valid.",
        ))
    }
}

#[cfg(test)]
pub async fn connect(
    env: &Env,
    gate: &OutlookState,
    open: &Browser,
    client_id: &str,
    connection_id: &str,
) -> Result<ConnectResult, OutlookError> {
    connect_with(env, gate, open, client_id, connection_id, false).await
}

/// Like `connect`; `read_mail` also asks for `Mail.Read` (the Data brokers connection only).
pub async fn connect_with(
    env: &Env,
    gate: &OutlookState,
    open: &Browser,
    client_id: &str,
    connection_id: &str,
    read_mail: bool,
) -> Result<ConnectResult, OutlookError> {
    let scopes = if read_mail {
        auth::READ_SCOPES
    } else {
        auth::SCOPES
    };
    if !auth::is_guid(client_id) {
        return Err(OutlookError::new(ErrorCode::InvalidClientId));
    }
    check_connection_id(connection_id)?;
    let (gate_id, cancel) = gate.begin();
    let _guard = GateGuard(gate, gate_id);

    // Fail early, before the browser opens, when there is nowhere to keep the sign-in.
    let probe_id = connection_id.to_string();
    blocking(&env.store, move |s| vault::has_token(s, &probe_id)).await?;

    let random = |_| OutlookError::rejected_with("The system could not make random numbers.");
    let state = auth::random_token(32).map_err(random)?;
    let pkce = Pkce::generate().map_err(random)?;
    let listener = auth::Loopback::bind()
        .await
        .map_err(|_| OutlookError::rejected_with("Could not listen for the sign-in answer."))?;
    let redirect = listener.redirect_uri();
    let url = auth::authorize_url(
        &env.endpoints.authorize,
        client_id,
        &redirect,
        &state,
        &pkce.challenge,
        scopes,
    )
    .map_err(|_| OutlookError::rejected_with("Could not build the sign-in address."))?;
    open(&url).map_err(|_| OutlookError::rejected_with("Could not open the browser."))?;

    let callback = auth::wait_for_callback(listener, &state, env.wait, &cancel)
        .await
        .map_err(|e| match e {
            WaitError::Cancelled => OutlookError::new(ErrorCode::Cancelled),
            WaitError::TimedOut => OutlookError::new(ErrorCode::Timeout),
        })?;
    let code = match callback {
        Callback::Code(code) => code,
        Callback::Error { error, description } => {
            return Err(failure_error(
                auth::classify_oauth_error(&error, &description),
                400,
            ))
        }
    };

    let tokens = token_request(
        env,
        &[
            ("client_id", client_id),
            ("grant_type", "authorization_code"),
            ("code", code.expose()),
            ("redirect_uri", &redirect),
            ("code_verifier", pkce.verifier.expose()),
            ("scope", scopes),
        ],
        false,
    )
    .await?;
    let who = read_me(env, &tokens.access).await?;
    let refresh = tokens
        .refresh
        .ok_or_else(|| OutlookError::rejected_with("Microsoft did not allow staying signed in."))?;
    let (id, token) = (connection_id.to_string(), refresh.expose().to_string());
    blocking(&env.store, move |s| vault::save_token(s, &id, &token)).await?;
    Ok(who)
}

// ------------------------------------------------------------------ sending

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OutlookMessage {
    pub to: Vec<String>,
    #[serde(default)]
    pub cc: Vec<String>,
    pub subject: String,
    pub body: String,
    /// Archived file paths, inside the open book's invoice archive.
    #[serde(default)]
    pub attachments: Vec<String>,
    /// An alias of the signed-in account to send as; `None` or blank sends as the account.
    #[serde(default)]
    pub send_as: Option<String>,
    /// The letter's `[ref ...]` token (ten hex digits). When set, a successful send looks the
    /// sent copy up in Sent Items and returns its Message-ID; it is never sent to Microsoft.
    #[serde(default)]
    pub tracking_ref: Option<String>,
}

/// What `outlook_send` returns. `internet_message_id` is only ever set for a tracked send whose
/// Sent Items copy was found; a miss is `None`, never an error (the message went out).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SendOutcome {
    pub internet_message_id: Option<String>,
    /// The Outlook conversation id of the Sent Items copy, when Graph reported one. Left out of
    /// the JSON when unknown.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
}

fn valid_address(a: &str) -> bool {
    let a = a.trim();
    let Some((local, domain)) = a.split_once('@') else {
        return false;
    };
    !local.is_empty()
        && !domain.is_empty()
        && !domain.contains('@')
        && !a
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '<' | '>' | ',' | ';'))
}

fn content_type_for(name: &str) -> &'static str {
    match name
        .rsplit('.')
        .next()
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("pdf") => "application/pdf",
        Some("xlsx") => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        Some("png") => "image/png",
        Some("txt") => "text/plain",
        _ => "application/octet-stream",
    }
}

fn recipients(list: &[String]) -> Vec<serde_json::Value> {
    list.iter()
        .map(|a| serde_json::json!({ "emailAddress": { "address": a.trim() } }))
        .collect()
}

/// Check the addresses and attachments and serialize the sendMail body. No network.
pub fn build_body(
    msg: &OutlookMessage,
    archive_root: Option<&Path>,
) -> Result<Vec<u8>, OutlookError> {
    if msg.to.is_empty() || !msg.to.iter().chain(&msg.cc).all(|a| valid_address(a)) {
        return Err(OutlookError::new(ErrorCode::BadAddress));
    }
    let bad = || OutlookError::new(ErrorCode::BadAttachment);
    let mut attachments = Vec::new();
    if !msg.attachments.is_empty() {
        let root = std::fs::canonicalize(archive_root.ok_or_else(bad)?).map_err(|_| bad())?;
        let mut total: usize = 0;
        for raw in &msg.attachments {
            let path = std::fs::canonicalize(raw).map_err(|_| bad())?;
            if !path.starts_with(&root) {
                return Err(bad());
            }
            let meta = std::fs::metadata(&path).map_err(|_| bad())?;
            if !meta.is_file() {
                return Err(bad());
            }
            total = total.saturating_add(meta.len() as usize);
            if total.saturating_mul(4) / 3 > MAX_BODY_BYTES {
                return Err(OutlookError::new(ErrorCode::TooLarge));
            }
            let name = path
                .file_name()
                .and_then(|n| n.to_str())
                .ok_or_else(bad)?
                .to_string();
            let bytes = std::fs::read(&path).map_err(|_| bad())?;
            attachments.push(serde_json::json!({
                "@odata.type": "#microsoft.graph.fileAttachment",
                "name": name,
                "contentType": content_type_for(&name),
                "contentBytes": STANDARD.encode(bytes),
            }));
        }
    }
    let send_as = msg
        .send_as
        .as_deref()
        .map(str::trim)
        .filter(|a| !a.is_empty());
    if let Some(a) = send_as {
        if !valid_address(a) {
            return Err(OutlookError::new(ErrorCode::BadAddress));
        }
    }
    let mut message = serde_json::json!({
        "subject": msg.subject,
        "body": { "contentType": "Text", "content": msg.body },
        "toRecipients": recipients(&msg.to),
        "ccRecipients": recipients(&msg.cc),
    });
    if let Some(a) = send_as {
        message["from"] = serde_json::json!({ "emailAddress": { "address": a } });
    }
    if !attachments.is_empty() {
        message["attachments"] = attachments.into();
    }
    let body =
        serde_json::to_vec(&serde_json::json!({ "message": message, "saveToSentItems": true }))
            .map_err(|_| OutlookError::rejected_with("Could not build the message."))?;
    if body.len() > MAX_BODY_BYTES {
        return Err(OutlookError::new(ErrorCode::TooLarge));
    }
    Ok(body)
}

/// A fresh access token from the stored refresh token; a rotated refresh token replaces the
/// stored one before this returns.
async fn access_token(
    env: &Env,
    client_id: &str,
    connection_id: &str,
) -> Result<Secret, OutlookError> {
    access_token_for(env, client_id, connection_id, auth::SCOPES, false).await
}

/// Same, for the scope set a call needs; a token for one scope set is never reused for
/// another (nothing is cached). `read` is the read path: consent failures map to
/// `needs_read_permission`.
async fn access_token_for(
    env: &Env,
    client_id: &str,
    connection_id: &str,
    scopes: &str,
    read: bool,
) -> Result<Secret, OutlookError> {
    let id = connection_id.to_string();
    let stored = blocking(&env.store, move |s| vault::load_token(s, &id))
        .await?
        .ok_or_else(|| OutlookError::new(ErrorCode::SignInExpired))?;
    let tokens = token_request(
        env,
        &[
            ("client_id", client_id),
            ("grant_type", "refresh_token"),
            ("refresh_token", &stored),
            ("scope", scopes),
        ],
        read,
    )
    .await?;
    if let Some(new) = tokens.refresh.as_ref().filter(|n| n.expose() != stored) {
        let (id, token) = (connection_id.to_string(), new.expose().to_string());
        blocking(&env.store, move |s| vault::save_token(s, &id, &token)).await?;
    }
    Ok(tokens.access)
}

/// Whether a 403 answer names `ErrorSendAsDenied` (the alias is not the account's own).
async fn send_as_denied(resp: reqwest::Response) -> bool {
    resp.text()
        .await
        .map(|t| t.contains("ErrorSendAsDenied"))
        .unwrap_or(false)
}

/// Check the sign-in without sending: a fresh access token and the profile, the account's
/// address as Microsoft reports it.
pub async fn check_connection(
    env: &Env,
    client_id: &str,
    connection_id: &str,
) -> Result<ConnectResult, OutlookError> {
    if !auth::is_guid(client_id) {
        return Err(OutlookError::new(ErrorCode::InvalidClientId));
    }
    check_connection_id(connection_id)?;
    let access = access_token(env, client_id, connection_id).await?;
    read_me(env, &access).await
}

/// Send without looking at Sent Items (the message's `tracking_ref` is ignored).
#[cfg(test)]
pub async fn send(
    env: &Env,
    client_id: &str,
    connection_id: &str,
    msg: &OutlookMessage,
    archive_root: Option<PathBuf>,
) -> Result<(), OutlookError> {
    let mut plain = msg.clone();
    plain.tracking_ref = None;
    send_tracked(env, client_id, connection_id, &plain, archive_root)
        .await
        .map(|_| ())
}

/// Looks at Sent Items after a tracked send, and the pause between looks.
const SENT_LOOKUP_ATTEMPTS: usize = 4;
const SENT_LOOKUP_DELAY: Duration = Duration::from_millis(1_500);

/// `YYYY-MM-DDTHH:MM:SS` (UTC) for whole seconds since the Unix epoch.
fn iso_seconds(secs: u64) -> String {
    let (days, rem) = ((secs / 86_400) as i64, secs % 86_400);
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}",
        rem / 3_600,
        rem % 3_600 / 60,
        rem % 60
    )
}

#[derive(Deserialize)]
struct SentPage {
    #[serde(default)]
    value: Vec<SentCopy>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SentCopy {
    #[serde(default)]
    internet_message_id: Option<String>,
    #[serde(default)]
    subject: Option<String>,
    #[serde(default)]
    sent_date_time: Option<String>,
    #[serde(default)]
    conversation_id: Option<String>,
}

/// The Message-ID and conversation id of the newest Sent Items copy whose subject carries `[ref <token>]` and that
/// was sent at or after `started` (`YYYY-MM-DDTHH:MM:SS`, UTC). Graph does not return
/// `internetMessageHeaders` for Sent Items, so the subject token is the key. Any failure, token,
/// consent or transport, means `None`: the send already succeeded and nothing is prompted.
async fn find_sent_copy(
    env: &Env,
    client_id: &str,
    connection_id: &str,
    token: &str,
    started: &str,
) -> SendOutcome {
    let none = SendOutcome::default();
    let needle = format!("[ref {}]", token.to_ascii_lowercase());
    let Ok(access) = access_token_for(env, client_id, connection_id, auth::READ_SCOPES, true).await
    else {
        return none;
    };
    let Ok(mut url) = url::Url::parse(&format!(
        "{}/me/mailFolders/sentitems/messages",
        env.endpoints.graph
    )) else {
        return none;
    };
    url.query_pairs_mut()
        .append_pair(
            "$select",
            "internetMessageId,subject,sentDateTime,conversationId",
        )
        .append_pair("$orderby", "sentDateTime desc")
        .append_pair("$top", "10");
    for attempt in 0..SENT_LOOKUP_ATTEMPTS {
        if attempt > 0 {
            tokio::time::sleep(env.lookup_delay).await;
        }
        let Ok(resp) = env
            .client
            .get(url.clone())
            .bearer_auth(access.expose())
            .send()
            .await
        else {
            continue;
        };
        if resp.status().as_u16() != 200 {
            continue;
        }
        let Ok(page) = resp.json::<SentPage>().await else {
            continue;
        };
        let hit = page.value.into_iter().find(|c| {
            c.subject
                .as_deref()
                .is_some_and(|s| s.to_ascii_lowercase().contains(&needle))
                && c.sent_date_time
                    .as_deref()
                    .is_some_and(|t| t.len() >= 19 && t.is_char_boundary(19) && &t[..19] >= started)
        });
        if let Some(c) = hit {
            let id = c.internet_message_id.filter(|i| !i.is_empty());
            let conversation = c.conversation_id.filter(|i| !i.is_empty());
            if id.is_some() || conversation.is_some() {
                return SendOutcome {
                    internet_message_id: id,
                    conversation_id: conversation,
                };
            }
        }
    }
    none
}

/// Send, then (when the message has a `tracking_ref`) look the sent copy up for its Message-ID.
pub async fn send_tracked(
    env: &Env,
    client_id: &str,
    connection_id: &str,
    msg: &OutlookMessage,
    archive_root: Option<PathBuf>,
) -> Result<SendOutcome, OutlookError> {
    if !auth::is_guid(client_id) {
        return Err(OutlookError::new(ErrorCode::InvalidClientId));
    }
    check_connection_id(connection_id)?;
    let msg_owned = msg.clone();
    let body = tokio::task::spawn_blocking(move || build_body(&msg_owned, archive_root.as_deref()))
        .await
        .map_err(|_| OutlookError::rejected_with("Could not build the message."))??;

    let mut access = access_token(env, client_id, connection_id).await?;
    let url = format!("{}/me/sendMail", env.endpoints.graph);
    let started = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| iso_seconds(d.as_secs()))
        .unwrap_or_default();
    for attempt in 0..2 {
        let resp = env
            .client
            .post(&url)
            .bearer_auth(access.expose())
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(body.clone())
            .send()
            .await
            .map_err(|e| transport_error(&e))?;
        let status = resp.status().as_u16();
        match status {
            202 => {
                return Ok(match msg.tracking_ref.as_deref().map(str::trim) {
                    Some(t) if !t.is_empty() => {
                        find_sent_copy(env, client_id, connection_id, t, &started).await
                    }
                    _ => SendOutcome::default(),
                });
            }
            // Only a 401 is tried again, once, after a fresh access token.
            401 if attempt == 0 => {
                access = access_token(env, client_id, connection_id).await?;
            }
            401 => return Err(OutlookError::new(ErrorCode::SignInExpired)),
            413 => return Err(OutlookError::new(ErrorCode::TooLarge)),
            429 | 503 => return Err(busy_error(&resp)),
            403 => {
                let alias = msg.send_as.as_deref().map(str::trim).unwrap_or_default();
                if !alias.is_empty() && send_as_denied(resp).await {
                    return Err(OutlookError::rejected_with(&format!(
                        "Outlook would not send as {alias}. Add it as an alias of the signed-in account at account.microsoft.com, or clear Send as."
                    )));
                }
                return Err(OutlookError::rejected_status(403));
            }
            // An answer after the request arrived: the message may have gone out.
            200..=299 | 500 | 502 | 504 => return Err(OutlookError::new(ErrorCode::SendUnknown)),
            other => return Err(OutlookError::rejected_status(other)),
        }
    }
    Err(OutlookError::new(ErrorCode::SignInExpired))
}

// ------------------------------------------------------------------ reading

/// Longest body kept per message, in characters.
pub const MAX_BODY_CHARS: usize = 100_000;
/// Longest header value kept, in characters.
pub const MAX_HEADER_CHARS: usize = 4_000;
const MAX_PAGE: u32 = 50;
const MAX_MESSAGES: u32 = 200;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct InboxHeader {
    pub name: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxMessage {
    pub id: String,
    pub internet_message_id: Option<String>,
    /// The Outlook conversation id, when Graph returned one; left out of the JSON when unknown.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    pub subject: String,
    pub from_address: String,
    pub from_name: Option<String>,
    pub received_at: String,
    pub body_type: String,
    pub body: String,
    pub headers: Vec<InboxHeader>,
    /// The `In-Reply-To` header value (the Message-ID of the mail this one answers), when present.
    pub in_reply_to: Option<String>,
    /// The `References` header value (the thread's Message-IDs), when present.
    pub references: Option<String>,
    /// The folder the message was read from: `inbox` or `junk`.
    pub folder: String,
    /// True when the body or a header value was cut to its limit.
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ListResult {
    pub messages: Vec<InboxMessage>,
    /// True when the list stopped at `max` with mail left.
    pub more: bool,
}

#[derive(Deserialize)]
struct GraphPage {
    #[serde(default)]
    value: Vec<GraphMessage>,
    #[serde(default, rename = "@odata.nextLink")]
    next_link: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GraphMessage {
    id: String,
    #[serde(default)]
    internet_message_id: Option<String>,
    #[serde(default)]
    conversation_id: Option<String>,
    #[serde(default)]
    subject: Option<String>,
    #[serde(default)]
    from: Option<GraphFrom>,
    #[serde(default)]
    received_date_time: Option<String>,
    #[serde(default)]
    body: Option<GraphBody>,
    #[serde(default)]
    internet_message_headers: Option<Vec<GraphHeader>>,
}

#[derive(Deserialize)]
struct GraphFrom {
    #[serde(rename = "emailAddress")]
    email_address: Option<GraphAddress>,
}

#[derive(Deserialize)]
struct GraphAddress {
    address: Option<String>,
    name: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GraphBody {
    #[serde(default)]
    content_type: Option<String>,
    #[serde(default)]
    content: Option<String>,
}

#[derive(Deserialize)]
struct GraphHeader {
    #[serde(default)]
    name: String,
    #[serde(default)]
    value: String,
}

fn cut(s: String, limit: usize, truncated: &mut bool) -> String {
    match s.char_indices().nth(limit) {
        Some((i, _)) => {
            *truncated = true;
            s[..i].to_string()
        }
        None => s,
    }
}

fn to_inbox(m: GraphMessage, folder: &str) -> InboxMessage {
    let mut truncated = false;
    let (address, name) = m
        .from
        .and_then(|f| f.email_address)
        .map(|a| {
            (
                a.address.unwrap_or_default(),
                a.name.filter(|n| !n.is_empty()),
            )
        })
        .unwrap_or_default();
    let body = m.body.unwrap_or(GraphBody {
        content_type: None,
        content: None,
    });
    let body_type = if body
        .content_type
        .as_deref()
        .is_some_and(|t| t.eq_ignore_ascii_case("html"))
    {
        "html"
    } else {
        "text"
    };
    let body = cut(
        body.content.unwrap_or_default(),
        MAX_BODY_CHARS,
        &mut truncated,
    );
    let headers = m
        .internet_message_headers
        .unwrap_or_default()
        .into_iter()
        .map(|h| InboxHeader {
            name: h.name,
            value: cut(h.value, MAX_HEADER_CHARS, &mut truncated),
        })
        .collect::<Vec<InboxHeader>>();
    let header = |name: &str| {
        headers
            .iter()
            .find(|h| h.name.trim().eq_ignore_ascii_case(name))
            .map(|h| h.value.trim().to_string())
            .filter(|v| !v.is_empty())
    };
    let (in_reply_to, references) = (header("In-Reply-To"), header("References"));
    InboxMessage {
        id: m.id,
        internet_message_id: m.internet_message_id.filter(|i| !i.is_empty()),
        conversation_id: m.conversation_id.filter(|i| !i.is_empty()),
        subject: m.subject.unwrap_or_default(),
        from_address: address,
        from_name: name,
        received_at: m.received_date_time.unwrap_or_default(),
        body_type: body_type.to_string(),
        body,
        headers,
        in_reply_to,
        references,
        folder: if folder == "junkemail" {
            "junk"
        } else {
            "inbox"
        }
        .to_string(),
        truncated,
    }
}

/// `YYYY-MM-DDTHH:MM:SS` with optional fraction, then `Z`.
fn valid_since(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() < 20 || b[b.len() - 1] != b'Z' {
        return false;
    }
    let digits = |r: std::ops::Range<usize>| b[r].iter().all(u8::is_ascii_digit);
    let shape = digits(0..4)
        && b[4] == b'-'
        && digits(5..7)
        && b[7] == b'-'
        && digits(8..10)
        && b[10] == b'T'
        && digits(11..13)
        && b[13] == b':'
        && digits(14..16)
        && b[16] == b':'
        && digits(17..19);
    if !shape {
        return false;
    }
    let rest = &b[19..b.len() - 1];
    let fraction = rest.is_empty()
        || (rest[0] == b'.' && rest.len() > 1 && rest[1..].iter().all(u8::is_ascii_digit));
    let n = |r: std::ops::Range<usize>| s[r].parse::<u32>().unwrap_or(99);
    fraction
        && (1..=12).contains(&n(5..7))
        && (1..=days_in_month(n(0..4), n(5..7))).contains(&n(8..10))
        && n(11..13) < 24
        && n(14..16) < 60
        && n(17..19) < 61
}

/// Days in a month of the proleptic Gregorian calendar (`month` is 1..=12).
fn days_in_month(year: u32, month: u32) -> u32 {
    match month {
        2 if year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400)) => {
            29
        }
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

fn same_origin(a: &url::Url, b: &url::Url) -> bool {
    a.scheme() == b.scheme()
        && a.host_str() == b.host_str()
        && a.port_or_known_default() == b.port_or_known_default()
}

/// The mail folders read for broker replies: Inbox first, then Junk Email (a broker's answer
/// is often filed there).
const REPLY_FOLDERS: [&str; 2] = ["inbox", "junkemail"];

/// One folder, oldest first, read-only (GET only), up to `max` messages. `more` is true when
/// the folder had mail left past `max`.
#[allow(clippy::too_many_arguments)]
async fn list_folder(
    env: &Env,
    graph: &url::Url,
    folder: &str,
    access: &mut Secret,
    client_id: &str,
    connection_id: &str,
    since: Option<&str>,
    max: usize,
) -> Result<(Vec<InboxMessage>, bool), OutlookError> {
    let mut retried = false;
    let mut first = url::Url::parse(&format!(
        "{}/me/mailFolders/{folder}/messages",
        env.endpoints.graph
    ))
    .map_err(|_| OutlookError::rejected_with("Bad Microsoft address."))?;
    {
        let mut q = first.query_pairs_mut();
        q.append_pair(
            "$select",
            "id,internetMessageId,conversationId,subject,from,receivedDateTime,body,internetMessageHeaders",
        )
        .append_pair("$orderby", "receivedDateTime asc")
        .append_pair("$top", &MAX_PAGE.min(max as u32).to_string());
        if let Some(since) = since {
            q.append_pair("$filter", &format!("receivedDateTime ge {since}"));
        }
    }

    let mut next = Some(first);
    let mut messages: Vec<InboxMessage> = Vec::new();
    let mut more = false;
    while let Some(url) = next.take() {
        let resp = env
            .client
            .get(url.clone())
            .bearer_auth(access.expose())
            .send()
            .await
            .map_err(|_| OutlookError::new(ErrorCode::Offline))?;
        let status = resp.status().as_u16();
        match status {
            200 => {}
            401 if !retried => {
                retried = true;
                *access = access_token_for(env, client_id, connection_id, auth::READ_SCOPES, true)
                    .await?;
                next = Some(url);
                continue;
            }
            401 => return Err(OutlookError::new(ErrorCode::SignInExpired)),
            403 => return Err(OutlookError::new(ErrorCode::NeedsReadPermission)),
            429 | 503 => return Err(busy_error(&resp)),
            other => return Err(OutlookError::rejected_status(other)),
        }
        // A 200 whose body is not the expected JSON is a reading problem, not a refusal.
        let page: GraphPage = resp.json().await.map_err(|_| {
            OutlookError::rejected_with("Microsoft sent an answer that could not be read.")
        })?;
        let room = max - messages.len();
        if page.value.len() > room {
            more = true;
        }
        messages.extend(
            page.value
                .into_iter()
                .take(room)
                .map(|m| to_inbox(m, folder)),
        );
        if let Some(link) = page.next_link.filter(|l| !l.is_empty()) {
            if messages.len() >= max {
                more = true;
                break;
            }
            let parsed = url::Url::parse(&link)
                .ok()
                .filter(|u| same_origin(u, graph))
                .ok_or_else(|| {
                    OutlookError::rejected_with("Microsoft gave an unexpected address.")
                })?;
            next = Some(parsed);
        }
    }
    Ok((messages, more))
}

/// List Inbox and Junk Email messages, oldest first, read-only (GET requests only), merged and
/// de-duplicated by message id. Nothing is marked read, moved or deleted. A folder that stopped at
/// `max` already holds `max` messages, all older than its unread rest, so cutting the merged list
/// to `max` never returns anything newer than that rest: the caller's next `since` cannot skip it.
pub async fn list_messages(
    env: &Env,
    client_id: &str,
    connection_id: &str,
    since: Option<&str>,
    max: u32,
) -> Result<ListResult, OutlookError> {
    if !auth::is_guid(client_id) {
        return Err(OutlookError::new(ErrorCode::InvalidClientId));
    }
    check_connection_id(connection_id)?;
    if since.is_some_and(|s| !valid_since(s)) {
        return Err(OutlookError::rejected_with("The start time is not valid."));
    }
    let max = max.clamp(1, MAX_MESSAGES) as usize;
    let graph = url::Url::parse(&env.endpoints.graph)
        .map_err(|_| OutlookError::rejected_with("Bad Microsoft address."))?;
    let mut access =
        access_token_for(env, client_id, connection_id, auth::READ_SCOPES, true).await?;

    let mut merged: Vec<InboxMessage> = Vec::new();
    let mut more = false;
    for folder in REPLY_FOLDERS {
        let (messages, cut_here) = list_folder(
            env,
            &graph,
            folder,
            &mut access,
            client_id,
            connection_id,
            since,
            max,
        )
        .await?;
        more |= cut_here;
        for m in messages {
            if !merged.iter().any(|x| x.id == m.id) {
                merged.push(m);
            }
        }
    }
    // Stable sort: ties keep Inbox before Junk.
    merged.sort_by(|a, b| a.received_at.cmp(&b.received_at));
    if merged.len() > max {
        merged.truncate(max);
        more = true;
    }
    Ok(ListResult {
        messages: merged,
        more,
    })
}

// ------------------------------------------------------------------ commands

#[tauri::command]
pub async fn outlook_connect(
    app: tauri::AppHandle,
    state: State<'_, OutlookState>,
    client_id: String,
    connection_id: String,
    read_mail: Option<bool>,
) -> Result<ConnectResult, OutlookError> {
    use tauri_plugin_opener::OpenerExt;
    let env = Env::production()?;
    let open = move |url: &str| {
        app.opener()
            .open_url(url, None::<&str>)
            .map_err(|e| e.to_string())
    };
    connect_with(
        &env,
        &state,
        &open,
        &client_id,
        &connection_id,
        read_mail.unwrap_or(false),
    )
    .await
}

#[tauri::command]
pub fn outlook_cancel_connect(state: State<'_, OutlookState>) {
    state.cancel();
}

#[tauri::command]
pub async fn outlook_send(
    book: State<'_, OpenBookState>,
    client_id: String,
    connection_id: String,
    message: OutlookMessage,
) -> Result<SendOutcome, OutlookError> {
    let env = Env::production()?;
    let root = crate::invoice_archive::invoice_archive_root(&book);
    send_tracked(&env, &client_id, &connection_id, &message, root).await
}

/// Inbox messages, oldest first, read-only. Needs a sign-in made with `readMail`.
#[tauri::command]
pub async fn outlook_list_messages(
    client_id: String,
    connection_id: String,
    since: Option<String>,
    max: u32,
) -> Result<ListResult, OutlookError> {
    let env = Env::production()?;
    list_messages(&env, &client_id, &connection_id, since.as_deref(), max).await
}

/// Test the sign-in without sending anything; returns the account Microsoft reports.
#[tauri::command]
pub async fn outlook_check_connection(
    client_id: String,
    connection_id: String,
) -> Result<ConnectResult, OutlookError> {
    let env = Env::production()?;
    check_connection(&env, &client_id, &connection_id).await
}

#[tauri::command]
pub async fn outlook_disconnect(connection_id: String) -> Result<(), OutlookError> {
    check_connection_id(&connection_id)?;
    let store: Arc<dyn SecretStore> = Arc::new(KeyringStore);
    blocking(&store, move |s| vault::delete_token(s, &connection_id)).await
}

#[tauri::command]
pub async fn outlook_has_sign_in(connection_id: String) -> Result<bool, OutlookError> {
    check_connection_id(&connection_id)?;
    let store: Arc<dyn SecretStore> = Arc::new(KeyringStore);
    blocking(&store, move |s| vault::has_token(s, &connection_id)).await
}

/// The refresh token of a connection, for the copy kept in the book so other computers can
/// send (the user chose to share the sign-in). `None` when this computer has no sign-in.
/// The caller stores it and never logs it.
#[tauri::command]
pub async fn outlook_export_sign_in(connection_id: String) -> Result<Option<String>, OutlookError> {
    check_connection_id(&connection_id)?;
    let store: Arc<dyn SecretStore> = Arc::new(KeyringStore);
    blocking(&store, move |s| vault::load_token(s, &connection_id)).await
}

/// Put the book's copy of a refresh token into this computer's password store.
#[tauri::command]
pub async fn outlook_import_sign_in(
    connection_id: String,
    refresh_token: String,
) -> Result<(), OutlookError> {
    check_connection_id(&connection_id)?;
    if refresh_token.trim().is_empty() {
        return Err(OutlookError::new(ErrorCode::SignInExpired));
    }
    let store: Arc<dyn SecretStore> = Arc::new(KeyringStore);
    blocking(&store, move |s| {
        vault::save_token(s, &connection_id, &refresh_token)
    })
    .await
}

// ------------------------------------------------------------------ tests

#[cfg(test)]
mod secrecy_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::outlook_store::testing::MemoryStore;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    const CLIENT: &str = "0a1b2c3d-4e5f-6789-abcd-ef0123456789";
    const CONN: &str = "conn-test-0001";

    #[derive(Clone, Debug)]
    struct Req {
        method: String,
        path: String,
        query: String,
        body: Vec<u8>,
    }

    impl Req {
        fn text(&self) -> String {
            String::from_utf8_lossy(&self.body).into_owned()
        }
    }

    enum Resp {
        Json(u16, String, Vec<(&'static str, String)>),
        Drop,
    }

    fn json(status: u16, body: &str) -> Resp {
        Resp::Json(status, body.to_string(), vec![])
    }

    struct Fake {
        base: String,
        reqs: Arc<Mutex<Vec<Req>>>,
    }

    impl Fake {
        fn count(&self, path: &str) -> usize {
            self.reqs
                .lock()
                .unwrap()
                .iter()
                .filter(|r| r.path == path)
                .count()
        }
        fn all(&self, path: &str) -> Vec<Req> {
            self.reqs
                .lock()
                .unwrap()
                .iter()
                .filter(|r| r.path == path)
                .cloned()
                .collect()
        }
    }

    async fn fake(handler: impl Fn(&Req, usize) -> Resp + Send + Sync + 'static) -> Fake {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let reqs: Arc<Mutex<Vec<Req>>> = Arc::default();
        let log = Arc::clone(&reqs);
        let handler = Arc::new(handler);
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let (log, handler) = (Arc::clone(&log), Arc::clone(&handler));
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut chunk = [0u8; 8192];
                    let (head_end, len) = loop {
                        let n = sock.read(&mut chunk).await.unwrap_or(0);
                        if n == 0 {
                            return;
                        }
                        buf.extend_from_slice(&chunk[..n]);
                        if let Some(p) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            let head = String::from_utf8_lossy(&buf[..p]).to_lowercase();
                            let len = head
                                .lines()
                                .find_map(|l| l.strip_prefix("content-length:"))
                                .and_then(|v| v.trim().parse::<usize>().ok())
                                .unwrap_or(0);
                            break (p + 4, len);
                        }
                    };
                    while buf.len() < head_end + len {
                        let n = sock.read(&mut chunk).await.unwrap_or(0);
                        if n == 0 {
                            break;
                        }
                        buf.extend_from_slice(&chunk[..n]);
                    }
                    let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
                    let mut first = head.lines().next().unwrap_or("").split_whitespace();
                    let req = Req {
                        method: first.next().unwrap_or("").to_string(),
                        path: first
                            .next()
                            .unwrap_or("")
                            .split('?')
                            .next()
                            .unwrap_or("")
                            .to_string(),
                        query: head
                            .lines()
                            .next()
                            .unwrap_or("")
                            .split_whitespace()
                            .nth(1)
                            .and_then(|t| t.split_once('?'))
                            .map(|(_, q)| q.to_string())
                            .unwrap_or_default(),
                        body: buf[head_end..].to_vec(),
                    };
                    let nth = {
                        let mut l = log.lock().unwrap();
                        l.push(req.clone());
                        l.len() - 1
                    };
                    match handler(&req, nth) {
                        Resp::Drop => {}
                        Resp::Json(status, body, extra) => {
                            let mut out = format!(
                                "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
                                body.len()
                            );
                            for (k, v) in extra {
                                out.push_str(&format!("{k}: {v}\r\n"));
                            }
                            out.push_str("\r\n");
                            let _ = sock.write_all(out.as_bytes()).await;
                            let _ = sock.write_all(body.as_bytes()).await;
                            let _ = sock.shutdown().await;
                        }
                    }
                });
            }
        });
        Fake { base, reqs }
    }

    fn token_json(access: &str, refresh: &str) -> String {
        format!(r#"{{"access_token":"{access}","refresh_token":"{refresh}","expires_in":3600}}"#)
    }

    /// Standard Microsoft stand-in: tokens, profile and a sendMail that answers `send`.
    async fn ms(send: impl Fn(&Req, usize) -> Resp + Send + Sync + 'static) -> Fake {
        let n_send = Arc::new(AtomicU64::new(0));
        fake(move |req, nth| match req.path.as_str() {
            "/token" if req.text().contains("authorization_code") => {
                json(200, &token_json("ACC-1", "REF-1"))
            }
            "/token" => json(200, &token_json(&format!("ACC-R{nth}"), "REF-1")),
            "/v1.0/me" => json(
                200,
                r#"{"displayName":"Pat Example","mail":"pat@example.com","userPrincipalName":"pat-upn@example.com"}"#,
            ),
            "/v1.0/me/sendMail" => send(req, n_send.fetch_add(1, Ordering::SeqCst) as usize),
            _ => json(404, "{}"),
        })
        .await
    }

    fn env(f: &Fake, store: &Arc<MemoryStore>) -> Env {
        let s: Arc<dyn SecretStore> = store.clone();
        Env::for_test(&f.base, s, Duration::from_secs(20))
    }

    /// Fake browser: sends each target (with `{state}` replaced) to the redirect, in order,
    /// from a thread. Records the authorize URL it was given.
    fn browser(
        targets: Vec<&'static str>,
        seen: Arc<Mutex<Option<String>>>,
    ) -> impl Fn(&str) -> Result<(), String> + Send + Sync {
        move |url: &str| {
            *seen.lock().unwrap() = Some(url.to_string());
            let parsed = url::Url::parse(url).unwrap();
            let q: std::collections::HashMap<_, _> = parsed.query_pairs().into_owned().collect();
            let redirect = url::Url::parse(&q["redirect_uri"]).unwrap();
            let port = redirect.port().unwrap();
            let state = q["state"].clone();
            let targets = targets.clone();
            std::thread::spawn(move || {
                use std::io::{Read, Write};
                for t in targets {
                    let target = t.replace("{state}", &state);
                    let mut s = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
                    write!(s, "GET {target} HTTP/1.1\r\nHost: localhost\r\n\r\n").unwrap();
                    let mut out = String::new();
                    let _ = s.read_to_string(&mut out);
                }
            });
            Ok(())
        }
    }

    fn no_browser(_: &str) -> Result<(), String> {
        panic!("the browser must not open");
    }

    fn no_op(_: &str) -> Result<(), String> {
        Ok(())
    }

    fn msg() -> OutlookMessage {
        OutlookMessage {
            to: vec!["client@example.com".into()],
            cc: vec!["boss@example.com".into()],
            subject: "Invoice 7".into(),
            body: "Hello,\nplease find it attached.".into(),
            attachments: vec![],
            send_as: None,
            tracking_ref: None,
        }
    }

    fn signed_in(store: &Arc<MemoryStore>) {
        vault::save_token(&**store, CONN, "REF-0").unwrap();
    }

    // ----- connect

    #[tokio::test]
    async fn connect_good_path_stores_only_the_refresh_token() {
        let f = ms(|_, _| json(202, "")).await;
        let store = Arc::new(MemoryStore::default());
        let seen = Arc::new(Mutex::new(None));
        let b = browser(vec!["/?code=AUTHCODE&state={state}"], seen.clone());
        let out = connect(&env(&f, &store), &OutlookState::default(), &b, CLIENT, CONN)
            .await
            .unwrap();
        assert_eq!(out.address, "pat@example.com");
        assert_eq!(out.name.as_deref(), Some("Pat Example"));
        assert_eq!(
            vault::load_token(&*store, CONN).unwrap().as_deref(),
            Some("REF-1")
        );
        // Nothing but the refresh token reached the store.
        for v in store.map.lock().unwrap().values() {
            assert!(!String::from_utf8_lossy(v).contains("ACC-1"));
        }
        // PKCE: the verifier sent to the token endpoint matches the challenge in the URL.
        let url = url::Url::parse(seen.lock().unwrap().as_ref().unwrap()).unwrap();
        let q: std::collections::HashMap<_, _> = url.query_pairs().into_owned().collect();
        let tok = f.all("/token").remove(0).text();
        let form: std::collections::HashMap<_, _> = url::form_urlencoded::parse(tok.as_bytes())
            .into_owned()
            .collect();
        assert_eq!(form["code"], "AUTHCODE");
        assert_eq!(
            auth::challenge_for(&form["code_verifier"]),
            q["code_challenge"]
        );
        assert_eq!(form["redirect_uri"], q["redirect_uri"]);
        assert_eq!(q["code_challenge_method"], "S256");
        assert!(q["redirect_uri"].starts_with("http://localhost:"));
        assert!(q["state"].len() >= 43);
        assert!(f.all("/v1.0/me")[0].method == "GET");
    }

    #[tokio::test]
    async fn connect_uses_the_user_principal_name_without_mail() {
        let f = fake(|req, _| match req.path.as_str() {
            "/token" => json(200, &token_json("ACC", "REF-9")),
            "/v1.0/me" => json(
                200,
                r#"{"displayName":null,"mail":null,"userPrincipalName":"upn@example.com"}"#,
            ),
            _ => json(404, "{}"),
        })
        .await;
        let store = Arc::new(MemoryStore::default());
        let b = browser(vec!["/?code=C&state={state}"], Arc::default());
        let out = connect(&env(&f, &store), &OutlookState::default(), &b, CLIENT, CONN)
            .await
            .unwrap();
        assert_eq!((out.address.as_str(), out.name), ("upn@example.com", None));
    }

    #[tokio::test]
    async fn favicon_and_wrong_state_do_not_end_the_wait() {
        let f = ms(|_, _| json(202, "")).await;
        let store = Arc::new(MemoryStore::default());
        let b = browser(
            vec![
                "/favicon.ico",
                "/?code=EVIL&state=WRONG",
                "/?code=EVIL",
                "/?code=GOODCODE&state={state}",
            ],
            Arc::default(),
        );
        connect(&env(&f, &store), &OutlookState::default(), &b, CLIENT, CONN)
            .await
            .unwrap();
        assert!(f.all("/token")[0].text().contains("GOODCODE"));
        assert_eq!(f.count("/token"), 1);
    }

    #[tokio::test]
    async fn denied_and_admin_approval_are_typed_and_store_nothing() {
        let store = Arc::new(MemoryStore::default());
        let f = ms(|_, _| json(202, "")).await;
        let b = browser(
            vec!["/?error=access_denied&error_description=user%20said%20no&state={state}"],
            Arc::default(),
        );
        let e = connect(&env(&f, &store), &OutlookState::default(), &b, CLIENT, CONN)
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::Denied);

        let b = browser(
            vec!["/?error=invalid_request&error_description=AADSTS90094%3A%20admin&state={state}"],
            Arc::default(),
        );
        let e = connect(&env(&f, &store), &OutlookState::default(), &b, CLIENT, CONN)
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::AdminApproval);
        assert!(store.keys().is_empty());
        assert_eq!(f.count("/token"), 0);
    }

    #[tokio::test]
    async fn exchange_failure_and_profile_failure_store_nothing() {
        let store = Arc::new(MemoryStore::default());
        let f = fake(|req, _| match req.path.as_str() {
            "/token" => json(
                400,
                r#"{"error":"invalid_grant","error_description":"AADSTS70000 x"}"#,
            ),
            _ => json(404, "{}"),
        })
        .await;
        let b = browser(vec!["/?code=C&state={state}"], Arc::default());
        let e = connect(&env(&f, &store), &OutlookState::default(), &b, CLIENT, CONN)
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::SignInExpired);

        let f = fake(|req, _| match req.path.as_str() {
            "/token" => json(200, &token_json("A", "R")),
            _ => json(403, "{}"),
        })
        .await;
        let b = browser(vec!["/?code=C&state={state}"], Arc::default());
        let e = connect(&env(&f, &store), &OutlookState::default(), &b, CLIENT, CONN)
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::Rejected);
        assert!(
            store.keys().is_empty(),
            "sign-in stored only after the profile read"
        );
    }

    #[tokio::test]
    async fn invalid_client_id_and_missing_store_fail_before_the_browser_opens() {
        let f = ms(|_, _| json(202, "")).await;
        let store = Arc::new(MemoryStore::default());
        for bad in ["", "not-a-guid", "0a1b2c3d-4e5f-6789-abcd-ef012345678"] {
            let e = connect(
                &env(&f, &store),
                &OutlookState::default(),
                &no_browser,
                bad,
                CONN,
            )
            .await
            .unwrap_err();
            assert_eq!(e.code, ErrorCode::InvalidClientId);
        }
        let none = Arc::new(MemoryStore::unavailable());
        let e = connect(
            &env(&f, &none),
            &OutlookState::default(),
            &no_browser,
            CLIENT,
            CONN,
        )
        .await
        .unwrap_err();
        assert_eq!(e.code, ErrorCode::NoPasswordStore);
    }

    #[tokio::test]
    async fn timeout_cancel_and_second_connect() {
        let f = ms(|_, _| json(202, "")).await;
        let store = Arc::new(MemoryStore::default());
        let s: Arc<dyn SecretStore> = store.clone();
        let short = Env::for_test(&f.base, s, Duration::from_millis(100));
        let e = connect(&short, &OutlookState::default(), &no_op, CLIENT, CONN)
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::Timeout);

        // outlook_cancel_connect
        let gate = Arc::new(OutlookState::default());
        let g2 = Arc::clone(&gate);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(200)).await;
            g2.cancel();
        });
        let e = connect(&env(&f, &store), &gate, &no_op, CLIENT, CONN)
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::Cancelled);

        // A second connect cancels the first, which then ends with `cancelled`.
        let gate = Arc::new(OutlookState::default());
        let (g1, e1) = (Arc::clone(&gate), env(&f, &store));
        let first = tokio::spawn(async move { connect(&e1, &g1, &no_op, CLIENT, CONN).await });
        tokio::time::sleep(Duration::from_millis(300)).await;
        let b = browser(vec!["/?code=C&state={state}"], Arc::default());
        let second = connect(&env(&f, &store), &gate, &b, CLIENT, CONN).await;
        assert!(second.is_ok());
        assert_eq!(first.await.unwrap().unwrap_err().code, ErrorCode::Cancelled);
    }

    // ----- send

    #[tokio::test]
    async fn send_posts_the_expected_json_and_202_is_success() {
        let f = ms(|_, _| json(202, "")).await;
        let store = Arc::new(MemoryStore::default());
        signed_in(&store);
        let dir = scratch("send");
        let root = dir.join("invoices");
        std::fs::create_dir_all(root.join("Acme")).unwrap();
        let file = root.join("Acme").join("Invoice 7.pdf");
        std::fs::write(&file, b"%PDF-fake").unwrap();
        let mut m = msg();
        m.attachments = vec![file.to_string_lossy().into_owned()];
        send(&env(&f, &store), CLIENT, CONN, &m, Some(root))
            .await
            .unwrap();
        let req = f.all("/v1.0/me/sendMail").remove(0);
        let got: serde_json::Value = serde_json::from_slice(&req.body).unwrap();
        let want = serde_json::json!({
            "message": {
                "subject": "Invoice 7",
                "body": {"contentType": "Text", "content": "Hello,\nplease find it attached."},
                "toRecipients": [{"emailAddress": {"address": "client@example.com"}}],
                "ccRecipients": [{"emailAddress": {"address": "boss@example.com"}}],
                "attachments": [{
                    "@odata.type": "#microsoft.graph.fileAttachment",
                    "name": "Invoice 7.pdf",
                    "contentType": "application/pdf",
                    "contentBytes": STANDARD.encode(b"%PDF-fake"),
                }],
            },
            "saveToSentItems": true,
        });
        assert_eq!(got, want);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn from_is_sent_only_when_send_as_is_set_and_blank_means_none() {
        let f = ms(|_, _| json(202, "")).await;
        let store = Arc::new(MemoryStore::default());
        signed_in(&store);
        let e = env(&f, &store);
        send(&e, CLIENT, CONN, &msg(), None).await.unwrap();
        let mut blank = msg();
        blank.send_as = Some("  ".into());
        send(&e, CLIENT, CONN, &blank, None).await.unwrap();
        let mut aliased = msg();
        aliased.send_as = Some(" alias@outlook.test ".into());
        send(&e, CLIENT, CONN, &aliased, None).await.unwrap();
        let reqs = f.all("/v1.0/me/sendMail");
        let body =
            |i: usize| -> serde_json::Value { serde_json::from_slice(&reqs[i].body).unwrap() };
        assert!(body(0)["message"].get("from").is_none());
        assert!(body(1)["message"].get("from").is_none());
        assert_eq!(
            body(2)["message"]["from"],
            serde_json::json!({"emailAddress": {"address": "alias@outlook.test"}})
        );
    }

    #[tokio::test]
    async fn a_bad_send_as_address_fails_before_any_network_call() {
        let f = ms(|_, _| json(202, "")).await;
        let store = Arc::new(MemoryStore::default());
        signed_in(&store);
        let mut m = msg();
        m.send_as = Some("not an address".into());
        let err = send(&env(&f, &store), CLIENT, CONN, &m, None)
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::BadAddress);
        assert_eq!(f.count("/v1.0/me/sendMail"), 0);
    }

    #[tokio::test]
    async fn send_as_denied_names_the_alias_and_the_fix() {
        let f = ms(|_, _| {
            json(
                403,
                r#"{"error":{"code":"ErrorSendAsDenied","message":"secret detail"}}"#,
            )
        })
        .await;
        let store = Arc::new(MemoryStore::default());
        signed_in(&store);
        let mut m = msg();
        m.send_as = Some("alias@outlook.test".into());
        let err = send(&env(&f, &store), CLIENT, CONN, &m, None)
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::Rejected);
        assert!(err.message.contains("would not send as alias@outlook.test"));
        assert!(err.message.contains("account.microsoft.com"));
        assert!(!err.message.contains("secret detail"));
        // A 403 with no alias set stays the plain refusal.
        let err = send(&env(&f, &store), CLIENT, CONN, &msg(), None)
            .await
            .unwrap_err();
        assert_eq!(err.message, "Microsoft refused the request (HTTP 403).");
    }

    #[tokio::test]
    async fn check_connection_reads_the_profile_and_never_sends() {
        let f = ms(|_, _| json(202, "")).await;
        let store = Arc::new(MemoryStore::default());
        signed_in(&store);
        let who = check_connection(&env(&f, &store), CLIENT, CONN)
            .await
            .unwrap();
        assert_eq!(who.address, "pat@example.com");
        assert_eq!(f.count("/v1.0/me"), 1);
        assert_eq!(f.count("/v1.0/me/sendMail"), 0);
        let gone = Arc::new(MemoryStore::default());
        let err = check_connection(&env(&f, &gone), CLIENT, CONN)
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::SignInExpired);
        let err = check_connection(&env(&f, &store), "nope", CONN)
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidClientId);
    }

    #[tokio::test]
    async fn a_401_is_retried_once_with_a_fresh_token_then_succeeds() {
        let f = ms(|_, n| {
            if n == 0 {
                json(401, "{}")
            } else {
                json(202, "")
            }
        })
        .await;
        let store = Arc::new(MemoryStore::default());
        signed_in(&store);
        send(&env(&f, &store), CLIENT, CONN, &msg(), None)
            .await
            .unwrap();
        assert_eq!(f.count("/v1.0/me/sendMail"), 2);
        assert_eq!(f.count("/token"), 2);

        // Two 401s in a row: stop after the second request.
        let f = ms(|_, _| json(401, "{}")).await;
        let e = send(&env(&f, &store), CLIENT, CONN, &msg(), None)
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::SignInExpired);
        assert_eq!(f.count("/v1.0/me/sendMail"), 2);
    }

    #[tokio::test]
    async fn invalid_grant_is_sign_in_expired_and_nothing_is_sent() {
        let f = fake(|req, _| match req.path.as_str() {
            "/token" => json(400, r#"{"error":"invalid_grant"}"#),
            _ => json(202, ""),
        })
        .await;
        let store = Arc::new(MemoryStore::default());
        signed_in(&store);
        let e = send(&env(&f, &store), CLIENT, CONN, &msg(), None)
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::SignInExpired);
        assert_eq!(f.count("/v1.0/me/sendMail"), 0);
        // No sign-in at all.
        let empty = Arc::new(MemoryStore::default());
        let e = send(&env(&f, &empty), CLIENT, CONN, &msg(), None)
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::SignInExpired);
    }

    #[tokio::test]
    async fn busy_answers_carry_the_wait_time_and_are_not_retried() {
        let f = ms(|_, _| Resp::Json(429, "{}".into(), vec![("Retry-After", "42".into())])).await;
        let store = Arc::new(MemoryStore::default());
        signed_in(&store);
        let e = send(&env(&f, &store), CLIENT, CONN, &msg(), None)
            .await
            .unwrap_err();
        assert_eq!((e.code, e.retry_after_secs), (ErrorCode::Busy, Some(42)));
        assert_eq!(f.count("/v1.0/me/sendMail"), 1);
        let f = ms(|_, _| json(503, "{}")).await;
        let e = send(&env(&f, &store), CLIENT, CONN, &msg(), None)
            .await
            .unwrap_err();
        assert_eq!((e.code, e.retry_after_secs), (ErrorCode::Busy, None));
        let f = ms(|_, _| json(413, "{}")).await;
        let e = send(&env(&f, &store), CLIENT, CONN, &msg(), None)
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::TooLarge);
        let f = ms(|_, _| json(400, "{}")).await;
        let e = send(&env(&f, &store), CLIENT, CONN, &msg(), None)
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::Rejected);
        for status in [200, 500, 502, 504] {
            let f = ms(move |_, _| json(status, "{}")).await;
            let e = send(&env(&f, &store), CLIENT, CONN, &msg(), None)
                .await
                .unwrap_err();
            assert_eq!(e.code, ErrorCode::SendUnknown, "status {status}");
            assert_eq!(f.count("/v1.0/me/sendMail"), 1, "status {status}");
        }
    }

    #[tokio::test]
    async fn a_broken_connection_after_the_request_left_is_send_unknown_with_one_request() {
        let f = ms(|_, _| Resp::Drop).await;
        let store = Arc::new(MemoryStore::default());
        signed_in(&store);
        let e = send(&env(&f, &store), CLIENT, CONN, &msg(), None)
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::SendUnknown);
        assert!(e.message.contains("Sent Items"));
        assert_eq!(f.count("/v1.0/me/sendMail"), 1);
    }

    #[tokio::test]
    async fn no_connection_at_all_is_offline() {
        let dead = {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            format!("http://127.0.0.1:{}", l.local_addr().unwrap().port())
        };
        let store = Arc::new(MemoryStore::default());
        signed_in(&store);
        let s: Arc<dyn SecretStore> = store.clone();
        let e = send(
            &Env::for_test(&dead, s, Duration::from_secs(1)),
            CLIENT,
            CONN,
            &msg(),
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(e.code, ErrorCode::Offline);
    }

    #[tokio::test]
    async fn a_rotated_refresh_token_is_stored_before_sending() {
        let store = Arc::new(MemoryStore::default());
        signed_in(&store);
        let seen_at_send = Arc::new(Mutex::new(None));
        let (st, seen) = (Arc::clone(&store), Arc::clone(&seen_at_send));
        let f = fake(move |req, _| match req.path.as_str() {
            "/token" => json(200, &token_json("ACC", "REF-ROTATED")),
            _ => {
                *seen.lock().unwrap() = vault::load_token(&*st, CONN).unwrap();
                json(202, "")
            }
        })
        .await;
        send(&env(&f, &store), CLIENT, CONN, &msg(), None)
            .await
            .unwrap();
        assert_eq!(seen_at_send.lock().unwrap().as_deref(), Some("REF-ROTATED"));
    }

    #[tokio::test]
    async fn bad_addresses_and_attachments_fail_before_any_network_call() {
        let f = ms(|_, _| json(202, "")).await;
        let store = Arc::new(MemoryStore::default());
        signed_in(&store);
        let dir = scratch("confine");
        let root = dir.join("invoices");
        std::fs::create_dir_all(&root).unwrap();
        let inside = root.join("ok.pdf");
        std::fs::write(&inside, b"x").unwrap();
        let outside = dir.join("outside.pdf");
        std::fs::write(&outside, b"x").unwrap();
        let big = root.join("big.pdf");
        std::fs::write(&big, vec![7u8; 3_100_000]).unwrap();

        let attach = |p: &Path| OutlookMessage {
            attachments: vec![p.to_string_lossy().into_owned()],
            ..msg()
        };
        let run = |m: OutlookMessage, r: Option<PathBuf>| {
            let e = env(&f, &store);
            async move { send(&e, CLIENT, CONN, &m, r).await }
        };
        for (m, code) in [
            (attach(&outside), ErrorCode::BadAttachment),
            (attach(&root), ErrorCode::BadAttachment),
            (attach(&root.join("missing.pdf")), ErrorCode::BadAttachment),
            (
                attach(&root.join("..").join("outside.pdf")),
                ErrorCode::BadAttachment,
            ),
            (attach(&big), ErrorCode::TooLarge),
        ] {
            assert_eq!(run(m, Some(root.clone())).await.unwrap_err().code, code);
        }
        assert_eq!(
            run(attach(&inside), None).await.unwrap_err().code,
            ErrorCode::BadAttachment
        );
        for to in [
            "",
            "a b@example.com",
            "<a@example.com>",
            "a@example.com,b@example.com",
            "a@example.com;b",
            "a\n@example.com",
            "noat",
        ] {
            let m = OutlookMessage {
                to: vec![to.into()],
                ..msg()
            };
            assert_eq!(
                run(m, None).await.unwrap_err().code,
                ErrorCode::BadAddress,
                "{to:?}"
            );
        }
        let m = OutlookMessage {
            to: vec![],
            ..msg()
        };
        assert_eq!(run(m, None).await.unwrap_err().code, ErrorCode::BadAddress);
        let m = OutlookMessage {
            cc: vec!["x,y@example.com".into()],
            ..msg()
        };
        assert_eq!(run(m, None).await.unwrap_err().code, ErrorCode::BadAddress);
        assert!(f.reqs.lock().unwrap().is_empty(), "no network call");
        run(attach(&inside), Some(root.clone())).await.unwrap();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_link_out_of_the_archive_is_refused() {
        let dir = scratch("link");
        let root = dir.join("invoices");
        std::fs::create_dir_all(&root).unwrap();
        let outside = dir.join("secret.pdf");
        std::fs::write(&outside, b"x").unwrap();
        std::os::unix::fs::symlink(&outside, root.join("link.pdf")).unwrap();
        let m = OutlookMessage {
            attachments: vec![root.join("link.pdf").to_string_lossy().into_owned()],
            ..msg()
        };
        let e = build_body(&m, Some(&root)).unwrap_err();
        assert_eq!(e.code, ErrorCode::BadAttachment);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn the_serialized_body_limit_is_enforced() {
        let m = OutlookMessage {
            body: "x".repeat(MAX_BODY_BYTES),
            ..msg()
        };
        assert_eq!(build_body(&m, None).unwrap_err().code, ErrorCode::TooLarge);
        let m = OutlookMessage {
            body: "x".repeat(MAX_BODY_BYTES - 1000),
            ..msg()
        };
        assert!(build_body(&m, None).unwrap().len() <= MAX_BODY_BYTES);
    }

    // ----- store commands

    #[tokio::test]
    async fn disconnect_and_status_use_the_store_without_network() {
        let store: Arc<dyn SecretStore> = Arc::new(MemoryStore::default());
        vault::save_token(&*store, CONN, &"T".repeat(6000)).unwrap();
        assert!(blocking(&store, |s| vault::has_token(s, CONN))
            .await
            .unwrap());
        blocking(&store, |s| vault::delete_token(s, CONN))
            .await
            .unwrap();
        assert!(!blocking(&store, |s| vault::has_token(s, CONN))
            .await
            .unwrap());
        blocking(&store, |s| vault::delete_token(s, CONN))
            .await
            .unwrap();
        let none: Arc<dyn SecretStore> = Arc::new(MemoryStore::unavailable());
        let e = blocking(&none, |s| vault::has_token(s, CONN))
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::NoPasswordStore);
        assert!(check_connection_id("short").is_err());
    }

    // ----- secrecy

    #[tokio::test]
    async fn no_secret_reaches_any_error_or_debug_output() {
        const M: &str = "MARK-SECRET-9f3a";
        let mut outputs: Vec<String> = Vec::new();
        fn note(outputs: &mut Vec<String>, e: &OutlookError) {
            outputs.push(format!(
                "{e:?} | {e} | {}",
                serde_json::to_string(e).unwrap()
            ));
        }
        // Server answers full of marker secrets, for several failure shapes.
        for (status, body) in [
            (
                400,
                format!(
                    r#"{{"error":"invalid_grant","error_description":"AADSTS70000 {M}","refresh_token":"{M}","access_token":"{M}"}}"#
                ),
            ),
            (
                400,
                format!(r#"{{"error":"invalid_request","error_description":"{M}"}}"#),
            ),
            (500, format!("{M} raw body")),
        ] {
            let b2 = body.clone();
            let f = fake(move |_, _| json(status, &b2)).await;
            let store = Arc::new(MemoryStore::default());
            vault::save_token(&*store, CONN, M).unwrap();
            let e = send(
                &env(&f, &store),
                CLIENT,
                CONN,
                &OutlookMessage {
                    subject: M.into(),
                    body: M.into(),
                    ..msg()
                },
                None,
            )
            .await
            .unwrap_err();
            note(&mut outputs, &e);
            let bb = browser(vec!["/?code=C&state={state}"], Arc::default());
            let store2 = Arc::new(MemoryStore::default());
            let e = connect(
                &env(&f, &store2),
                &OutlookState::default(),
                &bb,
                CLIENT,
                CONN,
            )
            .await
            .unwrap_err();
            note(&mut outputs, &e);
            let bb = browser(
                vec![&*Box::leak(
                    format!("/?error=x&error_description={M}&state={{state}}").into_boxed_str(),
                )],
                Arc::default(),
            );
            let e = connect(
                &env(&f, &store2),
                &OutlookState::default(),
                &bb,
                CLIENT,
                CONN,
            )
            .await
            .unwrap_err();
            note(&mut outputs, &e);
        }
        // Token-bearing values print as redacted.
        outputs.push(format!(
            "{:?} {:?}",
            TokenSet {
                access: Secret::new(M),
                refresh: Some(Secret::new(M))
            },
            Secret::new(M)
        ));
        for e in [
            ErrorCode::Offline,
            ErrorCode::SendUnknown,
            ErrorCode::Rejected,
        ] {
            note(&mut outputs, &OutlookError::new(e));
        }
        for o in &outputs {
            assert!(!o.contains(M) && !o.contains("raw body"), "leak in: {o}");
        }
        assert!(outputs.len() >= 10);
    }

    #[test]
    fn error_codes_serialize_as_stable_names() {
        let e = OutlookError {
            retry_after_secs: Some(5),
            ..OutlookError::new(ErrorCode::SendUnknown)
        };
        let v = serde_json::to_value(&e).unwrap();
        assert_eq!(v["code"], "send_unknown");
        assert_eq!(v["retryAfterSecs"], 5);
        for (c, n) in [
            (ErrorCode::InvalidClientId, "invalid_client_id"),
            (ErrorCode::AdminApproval, "admin_approval"),
            (ErrorCode::SignInExpired, "sign_in_expired"),
            (ErrorCode::NoPasswordStore, "no_password_store"),
            (ErrorCode::TooLarge, "too_large"),
            (ErrorCode::BadAttachment, "bad_attachment"),
            (ErrorCode::BadAddress, "bad_address"),
        ] {
            assert_eq!(serde_json::to_value(c).unwrap(), n);
        }
    }

    fn scratch(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!(
            "fin-app-outlook-{tag}-{}-{}",
            std::process::id(),
            auth::random_token(6).unwrap()
        ));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    // ----- connect with Mail.Read and the read path

    fn form_of(req: &Req) -> std::collections::HashMap<String, String> {
        url::form_urlencoded::parse(req.text().as_bytes())
            .into_owned()
            .collect()
    }

    #[tokio::test]
    async fn default_connect_exchanges_with_scopes_and_read_mail_with_read_scopes() {
        let f = ms(|_, _| json(202, "")).await;
        let store = Arc::new(MemoryStore::default());
        let seen = Arc::new(Mutex::new(None));
        let b = browser(vec!["/?code=C&state={state}"], seen.clone());
        connect(&env(&f, &store), &OutlookState::default(), &b, CLIENT, CONN)
            .await
            .unwrap();
        assert_eq!(form_of(&f.all("/token")[0])["scope"], auth::SCOPES);
        let url = url::Url::parse(seen.lock().unwrap().as_ref().unwrap()).unwrap();
        let q: std::collections::HashMap<_, _> = url.query_pairs().into_owned().collect();
        assert_eq!(q["scope"], auth::SCOPES);

        let f = ms(|_, _| json(202, "")).await;
        let seen = Arc::new(Mutex::new(None));
        let b = browser(vec!["/?code=C&state={state}"], seen.clone());
        connect_with(
            &env(&f, &store),
            &OutlookState::default(),
            &b,
            CLIENT,
            CONN,
            true,
        )
        .await
        .unwrap();
        assert_eq!(form_of(&f.all("/token")[0])["scope"], auth::READ_SCOPES);
        let url = url::Url::parse(seen.lock().unwrap().as_ref().unwrap()).unwrap();
        let q: std::collections::HashMap<_, _> = url.query_pairs().into_owned().collect();
        assert_eq!(q["scope"], auth::READ_SCOPES);
    }

    #[tokio::test]
    async fn send_refresh_still_requests_scopes_not_read_scopes() {
        let f = ms(|_, _| json(202, "")).await;
        let store = Arc::new(MemoryStore::default());
        signed_in(&store);
        send(&env(&f, &store), CLIENT, CONN, &msg(), None)
            .await
            .unwrap();
        for r in f.all("/token") {
            assert_eq!(form_of(&r)["scope"], auth::SCOPES);
        }
    }

    fn one_message(id: &str) -> String {
        format!(
            r#"{{"id":"{id}","internetMessageId":"<{id}@broker.test>","subject":"Re: Request","from":{{"emailAddress":{{"address":"privacy@broker.test","name":"Sample Broker"}}}},"receivedDateTime":"2026-01-02T03:04:05Z","body":{{"contentType":"text","content":"Done."}},"internetMessageHeaders":[{{"name":"X-Test","value":"1"}}]}}"#
        )
    }

    async fn inbox(pages: impl Fn(&Req, usize, &str) -> Resp + Send + Sync + 'static) -> Fake {
        let base: Arc<Mutex<String>> = Arc::default();
        let b2 = Arc::clone(&base);
        let n = Arc::new(AtomicU64::new(0));
        let f = fake(move |req, nth| match req.path.as_str() {
            "/token" => json(200, &token_json(&format!("ACC-R{nth}"), "REF-0")),
            "/v1.0/me/mailFolders/inbox/messages" => {
                let k = n.fetch_add(1, Ordering::SeqCst) as usize;
                let base = b2.lock().unwrap().clone();
                pages(req, k, &base)
            }
            "/v1.0/me/mailFolders/junkemail/messages" => json(200, r#"{"value":[]}"#),
            _ => json(404, "{}"),
        })
        .await;
        *base.lock().unwrap() = f.base.clone();
        f
    }

    #[tokio::test]
    async fn list_requests_read_scopes_and_only_uses_get() {
        let f =
            inbox(|_, _, _| json(200, &format!(r#"{{"value":[{}]}}"#, one_message("m1")))).await;
        let store = Arc::new(MemoryStore::default());
        signed_in(&store);
        let out = list_messages(
            &env(&f, &store),
            CLIENT,
            CONN,
            Some("2026-01-01T00:00:00Z"),
            10,
        )
        .await
        .unwrap();
        assert_eq!(out.messages.len(), 1);
        assert!(!out.more);
        let m = &out.messages[0];
        assert_eq!(m.from_address, "privacy@broker.test");
        assert_eq!(m.from_name.as_deref(), Some("Sample Broker"));
        assert_eq!(m.body_type, "text");
        assert_eq!(m.headers.len(), 1);
        assert!(!m.truncated);
        for r in f.all("/token") {
            assert_eq!(form_of(&r)["scope"], auth::READ_SCOPES);
        }
        assert!(!f.reqs.lock().unwrap().is_empty());
        for r in f.reqs.lock().unwrap().iter() {
            if r.path != "/token" {
                assert_eq!(r.method, "GET", "{}", r.path);
            }
        }
        let q = f.all("/v1.0/me/mailFolders/inbox/messages")[0]
            .query
            .clone();
        let q: std::collections::HashMap<_, _> = url::form_urlencoded::parse(q.as_bytes())
            .into_owned()
            .collect();
        assert_eq!(q["$orderby"], "receivedDateTime asc");
        assert_eq!(q["$filter"], "receivedDateTime ge 2026-01-01T00:00:00Z");
        assert_eq!(q["$top"], "10");
        assert!(q["$select"].contains("internetMessageHeaders"));
    }

    #[tokio::test]
    async fn list_clamps_max_follows_next_link_and_reports_more() {
        let f = inbox(|req, _, base| {
            if !req.query.contains("page=2") {
                json(
                    200,
                    &format!(
                        r#"{{"value":[{},{}],"@odata.nextLink":"{base}/v1.0/me/mailFolders/inbox/messages?page=2"}}"#,
                        one_message("m1"),
                        one_message("m2")
                    ),
                )
            } else {
                json(
                    200,
                    &format!(r#"{{"value":[{},{}]}}"#, one_message("m3"), one_message("m4")),
                )
            }
        })
        .await;
        let store = Arc::new(MemoryStore::default());
        signed_in(&store);
        // All four fit under a large max (clamped to 200 at most): no more.
        let out = list_messages(&env(&f, &store), CLIENT, CONN, None, 1000)
            .await
            .unwrap();
        assert_eq!(out.messages.len(), 4);
        assert!(!out.more);
        assert_eq!(f.count("/v1.0/me/mailFolders/inbox/messages"), 2);

        // Stopping at max with mail left.
        let out = list_messages(&env(&f, &store), CLIENT, CONN, None, 3)
            .await
            .unwrap();
        assert_eq!(out.messages.len(), 3);
        assert!(out.more);
        assert_eq!(out.messages[0].id, "m1");

        // max 0 is clamped to 1.
        let out = list_messages(&env(&f, &store), CLIENT, CONN, None, 0)
            .await
            .unwrap();
        assert_eq!(out.messages.len(), 1);
        assert!(out.more);
        let top = |r: &Req| {
            url::form_urlencoded::parse(r.query.as_bytes())
                .into_owned()
                .find(|(k, _)| k == "$top")
                .map(|(_, v)| v)
        };
        let reqs = f.all("/v1.0/me/mailFolders/inbox/messages");
        assert_eq!(top(&reqs[0]).as_deref(), Some("50"));
        assert_eq!(top(reqs.last().unwrap()).as_deref(), Some("1"));
        for r in f.reqs.lock().unwrap().iter().filter(|r| r.path != "/token") {
            assert_eq!(
                r.method, "GET",
                "the next link is followed with GET: {}",
                r.path
            );
        }

        // `more` is false when the list ends exactly at max, true one short of it.
        let out = list_messages(&env(&f, &store), CLIENT, CONN, None, 4)
            .await
            .unwrap();
        assert_eq!(out.messages.len(), 4);
        assert!(!out.more, "exactly max messages and nothing left");
    }

    #[tokio::test]
    async fn list_refuses_a_next_link_on_another_host_and_a_bad_since() {
        let f = inbox(|_, _, _| {
            json(
                200,
                &format!(
                    r#"{{"value":[{}],"@odata.nextLink":"http://other.test/v1.0/x"}}"#,
                    one_message("m1")
                ),
            )
        })
        .await;
        let store = Arc::new(MemoryStore::default());
        signed_in(&store);
        let e = list_messages(&env(&f, &store), CLIENT, CONN, None, 10)
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::Rejected);
        assert_eq!(f.count("/v1.0/me/mailFolders/inbox/messages"), 1);

        let before = f.reqs.lock().unwrap().len();
        for bad in [
            "yesterday",
            "2026-01-01",
            "2026-01-01T00:00:00+02:00",
            "2026-13-01T00:00:00Z",
            "2026-01-01T00:00:00Z' or 1 eq 1",
        ] {
            let e = list_messages(&env(&f, &store), CLIENT, CONN, Some(bad), 10)
                .await
                .unwrap_err();
            assert_eq!(e.code, ErrorCode::Rejected, "{bad}");
        }
        assert_eq!(
            f.reqs.lock().unwrap().len(),
            before,
            "no request for a bad since"
        );
        assert!(valid_since("2026-01-01T00:00:00.123Z"));
    }

    #[tokio::test]
    async fn list_flags_cut_bodies_and_headers() {
        let long = "a".repeat(MAX_BODY_CHARS + 5);
        let long_h = "h".repeat(MAX_HEADER_CHARS + 1);
        let body = format!(
            r#"{{"value":[{{"id":"m1","subject":"s","body":{{"contentType":"html","content":"{long}"}},"internetMessageHeaders":[{{"name":"X","value":"{long_h}"}}]}},{{"id":"m2","subject":"s","body":{{"contentType":"text","content":"short"}}}}]}}"#
        );
        let f = inbox(move |_, _, _| json(200, &body)).await;
        let store = Arc::new(MemoryStore::default());
        signed_in(&store);
        let out = list_messages(&env(&f, &store), CLIENT, CONN, None, 10)
            .await
            .unwrap();
        assert!(out.messages[0].truncated);
        assert_eq!(out.messages[0].body.chars().count(), MAX_BODY_CHARS);
        assert_eq!(out.messages[0].body_type, "html");
        assert_eq!(
            out.messages[0].headers[0].value.chars().count(),
            MAX_HEADER_CHARS
        );
        assert!(!out.messages[1].truncated);
    }

    #[tokio::test]
    async fn list_maps_403_and_other_statuses_and_retries_a_401_once() {
        let store = Arc::new(MemoryStore::default());
        signed_in(&store);
        let f = inbox(|_, _, _| json(403, "{}")).await;
        let e = list_messages(&env(&f, &store), CLIENT, CONN, None, 10)
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::NeedsReadPermission);
        let f = inbox(|_, _, _| json(429, "{}")).await;
        let e = list_messages(&env(&f, &store), CLIENT, CONN, None, 10)
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::Busy);
        let f = inbox(|_, _, _| json(500, "{}")).await;
        let e = list_messages(&env(&f, &store), CLIENT, CONN, None, 10)
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::Rejected);

        let f = inbox(|_, k, _| {
            if k == 0 {
                json(401, "{}")
            } else {
                json(200, r#"{"value":[]}"#)
            }
        })
        .await;
        let out = list_messages(&env(&f, &store), CLIENT, CONN, None, 10)
            .await
            .unwrap();
        assert!(out.messages.is_empty());
        assert_eq!(f.count("/token"), 2);
        let f = inbox(|_, _, _| json(401, "{}")).await;
        let e = list_messages(&env(&f, &store), CLIENT, CONN, None, 10)
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::SignInExpired);
        assert_eq!(f.count("/v1.0/me/mailFolders/inbox/messages"), 2);
    }

    #[tokio::test]
    async fn read_refresh_consent_failures_map_to_needs_read_permission_only_on_read() {
        let cases = [
            (
                r#"{"error":"consent_required","error_description":"x"}"#,
                400,
            ),
            (
                r#"{"error":"interaction_required","error_description":"x"}"#,
                400,
            ),
            (r#"{"error":"invalid_scope","error_description":"x"}"#, 400),
            (
                r#"{"error":"invalid_grant","error_description":"AADSTS65001: no consent"}"#,
                400,
            ),
            (
                r#"{"error":"invalid_request","error_description":"AADSTS65001: no consent"}"#,
                400,
            ),
        ];
        for (body, status) in cases {
            let f = fake(move |req, _| match req.path.as_str() {
                "/token" => json(status, body),
                _ => json(404, "{}"),
            })
            .await;
            let store = Arc::new(MemoryStore::default());
            signed_in(&store);
            let e = list_messages(&env(&f, &store), CLIENT, CONN, None, 10)
                .await
                .unwrap_err();
            assert_eq!(e.code, ErrorCode::NeedsReadPermission, "{body}");
            assert_eq!(f.count("/v1.0/me/mailFolders/inbox/messages"), 0);
            // The send path keeps its own mapping.
            let e = send(&env(&f, &store), CLIENT, CONN, &msg(), None)
                .await
                .unwrap_err();
            assert_ne!(e.code, ErrorCode::NeedsReadPermission, "{body}");
        }
    }

    // ---- tracked send (Sent Items lookup)

    fn now_secs() -> u64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs()
    }

    fn sent_copy(subject: &str, id: &str, at: &str) -> String {
        format!(r#"{{"internetMessageId":"{id}","subject":"{subject}","sentDateTime":"{at}"}}"#)
    }

    /// Stand-in with tokens, sendMail (202) and a Sent Items route answered by `sent`.
    async fn ms_sent(sent: impl Fn(&Req, usize) -> Resp + Send + Sync + 'static) -> Fake {
        let n = Arc::new(AtomicU64::new(0));
        fake(move |req, nth| match req.path.as_str() {
            "/token" => json(200, &token_json(&format!("ACC-R{nth}"), "REF-0")),
            "/v1.0/me/sendMail" => json(202, ""),
            "/v1.0/me/mailFolders/sentitems/messages" => {
                sent(req, n.fetch_add(1, Ordering::SeqCst) as usize)
            }
            _ => json(404, "{}"),
        })
        .await
    }

    fn tracked() -> OutlookMessage {
        OutlookMessage {
            subject: "Request [ref 0a1b2c3d4e]".into(),
            tracking_ref: Some("0a1b2c3d4e".into()),
            ..msg()
        }
    }

    #[test]
    fn iso_seconds_formats_known_instants() {
        assert_eq!(iso_seconds(0), "1970-01-01T00:00:00");
        assert_eq!(iso_seconds(1_709_210_096), "2024-02-29T12:34:56");
        assert_eq!(iso_seconds(1_767_225_599), "2025-12-31T23:59:59");
    }

    #[tokio::test]
    async fn a_tracked_send_returns_the_newest_matching_sent_copy_id() {
        let fresh = iso_seconds(now_secs() + 60);
        let page = format!(
            r#"{{"value":[{},{},{}]}}"#,
            sent_copy("Other mail", "<other@outlook.test>", &format!("{fresh}Z")),
            sent_copy(
                "Request [REF 0a1b2c3d4e]",
                "<new@outlook.test>",
                &format!("{fresh}Z")
            ),
            sent_copy(
                "Request [ref 0a1b2c3d4e]",
                "<old@outlook.test>",
                "2020-01-01T00:00:00Z"
            ),
        );
        let f = ms_sent(move |_, _| json(200, &page)).await;
        let store = Arc::new(MemoryStore::default());
        signed_in(&store);
        let out = send_tracked(&env(&f, &store), CLIENT, CONN, &tracked(), None)
            .await
            .unwrap();
        assert_eq!(
            out.internet_message_id.as_deref(),
            Some("<new@outlook.test>")
        );
        let q = f.all("/v1.0/me/mailFolders/sentitems/messages")[0].clone();
        assert_eq!(q.method, "GET");
        let q: std::collections::HashMap<_, _> = url::form_urlencoded::parse(q.query.as_bytes())
            .into_owned()
            .collect();
        assert_eq!(q["$orderby"], "sentDateTime desc");
        assert_eq!(
            q["$select"],
            "internetMessageId,subject,sentDateTime,conversationId"
        );
        assert_eq!(q["$top"], "10");
        // The send used the send scopes; only the lookup used the (existing) read scopes.
        let scopes: Vec<String> = f
            .all("/token")
            .iter()
            .map(|r| form_of(r)["scope"].clone())
            .collect();
        assert_eq!(scopes, [auth::SCOPES, auth::READ_SCOPES]);
        assert_eq!(f.count("/v1.0/me/sendMail"), 1);
    }

    #[tokio::test]
    async fn the_sent_copys_conversation_id_is_returned_and_only_gets_are_made() {
        let fresh = iso_seconds(now_secs() + 60);
        let with = format!(
            r#"{{"internetMessageId":"<c1@outlook.test>","subject":"Request [ref 0a1b2c3d4e]","sentDateTime":"{fresh}Z","conversationId":"AAQkConv-1"}}"#
        );
        let page = format!(r#"{{"value":[{with}]}}"#);
        let f = ms_sent(move |_, _| json(200, &page)).await;
        let store = Arc::new(MemoryStore::default());
        signed_in(&store);
        let out = send_tracked(&env(&f, &store), CLIENT, CONN, &tracked(), None)
            .await
            .unwrap();
        assert_eq!(out.conversation_id.as_deref(), Some("AAQkConv-1"));
        assert_eq!(
            out.internet_message_id.as_deref(),
            Some("<c1@outlook.test>")
        );
        let non_get: Vec<_> = f
            .all("/v1.0/me/mailFolders/sentitems/messages")
            .into_iter()
            .filter(|r| r.method != "GET")
            .collect();
        assert!(non_get.is_empty(), "the lookup only reads");
        assert_eq!(f.count("/v1.0/me/sendMail"), 1);
    }

    #[tokio::test]
    async fn a_missing_conversation_id_is_none_and_the_send_succeeds() {
        let fresh = iso_seconds(now_secs() + 60);
        let page = format!(
            r#"{{"value":[{}]}}"#,
            sent_copy(
                "Request [ref 0a1b2c3d4e]",
                "<c2@outlook.test>",
                &format!("{fresh}Z")
            ),
        );
        let f = ms_sent(move |_, _| json(200, &page)).await;
        let store = Arc::new(MemoryStore::default());
        signed_in(&store);
        let out = send_tracked(&env(&f, &store), CLIENT, CONN, &tracked(), None)
            .await
            .unwrap();
        assert_eq!(out.conversation_id, None);
        assert_eq!(
            out.internet_message_id.as_deref(),
            Some("<c2@outlook.test>")
        );
    }

    #[tokio::test]
    async fn the_sent_copy_is_found_after_a_few_retries() {
        let fresh = iso_seconds(now_secs() + 60);
        let page = format!(
            r#"{{"value":[{}]}}"#,
            sent_copy(
                "Request [ref 0a1b2c3d4e]",
                "<late@outlook.test>",
                &format!("{fresh}Z")
            )
        );
        let f = ms_sent(move |_, k| {
            if k < 2 {
                json(200, r#"{"value":[]}"#)
            } else {
                json(200, &page)
            }
        })
        .await;
        let store = Arc::new(MemoryStore::default());
        signed_in(&store);
        let out = send_tracked(&env(&f, &store), CLIENT, CONN, &tracked(), None)
            .await
            .unwrap();
        assert_eq!(
            out.internet_message_id.as_deref(),
            Some("<late@outlook.test>")
        );
        assert_eq!(f.count("/v1.0/me/mailFolders/sentitems/messages"), 3);
    }

    #[tokio::test]
    async fn a_missing_sent_copy_is_no_id_and_never_an_error() {
        let stale = r#"{"value":[{"internetMessageId":"<old@outlook.test>","subject":"Request [ref 0a1b2c3d4e]","sentDateTime":"2020-01-01T00:00:00Z"}]}"#;
        for body in [stale, r#"{"value":[]}"#, "not json"] {
            let f = ms_sent(move |_, _| json(200, body)).await;
            let store = Arc::new(MemoryStore::default());
            signed_in(&store);
            let out = send_tracked(&env(&f, &store), CLIENT, CONN, &tracked(), None)
                .await
                .unwrap();
            assert_eq!(out.internet_message_id, None, "{body}");
            assert_eq!(
                f.count("/v1.0/me/mailFolders/sentitems/messages"),
                SENT_LOOKUP_ATTEMPTS
            );
            assert_eq!(f.count("/v1.0/me/sendMail"), 1);
        }
        // Graph errors on the lookup are retried and still not an error.
        let f = ms_sent(|_, _| json(403, "{}")).await;
        let store = Arc::new(MemoryStore::default());
        signed_in(&store);
        let out = send_tracked(&env(&f, &store), CLIENT, CONN, &tracked(), None)
            .await
            .unwrap();
        assert_eq!(out.internet_message_id, None);
    }

    #[tokio::test]
    async fn a_read_token_or_consent_failure_is_no_id_and_asks_for_nothing() {
        let f = fake(|req, _| match req.path.as_str() {
            "/token" if form_of(req)["scope"] == auth::READ_SCOPES => json(
                400,
                r#"{"error":"interaction_required","error_description":"consent needed"}"#,
            ),
            "/token" => json(200, &token_json("ACC-S", "REF-0")),
            "/v1.0/me/sendMail" => json(202, ""),
            _ => json(404, "{}"),
        })
        .await;
        let store = Arc::new(MemoryStore::default());
        signed_in(&store);
        let out = send_tracked(&env(&f, &store), CLIENT, CONN, &tracked(), None)
            .await
            .unwrap();
        assert_eq!(out.internet_message_id, None);
        assert_eq!(f.count("/v1.0/me/mailFolders/sentitems/messages"), 0);
        assert_eq!(f.count("/authorize"), 0, "no sign-in prompt");
    }

    #[tokio::test]
    async fn an_untracked_send_never_touches_sent_items() {
        let f = ms_sent(|_, _| json(200, r#"{"value":[]}"#)).await;
        let store = Arc::new(MemoryStore::default());
        signed_in(&store);
        let out = send_tracked(&env(&f, &store), CLIENT, CONN, &msg(), None)
            .await
            .unwrap();
        assert_eq!(out, SendOutcome::default());
        assert_eq!(f.count("/v1.0/me/mailFolders/sentitems/messages"), 0);
        // A blank ref counts as none.
        let blank = OutlookMessage {
            tracking_ref: Some("  ".into()),
            ..msg()
        };
        send_tracked(&env(&f, &store), CLIENT, CONN, &blank, None)
            .await
            .unwrap();
        assert_eq!(f.count("/v1.0/me/mailFolders/sentitems/messages"), 0);
        // The tracking ref is never part of what Microsoft receives.
        let body = f.all("/v1.0/me/sendMail")[0].text();
        assert!(!body.contains("trackingRef"));
    }

    #[tokio::test]
    async fn a_failed_send_does_not_look_in_sent_items() {
        let f = fake(|req, _| match req.path.as_str() {
            "/token" => json(200, &token_json("ACC-S", "REF-0")),
            "/v1.0/me/sendMail" => json(413, "{}"),
            _ => json(404, "{}"),
        })
        .await;
        let store = Arc::new(MemoryStore::default());
        signed_in(&store);
        let e = send_tracked(&env(&f, &store), CLIENT, CONN, &tracked(), None)
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::TooLarge);
        assert_eq!(f.count("/v1.0/me/mailFolders/sentitems/messages"), 0);
    }

    // ---- junk mail, headers, dates, malformed JSON

    fn msg_in(id: &str, at: &str) -> String {
        format!(
            r#"{{"id":"{id}","internetMessageId":"<{id}@broker.test>","subject":"Re: Request","receivedDateTime":"{at}","body":{{"contentType":"text","content":"x"}},"internetMessageHeaders":[{{"name":"in-reply-to","value":" <sent-1@outlook.test> "}},{{"name":"References","value":"<a@x.test> <sent-1@outlook.test>"}}]}}"#
        )
    }

    /// Inbox and Junk Email stand-in; each answers its own page.
    async fn two_folders(inbox_page: String, junk_page: String) -> Fake {
        fake(move |req, nth| match req.path.as_str() {
            "/token" => json(200, &token_json(&format!("ACC-R{nth}"), "REF-0")),
            "/v1.0/me/mailFolders/inbox/messages" => json(200, &inbox_page),
            "/v1.0/me/mailFolders/junkemail/messages" => json(200, &junk_page),
            _ => json(404, "{}"),
        })
        .await
    }

    #[tokio::test]
    async fn list_reads_inbox_and_junk_merged_oldest_first_without_duplicates() {
        let inbox_page = format!(
            r#"{{"value":[{},{}]}}"#,
            msg_in("i1", "2026-01-02T00:00:00Z"),
            msg_in("shared", "2026-01-04T00:00:00Z")
        );
        let junk_page = format!(
            r#"{{"value":[{},{}]}}"#,
            msg_in("j1", "2026-01-03T00:00:00Z"),
            msg_in("shared", "2026-01-04T00:00:00Z")
        );
        let f = two_folders(inbox_page, junk_page).await;
        let store = Arc::new(MemoryStore::default());
        signed_in(&store);
        let out = list_messages(&env(&f, &store), CLIENT, CONN, None, 10)
            .await
            .unwrap();
        let ids: Vec<&str> = out.messages.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, ["i1", "j1", "shared"]);
        // Each message carries its folder; a duplicate keeps the Inbox copy.
        let folders: Vec<&str> = out.messages.iter().map(|m| m.folder.as_str()).collect();
        assert_eq!(folders, ["inbox", "junk", "inbox"]);
        assert!(!out.more);
        assert_eq!(f.count("/v1.0/me/mailFolders/junkemail/messages"), 1);
        for r in f.reqs.lock().unwrap().iter().filter(|r| r.path != "/token") {
            assert_eq!(r.method, "GET");
        }
        // The reply headers come out as their own fields.
        assert_eq!(
            out.messages[0].in_reply_to.as_deref(),
            Some("<sent-1@outlook.test>")
        );
        assert_eq!(
            out.messages[0].references.as_deref(),
            Some("<a@x.test> <sent-1@outlook.test>")
        );
    }

    #[tokio::test]
    async fn a_cut_folder_keeps_the_merged_list_from_skipping_its_unread_mail() {
        // Inbox has more past max (2): its last message is Jan 2; junk has a Jan 5 message
        // that must not be returned yet, or the next `since` would skip the inbox mail between.
        let inbox_page = format!(
            r#"{{"value":[{},{},{}]}}"#,
            msg_in("i1", "2026-01-01T00:00:00Z"),
            msg_in("i2", "2026-01-02T00:00:00Z"),
            msg_in("i3", "2026-01-03T00:00:00Z")
        );
        let junk_page = format!(r#"{{"value":[{}]}}"#, msg_in("j1", "2026-01-05T00:00:00Z"));
        let f = two_folders(inbox_page, junk_page).await;
        let store = Arc::new(MemoryStore::default());
        signed_in(&store);
        let out = list_messages(&env(&f, &store), CLIENT, CONN, None, 2)
            .await
            .unwrap();
        let ids: Vec<&str> = out.messages.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, ["i1", "i2"]);
        assert!(out.more);
    }

    #[tokio::test]
    async fn list_errors_in_the_junk_folder_are_reported_not_hidden() {
        let f = fake(|req, nth| match req.path.as_str() {
            "/token" => json(200, &token_json(&format!("ACC-R{nth}"), "REF-0")),
            "/v1.0/me/mailFolders/inbox/messages" => json(200, r#"{"value":[]}"#),
            "/v1.0/me/mailFolders/junkemail/messages" => json(500, "{}"),
            _ => json(404, "{}"),
        })
        .await;
        let store = Arc::new(MemoryStore::default());
        signed_in(&store);
        let e = list_messages(&env(&f, &store), CLIENT, CONN, None, 10)
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::Rejected);
    }

    #[test]
    fn valid_since_rejects_impossible_calendar_dates() {
        for bad in [
            "2026-02-30T00:00:00Z",
            "2026-02-29T00:00:00Z",
            "2026-04-31T00:00:00Z",
            "2100-02-29T00:00:00Z",
            "2026-06-00T00:00:00Z",
        ] {
            assert!(!valid_since(bad), "{bad}");
        }
        for good in [
            "2024-02-29T00:00:00Z",
            "2000-02-29T00:00:00Z",
            "2026-12-31T23:59:59Z",
            "2026-04-30T00:00:00.5Z",
        ] {
            assert!(valid_since(good), "{good}");
        }
    }

    #[tokio::test]
    async fn malformed_json_from_graph_is_a_read_error_not_a_refusal_status() {
        let f = inbox(|_, _, _| json(200, "<html>not json</html>")).await;
        let store = Arc::new(MemoryStore::default());
        signed_in(&store);
        let e = list_messages(&env(&f, &store), CLIENT, CONN, None, 10)
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::Rejected);
        assert!(!e.message.contains("HTTP 200"), "{}", e.message);
        assert!(e.message.contains("could not be read"), "{}", e.message);
    }
}
