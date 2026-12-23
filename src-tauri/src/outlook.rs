//! Outlook (Microsoft Graph) sign-in and sending.
//!
//! Commands: `outlook_connect`, `outlook_cancel_connect`, `outlook_send`,
//! `outlook_disconnect`, `outlook_has_sign_in`. Only the refresh token is stored (in the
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
async fn token_request(env: &Env, form: &[(&str, &str)]) -> Result<TokenSet, OutlookError> {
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

pub async fn connect(
    env: &Env,
    gate: &OutlookState,
    open: &Browser,
    client_id: &str,
    connection_id: &str,
) -> Result<ConnectResult, OutlookError> {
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
            ("scope", auth::SCOPES),
        ],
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
    let mut message = serde_json::json!({
        "subject": msg.subject,
        "body": { "contentType": "Text", "content": msg.body },
        "toRecipients": recipients(&msg.to),
        "ccRecipients": recipients(&msg.cc),
    });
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
            ("scope", auth::SCOPES),
        ],
    )
    .await?;
    if let Some(new) = tokens.refresh.as_ref().filter(|n| n.expose() != stored) {
        let (id, token) = (connection_id.to_string(), new.expose().to_string());
        blocking(&env.store, move |s| vault::save_token(s, &id, &token)).await?;
    }
    Ok(tokens.access)
}

pub async fn send(
    env: &Env,
    client_id: &str,
    connection_id: &str,
    msg: &OutlookMessage,
    archive_root: Option<PathBuf>,
) -> Result<(), OutlookError> {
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
            202 => return Ok(()),
            // Only a 401 is tried again, once, after a fresh access token.
            401 if attempt == 0 => {
                access = access_token(env, client_id, connection_id).await?;
            }
            401 => return Err(OutlookError::new(ErrorCode::SignInExpired)),
            413 => return Err(OutlookError::new(ErrorCode::TooLarge)),
            429 | 503 => return Err(busy_error(&resp)),
            // An answer after the request arrived: the message may have gone out.
            200..=299 | 500 | 502 | 504 => return Err(OutlookError::new(ErrorCode::SendUnknown)),
            other => return Err(OutlookError::rejected_status(other)),
        }
    }
    Err(OutlookError::new(ErrorCode::SignInExpired))
}

// ------------------------------------------------------------------ commands

#[tauri::command]
pub async fn outlook_connect(
    app: tauri::AppHandle,
    state: State<'_, OutlookState>,
    client_id: String,
    connection_id: String,
) -> Result<ConnectResult, OutlookError> {
    use tauri_plugin_opener::OpenerExt;
    let env = Env::production()?;
    let open = move |url: &str| {
        app.opener()
            .open_url(url, None::<&str>)
            .map_err(|e| e.to_string())
    };
    connect(&env, &state, &open, &client_id, &connection_id).await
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
) -> Result<(), OutlookError> {
    let env = Env::production()?;
    let root = crate::invoice_archive::invoice_archive_root(&book);
    send(&env, &client_id, &connection_id, &message, root).await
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
}
