/**
 * Investment types (migration 0034). Row shapes mirror the SQL columns exactly: money is
 * integer cents, quantities are integers scaled by the commodity's `quantity_scale`, prices
 * are integers scaled by its `price_scale`. SQLite 0/1 flags are returned as numbers.
 */

export {
  COMMODITY_KINDS,
  QUOTE_SOURCES,
  QUANTITY_SCALES,
  DEFAULT_QUANTITY_SCALE,
  DEFAULT_PRICE_SCALE,
  PRICE_SOURCES,
} from "../commodity-types";
export type {
  CommodityKind,
  QuoteSource,
  Commodity,
  NewCommodity,
  CommodityPatch,
  PriceSource,
  Price,
  NewPrice,
} from "../commodity-types";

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
