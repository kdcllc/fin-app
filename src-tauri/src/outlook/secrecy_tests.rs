//! Secrecy: no authorization code, verifier, token or server answer reaches an error message,
//! `Display`, `Debug`, the JSON a command returns, or the password store (beyond the refresh
//! token it exists to keep). Every server answer here carries marker text, and the token step
//! succeeds in most cases so the later steps (/me, /sendMail, refresh) are reached.

use super::*;
use crate::outlook_store::testing::MemoryStore;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

const M_CODE: &str = "MARKCODE-5a1f";
const M_ACC: &str = "MARKACCESS-7c2d";
const M_REF: &str = "MARKREFRESH-1-9e44";
const M_REF2: &str = "MARKREFRESH-2-3b70";
const M_STORED: &str = "MARKSTORED-d6a8";
const M_BODY: &str = "MARKBODY-42ef";
const M_MSG: &str = "MARKMSG-0b9c";
const ID: &str = "conn-secrecy-01";
const GUID: &str = "0a1b2c3d-4e5f-6789-abcd-ef0123456789";

struct Case {
    name: &'static str,
    auth: (u16, String),
    me: (u16, String),
    refresh: (u16, String),
    send: (u16, String),
    retry_after: bool,
}

fn tok(access: &str, refresh: &str) -> String {
    format!(r#"{{"access_token":"{access}","refresh_token":"{refresh}","expires_in":3600}}"#)
}

fn marker_error(kind: &str) -> String {
    format!(
        r#"{{"error":"{kind}","error_description":"AADSTS70000 {M_BODY}","details":{{"code":"x","message":"{M_BODY}"}},"access_token":"{M_BODY}","refresh_token":"{M_BODY}"}}"#
    )
}

fn cases() -> Vec<Case> {
    let good_auth = || (200, tok(M_ACC, M_REF));
    let good_refresh = || (200, tok(M_ACC, M_REF2));
    let mut v = vec![];
    for (name, status) in [
        ("400 after a good token step", 400u16),
        ("500 after a good token step", 500),
        ("401 after a good token step", 401),
        ("413 after a good token step", 413),
        ("302 after a good token step", 302),
        ("429 with a wait", 429),
        ("503 with a wait", 503),
    ] {
        v.push(Case {
            name,
            auth: good_auth(),
            me: (status, format!("{M_BODY} raw body of {status}")),
            refresh: good_refresh(),
            send: (status, format!("{M_BODY} raw body of {status}")),
            retry_after: matches!(status, 429 | 503),
        });
    }
    v.push(Case {
        name: "JSON error bodies after a good token step",
        auth: good_auth(),
        me: (400, marker_error("invalid_request")),
        refresh: good_refresh(),
        send: (500, marker_error("server_error")),
        retry_after: false,
    });
    v.push(Case {
        name: "profile without an address, odd send answer",
        auth: good_auth(),
        me: (
            200,
            format!(r#"{{"displayName":"{M_BODY}","mail":" ","userPrincipalName":""}}"#),
        ),
        refresh: good_refresh(),
        send: (200, format!("{M_BODY} 200 not 202")),
        retry_after: false,
    });
    for (name, status) in [("token 400", 400u16), ("token 500", 500)] {
        v.push(Case {
            name,
            auth: (status, marker_error("invalid_grant")),
            me: (200, M_BODY.into()),
            refresh: (status, marker_error("invalid_grant")),
            send: (200, M_BODY.into()),
            retry_after: false,
        });
    }
    v.push(Case {
        name: "token answer that is not JSON",
        auth: (200, format!("{M_BODY} not json")),
        me: (200, M_BODY.into()),
        refresh: (200, format!("{M_BODY} not json")),
        send: (200, M_BODY.into()),
        retry_after: false,
    });
    v.push(Case {
        name: "success",
        auth: good_auth(),
        me: (
            200,
            r#"{"displayName":"Pat Example","mail":"pat@example.com"}"#.into(),
        ),
        refresh: good_refresh(),
        send: (202, String::new()),
        retry_after: false,
    });
    v
}

struct Server {
    base: String,
    seen: Arc<Mutex<Vec<(String, String)>>>,
}

impl Server {
    fn count(&self, path: &str) -> usize {
        self.seen
            .lock()
            .unwrap()
            .iter()
            .filter(|(p, _)| p == path)
            .count()
    }
    /// The code verifiers the app sent to /token.
    fn verifiers(&self) -> Vec<String> {
        self.seen
            .lock()
            .unwrap()
            .iter()
            .filter(|(p, _)| p == "/token")
            .flat_map(|(_, body)| {
                url::form_urlencoded::parse(body.as_bytes())
                    .filter(|(k, _)| k == "code_verifier")
                    .map(|(_, v)| v.into_owned())
                    .collect::<Vec<_>>()
            })
            .collect()
    }
}

async fn serve(case: Arc<Case>) -> Server {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let seen: Arc<Mutex<Vec<(String, String)>>> = Arc::default();
    let log = Arc::clone(&seen);
    tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let (log, case) = (Arc::clone(&log), Arc::clone(&case));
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
                let path = head
                    .lines()
                    .next()
                    .unwrap_or("")
                    .split_whitespace()
                    .nth(1)
                    .unwrap_or("")
                    .split('?')
                    .next()
                    .unwrap_or("")
                    .to_string();
                let body = String::from_utf8_lossy(&buf[head_end..]).into_owned();
                log.lock().unwrap().push((path.clone(), body.clone()));
                let (status, answer) = match path.as_str() {
                    "/token" if body.contains("authorization_code") => case.auth.clone(),
                    "/token" => case.refresh.clone(),
                    "/v1.0/me" => case.me.clone(),
                    "/v1.0/me/sendMail" => case.send.clone(),
                    _ => (404, "{}".into()),
                };
                let retry = if case.retry_after {
                    "Retry-After: 7\r\n"
                } else {
                    ""
                };
                let out = format!(
                    "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{retry}Connection: close\r\n\r\n{answer}",
                    answer.len()
                );
                let _ = sock.write_all(out.as_bytes()).await;
                let _ = sock.shutdown().await;
            });
        }
    });
    Server { base, seen }
}

/// Sends the authorization code (a marker) to the redirect the app opened.
fn browser(url: &str) -> Result<(), String> {
    let parsed = url::Url::parse(url).unwrap();
    let q: std::collections::HashMap<_, _> = parsed.query_pairs().into_owned().collect();
    let port = url::Url::parse(&q["redirect_uri"]).unwrap().port().unwrap();
    let state = q["state"].clone();
    std::thread::spawn(move || {
        use std::io::{Read, Write};
        let mut s = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
        write!(
            s,
            "GET /?code={M_CODE}&state={state} HTTP/1.1\r\nHost: localhost\r\n\r\n"
        )
        .unwrap();
        let mut out = String::new();
        let _ = s.read_to_string(&mut out);
    });
    Ok(())
}

fn env(server: &Server, store: &Arc<MemoryStore>) -> Env {
    let s: Arc<dyn SecretStore> = store.clone();
    Env::for_test(&server.base, s, Duration::from_secs(20))
}

fn secrets(server: &Server) -> Vec<String> {
    let mut all: Vec<String> = [M_CODE, M_ACC, M_REF, M_REF2, M_STORED, M_BODY, M_MSG]
        .iter()
        .map(|s| s.to_string())
        .collect();
    all.extend(server.verifiers());
    all
}

fn outputs_of_error(e: &OutlookError) -> Vec<String> {
    vec![
        format!("{e:?}"),
        format!("{e}"),
        e.message.clone(),
        serde_json::to_string(e).unwrap(),
    ]
}

fn assert_clean(case: &str, step: &str, outputs: &[String], secrets: &[String]) {
    for o in outputs {
        for (i, s) in secrets.iter().enumerate() {
            assert!(
                !o.contains(s.as_str()),
                "case `{case}`, {step}: secret #{i} reached an output: {o}"
            );
        }
        assert!(
            !o.contains("raw body"),
            "case `{case}`, {step}: a server answer reached an output: {o}"
        );
    }
}

/// What the store may hold: only the refresh tokens it is there to keep.
fn assert_store_clean(case: &str, store: &MemoryStore, secrets: &[String], allowed: &[&str]) {
    let map = store.map.lock().unwrap();
    for bytes in map.values() {
        let text = String::from_utf8_lossy(bytes).into_owned();
        for s in secrets.iter().filter(|s| !allowed.contains(&s.as_str())) {
            assert!(
                !text.contains(s.as_str()),
                "case `{case}`: a secret was written to the store"
            );
        }
    }
}

#[tokio::test]
async fn connect_never_shows_a_code_verifier_token_or_server_answer() {
    for case in cases() {
        let name = case.name;
        let reaches_me = case.auth.0 == 200 && case.auth.1.contains("access_token");
        let succeeds = name == "success";
        let server = serve(Arc::new(case)).await;
        let store = Arc::new(MemoryStore::default());
        let result = connect(
            &env(&server, &store),
            &OutlookState::default(),
            &browser,
            GUID,
            ID,
        )
        .await;
        let secrets = secrets(&server);
        assert!(
            server.verifiers().iter().any(|v| v.len() >= 40),
            "case `{name}`: the token step never saw a verifier, so the test proves nothing"
        );
        if reaches_me {
            assert_eq!(
                server.count("/v1.0/me"),
                1,
                "case `{name}`: /me not reached"
            );
        }
        match result {
            Ok(r) => {
                assert!(succeeds, "case `{name}` unexpectedly connected");
                let out = vec![format!("{r:?}"), serde_json::to_string(&r).unwrap()];
                assert_clean(name, "connect result", &out, &secrets);
                assert_eq!(
                    vault::load_token(&*store, ID).unwrap().as_deref(),
                    Some(M_REF)
                );
                assert_store_clean(name, &store, &secrets, &[M_REF]);
            }
            Err(e) => {
                assert!(!succeeds, "the success case failed: {e}");
                assert_clean(name, "connect error", &outputs_of_error(&e), &secrets);
                assert!(
                    store.map.lock().unwrap().is_empty(),
                    "case `{name}`: a failed sign-in left something in the store"
                );
            }
        }
    }
}

#[tokio::test]
async fn send_never_shows_a_token_or_server_answer_and_keeps_only_refresh_tokens() {
    for case in cases() {
        let name = case.name;
        let reaches_send = case.refresh.0 == 200 && case.refresh.1.contains("access_token");
        let succeeds = name == "success";
        let server = serve(Arc::new(case)).await;
        let store = Arc::new(MemoryStore::default());
        vault::save_token(&*store, ID, M_STORED).unwrap();
        let message = OutlookMessage {
            to: vec!["client@example.com".into()],
            cc: vec![],
            subject: M_MSG.into(),
            body: M_MSG.into(),
            attachments: vec![],
            send_as: None,
            tracking_ref: None,
        };
        let result = send(&env(&server, &store), GUID, ID, &message, None).await;
        let secrets = secrets(&server);
        if reaches_send {
            assert!(
                server.count("/v1.0/me/sendMail") >= 1,
                "case `{name}`: sendMail not reached"
            );
        }
        match result {
            Ok(()) => assert!(succeeds, "case `{name}` unexpectedly sent"),
            Err(e) => {
                assert!(!succeeds, "the success case failed: {e}");
                // The subject and body are the user's own text, not secrets, but they must not
                // leak into errors either.
                assert_clean(name, "send error", &outputs_of_error(&e), &secrets);
            }
        }
        // The refresh tokens are the only secrets the store may hold.
        assert_store_clean(name, &store, &secrets, &[M_STORED, M_REF2]);
    }
}

#[tokio::test]
async fn a_denied_callback_with_marker_text_does_not_show_it() {
    let server = serve(Arc::new(Case {
        name: "denied",
        auth: (400, marker_error("invalid_grant")),
        me: (200, M_BODY.into()),
        refresh: (400, marker_error("invalid_grant")),
        send: (200, M_BODY.into()),
        retry_after: false,
    }))
    .await;
    let store = Arc::new(MemoryStore::default());
    let denied = |url: &str| -> Result<(), String> {
        let parsed = url::Url::parse(url).unwrap();
        let q: std::collections::HashMap<_, _> = parsed.query_pairs().into_owned().collect();
        let port = url::Url::parse(&q["redirect_uri"]).unwrap().port().unwrap();
        let state = q["state"].clone();
        std::thread::spawn(move || {
            use std::io::{Read, Write};
            let mut s = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
            write!(
                s,
                "GET /?error=access_denied&error_description={M_BODY}&state={state} HTTP/1.1\r\nHost: localhost\r\n\r\n"
            )
            .unwrap();
            let mut out = String::new();
            let _ = s.read_to_string(&mut out);
        });
        Ok(())
    };
    let e = connect(
        &env(&server, &store),
        &OutlookState::default(),
        &denied,
        GUID,
        ID,
    )
    .await
    .unwrap_err();
    assert_eq!(e.code, ErrorCode::Denied);
    assert_clean(
        "denied",
        "callback error",
        &outputs_of_error(&e),
        &secrets(&server),
    );
    assert_eq!(
        server.count("/token"),
        0,
        "nothing is exchanged after a denial"
    );
    assert!(store.map.lock().unwrap().is_empty());
}
