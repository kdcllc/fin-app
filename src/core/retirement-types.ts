/**
 * Retirement types (migration 0037): contribution and distribution kinds, the IRS limit kinds,
 * tag rows and the per-book settings shape. Money is integer cents. A tag stores no amount; the
 * amount is always derived from the transaction's splits.
 */

export type ContributionKind = "employee_deferral" | "personal" | "employer" | "rollover_in";

export const CONTRIBUTION_KINDS: readonly ContributionKind[] = [
  "employee_deferral",
  "personal",
  "employer",
  "rollover_in",
];

export type DistributionKind = "qualified" | "early" | "rollover" | "rmd";

export const DISTRIBUTION_KINDS: readonly DistributionKind[] = [
  "qualified",
  "early",
  "rollover",
  "rmd",
];

export type LimitKind =
  | "elective_deferral"
  | "elective_catch_up_50"
  | "elective_catch_up_60_63"
  | "deferral_457b"
  | "simple_deferral"
  | "simple_catch_up_50"
  | "simple_catch_up_60_63"
  | "ira"
  | "ira_catch_up_50"
  | "hsa_self"
  | "hsa_family"
  | "hsa_catch_up_55"
  | "annual_additions";

export const LIMIT_KINDS: readonly LimitKind[] = [
  "elective_deferral",
  "elective_catch_up_50",
  "elective_catch_up_60_63",
  "deferral_457b",
  "simple_deferral",
  "simple_catch_up_50",
  "simple_catch_up_60_63",
  "ira",
  "ira_catch_up_50",
  "hsa_self",
  "hsa_family",
  "hsa_catch_up_55",
  "annual_additions",
];

/** One yearly IRS limit (`contribution_limits`); `edited` is true once the user changed it. */
export interface ContributionLimit {
  id: number;
  tax_year: number;
  limit_kind: LimitKind;
  amount_cents: number;
  source_url: string | null;
  edited: boolean;
}

/** A transaction marked as a contribution or distribution for one retirement account. */
export interface RetirementTag<K> {
  id: number;
  transaction_id: number;
  account_id: number;
  kind: K;
  tax_year: number;
}

export type RetirementContribution = RetirementTag<ContributionKind>;
export type RetirementDistribution = RetirementTag<DistributionKind>;

/** A tag with its transaction date and memo; `amount_cents` is positive money in or out. */
export type TaggedAmount<K> = RetirementTag<K> & {
  date: string;
  memo: string | null;
  amount_cents: number;
};

export interface TransactionTags {
  /** The tagged transaction's date (empty when the transaction no longer exists). */
  date: string;
  contributions: RetirementContribution[];
  distributions: RetirementDistribution[];
}

/** A transaction touching a retirement account with no tag; > 0 money in, < 0 money out. */
export interface UntaggedActivity {
  transaction_id: number;
  date: string;
  memo: string | null;
  net_cents: number;
}

export type HsaCoverage = "self" | "family";

/** The per-book `retirement` setting. `hsaCoverage` keys are four-digit tax years. */
export interface RetirementSettings {
  assumedTaxRateBp: number | null;
  birthYear: number | null;
  hsaCoverage: Record<string, HsaCoverage>;
}

export const DEFAULT_RETIREMENT_SETTINGS: RetirementSettings = {
  assumedTaxRateBp: null,
  birthYear: null,
  hsaCoverage: {},
};
