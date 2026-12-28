import type { BillFrequency, RecurringBill } from "./entities";
import type { Repositories } from "./index";
import { localToday } from "./local-date";

export interface RecurringDashboardOptions {
  year: number;
  month: number;
  toleranceCents: number;
  /** Defaults to the end of the selected month. */
  asOfDate?: string;
}

export type RecurringBillStatus = "due" | "paid" | "overdue";

export interface RecurringDashboardItem {
  recurring_bill_id: number;
  payee_id: number;
  payee_name: string;
  frequency: BillFrequency;
  due_date: string;
  expected_amount_cents: number | null;
  matched_payment_id: number | null;
  matched_amount_cents: number | null;
  amount_delta_cents: number | null;
  /** True when the paid amount differs from the expected one by more than the tolerance. */
  amount_differs: boolean;
  status: RecurringBillStatus;
}

export interface RecurringDashboardMonth {
  year: number;
  month: number;
  as_of_date: string;
  tolerance_cents: number;
  month_to_date_spent_cents: number;
  due: RecurringDashboardItem[];
  paid: RecurringDashboardItem[];
  overdue: RecurringDashboardItem[];
  warnings: string[];
}

export interface RecurringBillSuggestion {
  payee_id: number;
  payee_name: string;
  frequency: BillFrequency;
  expected_amount_cents: number | null;
  due_day: number;
  anchor_month: number;
  anchor_phase: number;
  sample_payment_count: number;
  last_payment_date: string;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function clampDueDay(year: number, month: number, dueDay: number): number {
  return Math.min(dueDay, daysInMonth(year, month));
}

function monthWindow(year: number, month: number): { from: string; to: string } {
  return {
    from: `${year}-${pad2(month)}-01`,
    to: `${year}-${pad2(month)}-${pad2(daysInMonth(year, month))}`,
  };
}

/**
 * The date a bill counts as overdue after: today in the current month (a bill due later this
 * month is still due, not overdue), the month's last day for a past month, and its first day
 * for a future month (nothing is overdue yet).
 */
export function getDefaultAsOfDate(
  year: number,
  month: number,
  today: string = localToday(),
): string {
  const window = monthWindow(year, month);
  if (today > window.to) return window.to;
  if (today < window.from) return window.from;
  return today;
}

function normalizeMonthToPhase(month: number): number {
  return ((month - 1) % 3) + 1;
}

function billIsDueThisMonth(bill: RecurringBill, month: number): boolean {
  if (bill.frequency === "monthly") return true;
  if (bill.frequency === "quarterly") {
    return normalizeMonthToPhase(month) === bill.anchor_phase;
  }
  return month === bill.anchor_month;
}

function toMonthIndex(isoDate: string): number {
  const year = Number.parseInt(isoDate.slice(0, 4), 10);
  const month = Number.parseInt(isoDate.slice(5, 7), 10);
  return year * 12 + (month - 1);
}

function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) {
    return Math.round((sorted[mid - 1] + sorted[mid]) / 2);
  }
  return sorted[mid];
}

function classifyFrequency(monthIndices: number[]): BillFrequency | null {
  if (monthIndices.length < 2) return null;
  const sorted = [...monthIndices].sort((left, right) => left - right);
  const gaps: number[] = [];
  for (let index = 1; index < sorted.length; index += 1) {
    gaps.push(sorted[index] - sorted[index - 1]);
  }

  const ratio = (targetGap: number): number => {
    const matches = gaps.filter((gap) => gap === targetGap).length;
    return matches / gaps.length;
  };

  const monthlyScore = ratio(1);
  const quarterlyScore = ratio(3);
  const annualScore = ratio(12);

  if (sorted.length >= 4 && monthlyScore >= 0.7) return "monthly";
  if (sorted.length >= 4 && quarterlyScore >= 0.7) return "quarterly";
  if (sorted.length >= 3 && annualScore >= 0.7) return "annual";
  return null;
}

function suggestionSignature(suggestion: {
  payee_id: number;
  frequency: BillFrequency;
  due_day: number;
  expected_amount_cents: number | null;
  anchor_month: number;
  anchor_phase: number;
}): string {
  return [
    suggestion.payee_id,
    suggestion.frequency,
    suggestion.due_day,
    suggestion.expected_amount_cents === null ? "null" : String(suggestion.expected_amount_cents),
    suggestion.anchor_month,
    suggestion.anchor_phase,
  ].join("|");
}

function legacySuggestionSignature(suggestion: {
  payee_id: number;
  frequency: BillFrequency;
  due_day: number;
  expected_amount_cents: number | null;
}): string {
  return [
    suggestion.payee_id,
    suggestion.frequency,
    suggestion.due_day,
    suggestion.expected_amount_cents === null ? "null" : String(suggestion.expected_amount_cents),
  ].join("|");
}

function mode(values: number[]): number {
  const counts = new Map<number, number>();
  for (const value of values) {
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }

  const sorted = [...counts.entries()].sort((left, right) => {
    if (left[1] !== right[1]) return right[1] - left[1];
    return left[0] - right[0];
  });
  return sorted[0][0];
}

function inferSuggestionAnchors(
  frequency: BillFrequency,
  payments: Array<{ date: string; amount_cents: number }>,
): { anchor_month: number; anchor_phase: number } {
  const months = payments.map((payment) => Number.parseInt(payment.date.slice(5, 7), 10));
  const anchorMonth = mode(months);
  if (frequency === "quarterly") {
    return { anchor_month: anchorMonth, anchor_phase: normalizeMonthToPhase(anchorMonth) };
  }
  if (frequency === "annual") {
    return { anchor_month: anchorMonth, anchor_phase: normalizeMonthToPhase(anchorMonth) };
  }
  return { anchor_month: 1, anchor_phase: 1 };
}

interface PaymentLite {
  id: number;
  amount_cents: number;
  date: string;
}

interface Match {
  id: number;
  amount_cents: number;
}

function byDateThenId(left: PaymentLite, right: PaymentLite): number {
  const dateOrder = left.date.localeCompare(right.date);
  return dateOrder !== 0 ? dateOrder : left.id - right.id;
}

/**
 * Month rule: every bill that is not paid by a link takes at most one unlinked payment of its
 * payee dated in the month, whatever the amount. Candidate pairs are taken greedily, closest to
 * the expected amount first (a bill with no expected amount last), then by payment date, bill
 * id and payment id; each payment and each bill is used once.
 */
function assignByMonthRule(
  bills: RecurringBill[],
  unlinkedByPayee: Map<number, PaymentLite[]>,
): Map<number, Match> {
  const pairs: Array<{ bill: RecurringBill; payment: PaymentLite; delta: number | null }> = [];
  for (const bill of bills) {
    for (const payment of unlinkedByPayee.get(bill.payee_id) ?? []) {
      pairs.push({
        bill,
        payment,
        delta:
          bill.expected_amount_cents === null
            ? null
            : Math.abs(payment.amount_cents - bill.expected_amount_cents),
      });
    }
  }
  pairs.sort((left, right) => {
    if (left.delta !== right.delta) {
      if (left.delta === null) return 1;
      if (right.delta === null) return -1;
      return left.delta - right.delta;
    }
    const dateOrder = left.payment.date.localeCompare(right.payment.date);
    if (dateOrder !== 0) return dateOrder;
    if (left.bill.id !== right.bill.id) return left.bill.id - right.bill.id;
    return left.payment.id - right.payment.id;
  });
  const usedPayments = new Set<number>();
  const result = new Map<number, Match>();
  for (const pair of pairs) {
    if (result.has(pair.bill.id) || usedPayments.has(pair.payment.id)) continue;
    result.set(pair.bill.id, { id: pair.payment.id, amount_cents: pair.payment.amount_cents });
    usedPayments.add(pair.payment.id);
  }
  return result;
}

/** What a recorded payment pays: the recurring bill, its payee and the month (`YYYY-MM`). */
export interface RecurringPaymentTarget {
  recurringBillId: number;
  payeeId: number;
  period: string;
}

/**
 * Remember that a saved payment pays a recurring bill's month. Nothing is linked when the saved
 * payment's payee is no longer the bill's payee. Resolves true when a link was stored, false when
 * it was skipped; rejects when storing fails (the payment itself stays saved).
 */
export async function linkRecurringPayment(
  repos: Repositories,
  transactionId: number,
  target: RecurringPaymentTarget,
): Promise<boolean> {
  const payment = await repos.payments.get(transactionId);
  if (!payment || payment.payee_id !== target.payeeId) return false;
  await repos.recurringBills.linkPayment({
    transaction_id: transactionId,
    recurring_bill_id: target.recurringBillId,
    period: target.period,
  });
  return true;
}

export async function getRecurringDashboardMonth(
  repos: Repositories,
  options: RecurringDashboardOptions,
): Promise<RecurringDashboardMonth> {
  if (!Number.isInteger(options.year)) throw new Error("Year must be an integer.");
  if (!Number.isInteger(options.month) || options.month < 1 || options.month > 12) {
    throw new Error("Month must be an integer from 1 to 12.");
  }
  if (!Number.isInteger(options.toleranceCents) || options.toleranceCents < 0) {
    throw new Error("Amount tolerance must be an integer >= 0 cents.");
  }

  const asOfDate = options.asOfDate ?? getDefaultAsOfDate(options.year, options.month);
  const window = monthWindow(options.year, options.month);

  const period = `${options.year}-${pad2(options.month)}`;
  const [payees, recurringBills, payments, periodLinks] = await Promise.all([
    repos.payees.list({ includeArchived: true }),
    repos.recurringBills.list({ activeOnly: true }),
    repos.payments.list(window),
    repos.recurringBills.listPaymentLinks({ period }),
  ]);
  const billById = new Map(recurringBills.map((bill) => [bill.id, bill] as const));

  // A link counts only while its payment exists and still has the linked bill's payee.
  const windowLinks = await repos.recurringBills.listPaymentLinks({
    transaction_ids: payments.map((payment) => payment.id),
  });
  const paymentCache = new Map(payments.map((payment) => [payment.id, payment] as const));
  // Linked payments outside the window are read in one batch, not one read per link.
  const missingIds = [...windowLinks, ...periodLinks]
    .map((link) => link.transaction_id)
    .filter((id) => !paymentCache.has(id));
  for (const loaded of missingIds.length === 0 ? [] : await repos.payments.getMany(missingIds)) {
    paymentCache.set(loaded.id, loaded);
  }
  const linkedPayments = new Map<number, PaymentLite[]>();
  const validlyLinked = new Set<number>();
  for (const link of [...windowLinks, ...periodLinks]) {
    let linkedBill = billById.get(link.recurring_bill_id);
    if (!linkedBill) {
      linkedBill = (await repos.recurringBills.get(link.recurring_bill_id)) ?? undefined;
      if (linkedBill) billById.set(linkedBill.id, linkedBill);
    }
    const payment = paymentCache.get(link.transaction_id);
    if (!payment) continue;
    if (!linkedBill || payment.payee_id !== linkedBill.payee_id) continue;
    validlyLinked.add(payment.id);
    if (link.period === period) {
      const bucket = linkedPayments.get(link.recurring_bill_id) ?? [];
      if (!bucket.some((entry) => entry.id === payment.id)) {
        bucket.push({ id: payment.id, amount_cents: payment.amount_cents, date: payment.date });
      }
      linkedPayments.set(link.recurring_bill_id, bucket);
    }
  }

  const payeeById = new Map(payees.map((payee) => [payee.id, payee] as const));
  const unlinkedByPayee = new Map<number, PaymentLite[]>();
  let monthToDateSpentCents = 0;

  for (const payment of payments) {
    monthToDateSpentCents += payment.amount_cents;
    if (validlyLinked.has(payment.id)) continue;
    const bucket = unlinkedByPayee.get(payment.payee_id) ?? [];
    bucket.push({ id: payment.id, amount_cents: payment.amount_cents, date: payment.date });
    unlinkedByPayee.set(payment.payee_id, bucket);
  }

  const warnings: string[] = [];
  const due: RecurringDashboardItem[] = [];
  const paid: RecurringDashboardItem[] = [];
  const overdue: RecurringDashboardItem[] = [];

  const dueBills = recurringBills.filter(
    (bill) => billIsDueThisMonth(bill, options.month) && payeeById.has(bill.payee_id),
  );
  const unlinkedBills = dueBills.filter((bill) => !linkedPayments.has(bill.id));
  const monthRule = assignByMonthRule(unlinkedBills, unlinkedByPayee);

  for (const bill of recurringBills) {
    if (!billIsDueThisMonth(bill, options.month)) continue;

    const payee = payeeById.get(bill.payee_id);
    if (!payee) {
      warnings.push(`Recurring bill ${bill.id} references missing payee id ${bill.payee_id}.`);
      continue;
    }

    const dueDay = clampDueDay(options.year, options.month, bill.due_day);
    const dueDate = `${options.year}-${pad2(options.month)}-${pad2(dueDay)}`;
    const linked = [...(linkedPayments.get(bill.id) ?? [])].sort(byDateThenId);
    const matched: Match | null =
      linked.length > 0
        ? {
            id: linked[0].id,
            amount_cents: linked.reduce((sum, entry) => sum + entry.amount_cents, 0),
          }
        : (monthRule.get(bill.id) ?? null);
    const amountDelta =
      matched && bill.expected_amount_cents !== null
        ? matched.amount_cents - bill.expected_amount_cents
        : null;

    const item: RecurringDashboardItem = {
      recurring_bill_id: bill.id,
      payee_id: bill.payee_id,
      payee_name: payee.name,
      frequency: bill.frequency,
      due_date: dueDate,
      expected_amount_cents: bill.expected_amount_cents,
      matched_payment_id: matched?.id ?? null,
      matched_amount_cents: matched?.amount_cents ?? null,
      amount_delta_cents: amountDelta,
      amount_differs: amountDelta !== null && Math.abs(amountDelta) > options.toleranceCents,
      status: "due",
    };

    if (matched) {
      item.status = "paid";
      paid.push(item);
      continue;
    }

    if (dueDate < asOfDate) {
      item.status = "overdue";
      overdue.push(item);
      continue;
    }

    due.push(item);
  }

  const byDueDateThenName = (
    left: RecurringDashboardItem,
    right: RecurringDashboardItem,
  ): number => {
    const dateOrder = left.due_date.localeCompare(right.due_date);
    if (dateOrder !== 0) return dateOrder;
    const nameOrder = left.payee_name.localeCompare(right.payee_name);
    return nameOrder !== 0 ? nameOrder : left.recurring_bill_id - right.recurring_bill_id;
  };

  due.sort(byDueDateThenName);
  paid.sort(byDueDateThenName);
  overdue.sort(byDueDateThenName);

  return {
    year: options.year,
    month: options.month,
    as_of_date: asOfDate,
    tolerance_cents: options.toleranceCents,
    month_to_date_spent_cents: monthToDateSpentCents,
    due,
    paid,
    overdue,
    warnings,
  };
}

export async function getRecurringBillSuggestions(
  repos: Repositories,
  options?: { lookbackMonths?: number; throughDate?: string },
): Promise<RecurringBillSuggestion[]> {
  const lookbackMonths = options?.lookbackMonths ?? 18;
  if (!Number.isInteger(lookbackMonths) || lookbackMonths < 2) {
    throw new Error("lookbackMonths must be an integer >= 2.");
  }

  const throughDate = options?.throughDate ?? localToday();
  const throughYear = Number.parseInt(throughDate.slice(0, 4), 10);
  const throughMonth = Number.parseInt(throughDate.slice(5, 7), 10);
  if (!Number.isInteger(throughYear) || !Number.isInteger(throughMonth)) {
    throw new Error("throughDate must be an ISO date (YYYY-MM-DD).");
  }

  const throughIndex = throughYear * 12 + (throughMonth - 1);
  const fromIndex = throughIndex - (lookbackMonths - 1);
  const fromYear = Math.floor(fromIndex / 12);
  const fromMonth = (fromIndex % 12) + 1;
  const fromDate = `${fromYear}-${pad2(fromMonth)}-01`;

  const [payees, recurringBills, payments, dismissed] = await Promise.all([
    repos.payees.list({ includeArchived: true }),
    repos.recurringBills.list(),
    repos.payments.list({ from: fromDate, to: throughDate }),
    repos.recurringBills.listSuggestionDismissals(),
  ]);

  const payeeById = new Map(payees.map((payee) => [payee.id, payee] as const));
  const payeesWithRecurring = new Set(recurringBills.map((bill) => bill.payee_id));
  const dismissedSignatures = new Set(dismissed.map((entry) => entry.signature));

  const paymentsByPayee = new Map<number, Array<{ date: string; amount_cents: number }>>();
  for (const payment of payments) {
    const bucket = paymentsByPayee.get(payment.payee_id) ?? [];
    bucket.push({ date: payment.date, amount_cents: payment.amount_cents });
    paymentsByPayee.set(payment.payee_id, bucket);
  }

  const suggestions: RecurringBillSuggestion[] = [];
  for (const [payeeId, payeePayments] of paymentsByPayee) {
    if (payeesWithRecurring.has(payeeId)) continue;
    if (payeePayments.length < 3) continue;

    const payee = payeeById.get(payeeId);
    if (!payee || payee.archived) continue;

    const monthIndices = [...new Set(payeePayments.map((payment) => toMonthIndex(payment.date)))];
    const frequency = classifyFrequency(monthIndices);
    if (!frequency) continue;

    const dueDay = median(
      payeePayments.map((payment) => Number.parseInt(payment.date.slice(8, 10), 10)),
    );
    const expectedAmountCents = median(payeePayments.map((payment) => payment.amount_cents));
    const sortedByDate = [...payeePayments].sort((left, right) =>
      left.date.localeCompare(right.date),
    );
    const lastPaymentDate = sortedByDate[sortedByDate.length - 1].date;

    const candidate: RecurringBillSuggestion = {
      payee_id: payeeId,
      payee_name: payee.name,
      frequency,
      expected_amount_cents: expectedAmountCents,
      due_day: dueDay,
      ...inferSuggestionAnchors(frequency, payeePayments),
      sample_payment_count: payeePayments.length,
      last_payment_date: lastPaymentDate,
    };

    const anchoredSignature = suggestionSignature({
      payee_id: candidate.payee_id,
      frequency: candidate.frequency,
      due_day: candidate.due_day,
      expected_amount_cents: candidate.expected_amount_cents,
      anchor_month: candidate.anchor_month,
      anchor_phase: candidate.anchor_phase,
    });
    const legacySignature = legacySuggestionSignature({
      payee_id: candidate.payee_id,
      frequency: candidate.frequency,
      due_day: candidate.due_day,
      expected_amount_cents: candidate.expected_amount_cents,
    });

    if (dismissedSignatures.has(anchoredSignature) || dismissedSignatures.has(legacySignature)) {
      continue;
    }

    suggestions.push(candidate);
  }

  suggestions.sort((left, right) => {
    const payeeOrder = left.payee_name.localeCompare(right.payee_name);
    if (payeeOrder !== 0) return payeeOrder;
    return left.payee_id - right.payee_id;
  });

  return suggestions;
}

export async function dismissRecurringBillSuggestion(
  repos: Repositories,
  suggestion: Pick<
    RecurringBillSuggestion,
    "payee_id" | "frequency" | "due_day" | "expected_amount_cents" | "anchor_month" | "anchor_phase"
  >,
): Promise<void> {
  await repos.recurringBills.dismissSuggestion({
    payee_id: suggestion.payee_id,
    frequency: suggestion.frequency,
    due_day: suggestion.due_day,
    expected_amount_cents: suggestion.expected_amount_cents,
    anchor_month: suggestion.anchor_month,
    anchor_phase: suggestion.anchor_phase,
  });
}
