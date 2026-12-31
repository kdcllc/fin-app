//! Ollama client commands: loopback-only HTTP client, model discovery, cloud-model refusal,
//! streaming chat over a Tauri `Channel`, and cancellation.
//!
//! Security: every command validates `base_url` first (`validate_base_url`); the HTTP client never
//! follows redirects and never uses a proxy, so a request can only reach a loopback host.
//! Prompt/message contents are never logged.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use futures_util::StreamExt;
use serde_json::{json, Map, Value};
use tauri::ipc::Channel;
use tauri::State;
use tokio_util::sync::CancellationToken;
use url::{Host, Url};

use crate::llm_types::{
    LlmChatRequest, LlmChatResult, LlmError, LlmErrorKind, LlmMessage, LlmModelInfo,
    LlmStreamEvent, LlmToolCall, LoadedModel, LocalOnlyMode, OllamaStatus,
};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(2);
const METADATA_TIMEOUT: Duration = Duration::from_secs(10);
const CHAT_IDLE_TIMEOUT: Duration = Duration::from_secs(300);
const MAX_MODELS: usize = 50;
const LICENSE_MAX_CHARS: usize = 120;

type Inflight = Mutex<HashMap<String, CancellationToken>>;

/// Registry of in-flight chat requests, keyed by request id.
#[derive(Default)]
pub struct LlmState {
    pub(crate) inflight: Inflight,
}

fn lock(inflight: &Inflight) -> std::sync::MutexGuard<'_, HashMap<String, CancellationToken>> {
    inflight.lock().unwrap_or_else(|p| p.into_inner())
}

// ---------------------------------------------------------------------------
// URL guard + clients
// ---------------------------------------------------------------------------

/// Accepts only `http://<loopback>[:port][/]` with no credentials, query or fragment.
pub(crate) fn validate_base_url(raw: &str) -> Result<Url, LlmError> {
    let url = Url::parse(raw.trim())
        .map_err(|e| LlmError::new(LlmErrorKind::InvalidUrl, format!("invalid base URL: {e}")))?;
    if url.scheme() != "http" {
        return Err(LlmError::new(
            LlmErrorKind::NotLoopback,
            "only plain http to a loopback Ollama is allowed",
        ));
    }
    let loopback = match url.host() {
        Some(Host::Ipv4(ip)) => ip.is_loopback(),
        Some(Host::Ipv6(ip)) => ip.is_loopback(),
        Some(Host::Domain(d)) => d.eq_ignore_ascii_case("localhost"),
        None => false,
    };
    if !loopback {
        return Err(LlmError::new(
            LlmErrorKind::NotLoopback,
            "Ollama host must be a loopback address (127.0.0.0/8, ::1 or localhost)",
        ));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(LlmError::new(
            LlmErrorKind::InvalidUrl,
            "base URL must not contain credentials",
        ));
    }
    if !(url.path().is_empty() || url.path() == "/") {
        return Err(LlmError::new(
            LlmErrorKind::InvalidUrl,
            "base URL must not contain a path",
        ));
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err(LlmError::new(
            LlmErrorKind::InvalidUrl,
            "base URL must not contain a query or fragment",
        ));
    }
    Ok(url)
}

fn http_err(message: impl Into<String>) -> LlmError {
    LlmError::new(LlmErrorKind::Http, message)
}

fn protocol_err(message: impl Into<String>) -> LlmError {
    LlmError::new(LlmErrorKind::Protocol, message)
}

fn base_builder() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .connect_timeout(CONNECT_TIMEOUT)
}

fn build(builder: reqwest::ClientBuilder) -> Result<reqwest::Client, LlmError> {
    builder
        .build()
        .map_err(|e| http_err(format!("cannot build HTTP client: {e}")))
}

fn metadata_client() -> Result<reqwest::Client, LlmError> {
    build(base_builder().timeout(METADATA_TIMEOUT))
}

/// Total timeout for one embed request: large batches on a cold model take far longer than metadata calls.
const EMBED_TIMEOUT: Duration = Duration::from_secs(120);

fn embed_client() -> Result<reqwest::Client, LlmError> {
    build(base_builder().timeout(EMBED_TIMEOUT))
}

fn chat_client() -> Result<reqwest::Client, LlmError> {
    build(base_builder().read_timeout(CHAT_IDLE_TIMEOUT))
}

fn endpoint(base: &Url, path: &str) -> Result<Url, LlmError> {
    base.join(path)
        .map_err(|e| LlmError::new(LlmErrorKind::InvalidUrl, format!("bad endpoint: {e}")))
}

fn send_err(e: reqwest::Error) -> LlmError {
    let e = e.without_url();
    if e.is_connect() {
        LlmError::new(
            LlmErrorKind::Unreachable,
            format!("cannot reach Ollama: {e}"),
        )
    } else {
        http_err(format!("request failed: {e}"))
    }
}

/// Error text from a non-2xx response: the JSON `error` field when present.
async fn status_error(resp: reqwest::Response) -> LlmError {
    let status = resp.status();
    let body = resp.text().await.unwrap_or_default();
    let detail = serde_json::from_str::<Value>(&body)
        .ok()
        .and_then(|v| v.get("error").and_then(Value::as_str).map(str::to_owned))
        .unwrap_or_default();
    if detail.is_empty() {
        http_err(format!("Ollama returned HTTP {}", status.as_u16()))
    } else {
        http_err(format!(
            "Ollama returned HTTP {}: {detail}",
            status.as_u16()
        ))
    }
}

async fn read_json(resp: reqwest::Response) -> Result<Value, LlmError> {
    if !resp.status().is_success() {
        return Err(status_error(resp).await);
    }
    resp.json::<Value>()
        .await
        .map_err(|e| http_err(format!("unparseable response: {}", e.without_url())))
}

async fn get_json(client: &reqwest::Client, base: &Url, path: &str) -> Result<Value, LlmError> {
    let resp = client
        .get(endpoint(base, path)?)
        .send()
        .await
        .map_err(send_err)?;
    read_json(resp).await
}

/// POST `/api/show`; every failure is an `http` error (the caller decides what it means).
async fn show_model(client: &reqwest::Client, base: &Url, model: &str) -> Result<Value, LlmError> {
    let resp = client
        .post(endpoint(base, "api/show")?)
        .json(&json!({ "model": model }))
        .send()
        .await
        .map_err(|e| http_err(format!("request failed: {}", e.without_url())))?;
    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Err(http_err("model not installed"));
    }
    read_json(resp).await
}

// ---------------------------------------------------------------------------
// Model helpers
// ---------------------------------------------------------------------------

fn nonempty_str<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn has_remote_name(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    n.ends_with("-cloud") || n.ends_with(":cloud")
}

/// Remote by name, or by a non-empty `remote_host` / `remote_model` in the JSON.
fn is_remote(name: &str, json: Option<&Value>) -> bool {
    has_remote_name(name)
        || json.is_some_and(|v| {
            nonempty_str(v, "remote_host").is_some() || nonempty_str(v, "remote_model").is_some()
        })
}

fn refused(model: &str) -> LlmError {
    LlmError::new(
        LlmErrorKind::CloudModelRefused,
        format!("model '{model}' runs remotely (cloud); only local models are allowed"),
    )
}

fn str_field(v: &Value, key: &str) -> Option<String> {
    nonempty_str(v, key).map(str::to_owned)
}

fn model_info(tag: &Value, show: Option<&Value>) -> LlmModelInfo {
    let name = tag.get("name").and_then(Value::as_str).unwrap_or_default();
    let details = show
        .and_then(|s| s.get("details"))
        .or_else(|| tag.get("details"));
    let detail = |key: &str| details.and_then(|d| str_field(d, key));
    let capabilities = show
        .and_then(|s| s.get("capabilities"))
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|c| c.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    let context_length = show
        .and_then(|s| s.get("model_info"))
        .and_then(Value::as_object)
        .and_then(|m| {
            m.iter()
                .find(|(k, v)| k.ends_with(".context_length") && v.is_number())
                .and_then(|(_, v)| v.as_u64())
        });
    let license = show
        .and_then(|s| s.get("license"))
        .and_then(Value::as_str)
        .and_then(|l| l.lines().map(str::trim).find(|l| !l.is_empty()))
        .map(|l| l.chars().take(LICENSE_MAX_CHARS).collect::<String>());
    LlmModelInfo {
        name: name.to_owned(),
        digest: tag
            .get("digest")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        size_bytes: tag.get("size").and_then(Value::as_u64).unwrap_or(0),
        capabilities,
        context_length,
        parameter_size: detail("parameter_size"),
        quantization: detail("quantization_level"),
        family: detail("family"),
        license,
        remote: is_remote(name, show.or(Some(tag))),
    }
}

// ---------------------------------------------------------------------------
// Metadata commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn llm_status(base_url: String) -> Result<OllamaStatus, LlmError> {
    let base = validate_base_url(&base_url)?;
    let client = metadata_client()?;
    let unreachable = |error: String| OllamaStatus {
        reachable: false,
        version: None,
        base_url: base_url.clone(),
        local_only: LocalOnlyMode::Unknown,
        error: Some(error),
    };
    let version = match get_json(&client, &base, "api/version").await {
        Ok(v) => v,
        Err(e) => return Ok(unreachable(e.message)),
    };
    let any_remote = match get_json(&client, &base, "api/tags").await {
        Ok(tags) => tags
            .get("models")
            .and_then(Value::as_array)
            .is_some_and(|ms| {
                ms.iter().any(|m| {
                    is_remote(
                        m.get("name").and_then(Value::as_str).unwrap_or_default(),
                        Some(m),
                    )
                })
            }),
        Err(_) => false,
    };
    Ok(OllamaStatus {
        reachable: true,
        version: str_field(&version, "version"),
        base_url,
        local_only: if any_remote {
            LocalOnlyMode::Off
        } else {
            LocalOnlyMode::Unknown
        },
        error: None,
    })
}

#[tauri::command]
pub async fn llm_list_models(base_url: String) -> Result<Vec<LlmModelInfo>, LlmError> {
    let base = validate_base_url(&base_url)?;
    let client = metadata_client()?;
    let tags = get_json(&client, &base, "api/tags").await?;
    let mut out = Vec::new();
    let models = tags
        .get("models")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    for tag in models.iter().take(MAX_MODELS) {
        let name = tag.get("name").and_then(Value::as_str).unwrap_or_default();
        // A failed /api/show never drops the model.
        let show = show_model(&client, &base, name).await.ok();
        out.push(model_info(tag, show.as_ref()));
    }
    Ok(out)
}

#[tauri::command]
pub async fn llm_loaded_models(base_url: String) -> Result<Vec<LoadedModel>, LlmError> {
    let base = validate_base_url(&base_url)?;
    let client = metadata_client()?;
    let ps = get_json(&client, &base, "api/ps").await?;
    let models = ps
        .get("models")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    Ok(models
        .iter()
        .map(|m| LoadedModel {
            name: m
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            size_bytes: m.get("size").and_then(Value::as_u64).unwrap_or(0),
            size_vram_bytes: m.get("size_vram").and_then(Value::as_u64).unwrap_or(0),
            context_length: m.get("context_length").and_then(Value::as_u64),
        })
        .collect())
}

// ---------------------------------------------------------------------------
// Chat
// ---------------------------------------------------------------------------

#[derive(Default)]
struct Assembly {
    content: String,
    tool_calls: Vec<LlmToolCall>,
    next_call: u32,
}

impl Assembly {
    fn into_message(self) -> LlmMessage {
        LlmMessage {
            role: "assistant".into(),
            content: self.content,
            tool_calls: (!self.tool_calls.is_empty()).then_some(self.tool_calls),
            tool_name: None,
            images: None,
        }
    }
}

fn message_json(m: &LlmMessage) -> Value {
    let mut o = Map::new();
    o.insert("role".into(), json!(m.role));
    o.insert("content".into(), json!(m.content));
    if let Some(calls) = &m.tool_calls {
        let calls: Vec<Value> = calls
            .iter()
            .map(|c| json!({ "function": { "name": c.name, "arguments": c.arguments } }))
            .collect();
        o.insert("tool_calls".into(), Value::Array(calls));
    }
    if let Some(name) = &m.tool_name {
        o.insert("tool_name".into(), json!(name));
    }
    if let Some(images) = &m.images {
        o.insert("images".into(), json!(images));
    }
    Value::Object(o)
}

fn chat_body(r: &LlmChatRequest) -> Value {
    let mut o = Map::new();
    o.insert("model".into(), json!(r.model));
    o.insert("stream".into(), json!(true));
    o.insert(
        "messages".into(),
        Value::Array(r.messages.iter().map(message_json).collect()),
    );
    if let Some(tools) = &r.tools {
        let tools: Vec<Value> = tools
            .iter()
            .map(|t| {
                json!({ "type": "function", "function": {
                    "name": t.name, "description": t.description, "parameters": t.parameters
                } })
            })
            .collect();
        o.insert("tools".into(), Value::Array(tools));
    }
    if let Some(format) = &r.format {
        o.insert("format".into(), format.clone());
    }
    o.insert(
        "options".into(),
        json!({ "num_ctx": r.options.num_ctx, "temperature": r.options.temperature }),
    );
    if let Some(k) = &r.keep_alive {
        o.insert("keep_alive".into(), json!(k));
    }
    if let Some(t) = r.think {
        o.insert("think".into(), json!(t));
    }
    Value::Object(o)
}

fn tool_call_from(call: &Value, acc: &mut Assembly) -> Result<LlmToolCall, LlmError> {
    let func = call.get("function").unwrap_or(call);
    let name = func
        .get("name")
        .and_then(Value::as_str)
        .filter(|n| !n.is_empty())
        .ok_or_else(|| protocol_err("tool call without a name"))?;
    let arguments = match func.get("arguments") {
        None | Some(Value::Null) => Map::new(),
        Some(Value::Object(m)) => m.clone(),
        Some(Value::String(s)) => match serde_json::from_str::<Value>(s) {
            Ok(Value::Object(m)) => m,
            _ => return Err(protocol_err("tool call arguments are not a JSON object")),
        },
        Some(_) => return Err(protocol_err("tool call arguments are not a JSON object")),
    };
    acc.next_call += 1;
    Ok(LlmToolCall {
        id: format!("call_{}", acc.next_call),
        name: name.to_owned(),
        arguments,
    })
}

/// Handles one NDJSON line; returns `true` when the stream reported `done`.
fn handle_line<F: Fn(LlmStreamEvent)>(
    line: &[u8],
    acc: &mut Assembly,
    emit: &F,
) -> Result<bool, LlmError> {
    let line = line.trim_ascii();
    if line.is_empty() {
        return Ok(false);
    }
    let fail = |e: LlmError| {
        emit(LlmStreamEvent::Error {
            message: e.message.clone(),
        });
        e
    };
    let v: Value = serde_json::from_slice(line)
        .map_err(|_| fail(protocol_err("malformed stream line from Ollama")))?;
    if let Some(err) = v.get("error").filter(|e| !e.is_null()) {
        let text = err
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| err.to_string());
        return Err(fail(http_err(text)));
    }
    if let Some(msg) = v.get("message") {
        if let Some(text) = nonempty_str(msg, "content") {
            acc.content.push_str(text);
            emit(LlmStreamEvent::Token {
                text: text.to_owned(),
            });
        }
        if let Some(calls) = msg.get("tool_calls").and_then(Value::as_array) {
            for c in calls {
                let call = tool_call_from(c, acc).map_err(fail)?;
                acc.tool_calls.push(call.clone());
                emit(LlmStreamEvent::ToolCall { call });
            }
        }
    }
    if v.get("done").and_then(Value::as_bool) == Some(true) {
        emit(LlmStreamEvent::Done {
            prompt_tokens: v.get("prompt_eval_count").and_then(Value::as_u64),
            completion_tokens: v.get("eval_count").and_then(Value::as_u64),
        });
        return Ok(true);
    }
    Ok(false)
}

async fn stream_chat<F: Fn(LlmStreamEvent)>(
    base: &Url,
    request: &LlmChatRequest,
    acc: &mut Assembly,
    emit: &F,
) -> Result<(), LlmError> {
    if has_remote_name(&request.model) {
        return Err(refused(&request.model));
    }
    let meta = metadata_client()?;
    let shown = show_model(&meta, base, &request.model).await?;
    if is_remote(&request.model, Some(&shown)) {
        return Err(refused(&request.model));
    }

    let client = chat_client()?;
    let resp = client
        .post(endpoint(base, "api/chat")?)
        .json(&chat_body(request))
        .send()
        .await
        .map_err(send_err)?;
    if !resp.status().is_success() {
        return Err(status_error(resp).await);
    }

    let mut stream = resp.bytes_stream();
    let mut buf: Vec<u8> = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| http_err(format!("stream failed: {}", e.without_url())))?;
        buf.extend_from_slice(&chunk);
        while let Some(pos) = buf.iter().position(|b| *b == b'\n') {
            let line: Vec<u8> = buf.drain(..=pos).collect();
            if handle_line(&line, acc, emit)? {
                return Ok(());
            }
        }
    }
    if handle_line(&buf, acc, emit)? {
        return Ok(());
    }
    let e = protocol_err("stream ended before Ollama reported done");
    emit(LlmStreamEvent::Error {
        message: e.message.clone(),
    });
    Err(e)
}

/// Registers the request, races the stream against its cancellation token, and always
/// unregisters. Dropping the losing future drops the response, closing the connection.
pub(crate) async fn chat_with_state<F: Fn(LlmStreamEvent) + Send + Sync>(
    inflight: &Inflight,
    base_url: &str,
    request: LlmChatRequest,
    emit: F,
) -> Result<LlmChatResult, LlmError> {
    let base = validate_base_url(base_url)?;
    let token = CancellationToken::new();
    lock(inflight).insert(request.request_id.clone(), token.clone());
    let mut acc = Assembly::default();
    let outcome = tokio::select! {
        biased;
        _ = token.cancelled() => None,
        r = stream_chat(&base, &request, &mut acc, &emit) => Some(r),
    };
    lock(inflight).remove(&request.request_id);
    match outcome {
        None => Ok(LlmChatResult {
            message: acc.into_message(),
            cancelled: true,
        }),
        Some(Err(e)) => Err(e),
        Some(Ok(())) => Ok(LlmChatResult {
            message: acc.into_message(),
            cancelled: false,
        }),
    }
}

pub(crate) fn cancel_request(inflight: &Inflight, request_id: &str) {
    if let Some(token) = lock(inflight).get(request_id) {
        token.cancel();
    }
}

#[tauri::command]
pub async fn llm_chat(
    state: State<'_, LlmState>,
    base_url: String,
    request: LlmChatRequest,
    on_event: Channel<LlmStreamEvent>,
) -> Result<LlmChatResult, LlmError> {
    chat_with_state(&state.inflight, &base_url, request, move |event| {
        let _ = on_event.send(event);
    })
    .await
}

#[tauri::command]
pub async fn llm_cancel(state: State<'_, LlmState>, request_id: String) -> Result<(), LlmError> {
    cancel_request(&state.inflight, &request_id);
    Ok(())
}

// ---------------------------------------------------------------------------
// Embeddings
// ---------------------------------------------------------------------------

/// Inputs per `/api/embed` request.
const EMBED_BATCH: usize = 32;

fn embed_body(model: &str, inputs: &[String]) -> Value {
    json!({ "model": model, "input": inputs })
}

/// Parses an `/api/embed` response into one vector per input; any shape problem is typed.
fn parse_embeddings(v: &Value, expected: usize) -> Result<Vec<Vec<f32>>, LlmError> {
    let list = v
        .get("embeddings")
        .and_then(Value::as_array)
        .ok_or_else(|| protocol_err("embed response has no embeddings list"))?;
    if list.is_empty() {
        return Err(protocol_err("embed response has an empty embeddings list"));
    }
    if list.len() != expected {
        return Err(protocol_err(format!(
            "embed response has {} vectors for {expected} inputs",
            list.len()
        )));
    }
    let mut out: Vec<Vec<f32>> = Vec::with_capacity(list.len());
    for item in list {
        let arr = item
            .as_array()
            .ok_or_else(|| protocol_err("embedding is not a list"))?;
        let mut vec = Vec::with_capacity(arr.len());
        for n in arr {
            let f = n
                .as_f64()
                .ok_or_else(|| protocol_err("embedding holds a non-number"))?;
            vec.push(f as f32);
        }
        if vec.is_empty() {
            return Err(protocol_err("embedding is empty"));
        }
        if out.first().is_some_and(|first| first.len() != vec.len()) {
            return Err(protocol_err("embeddings have unequal length"));
        }
        out.push(vec);
    }
    Ok(out)
}

async fn embed_batch(
    client: &reqwest::Client,
    base: &Url,
    model: &str,
    batch: &[String],
) -> Result<Vec<Vec<f32>>, LlmError> {
    let resp = client
        .post(endpoint(base, "api/embed")?)
        .json(&embed_body(model, batch))
        .send()
        .await
        .map_err(send_err)?;
    let v = read_json(resp).await?;
    parse_embeddings(&v, batch.len())
}

pub(crate) async fn embed_with_base(
    base_url: &str,
    model: &str,
    inputs: &[String],
) -> Result<Vec<Vec<f32>>, LlmError> {
    let base = validate_base_url(base_url)?;
    if has_remote_name(model) {
        return Err(refused(model));
    }
    if inputs.is_empty() {
        return Ok(Vec::new());
    }
    let meta = metadata_client()?;
    let shown = show_model(&meta, &base, model).await?;
    if is_remote(model, Some(&shown)) {
        return Err(refused(model));
    }
    let client = embed_client()?;
    let mut all: Vec<Vec<f32>> = Vec::with_capacity(inputs.len());
    for batch in inputs.chunks(EMBED_BATCH) {
        let part = embed_batch(&client, &base, model, batch).await?;
        if let (Some(a), Some(b)) = (all.first(), part.first()) {
            if a.len() != b.len() {
                return Err(protocol_err("embeddings have unequal length"));
            }
        }
        all.extend(part);
    }
    Ok(all)
}

#[tauri::command]
pub async fn llm_embed(
    base_url: String,
    model: String,
    inputs: Vec<String>,
) -> Result<Vec<Vec<f32>>, LlmError> {
    embed_with_base(&base_url, &model, &inputs).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm_types::{LlmChatOptions, LlmToolSpec};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    #[test]
    fn message_json_emits_images_only_when_present() {
        let mut m = LlmMessage {
            role: "user".into(),
            content: "look".into(),
            tool_calls: None,
            tool_name: None,
            images: None,
        };
        assert!(message_json(&m).get("images").is_none());
        m.images = Some(vec!["QUJD".into()]);
        assert_eq!(message_json(&m)["images"], json!(["QUJD"]));
    }

    // ----- hand-rolled loopback mock server -----

    #[derive(Clone, Debug)]
    struct Req {
        path: String,
        body: String,
    }

    enum Resp {
        Json(u16, String),
        Redirect(String),
        /// Streamed body (no content-length); `hold` keeps the socket open until the peer closes.
        Stream {
            chunks: Vec<String>,
            hold: bool,
        },
    }

    struct Mock {
        addr: std::net::SocketAddr,
        requests: Arc<Mutex<Vec<Req>>>,
        closed: Arc<AtomicBool>,
    }

    impl Mock {
        fn url(&self) -> String {
            format!("http://{}", self.addr)
        }
        fn paths(&self) -> Vec<String> {
            self.requests
                .lock()
                .unwrap()
                .iter()
                .map(|r| r.path.clone())
                .collect()
        }
        fn body_of(&self, path: &str) -> Value {
            let reqs = self.requests.lock().unwrap();
            let r = reqs.iter().find(|r| r.path == path).expect("request seen");
            serde_json::from_str(&r.body).unwrap()
        }
    }

    async fn read_request(sock: &mut TcpStream) -> Option<Req> {
        let mut data = Vec::new();
        let mut tmp = [0u8; 2048];
        let header_end = loop {
            if let Some(p) = data.windows(4).position(|w| w == b"\r\n\r\n") {
                break p + 4;
            }
            let n = sock.read(&mut tmp).await.ok()?;
            if n == 0 {
                return None;
            }
            data.extend_from_slice(&tmp[..n]);
        };
        let head = String::from_utf8_lossy(&data[..header_end]).to_string();
        let path = head.split_whitespace().nth(1)?.to_owned();
        let len = head
            .lines()
            .find_map(|l| {
                let (k, v) = l.split_once(':')?;
                k.eq_ignore_ascii_case("content-length")
                    .then(|| v.trim().parse::<usize>().ok())?
            })
            .unwrap_or(0);
        while data.len() < header_end + len {
            let n = sock.read(&mut tmp).await.ok()?;
            if n == 0 {
                break;
            }
            data.extend_from_slice(&tmp[..n]);
        }
        let body = String::from_utf8_lossy(&data[header_end..]).to_string();
        Some(Req { path, body })
    }

    async fn spawn_mock(handler: impl Fn(&Req) -> Resp + Send + Sync + 'static) -> Mock {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let closed = Arc::new(AtomicBool::new(false));
        let handler = Arc::new(handler);
        let (reqs, cl) = (requests.clone(), closed.clone());
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    return;
                };
                let (handler, reqs, cl) = (handler.clone(), reqs.clone(), cl.clone());
                tokio::spawn(async move {
                    let _ = sock.set_nodelay(true);
                    let Some(req) = read_request(&mut sock).await else {
                        return;
                    };
                    reqs.lock().unwrap().push(req.clone());
                    match handler(&req) {
                        Resp::Json(status, body) => {
                            let head = format!(
                                "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                body.len()
                            );
                            let _ = sock.write_all(head.as_bytes()).await;
                            let _ = sock.write_all(body.as_bytes()).await;
                        }
                        Resp::Redirect(to) => {
                            let head = format!(
                                "HTTP/1.1 302 Found\r\nLocation: {to}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                            );
                            let _ = sock.write_all(head.as_bytes()).await;
                        }
                        Resp::Stream { chunks, hold } => {
                            let _ = sock
                                .write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n")
                                .await;
                            for c in chunks {
                                let _ = sock.write_all(c.as_bytes()).await;
                                let _ = sock.flush().await;
                                tokio::time::sleep(Duration::from_millis(25)).await;
                            }
                            if hold {
                                let mut b = [0u8; 64];
                                loop {
                                    match sock.read(&mut b).await {
                                        Ok(0) | Err(_) => break,
                                        Ok(_) => {}
                                    }
                                }
                                cl.store(true, Ordering::SeqCst);
                            }
                        }
                    }
                });
            }
        });
        Mock {
            addr,
            requests,
            closed,
        }
    }

    fn show_ok() -> Resp {
        Resp::Json(
            200,
            json!({"capabilities": ["completion", "tools"], "details": {}}).to_string(),
        )
    }

    fn chat_request(id: &str, model: &str) -> LlmChatRequest {
        LlmChatRequest {
            request_id: id.into(),
            model: model.into(),
            messages: vec![LlmMessage {
                role: "user".into(),
                content: "hi".into(),
                tool_calls: None,
                tool_name: None,
                images: None,
            }],
            tools: None,
            format: None,
            options: LlmChatOptions {
                num_ctx: 4096,
                temperature: 0.0,
            },
            keep_alive: None,
            think: None,
        }
    }

    fn collector() -> (
        Arc<Mutex<Vec<LlmStreamEvent>>>,
        impl Fn(LlmStreamEvent) + Send + Sync,
    ) {
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink = events.clone();
        (events, move |e| sink.lock().unwrap().push(e))
    }

    fn kind<T: std::fmt::Debug>(r: Result<T, LlmError>) -> LlmErrorKind {
        r.expect_err("expected an error").kind
    }

    // ----- URL validation -----

    #[test]
    fn validate_base_url_table() {
        use LlmErrorKind::{InvalidUrl, NotLoopback};
        let accepted = [
            "http://127.0.0.1:11434",
            "http://127.0.0.2:8080",
            "http://localhost:11434/",
            "http://LOCALHOST",
            "http://[::1]:11434",
        ];
        for raw in accepted {
            assert!(validate_base_url(raw).is_ok(), "should accept {raw}");
        }
        let rejected = [
            ("http://10.0.0.1", NotLoopback),
            ("http://169.254.1.1", NotLoopback),
            ("http://192.168.1.5:11434", NotLoopback),
            ("http://example.com", NotLoopback),
            ("http://localhost.evil.com", NotLoopback),
            ("http://127.0.0.1.evil.com", NotLoopback),
            ("http://[::2]:11434", NotLoopback),
            ("http://0.0.0.0:11434", NotLoopback),
            ("https://127.0.0.1", NotLoopback),
            ("https://localhost:11434", NotLoopback),
            ("ftp://127.0.0.1", NotLoopback),
            ("http://u:p@localhost", InvalidUrl),
            ("http://u@127.0.0.1", InvalidUrl),
            ("http://127.0.0.1:11434/api", InvalidUrl),
            ("http://127.0.0.1:11434/?x=1", InvalidUrl),
            ("http://127.0.0.1:11434/#frag", InvalidUrl),
            ("not a url", InvalidUrl),
            ("", InvalidUrl),
        ];
        for (raw, expected) in rejected {
            let err = validate_base_url(raw).expect_err(raw);
            assert_eq!(err.kind, expected, "wrong kind for {raw}");
        }
    }

    #[tokio::test]
    async fn every_command_refuses_non_loopback_before_any_request() {
        let bad = "http://example.com".to_string();
        assert_eq!(
            kind(llm_status(bad.clone()).await),
            LlmErrorKind::NotLoopback
        );
        assert_eq!(
            kind(llm_list_models(bad.clone()).await),
            LlmErrorKind::NotLoopback
        );
        assert_eq!(
            kind(llm_loaded_models(bad.clone()).await),
            LlmErrorKind::NotLoopback
        );
        let state = LlmState::default();
        let r = chat_with_state(&state.inflight, &bad, chat_request("r", "m"), |_| {}).await;
        assert_eq!(kind(r), LlmErrorKind::NotLoopback);
        assert!(lock(&state.inflight).is_empty());
    }

    #[tokio::test]
    async fn redirects_are_not_followed() {
        let other = spawn_mock(|_| Resp::Json(200, json!({"models": []}).to_string())).await;
        let target = format!("{}/api/ps", other.url());
        let first = spawn_mock(move |_| Resp::Redirect(target.clone())).await;
        let err = llm_loaded_models(first.url())
            .await
            .expect_err("302 is an error");
        assert_eq!(err.kind, LlmErrorKind::Http);
        assert_eq!(first.paths(), vec!["/api/ps"]);
        assert!(
            other.paths().is_empty(),
            "redirect target must not be contacted"
        );
    }

    // ----- status / models -----

    #[tokio::test]
    async fn status_reachable_and_unreachable() {
        let mock = spawn_mock(|r| match r.path.as_str() {
            "/api/version" => Resp::Json(200, json!({"version": "0.40.19"}).to_string()),
            "/api/tags" => Resp::Json(
                200,
                json!({"models": [{"name": "llama3:8b"}, {"name": "big:cloud"}]}).to_string(),
            ),
            _ => Resp::Json(404, "{}".into()),
        })
        .await;
        let s = llm_status(mock.url()).await.unwrap();
        assert!(s.reachable);
        assert_eq!(s.version.as_deref(), Some("0.40.19"));
        assert_eq!(s.local_only, LocalOnlyMode::Off);
        assert_eq!(s.base_url, mock.url());
        assert_eq!(s.error, None);

        let local = spawn_mock(|r| match r.path.as_str() {
            "/api/version" => Resp::Json(200, json!({"version": "1"}).to_string()),
            _ => Resp::Json(200, json!({"models": [{"name": "a:1b"}]}).to_string()),
        })
        .await;
        assert_eq!(
            llm_status(local.url()).await.unwrap().local_only,
            LocalOnlyMode::Unknown
        );

        // Closed port: reachable=false is an Ok result, not an Err.
        let dead = {
            let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
            format!("http://{}", l.local_addr().unwrap())
        };
        let s = llm_status(dead).await.unwrap();
        assert!(!s.reachable);
        assert!(s.error.is_some());
        assert_eq!(s.local_only, LocalOnlyMode::Unknown);
    }

    #[tokio::test]
    async fn list_models_marks_remote_and_survives_failed_show() {
        let mock = spawn_mock(|r| match r.path.as_str() {
            "/api/tags" => Resp::Json(
                200,
                json!({"models": [
                    {"name": "qwen3:8b", "digest": "d1", "size": 5000, "details": {"family": "qwen3"}},
                    {"name": "gpt-oss:120b-cloud", "digest": "d2", "size": 1},
                    {"name": "alias:latest", "digest": "d3", "size": 2},
                    {"name": "broken:1b", "digest": "d4", "size": 3, "details": {"parameter_size": "1B"}}
                ]})
                .to_string(),
            ),
            "/api/show" => {
                let model = serde_json::from_str::<Value>(&r.body).unwrap()["model"]
                    .as_str()
                    .unwrap()
                    .to_owned();
                match model.as_str() {
                    "qwen3:8b" => Resp::Json(
                        200,
                        json!({
                            "capabilities": ["completion", "tools"],
                            "model_info": {"general.architecture": "qwen3", "qwen3.context_length": 40960},
                            "details": {"parameter_size": "8.2B", "quantization_level": "Q4_K_M", "family": "qwen3"},
                            "license": "\n  Apache License  \nVersion 2",
                        })
                        .to_string(),
                    ),
                    "alias:latest" => Resp::Json(
                        200,
                        json!({"capabilities": [], "remote_host": "https://ollama.com:443"}).to_string(),
                    ),
                    "broken:1b" => Resp::Json(500, json!({"error": "boom"}).to_string()),
                    _ => Resp::Json(200, json!({"capabilities": []}).to_string()),
                }
            }
            _ => Resp::Json(404, "{}".into()),
        })
        .await;
        let models = llm_list_models(mock.url()).await.unwrap();
        assert_eq!(models.len(), 4);
        let q = &models[0];
        assert_eq!(q.capabilities, vec!["completion", "tools"]);
        assert_eq!(q.context_length, Some(40960));
        assert_eq!(q.parameter_size.as_deref(), Some("8.2B"));
        assert_eq!(q.quantization.as_deref(), Some("Q4_K_M"));
        assert_eq!(q.family.as_deref(), Some("qwen3"));
        assert_eq!(q.license.as_deref(), Some("Apache License"));
        assert_eq!(
            (q.digest.as_str(), q.size_bytes, q.remote),
            ("d1", 5000, false)
        );
        assert!(models[1].remote, "-cloud name");
        assert!(models[2].remote, "remote_host in /api/show");
        let broken = &models[3];
        assert!(!broken.remote);
        assert!(broken.capabilities.is_empty());
        assert_eq!(broken.parameter_size.as_deref(), Some("1B"));
    }

    #[tokio::test]
    async fn loaded_models_parse_ps() {
        let mock = spawn_mock(|_| {
            Resp::Json(
                200,
                json!({"models": [{"name": "m:1", "size": 10, "size_vram": 7, "context_length": 4096}]})
                    .to_string(),
            )
        })
        .await;
        let ps = llm_loaded_models(mock.url()).await.unwrap();
        assert_eq!(
            ps,
            vec![LoadedModel {
                name: "m:1".into(),
                size_bytes: 10,
                size_vram_bytes: 7,
                context_length: Some(4096)
            }]
        );
    }

    // ----- chat -----

    #[test]
    fn ndjson_lines_reassemble_across_chunk_boundaries() {
        let (events, emit) = collector();
        let mut acc = Assembly::default();
        let full = "{\"message\":{\"content\":\"Hel\"},\"done\":false}\n{\"message\":{\"content\":\"lo\"},\"done\":false}\n";
        let mut buf: Vec<u8> = Vec::new();
        let mut done = false;
        for piece in full.as_bytes().chunks(7) {
            buf.extend_from_slice(piece);
            while let Some(pos) = buf.iter().position(|b| *b == b'\n') {
                let line: Vec<u8> = buf.drain(..=pos).collect();
                done |= handle_line(&line, &mut acc, &emit).unwrap();
            }
        }
        assert!(!done);
        assert_eq!(acc.content, "Hello");
        assert_eq!(events.lock().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn streams_tokens_split_across_chunks_and_reports_done() {
        let mock = spawn_mock(|r| match r.path.as_str() {
            "/api/show" => show_ok(),
            _ => Resp::Stream {
                chunks: vec![
                    "{\"message\":{\"role\":\"assistant\",\"content\":\"Hel".into(),
                    "lo\"},\"done\":false}\n{\"message\":{\"content\":\" wor".into(),
                    "ld\"},\"done\":false}\n{\"message\":{\"content\":\"\"},\"done\":true,".into(),
                    "\"prompt_eval_count\":5,\"eval_count\":2}\n".into(),
                ],
                hold: false,
            },
        })
        .await;
        let state = LlmState::default();
        let (events, emit) = collector();
        let res = chat_with_state(
            &state.inflight,
            &mock.url(),
            chat_request("r1", "m:1"),
            emit,
        )
        .await
        .unwrap();
        assert!(!res.cancelled);
        assert_eq!(res.message.content, "Hello world");
        assert_eq!(res.message.role, "assistant");
        assert_eq!(res.message.tool_calls, None);
        let events = events.lock().unwrap().clone();
        assert_eq!(
            events,
            vec![
                LlmStreamEvent::Token {
                    text: "Hello".into()
                },
                LlmStreamEvent::Token {
                    text: " world".into()
                },
                LlmStreamEvent::Done {
                    prompt_tokens: Some(5),
                    completion_tokens: Some(2)
                },
            ]
        );
        assert!(lock(&state.inflight).is_empty(), "registry entry removed");
    }

    #[tokio::test]
    async fn tool_calls_accept_object_and_string_arguments() {
        let mock = spawn_mock(|r| match r.path.as_str() {
            "/api/show" => show_ok(),
            _ => Resp::Stream {
                chunks: vec![
                    "{\"message\":{\"content\":\"\",\"tool_calls\":[{\"function\":{\"name\":\"a\",\"arguments\":\"{\\\"x\\\":1}\"}},{\"function\":{\"name\":\"b\",\"arguments\":{\"y\":\"z\"}}}]},\"done\":false}\n".into(),
                    "{\"done\":true,\"eval_count\":1}\n".into(),
                ],
                hold: false,
            },
        })
        .await;
        let state = LlmState::default();
        let (events, emit) = collector();
        let res = chat_with_state(
            &state.inflight,
            &mock.url(),
            chat_request("r2", "m:1"),
            emit,
        )
        .await
        .unwrap();
        let calls = res.message.tool_calls.expect("tool calls");
        assert_eq!(calls.len(), 2);
        assert_eq!(
            (calls[0].id.as_str(), calls[0].name.as_str()),
            ("call_1", "a")
        );
        assert_eq!(calls[0].arguments["x"], json!(1));
        assert_eq!(
            (calls[1].id.as_str(), calls[1].name.as_str()),
            ("call_2", "b")
        );
        assert_eq!(calls[1].arguments["y"], json!("z"));
        let n_tool_events = events
            .lock()
            .unwrap()
            .iter()
            .filter(|e| matches!(e, LlmStreamEvent::ToolCall { .. }))
            .count();
        assert_eq!(n_tool_events, 2);
    }

    #[tokio::test]
    async fn unparseable_tool_arguments_are_a_protocol_error() {
        let mock = spawn_mock(|r| match r.path.as_str() {
            "/api/show" => show_ok(),
            _ => Resp::Stream {
                chunks: vec![
                    "{\"message\":{\"tool_calls\":[{\"function\":{\"name\":\"a\",\"arguments\":\"not json\"}}]},\"done\":false}\n".into(),
                ],
                hold: false,
            },
        })
        .await;
        let state = LlmState::default();
        let (events, emit) = collector();
        let r = chat_with_state(
            &state.inflight,
            &mock.url(),
            chat_request("r3", "m:1"),
            emit,
        )
        .await;
        assert_eq!(kind(r), LlmErrorKind::Protocol);
        assert!(matches!(
            events.lock().unwrap().last(),
            Some(LlmStreamEvent::Error { .. })
        ));
    }

    #[tokio::test]
    async fn error_line_emits_error_event_and_http_error() {
        let mock = spawn_mock(|r| match r.path.as_str() {
            "/api/show" => show_ok(),
            _ => Resp::Stream {
                chunks: vec![
                    "{\"message\":{\"content\":\"a\"},\"done\":false}\n{\"error\":\"model runner crashed\"}\n".into(),
                ],
                hold: false,
            },
        })
        .await;
        let state = LlmState::default();
        let (events, emit) = collector();
        let err = chat_with_state(
            &state.inflight,
            &mock.url(),
            chat_request("r4", "m:1"),
            emit,
        )
        .await
        .expect_err("error line");
        assert_eq!(err.kind, LlmErrorKind::Http);
        assert!(err.message.contains("model runner crashed"));
        assert_eq!(
            events.lock().unwrap().last(),
            Some(&LlmStreamEvent::Error {
                message: "model runner crashed".into()
            })
        );
    }

    #[tokio::test]
    async fn non_2xx_chat_status_returns_body_error() {
        let mock = spawn_mock(|r| match r.path.as_str() {
            "/api/show" => show_ok(),
            _ => Resp::Json(400, json!({"error": "does not support tools"}).to_string()),
        })
        .await;
        let state = LlmState::default();
        let r = chat_with_state(
            &state.inflight,
            &mock.url(),
            chat_request("r5", "m:1"),
            |_| {},
        )
        .await;
        let err = r.expect_err("400");
        assert_eq!(err.kind, LlmErrorKind::Http);
        assert!(err.message.contains("does not support tools"));
    }

    #[tokio::test]
    async fn chat_request_body_maps_messages_tools_and_options() {
        let mock = spawn_mock(|r| match r.path.as_str() {
            "/api/show" => show_ok(),
            _ => Resp::Stream {
                chunks: vec!["{\"done\":true}\n".into()],
                hold: false,
            },
        })
        .await;
        let mut req = chat_request("r6", "m:1");
        let mut args = Map::new();
        args.insert("q".into(), json!("s"));
        req.messages = vec![
            LlmMessage {
                role: "assistant".into(),
                content: String::new(),
                tool_calls: Some(vec![LlmToolCall {
                    id: "call_1".into(),
                    name: "lookup".into(),
                    arguments: args,
                }]),
                tool_name: None,
                images: None,
            },
            LlmMessage {
                role: "tool".into(),
                content: "42".into(),
                tool_calls: None,
                tool_name: Some("lookup".into()),
                images: None,
            },
        ];
        req.tools = Some(vec![LlmToolSpec {
            name: "lookup".into(),
            description: "d".into(),
            parameters: json!({"type": "object"}),
        }]);
        req.format = Some(json!({"type": "object"}));
        req.keep_alive = Some("5m".into());
        req.think = Some(false);
        let state = LlmState::default();
        chat_with_state(&state.inflight, &mock.url(), req, |_| {})
            .await
            .unwrap();
        let body = mock.body_of("/api/chat");
        assert_eq!(body["stream"], json!(true));
        assert_eq!(body["model"], json!("m:1"));
        assert_eq!(
            body["messages"][0]["tool_calls"],
            json!([{"function": {"name": "lookup", "arguments": {"q": "s"}}}])
        );
        assert_eq!(body["messages"][1]["tool_name"], json!("lookup"));
        assert_eq!(
            body["tools"],
            json!([{"type": "function", "function": {
                "name": "lookup", "description": "d", "parameters": {"type": "object"}}}])
        );
        assert_eq!(body["format"], json!({"type": "object"}));
        assert_eq!(
            body["options"],
            json!({"num_ctx": 4096, "temperature": 0.0})
        );
        assert_eq!(body["keep_alive"], json!("5m"));
        assert_eq!(body["think"], json!(false));
    }

    #[tokio::test]
    async fn cancel_mid_stream_returns_partial_and_closes_connection() {
        let mock = spawn_mock(|r| match r.path.as_str() {
            "/api/show" => show_ok(),
            _ => Resp::Stream {
                chunks: vec!["{\"message\":{\"content\":\"par\"},\"done\":false}\n".into()],
                hold: true,
            },
        })
        .await;
        let state = LlmState::default();
        let cancelled_once = AtomicBool::new(false);
        let res = chat_with_state(
            &state.inflight,
            &mock.url(),
            chat_request("rc", "m:1"),
            |e| {
                if matches!(e, LlmStreamEvent::Token { .. })
                    && !cancelled_once.swap(true, Ordering::SeqCst)
                {
                    cancel_request(&state.inflight, "rc");
                }
            },
        )
        .await
        .unwrap();
        assert!(res.cancelled);
        assert_eq!(res.message.content, "par");
        assert!(lock(&state.inflight).is_empty());
        for _ in 0..40 {
            if mock.closed.load(Ordering::SeqCst) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(
            mock.closed.load(Ordering::SeqCst),
            "server saw the connection close"
        );
        // Unknown id is a no-op.
        cancel_request(&state.inflight, "nope");
    }

    #[tokio::test]
    async fn cloud_model_name_refused_without_contacting_server() {
        let mock = spawn_mock(|_| show_ok()).await;
        let state = LlmState::default();
        for model in ["gpt-oss:120b-cloud", "kimi:cloud", "Foo-CLOUD", "x:Cloud"] {
            let r = chat_with_state(
                &state.inflight,
                &mock.url(),
                chat_request("rx", model),
                |_| {},
            )
            .await;
            assert_eq!(kind(r), LlmErrorKind::CloudModelRefused, "{model}");
        }
        assert!(mock.paths().is_empty());
        assert!(lock(&state.inflight).is_empty());
    }

    #[tokio::test]
    async fn alias_with_remote_host_refused_before_chat() {
        for field in ["remote_host", "remote_model"] {
            let mock = spawn_mock(move |_| {
                Resp::Json(200, json!({ field: "https://ollama.com:443" }).to_string())
            })
            .await;
            let state = LlmState::default();
            let r = chat_with_state(
                &state.inflight,
                &mock.url(),
                chat_request("ra", "alias:latest"),
                |_| {},
            )
            .await;
            assert_eq!(kind(r), LlmErrorKind::CloudModelRefused, "{field}");
            assert_eq!(
                mock.paths(),
                vec!["/api/show"],
                "chat must not be requested"
            );
        }
    }

    #[tokio::test]
    async fn show_failure_for_chat_model_is_http_error_without_chat_request() {
        let mock = spawn_mock(|_| Resp::Json(500, json!({"error": "oops"}).to_string())).await;
        let state = LlmState::default();
        let r = chat_with_state(
            &state.inflight,
            &mock.url(),
            chat_request("rs", "m:1"),
            |_| {},
        )
        .await;
        assert_eq!(kind(r), LlmErrorKind::Http);
        assert_eq!(mock.paths(), vec!["/api/show"]);

        let missing =
            spawn_mock(|_| Resp::Json(404, json!({"error": "not found"}).to_string())).await;
        let err = chat_with_state(
            &state.inflight,
            &missing.url(),
            chat_request("rs2", "m:1"),
            |_| {},
        )
        .await
        .expect_err("404");
        assert_eq!(err.kind, LlmErrorKind::Http);
        assert_eq!(err.message, "model not installed");
        assert_eq!(missing.paths(), vec!["/api/show"]);
    }

    #[tokio::test]
    async fn stream_without_done_is_a_protocol_error() {
        let counter = Arc::new(AtomicUsize::new(0));
        let c = counter.clone();
        let mock = spawn_mock(move |r| match r.path.as_str() {
            "/api/show" => show_ok(),
            _ => {
                c.fetch_add(1, Ordering::SeqCst);
                Resp::Stream {
                    chunks: vec!["{\"message\":{\"content\":\"x\"},\"done\":false}\n".into()],
                    hold: false,
                }
            }
        })
        .await;
        let state = LlmState::default();
        let r = chat_with_state(
            &state.inflight,
            &mock.url(),
            chat_request("rd", "m:1"),
            |_| {},
        )
        .await;
        assert_eq!(kind(r), LlmErrorKind::Protocol);
        assert_eq!(counter.load(Ordering::SeqCst), 1);
    }

    // ----- opt-in live test (loopback Ollama only; run manually) -----

    #[tokio::test]
    #[ignore = "requires a local Ollama on 127.0.0.1:11434; run manually"]
    async fn live_status_and_chat() {
        let base = "http://127.0.0.1:11434".to_string();
        let status = llm_status(base.clone()).await.unwrap();
        assert!(status.reachable, "Ollama not reachable: {:?}", status.error);
        let models = llm_list_models(base.clone()).await.unwrap();
        let model = models
            .iter()
            .find(|m| !m.remote && m.capabilities.iter().any(|c| c == "tools"))
            .expect("a local tools-capable model")
            .name
            .clone();
        println!("live model: {model}");

        let state = LlmState::default();
        let mut short = chat_request("live-1", &model);
        short.messages[0].content = "Reply with the single word: ok".into();
        short.think = Some(false);
        let res = chat_with_state(&state.inflight, &base, short, |_| {})
            .await
            .unwrap();
        assert!(!res.cancelled);
        assert!(!res.message.content.is_empty());

        let mut long = chat_request("live-2", &model);
        long.messages[0].content = "Write a very long essay about the history of money.".into();
        long.think = Some(false);
        let seen = AtomicBool::new(false);
        let cancel_at: Mutex<Option<std::time::Instant>> = Mutex::new(None);
        let res = chat_with_state(&state.inflight, &base, long, |e| {
            if matches!(e, LlmStreamEvent::Token { .. }) && !seen.swap(true, Ordering::SeqCst) {
                *cancel_at.lock().unwrap() = Some(std::time::Instant::now());
                cancel_request(&state.inflight, "live-2");
            }
        })
        .await
        .unwrap();
        assert!(res.cancelled);
        let at = cancel_at
            .lock()
            .unwrap()
            .expect("a token arrived before completion");
        assert!(at.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn embed_timeout_is_at_least_two_minutes() {
        assert!(EMBED_TIMEOUT >= Duration::from_secs(120));
        assert!(EMBED_TIMEOUT > METADATA_TIMEOUT);
    }

    #[test]
    fn embed_body_shape() {
        let b = embed_body("nomic-embed-text", &["a".to_string(), "b".to_string()]);
        assert_eq!(b, json!({"model": "nomic-embed-text", "input": ["a", "b"]}));
    }

    #[test]
    fn parse_embeddings_reads_vectors() {
        let v = json!({"embeddings": [[0.5, 1.0], [2.0, 3.0]]});
        let out = parse_embeddings(&v, 2).unwrap();
        assert_eq!(out, vec![vec![0.5, 1.0], vec![2.0, 3.0]]);
    }

    #[test]
    fn parse_embeddings_rejects_bad_shapes() {
        let count = parse_embeddings(&json!({"embeddings": [[1.0]]}), 2).unwrap_err();
        assert_eq!(count.kind, LlmErrorKind::Protocol);
        let uneven = parse_embeddings(&json!({"embeddings": [[1.0], [1.0, 2.0]]}), 2).unwrap_err();
        assert_eq!(uneven.kind, LlmErrorKind::Protocol);
        assert!(parse_embeddings(&json!({"embeddings": []}), 0).is_err());
        assert!(parse_embeddings(&json!({}), 1).is_err());
        assert!(parse_embeddings(&json!({"embeddings": [["x"]]}), 1).is_err());
    }

    #[tokio::test]
    async fn embed_empty_inputs_returns_empty_without_request() {
        let out = embed_with_base("http://127.0.0.1:1", "nomic-embed-text", &[])
            .await
            .unwrap();
        assert!(out.is_empty());
    }

    #[tokio::test]
    async fn embed_refuses_remote_model_and_remote_url() {
        let inputs = vec!["a".to_string()];
        let e = embed_with_base("http://127.0.0.1:1", "big:cloud", &inputs)
            .await
            .unwrap_err();
        assert_eq!(e.kind, LlmErrorKind::CloudModelRefused);
        let e = embed_with_base("http://example.com", "m", &inputs)
            .await
            .unwrap_err();
        assert_eq!(e.kind, LlmErrorKind::NotLoopback);
    }
}
