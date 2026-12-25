/**
 * Dashboard figures for one month: cash on hand, credit cards owed, income and spending so far
 * compared with the same days of the previous month, and the top spending categories.
 * Reads through `LedgerRepo` only (no SQL); all money is integer cents.
 */
import type { AccountType, LedgerAccount } from "./entities";
import { naturalBalance } from "./ledger";
import { localToday } from "./local-date";
import { monthWindow } from "./payment-query";
import type { LedgerRepo } from "./repositories/ledger";

export interface DashboardOverviewOptions {
  year: number;
  month: number;
  /** ISO date; default today (local). Decides how much of the current month counts. */
  today?: string;
}

export interface DashboardCategoryTotal {
  account_id: number;
  name: string;
  /** Spent in the period, natural sign (refunds lower it). */
  cents: number;
}

export interface DashboardOverview {
  /** First and last day counted in the month (`to` is today for the current month). */
  period: { from: string; to: string };
  /** The same days of the previous month, for the comparison. */
  compare: { from: string; to: string };
  /** Bank, cash and savings accounts on `period.to`. */
  cash: { cents: number; accounts: number };
  /** Credit card balances owed on `period.to` (positive = owed). */
  cards: { cents: number; accounts: number };
  income: { cents: number; compare_cents: number };
  spending: { cents: number; compare_cents: number };
  /** Up to five expense categories with the most spent in the period, largest first. */
  top_categories: DashboardCategoryTotal[];
}

/** Whole-percent change from `before` to `now` (cents); null when there is nothing to compare with. */
export function percentChange(now: number, before: number): number | null {
  if (before <= 0) return null;
  return Math.round(((now - before) * 100) / before);
}

const CASH_SUBTYPES = new Set(["bank", "cash", "savings"]);
const TOP_CATEGORIES = 5;

function dayBefore(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d - 1));
  return date.toISOString().slice(0, 10);
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** The counted part of the month and the matching days of the month before. */
export function overviewPeriods(
  year: number,
  month: number,
  today: string,
): { period: { from: string; to: string }; compare: { from: string; to: string } } {
  const window = monthWindow(year, month);
  const to = today >= window.from && today <= window.to ? today : window.to;
  const prevYear = month === 1 ? year - 1 : year;
  const prevMonth = month === 1 ? 12 : month - 1;
  const prev = monthWindow(prevYear, prevMonth);
  // Same day number, clamped to the shorter month (March 31 compares with February 28).
  const day = Math.min(Number(to.slice(8, 10)), Number(prev.to.slice(8, 10)));
  const compareTo = to === window.to ? prev.to : `${prev.to.slice(0, 8)}${pad2(day)}`;
  return { period: { from: window.from, to }, compare: { from: prev.from, to: compareTo } };
}

async function balancesOn(ledger: LedgerRepo, asOf: string): Promise<Map<number, number>> {
  const rows = await ledger.sumSplitsByAccount(asOf);
  return new Map(rows.map((r) => [r.account_id, r.balance_cents]));
}

/** Natural-sign change of each account over [from, to]. */
function changes(
  end: Map<number, number>,
  start: Map<number, number>,
  accounts: readonly LedgerAccount[],
): Map<number, number> {
  const out = new Map<number, number>();
  for (const a of accounts) {
    const delta = (end.get(a.id) ?? 0) - (start.get(a.id) ?? 0);
    if (delta !== 0) out.set(a.id, naturalBalance(a.type, delta));
  }
  return out;
}

function totalOf(
  change: Map<number, number>,
  accounts: readonly LedgerAccount[],
  type: AccountType,
): number {
  let sum = 0;
  for (const a of accounts) if (a.type === type) sum += change.get(a.id) ?? 0;
  return sum;
}

export async function getDashboardOverview(
  ledger: LedgerRepo,
  { year, month, today = localToday() }: DashboardOverviewOptions,
): Promise<DashboardOverview> {
  const { period, compare } = overviewPeriods(year, month, today);
  const [accounts, end, start, compareEnd, compareStart] = await Promise.all([
    ledger.listAccounts(),
    balancesOn(ledger, period.to),
    balancesOn(ledger, dayBefore(period.from)),
    balancesOn(ledger, compare.to),
    balancesOn(ledger, dayBefore(compare.from)),
  ]);

  let cashCents = 0;
  let cashAccounts = 0;
  let cardCents = 0;
  let cardAccounts = 0;
  for (const a of accounts) {
    if (a.archived || a.placeholder) continue;
    const balance = naturalBalance(a.type, end.get(a.id) ?? 0);
    if (a.type === "ASSET" && a.subtype !== null && CASH_SUBTYPES.has(a.subtype)) {
      cashCents += balance;
      cashAccounts += 1;
    } else if (a.type === "LIABILITY" && a.subtype === "credit_card") {
      cardCents += balance;
      cardAccounts += 1;
    }
  }

  const now = changes(end, start, accounts);
  const before = changes(compareEnd, compareStart, accounts);
  const topCategories = accounts
    .filter((a) => a.type === "EXPENSE" && (now.get(a.id) ?? 0) > 0)
    .map((a) => ({ account_id: a.id, name: a.name, cents: now.get(a.id) ?? 0 }))
    .sort((a, b) => b.cents - a.cents || a.name.localeCompare(b.name))
    .slice(0, TOP_CATEGORIES);

  return {
    period,
    compare,
    cash: { cents: cashCents, accounts: cashAccounts },
    cards: { cents: cardCents, accounts: cardAccounts },
    income: {
      cents: totalOf(now, accounts, "INCOME"),
      compare_cents: totalOf(before, accounts, "INCOME"),
    },
    spending: {
      cents: totalOf(now, accounts, "EXPENSE"),
      compare_cents: totalOf(before, accounts, "EXPENSE"),
    },
    top_categories: topCategories,
  };
}
