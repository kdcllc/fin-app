/**
 * Live prices for the Investments screens: the per-computer on/off switch as a hook, labels,
 * the refresh summary text and staleness reads. All data access goes through `src/core` and
 * the `src/price-quotes.ts` bridge; nothing here invokes Tauri directly.
 */
import { useCallback, useEffect, useState } from "react";
import {
  QUOTE_PROVIDERS,
  formatLocalIsoDate,
  freshnessFor,
  quoteSettingProblem,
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
import { loadLivePrices, saveLivePrices } from "../../price-quotes";

/** Automatic refresh while the Portfolio page stays open. */
export const AUTO_REFRESH_MS = 15 * 60_000;

export const PROVIDER_LABELS: Readonly<Record<QuoteProvider, string>> = {
  tiingo: "Tiingo",
  goldprice: "goldprice.dev",
  alphavantage: "Alpha Vantage",
};

export const PROVIDER_HINTS: Readonly<Record<QuoteProvider, string | null>> = {
  tiingo: null,
  goldprice: "key optional",
  alphavantage: "used when the others fail",
};

/** Labels of the Live price select. */
export const QUOTE_SOURCE_LABELS: Readonly<Record<QuoteSource, string>> = {
  none: "Off",
  tiingo: "Tiingo",
  goldprice: "goldprice.dev",
  alphavantage: "Alpha Vantage",
  metalcharts: "MetalCharts",
};

/** The selected security's price status line, per live source. */
export const QUOTE_STATUS_LABELS: Readonly<Record<QuoteSource, string>> = {
  none: "Manual prices only.",
  tiingo: "Live: Tiingo close",
  goldprice: "Live: goldprice.dev spot (15 min delayed)",
  alphavantage: "Live: Alpha Vantage",
  metalcharts: "Live: MetalCharts",
};

export const PRICE_SOURCE_LABELS: Readonly<Record<PriceSource, string>> = {
  manual: "Manual",
  transaction: "Transaction",
  tiingo: "Tiingo",
  goldprice: "goldprice.dev",
  alphavantage: "Alpha Vantage",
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

export function priceSourceLabel(source: string): string {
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
  return ["none", ...QUOTE_PROVIDERS.filter((p) => quoteSettingProblem(kind, p, sample) === null)];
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
  no_key: "no key",
  no_password_store: "no password store",
  invalid_input: "not accepted",
};

export function failureReason(code: string | undefined): string {
  if (code === undefined) return "failed";
  return REASONS[code] ?? code.replace(/_/g, " ");
}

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
  /** Prices waited on a key and nothing was fetched: point to Settings → Investments. */
  needsKey: boolean;
  /** A stop other than read-only, as a warning. */
  stopMessage: string | null;
}

export const READ_ONLY_NOTE = "This book is open read-only, so prices are not refreshed here.";

/** The summary line after a refresh; `names` maps commodity id → display name. */
export function refreshView(
  summary: RefreshSummary,
  names: ReadonlyMap<number, string>,
): RefreshView {
  if (summary.stopped?.code === "book_read_only") {
    return { lines: [], readOnly: true, needsKey: false, stopMessage: null };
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
  const noKey = summary.skipped.filter((s) => s.reason === "no_key");
  const fetched = n > 0 || summary.failed.length > 0;
  const needsKey = noKey.length > 0 && !fetched;
  if (needsKey) {
    lines.push(
      `No key is saved for ${limitedList(noKey.map((s) => nameOf(s.commodityId)))}. Add one in Settings → Investments.`,
    );
  }
  const stopMessage = summary.stopped === null ? null : summary.stopped.message;
  if (!fetched && !needsKey && stopMessage === null) lines.unshift("Nothing was due.");
  return { lines, readOnly: false, needsKey, stopMessage };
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
