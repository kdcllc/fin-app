/**
 * Live prices for the Investments screens: the per-computer on/off switch as a hook, labels,
 * the refresh summary text and staleness reads. All data access goes through `src/core` and
 * the `src/modules/investments/price-quotes.ts` bridge; nothing here invokes Tauri directly.
 */
import { useCallback, useEffect, useState } from "react";
import {
  formatLocalIsoDate,
  freshnessFor,
  quoteSettingProblem,
  refreshPrices,
  type Commodity,
  type CommodityKind,
  type PriceFreshness,
  type PriceSource,
  type QuoteProvider,
  type QuoteSource,
  type RefreshSummary,
  type Repositories,
  type UsageWindow,
} from "../../core";
import { loadLivePrices, priceQuotesUsage, saveLivePrices, tauriPriceQuotes } from "./price-quotes";

/** Automatic refresh while the Portfolio page stays open. */
export const AUTO_REFRESH_MS = 15 * 60_000;

export const PROVIDER_LABELS: Readonly<Record<QuoteProvider, string>> = {
  yahoo: "Yahoo Finance",
  cnbc: "CNBC",
  tiingo: "Tiingo",
  goldprice: "goldprice.dev",
};

export const PROVIDER_HINTS: Readonly<Record<QuoteProvider, string | null>> = {
  yahoo: null,
  cnbc: null,
  tiingo: "optional — used after Yahoo Finance and CNBC",
  goldprice: "optional — raises the free limit",
};

/** Labels of the Live price select (Yahoo prices a metal with futures, so it says so). */
export function quoteSourceLabel(source: QuoteSource, kind: CommodityKind): string {
  switch (source) {
    case "none":
      return "Off";
    case "yahoo":
      return kind === "metal" ? "Yahoo Finance, futures" : "Yahoo Finance";
    case "cnbc":
      return "CNBC";
    case "tiingo":
      return "Tiingo";
    case "goldprice":
      return "goldprice.dev";
    case "metalcharts":
      return "MetalCharts";
  }
}

/** The selected commodity's price status line, per live source. */
export function quoteStatusLabel(source: QuoteSource, kind: CommodityKind): string {
  switch (source) {
    case "none":
      return "Manual prices only.";
    case "yahoo":
      return kind === "metal" ? "Live: Yahoo Finance futures" : "Live: Yahoo Finance close";
    case "cnbc":
      return "Live: CNBC close";
    case "tiingo":
      return "Live: Tiingo close";
    case "goldprice":
      return "Live: goldprice.dev spot (15 min delayed)";
    case "metalcharts":
      return "Live: MetalCharts";
  }
}

/** A source without an entry here (an old one) shows its raw id. */
export const PRICE_SOURCE_LABELS: Readonly<Partial<Record<PriceSource, string>>> = {
  manual: "Manual",
  transaction: "Transaction",
  yahoo: "Yahoo Finance",
  cnbc: "CNBC",
  tiingo: "Tiingo",
  goldprice: "goldprice.dev",
  metalcharts: "MetalCharts",
  import: "Import",
  gnucash: "GnuCash",
};

export const METAL_QUOTE_SYMBOLS: readonly { value: string; label: string }[] = [
  { value: "XAU", label: "XAU gold" },
  { value: "XAG", label: "XAG silver" },
  { value: "XPT", label: "XPT platinum" },
  { value: "XPD", label: "XPD palladium" },
];

const METAL_VALUES = METAL_QUOTE_SYMBOLS.map((m) => m.value);

export function priceSourceLabel(source: string, kind?: CommodityKind): string {
  if (source === "yahoo" && kind === "metal") return "Yahoo Finance, futures";
  return PRICE_SOURCE_LABELS[source as PriceSource] ?? source;
}

/** A metal's quote symbol choice: `symbol` when it is one of the four, else gold. */
export function defaultMetalQuote(symbol: string | null): string {
  const upper = (symbol ?? "").trim().toUpperCase();
  return METAL_VALUES.includes(upper) ? upper : "XAU";
}

/**
 * The Live price choices for a commodity kind: Off, then every provider the core allows for
 * that kind (checked with a valid sample symbol, so a symbol rule never hides a provider).
 */
export function quoteSourceChoices(kind: CommodityKind): QuoteSource[] {
  const sample = kind === "metal" ? "XAU" : "A";
  // Metals list their spot source first; Yahoo Finance prices them with futures.
  const order: readonly QuoteProvider[] =
    kind === "metal" ? ["goldprice", "yahoo"] : ["yahoo", "cnbc", "tiingo"];
  return ["none", ...order.filter((p) => quoteSettingProblem(kind, p, sample) === null)];
}

/** "used 2 of 50 this hour"; a label that already says "this" is used as is. */
export function usageLine(w: UsageWindow): string {
  return /\bthis\b/.test(w.label)
    ? `used ${w.used} of ${w.limit} ${w.label}`
    : `used ${w.used} of ${w.limit} this ${w.label}`;
}

/** Local `YYYY-MM-DD HH:MM` of an ISO instant; blank for none or an unreadable one. */
export function formatLocalDateTime(iso: string | null): string {
  if (iso === null) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${formatLocalIsoDate(d)} ${hh}:${mm}`;
}

/** This computer's live-prices switch: null while loading. */
export function useLivePrices(): {
  enabled: boolean | null;
  setEnabled: (on: boolean) => Promise<void>;
} {
  const [enabled, setState] = useState<boolean | null>(null);
  useEffect(() => {
    let cancelled = false;
    void loadLivePrices().then((s) => {
      if (!cancelled) setState(s.enabled);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  const setEnabled = useCallback(async (on: boolean) => {
    await saveLivePrices({ enabled: on });
    setState(on);
  }, []);
  return { enabled, setEnabled };
}

// ------------------------------------------------------------------ refresh summary

const REASONS: Readonly<Record<string, string>> = {
  not_found: "not found",
  no_price: "no price",
  not_available: "not available",
  unauthorized: "key not accepted",
  bad_response: "unexpected answer",
  budget_exhausted: "free limit used up",
  rate_limited: "too many requests",
  offline: "offline",
  failed: "failed",
  no_password_store: "no password store",
  invalid_input: "not accepted",
};

export function failureReason(code: string | undefined): string {
  if (code === undefined) return "failed";
  return REASONS[code] ?? code.replace(/_/g, " ");
}

const METAL_NAMES: Readonly<Record<string, string>> = {
  XAU: "Gold",
  XAG: "Silver",
  XPT: "Platinum",
  XPD: "Palladium",
};

const NAME_LIMIT = 5;

/** At most five names, then "and K more". */
export function limitedList(names: readonly string[]): string {
  const shown = names.slice(0, NAME_LIMIT).join(", ");
  const rest = names.length - NAME_LIMIT;
  return rest > 0 ? `${shown} and ${rest} more` : shown;
}

export interface RefreshView {
  /** Sentences of the summary line (empty for a read-only book). */
  lines: string[];
  /** The book is open read-only: show the quiet note instead. */
  readOnly: boolean;
  /** A stop other than read-only, as a warning. */
  stopMessage: string | null;
}

export const READ_ONLY_NOTE = "This book is open read-only, so prices are not refreshed here.";

/** What the summary may say about why a metal came from Yahoo Finance futures. */
export interface RefreshHints {
  /** Each commodity's chosen live source. */
  quoteSources?: ReadonlyMap<number, QuoteSource>;
  /** goldprice.dev is cooling down (blocked until later). */
  goldpriceCooling?: boolean;
}

/** Why a metal was priced by Yahoo Finance futures (F5): the real reason, not a fixed one. */
function futuresReason(id: number, hints: RefreshHints): string {
  if (hints.quoteSources?.get(id) === "yahoo") return "Yahoo Finance is the chosen source";
  if (hints.goldpriceCooling === true) return "goldprice.dev is cooling down";
  return "goldprice.dev gave no spot price";
}

/** The summary line after a refresh; `names` maps commodity id → display name. */
export function refreshView(
  summary: RefreshSummary,
  names: ReadonlyMap<number, string>,
  hints: RefreshHints = {},
): RefreshView {
  if (summary.stopped?.code === "book_read_only") {
    return { lines: [], readOnly: true, stopMessage: null };
  }
  const nameOf = (id: number) => names.get(id) ?? `#${id}`;
  const lines: string[] = [];
  const n = summary.updated.length;
  if (n > 0) lines.push(`Updated ${n} price${n === 1 ? "" : "s"}.`);
  if (summary.failed.length > 0) {
    const items = summary.failed.map((f) => `${nameOf(f.commodityId)} (${failureReason(f.code)})`);
    lines.push(`${items.length} could not be updated: ${limitedList(items)}.`);
  }
  const rounded = summary.updated.filter((u) => u.rounded).map((u) => nameOf(u.commodityId));
  if (rounded.length > 0) {
    lines.push(`Rounded to the security's price decimals: ${limitedList(rounded)}.`);
  }
  const waiting = summary.skipped.filter((s) => s.reason === "waiting");
  if (waiting.length > 0) {
    const items = waiting.map((s) => `${nameOf(s.commodityId)} (${failureReason(s.code)})`);
    lines.push(
      `${items.length} will be tried again after the next close (securities) or tomorrow (metals): ${limitedList(items)}.`,
    );
  }
  const fetched = n > 0 || summary.failed.length > 0;
  // A metal priced by Yahoo Finance is a futures price, not a spot price: say so.
  for (const u of summary.updated) {
    if (u.futures === true) {
      lines.push(
        `${METAL_NAMES[nameOf(u.commodityId)] ?? nameOf(u.commodityId)}: futures price from Yahoo Finance (${futuresReason(u.commodityId, hints)}).`,
      );
    }
  }
  const stopMessage = summary.stopped === null ? null : summary.stopped.message;
  if (!fetched && stopMessage === null) lines.unshift("Nothing was due.");
  return { lines, readOnly: false, stopMessage };
}

// ------------------------------------------------------------------ staleness

/**
 * Freshness of each commodity's latest price today (`freshnessFor`), keyed by commodity id.
 * Only for screens with live prices on.
 */
export async function freshnessById(
  repos: Repositories,
  commodities: readonly Commodity[],
  now: Date,
): Promise<Map<number, PriceFreshness>> {
  const asOf = formatLocalIsoDate(now);
  const unique = new Map(commodities.map((c) => [c.id, c]));
  const out = new Map<number, PriceFreshness>();
  const results = await Promise.all(
    [...unique.values()].map(
      async (c) => [c.id, (await freshnessFor(repos, c, asOf, now)).state] as const,
    ),
  );
  for (const [id, state] of results) out.set(id, state);
  return out;
}

/**
 * One refresh through the shared single flight (`refreshPrices`), as the summary view. On a
 * writable book it also tracks the four metal spots (D1). Never throws for a usage read.
 */
export async function runLiveRefresh(repos: Repositories, writable: boolean): Promise<RefreshView> {
  const summary = await refreshPrices(repos, tauriPriceQuotes, { now: new Date(), writable });
  const all = await repos.commodities.list({ includeArchived: true });
  const names = new Map(all.map((c) => [c.id, c.symbol ?? c.quote_symbol ?? c.name]));
  const quoteSources = new Map(all.map((c) => [c.id, c.quote_source] as const));
  let goldpriceCooling = false;
  if (summary.updated.some((u) => u.futures === true)) {
    try {
      const usage = await priceQuotesUsage();
      const blocked = usage?.providers?.find((p) => p.provider === "goldprice")?.blockedUntil;
      goldpriceCooling = typeof blocked === "string" && new Date(blocked).getTime() > Date.now();
    } catch {
      // The reason falls back to "gave no spot price".
    }
  }
  return refreshView(summary, names, { quoteSources, goldpriceCooling });
}
