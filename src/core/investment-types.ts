/**
 * Investment types (migration 0034). Row shapes mirror the SQL columns exactly: money is
 * integer cents, quantities are integers scaled by the commodity's `quantity_scale`, prices
 * are integers scaled by its `price_scale`. SQLite 0/1 flags are returned as numbers.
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

export type InvestmentAccountKind = "brokerage" | "retirement" | "metals_vault" | "hsa";

export const INVESTMENT_ACCOUNT_KINDS: readonly InvestmentAccountKind[] = [
  "brokerage",
  "retirement",
  "metals_vault",
  "hsa",
];

export type RetirementType =
  | "401k"
  | "403b"
  | "457b"
  | "roth_401k"
  | "traditional_ira"
  | "roth_ira"
  | "sep_ira"
  | "simple_ira"
  | "hsa";

export const RETIREMENT_TYPES: readonly RetirementType[] = [
  "401k",
  "403b",
  "457b",
  "roth_401k",
  "traditional_ira",
  "roth_ira",
  "sep_ira",
  "simple_ira",
  "hsa",
];

export type InvestmentTaxTreatment = "taxable" | "tax_deferred" | "tax_free";

export const INVESTMENT_TAX_TREATMENTS: readonly InvestmentTaxTreatment[] = [
  "taxable",
  "tax_deferred",
  "tax_free",
];

export type CostBasisMethod = "fifo" | "specific" | "average";

export const COST_BASIS_METHODS: readonly CostBasisMethod[] = ["fifo", "specific", "average"];

/** Investment details of one ledger account (`investment_accounts`). */
export interface InvestmentAccount {
  account_id: number;
  kind: InvestmentAccountKind;
  /** Required when `kind` is `retirement`; must be null otherwise. */
  retirement_type: RetirementType | null;
  tax_treatment: InvestmentTaxTreatment;
  institution: string | null;
  cost_basis_method: CostBasisMethod;
}

/** Input for `investmentAccounts.set`; omitted optional fields take the SQL defaults. */
export interface InvestmentAccountInput {
  kind: InvestmentAccountKind;
  retirement_type?: RetirementType | null;
  tax_treatment?: InvestmentTaxTreatment;
  institution?: string | null;
  cost_basis_method?: CostBasisMethod;
}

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

/** One tax lot: a purchase of `quantity` units for `cost_cents`. */
export interface Lot {
  id: number;
  account_id: number;
  commodity_id: number;
  open_split_id: number;
  open_date: string;
  quantity: number;
  cost_cents: number;
}

export type NewLot = Omit<Lot, "id">;

export type HoldingTerm = "short" | "long";

/** The part of a lot closed by one sale split. */
export interface LotAssignment {
  id: number;
  lot_id: number;
  close_split_id: number;
  quantity: number;
  cost_cents: number;
  proceeds_cents: number;
  term: HoldingTerm;
}

export type NewLotAssignment = Omit<LotAssignment, "id">;
