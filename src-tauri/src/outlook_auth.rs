//! Microsoft sign-in: PKCE, the loopback redirect listener and token requests.
//!
//! Nothing here logs. Types that hold secrets print as `[redacted]` and cannot be serialized.

use std::fmt;
use std::time::Duration;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_util::sync::CancellationToken;

pub const AUTHORIZE_URL: &str = "https://login.microsoftonline.com/common/oauth2/v2.0/authorize";
pub const TOKEN_URL: &str = "https://login.microsoftonline.com/common/oauth2/v2.0/token";
pub const SCOPES: &str =
    "https://graph.microsoft.com/Mail.Send https://graph.microsoft.com/User.Read offline_access";
/// The Data brokers connection also reads the inbox (`Mail.Read`); Business connections never do.
pub const READ_SCOPES: &str = "https://graph.microsoft.com/Mail.Send https://graph.microsoft.com/User.Read https://graph.microsoft.com/Mail.Read offline_access";
/// How long the browser sign-in may take.
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(300);

/// A value that must never be printed or serialized.
#[derive(Clone, PartialEq, Eq)]
pub struct Secret(String);

impl Secret {
    pub fn new(s: impl Into<String>) -> Self {
        Self(s.into())
    }
    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[redacted]")
    }
}

/// `n` random bytes from the operating system, URL-safe base64 without padding.
pub fn random_token(n: usize) -> Result<String, String> {
    let mut buf = vec![0u8; n];
    getrandom::fill(&mut buf)
        .map_err(|_| "the system could not make random numbers".to_string())?;
    Ok(URL_SAFE_NO_PAD.encode(buf))
}

/// PKCE verifier and its S256 challenge.
pub struct Pkce {
    pub verifier: Secret,
    pub challenge: String,
}

pub fn challenge_for(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

impl Pkce {
    pub fn generate() -> Result<Self, String> {
        let verifier = random_token(32)?; // 43 characters
        let challenge = challenge_for(&verifier);
        Ok(Self {
            verifier: Secret::new(verifier),
            challenge,
        })
    }
}

/// Whether `s` is a GUID like `00000000-0000-0000-0000-000000000000`.
pub fn is_guid(s: &str) -> bool {
    let groups: Vec<&str> = s.split('-').collect();
    groups.len() == 5
        && groups
            .iter()
            .zip([8usize, 4, 4, 4, 12])
            .all(|(g, n)| g.len() == n && g.bytes().all(|b| b.is_ascii_hexdigit()))
}

pub fn authorize_url(
    authorize_endpoint: &str,
    client_id: &str,
    redirect_uri: &str,
    state: &str,
    challenge: &str,
    scopes: &str,
) -> Result<String, String> {
    let mut url = url::Url::parse(authorize_endpoint).map_err(|_| "bad authorize endpoint")?;
    url.query_pairs_mut()
        .append_pair("client_id", client_id)
        .append_pair("response_type", "code")
        .append_pair("redirect_uri", redirect_uri)
        .append_pair("response_mode", "query")
        .append_pair("scope", scopes)
        .append_pair("state", state)
        .append_pair("code_challenge", challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("prompt", "select_account");
    Ok(url.into())
}

/// Loopback listeners for one sign-in: IPv4 always, IPv6 on the same port when available.
pub struct Loopback {
    v4: TcpListener,
    v6: Option<TcpListener>,
    pub port: u16,
}

impl Loopback {
    pub async fn bind() -> std::io::Result<Self> {
        let v4 = TcpListener::bind(("127.0.0.1", 0)).await?;
        let port = v4.local_addr()?.port();
        let v6 = TcpListener::bind(("::1", port)).await.ok();
        Ok(Self { v4, v6, port })
    }

    pub fn redirect_uri(&self) -> String {
        format!("http://localhost:{}", self.port)
    }
}

/// What the browser brought back.
#[derive(Debug)]
pub enum Callback {
    Code(Secret),
    /// `error` and `error_description` of the redirect.
    Error {
        error: String,
        description: String,
    },
}

#[derive(Debug, PartialEq, Eq)]
pub enum WaitError {
    Cancelled,
    TimedOut,
}

const DONE_PAGE: &str = "<!doctype html><html><head><meta charset=\"utf-8\"><title>fin-app</title></head><body><p>You can close this tab and return to fin-app.</p></body></html>";

async fn respond(sock: &mut TcpStream, status: &str, body: &str) {
    let head = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = sock.write_all(head.as_bytes()).await;
    let _ = sock.write_all(body.as_bytes()).await;
    let _ = sock.shutdown().await;
}

/// Read the request line of one connection (up to the first blank line or 8 KB).
async fn read_request_target(sock: &mut TcpStream) -> Option<(String, String)> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 2048];
    let read = async {
        while buf.len() < 8192 && !buf.windows(4).any(|w| w == b"\r\n\r\n") {
            match sock.read(&mut chunk).await {
                Ok(0) | Err(_) => break,
                Ok(n) => buf.extend_from_slice(&chunk[..n]),
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(3), read)
        .await
        .ok()?;
    let text = String::from_utf8_lossy(&buf);
    let mut parts = text.lines().next()?.split_whitespace();
    let method = parts.next()?.to_string();
    let target = parts.next()?.to_string();
    Some((method, target))
}

/// Decide what one request means: `Some(callback)` ends the wait, `None` keeps waiting.
fn classify(method: &str, target: &str, state: &str) -> (&'static str, Option<Callback>) {
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    if method != "GET" || path != "/" {
        return ("404 Not Found", None);
    }
    let mut code = None;
    let mut error = None;
    let mut description = String::new();
    let mut got_state = None;
    for (k, v) in url::form_urlencoded::parse(query.as_bytes()) {
        match k.as_ref() {
            "code" => code = Some(v.into_owned()),
            "error" => error = Some(v.into_owned()),
            "error_description" => description = v.into_owned(),
            "state" => got_state = Some(v.into_owned()),
            _ => {}
        }
    }
    match got_state {
        Some(s) if constant_time_eq(s.as_bytes(), state.as_bytes()) => {}
        _ => return ("400 Bad Request", None),
    }
    if let Some(error) = error {
        return ("200 OK", Some(Callback::Error { error, description }));
    }
    match code {
        Some(c) if !c.is_empty() => ("200 OK", Some(Callback::Code(Secret::new(c)))),
        _ => ("400 Bad Request", None),
    }
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

async fn accept_either(l: &Loopback) -> std::io::Result<TcpStream> {
    match &l.v6 {
        Some(v6) => tokio::select! {
            r = l.v4.accept() => r.map(|(s, _)| s),
            r = v6.accept() => r.map(|(s, _)| s),
        },
        None => l.v4.accept().await.map(|(s, _)| s),
    }
}

/// Serve requests until one valid callback arrives, the timeout passes or `cancel` fires.
/// The listeners are dropped when this returns, which releases the port.
pub async fn wait_for_callback(
    listener: Loopback,
    state: &str,
    timeout: Duration,
    cancel: &CancellationToken,
) -> Result<Callback, WaitError> {
    let serve = async {
        loop {
            let Ok(mut sock) = accept_either(&listener).await else {
                continue;
            };
            let Some((method, target)) = read_request_target(&mut sock).await else {
                continue;
            };
            let (status, callback) = classify(&method, &target, state);
            match callback {
                Some(cb) => {
                    respond(&mut sock, status, DONE_PAGE).await;
                    return cb;
                }
                None => respond(&mut sock, status, "").await,
            }
        }
    };
    tokio::select! {
        cb = serve => Ok(cb),
        _ = cancel.cancelled() => Err(WaitError::Cancelled),
        _ = tokio::time::sleep(timeout) => Err(WaitError::TimedOut),
    }
}

/// Tokens of one sign-in or refresh.
pub struct TokenSet {
    pub access: Secret,
    pub refresh: Option<Secret>,
}

impl fmt::Debug for TokenSet {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("TokenSet([redacted])")
    }
}

#[derive(Deserialize)]
pub struct TokenResponse {
    access_token: String,
    #[serde(default)]
    refresh_token: Option<String>,
}

impl From<TokenResponse> for TokenSet {
    fn from(r: TokenResponse) -> Self {
        TokenSet {
            access: Secret::new(r.access_token),
            refresh: r.refresh_token.filter(|t| !t.is_empty()).map(Secret::new),
        }
    }
}

/// An OAuth error answer. The description is only inspected, never shown.
#[derive(Deserialize, Default)]
pub struct OAuthErrorBody {
    #[serde(default)]
    pub error: String,
    #[serde(default)]
    pub error_description: String,
}

/// Kinds of failure the caller maps to its error codes.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum OAuthFailure {
    Denied,
    AdminApproval,
    SignInExpired,
    Other,
}

pub fn classify_oauth_error(error: &str, description: &str) -> OAuthFailure {
    let d = description.trim_start();
    if ["AADSTS65001", "AADSTS90094", "AADSTS90095"]
        .iter()
        .any(|p| d.starts_with(p))
    {
        OAuthFailure::AdminApproval
    } else if error == "access_denied" {
        OAuthFailure::Denied
    } else if error == "invalid_grant" {
        OAuthFailure::SignInExpired
    } else {
        OAuthFailure::Other
    }
}

/// Whether a token refresh failed because the sign-in lacks consent for the scopes asked
/// (used on the read path only, where it means "sign in again to read mail").
pub fn is_consent_failure(error: &str, description: &str) -> bool {
    matches!(
        error,
        "consent_required" | "interaction_required" | "invalid_scope"
    ) || description.contains("AADSTS65001")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn challenge_matches_the_rfc7636_example() {
        // Verifier and challenge from RFC 7636 appendix B.
        assert_eq!(
            challenge_for("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn generated_pkce_is_long_random_and_consistent() {
        let a = Pkce::generate().unwrap();
        let b = Pkce::generate().unwrap();
        assert!(a.verifier.expose().len() >= 43);
        assert_ne!(a.verifier, b.verifier);
        assert_eq!(a.challenge, challenge_for(a.verifier.expose()));
        assert!(random_token(32).unwrap().len() >= 43);
    }

    #[test]
    fn guid_check() {
        assert!(is_guid("0a1b2c3d-4e5f-6789-abcd-ef0123456789"));
        assert!(!is_guid("0a1b2c3d4e5f6789abcdef0123456789"));
        assert!(!is_guid("0a1b2c3d-4e5f-6789-abcd-ef012345678g"));
        assert!(!is_guid("0a1b2c3d-4e5f-6789-abcd-ef0123456789 "));
        assert!(!is_guid(""));
    }

    #[test]
    fn authorize_url_carries_pkce_state_and_scopes() {
        let u = authorize_url(
            AUTHORIZE_URL,
            "0a1b2c3d-4e5f-6789-abcd-ef0123456789",
            "http://localhost:5555",
            "STATE1",
            "CHAL1",
            SCOPES,
        )
        .unwrap();
        let url = url::Url::parse(&u).unwrap();
        let q: std::collections::HashMap<_, _> = url.query_pairs().into_owned().collect();
        assert_eq!(url.host_str(), Some("login.microsoftonline.com"));
        assert_eq!(q["code_challenge_method"], "S256");
        assert_eq!(q["code_challenge"], "CHAL1");
        assert_eq!(q["state"], "STATE1");
        assert_eq!(q["prompt"], "select_account");
        assert_eq!(q["redirect_uri"], "http://localhost:5555");
        assert_eq!(q["scope"], SCOPES);
        assert_eq!(q["response_type"], "code");
    }

    #[test]
    fn authorize_url_asks_for_read_scopes_only_when_given() {
        let u = authorize_url(
            AUTHORIZE_URL,
            "id",
            "http://localhost:1",
            "S",
            "C",
            READ_SCOPES,
        )
        .unwrap();
        let url = url::Url::parse(&u).unwrap();
        let q: std::collections::HashMap<_, _> = url.query_pairs().into_owned().collect();
        assert_eq!(q["scope"], READ_SCOPES);
        assert!(q["scope"].contains("Mail.Read"));
        assert!(!SCOPES.contains("Mail.Read"));
        assert!(READ_SCOPES.starts_with(SCOPES.trim_end_matches(" offline_access")));
    }

    #[test]
    fn consent_failures_on_read_are_recognised() {
        assert!(is_consent_failure("consent_required", ""));
        assert!(is_consent_failure("interaction_required", "x"));
        assert!(is_consent_failure("invalid_scope", "x"));
        assert!(is_consent_failure(
            "invalid_grant",
            "AADSTS65001: no consent"
        ));
        assert!(is_consent_failure(
            "invalid_request",
            "  AADSTS65001: no consent"
        ));
        assert!(!is_consent_failure("invalid_grant", "AADSTS70000"));
        assert!(!is_consent_failure("server_error", ""));
    }

    #[test]
    fn secrets_do_not_print() {
        let s = Secret::new("MARK-SECRET-1");
        let t = TokenSet {
            access: Secret::new("MARK-ACCESS"),
            refresh: Some(Secret::new("MARK-REFRESH")),
        };
        let out = format!("{s:?} {t:?} {:?}", Callback::Code(Secret::new("MARK-CODE")));
        assert!(!out.contains("MARK"), "{out}");
    }

    #[test]
    fn oauth_errors_are_classified() {
        use OAuthFailure::*;
        assert_eq!(classify_oauth_error("access_denied", "x"), Denied);
        assert_eq!(
            classify_oauth_error("invalid_grant", "AADSTS70000"),
            SignInExpired
        );
        for p in ["AADSTS65001", "AADSTS90094", "AADSTS90095"] {
            assert_eq!(
                classify_oauth_error("invalid_request", &format!("{p}: need an admin")),
                AdminApproval
            );
        }
        assert_eq!(classify_oauth_error("server_error", ""), Other);
    }

    async fn get(port: u16, target: &str) -> String {
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(format!("GET {target} HTTP/1.1\r\nHost: localhost\r\n\r\n").as_bytes())
            .await
            .unwrap();
        let mut out = String::new();
        let _ = s.read_to_string(&mut out).await;
        out
    }

    #[tokio::test]
    async fn callback_ignores_noise_and_serves_one_valid_request_then_releases_the_port() {
        let l = Loopback::bind().await.unwrap();
        let port = l.port;
        let cancel = CancellationToken::new();
        let waiter = tokio::spawn(async move {
            wait_for_callback(l, "GOODSTATE", Duration::from_secs(20), &cancel).await
        });
        assert!(get(port, "/favicon.ico").await.starts_with("HTTP/1.1 404"));
        assert!(get(port, "/?code=ABC&state=WRONG")
            .await
            .starts_with("HTTP/1.1 400"));
        assert!(get(port, "/?code=ABC").await.starts_with("HTTP/1.1 400"));
        assert!(!waiter.is_finished(), "noise must not end the wait");
        let page = get(port, "/?code=THE-CODE&state=GOODSTATE&x=%3Cscript%3E").await;
        assert!(page.starts_with("HTTP/1.1 200"));
        assert!(page.contains("return to fin-app"));
        assert!(
            !page.contains("script") && !page.contains("THE-CODE") && !page.contains("GOODSTATE")
        );
        match waiter.await.unwrap().unwrap() {
            Callback::Code(c) => assert_eq!(c.expose(), "THE-CODE"),
            other => panic!("unexpected {other:?}"),
        }
        // The port is free again.
        TcpListener::bind(("127.0.0.1", port))
            .await
            .expect("port released");
    }

    #[tokio::test]
    async fn error_callback_is_reported_with_its_description() {
        let l = Loopback::bind().await.unwrap();
        let port = l.port;
        let cancel = CancellationToken::new();
        let waiter = tokio::spawn(async move {
            wait_for_callback(l, "S1", Duration::from_secs(20), &cancel).await
        });
        get(
            port,
            "/?error=access_denied&error_description=nope&state=S1",
        )
        .await;
        match waiter.await.unwrap().unwrap() {
            Callback::Error { error, description } => {
                assert_eq!(error, "access_denied");
                assert_eq!(description, "nope");
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[tokio::test]
    async fn timeout_and_cancel_end_the_wait_and_free_the_port() {
        let l = Loopback::bind().await.unwrap();
        let port = l.port;
        let r =
            wait_for_callback(l, "S", Duration::from_millis(50), &CancellationToken::new()).await;
        assert_eq!(r.unwrap_err(), WaitError::TimedOut);
        TcpListener::bind(("127.0.0.1", port))
            .await
            .expect("port released");

        let l = Loopback::bind().await.unwrap();
        let port = l.port;
        let cancel = CancellationToken::new();
        let c2 = cancel.clone();
        let h =
            tokio::spawn(
                async move { wait_for_callback(l, "S", Duration::from_secs(20), &c2).await },
            );
        cancel.cancel();
        assert_eq!(h.await.unwrap().unwrap_err(), WaitError::Cancelled);
        TcpListener::bind(("127.0.0.1", port))
            .await
            .expect("port released");
    }

    #[tokio::test]
    async fn listens_only_on_loopback() {
        let l = Loopback::bind().await.unwrap();
        assert!(l.v4.local_addr().unwrap().ip().is_loopback());
        if let Some(v6) = &l.v6 {
            assert!(v6.local_addr().unwrap().ip().is_loopback());
            assert_eq!(v6.local_addr().unwrap().port(), l.port);
        }
        assert_eq!(l.redirect_uri(), format!("http://localhost:{}", l.port));
    }
}
