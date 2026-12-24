/**
 * Data brokers: typed wrappers for the Rust commands in `src-tauri/src/data_brokers.rs`
 * (contract: `tests/fixtures/data-brokers-ipc.json`). The Tavily key only travels from the
 * settings field to the password store; it is never returned, so never log or keep it.
 */
import { invoke } from "@tauri-apps/api/core";

export type DataBrokersIpcErrorCode =
  | "no_key"
  | "invalid_key"
  | "quota"
  | "busy"
  | "offline"
  | "rejected"
  | "too_large"
  | "invalid_request"
  | "store_failed";

const CODES: ReadonlySet<string> = new Set<DataBrokersIpcErrorCode>([
  "no_key",
  "invalid_key",
  "quota",
  "busy",
  "offline",
  "rejected",
  "too_large",
  "invalid_request",
  "store_failed",
]);

export class DataBrokersIpcError extends Error {
  readonly code: DataBrokersIpcErrorCode;

  constructor(code: DataBrokersIpcErrorCode, message: string) {
    super(message);
    this.name = "DataBrokersIpcError";
    this.code = code;
  }
}

/** Turn whatever a command rejected with into a `DataBrokersIpcError`. */
export function toDataBrokersIpcError(e: unknown): DataBrokersIpcError {
  if (e instanceof DataBrokersIpcError) return e;
  if (typeof e === "object" && e !== null) {
    const o = e as { code?: unknown; message?: unknown };
    if (typeof o.code === "string" && CODES.has(o.code)) {
      return new DataBrokersIpcError(
        o.code as DataBrokersIpcErrorCode,
        typeof o.message === "string" ? o.message : "The request failed.",
      );
    }
  }
  return new DataBrokersIpcError("rejected", "The request failed.");
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    throw toDataBrokersIpcError(e);
  }
}

/** One Tavily result. Page text (`rawContent`) is for matching only; never store it. */
export interface TavilyHit {
  url: string;
  title: string;
  content: string;
  rawContent: string | null;
}

export interface TavilySearchResult {
  results: TavilyHit[];
  /** Results dropped for a URL that is not http(s) or is too long, or a malformed entry. */
  dropped: number;
  /** True when any text field was cut to its limit. */
  truncated: boolean;
}

export interface ExportFile {
  /** Relative to the chosen folder, `/`-separated. */
  path: string;
  text: string;
}

export interface ExportRead {
  files: ExportFile[];
  skipped: { path: string; reason: string }[];
}

export async function tavilyKeyStatus(): Promise<{ stored: boolean }> {
  return call<{ stored: boolean }>("data_brokers_tavily_key_status");
}

export async function tavilySetKey(key: string): Promise<void> {
  await call<null>("data_brokers_tavily_set_key", { key });
}

export async function tavilyClearKey(): Promise<void> {
  await call<null>("data_brokers_tavily_clear_key");
}

/** One search (one POST). `includeDomains` empty means no domain filter. */
export async function tavilySearch(
  query: string,
  includeDomains: string[],
  maxResults: number,
): Promise<TavilySearchResult> {
  return call<TavilySearchResult>("data_brokers_tavily_search", {
    query,
    includeDomains,
    maxResults,
  });
}

/** Read a source-export folder (read-only, size and file limits apply). */
export async function readExport(dir: string): Promise<ExportRead> {
  return call<ExportRead>("data_brokers_read_export", { dir });
}

/**
 * The upstream broker list as text (one GET of a fixed address chosen by the app, never by the
 * caller). Parsing and checking it is the core's job.
 */
export async function fetchCatalog(): Promise<string> {
  return call<string>("data_brokers_fetch_catalog");
}
