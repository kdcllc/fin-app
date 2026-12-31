import { Channel, invoke } from "@tauri-apps/api/core";
import type {
  EmbedPort,
  HardwareProfile,
  LlmChatRequest,
  LlmChatResult,
  LlmError,
  LlmErrorKind,
  LlmModelInfo,
  LlmProvider,
  LlmStreamEvent,
  LoadedModel,
  OllamaStatus,
  ReadonlySqlPort,
  ReadonlySqlResult,
} from "./core";

const ERROR_KINDS: ReadonlySet<string> = new Set<LlmErrorKind>([
  "notLoopback",
  "invalidUrl",
  "unreachable",
  "cloudModelRefused",
  "http",
  "protocol",
  "cancelled",
  "noBook",
  "sqlRejected",
  "sqlFailed",
  "notImplemented",
]);

/** Normalize a rejected invoke into an `LlmError`; unknown shapes become `kind: "protocol"`. */
export function toLlmError(e: unknown): LlmError {
  if (typeof e === "object" && e !== null) {
    const { kind, message } = e as { kind?: unknown; message?: unknown };
    if (typeof kind === "string" && ERROR_KINDS.has(kind) && typeof message === "string") {
      return { kind: kind as LlmErrorKind, message };
    }
  }
  if (e instanceof Error) return { kind: "protocol", message: e.message };
  return { kind: "protocol", message: typeof e === "string" ? e : "unexpected error" };
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    throw toLlmError(e);
  }
}

export function llmStatus(baseUrl: string): Promise<OllamaStatus> {
  return call<OllamaStatus>("llm_status", { baseUrl });
}

export function llmListModels(baseUrl: string): Promise<LlmModelInfo[]> {
  return call<LlmModelInfo[]>("llm_list_models", { baseUrl });
}

export function llmLoadedModels(baseUrl: string): Promise<LoadedModel[]> {
  return call<LoadedModel[]>("llm_loaded_models", { baseUrl });
}

export function hardwareProfile(): Promise<HardwareProfile> {
  return call<HardwareProfile>("hardware_profile");
}

export function readonlySqlQuery(sql: string, maxRows: number): Promise<ReadonlySqlResult> {
  return call<ReadonlySqlResult>("readonly_sql_query", { sql, maxRows });
}

export function createOllamaProvider(baseUrl: string): LlmProvider {
  return {
    chat(req: LlmChatRequest, onEvent: (e: LlmStreamEvent) => void): Promise<LlmChatResult> {
      const onEventChannel = new Channel<LlmStreamEvent>();
      onEventChannel.onmessage = onEvent;
      return call<LlmChatResult>("llm_chat", { baseUrl, request: req, onEvent: onEventChannel });
    },
    async cancel(requestId: string): Promise<void> {
      await call<void>("llm_cancel", { requestId });
    },
  };
}

/** Local Ollama embeddings; errors are normalized like chat errors. */
export function createOllamaEmbedPort(baseUrl: string): EmbedPort {
  return {
    embed(model: string, inputs: string[]): Promise<number[][]> {
      return call<number[][]>("llm_embed", { baseUrl, model, inputs });
    },
  };
}

export function createReadonlySqlPort(): ReadonlySqlPort {
  return { query: readonlySqlQuery };
}
