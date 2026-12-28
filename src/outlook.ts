/**
 * Outlook sending: typed wrappers for the Rust commands (`src-tauri/src/outlook.rs`) and the
 * persisted Outlook settings (`outlook` key of `settings.json`).
 *
 * Shared through the book: once a book is open (`setOutlookBook`), the application ID, each
 * business's account and the latest refresh token are also kept in the book, so any computer
 * that opens it can send. Each computer keeps its own copy of the token in its password store;
 * the book copy fills it when missing, and a send that rotates the token writes it back.
 * A token passes through here only to be copied; never log it.
 */
import { invoke } from "@tauri-apps/api/core";
import { LazyStore } from "@tauri-apps/plugin-store";
import type { Repositories } from "./core";
import { loadSettings, type OutlookConnection, type OutlookSettings } from "./settings";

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
  | "rejected"
  | "needs_read_permission";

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
  "needs_read_permission",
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

/** One inbox message, as `outlook_list_messages` returns it (read-only). */
export interface OutlookInboxMessage {
  id: string;
  internetMessageId: string | null;
  /** The Outlook conversation id, when Graph reported one. */
  conversationId?: string | null;
  subject: string;
  fromAddress: string;
  fromName: string | null;
  /** ISO-8601 UTC. */
  receivedAt: string;
  bodyType: "text" | "html";
  body: string;
  headers: { name: string; value: string }[];
  /** The `In-Reply-To` header value (the Message-ID of the mail answered), `null` when absent. */
  inReplyTo: string | null;
  /** The `References` header value (the thread's Message-IDs), `null` when absent. */
  references: string | null;
  /** The folder the message was read from. */
  folder: "inbox" | "junk";
  /** True when the body or a header value was cut to its limit. */
  truncated: boolean;
}

export interface OutlookMessage {
  to: string[];
  cc: string[];
  subject: string;
  /** Plain text. */
  body: string;
  /** Archived file paths inside the open book's invoice archive. */
  attachments: string[];
  /** Alias to send as; `outlookSend` fills it from the connection's saved alias when left out. */
  sendAs?: string;
  /**
   * The letter's `[ref ...]` token. When set, the backend looks the sent copy up in Sent Items
   * after a successful send and returns its Message-ID; it is not part of the mail.
   */
  trackingRef?: string;
}

/** What `outlookSend` resolves with; `internetMessageId` only for a tracked send whose copy was found. */
export interface OutlookSendResult {
  internetMessageId?: string;
  /** The Outlook conversation id of the sent copy, when it was found and Graph reported one. */
  conversationId?: string;
}

/** Same rule as the backend's address check: one plain address. */
export function validSendAs(value: string): boolean {
  const a = value.trim();
  const at = a.indexOf("@");
  if (at < 1 || at === a.length - 1 || a.indexOf("@", at + 1) !== -1) return false;
  return ![...a].some((c) => /[\s<>,;]/.test(c) || c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
}

/** A random id for a new connection; matches the pattern the backend checks. */
export function newConnectionId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return `c${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** Sign in in the system browser; resolves when the account is connected. */
export function outlookConnect(
  clientId: string,
  connectionId: string,
  readMail?: boolean,
): Promise<OutlookAccount> {
  // `readMail` (Data brokers only) also asks for Mail.Read; Business sends exactly the two ids.
  return call<OutlookAccount>(
    "outlook_connect",
    readMail ? { clientId, connectionId, readMail: true } : { clientId, connectionId },
  );
}

export function outlookCancelConnect(): Promise<void> {
  return call<void>("outlook_cancel_connect");
}

/**
 * Send one message. With a book open, a missing local sign-in is first filled from the book; a
 * sign-in that expired here is tried once more with the book's newer token; afterwards the
 * (possibly rotated) token is copied back to the book.
 */
export async function outlookSend(
  clientId: string,
  connectionId: string,
  message: OutlookMessage,
): Promise<OutlookSendResult> {
  const sendAs = message.sendAs ?? (await sendAsFor(connectionId));
  const full = sendAs ? { ...message, sendAs } : message;
  const send = async (): Promise<OutlookSendResult> => {
    const r = await call<
      { internetMessageId?: string | null; conversationId?: string | null } | null | undefined
    >("outlook_send", {
      clientId,
      connectionId,
      message: full,
    });
    return {
      ...(typeof r?.internetMessageId === "string"
        ? { internetMessageId: r.internetMessageId }
        : {}),
      ...(typeof r?.conversationId === "string" ? { conversationId: r.conversationId } : {}),
    };
  };
  const repo = bookRepo;
  if (repo === null) return send();
  await fillLocalSignIn(connectionId);
  let result: OutlookSendResult;
  try {
    result = await send();
  } catch (e) {
    const err = toOutlookError(e);
    if (err.code !== "sign_in_expired") throw err;
    const shared = await sharedToken(connectionId).catch(() => null);
    const local = await outlookExportSignIn(connectionId).catch(() => null);
    if (shared === null || shared === local) throw err;
    await outlookImportSignIn(connectionId, shared);
    result = await send();
  }
  await publishSignIn(connectionId);
  return result;
}

/**
 * Test the sign-in without sending anything: refreshes the token and reads the profile.
 * Uses the same book-token sync as `outlookSend`. Resolves with the account Microsoft reports.
 */
export async function outlookCheckConnection(
  clientId: string,
  connectionId: string,
): Promise<OutlookAccount> {
  const check = () => call<OutlookAccount>("outlook_check_connection", { clientId, connectionId });
  if (bookRepo === null) return check();
  await fillLocalSignIn(connectionId);
  let result: OutlookAccount;
  try {
    result = await check();
  } catch (e) {
    const err = toOutlookError(e);
    if (err.code !== "sign_in_expired") throw err;
    const shared = await sharedToken(connectionId).catch(() => null);
    const local = await outlookExportSignIn(connectionId).catch(() => null);
    if (shared === null || shared === local) throw err;
    await outlookImportSignIn(connectionId, shared);
    result = await check();
  }
  await publishSignIn(connectionId);
  return result;
}

/**
 * List inbox messages (oldest first, read-only). Uses the same book-token sync as `outlookSend`.
 * `more` is true when the list stopped at `max` with mail left.
 */
export async function outlookListMessages(
  clientId: string,
  connectionId: string,
  opts: { since?: string; max: number },
): Promise<{ messages: OutlookInboxMessage[]; more: boolean }> {
  const args: Record<string, unknown> = { clientId, connectionId, max: opts.max };
  if (opts.since !== undefined) args.since = opts.since;
  const list = () =>
    call<{ messages: OutlookInboxMessage[]; more: boolean }>("outlook_list_messages", args);
  if (bookRepo === null) return list();
  await fillLocalSignIn(connectionId);
  let result: { messages: OutlookInboxMessage[]; more: boolean };
  try {
    result = await list();
  } catch (e) {
    const err = toOutlookError(e);
    if (err.code !== "sign_in_expired") throw err;
    const shared = await sharedToken(connectionId).catch(() => null);
    const local = await outlookExportSignIn(connectionId).catch(() => null);
    if (shared === null || shared === local) throw err;
    await outlookImportSignIn(connectionId, shared);
    result = await list();
  }
  await publishSignIn(connectionId);
  return result;
}

export function outlookDisconnect(connectionId: string): Promise<void> {
  return call<void>("outlook_disconnect", { connectionId });
}

/** Whether this computer can send for the connection; with a book open, the book's copy counts. */
export async function outlookHasSignIn(connectionId: string): Promise<boolean> {
  const local = await call<boolean>("outlook_has_sign_in", { connectionId });
  if (local || bookRepo === null) return local;
  return fillLocalSignIn(connectionId);
}

/** This computer's refresh token for the connection, to copy into the book; `null` when none. */
export function outlookExportSignIn(connectionId: string): Promise<string | null> {
  return call<string | null>("outlook_export_sign_in", { connectionId });
}

/** Put a refresh token copied from the book into this computer's password store. */
export function outlookImportSignIn(connectionId: string, refreshToken: string): Promise<void> {
  return call<void>("outlook_import_sign_in", { connectionId, refreshToken });
}

// ---------------------------------------------------------------- shared through the book

type OutlookRepo = Repositories["outlook"];
type PrivacyOutlookRepo = Repositories["privacyOutlook"];

let bookRepo: OutlookRepo | null = null;
let privacyRepo: PrivacyOutlookRepo | null = null;
let privacyAvailable: () => Promise<boolean> = () => Promise.resolve(true);

/** The module's repository, or `null` when none is wired or its schema is not applied in this book. */
async function activePrivacy(): Promise<PrivacyOutlookRepo | null> {
  if (privacyRepo === null) return null;
  try {
    return (await privacyAvailable()) ? privacyRepo : null;
  } catch {
    return null;
  }
}

/**
 * Share Outlook through the open book from now on; `null` stops (no book open). The optional
 * second repository holds the data-brokers module's account.
 */
export function setOutlookBook(
  repo: OutlookRepo | null,
  privacy: PrivacyOutlookRepo | null = null,
  /** Whether the module's table exists in this book; omitted means always. */
  available: () => Promise<boolean> = () => Promise.resolve(true),
): void {
  bookRepo = repo;
  privacyRepo = repo === null ? null : privacy;
  privacyAvailable = available;
}

/** The module id that has an account in the book (`privacy_outlook`). */
const MODULE_ID = "data-brokers";

/** In-memory `connections` key of a module's account. */
export function outlookModuleKey(bookPath: string, moduleId: string): string {
  return `${bookPath}::module:${moduleId}`;
}

/** The book's copy of a connection's token, from whichever repository holds the connection. */
async function sharedToken(connectionId: string): Promise<string | null> {
  const fromBusiness = bookRepo === null ? null : await bookRepo.tokenFor(connectionId);
  if (fromBusiness !== null) return fromBusiness;
  return (await (await activePrivacy())?.tokenFor(connectionId)) ?? null;
}

/** Copy the book's token into the password store when this computer has none. True when it can send. */
async function fillLocalSignIn(connectionId: string): Promise<boolean> {
  if (await call<boolean>("outlook_has_sign_in", { connectionId }).catch(() => false)) return true;
  const shared = await sharedToken(connectionId).catch(() => null);
  if (shared === null) return false;
  await outlookImportSignIn(connectionId, shared);
  return true;
}

/** Copy this computer's token into the book; a failure only means the book copy stays older. */
async function publishSignIn(connectionId: string): Promise<void> {
  try {
    const token = await outlookExportSignIn(connectionId);
    if (token !== null) {
      // Each repository ignores a connection that is not its own.
      await bookRepo?.setToken(connectionId, token);
      await (await activePrivacy())?.setToken(connectionId, token);
    }
  } catch {
    // The send already succeeded; the next send copies it again.
  }
}

/** Settings key prefix of the open book, or `null` when no book path is known. */
async function bookPrefix(): Promise<string | null> {
  try {
    const path = (await loadSettings()).bookPath;
    return path ? outlookKey(path, 0).slice(0, -1) : null;
  } catch {
    return null;
  }
}

const MIGRATED_KEY = "outlookSharedBooks";

/**
 * The book's Outlook settings merged over this computer's. The first time a book is shared, the
 * computer's own client ID and accounts for that book are copied into it (with their tokens);
 * after that the book alone says who is connected, so a disconnect elsewhere is not undone.
 */
async function withBook(repo: OutlookRepo, local: OutlookSettings): Promise<OutlookSettings> {
  const prefix = await bookPrefix();
  if (prefix === null) return local;
  let clientId = await repo.getClientId();
  const migrated = ((await store.get<unknown>(MIGRATED_KEY).catch(() => null)) ?? []) as unknown;
  const done = Array.isArray(migrated) && migrated.includes(prefix);
  if (!done) {
    if (clientId === null && local.clientId !== null) {
      await repo.setClientId(local.clientId);
      clientId = local.clientId;
    }
    const existing = new Set((await repo.list()).map((r) => r.business_id));
    for (const [key, conn] of Object.entries(local.connections)) {
      if (!key.startsWith(prefix)) continue;
      const businessId = Number(key.slice(prefix.length));
      if (!Number.isInteger(businessId) || existing.has(businessId)) continue;
      try {
        await repo.upsert({
          business_id: businessId,
          connection_id: conn.connectionId,
          address: conn.address,
          name: conn.name,
        });
        await publishSignIn(conn.connectionId);
      } catch {
        // A business that no longer exists, or a read-only book: leave it on this computer.
      }
    }
    await store.set(MIGRATED_KEY, [...(Array.isArray(migrated) ? migrated : []), prefix]);
    await store.save();
  }
  // With a book open the book alone answers: path-keyed local entries are only the one-time import.
  const shared = (await repo.list()).map(
    (r) =>
      [
        `${prefix}${r.business_id}`,
        {
          connectionId: r.connection_id,
          address: r.address,
          name: r.name,
          ...(r.send_as ? { sendAs: r.send_as } : {}),
        },
      ] as [string, OutlookConnection],
  );
  const module = (await (await activePrivacy())?.get()) ?? null;
  if (module !== null) {
    shared.push([
      `${prefix}module:${MODULE_ID}`,
      {
        connectionId: module.connection_id,
        address: module.address,
        name: module.name,
        ...(module.send_as ? { sendAs: module.send_as } : {}),
      },
    ]);
  }
  return { clientId, connections: Object.fromEntries(shared) };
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
    ...(typeof v.sendAs === "string" && v.sendAs.trim() !== "" ? { sendAs: v.sendAs.trim() } : {}),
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
  let local: OutlookSettings;
  try {
    local = normalizeOutlookSettings(await store.get<unknown>(OUTLOOK_KEY));
  } catch {
    local = { clientId: null, connections: {} };
  }
  if (bookRepo === null) return local;
  try {
    return await withBook(bookRepo, local);
  } catch {
    return local;
  }
}

/** This computer's settings only (the change queue edits these). */
async function loadLocalOutlookSettings(): Promise<OutlookSettings> {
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
    const next = mutate(await loadLocalOutlookSettings());
    await store.set(OUTLOOK_KEY, next);
    await store.save();
    return next;
  };
  const result = queue.then(run, run);
  queue = result.catch(() => undefined);
  return result;
}

/** Remember a signed-in account under `key`; `null` forgets it. */
export async function saveOutlookConnection(
  key: string,
  connection: OutlookConnection | null,
): Promise<OutlookSettings> {
  const repo = bookRepo;
  const prefix = repo === null ? null : await bookPrefix();
  if (repo !== null && prefix !== null && key === `${prefix}module:${MODULE_ID}`) {
    // The module's account lives in `privacy_outlook`; it is never parsed as a business id.
    const privacy = await activePrivacy();
    if (privacy === null) throw new Error("module Outlook connection is not available");
    const clean = connection === null ? null : cleanConnection(connection);
    if (connection !== null && clean === null) throw new Error("invalid Outlook connection");
    if (clean === null) await privacy.remove();
    else {
      await privacy.upsert({
        connection_id: clean.connectionId,
        address: clean.address,
        name: clean.name,
      });
      await publishSignIn(clean.connectionId);
    }
    return loadOutlookSettings();
  }
  if (repo !== null && prefix !== null && key.startsWith(prefix)) {
    const businessId = Number(key.slice(prefix.length));
    if (Number.isInteger(businessId)) {
      const clean = connection === null ? null : cleanConnection(connection);
      if (connection !== null && clean === null) throw new Error("invalid Outlook connection");
      if (clean === null) await repo.remove(businessId);
      else {
        await repo.upsert({
          business_id: businessId,
          connection_id: clean.connectionId,
          address: clean.address,
          name: clean.name,
        });
        await publishSignIn(clean.connectionId);
      }
    }
  }
  if (repo !== null && prefix !== null && key.startsWith(prefix)) {
    // A book is open: the book tables are the only copy (the token stays in the password store).
    const businessId = Number(key.slice(prefix.length));
    if (Number.isInteger(businessId)) return loadOutlookSettings();
  }
  await change((current) => {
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
  return loadOutlookSettings();
}

/** The saved alias of a connection (book or this computer), or `null`. Never throws. */
export async function sendAsFor(connectionId: string): Promise<string | null> {
  try {
    if (bookRepo !== null) {
      const rows = await bookRepo.list();
      const hit = rows.find((r) => r.connection_id === connectionId);
      if (hit) return hit.send_as;
      const module = (await (await activePrivacy())?.get()) ?? null;
      if (module?.connection_id === connectionId) return module.send_as;
      return null;
    }
    const local = await loadLocalOutlookSettings();
    const found = Object.values(local.connections).find((c) => c.connectionId === connectionId);
    return found?.sendAs ?? null;
  } catch {
    return null;
  }
}

/**
 * Save (or clear, with a blank value) the alias to send as for the account under `key`.
 * Rejects when the value is not one plain address or no account is saved under `key`.
 */
export async function setOutlookSendAs(key: string, sendAs: string): Promise<OutlookSettings> {
  const value = sendAs.trim();
  if (value !== "" && !validSendAs(value)) throw new Error("That is not a valid email address.");
  const repo = bookRepo;
  const prefix = repo === null ? null : await bookPrefix();
  if (repo !== null && prefix !== null && key === `${prefix}module:${MODULE_ID}`) {
    const privacy = await activePrivacy();
    if (privacy === null) throw new Error("module Outlook connection is not available");
    await privacy.setSendAs(value === "" ? null : value);
    return loadOutlookSettings();
  }
  if (repo !== null && prefix !== null && key.startsWith(prefix)) {
    const businessId = Number(key.slice(prefix.length));
    if (Number.isInteger(businessId)) {
      await repo.setSendAs(businessId, value === "" ? null : value);
      return loadOutlookSettings();
    }
  }
  await change((current) => {
    const conn = current.connections[key];
    if (!conn) throw new Error("No Outlook account is connected.");
    const rest: OutlookConnection = {
      connectionId: conn.connectionId,
      address: conn.address,
      name: conn.name,
    };
    return {
      ...current,
      connections: {
        ...current.connections,
        [key]: value === "" ? rest : { ...rest, sendAs: value },
      },
    };
  });
  return loadOutlookSettings();
}

/** Set (or clear with `null`) the application (client) id, in the book too when one is open. */
export async function setOutlookClientId(clientId: string | null): Promise<OutlookSettings> {
  const next = clientId !== null && clientId.trim() !== "" ? clientId.trim() : null;
  if (bookRepo !== null) await bookRepo.setClientId(next);
  // With a book open the book holds the only copy.
  if (bookRepo === null || (await bookPrefix()) === null) {
    await change((current) => ({ ...current, clientId: next }));
  }
  return loadOutlookSettings();
}

// ---------------------------------------------------------------- connecting

/** An account that was signed in and saved. */
export interface ConnectedAccount {
  address: string;
  connectionId: string;
}

/**
 * Sign in and remember the account under `key`. The old sign-in is removed only after the save
 * succeeded; when the save fails or `isGone()` says the screen left, the new sign-in is removed.
 * Resolves `null` when the screen is gone. Rejects with the `OutlookError` or the save error.
 */
export async function connectOutlookAccount(args: {
  clientId: string;
  key: string;
  oldConnectionId: string | null;
  isGone: () => boolean;
  /** Also ask to read the inbox (the Data brokers connection only). */
  readMail?: boolean;
}): Promise<ConnectedAccount | null> {
  const connectionId = newConnectionId();
  const account = await outlookConnect(args.clientId, connectionId, args.readMail);
  if (args.isGone()) {
    await outlookDisconnect(connectionId).catch(() => undefined);
    return null;
  }
  try {
    await saveOutlookConnection(args.key, {
      connectionId,
      address: account.address,
      name: account.name,
    });
  } catch (e) {
    await outlookDisconnect(connectionId).catch(() => undefined);
    throw e;
  }
  if (args.oldConnectionId !== null && args.oldConnectionId !== connectionId) {
    await outlookDisconnect(args.oldConnectionId).catch(() => undefined);
  }
  return { address: account.address, connectionId };
}
