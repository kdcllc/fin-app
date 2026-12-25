/**
 * Live prices: typed wrappers for the Rust `price_quotes_*` commands
 * (`src-tauri/src/price_quotes.rs`, contract `tests/fixtures/price-quotes-ipc.json`), the
 * per-computer settings in `settings.json` (`livePrices`, `livePricesAttempts`) and the
 * `tauriPriceQuotes` port the core refresh (`refreshPrices`) runs on.
 *
 * The only TypeScript file that invokes `price_quotes_*`. An API key passes through
 * `priceQuotesSetKey` straight to the command; nothing here logs, stores or returns it.
 */
import { invoke } from "@tauri-apps/api/core";
import { LazyStore } from "@tauri-apps/plugin-store";
import {
  QUOTE_PROVIDERS,
  type FetchResult,
  type KeyStatus,
  type PriceQuotePort,
  type ProviderUsage,
  type QuoteAttempt,
  type QuoteProvider,
} from "../../core";

export type PriceQuotesErrorCode =
  | "invalid_input"
  | "no_key"
  | "no_password_store"
  | "book_read_only"
  | "budget_exhausted"
  | "rate_limited"
  | "unauthorized"
  | "offline"
  | "bad_response"
  | "failed";

const CODES: ReadonlySet<string> = new Set<PriceQuotesErrorCode>([
  "invalid_input",
  "no_key",
  "no_password_store",
  "book_read_only",
  "budget_exhausted",
  "rate_limited",
  "unauthorized",
  "offline",
  "bad_response",
  "failed",
]);

const DEFAULT_MESSAGE = "Fetching prices failed.";

export class PriceQuotesError extends Error {
  readonly code: PriceQuotesErrorCode;
  /** Seconds the service asked to wait, when it said. */
  readonly retryAfterSecs: number | null;

  constructor(code: PriceQuotesErrorCode, message: string, retryAfterSecs: number | null = null) {
    super(message);
    this.name = "PriceQuotesError";
    this.code = code;
    this.retryAfterSecs = retryAfterSecs;
  }
}

/** Turn whatever a command rejected with into a `PriceQuotesError` (unknown codes: `failed`). */
export function toPriceQuotesError(e: unknown): PriceQuotesError {
  if (e instanceof PriceQuotesError) return e;
  if (typeof e === "object" && e !== null) {
    const o = e as { code?: unknown; message?: unknown; retryAfterSecs?: unknown };
    const message = typeof o.message === "string" && o.message !== "" ? o.message : DEFAULT_MESSAGE;
    const retry = typeof o.retryAfterSecs === "number" ? o.retryAfterSecs : null;
    if (typeof o.code === "string" && CODES.has(o.code)) {
      return new PriceQuotesError(o.code as PriceQuotesErrorCode, message, retry);
    }
    return new PriceQuotesError("failed", message, retry);
  }
  return new PriceQuotesError("failed", DEFAULT_MESSAGE);
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    throw toPriceQuotesError(e);
  }
}

/** Whether this computer has a password store, and which providers have a key in it. */
export function priceQuotesKeyStatus(): Promise<KeyStatus> {
  return call<KeyStatus>("price_quotes_key_status");
}

/**
 * Save a provider's key in the password store; clears that provider's attempt records.
 * Rejects only when the key itself was not saved.
 */
export async function priceQuotesSetKey(provider: QuoteProvider, key: string): Promise<void> {
  await call<null>("price_quotes_set_key", { provider, key });
  await dropAttempts(provider);
}

/**
 * Remove a provider's key from the password store; clears that provider's attempt records.
 * Rejects only when the key itself was not removed.
 */
export async function priceQuotesClearKey(provider: QuoteProvider): Promise<void> {
  await call<null>("price_quotes_clear_key", { provider });
  await dropAttempts(provider);
}

/** Fetch quotes for 1-50 symbols from one provider. */
export function priceQuotesFetch(provider: QuoteProvider, symbols: string[]): Promise<FetchResult> {
  return call<FetchResult>("price_quotes_fetch", { provider, symbols });
}

/** The free-tier usage of every provider (fixed order yahoo, cnbc, tiingo, goldprice). */
export function priceQuotesUsage(): Promise<{ providers: ProviderUsage[] }> {
  return call<{ providers: ProviderUsage[] }>("price_quotes_usage");
}

// ---------------------------------------------------------------- settings.json

const LIVE_PRICES_KEY = "livePrices";
const ATTEMPTS_KEY = "livePricesAttempts";
const ATTEMPTS_VERSION = 1;
const store = new LazyStore("settings.json");

export interface LivePricesSetting {
  enabled: boolean;
}

export const DEFAULT_LIVE_PRICES: LivePricesSetting = { enabled: false };

/** This computer's on/off switch; missing, malformed or unreadable reads as off. */
export async function loadLivePrices(): Promise<LivePricesSetting> {
  try {
    const stored = await store.get<unknown>(LIVE_PRICES_KEY);
    if (typeof stored === "object" && stored !== null) {
      const enabled = (stored as { enabled?: unknown }).enabled;
      if (typeof enabled === "boolean") return { enabled };
    }
  } catch {
    // fall through: off
  }
  return { ...DEFAULT_LIVE_PRICES };
}

export async function saveLivePrices(value: LivePricesSetting): Promise<void> {
  await store.set(LIVE_PRICES_KEY, { enabled: value.enabled === true });
  await store.save();
}

function cleanAttempt(value: unknown): QuoteAttempt | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.provider !== "string" || !QUOTE_PROVIDERS.includes(v.provider as QuoteProvider)) {
    return null;
  }
  if (typeof v.symbol !== "string" || v.symbol === "" || v.symbol.length > 32) return null;
  if (typeof v.code !== "string" || v.code === "") return null;
  if (typeof v.at !== "string" || Number.isNaN(Date.parse(v.at))) return null;
  return { provider: v.provider as QuoteProvider, symbol: v.symbol, code: v.code, at: v.at };
}

/** Valid stored attempt records; anything missing, malformed or of another version is `[]`. */
export function normalizeAttempts(stored: unknown): QuoteAttempt[] {
  if (typeof stored !== "object" || stored === null) return [];
  const s = stored as { version?: unknown; records?: unknown };
  if (s.version !== ATTEMPTS_VERSION || !Array.isArray(s.records)) return [];
  const out: QuoteAttempt[] = [];
  for (const r of s.records) {
    const clean = cleanAttempt(r);
    if (clean !== null) out.push(clean);
  }
  return out;
}

/**
 * When each provider's key last changed in this app session (`Date.now()`). A record from before
 * that was made with the old key, or by a refresh that started before the change, so it no
 * longer counts: it is left out when read and when saved. This also covers a refresh that loaded
 * the records before a key change and saves them back after it.
 */
const keyChangedAt = new Map<QuoteProvider, number>();

/** Tests only: forget every key change, as after an app restart. */
export function resetKeyChangesForTests(): void {
  keyChangedAt.clear();
}

function sinceKeyChange(records: QuoteAttempt[]): QuoteAttempt[] {
  return records.filter((r) => {
    const changed = keyChangedAt.get(r.provider);
    return changed === undefined || Date.parse(r.at) > changed;
  });
}

async function readStoredAttempts(): Promise<{ raw: unknown; records: QuoteAttempt[] }> {
  try {
    const raw = await store.get<unknown>(ATTEMPTS_KEY);
    return { raw, records: normalizeAttempts(raw) };
  } catch {
    return { raw: undefined, records: [] };
  }
}

export async function loadAttempts(): Promise<QuoteAttempt[]> {
  return sinceKeyChange((await readStoredAttempts()).records);
}

/** Writes settings.json only when the stored value would change. */
export async function saveAttempts(records: QuoteAttempt[]): Promise<void> {
  const next = { version: ATTEMPTS_VERSION, records: sinceKeyChange(records) };
  const { raw } = await readStoredAttempts();
  if (raw !== undefined && JSON.stringify(raw) === JSON.stringify(next)) return;
  await store.set(ATTEMPTS_KEY, next);
  await store.save();
}

/** A changed key must not wait out an old failure (e.g. `unauthorized`). */
async function dropAttempts(provider: QuoteProvider): Promise<void> {
  keyChangedAt.set(provider, Date.now());
  try {
    const { records } = await readStoredAttempts();
    const kept = records.filter((r) => r.provider !== provider);
    if (kept.length !== records.length) await saveAttempts(kept);
  } catch {
    // The key is already saved or removed, so the call must not fail as if it were not. The old
    // records stay on disk, but `keyChangedAt` keeps them out of every read and save this session.
  }
}

/** The core refresh's port on the real app. */
export const tauriPriceQuotes: PriceQuotePort = {
  keyStatus: priceQuotesKeyStatus,
  fetch: priceQuotesFetch,
  loadAttempts,
  saveAttempts,
};
