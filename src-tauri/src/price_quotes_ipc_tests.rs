//! The Rust side of the price quotes IPC contract. `tests/fixtures/price-quotes-ipc.json` is
//! also read by `tests/price-quotes-ipc.test.ts`; a renamed command, argument, field or code
//! fails on whichever side moved.

use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;

use crate::price_quotes::{
    ErrorCode, Failure, FailureCode, FetchResult, KeyStatus, Provider, QuoteError, UsageReport,
    UsageRow,
};

const FIXTURE: &str = include_str!("../../tests/fixtures/price-quotes-ipc.json");
const SOURCE: &str = include_str!("price_quotes.rs");
const LIB_SOURCE: &str = include_str!("lib.rs");

fn fixture() -> Value {
    serde_json::from_str(FIXTURE).expect("fixture is valid JSON")
}

/// Every command-error variant; the `match` stops compiling when one is added without a line.
fn all_codes() -> Vec<ErrorCode> {
    use ErrorCode::*;
    let all = vec![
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
    ];
    for c in &all {
        match c {
            InvalidInput | NoKey | NoPasswordStore | BookReadOnly | BudgetExhausted
            | RateLimited | Unauthorized | Offline | BadResponse | Failed => {}
        }
    }
    all
}

/// Every per-symbol failure variant, exhaustively.
fn all_failure_codes() -> Vec<FailureCode> {
    use FailureCode::*;
    let all = vec![
        NotFound,
        NoPrice,
        NotAvailable,
        BadResponse,
        BudgetExhausted,
    ];
    for c in &all {
        match c {
            NotFound | NoPrice | NotAvailable | BadResponse | BudgetExhausted => {}
        }
    }
    all
}

fn round_trip<T: Serialize + DeserializeOwned>(value: &Value, what: &str) {
    let parsed: T = serde_json::from_value(value.clone())
        .unwrap_or_else(|e| panic!("{what} does not deserialize: {e}"));
    assert_eq!(
        &serde_json::to_value(parsed).unwrap(),
        value,
        "{what} does not serialize back to the fixture"
    );
}

#[test]
fn price_quotes_ipc_every_error_code_matches_its_fixture_entry_exactly() {
    let fx = fixture();
    let entries = fx["errors"].as_array().unwrap();
    let codes = all_codes();
    assert_eq!(entries.len(), codes.len(), "fixture and ErrorCode disagree");
    for code in codes {
        let json = serde_json::to_value(QuoteError::new(code)).unwrap();
        let name = json["code"].as_str().unwrap().to_string();
        let entry = entries
            .iter()
            .find(|e| e["code"] == name.as_str())
            .unwrap_or_else(|| panic!("fixture has no entry for code {name}"));
        assert_eq!(&json, entry, "serialized {name} differs from the fixture");
    }
}

#[test]
fn price_quotes_ipc_a_wait_serializes_retry_after_secs() {
    let err = QuoteError {
        retry_after_secs: Some(1800),
        ..QuoteError::new(ErrorCode::BudgetExhausted)
    };
    assert_eq!(
        serde_json::to_value(err).unwrap(),
        fixture()["budgetWithWait"]
    );
}

#[test]
fn price_quotes_ipc_every_failure_code_has_a_fixture_entry_in_the_rust_shape() {
    let fx = fixture();
    let entries = fx["failures"].as_array().unwrap();
    let codes = all_failure_codes();
    assert_eq!(
        entries.len(),
        codes.len(),
        "fixture and FailureCode disagree"
    );
    for code in codes {
        let name = serde_json::to_value(code).unwrap();
        let entry = entries
            .iter()
            .find(|e| e["code"] == name)
            .unwrap_or_else(|| panic!("fixture has no failure entry for {name}"));
        let symbol = entry["symbol"].as_str().unwrap();
        let built = Failure::new(Provider::Tiingo, symbol, code);
        assert_eq!(&serde_json::to_value(built).unwrap(), entry);
    }
}

#[test]
fn price_quotes_ipc_each_result_round_trips_through_the_rust_type() {
    let fx = fixture();
    let c = &fx["commands"];
    round_trip::<KeyStatus>(&c["price_quotes_key_status"]["result"], "key status");
    round_trip::<FetchResult>(&c["price_quotes_fetch"]["result"], "fetch result");
    round_trip::<UsageReport>(&c["price_quotes_usage"]["result"], "usage report");
    for provider in ["yahoo", "cnbc", "goldprice"] {
        let result = &fx["fetchResults"][provider];
        round_trip::<FetchResult>(result, &format!("{provider} fetch result"));
        assert_eq!(result["provider"], provider);
        assert_eq!(result["usage"]["provider"], provider);
    }
    let metal = &fx["fetchResults"]["yahoo"]["quotes"][1];
    assert_eq!(
        metal["symbol"], "GC=F",
        "the Yahoo example holds a metal future"
    );
    let cnbc_failures = fx["fetchResults"]["cnbc"]["failures"].as_array().unwrap();
    assert!(
        cnbc_failures.iter().any(|f| f["code"] == "not_found"),
        "the CNBC example holds a not_found failure"
    );
    round_trip::<UsageRow>(&fx["goldpriceKeyedUsage"], "keyed goldprice usage");
    round_trip::<()>(&c["price_quotes_set_key"]["result"], "set key result");
    round_trip::<()>(&c["price_quotes_clear_key"]["result"], "clear key result");
    let usage: UsageReport =
        serde_json::from_value(c["price_quotes_usage"]["result"].clone()).unwrap();
    let order: Vec<Provider> = usage.providers.iter().map(|r| r.provider).collect();
    assert_eq!(
        order,
        Provider::ALL.to_vec(),
        "usage rows in the fixed order"
    );
}

/// `price_quotes_*` names registered in lib.rs's `generate_handler!`.
fn registered() -> Vec<String> {
    let start = LIB_SOURCE.find("generate_handler![").unwrap();
    let end = start + LIB_SOURCE[start..].find("])").unwrap();
    LIB_SOURCE[start..end]
        .split(|c: char| c == ',' || c.is_whitespace() || c == '[')
        .filter_map(|item| item.strip_prefix("price_quotes::"))
        .map(str::to_string)
        .collect()
}

/// The parameter names of `pub async fn name(...)`, as written in price_quotes.rs.
fn params_of(name: &str) -> Vec<String> {
    let open = format!("pub async fn {name}(");
    let start = SOURCE
        .find(&open)
        .unwrap_or_else(|| panic!("command {name} is not defined in price_quotes.rs"))
        + open.len();
    let mut depth = 0i32;
    let mut end = start;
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
fn price_quotes_ipc_fixture_commands_and_registered_handlers_are_the_same_set() {
    let fx = fixture();
    let mut in_fixture: Vec<String> = fx["commands"]
        .as_object()
        .unwrap()
        .keys()
        .cloned()
        .collect();
    in_fixture.sort();
    let mut in_lib = registered();
    in_lib.sort();
    assert_eq!(in_lib.len(), 5, "five price_quotes commands are registered");
    assert_eq!(in_fixture, in_lib);
}

#[test]
fn price_quotes_ipc_each_command_takes_the_fixture_arguments() {
    let fx = fixture();
    for (name, spec) in fx["commands"].as_object().unwrap() {
        // Tauri injects these; everything else arrives from the page, camelCased.
        let mut got: Vec<String> = params_of(name)
            .into_iter()
            .filter(|p| !matches!(p.as_str(), "app" | "state" | "book"))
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
