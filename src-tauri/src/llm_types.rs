//! Serde mirrors of the local-LLM IPC types (`src/core/llm-types.ts`).

use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmToolCall {
    pub id: String,
    pub name: String,
    pub arguments: serde_json::Map<String, JsonValue>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmMessage {
    pub role: String,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<LlmToolCall>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub images: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmToolSpec {
    pub name: String,
    pub description: String,
    pub parameters: JsonValue,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmChatOptions {
    pub num_ctx: u32,
    pub temperature: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmChatRequest {
    pub request_id: String,
    pub model: String,
    pub messages: Vec<LlmMessage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tools: Option<Vec<LlmToolSpec>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format: Option<JsonValue>,
    pub options: LlmChatOptions,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keep_alive: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub think: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum LlmStreamEvent {
    Token {
        text: String,
    },
    ToolCall {
        call: LlmToolCall,
    },
    #[serde(rename_all = "camelCase")]
    Done {
        prompt_tokens: Option<u64>,
        completion_tokens: Option<u64>,
    },
    Error {
        message: String,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmChatResult {
    pub message: LlmMessage,
    pub cancelled: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LocalOnlyMode {
    On,
    Off,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OllamaStatus {
    pub reachable: bool,
    pub version: Option<String>,
    pub base_url: String,
    pub local_only: LocalOnlyMode,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmModelInfo {
    pub name: String,
    pub digest: String,
    pub size_bytes: u64,
    pub capabilities: Vec<String>,
    pub context_length: Option<u64>,
    pub parameter_size: Option<String>,
    pub quantization: Option<String>,
    pub family: Option<String>,
    pub license: Option<String>,
    pub remote: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadedModel {
    pub name: String,
    pub size_bytes: u64,
    pub size_vram_bytes: u64,
    pub context_length: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum GpuVendor {
    Nvidia,
    Amd,
    Intel,
    Apple,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum GpuProbeSource {
    Nvml,
    Dxgi,
    Sysfs,
    Metal,
    Sysinfo,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuInfo {
    pub vendor: GpuVendor,
    pub name: String,
    pub vram_bytes: Option<u64>,
    pub unified_memory: bool,
    pub discrete: bool,
    pub driver: Option<String>,
    pub source: GpuProbeSource,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HardwareProfile {
    pub os: String,
    pub arch: String,
    pub cpu_model: String,
    pub physical_cores: Option<u32>,
    pub logical_cores: u32,
    pub total_ram_bytes: u64,
    pub cpu_features: Vec<String>,
    pub gpus: Vec<GpuInfo>,
    pub primary_gpu: Option<GpuInfo>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LlmErrorKind {
    NotLoopback,
    InvalidUrl,
    Unreachable,
    CloudModelRefused,
    Http,
    Protocol,
    Cancelled,
    NoBook,
    SqlRejected,
    SqlFailed,
    NotImplemented,
}

/// Error returned by every LLM command; serializes as `{kind, message}`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LlmError {
    pub kind: LlmErrorKind,
    pub message: String,
}

impl LlmError {
    pub fn new(kind: LlmErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }

    #[cfg(test)]
    pub fn not_implemented(task: &str) -> Self {
        Self::new(
            LlmErrorKind::NotImplemented,
            format!("not implemented: {task}"),
        )
    }
}

impl std::fmt::Display for LlmError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:?}: {}", self.kind, self.message)
    }
}

impl std::error::Error for LlmError {}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadonlySqlResult {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<JsonValue>>,
    pub truncated: bool,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn stream_event_round_trips_with_kind_tag() {
        let done = LlmStreamEvent::Done {
            prompt_tokens: Some(12),
            completion_tokens: None,
        };
        let v = serde_json::to_value(&done).unwrap();
        assert_eq!(
            v,
            json!({"kind": "done", "promptTokens": 12, "completionTokens": null})
        );
        assert_eq!(serde_json::from_value::<LlmStreamEvent>(v).unwrap(), done);

        let call = LlmStreamEvent::ToolCall {
            call: LlmToolCall {
                id: "c1".into(),
                name: "t".into(),
                arguments: serde_json::Map::new(),
            },
        };
        let v = serde_json::to_value(&call).unwrap();
        assert_eq!(v["kind"], "toolCall");
        assert_eq!(serde_json::from_value::<LlmStreamEvent>(v).unwrap(), call);
    }

    #[test]
    fn chat_request_round_trips_camel_case() {
        let raw = json!({
            "requestId": "r1",
            "model": "m",
            "messages": [{"role": "user", "content": "hi"}],
            "options": {"numCtx": 16384, "temperature": 0.0},
            "keepAlive": "5m"
        });
        let req: LlmChatRequest = serde_json::from_value(raw.clone()).unwrap();
        assert_eq!(req.request_id, "r1");
        assert_eq!(req.options.num_ctx, 16384);
        assert_eq!(req.tools, None);
        assert_eq!(serde_json::to_value(&req).unwrap(), raw);
    }

    #[test]
    fn llm_error_serializes_kind_and_message() {
        let err = LlmError::new(LlmErrorKind::NotLoopback, "nope");
        let v = serde_json::to_value(&err).unwrap();
        assert_eq!(v, json!({"kind": "notLoopback", "message": "nope"}));
        assert_eq!(serde_json::from_value::<LlmError>(v).unwrap(), err);
        assert_eq!(
            serde_json::to_value(LlmError::not_implemented("task 04")).unwrap()["kind"],
            "notImplemented"
        );
    }
}
