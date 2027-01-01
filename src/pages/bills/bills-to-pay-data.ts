/**
 * What "Bills to pay" lists: statement bills (Bills Grid files) that are overdue or due in the
 * next 14 days, plus this month's recurring bills with no payment yet (the same ones
 * the Dashboard counts), and next month's recurring bills due inside the window. Data comes through core functions only; money is integer cents.
 */
import { useEffect, useState } from "react";
import {
  formatLocalIsoDate,
  getRecurringDashboardMonth,
  type DueBill,
  type RecurringDashboardItem,
  type Repositories,
} from "../../core";

export const DUE_SOON_DAYS = 14;

/** True when the desktop `invoke` bridge is missing (plain browser or a test without the backend). */
export function invokeUnavailable(e: unknown): boolean {
  const message = e instanceof Error ? e.message : String(e);
  return /__TAURI|reading 'invoke'|invoke is not|not running in tauri|transformCallback/i.test(
    message,
  );
}

/**
 * The repositories as a page may get them: a module or a test can leave some out. Widening to
 * `Partial` is type-safe, so no cast is needed and each use checks for the repository first.
 */
export function optionalRepos(repos: Repositories): Partial<Repositories> {
  return repos;
}
/** Same amount tolerance the Dashboard starts with ($5.00) when matching a payment. */
export const RECURRING_TOLERANCE_CENTS = 500;

interface ItemBase {
  /** Unique within the list. */
  key: string;
  payee_id: number;
  payee_name: string;
  /** "YYYY-MM" of the bill. */
  period: string;
  due_date: string;
  overdue: boolean;
  /** What is left to pay, or null when the amount is not known. */
  left_cents: number | null;
  /** Part of the amount is already paid. */
  partly_paid: boolean;
}

/** A statement bill stored on the Bills Grid. */
export interface StatementToPay extends ItemBase {
  kind: "statement";
  bill: DueBill;
}

/** A recurring bill (payee, due day, expected amount) with no matching payment this month. */
export interface RecurringToPay extends ItemBase {
  kind: "recurring";
  recurring: RecurringDashboardItem;
}

export type ToPayItem = StatementToPay | RecurringToPay;

export interface BillsToPayData {
  today: string;
  overdue: ToPayItem[];
  soon: ToPayItem[];
}

function statementItem(bill: DueBill): StatementToPay {
  return {
    kind: "statement",
    key: `s-${bill.bill_id}`,
    payee_id: bill.payee_id,
    payee_name: bill.payee_name,
    period: bill.period,
    due_date: bill.due_date,
    overdue: bill.status === "overdue",
    left_cents: bill.amount_due_cents === null ? null : bill.amount_due_cents - bill.paid_cents,
    partly_paid: bill.paid_cents > 0,
    bill,
  };
}

function recurringItem(item: RecurringDashboardItem): RecurringToPay {
  return {
    kind: "recurring",
    key: `r-${item.recurring_bill_id}-${item.due_date.slice(0, 7)}`,
    payee_id: item.payee_id,
    payee_name: item.payee_name,
    period: item.due_date.slice(0, 7),
    due_date: item.due_date,
    overdue: item.status === "overdue",
    left_cents: item.expected_amount_cents,
    partly_paid: false,
    recurring: item,
  };
}

const byDueDate = (a: ToPayItem, b: ToPayItem) =>
  a.due_date.localeCompare(b.due_date) || a.payee_name.localeCompare(b.payee_name);

/** Load the list for `today` (ISO date). A source that fails or is missing is left out. */
export async function loadBillsToPay(repos: Repositories, today: string): Promise<BillsToPayData> {
  const [y, m, d] = today.split("-").map(Number);
  const until = formatLocalIsoDate(new Date(y, m - 1, d + DUE_SOON_DAYS));
  const billsRepo = optionalRepos(repos).bills;
  const hasRecurring = Boolean(optionalRepos(repos).recurringBills);

  // Next month's bills due inside the window, so an early payer can record them from the tile.
  const next = new Date(y, m, 1);
  const monthOptions = (year: number, monthNo: number) => ({
    year,
    month: monthNo,
    toleranceCents: RECURRING_TOLERANCE_CENTS,
    asOfDate: today,
  });

  const [statementOverdue, statementSoon, month, nextMonth] = await Promise.all([
    billsRepo ? billsRepo.listOverdue(today).catch(() => []) : Promise.resolve([]),
    billsRepo ? billsRepo.listDue(today, until).catch(() => []) : Promise.resolve([]),
    hasRecurring
      ? getRecurringDashboardMonth(repos, monthOptions(y, m)).catch(() => null)
      : Promise.resolve(null),
    hasRecurring
      ? getRecurringDashboardMonth(
          repos,
          monthOptions(next.getFullYear(), next.getMonth() + 1),
        ).catch(() => null)
      : Promise.resolve(null),
  ]);

  const overdue: ToPayItem[] = statementOverdue.map(statementItem);
  const soon: ToPayItem[] = statementSoon.map(statementItem);
  // A recurring bill whose month already has a statement bill is that bill: list it once.
  const hasStatement = new Set([...overdue, ...soon].map((i) => `${i.payee_id}|${i.period}`));
  for (const item of month?.overdue ?? []) {
    const r = recurringItem(item);
    if (!hasStatement.has(`${r.payee_id}|${r.period}`)) overdue.push(r);
  }
  for (const item of [...(month?.due ?? []), ...(nextMonth?.due ?? [])]) {
    const r = recurringItem(item);
    if (r.due_date <= until && !hasStatement.has(`${r.payee_id}|${r.period}`)) soon.push(r);
  }
  overdue.sort(byDueDate);
  soon.sort(byDueDate);
  return { today, overdue, soon };
}

/**
 * Unpaid recurring bills (due or overdue) of `year`, one month at a time through the same core
 * source as the Dashboard's recurring card. Each month uses the Dashboard's own cut-off (a past
 * month as of its last day, a future month as of its first), so a past month shows what the
 * Dashboard shows for it. An earlier year returns nothing: no bill there can still be "due".
 * A month that fails to load is left out.
 */
export async function loadRecurringForYear(
  repos: Repositories,
  year: number,
  today: string,
): Promise<RecurringToPay[]> {
  if (!optionalRepos(repos).recurringBills) return [];
  if (year < Number(today.slice(0, 4))) return [];
  const months = await Promise.all(
    Array.from({ length: 12 }, (_, i) =>
      getRecurringDashboardMonth(repos, {
        year,
        month: i + 1,
        toleranceCents: RECURRING_TOLERANCE_CENTS,
      }).catch(() => null),
    ),
  );
  return months
    .flatMap((m) => [...(m?.overdue ?? []), ...(m?.due ?? [])])
    .map(recurringItem)
    .sort(byDueDate) as RecurringToPay[];
}

/** The list, loaded again whenever `refreshKey` changes; null until loaded. */
export function useBillsToPay(repos: Repositories, refreshKey = 0): BillsToPayData | null {
  const [today] = useState(() => formatLocalIsoDate(new Date()));
  const [data, setData] = useState<BillsToPayData | null>(null);
  useEffect(() => {
    let cancelled = false;
    void loadBillsToPay(repos, today)
      .then((next) => {
        if (!cancelled) setData(next);
      })
      .catch(() => {
        // An extra: a failure never blocks the page it sits on.
        if (!cancelled) setData(null);
      });
    return () => {
      cancelled = true;
    };
  }, [repos, today, refreshKey]);
  return data;
}
