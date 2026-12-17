/**
 * Outlook sending: typed wrappers for the Rust commands (`src-tauri/src/outlook.rs`) and the
 * persisted Outlook settings (`outlook` key of `settings.json`). No token is ever kept here:
 * the refresh token lives in the OS password store, behind the Rust commands.
 */
import { invoke } from "@tauri-apps/api/core";
import { LazyStore } from "@tauri-apps/plugin-store";
import type { OutlookConnection, OutlookSettings } from "./settings";

export type OutlookErrorCode =
  | "invalid_client_id"
  | "cancelled"
  | "timeout"
  | "denied"
  | "admin_approval"
  | "sign_in_expired"
  | "no_password_store"
  | "offline"
  | "busy"
  | "too_large"
  | "bad_attachment"
  | "bad_address"
  | "send_unknown"
  | "rejected";

const CODES: ReadonlySet<string> = new Set<OutlookErrorCode>([
  "invalid_client_id",
  "cancelled",
  "timeout",
  "denied",
  "admin_approval",
  "sign_in_expired",
  "no_password_store",
  "offline",
  "busy",
  "too_large",
  "bad_attachment",
  "bad_address",
  "send_unknown",
  "rejected",
]);

export class OutlookError extends Error {
  readonly code: OutlookErrorCode;
  /** Seconds Microsoft asked to wait, when it said (code `busy`). */
  readonly retryAfterSecs: number | null;

  constructor(code: OutlookErrorCode, message: string, retryAfterSecs: number | null = null) {
    super(message);
    this.name = "OutlookError";
    this.code = code;
    this.retryAfterSecs = retryAfterSecs;
  }
}

/** Turn whatever a command rejected with into an `OutlookError`. */
export function toOutlookError(e: unknown): OutlookError {
  if (e instanceof OutlookError) return e;
  if (typeof e === "object" && e !== null) {
    const o = e as { code?: unknown; message?: unknown; retryAfterSecs?: unknown };
    if (typeof o.code === "string" && CODES.has(o.code)) {
      return new OutlookError(
        o.code as OutlookErrorCode,
        typeof o.message === "string" ? o.message : "Outlook request failed.",
        typeof o.retryAfterSecs === "number" ? o.retryAfterSecs : null,
      );
    }
  }
  return new OutlookError("rejected", "Outlook request failed.");
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    throw toOutlookError(e);
  }
}

export interface OutlookAccount {
  address: string;
  name: string | null;
}

export interface OutlookMessage {
  to: string[];
  cc: string[];
  subject: string;
  /** Plain text. */
  body: string;
  /** Archived file paths inside the open book's invoice archive. */
  attachments: string[];
}

/** A random id for a new connection; matches the pattern the backend checks. */
export function newConnectionId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return `c${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** Sign in in the system browser; resolves when the account is connected. */
export function outlookConnect(clientId: string, connectionId: string): Promise<OutlookAccount> {
  return call<OutlookAccount>("outlook_connect", { clientId, connectionId });
}

export function outlookCancelConnect(): Promise<void> {
  return call<void>("outlook_cancel_connect");
}

export function outlookSend(
  clientId: string,
  connectionId: string,
  message: OutlookMessage,
): Promise<void> {
  return call<void>("outlook_send", { clientId, connectionId, message });
}

export function outlookDisconnect(connectionId: string): Promise<void> {
  return call<void>("outlook_disconnect", { connectionId });
}

export function outlookHasSignIn(connectionId: string): Promise<boolean> {
  return call<boolean>("outlook_has_sign_in", { connectionId });
}

// ---------------------------------------------------------------- settings

const OUTLOOK_KEY = "outlook";
const CONNECTION_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const store = new LazyStore("settings.json");

export const DEFAULT_OUTLOOK: OutlookSettings = { clientId: null, connections: {} };

/** Settings key of one business in one book. */
export function outlookKey(bookPath: string, businessId: number): string {
  return `${bookPath}::${businessId}`;
}

function cleanConnection(value: unknown): OutlookConnection | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.connectionId !== "string" || !CONNECTION_ID_RE.test(v.connectionId)) return null;
  if (typeof v.address !== "string" || v.address.trim() === "") return null;
  return {
    connectionId: v.connectionId,
    address: v.address,
    name: typeof v.name === "string" && v.name !== "" ? v.name : null,
  };
}

/** Defaults merged with the valid stored fields; broken entries are dropped. */
export function normalizeOutlookSettings(stored: unknown): OutlookSettings {
  if (typeof stored !== "object" || stored === null) {
    return { clientId: null, connections: {} };
  }
  const s = stored as { clientId?: unknown; connections?: unknown };
  const clientId =
    typeof s.clientId === "string" && s.clientId.trim() !== "" ? s.clientId.trim() : null;
  const entries: [string, OutlookConnection][] = [];
  if (typeof s.connections === "object" && s.connections !== null) {
    for (const [key, value] of Object.entries(s.connections)) {
      const conn = cleanConnection(value);
      if (conn) entries.push([key, conn]);
    }
  }
  return { clientId, connections: Object.fromEntries(entries) };
}

/** A missing field or a failed read means "not connected"; never throws. */
export async function loadOutlookSettings(): Promise<OutlookSettings> {
  try {
    return normalizeOutlookSettings(await store.get<unknown>(OUTLOOK_KEY));
  } catch {
    return { clientId: null, connections: {} };
  }
}

// Changes run one after another, so two in a row cannot lose one another.
let queue: Promise<unknown> = Promise.resolve();

function change(mutate: (current: OutlookSettings) => OutlookSettings): Promise<OutlookSettings> {
  const run = async (): Promise<OutlookSettings> => {
    const next = mutate(await loadOutlookSettings());
    await store.set(OUTLOOK_KEY, next);
    await store.save();
    return next;
  };
  const result = queue.then(run, run);
  queue = result.catch(() => undefined);
  return result;
}

/** Remember a signed-in account under `key`; `null` forgets it. */
export function saveOutlookConnection(
  key: string,
  connection: OutlookConnection | null,
): Promise<OutlookSettings> {
  return change((current) => {
    const rest = Object.entries(current.connections).filter(([k]) => k !== key);
    const clean = connection === null ? null : cleanConnection(connection);
    if (connection !== null && clean === null) {
      throw new Error("invalid Outlook connection");
    }
    return {
      ...current,
      connections: Object.fromEntries(clean ? [...rest, [key, clean]] : rest),
    };
  });
}

/** Set (or clear with `null`) the application (client) id. */
export function setOutlookClientId(clientId: string | null): Promise<OutlookSettings> {
  return change((current) => ({
    ...current,
    clientId: clientId !== null && clientId.trim() !== "" ? clientId.trim() : null,
  }));
}
