/** Persisted local-AI settings (store key `ai` in the same `settings.json` as `src/settings.ts`). */
import { LazyStore } from "@tauri-apps/plugin-store";

export interface AiSettings {
  baseUrl: string;
  primaryModel: string | null;
  numCtx: number;
  sqlToolEnabled: boolean;
  /** Model for statement parsing; absent/null falls back to `primaryModel`. */
  statementsModel?: string | null;
  /** Optional small model that tidies up unclear Ask questions; absent/null/empty means off. */
  clarifyModel?: string | null;
  /** Local embedding model for the statement library search; absent/null/empty means off. */
  embedModel?: string | null;
}

export const DEFAULT_AI_SETTINGS: AiSettings = {
  baseUrl: "http://127.0.0.1:11434",
  primaryModel: null,
  numCtx: 16384,
  sqlToolEnabled: false,
};

const AI_KEY = "ai";
const store = new LazyStore("settings.json");

const NUM_CTX_MIN = 4096;
const NUM_CTX_MAX = 65536;

function isLoopbackHost(host: string): boolean {
  if (host === "localhost" || host === "[::1]") return true;
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return m !== null && m.slice(1).every((o) => Number(o) <= 255);
}

function validateBaseUrl(baseUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return "baseUrl must be a valid URL";
  }
  if (url.protocol !== "http:") return "baseUrl must use http://";
  if (url.username !== "" || url.password !== "") return "baseUrl must not contain credentials";
  if (!isLoopbackHost(url.hostname)) {
    return "baseUrl host must be 127.x.x.x, [::1] or localhost";
  }
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") {
    return "baseUrl must not contain a path";
  }
  return null;
}

/** Pure validation: loopback-only http base URL and an integer context size in 4096-65536. */
export function validateAiSettings(s: AiSettings): { ok: true } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const urlError = validateBaseUrl(s.baseUrl);
  if (urlError) errors.push(urlError);
  if (!Number.isInteger(s.numCtx) || s.numCtx < NUM_CTX_MIN || s.numCtx > NUM_CTX_MAX) {
    errors.push(`numCtx must be an integer between ${NUM_CTX_MIN} and ${NUM_CTX_MAX}`);
  }
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

/** Defaults merged with valid stored fields; any store error yields the defaults. */
export async function loadAiSettings(): Promise<AiSettings> {
  try {
    const stored = await store.get<Partial<AiSettings>>(AI_KEY);
    if (typeof stored !== "object" || stored === null) return { ...DEFAULT_AI_SETTINGS };
    const merged: AiSettings = { ...DEFAULT_AI_SETTINGS };
    if (typeof stored.baseUrl === "string" && validateBaseUrl(stored.baseUrl) === null) {
      merged.baseUrl = stored.baseUrl;
    }
    if (typeof stored.primaryModel === "string" || stored.primaryModel === null) {
      merged.primaryModel = stored.primaryModel;
    }
    if (
      typeof stored.numCtx === "number" &&
      Number.isInteger(stored.numCtx) &&
      stored.numCtx >= NUM_CTX_MIN &&
      stored.numCtx <= NUM_CTX_MAX
    ) {
      merged.numCtx = stored.numCtx;
    }
    if (typeof stored.statementsModel === "string" || stored.statementsModel === null) {
      merged.statementsModel = stored.statementsModel;
    }
    if (typeof stored.clarifyModel === "string" || stored.clarifyModel === null) {
      merged.clarifyModel = stored.clarifyModel;
    }
    if (typeof stored.embedModel === "string" || stored.embedModel === null) {
      merged.embedModel = stored.embedModel;
    }
    if (typeof stored.sqlToolEnabled === "boolean") merged.sqlToolEnabled = stored.sqlToolEnabled;
    return merged;
  } catch {
    return { ...DEFAULT_AI_SETTINGS };
  }
}

/** Statements model if set and non-empty, else the primary model, else null. */
export function resolveStatementsModel(s: AiSettings): string | null {
  if (s.statementsModel) return s.statementsModel;
  return s.primaryModel ? s.primaryModel : null;
}

/** Model for the Ask surface: the non-empty primary model, else null. */
export function resolveAskModel(s: AiSettings): string | null {
  return s.primaryModel ? s.primaryModel : null;
}

/** Clarify model if set and non-empty, else null; never falls back to another model. */
export function resolveClarifyModel(s: AiSettings): string | null {
  return s.clarifyModel ? s.clarifyModel : null;
}

/** Embed model if set and non-empty, else null; never falls back to another model. */
export function resolveEmbedModel(s: AiSettings): string | null {
  return s.embedModel ? s.embedModel : null;
}

export async function saveAiSettings(s: AiSettings): Promise<void> {
  const result = validateAiSettings(s);
  if (!result.ok) throw new Error(result.errors.join("; "));
  await store.set(AI_KEY, s);
  await store.save();
}
