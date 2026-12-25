//! The Rust side of the data-brokers IPC contract. `tests/fixtures/data-brokers-ipc.json` is also
//! read by `tests/data-brokers-ipc.test.ts`; a renamed command, argument, field or error code
//! fails on whichever side moved.

use serde_json::Value;

use crate::data_brokers::{
    DataBrokersError, ErrorCode, ExportFile, ExportRead, ExportSkipped, KeyStatus, TavilyHit,
    TavilySearchResult,
};

const FIXTURE: &str = include_str!("../../tests/fixtures/data-brokers-ipc.json");
const SOURCE: &str = include_str!("data_brokers.rs");
const LIB_SOURCE: &str = include_str!("lib.rs");

fn fixture() -> Value {
    serde_json::from_str(FIXTURE).expect("fixture is valid JSON")
}

/// Every variant; the `match` stops compiling when a variant is added without a line here.
fn all_codes() -> Vec<ErrorCode> {
    use ErrorCode::*;
    let all = vec![
        NoKey,
        InvalidKey,
        Quota,
        Busy,
        Offline,
        Rejected,
        TooLarge,
        InvalidRequest,
        StoreFailed,
    ];
    for c in &all {
        match c {
            NoKey | InvalidKey | Quota | Busy | Offline | Rejected | TooLarge | InvalidRequest
            | StoreFailed => {}
        }
    }
    all
}

#[test]
fn every_error_code_matches_its_fixture_entry_exactly() {
    let fx = fixture();
    let entries = fx["errors"].as_array().unwrap();
    let codes = all_codes();
    assert_eq!(entries.len(), codes.len());
    for code in codes {
        let json = serde_json::to_value(DataBrokersError::new(code)).unwrap();
        let name = json["code"].as_str().unwrap().to_string();
        let entry = entries
            .iter()
            .find(|e| e["code"] == name.as_str())
            .unwrap_or_else(|| panic!("fixture has no entry for code {name}"));
        assert_eq!(&json, entry, "serialized {name} differs from the fixture");
    }
}

/// The parameter names of `pub [async] fn name(...)`, as written in data_brokers.rs.
fn params_of(name: &str) -> Vec<String> {
    let start = SOURCE
        .find(&format!("fn {name}("))
        .unwrap_or_else(|| panic!("command {name} is not defined in data_brokers.rs"))
        + format!("fn {name}(").len();
    let (mut depth, mut end) = (0i32, start);
    for (i, c) in SOURCE[start..].char_indices() {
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
    for c in SOURCE[start..end].chars().chain(std::iter::once(',')) {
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
    assert_eq!(commands.len(), 6);
    for (name, spec) in commands {
        assert!(name.starts_with("data_brokers_"), "{name}");
        assert!(
            LIB_SOURCE.contains(&format!("data_brokers::{name}")),
            "{name} is not registered in lib.rs"
        );
        // Tauri injects `state`; everything else arrives from the page, camelCased.
        let mut got: Vec<String> = params_of(name)
            .into_iter()
            .filter(|p| !matches!(p.as_str(), "app" | "state"))
            .map(|p| camel(&p))
            .collect();
        got.sort();
        let mut expected: Vec<String> = match spec["args"].as_object() {
            Some(o) => o.keys().cloned().collect(),
            None => vec![],
        };
        expected.sort();
        assert_eq!(got, expected, "arguments of {name}");
    }
}

#[test]
fn every_data_brokers_command_in_the_source_is_in_the_fixture() {
    let fx = fixture();
    let commands = fx["commands"].as_object().unwrap();
    let mut defined = 0;
    for line in SOURCE.lines() {
        if let Some(rest) = line.strip_prefix("pub async fn data_brokers_") {
            let name = format!("data_brokers_{}", rest.split('(').next().unwrap());
            assert!(commands.contains_key(&name), "{name} missing from fixture");
            defined += 1;
        }
    }
    assert_eq!(defined, commands.len());
}

fn s(v: &Value) -> String {
    v.as_str().unwrap().to_string()
}

#[test]
fn the_results_serialize_to_the_fixture_results() {
    let fx = fixture();
    let c = &fx["commands"];
    assert_eq!(
        serde_json::to_value(KeyStatus { stored: true }).unwrap(),
        c["data_brokers_tavily_key_status"]["result"]
    );
    let r = &c["data_brokers_tavily_search"]["result"];
    let results = r["results"]
        .as_array()
        .unwrap()
        .iter()
        .map(|h| TavilyHit {
            url: s(&h["url"]),
            title: s(&h["title"]),
            content: s(&h["content"]),
            raw_content: h["rawContent"].as_str().map(str::to_string),
        })
        .collect();
    let search = TavilySearchResult {
        results,
        dropped: r["dropped"].as_u64().unwrap() as u32,
        truncated: r["truncated"].as_bool().unwrap(),
    };
    assert_eq!(serde_json::to_value(search).unwrap(), *r);
    // The catalog command returns the body text only.
    assert!(c["data_brokers_fetch_catalog"]["result"].is_string());
    assert!(c["data_brokers_fetch_catalog"]["args"].is_null());
    let e = &c["data_brokers_read_export"]["result"];
    let export = ExportRead {
        files: e["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| ExportFile {
                path: s(&f["path"]),
                text: s(&f["text"]),
            })
            .collect(),
        skipped: e["skipped"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| ExportSkipped {
                path: s(&f["path"]),
                reason: s(&f["reason"]),
            })
            .collect(),
    };
    assert_eq!(serde_json::to_value(export).unwrap(), *e);
}
