/**
 * Commodity and price types (migration 0034), shared by the core commodities and prices
 * repositories. Investments re-exports them. Money is integer cents; quantities and prices are
 * integers scaled by the commodity's `quantity_scale` / `price_scale`.
 */

export type CommodityKind =
  "stock" | "etf" | "mutual_fund" | "bond" | "cash_equivalent" | "metal" | "other";

export const COMMODITY_KINDS: readonly CommodityKind[] = [
  "stock",
  "etf",
  "mutual_fund",
  "bond",
  "cash_equivalent",
  "metal",
  "other",
];

/** Where live quotes for a commodity come from (`none` = manual prices only). */
export type QuoteSource = "none" | "tiingo" | "yahoo" | "cnbc" | "goldprice" | "metalcharts";

export const QUOTE_SOURCES: readonly QuoteSource[] = [
  "none",
  "tiingo",
  "yahoo",
  "cnbc",
  "goldprice",
  "metalcharts",
];

/** Allowed `quantity_scale` values (powers of ten, 10^0 .. 10^12). */
export const QUANTITY_SCALES: readonly number[] = Array.from({ length: 13 }, (_, i) => 10 ** i);

export const DEFAULT_QUANTITY_SCALE = 1_000_000;
export const DEFAULT_PRICE_SCALE = 1_000_000;

export interface Commodity {
  id: number;
  kind: CommodityKind;
  symbol: string | null;
  name: string;
  exchange: string | null;
  cusip: string | null;
  quantity_scale: number;
  price_scale: number;
  quote_source: QuoteSource;
  quote_symbol: string | null;
  /** 1 = numismatic/collectible metal product, 0 otherwise. */
  collectible: number;
  archived: number;
  created_at: string;
}

/** Fields for a new commodity; omitted optional fields take the SQL defaults. */
export interface NewCommodity {
  kind: CommodityKind;
  name: string;
  symbol?: string | null;
  exchange?: string | null;
  cusip?: string | null;
  quantity_scale?: number;
  price_scale?: number;
  quote_source?: QuoteSource;
  quote_symbol?: string | null;
  collectible?: boolean;
}

/** Editable commodity fields; absent keys are left unchanged. */
export type CommodityPatch = Partial<Omit<NewCommodity, "kind">> & { kind?: CommodityKind };

export type PriceSource =
  | "manual"
  | "transaction"
  | "tiingo"
  | "alphavantage"
  | "yahoo"
  | "cnbc"
  | "goldprice"
  | "metalcharts"
  | "import"
  | "gnucash";

export const PRICE_SOURCES: readonly PriceSource[] = [
  "manual",
  "transaction",
  "tiingo",
  "alphavantage",
  "yahoo",
  "cnbc",
  "goldprice",
  "metalcharts",
  "import",
  "gnucash",
];

export interface Price {
  id: number;
  commodity_id: number;
  /** ISO date `YYYY-MM-DD`. */
  date: string;
  /** Price per whole unit, scaled by the commodity's `price_scale`. */
  price: number;
  source: PriceSource;
  fetched_at: string | null;
  /** Where a typed price was read (e.g. a dealer's site); null for other prices. */
  dealer: string | null;
}

export interface NewPrice {
  commodity_id: number;
  date: string;
  price: number;
  source: PriceSource;
  fetched_at?: string | null;
  /** Only for a `manual` price: the dealer it was read from, at most 60 characters. */
  dealer?: string | null;
}
