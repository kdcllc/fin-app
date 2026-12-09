/** Shared contracts for the local LLM provider, hardware profile and IPC errors. Types only. */

export type ChatRole = "system" | "user" | "assistant" | "tool";
export type JsonSchema = Record<string, unknown>;

export interface LlmToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface LlmMessage {
  role: ChatRole;
  content: string;
  toolCalls?: LlmToolCall[];
  toolName?: string;
  /** Base64 PNG images (no `data:` prefix); absent = no images. */
  images?: string[];
}

export interface LlmToolSpec {
  name: string;
  description: string;
  parameters: JsonSchema;
}

export interface LlmChatOptions {
  numCtx: number;
  temperature: number;
}

export interface LlmChatRequest {
  requestId: string;
  model: string;
  messages: LlmMessage[];
  tools?: LlmToolSpec[];
  format?: JsonSchema;
  options: LlmChatOptions;
  keepAlive?: string;
  think?: boolean;
}

export type LlmStreamEvent =
  | { kind: "token"; text: string }
  | { kind: "toolCall"; call: LlmToolCall }
  | { kind: "done"; promptTokens: number | null; completionTokens: number | null }
  | { kind: "error"; message: string };

export interface LlmChatResult {
  message: LlmMessage;
  cancelled: boolean;
}

export interface LlmProvider {
  chat(req: LlmChatRequest, onEvent: (e: LlmStreamEvent) => void): Promise<LlmChatResult>;
  cancel(requestId: string): Promise<void>;
}

export type LocalOnlyMode = "on" | "off" | "unknown";

export interface OllamaStatus {
  reachable: boolean;
  version: string | null;
  baseUrl: string;
  localOnly: LocalOnlyMode;
  error: string | null;
}

export interface LlmModelInfo {
  name: string;
  digest: string;
  sizeBytes: number;
  capabilities: string[];
  contextLength: number | null;
  parameterSize: string | null;
  quantization: string | null;
  family: string | null;
  license: string | null;
  remote: boolean;
}

export interface LoadedModel {
  name: string;
  sizeBytes: number;
  sizeVramBytes: number;
  contextLength: number | null;
}

export type GpuVendor = "nvidia" | "amd" | "intel" | "apple" | "other";

export interface GpuInfo {
  vendor: GpuVendor;
  name: string;
  vramBytes: number | null;
  unifiedMemory: boolean;
  discrete: boolean;
  driver: string | null;
  source: "nvml" | "dxgi" | "sysfs" | "metal" | "sysinfo";
}

export interface HardwareProfile {
  os: string;
  arch: string;
  cpuModel: string;
  physicalCores: number | null;
  logicalCores: number;
  totalRamBytes: number;
  cpuFeatures: string[];
  gpus: GpuInfo[];
  primaryGpu: GpuInfo | null;
}

export type HardwareTier =
  | "cpu-16"
  | "cpu-32plus"
  | "vram-6-8"
  | "vram-12"
  | "vram-16-24"
  | "vram-24plus"
  | "apple-16"
  | "apple-32"
  | "apple-64plus";

export interface ModelRecommendation {
  tier: HardwareTier;
  candidates: string[];
  installedChoice: string | null;
  numCtx: number;
  reason: string;
  warnings: string[];
}

export type LlmErrorKind =
  | "notLoopback"
  | "invalidUrl"
  | "unreachable"
  | "cloudModelRefused"
  | "http"
  | "protocol"
  | "cancelled"
  | "noBook"
  | "sqlRejected"
  | "sqlFailed"
  | "notImplemented";

export interface LlmError {
  kind: LlmErrorKind;
  message: string;
}

export interface ReadonlySqlResult {
  columns: string[];
  rows: (string | number | null)[][];
  truncated: boolean;
}
