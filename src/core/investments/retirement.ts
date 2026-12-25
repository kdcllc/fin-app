/**
 * Retirement operations and views (goal investments-retirement, task 03).
 *
 * Contributions, distributions and rollovers are ordinary balanced ledger transactions
 * posted through `postTransaction`; a tag (`retirement_contributions` /
 * `retirement_distributions`) marks them with a kind and a tax year. A tag stores no
 * amount: it is derived from the transaction's splits. Limits are never in code; they
 * come from the user-editable `contribution_limits` table. Everything that exceeds a limit
 * only warns. Money is integer cents; every product or ratio runs in BigInt.
 * fin-app records; it does not give tax advice.
 */
import type { LedgerAccount, NewSplit, Transaction } from "../entities";
import { ValidationError } from "../errors";
import type { Repositories } from "../index";
import type { InvestmentAccount, InvestmentTaxTreatment, RetirementType } from "./investment-types";
import {
  BROKERAGE_CASH_NAME,
  INVESTMENT_FEES_PATH,
  INVESTMENT_INCOME_PATHS,
  holdings,
  transferInKind,
  type SellLotChoice,
} from "./investments";
import { postTransaction } from "../ledger";
import { divRoundHalfAway } from "../money-math";
import { loadRetirementSettings } from "./retirement-settings";
import type {
  ContributionKind,
  DistributionKind,
  LimitKind,
  RetirementContribution,
  RetirementDistribution,
  TaggedAmount,
  UntaggedActivity,
} from "./retirement-types";

// ---------------------------------------------------------------------------
// Names and pure rules
// ---------------------------------------------------------------------------

/** Account path under the income root for employer contributions (created on first use). */
export const EMPLOYER_CONTRIBUTIONS_PATH = ["Investments", "Employer Contributions"] as const;

const PLAN_LABELS: Record<RetirementType, string> = {
  "401k": "401(k)",
  "403b": "403(b)",
  "457b": "457(b)",
  roth_401k: "Roth 401(k)",
  traditional_ira: "traditional IRA",
  roth_ira: "Roth IRA",
  sep_ira: "SEP-IRA",
  simple_ira: "SIMPLE IRA",
  hsa: "HSA",
};

const KIND_LABELS: Record<ContributionKind, string> = {
  employee_deferral: "employee deferral",
  personal: "personal",
  employer: "employer",
  rollover_in: "rollover",
};

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

export function planLabel(planType: RetirementType): string {
  return PLAN_LABELS[planType];
}

/** The plan type of an investment account, or null when it has none (Q&A row 1). */
export function planTypeOf(details: InvestmentAccount): RetirementType | null {
  if (details.retirement_type !== null) return details.retirement_type;
  return details.kind === "hsa" ? "hsa" : null;
}

/** Which contribution kinds a plan takes (Q&A row P6). */
export function allowedContributionKinds(planType: RetirementType): ContributionKind[] {
  switch (planType) {
    case "401k":
    case "403b":
    case "roth_401k":
    case "457b":
    case "simple_ira":
    case "hsa":
      return ["employee_deferral", "personal", "employer", "rollover_in"];
    case "traditional_ira":
    case "roth_ira":
      return ["personal", "rollover_in"];
    case "sep_ira":
      return ["employer", "personal", "rollover_in"];
  }
}

function parseDate(date: string): { year: number; month: number; day: number } {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (m !== null) {
    const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const d = new Date(Date.UTC(year, month - 1, day));
    if (d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day) {
      return { year, month, day };
    }
  }
  throw new ValidationError("Enter the date as YYYY-MM-DD.");
}

function yearOf(date: string): number {
  return parseDate(date).year;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** April 15 of `taxYear + 1`, moved to the Monday when it is a Saturday or Sunday. */
export function contributionDeadline(taxYear: number): string {
  if (!Number.isSafeInteger(taxYear)) throw new ValidationError("The tax year must be a year.");
  const weekday = new Date(Date.UTC(taxYear + 1, 3, 15)).getUTCDay();
  const day = weekday === 6 ? 17 : weekday === 0 ? 16 : 15;
  return `${taxYear + 1}-04-${pad2(day)}`;
}

function longDate(date: string): string {
  const { year, month, day } = parseDate(date);
  return `${MONTHS[month - 1]} ${day}, ${year}`;
}

/**
 * Tax-year rules for a contribution (Q&A row P5): returns warnings or throws.
 * Deferrals and rollovers take the calendar year of the date; personal and employer
 * contributions take that year or the one before.
 */
export function checkTaxYear(kind: ContributionKind, date: string, taxYear: number): string[] {
  const year = yearOf(date);
  if (kind === "employee_deferral" || kind === "rollover_in") {
    if (taxYear !== year) {
      throw new ValidationError(
        `A ${KIND_LABELS[kind]} counts for the year it is dated (${year}), not ${taxYear}.`,
      );
    }
    return [];
  }
  if (taxYear !== year && taxYear !== year - 1) {
    throw new ValidationError(
      `A ${KIND_LABELS[kind]} contribution dated ${year} can count for ${year - 1} or ${year}, not ${taxYear}.`,
    );
  }
  if (kind === "personal" && taxYear === year - 1) {
    const deadline = contributionDeadline(taxYear);
    if (date > deadline) {
      return [
        `This is after the usual deadline for ${taxYear} (${longDate(deadline)}). Keep it only if your deadline was extended.`,
      ];
    }
  }
  return [];
}

function fmt(cents: number | bigint): string {
  const c = BigInt(cents);
  const neg = c < 0n;
  const abs = neg ? -c : c;
  const whole = (abs / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${neg ? "-" : ""}$${whole}.${(abs % 100n).toString().padStart(2, "0")}`;
}

function toNumber(value: bigint, what: string): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < -BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ValidationError(`${what} is too large.`);
  }
  return Number(value);
}

function requirePositiveCents(value: number, what: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new ValidationError(`${what} must be a whole number of cents above zero.`);
  }
}

// ---------------------------------------------------------------------------
// Account lookups
// ---------------------------------------------------------------------------

interface PlanAccount {
  account: LedgerAccount;
  details: InvestmentAccount;
  planType: RetirementType;
}

async function planAccount(repos: Repositories, accountId: number): Promise<PlanAccount> {
  const account = await repos.ledger.getAccount(accountId);
  if (account === null) throw new ValidationError("This account no longer exists.");
  const details = await repos.investmentAccounts.get(accountId);
  if (details === null) {
    throw new ValidationError(`Account "${account.name}" is not an investment account.`);
  }
  const planType = planTypeOf(details);
  if (planType === null) {
    throw new ValidationError(`Account "${account.name}" is not a retirement or HSA account.`);
  }
  return { account, details, planType };
}

async function cashOf(repos: Repositories, account: LedgerAccount): Promise<LedgerAccount> {
  const cash = (await repos.ledger.listAccounts()).find(
    (a) =>
      a.parent_id === account.id &&
      a.name === BROKERAGE_CASH_NAME &&
      !a.archived &&
      !a.placeholder &&
      (a.commodity_id === undefined || a.commodity_id === null),
  );
  if (cash === undefined) {
    throw new ValidationError(`Investment account "${account.name}" has no Cash account.`);
  }
  return cash;
}

/** An account the user picked: exists, is not a placeholder or holding, and is outside `plan`. */
async function otherAccount(
  repos: Repositories,
  id: number,
  plan: LedgerAccount,
  what: string,
): Promise<LedgerAccount> {
  const accounts = await repos.ledger.listAccounts();
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const account = byId.get(id);
  if (account === undefined) throw new ValidationError(`The ${what} account no longer exists.`);
  if (account.placeholder) {
    throw new ValidationError(`"${account.name}" is a placeholder; choose an account under it.`);
  }
  if (account.commodity_id !== undefined && account.commodity_id !== null) {
    throw new ValidationError(`"${account.name}" is a holding account; choose another account.`);
  }
  let walk: LedgerAccount | undefined = account;
  while (walk !== undefined) {
    if (walk.id === plan.id) {
      throw new ValidationError(
        `The ${what} account cannot be inside ${plan.name}; choose an account outside it.`,
      );
    }
    walk = walk.parent_id === null ? undefined : byId.get(walk.parent_id);
  }
  return account;
}

async function pathAccount(
  repos: Repositories,
  role: "root_income" | "root_expense",
  path: readonly string[],
  create: boolean,
): Promise<LedgerAccount | null> {
  const root = await repos.ledger.getSystemAccount(role);
  if (root === null) throw new ValidationError(`The book has no ${role} account.`);
  const accounts = await repos.ledger.listAccounts();
  let parent = root;
  for (const name of path) {
    const found = accounts.find((a) => a.parent_id === parent.id && a.name === name && !a.archived);
    if (found !== undefined) {
      parent = found;
      continue;
    }
    if (!create) return null;
    const made = await repos.ledger.insertAccount({ name, type: root.type, parent_id: parent.id });
    accounts.push(made);
    parent = made;
  }
  return parent;
}

/** Non-archived-or-all investment accounts with their details (placeholder or not). */
async function investmentAccountsOf(
  repos: Repositories,
  includeArchived: boolean,
): Promise<{ account: LedgerAccount; details: InvestmentAccount }[]> {
  const accounts = new Map((await repos.ledger.listAccounts()).map((a) => [a.id, a]));
  const out: { account: LedgerAccount; details: InvestmentAccount }[] = [];
  for (const details of await repos.investmentAccounts.list()) {
    const account = accounts.get(details.account_id);
    if (account === undefined) continue;
    if (!includeArchived && account.archived) continue;
    out.push({ account, details });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Progress
// ---------------------------------------------------------------------------

export type ProgressStatus = "under" | "at" | "over" | "no_limit";

export interface ProgressGroup {
  /** `deferrals_401k`, `deferrals_457b`, `deferrals_simple`, `ira`, `hsa`, `additions:{accountId}`. */
  id: string;
  label: string;
  accountIds: number[];
  contributedCents: number;
  baseLimitCents: number | null;
  /** The catch-up in force; null when no birth year is set. */
  catchUpCents: number | null;
  /** The age-50 (HSA: 55) amount to show when no birth year is set. */
  catchUpIfEligibleCents: number | null;
  limitCents: number | null;
  remainingCents: number | null;
  /** contributed x 10,000 / limit, half away from zero; null without a limit. */
  percentBp: bigint | null;
  status: ProgressStatus;
  message: string;
}

export interface ContributionProgress {
  taxYear: number;
  birthYear: number | null;
  groups: ProgressGroup[];
  tagWarnings: string[];
}

interface CatchUpDef {
  kind50: LimitKind;
  kind6063: LimitKind | null;
  minAge: number;
  label: string;
}

const ELECTIVE_CATCH_UP: CatchUpDef = {
  kind50: "elective_catch_up_50",
  kind6063: "elective_catch_up_60_63",
  minAge: 50,
  label: "catch-up limit",
};

interface GroupDef {
  id: string;
  label: string;
  plans: RetirementType[];
  base: LimitKind | null;
  catchUp: CatchUpDef | null;
  estimate?: boolean;
}

const FIXED_GROUPS: GroupDef[] = [
  {
    id: "deferrals_401k",
    label: "401(k), 403(b) and Roth 401(k) deferrals",
    plans: ["401k", "403b", "roth_401k"],
    base: "elective_deferral",
    catchUp: ELECTIVE_CATCH_UP,
  },
  {
    id: "deferrals_457b",
    label: "457(b) deferrals",
    plans: ["457b"],
    base: "deferral_457b",
    catchUp: ELECTIVE_CATCH_UP,
  },
  {
    id: "deferrals_simple",
    label: "SIMPLE IRA deferrals",
    plans: ["simple_ira"],
    base: "simple_deferral",
    catchUp: {
      kind50: "simple_catch_up_50",
      kind6063: "simple_catch_up_60_63",
      minAge: 50,
      label: "SIMPLE catch-up limit",
    },
  },
  {
    id: "ira",
    label: "IRA contributions",
    plans: ["traditional_ira", "roth_ira", "sep_ira"],
    base: "ira",
    catchUp: { kind50: "ira_catch_up_50", kind6063: null, minAge: 50, label: "IRA catch-up limit" },
  },
  {
    id: "hsa",
    label: "HSA contributions",
    plans: ["hsa"],
    base: null, // self or family, decided per year
    catchUp: {
      kind50: "hsa_catch_up_55",
      kind6063: null,
      minAge: 55,
      label: "HSA catch-up limit",
    },
  },
];

function isElective401(plan: RetirementType): boolean {
  return plan === "401k" || plan === "403b" || plan === "roth_401k";
}

/** The group ids a tagged contribution counts toward (rollovers never count). */
function groupsFor(plan: RetirementType, kind: ContributionKind, accountId: number): string[] {
  if (kind === "rollover_in") return [];
  const out: string[] = [];
  if (kind === "employee_deferral") {
    if (isElective401(plan)) out.push("deferrals_401k");
    else if (plan === "457b") out.push("deferrals_457b");
    else if (plan === "simple_ira") out.push("deferrals_simple");
    else if (plan === "hsa") out.push("hsa");
  } else if (kind === "personal") {
    if (plan === "traditional_ira" || plan === "roth_ira" || plan === "sep_ira") out.push("ira");
    else if (plan === "hsa") out.push("hsa");
  } else if (plan === "hsa") {
    out.push("hsa");
  }
  if (isElective401(plan) || (plan === "sep_ira" && kind === "employer")) {
    out.push(`additions:${accountId}`);
  }
  return out;
}

interface CatchUpResult {
  cents: number | null;
  ifEligible: number | null;
  missing: boolean;
}

function catchUpFor(
  def: CatchUpDef,
  age: number | null,
  limits: Map<LimitKind, number>,
): CatchUpResult {
  if (age === null) {
    return { cents: null, ifEligible: limits.get(def.kind50) ?? null, missing: false };
  }
  if (age < def.minAge) return { cents: 0, ifEligible: null, missing: false };
  if (def.kind6063 !== null && age >= 60 && age <= 63) {
    const special = limits.get(def.kind6063);
    if (special !== undefined) return { cents: special, ifEligible: null, missing: false };
  }
  const base = limits.get(def.kind50);
  if (base === undefined) return { cents: 0, ifEligible: null, missing: true };
  return { cents: base, ifEligible: null, missing: false };
}

/**
 * Contributed vs limit per group for a tax year (Q&A rows P2, P3, P7, P13). Warn, never
 * block: an over-limit group is only reported.
 */
export async function contributionProgress(
  repos: Repositories,
  taxYear: number,
): Promise<ContributionProgress> {
  const settings = await loadRetirementSettings(repos);
  const limitRows = await repos.contributionLimits.list(taxYear);
  const limits = new Map<LimitKind, number>(limitRows.map((l) => [l.limit_kind, l.amount_cents]));
  const tags = await repos.retirementTags.listContributions({ taxYear });
  const taggedIds = new Set(tags.map((t) => t.account_id));

  const plans = new Map<number, { account: LedgerAccount; plan: RetirementType }>();
  for (const { account, details } of await investmentAccountsOf(repos, true)) {
    const plan = planTypeOf(details);
    if (plan === null) continue;
    if (account.archived && !taggedIds.has(account.id)) continue;
    plans.set(account.id, { account, plan });
  }

  const sums = new Map<string, bigint>();
  const tagWarnings: string[] = [];
  for (const tag of tags) {
    const entry = plans.get(tag.account_id);
    if (entry === undefined) continue;
    if (tag.amount_cents <= 0) {
      tagWarnings.push(
        `${tag.date}: ${entry.account.name} - this entry no longer adds money to the account, so it is not counted.`,
      );
      continue;
    }
    for (const gid of groupsFor(entry.plan, tag.kind, tag.account_id)) {
      sums.set(gid, (sums.get(gid) ?? 0n) + BigInt(tag.amount_cents));
    }
  }

  const age = settings.birthYear === null ? null : taxYear - settings.birthYear;
  const coverage = settings.hsaCoverage[String(taxYear)];

  const defs: { def: GroupDef; accountIds: number[]; name?: string }[] = [];
  for (const def of FIXED_GROUPS) {
    const accountIds = [...plans.values()]
      .filter((p) => def.plans.includes(p.plan))
      .map((p) => p.account.id);
    if (accountIds.length > 0) defs.push({ def, accountIds });
  }
  const additionsAccounts = [...plans.values()]
    .filter((p) => isElective401(p.plan) || p.plan === "sep_ira")
    .sort((a, b) => a.account.id - b.account.id);
  for (const p of additionsAccounts) {
    defs.push({
      def: {
        id: `additions:${p.account.id}`,
        label:
          p.plan === "sep_ira"
            ? `${p.account.name}: employer contributions`
            : `${p.account.name}: total additions`,
        plans: [p.plan],
        base: "annual_additions",
        catchUp: ELECTIVE_CATCH_UP,
        estimate: true,
      },
      accountIds: [p.account.id],
    });
  }

  const groups: ProgressGroup[] = [];
  for (const { def, accountIds } of defs) {
    const notes: string[] = [];
    let baseKind = def.base;
    if (def.id === "hsa") {
      baseKind = coverage === "family" ? "hsa_family" : "hsa_self";
      if (coverage === undefined) {
        notes.push(`Coverage not set for ${taxYear}; using self-only.`);
      }
    }
    const base = baseKind === null ? undefined : limits.get(baseKind);
    const contributed = sums.get(def.id) ?? 0n;
    const catchUp: CatchUpResult =
      def.catchUp === null
        ? { cents: null, ifEligible: null, missing: false }
        : catchUpFor(def.catchUp, age, limits);
    if (def.estimate === true) notes.push("Estimate.");
    const contributedCents = toNumber(contributed, "The contribution total");

    if (base === undefined) {
      groups.push({
        id: def.id,
        label: def.label,
        accountIds,
        contributedCents,
        baseLimitCents: null,
        catchUpCents: catchUp.cents,
        catchUpIfEligibleCents: catchUp.ifEligible,
        limitCents: null,
        remainingCents: null,
        percentBp: null,
        status: "no_limit",
        message: [
          `No ${def.label} limit entered for ${taxYear}. Add it in Investments settings (Retirement section).`,
        ]
          .concat(notes)
          .join(" "),
      });
      continue;
    }

    if (catchUp.missing && def.catchUp !== null) {
      notes.push(`No ${def.catchUp.label} entered for ${taxYear}.`);
    }
    if (catchUp.ifEligible !== null && def.catchUp !== null) {
      notes.push(
        `Add ${fmt(catchUp.ifEligible)} if you are ${def.catchUp.minAge} or older (set your birth year in Investments settings (Retirement section)).`,
      );
    }
    const limit = base + (catchUp.cents ?? 0);
    const status: ProgressStatus =
      contributedCents > limit ? "over" : contributedCents === limit ? "at" : "under";
    const remaining = contributedCents >= limit ? 0 : limit - contributedCents;
    const percentBp = limit === 0 ? null : divRoundHalfAway(contributed * 10_000n, BigInt(limit));
    const head =
      status === "over"
        ? `${fmt(contributedCents)} of ${fmt(limit)}: over the ${taxYear} limit by ${fmt(contributedCents - limit)}.`
        : status === "at"
          ? `${fmt(contributedCents)} of ${fmt(limit)}: at the ${taxYear} limit.`
          : `${fmt(contributedCents)} of ${fmt(limit)}: ${fmt(remaining)} left for ${taxYear}.`;
    groups.push({
      id: def.id,
      label: def.label,
      accountIds,
      contributedCents,
      baseLimitCents: base,
      catchUpCents: catchUp.cents,
      catchUpIfEligibleCents: catchUp.ifEligible,
      limitCents: limit,
      remainingCents: remaining,
      percentBp,
      status,
      message: [head, ...notes].join(" "),
    });
  }
  return { taxYear, birthYear: settings.birthYear, groups, tagWarnings };
}

/**
 * Plain over-limit messages for a progress result; with `accountId`, only the groups that
 * account counts in.
 */
export function overLimitWarnings(
  progress: ContributionProgress,
  accountId?: number,
  groupIds?: string[],
): string[] {
  return progress.groups
    .filter((g) => g.status === "over")
    .filter((g) => accountId === undefined || g.accountIds.includes(accountId))
    .filter((g) => groupIds === undefined || groupIds.includes(g.id))
    .map((g) => `${g.label}: ${g.message}`);
}

// ---------------------------------------------------------------------------
// Recording and tagging contributions
// ---------------------------------------------------------------------------

export interface ContributionResult {
  transaction: Transaction;
  tag: RetirementContribution;
  warnings: string[];
}

export interface RecordContributionInput {
  accountId: number;
  kind: ContributionKind;
  taxYear: number;
  date: string;
  amountCents: number;
  /** Required except for `employer`, which defaults to Income › Investments › Employer Contributions. */
  fromAccountId?: number;
  memo?: string | null;
  payeeId?: number | null;
}

function requireAllowed(plan: PlanAccount, kind: ContributionKind): void {
  if (!allowedContributionKinds(plan.planType).includes(kind)) {
    throw new ValidationError(
      `A ${KIND_LABELS[kind]} contribution is not allowed for a ${planLabel(plan.planType)} account.`,
    );
  }
}

async function tagWarningsFor(
  repos: Repositories,
  taxYear: number,
  plan: PlanAccount,
  kind: ContributionKind,
): Promise<string[]> {
  return overLimitWarnings(
    await contributionProgress(repos, taxYear),
    plan.account.id,
    groupsFor(plan.planType, kind, plan.account.id),
  );
}

/** Post a contribution into a retirement account's Cash and tag it with a tax year. */
export async function recordContribution(
  repos: Repositories,
  input: RecordContributionInput,
): Promise<ContributionResult> {
  requirePositiveCents(input.amountCents, "The amount");
  parseDate(input.date);
  if (input.kind === "rollover_in") {
    throw new ValidationError("Record a rollover with the rollover form, not as a contribution.");
  }
  return repos.withTransaction(async (tx) => {
    const plan = await planAccount(tx, input.accountId);
    requireAllowed(plan, input.kind);
    const cash = await cashOf(tx, plan.account);
    const warnings = checkTaxYear(input.kind, input.date, input.taxYear);
    let from: LedgerAccount;
    if (input.fromAccountId === undefined) {
      if (input.kind !== "employer") {
        throw new ValidationError("Choose the account the money comes from.");
      }
      const made = await pathAccount(tx, "root_income", EMPLOYER_CONTRIBUTIONS_PATH, true);
      if (made === null) throw new ValidationError("The income account could not be created.");
      from = made;
    } else {
      from = await otherAccount(tx, input.fromAccountId, plan.account, "from");
    }
    const name = plan.account.name;
    const transaction = await postTransaction(tx.ledger, {
      date: input.date,
      payee_id: input.payeeId ?? null,
      memo:
        input.memo ??
        (input.kind === "employer"
          ? `Employer contribution to ${name}`
          : `Contribution to ${name}`),
      splits: [
        { account_id: from.id, amount_cents: -input.amountCents },
        { account_id: cash.id, amount_cents: input.amountCents },
      ],
    });
    const tag = await tx.retirementTags.addContribution({
      transaction_id: transaction.id,
      account_id: plan.account.id,
      kind: input.kind,
      tax_year: input.taxYear,
    });
    warnings.push(...(await tagWarningsFor(tx, input.taxYear, plan, input.kind)));
    return { transaction, tag, warnings };
  });
}

export interface TagContributionInput {
  transactionId: number;
  accountId: number;
  kind: ContributionKind;
  taxYear: number;
}

/** Mark an existing transaction as a contribution (the net into the account must be > 0). */
export async function tagContribution(
  repos: Repositories,
  input: TagContributionInput,
): Promise<ContributionResult> {
  return repos.withTransaction(async (tx) => {
    const plan = await planAccount(tx, input.accountId);
    const transaction = await tx.ledger.getTransaction(input.transactionId);
    if (transaction === null) throw new ValidationError("This transaction no longer exists.");
    if ((await tx.retirementTags.netIntoAccount(transaction.id, plan.account.id)) <= 0) {
      throw new ValidationError(`This transaction doesn't add money to ${plan.account.name}.`);
    }
    requireAllowed(plan, input.kind);
    const warnings = checkTaxYear(input.kind, transaction.date, input.taxYear);
    const tag = await tx.retirementTags.addContribution({
      transaction_id: transaction.id,
      account_id: plan.account.id,
      kind: input.kind,
      tax_year: input.taxYear,
    });
    warnings.push(...(await tagWarningsFor(tx, input.taxYear, plan, input.kind)));
    return { transaction, tag, warnings };
  });
}

/** Change a contribution tag's kind or tax year; both are re-checked against the date. */
export async function updateContributionTag(
  repos: Repositories,
  id: number,
  patch: { kind?: ContributionKind; taxYear?: number },
): Promise<{ tag: RetirementContribution; warnings: string[] }> {
  return repos.withTransaction(async (tx) => {
    const current = (await tx.retirementTags.listContributions()).find((t) => t.id === id);
    if (current === undefined) throw new ValidationError("This contribution tag no longer exists.");
    const plan = await planAccount(tx, current.account_id);
    const kind = patch.kind ?? current.kind;
    const taxYear = patch.taxYear ?? current.tax_year;
    requireAllowed(plan, kind);
    const warnings = checkTaxYear(kind, current.date, taxYear);
    const tag = await tx.retirementTags.updateContribution(id, { kind, tax_year: taxYear });
    if (tag === null) throw new ValidationError("This contribution tag no longer exists.");
    warnings.push(...(await tagWarningsFor(tx, taxYear, plan, kind)));
    return { tag, warnings };
  });
}

export async function removeContributionTag(repos: Repositories, id: number): Promise<boolean> {
  return repos.retirementTags.removeContribution(id);
}

// ---------------------------------------------------------------------------
// Distributions
// ---------------------------------------------------------------------------

export interface DistributionResult {
  transaction: Transaction;
  tag: RetirementDistribution;
  warnings: string[];
}

export interface RecordDistributionInput {
  accountId: number;
  /** `qualified`, `early` or `rmd`; `rollover` is refused (use `recordRollover`). */
  kind: DistributionKind;
  date: string;
  grossCents: number;
  toAccountId: number;
  withholdingCents?: number;
  withholdingAccountId?: number;
  memo?: string | null;
}

/** Take money out of a retirement account's Cash; the tax year is the year of the date. */
export async function recordDistribution(
  repos: Repositories,
  input: RecordDistributionInput,
): Promise<DistributionResult> {
  const kind: DistributionKind = input.kind;
  if (kind === "rollover") {
    throw new ValidationError("Record a rollover with the rollover form, not as a withdrawal.");
  }
  if (kind !== "qualified" && kind !== "early" && kind !== "rmd") {
    throw new ValidationError(`Unknown withdrawal type: ${String(kind)}`);
  }
  requirePositiveCents(input.grossCents, "The withdrawal");
  const withheld = input.withholdingCents ?? 0;
  if (!Number.isSafeInteger(withheld) || withheld < 0 || withheld > input.grossCents) {
    throw new ValidationError("The amount withheld must be between zero and the withdrawal.");
  }
  if (withheld > 0 && input.withholdingAccountId === undefined) {
    throw new ValidationError("Choose the account the withheld amount is recorded in.");
  }
  const taxYear = yearOf(input.date);
  return repos.withTransaction(async (tx) => {
    const plan = await planAccount(tx, input.accountId);
    const cash = await cashOf(tx, plan.account);
    const to = await otherAccount(tx, input.toAccountId, plan.account, "to");
    const splits: NewSplit[] = [{ account_id: cash.id, amount_cents: -input.grossCents }];
    const net = input.grossCents - withheld;
    if (net > 0) splits.push({ account_id: to.id, amount_cents: net });
    if (withheld > 0 && input.withholdingAccountId !== undefined) {
      const w = await otherAccount(tx, input.withholdingAccountId, plan.account, "withholding");
      splits.push({ account_id: w.id, amount_cents: withheld });
    }
    const warnings: string[] = [];
    const balances = await tx.ledger.sumSplitsByAccount(input.date);
    const before = balances.find((b) => b.account_id === cash.id)?.balance_cents ?? 0;
    if (before - input.grossCents < 0) {
      warnings.push(`${plan.account.name} Cash would be below zero after this withdrawal.`);
    }
    const transaction = await postTransaction(tx.ledger, {
      date: input.date,
      memo: input.memo ?? `Withdrawal from ${plan.account.name}`,
      splits,
    });
    const tag = await tx.retirementTags.addDistribution({
      transaction_id: transaction.id,
      account_id: plan.account.id,
      kind,
      tax_year: taxYear,
    });
    return { transaction, tag, warnings };
  });
}

const DISTRIBUTION_KIND_LIST: readonly DistributionKind[] = [
  "qualified",
  "early",
  "rmd",
  "rollover",
];

export interface TagDistributionInput {
  transactionId: number;
  accountId: number;
  kind: DistributionKind;
}

/** Mark an existing transaction as a distribution (the net out of the account must be > 0). */
export async function tagDistribution(
  repos: Repositories,
  input: TagDistributionInput,
): Promise<DistributionResult> {
  return repos.withTransaction(async (tx) => {
    if (!DISTRIBUTION_KIND_LIST.includes(input.kind)) {
      throw new ValidationError(`Unknown withdrawal type: ${String(input.kind)}`);
    }
    const plan = await planAccount(tx, input.accountId);
    const transaction = await tx.ledger.getTransaction(input.transactionId);
    if (transaction === null) throw new ValidationError("This transaction no longer exists.");
    if ((await tx.retirementTags.netIntoAccount(transaction.id, plan.account.id)) >= 0) {
      throw new ValidationError(`This transaction doesn't take money out of ${plan.account.name}.`);
    }
    const tag = await tx.retirementTags.addDistribution({
      transaction_id: transaction.id,
      account_id: plan.account.id,
      kind: input.kind,
      tax_year: yearOf(transaction.date),
    });
    return { transaction, tag, warnings: [] };
  });
}

/** Change a distribution tag's kind; the tax year stays the year of the transaction's date. */
export async function updateDistributionTag(
  repos: Repositories,
  id: number,
  patch: { kind?: DistributionKind },
): Promise<RetirementDistribution> {
  const current = (await repos.retirementTags.listDistributions()).find((t) => t.id === id);
  if (current === undefined) throw new ValidationError("This withdrawal tag no longer exists.");
  const tag = await repos.retirementTags.updateDistribution(id, {
    kind: patch.kind ?? current.kind,
    tax_year: yearOf(current.date),
  });
  if (tag === null) throw new ValidationError("This withdrawal tag no longer exists.");
  return tag;
}

export async function removeDistributionTag(repos: Repositories, id: number): Promise<boolean> {
  return repos.retirementTags.removeDistribution(id);
}

// ---------------------------------------------------------------------------
// Rollovers
// ---------------------------------------------------------------------------

export interface RecordRolloverInput {
  fromAccountId: number;
  toAccountId: number;
  date: string;
  memo?: string | null;
  cash?: { amountCents: number };
  inKind?: { holdingAccountId: number; quantity: number; lots?: SellLotChoice[] };
}

export interface RolloverResult {
  transaction: Transaction;
  distributionTag: RetirementDistribution;
  contributionTag: RetirementContribution;
  warnings: string[];
}

/** Move money or units between two retirement accounts; nothing counts toward a limit. */
export async function recordRollover(
  repos: Repositories,
  input: RecordRolloverInput,
): Promise<RolloverResult> {
  if ((input.cash === undefined) === (input.inKind === undefined)) {
    throw new ValidationError("Choose either a cash rollover or an in-kind rollover.");
  }
  const taxYear = yearOf(input.date);
  if (input.cash !== undefined) requirePositiveCents(input.cash.amountCents, "The amount");
  return repos.withTransaction(async (tx) => {
    const from = await planAccount(tx, input.fromAccountId);
    const to = await planAccount(tx, input.toAccountId);
    if (from.account.id === to.account.id) {
      throw new ValidationError("Choose a different account to roll over to.");
    }
    if (from.details.tax_treatment !== to.details.tax_treatment) {
      throw new ValidationError(
        "A rollover needs both accounts to have the same tax treatment; converting is not supported.",
      );
    }
    if ((from.planType === "hsa") !== (to.planType === "hsa")) {
      throw new ValidationError("An HSA can only be rolled over to another HSA.");
    }
    let transaction: Transaction;
    if (input.cash !== undefined) {
      const fromCash = await cashOf(tx, from.account);
      const toCash = await cashOf(tx, to.account);
      transaction = await postTransaction(tx.ledger, {
        date: input.date,
        memo: input.memo ?? `Rollover from ${from.account.name} to ${to.account.name}`,
        splits: [
          { account_id: fromCash.id, amount_cents: -input.cash.amountCents },
          { account_id: toCash.id, amount_cents: input.cash.amountCents },
        ],
      });
    } else if (input.inKind !== undefined) {
      const holding = await tx.ledger.getAccount(input.inKind.holdingAccountId);
      if (holding === null || holding.parent_id !== from.account.id) {
        throw new ValidationError(`The holding must be inside ${from.account.name}.`);
      }
      transaction = await transferInKind(tx, {
        date: input.date,
        memo: input.memo ?? `Rollover from ${from.account.name} to ${to.account.name}`,
        fromHoldingAccountId: holding.id,
        toBrokerageId: to.account.id,
        quantity: input.inKind.quantity,
        lots: input.inKind.lots,
      });
    } else {
      throw new ValidationError("Choose either a cash rollover or an in-kind rollover.");
    }
    const distributionTag = await tx.retirementTags.addDistribution({
      transaction_id: transaction.id,
      account_id: from.account.id,
      kind: "rollover",
      tax_year: taxYear,
    });
    const contributionTag = await tx.retirementTags.addContribution({
      transaction_id: transaction.id,
      account_id: to.account.id,
      kind: "rollover_in",
      tax_year: taxYear,
    });
    return { transaction, distributionTag, contributionTag, warnings: [] };
  });
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

export interface DistributionSummaryRow {
  accountId: number;
  accountName: string;
  kind: DistributionKind;
  totalCents: number;
  tags: TaggedAmount<DistributionKind>[];
}

/** Withdrawals of a tax year per account and kind. */
export async function distributionSummary(
  repos: Repositories,
  taxYear: number,
): Promise<DistributionSummaryRow[]> {
  const tags = await repos.retirementTags.listDistributions({ taxYear });
  const names = new Map((await repos.ledger.listAccounts()).map((a) => [a.id, a.name]));
  const rows = new Map<string, { row: DistributionSummaryRow; sum: bigint }>();
  for (const tag of tags) {
    const key = `${tag.account_id}:${tag.kind}`;
    let entry = rows.get(key);
    if (entry === undefined) {
      entry = {
        row: {
          accountId: tag.account_id,
          accountName: names.get(tag.account_id) ?? "",
          kind: tag.kind,
          totalCents: 0,
          tags: [],
        },
        sum: 0n,
      };
      rows.set(key, entry);
    }
    entry.sum += BigInt(tag.amount_cents);
    entry.row.tags.push(tag);
  }
  return [...rows.values()].map(({ row, sum }) => ({
    ...row,
    totalCents: toNumber(sum, "The withdrawal total"),
  }));
}

/** Untagged activity of a retirement account for a tax year (income, gains and fees left out). */
export async function untaggedActivity(
  repos: Repositories,
  accountId: number,
  taxYear: number,
): Promise<UntaggedActivity[]> {
  const exclude: number[] = [];
  for (const path of Object.values(INVESTMENT_INCOME_PATHS)) {
    const a = await pathAccount(repos, "root_income", path, false);
    if (a !== null) exclude.push(a.id);
  }
  const fees = await pathAccount(repos, "root_expense", INVESTMENT_FEES_PATH, false);
  if (fees !== null) exclude.push(fees.id);
  return repos.retirementTags.listUntagged(accountId, {
    from: `${taxYear}-01-01`,
    to: contributionDeadline(taxYear),
    excludeAccountIds: exclude,
  });
}

export interface RetirementAccountValue {
  account: LedgerAccount;
  details: InvestmentAccount;
  planType: RetirementType | null;
  cashCents: number;
  holdingsValueCents: number;
  /** Holdings with units but no price, left out of the value. */
  unpricedHoldings: number;
  valueCents: number;
}

async function valuesOf(repos: Repositories, asOf: string): Promise<RetirementAccountValue[]> {
  const investments = await investmentAccountsOf(repos, false);
  const accounts = await repos.ledger.listAccounts();
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const rootOf = new Map<number, number>();
  const investmentIds = new Set(investments.map((i) => i.account.id));
  for (const a of accounts) {
    if (a.commodity_id !== undefined && a.commodity_id !== null) continue;
    let walk: LedgerAccount | undefined = a;
    while (walk !== undefined) {
      if (investmentIds.has(walk.id)) {
        rootOf.set(a.id, walk.id);
        break;
      }
      walk = walk.parent_id === null ? undefined : byId.get(walk.parent_id);
    }
  }
  const cash = new Map<number, bigint>();
  for (const b of await repos.ledger.sumSplitsByAccount(asOf)) {
    const root = rootOf.get(b.account_id);
    if (root !== undefined) cash.set(root, (cash.get(root) ?? 0n) + BigInt(b.balance_cents));
  }
  const out: RetirementAccountValue[] = [];
  for (const { account, details } of investments) {
    let priced = 0n;
    let unpriced = 0;
    for (const h of await holdings(repos, { accountId: account.id, asOf })) {
      if (h.marketValueCents !== null) priced += BigInt(h.marketValueCents);
      else if (h.quantity > 0) unpriced += 1;
    }
    const cashValue = cash.get(account.id) ?? 0n;
    out.push({
      account,
      details,
      planType: planTypeOf(details),
      cashCents: toNumber(cashValue, "The cash balance"),
      holdingsValueCents: toNumber(priced, "The holdings value"),
      unpricedHoldings: unpriced,
      valueCents: toNumber(cashValue + priced, "The account value"),
    });
  }
  return out;
}

/** Every non-archived account with a plan type, with its value on `asOf` (Q&A row P12). */
export async function listRetirementAccounts(
  repos: Repositories,
  asOf: string,
): Promise<RetirementAccountValue[]> {
  return (await valuesOf(repos, asOf)).filter((v) => v.planType !== null);
}

export interface TaxTreatmentTotals {
  taxable: number;
  tax_deferred: number;
  tax_free: number;
  unpricedHoldings: Record<InvestmentTaxTreatment, number>;
  accountCount: Record<InvestmentTaxTreatment, number>;
}

/** Value of every non-archived investment account, by tax treatment. */
export async function taxTreatmentTotals(
  repos: Repositories,
  asOf: string,
): Promise<TaxTreatmentTotals> {
  const sums: Record<InvestmentTaxTreatment, bigint> = {
    taxable: 0n,
    tax_deferred: 0n,
    tax_free: 0n,
  };
  const unpriced: Record<InvestmentTaxTreatment, number> = {
    taxable: 0,
    tax_deferred: 0,
    tax_free: 0,
  };
  const count: Record<InvestmentTaxTreatment, number> = {
    taxable: 0,
    tax_deferred: 0,
    tax_free: 0,
  };
  for (const v of await valuesOf(repos, asOf)) {
    const t = v.details.tax_treatment;
    sums[t] += BigInt(v.valueCents);
    unpriced[t] += v.unpricedHoldings;
    count[t] += 1;
  }
  return {
    taxable: toNumber(sums.taxable, "The taxable total"),
    tax_deferred: toNumber(sums.tax_deferred, "The tax-deferred total"),
    tax_free: toNumber(sums.tax_free, "The tax-free total"),
    unpricedHoldings: unpriced,
    accountCount: count,
  };
}

export interface AfterTaxEstimate {
  rateBp: number;
  taxable: number;
  taxDeferredBefore: number;
  taxDeferredAfter: number;
  taxFree: number;
  total: number;
  /** Always true: this is an estimate at an assumed rate, not tax advice. */
  isEstimate: true;
}

/** Tax-deferred balances x (1 - rate); taxable and tax-free stay at value (Q&A row P9). */
export function afterTaxEstimate(
  totals: Pick<TaxTreatmentTotals, "taxable" | "tax_deferred" | "tax_free">,
  rateBp: number,
): AfterTaxEstimate {
  if (!Number.isInteger(rateBp) || rateBp < 0 || rateBp > 10_000) {
    throw new ValidationError("The assumed tax rate must be between 0% and 100%.");
  }
  const after = divRoundHalfAway(BigInt(totals.tax_deferred) * BigInt(10_000 - rateBp), 10_000n);
  const total = BigInt(totals.taxable) + after + BigInt(totals.tax_free);
  return {
    rateBp,
    taxable: totals.taxable,
    taxDeferredBefore: totals.tax_deferred,
    taxDeferredAfter: toNumber(after, "The after-tax amount"),
    taxFree: totals.tax_free,
    total: toNumber(total, "The total"),
    isEstimate: true,
  };
}
