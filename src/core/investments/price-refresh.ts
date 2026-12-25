/**
 * Live price refresh (phase 2 of the investment module). Pure logic over the repositories and
 * a `PriceQuotePort`; the Tauri side (`price-quotes.ts` in the Investments module folder) implements the port with the
 * `price_quotes_*` commands of `src-tauri/src/price_quotes.rs`. Nothing here imports Tauri.
 *
 * - Decides which commodities are due (securities once per trading day after 20:00 ET,
 *   metals every 15 minutes), asks the commodity's chosen provider, then the rest of its chain
 *   (securities: Yahoo → CNBC → Tiingo with a key; metals: goldprice.dev → Yahoo futures).
 * - Converts each decimal price string exactly to the commodity's scaled integer (BigInt,
 *   round half away from zero); never through a float.
 * - Upserts only the live source's own `prices` row, so a manual price is never touched.
 * - Keeps a per-computer attempt record (through the port) so a lasting failure is not asked
 *   again until the next period, and a transient one not sooner than 15 minutes later.
 * - Reports freshness ("Stale") for any price.
 *
 * `now` is always injected; nothing here reads the clock.
 */
import { ValidationError } from "../errors";
import { ensureMetalSpot } from "./metals";
import { METALS as METAL_LIST } from "./metal-types";
import type { Repositories } from "../index";
import type { Commodity, CommodityKind, Price, PriceSource, QuoteSource } from "./investment-types";
import { formatLocalIsoDate } from "../local-date";
import { divRoundHalfAway } from "../money-math";

// ------------------------------------------------------------------ contract types

/** A price service (the Rust `Provider` ids). */
export type QuoteProvider = "yahoo" | "cnbc" | "tiingo" | "goldprice";

export const QUOTE_PROVIDERS: readonly QuoteProvider[] = ["yahoo", "cnbc", "tiingo", "goldprice"];

/** One quote: `price` is a canonical decimal string, never a number. */
export interface FetchedQuote {
  symbol: string;
  price: string;
  /** `YYYY-MM-DD`: trading day (securities) or the UTC date of `asOf` (metals). */
  date: string;
  /** Provider timestamp (metals) or null. */
  asOf: string | null;
}

export interface QuoteFailure {
  symbol: string;
  code: string;
  message: string;
}

export interface UsageWindow {
  label: string;
  limit: number;
  used: number;
  resetsAt: string;
}

export interface ProviderUsage {
  provider: QuoteProvider;
  keyed: boolean;
  windows: UsageWindow[];
  blockedUntil: string | null;
}

export interface FetchResult {
  provider: QuoteProvider;
  quotes: FetchedQuote[];
  failures: QuoteFailure[];
  usage: ProviderUsage;
}

export interface KeyStatus {
  storeAvailable: boolean;
  /** Only the providers that take a key. */
  keys: Record<"tiingo" | "goldprice", boolean>;
}

/** What a port call rejects with; the bridge's `PriceQuotesError` satisfies it. */
export interface QuotePortError {
  code: string;
  message: string;
}

/** One recorded failed attempt, per computer. */
export interface QuoteAttempt {
  provider: QuoteProvider;
  /** Upper-case quote symbol. */
  symbol: string;
  /** The per-symbol failure code or the call's command-error code. */
  code: string;
  /** ISO instant of the attempt. */
  at: string;
}

/**
 * The refresh's view of the price services. The attempt record lives behind the port (in
 * `settings.json` on the app) because the trading-day schedule is computed here, in the core;
 * the Rust budget ledger stays the hard free-tier guard underneath.
 */
export interface PriceQuotePort {
  keyStatus(): Promise<KeyStatus>;
  fetch(provider: QuoteProvider, symbols: string[]): Promise<FetchResult>;
  loadAttempts(): Promise<QuoteAttempt[]>;
  saveAttempts(records: QuoteAttempt[]): Promise<void>;
}

/** An in-memory attempt log, for tests and fake ports. */
export function memoryAttemptLog(initial: QuoteAttempt[] = []): {
  loadAttempts(): Promise<QuoteAttempt[]>;
  saveAttempts(records: QuoteAttempt[]): Promise<void>;
} {
  let records = initial.map((r) => ({ ...r }));
  return {
    async loadAttempts() {
      return records.map((r) => ({ ...r }));
    },
    async saveAttempts(next) {
      records = next.map((r) => ({ ...r }));
    },
  };
}

// ------------------------------------------------------------------ exact conversion

const CANONICAL_DECIMAL_RE = /^(0|[1-9][0-9]*)(?:\.([0-9]*[1-9]))?$/;
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * Exact conversion of a canonical decimal string to `round_half_away(value × priceScale)`,
 * computed in BigInt. `rounded` is true when digits beyond the scale were dropped. Throws a
 * ValidationError for a non-canonical string, a result of zero, or one above
 * `Number.MAX_SAFE_INTEGER`.
 */
export function decimalToScaled(
  text: string,
  priceScale: number,
): { value: number; rounded: boolean } {
  if (!Number.isSafeInteger(priceScale) || priceScale <= 0) {
    throw new ValidationError("Price scale must be a positive whole number.");
  }
  const m = CANONICAL_DECIMAL_RE.exec(text);
  if (m === null) {
    throw new ValidationError("The price service sent a price that is not a plain decimal.");
  }
  const frac = m[2] ?? "";
  const digits = BigInt(m[1] + frac);
  const numerator = digits * BigInt(priceScale);
  const denominator = 10n ** BigInt(frac.length);
  const value = divRoundHalfAway(numerator, denominator);
  if (value === 0n) {
    throw new ValidationError("The price is zero at this commodity's price scale.");
  }
  if (value > MAX_SAFE) {
    throw new ValidationError("The price is too large to store.");
  }
  return { value: Number(value), rounded: numerator % denominator !== 0n };
}

// ------------------------------------------------------------------ settings checks

const SECURITY_KINDS: readonly CommodityKind[] = ["stock", "etf", "mutual_fund"];
const METALS = ["XAU", "XAG", "XPT", "XPD"];
const SECURITY_SYMBOL_RE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,15}$/;

function isSecurity(kind: CommodityKind): boolean {
  return SECURITY_KINDS.includes(kind);
}

type ConfigReason = "unsupported" | "no_symbol";

function settingCheck(
  kind: CommodityKind,
  source: QuoteSource,
  symbol: string | null,
): { reason: ConfigReason; message: string } | null {
  const sym = (symbol ?? "").trim();
  const upper = sym.toUpperCase();
  const securitySymbol = (): { reason: ConfigReason; message: string } | null =>
    SECURITY_SYMBOL_RE.test(sym)
      ? null
      : {
          reason: "no_symbol",
          message:
            "Enter the ticker: 1 to 16 letters, digits, dots or dashes, starting with a letter or digit.",
        };
  const metalSymbol = (): { reason: ConfigReason; message: string } | null =>
    METALS.includes(upper)
      ? null
      : { reason: "no_symbol", message: "Enter the metal symbol: XAU, XAG, XPT or XPD." };
  switch (source) {
    case "none":
      return null;
    case "metalcharts":
      return { reason: "unsupported", message: "MetalCharts is not available in this version." };
    case "yahoo":
      if (isSecurity(kind)) return securitySymbol();
      if (kind === "metal") return metalSymbol();
      return {
        reason: "unsupported",
        message: "Yahoo Finance prices only stocks, ETFs, mutual funds and metals.",
      };
    case "cnbc":
      if (!isSecurity(kind)) {
        return {
          reason: "unsupported",
          message: "CNBC prices only stocks, ETFs and mutual funds.",
        };
      }
      return securitySymbol();
    case "tiingo":
      if (!isSecurity(kind)) {
        return {
          reason: "unsupported",
          message: "Tiingo prices only stocks, ETFs and mutual funds.",
        };
      }
      return securitySymbol();
    case "goldprice":
      if (kind !== "metal") {
        return { reason: "unsupported", message: "goldprice.dev prices only metals." };
      }
      return metalSymbol();
  }
}

/**
 * A user-facing sentence when `source` cannot price a commodity of `kind` with quote symbol
 * `symbol`, or null when the setting works.
 */
export function quoteSettingProblem(
  kind: CommodityKind,
  source: QuoteSource,
  symbol: string | null,
): string | null {
  return settingCheck(kind, source, symbol)?.message ?? null;
}

/** The quote source a new commodity of `kind` starts with. */
export function defaultQuoteSource(kind: CommodityKind): QuoteSource {
  if (isSecurity(kind)) return "yahoo";
  if (kind === "metal") return "goldprice";
  return "none";
}

/** The quote symbol of a commodity: `quote_symbol`, else `symbol`; trimmed, or null. */
function quoteSymbolOf(c: Commodity): string | null {
  const raw = (c.quote_symbol ?? c.symbol ?? "").trim();
  return raw === "" ? null : raw;
}

// ------------------------------------------------------------------ schedule

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const METAL_INTERVAL_MS = 15 * MINUTE_MS;
const COOLING_MS = 15 * MINUTE_MS;
const METAL_STALE_MS = 60 * MINUTE_MS;
const ATTEMPT_MAX_AGE_MS = 8 * DAY_MS;
const ATTEMPT_MAX_COUNT = 1_000;
const MAX_SYMBOLS_PER_CALL = 50;
/** 20:00 ET: Tiingo has posted stock closes and fund NAVs by then. */
const CLOSE_HOUR_ET = 20;

const ET_FORMAT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

function etParts(d: Date): { y: number; m: number; d: number; h: number; min: number; s: number } {
  const out: Record<string, number> = {};
  for (const p of ET_FORMAT.formatToParts(d)) {
    if (p.type !== "literal") out[p.type] = Number.parseInt(p.value, 10);
  }
  return { y: out.year, m: out.month, d: out.day, h: out.hour, min: out.minute, s: out.second };
}

/** New York wall-clock time minus UTC at `d`, in milliseconds (−5 h or −4 h). */
function etOffsetMs(d: Date): number {
  const p = etParts(d);
  const wall = Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s);
  return wall - (d.getTime() - d.getUTCMilliseconds());
}

function isoOfUtcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function isWeekend(utcDayMs: number): boolean {
  const wd = new Date(utcDayMs).getUTCDay();
  return wd === 0 || wd === 6;
}

/**
 * The newest close whose prices should be posted: the latest weekday (in New York) whose
 * 20:00 ET has passed (at or after). Holidays are not modelled.
 */
export function expectedClose(now: Date): { date: string; instant: Date } {
  const p = etParts(now);
  let day = Date.UTC(p.y, p.m - 1, p.d);
  if (p.h < CLOSE_HOUR_ET) day -= DAY_MS;
  while (isWeekend(day)) day -= DAY_MS;
  const wallClose = day + CLOSE_HOUR_ET * HOUR_MS;
  const offset = etOffsetMs(new Date(wallClose + 5 * HOUR_MS));
  return { date: isoOfUtcDay(day), instant: new Date(wallClose - offset) };
}

/** The weekday before `date` (`YYYY-MM-DD`). */
function previousWeekday(date: string): string {
  let day = Date.parse(`${date}T00:00:00Z`) - DAY_MS;
  while (isWeekend(day)) day -= DAY_MS;
  return isoOfUtcDay(day);
}

/** Local midnight of `now`'s local day (the user's time zone). */
function localDayStart(now: Date): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

function instantMs(iso: string | null | undefined): number | null {
  if (iso === null || iso === undefined) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

const AS_OF_RE =
  /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i;

/**
 * The user's local date of a metal quote's `asOf`. An `asOf` with no zone (a provider may
 * send "2026-12-18 14:00:00") is read as UTC, never as local time; one that cannot be read
 * falls back to the quote's `date` (the UTC date).
 */
function metalLocalDate(quote: FetchedQuote): string {
  if (quote.asOf === null) return quote.date;
  const m = AS_OF_RE.exec(quote.asOf.trim());
  if (m === null) return quote.date;
  const [, ymd, hh, mm, ss, frac, zone] = m;
  const millis = (frac ?? "").padEnd(3, "0").slice(0, 3);
  let tz = "Z";
  if (zone !== undefined && zone.toUpperCase() !== "Z") {
    tz = zone.includes(":") ? zone : `${zone.slice(0, 3)}:${zone.slice(3)}`;
  }
  const d = new Date(`${ymd}T${hh}:${mm}:${ss ?? "00"}.${millis}${tz}`);
  return Number.isNaN(d.getTime()) ? quote.date : formatLocalIsoDate(d);
}

// ------------------------------------------------------------------ attempt rules

/** Failures that will not change before the next period. */
const LASTING_CODES = new Set(["not_found", "no_price", "not_available", "unauthorized"]);
/** Failures that retry on the 15-minute cadence. */
const TRANSIENT_CODES = new Set([
  "offline",
  "rate_limited",
  "budget_exhausted",
  "bad_response",
  "failed",
]);
/** Codes that are never recorded. */
const STOP_CODES = new Set(["book_read_only", "no_password_store", "invalid_input", "no_key"]);
/**
 * Codes that end a symbol's chain: the stop codes that would fail at every provider. Every
 * other failure (including `offline`, `rate_limited` and `budget_exhausted`) moves the symbol
 * to the next provider of its chain.
 */
const NO_NEXT_PROVIDER_CODES = new Set(["book_read_only", "no_password_store", "invalid_input"]);

const SECURITY_LIVE_SOURCES: readonly PriceSource[] = ["tiingo", "yahoo", "cnbc"];
const METAL_LIVE_SOURCES: readonly PriceSource[] = ["goldprice", "yahoo"];
// "alphavantage" rows (old dev builds) count as live; it is never offered for new settings.
const LIVE_SOURCES: readonly PriceSource[] = [
  "tiingo",
  "alphavantage",
  "yahoo",
  "cnbc",
  "goldprice",
  "metalcharts",
];

/** Whether a price row's source is a live source (not manual, transaction, import or GnuCash). */
export function isLivePriceSource(source: PriceSource): boolean {
  return LIVE_SOURCES.includes(source);
}

/** Yahoo Finance futures symbols for the four metal spot symbols (D4). */
const YAHOO_METAL_FUTURES: Readonly<Record<string, string>> = {
  XAU: "GC=F",
  XAG: "SI=F",
  XPT: "PL=F",
  XPD: "PA=F",
};

type AttemptState = "clear" | "settled" | "cooling";

class AttemptBook {
  records: QuoteAttempt[];

  constructor(records: QuoteAttempt[]) {
    this.records = records;
  }

  newest(provider: QuoteProvider, symbol: string): QuoteAttempt | null {
    let best: QuoteAttempt | null = null;
    let bestMs = -Infinity;
    for (const r of this.records) {
      if (r.provider !== provider || r.symbol !== symbol) continue;
      const ms = instantMs(r.at) ?? -Infinity;
      if (best === null || ms > bestMs) {
        best = r;
        bestMs = ms;
      }
    }
    return best;
  }

  state(
    provider: QuoteProvider,
    symbol: string,
    periodStartMs: number,
    nowMs: number,
  ): { state: AttemptState; record: QuoteAttempt | null } {
    const rec = this.newest(provider, symbol);
    if (rec === null) return { state: "clear", record: null };
    const at = instantMs(rec.at);
    if (at === null) return { state: "clear", record: rec };
    if (LASTING_CODES.has(rec.code) && at >= periodStartMs)
      return { state: "settled", record: rec };
    if (TRANSIENT_CODES.has(rec.code) && at > nowMs - COOLING_MS) {
      return { state: "cooling", record: rec };
    }
    return { state: "clear", record: rec };
  }

  record(provider: QuoteProvider, symbol: string, code: string, at: string): void {
    if (STOP_CODES.has(code)) return;
    this.clear(provider, symbol);
    this.records.push({ provider, symbol, code, at });
  }

  clear(provider: QuoteProvider, symbol: string): void {
    this.records = this.records.filter((r) => !(r.provider === provider && r.symbol === symbol));
  }

  /**
   * Drop records for a metal's own symbol at a provider that is no longer asked for it (e.g. a
   * pre-D4 `yahoo:XAU`; Yahoo is now asked `GC=F`). Records for symbols no metal owns are kept.
   */
  dropStale(metalSymbols: ReadonlySet<string>, requested: ReadonlySet<string>): void {
    this.records = this.records.filter(
      (r) => !metalSymbols.has(r.symbol) || requested.has(`${r.provider}:${r.symbol}`),
    );
  }

  pruned(nowMs: number): QuoteAttempt[] {
    return this.records
      .map((r) => ({ r, ms: instantMs(r.at) }))
      .filter((x): x is { r: QuoteAttempt; ms: number } => x.ms !== null)
      .filter((x) => x.ms >= nowMs - ATTEMPT_MAX_AGE_MS)
      .sort((a, b) => b.ms - a.ms)
      .slice(0, ATTEMPT_MAX_COUNT)
      .map((x) => x.r);
  }
}

// ------------------------------------------------------------------ refresh

export type RefreshSkipReason =
  "not_due" | "off" | "unsupported" | "no_symbol" | "archived" | "waiting" | "metal_product";

export interface RefreshSummary {
  updated: {
    commodityId: number;
    provider: QuoteProvider;
    date: string;
    rounded: boolean;
    /** True only for a metal priced by Yahoo Finance: a futures price, not a spot price. */
    futures?: true;
  }[];
  /** `code` only with `waiting`: the newest recorded failure code. */
  skipped: { commodityId: number; reason: RefreshSkipReason; code?: string }[];
  failed: { commodityId: number; provider: QuoteProvider; code: string; message: string }[];
  stopped: { code: string; message: string } | null;
}

interface DueItem {
  commodity: Commodity;
  /** Upper-case quote symbol. */
  symbol: string;
  metal: boolean;
}

interface PendingRow {
  commodityId: number;
  provider: QuoteProvider;
  date: string;
  price: number;
  rounded: boolean;
}

/** One due commodity walking its provider chain. */
interface Work {
  item: DueItem;
  chain: QuoteProvider[];
  /** Index of the next chain entry to try. */
  next: number;
  /** The newest failure of this refresh, reported when the chain is used up. */
  last: { provider: QuoteProvider; code: string; message: string } | null;
}

class StopRefresh extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function portErrorOf(e: unknown): QuotePortError {
  if (typeof e === "object" && e !== null) {
    const o = e as { code?: unknown; message?: unknown };
    if (typeof o.code === "string" && o.code !== "") {
      return {
        code: o.code,
        message: typeof o.message === "string" ? o.message : "Fetching prices failed.",
      };
    }
  }
  return { code: "failed", message: "Fetching prices failed." };
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

const inFlight = new WeakMap<Repositories, Promise<RefreshSummary>>();

/**
 * Refresh the live prices that are due. One flight per `repos`: a second call while one runs
 * returns the same promise, so two pages never spend the free budget twice.
 */
export function refreshPrices(
  repos: Repositories,
  port: PriceQuotePort,
  opts: { now: Date; writable?: boolean },
): Promise<RefreshSummary> {
  const running = inFlight.get(repos);
  if (running !== undefined) return running;
  const flight = runRefresh(repos, port, opts.now, opts.writable === true).finally(() => {
    inFlight.delete(repos);
  });
  inFlight.set(repos, flight);
  return flight;
}

async function runRefresh(
  repos: Repositories,
  port: PriceQuotePort,
  now: Date,
  writable: boolean,
): Promise<RefreshSummary> {
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const close = expectedClose(now);
  const closeMs = close.instant.getTime();
  const metalPeriodMs = localDayStart(now).getTime();
  const summary: RefreshSummary = { updated: [], skipped: [], failed: [], stopped: null };

  // 0. The attempt record, once, inside the single flight.
  const attempts = new AttemptBook(await port.loadAttempts());
  let saveAttempts = true;
  /** F2: own symbols of tracked metals, and every provider:symbol pair a refresh now asks for. */
  const metalSymbols = new Set<string>();
  const requestedPairs = new Set<string>();

  try {
    // D1: on a writable book, track the four metal spots first so the due list sees them.
    if (writable) {
      for (const metal of METAL_LIST) await ensureMetalSpot(repos, metal);
    }

    // Row rules: which commodities are configured and due.
    const due: DueItem[] = [];
    const productIds = new Set((await repos.metalProducts.list()).map((p) => p.commodity_id));
    for (const c of await repos.commodities.list({ includeArchived: true })) {
      if (c.archived !== 0) {
        summary.skipped.push({ commodityId: c.id, reason: "archived" });
        continue;
      }
      if (c.quote_source === "none") {
        summary.skipped.push({ commodityId: c.id, reason: "off" });
        continue;
      }
      // F10: a metal product is valued from spot or its own price, never a live quote.
      if (productIds.has(c.id)) {
        summary.skipped.push({ commodityId: c.id, reason: "metal_product" });
        continue;
      }
      const symbolText = quoteSymbolOf(c);
      const problem = settingCheck(c.kind, c.quote_source, symbolText);
      if (problem !== null || symbolText === null) {
        summary.skipped.push({ commodityId: c.id, reason: problem?.reason ?? "no_symbol" });
        continue;
      }
      const metal = c.kind === "metal";
      const ownSymbol = symbolText.toUpperCase();
      if (metal) metalSymbols.add(ownSymbol);
      for (const p of new Set<string>([
        c.quote_source,
        ...(metal ? ["goldprice", "yahoo"] : ["yahoo", "cnbc", "tiingo"]),
      ])) {
        const asked =
          p === "yahoo" && metal ? (YAHOO_METAL_FUTURES[ownSymbol] ?? ownSymbol) : ownSymbol;
        requestedPairs.add(`${p}:${asked}`);
      }
      const rows = await repos.prices.listByCommodity(c.id);
      const fresh = rows.some((r) => {
        const at = instantMs(r.fetched_at);
        if (at === null) return false;
        return metal
          ? METAL_LIVE_SOURCES.includes(r.source) && at > nowMs - METAL_INTERVAL_MS
          : SECURITY_LIVE_SOURCES.includes(r.source) && at >= closeMs;
      });
      if (fresh) {
        summary.skipped.push({ commodityId: c.id, reason: "not_due" });
        continue;
      }
      due.push({ commodity: c, symbol: symbolText.toUpperCase(), metal });
    }

    if (due.length === 0) return summary;
    const metalIds = new Set(due.filter((d) => d.metal).map((d) => d.commodity.id));

    // 1. Keys, then the provider each due commodity goes to.
    let keys: KeyStatus;
    try {
      keys = await port.keyStatus();
    } catch (e) {
      const err = portErrorOf(e);
      if (err.code === "book_read_only") saveAttempts = false;
      summary.stopped = { code: err.code, message: err.message };
      return summary;
    }
    const tiingoKey = keys.storeAvailable && keys.keys.tiingo === true;
    /** The symbol asked of `provider`: futures for a metal spot at Yahoo, else the commodity's own. */
    const requestSymbol = (provider: QuoteProvider, item: DueItem): string =>
      provider === "yahoo" && item.metal
        ? (YAHOO_METAL_FUTURES[item.symbol] ?? item.symbol)
        : item.symbol;
    const periodOf = (item: DueItem): number => (item.metal ? metalPeriodMs : closeMs);
    const chainOf = (item: DueItem): QuoteProvider[] => {
      const primary = item.commodity.quote_source as QuoteProvider;
      const rest = (
        item.metal ? ["goldprice", "yahoo"] : ["yahoo", "cnbc", "tiingo"]
      ) as QuoteProvider[];
      return [primary, ...rest.filter((p) => p !== primary)].filter(
        (p) => p !== "tiingo" || tiingoKey,
      );
    };

    const rows: PendingRow[] = [];
    let pending: Work[] = due.map((item) => ({ item, chain: chainOf(item), next: 0, last: null }));

    /** Rounds: every pending symbol goes to the next provider of its own chain. */
    while (pending.length > 0) {
      const groups = new Map<QuoteProvider, Map<string, Work[]>>();
      for (const w of pending) {
        let blocking: QuoteAttempt | null = null;
        let picked: QuoteProvider | null = null;
        while (w.next < w.chain.length) {
          const p = w.chain[w.next];
          w.next += 1;
          // A provider already failed for this symbol (settled or cooling) is passed over.
          const { state, record } = attempts.state(
            p,
            requestSymbol(p, w.item),
            periodOf(w.item),
            nowMs,
          );
          if (state === "clear") {
            picked = p;
            break;
          }
          if (
            record !== null &&
            (blocking === null ||
              (instantMs(record.at) ?? -Infinity) > (instantMs(blocking.at) ?? -Infinity))
          ) {
            blocking = record;
          }
        }
        if (picked !== null) {
          let group = groups.get(picked);
          if (group === undefined) {
            group = new Map();
            groups.set(picked, group);
          }
          const wanted = requestSymbol(picked, w.item);
          const list = group.get(wanted);
          if (list === undefined) group.set(wanted, [w]);
          else list.push(w);
        } else if (w.last !== null) {
          summary.failed.push({
            commodityId: w.item.commodity.id,
            provider: w.last.provider,
            code: w.last.code,
            message: w.last.message,
          });
        } else {
          summary.skipped.push({
            commodityId: w.item.commodity.id,
            reason: "waiting",
            ...(blocking !== null ? { code: blocking.code } : {}),
          });
        }
      }

      const retry: Work[] = [];
      const fail = (works: Work[], provider: QuoteProvider, err: QuotePortError): void => {
        for (const w of works) {
          w.last = { provider, code: err.code, message: err.message };
          if (NO_NEXT_PROVIDER_CODES.has(err.code)) {
            summary.failed.push({
              commodityId: w.item.commodity.id,
              provider,
              code: err.code,
              message: err.message,
            });
          } else {
            retry.push(w);
          }
        }
      };

      for (const provider of QUOTE_PROVIDERS) {
        const bySymbol = groups.get(provider);
        if (bySymbol === undefined) continue;
        for (const symbols of chunk([...bySymbol.keys()], MAX_SYMBOLS_PER_CALL)) {
          let result: FetchResult;
          try {
            result = await port.fetch(provider, symbols);
          } catch (e) {
            const err = portErrorOf(e);
            if (err.code === "book_read_only") throw new StopRefresh(err.code, err.message);
            for (const s of symbols) {
              attempts.record(provider, s, err.code, nowIso);
              fail(bySymbol.get(s) ?? [], provider, err);
            }
            continue;
          }
          const quotes = new Map(result.quotes.map((q) => [q.symbol.toUpperCase(), q]));
          const failures = new Map(result.failures.map((f) => [f.symbol.toUpperCase(), f]));
          for (const s of symbols) {
            const works = bySymbol.get(s) ?? [];
            const quote = quotes.get(s);
            if (quote === undefined) {
              const f = failures.get(s);
              const err: QuotePortError = f
                ? { code: f.code, message: f.message }
                : { code: "bad_response", message: `The price service gave no answer for ${s}.` };
              attempts.record(provider, s, err.code, nowIso);
              fail(works, provider, err);
              continue;
            }
            let converted = 0;
            for (const { item } of works) {
              try {
                const { value, rounded } = decimalToScaled(quote.price, item.commodity.price_scale);
                rows.push({
                  commodityId: item.commodity.id,
                  provider,
                  date: item.metal ? metalLocalDate(quote) : quote.date,
                  price: value,
                  rounded,
                });
                converted += 1;
              } catch (e) {
                summary.failed.push({
                  commodityId: item.commodity.id,
                  provider,
                  code: "bad_response",
                  message: e instanceof Error ? e.message : "The price could not be stored.",
                });
              }
            }
            if (converted > 0 || works.length === 0) attempts.clear(provider, s);
            else attempts.record(provider, s, "bad_response", nowIso);
          }
        }
      }
      pending = retry;
    }

    // 5. Every upsert of the refresh in one transaction; only the live source's own row.
    if (rows.length > 0) {
      await repos.withTransaction(async (tx) => {
        for (const row of rows) {
          await tx.prices.upsert({
            commodity_id: row.commodityId,
            date: row.date,
            price: row.price,
            source: row.provider,
            fetched_at: nowIso,
          });
        }
      });
      for (const row of rows) {
        summary.updated.push({
          commodityId: row.commodityId,
          provider: row.provider,
          date: row.date,
          rounded: row.rounded,
          ...(row.provider === "yahoo" && metalIds.has(row.commodityId)
            ? { futures: true as const }
            : {}),
        });
      }
    }
    return summary;
  } catch (e) {
    if (e instanceof StopRefresh) {
      // 6. A read-only book: nothing written, attempts not saved.
      saveAttempts = false;
      return {
        updated: [],
        skipped: summary.skipped,
        failed: [],
        stopped: { code: e.code, message: e.message },
      };
    }
    throw e;
  } finally {
    // 3a. Prune and save once, also when the refresh failed (but not for a read-only book).
    if (saveAttempts) {
      attempts.dropStale(metalSymbols, requestedPairs);
      await port.saveAttempts(attempts.pruned(nowMs));
    }
  }
}

// ------------------------------------------------------------------ freshness

export type PriceFreshness = "off" | "none" | "fresh" | "stale";

/**
 * How current a commodity's price is at `now`. `off`: no live source; `none`: no price.
 * A security is stale when its price date is before the weekday preceding
 * `expectedClose(now).date`. A metal with a live price is stale when its newest live row was
 * fetched more than 60 minutes ago; with a manual or transaction price, when the price date
 * is before the local today.
 */
export function priceFreshness(
  commodity: Commodity,
  price: Price | null,
  newestLiveFetchedAt: string | null,
  now: Date,
): PriceFreshness {
  if (commodity.quote_source === "none") return "off";
  if (price === null) return "none";
  if (commodity.kind !== "metal") {
    return price.date < previousWeekday(expectedClose(now).date) ? "stale" : "fresh";
  }
  if (LIVE_SOURCES.includes(price.source)) {
    const fetched = instantMs(newestLiveFetchedAt ?? price.fetched_at);
    if (fetched === null) return "stale";
    return now.getTime() - fetched > METAL_STALE_MS ? "stale" : "fresh";
  }
  return price.date < formatLocalIsoDate(now) ? "stale" : "fresh";
}

/** The latest price on or before `asOf` and its freshness, for the UI. */
export async function freshnessFor(
  repos: Repositories,
  commodity: Commodity,
  asOf: string,
  now: Date,
): Promise<{ state: PriceFreshness; price: Price | null }> {
  const price = await repos.prices.latest(commodity.id, asOf);
  let newest: string | null = null;
  let newestMs = -Infinity;
  for (const r of await repos.prices.listByCommodity(commodity.id)) {
    if (!LIVE_SOURCES.includes(r.source)) continue;
    const ms = instantMs(r.fetched_at);
    if (ms !== null && ms > newestMs) {
      newest = r.fetched_at;
      newestMs = ms;
    }
  }
  return { state: priceFreshness(commodity, price, newest, now), price };
}
