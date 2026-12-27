//! The Rust side of the Outlook IPC contract. `tests/fixtures/outlook-ipc.json` is also read by
//! `tests/outlook-ipc.test.ts`; a renamed command, argument, field or error code fails on
//! whichever side moved.

use serde_json::Value;

use crate::outlook::{ConnectResult, ErrorCode, OutlookError, OutlookMessage};

const FIXTURE: &str = include_str!("../../tests/fixtures/outlook-ipc.json");
const OUTLOOK_SOURCE: &str = include_str!("outlook.rs");
const LIB_SOURCE: &str = include_str!("lib.rs");

fn fixture() -> Value {
    serde_json::from_str(FIXTURE).expect("fixture is valid JSON")
}

/// Every variant; the `match` stops compiling when a variant is added without a line here.
fn all_codes() -> Vec<ErrorCode> {
    use ErrorCode::*;
    let all = vec![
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
    ];
    for c in &all {
        match c {
            InvalidClientId | Cancelled | Timeout | Denied | AdminApproval | SignInExpired
            | NoPasswordStore | Offline | Busy | TooLarge | BadAttachment | BadAddress
            | SendUnknown | Rejected | NeedsReadPermission => {}
        }
    }
    all
}

#[test]
fn every_error_code_matches_its_fixture_entry_exactly() {
    let fx = fixture();
    let entries = fx["errors"].as_array().unwrap();
    let codes = all_codes();
    assert_eq!(
        entries.len(),
        codes.len(),
        "fixture and ErrorCode disagree on how many codes exist"
    );
    for code in codes {
        let json = serde_json::to_value(OutlookError::new(code)).unwrap();
        let name = json["code"].as_str().unwrap().to_string();
        let entry = entries
            .iter()
            .find(|e| e["code"] == name.as_str())
            .unwrap_or_else(|| panic!("fixture has no entry for code {name}"));
        assert_eq!(&json, entry, "serialized {name} differs from the fixture");
    }
}

#[test]
fn busy_with_a_wait_serializes_retry_after_secs() {
    let fx = fixture();
    let err = OutlookError {
        retry_after_secs: Some(30),
        ..OutlookError::new(ErrorCode::Busy)
    };
    assert_eq!(serde_json::to_value(err).unwrap(), fx["busyWithWait"]);
}

#[test]
fn the_send_message_in_the_fixture_deserializes_field_for_field() {
    let fx = fixture();
    let args = &fx["commands"]["outlook_send"]["args"];
    let msg: OutlookMessage = serde_json::from_value(args["message"].clone()).unwrap();
    let strings = |v: &Value| -> Vec<String> {
        v.as_array()
            .unwrap()
            .iter()
            .map(|s| s.as_str().unwrap().to_string())
            .collect()
    };
    assert_eq!(msg.to, strings(&args["message"]["to"]));
    assert_eq!(msg.cc, strings(&args["message"]["cc"]));
    assert_eq!(msg.attachments, strings(&args["message"]["attachments"]));
    assert_eq!(msg.subject, args["message"]["subject"].as_str().unwrap());
    assert_eq!(msg.body, args["message"]["body"].as_str().unwrap());
    assert!(!msg.to.is_empty() && !msg.cc.is_empty() && !msg.attachments.is_empty());
}

#[test]
fn the_tracked_send_message_and_result_match_the_fixture() {
    use crate::outlook::SendOutcome;
    let fx = fixture();
    let msg: OutlookMessage = serde_json::from_value(fx["sendTracked"]["message"].clone()).unwrap();
    assert_eq!(msg.tracking_ref.as_deref(), Some("0a1b2c3d4e"));
    // An untracked message (no trackingRef) still deserializes.
    let plain: OutlookMessage =
        serde_json::from_value(fx["commands"]["outlook_send"]["args"]["message"].clone()).unwrap();
    assert_eq!(plain.tracking_ref, None);
    let found = SendOutcome {
        internet_message_id: Some("<sent-0001@outlook.test>".into()),
        conversation_id: None,
    };
    assert_eq!(
        serde_json::to_value(found).unwrap(),
        fx["sendTracked"]["result"]
    );
    assert_eq!(
        serde_json::to_value(SendOutcome::default()).unwrap(),
        fx["commands"]["outlook_send"]["result"]
    );
}

#[test]
fn the_connect_result_serializes_to_the_fixture_result() {
    let fx = fixture();
    let result = ConnectResult {
        address: "pat@example.com".into(),
        name: Some("Pat Example".into()),
    };
    assert_eq!(
        serde_json::to_value(result).unwrap(),
        fx["commands"]["outlook_connect"]["result"]
    );
}

/// The parameter names of `pub [async] fn name(...)`, as written in outlook.rs.
fn params_of(name: &str) -> Vec<String> {
    let start = OUTLOOK_SOURCE
        .find(&format!("fn {name}("))
        .unwrap_or_else(|| panic!("command {name} is not defined in outlook.rs"))
        + format!("fn {name}(").len();
    let (mut depth, mut end) = (0i32, start);
    for (i, c) in OUTLOOK_SOURCE[start..].char_indices() {
        match c {
            '(' | '<' | '[' => depth += 1,
            '>' | ']' => depth -= 1,
            ')' if depth == 0 => {
                end = start + i;
                break;
            }
            ')' => depth -= 1,
            _ => {}
        }
    }
    let mut names = Vec::new();
    let mut depth = 0i32;
    let mut piece = String::new();
    for c in OUTLOOK_SOURCE[start..end]
        .chars()
        .chain(std::iter::once(','))
    {
        match c {
            '(' | '<' | '[' => depth += 1,
            ')' | '>' | ']' => depth -= 1,
            ',' if depth == 0 => {
                if let Some((n, _)) = piece.split_once(':') {
                    names.push(n.trim().to_string());
                }
                piece.clear();
                continue;
            }
            _ => {}
        }
        piece.push(c);
    }
    names
}

fn camel(snake: &str) -> String {
    let mut out = String::new();
    let mut up = false;
    for c in snake.chars() {
        if c == '_' {
            up = true;
        } else if up {
            out.push(c.to_ascii_uppercase());
            up = false;
        } else {
            out.push(c);
        }
    }
    out
}

#[test]
fn each_command_exists_is_registered_and_takes_the_fixture_arguments() {
    let fx = fixture();
    let commands = fx["commands"].as_object().unwrap();
    assert_eq!(commands.len(), 9);
    for (name, spec) in commands {
        assert!(
            LIB_SOURCE.contains(&format!("outlook::{name}")),
            "{name} is not registered in lib.rs"
        );
        // Tauri injects these; everything else arrives from the page, camelCased.
        let from_page: Vec<String> = params_of(name)
            .into_iter()
            .filter(|p| !matches!(p.as_str(), "app" | "state" | "book"))
            .map(|p| camel(&p))
            .collect();
        let mut expected: Vec<String> = match spec["args"].as_object() {
            Some(o) => o.keys().cloned().collect(),
            None => vec![],
        };
        // Optional arguments the page may leave out are listed in `optionalArgs`; a Rust
        // parameter is accepted when it is in `args` or listed there, and no other.
        let optional: Vec<String> = spec["optionalArgs"]
            .as_array()
            .map(|a| a.iter().map(|v| v.as_str().unwrap().to_string()).collect())
            .unwrap_or_default();
        for o in &optional {
            assert!(
                !expected.contains(o),
                "{name}: {o} is both in args and optionalArgs"
            );
            assert!(
                from_page.contains(o),
                "{name}: optional {o} is not a parameter"
            );
        }
        expected.extend(optional);
        expected.sort();
        let mut got = from_page;
        got.sort();
        assert_eq!(got, expected, "arguments of {name}");
    }
}

#[test]
fn the_list_result_serializes_to_the_fixture_result() {
    use crate::outlook::{InboxHeader, InboxMessage, ListResult};
    let fx = fixture();
    let m = &fx["commands"]["outlook_list_messages"]["result"]["messages"][0];
    let result = ListResult {
        messages: vec![InboxMessage {
            id: m["id"].as_str().unwrap().into(),
            internet_message_id: Some(m["internetMessageId"].as_str().unwrap().into()),
            conversation_id: None,
            subject: m["subject"].as_str().unwrap().into(),
            from_address: m["fromAddress"].as_str().unwrap().into(),
            from_name: Some(m["fromName"].as_str().unwrap().into()),
            received_at: m["receivedAt"].as_str().unwrap().into(),
            body_type: m["bodyType"].as_str().unwrap().into(),
            body: m["body"].as_str().unwrap().into(),
            headers: m["headers"]
                .as_array()
                .unwrap()
                .iter()
                .map(|h| InboxHeader {
                    name: h["name"].as_str().unwrap().into(),
                    value: h["value"].as_str().unwrap().into(),
                })
                .collect(),
            in_reply_to: m["inReplyTo"].as_str().map(Into::into),
            references: m["references"].as_str().map(Into::into),
            folder: m["folder"].as_str().unwrap().into(),
            truncated: m["truncated"].as_bool().unwrap(),
        }],
        more: fx["commands"]["outlook_list_messages"]["result"]["more"]
            .as_bool()
            .unwrap(),
    };
    assert_eq!(
        serde_json::to_value(result).unwrap(),
        fx["commands"]["outlook_list_messages"]["result"]
    );
}
