/** Labels and small pure helpers for the Retirement screens (no components, no limit numbers). */
import {
  contributionDeadline,
  type ContributionKind,
  type DistributionKind,
  type InvestmentAccountKind,
  type InvestmentTaxTreatment,
  type LimitKind,
  type Repositories,
  type RetirementType,
} from "../../core";

export const PLAN_TYPE_LABELS: Readonly<Record<RetirementType, string>> = {
  "401k": "401(k)",
  "403b": "403(b)",
  "457b": "457(b)",
  roth_401k: "Roth 401(k)",
  traditional_ira: "Traditional IRA",
  roth_ira: "Roth IRA",
  sep_ira: "SEP IRA",
  simple_ira: "SIMPLE IRA",
  hsa: "HSA",
};

export const CONTRIBUTION_KIND_LABELS: Readonly<Record<ContributionKind, string>> = {
  employee_deferral: "Paycheck deferral",
  personal: "Personal contribution",
  employer: "Employer contribution",
  rollover_in: "Rollover in",
};

export const DISTRIBUTION_KIND_LABELS: Readonly<Record<DistributionKind, string>> = {
  qualified: "Qualified withdrawal",
  early: "Early withdrawal",
  rollover: "Rollover out",
  rmd: "Required minimum distribution",
};

export const LIMIT_KIND_LABELS: Readonly<Record<LimitKind, string>> = {
  elective_deferral: "401(k)/403(b) deferrals",
  elective_catch_up_50: "Catch-up, age 50+",
  elective_catch_up_60_63: "Catch-up, ages 60-63",
  deferral_457b: "457(b) deferrals",
  simple_deferral: "SIMPLE IRA deferrals",
  simple_catch_up_50: "SIMPLE catch-up, age 50+",
  simple_catch_up_60_63: "SIMPLE catch-up, ages 60-63",
  ira: "IRA contributions",
  ira_catch_up_50: "IRA catch-up, age 50+",
  hsa_self: "HSA, self-only coverage",
  hsa_family: "HSA, family coverage",
  hsa_catch_up_55: "HSA catch-up, age 55+",
  annual_additions: "Total additions (415(c))",
};

export const TREATMENT_LABELS: Readonly<Record<InvestmentTaxTreatment, string>> = {
  taxable: "Taxable",
  tax_deferred: "Tax-deferred",
  tax_free: "Tax-free",
};

export const NO_ADVICE_NOTE = "fin-app keeps records; it does not give tax advice.";

/** Tax treatment a new account gets (mirrors the core default used by createBrokerageAccount). */
export function defaultTreatment(
  kind: InvestmentAccountKind,
  retirementType: RetirementType | null,
): InvestmentTaxTreatment {
  if (kind === "hsa") return "tax_free";
  if (kind !== "retirement") return "taxable";
  if (retirementType === "roth_401k" || retirementType === "roth_ira" || retirementType === "hsa") {
    return "tax_free";
  }
  return "tax_deferred";
}

/** Whole percent (half away from zero) of a basis-point value; no float division of cents. */
export function wholePercent(percentBp: bigint): number {
  return Number((percentBp + 50n) / 100n);
}

/** Bar width in percent, capped at 100, from basis points. */
export function barWidth(percentBp: bigint): number {
  const capped = percentBp > 10_000n ? 10_000n : percentBp < 0n ? 0n : percentBp;
  return Number(capped) / 100;
}

export function yearOfDate(date: string): number {
  return Number(date.slice(0, 4));
}

/** Tax years a contribution of this kind dated `date` may take (P5): deferrals only the date's year. */
export function taxYearOptions(kind: ContributionKind, date: string): number[] {
  const year = yearOfDate(date);
  return kind === "employee_deferral" || kind === "rollover_in" ? [year] : [year, year - 1];
}

/** The default tax year: the date's year, or the year before for a personal contribution made by that year's deadline. */
export function defaultTaxYear(kind: ContributionKind, date: string): number {
  const year = yearOfDate(date);
  if (kind === "personal" && date <= contributionDeadline(year - 1)) return year - 1;
  return year;
}

export interface AccountChoice {
  id: number;
  label: string;
}

/** Open, non-placeholder, non-holding accounts with their path, for from/to account selects. */
export async function listPostingAccounts(repos: Repositories): Promise<AccountChoice[]> {
  const accounts = await repos.ledger.listAccounts();
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const out: AccountChoice[] = [];
  for (const a of accounts) {
    if (a.placeholder || a.archived) continue;
    if (a.commodity_id !== undefined && a.commodity_id !== null) continue;
    const names: string[] = [];
    let walk = a;
    while (walk.parent_id !== null) {
      names.unshift(walk.name);
      const next = byId.get(walk.parent_id);
      if (next === undefined) break;
      walk = next;
    }
    out.push({ id: a.id, label: names.join(" › ") });
  }
  return out;
}
