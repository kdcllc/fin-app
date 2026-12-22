/**
 * Bill-to-transaction matching (pure, deterministic). Two passes as in invoice matching: exact
 * (high-confidence) matches are assigned first, so low-confidence guesses never take a
 * transaction from an exact match. A transaction is suggested to at most one bill; ignored pairs
 * and transactions already linked to a bill are never suggested.
 */
import type {
  BillForMatch,
  BillIgnorePair,
  BillMatchResult,
  BillMatchSuggestion,
  BillTxnCandidate,
} from "./bill-types";
import { statementNameKey } from "./payee-key";

const BEFORE_STATEMENT_DAYS = 5;
const AFTER_DUE_DAYS = 10;
const PAYMENT_DATE_SLACK_DAYS = 5;
/** Without a due date the window ends this long after the statement date. */
const NO_DUE_WINDOW_DAYS = 45;
/** Without a statement date the window starts this long before the due date. */
const NO_STATEMENT_WINDOW_DAYS = 35;
/** Low-confidence guesses must still fall near the window. */
const LOW_SLACK_DAYS = 30;
const LOW_AMOUNT_PERCENT = 10;
const MAX_PER_BILL = 3;
/** A bill with only its month: payments from a few days before it to this long after it. */
const PERIOD_BEFORE_DAYS = 5;
const PERIOD_AFTER_DAYS = 10;

function dayNumber(iso: string | null): number | null {
  const m = iso === null ? null : /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (m === null) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(ms) ? null : Math.round(ms / 86_400_000);
}

/** First and last day numbers of a `YYYY-MM` month. */
function periodDays(period: string | null): { first: number; last: number } | null {
  const m = period === null ? null : /^(\d{4})-(\d{2})$/.exec(period);
  if (m === null) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const first = Math.round(Date.UTC(y, mo - 1, 1) / 86_400_000);
  const last = Math.round(Date.UTC(y, mo, 0) / 86_400_000);
  return { first, last };
}

interface Target {
  amount: number | null;
  /** Inclusive day-number window, or null when no date is known. */
  window: { lo: number; hi: number } | null;
  anchor: number | null;
}

function targetOf(bill: BillForMatch): Target {
  const amount = bill.payment_amount_cents ?? bill.amount_due_cents;
  const pay = dayNumber(bill.payment_date ?? null);
  if (pay !== null) {
    return {
      amount,
      window: { lo: pay - PAYMENT_DATE_SLACK_DAYS, hi: pay + PAYMENT_DATE_SLACK_DAYS },
      anchor: pay,
    };
  }
  const stmt = dayNumber(bill.statement_date);
  const due = dayNumber(bill.due_date);
  if (stmt === null && due === null) {
    const month = periodDays(bill.period ?? null);
    if (month === null) return { amount, window: null, anchor: null };
    return {
      amount,
      window: { lo: month.first - PERIOD_BEFORE_DAYS, hi: month.last + PERIOD_AFTER_DAYS },
      anchor: month.first,
    };
  }
  const lo =
    stmt !== null ? stmt - BEFORE_STATEMENT_DAYS : (due as number) - NO_STATEMENT_WINDOW_DAYS;
  const hi = due !== null ? due + AFTER_DUE_DAYS : (stmt as number) + NO_DUE_WINDOW_DAYS;
  return { amount, window: { lo, hi }, anchor: due ?? stmt };
}

function samePayee(bill: BillForMatch, txn: BillTxnCandidate): boolean {
  if (txn.payee_id !== null && txn.payee_id === bill.payee_id) return true;
  if (txn.payee_name === null) return false;
  const a = statementNameKey(bill.payee_name);
  return a !== null && a === statementNameKey(txn.payee_name);
}

interface Pair {
  billIndex: number;
  bill: BillForMatch;
  txn: BillTxnCandidate;
  confidence: "high" | "low";
  reason: string;
  amountDiff: number;
  dateDistance: number;
  payeeRank: number;
}

function comparePairs(a: Pair, b: Pair): number {
  return (
    a.amountDiff - b.amountDiff ||
    a.payeeRank - b.payeeRank ||
    a.dateDistance - b.dateDistance ||
    a.bill.bill_id - b.bill.bill_id ||
    a.txn.transaction_id - b.txn.transaction_id
  );
}

/** Ranked suggestions per bill (one result per input bill, in input order). */
export function suggestBillMatches(
  bills: readonly BillForMatch[],
  candidateTxns: readonly BillTxnCandidate[],
  ignores: readonly BillIgnorePair[],
  existingLinks: readonly BillIgnorePair[],
): BillMatchResult[] {
  const ignored = new Set(ignores.map((p) => `${p.bill_id}:${p.transaction_id}`));
  const linkedTxns = new Set(existingLinks.map((p) => p.transaction_id));
  const txns = candidateTxns.filter((t) => t.amount_cents > 0 && !linkedTxns.has(t.transaction_id));

  const high: Pair[] = [];
  const low: Pair[] = [];
  bills.forEach((bill, billIndex) => {
    const target = targetOf(bill);
    if (target.amount === null || target.amount <= 0) {
      // No amount to compare (a bill made by hand, before its statement or payment file):
      // the payee's payments inside the bill's dates or month, nearest first, as guesses.
      if (target.window === null) return;
      for (const txn of txns) {
        if (ignored.has(`${bill.bill_id}:${txn.transaction_id}`)) continue;
        if (!samePayee(bill, txn)) continue;
        const day = dayNumber(txn.date);
        if (day === null || day < target.window.lo || day > target.window.hi) continue;
        low.push({
          billIndex,
          bill,
          txn,
          confidence: "low",
          reason: "Same payee, in the bill's dates; the bill has no amount to compare.",
          amountDiff: 0,
          dateDistance: target.anchor === null ? 0 : Math.abs(day - target.anchor),
          payeeRank: 0,
        });
      }
      return;
    }
    for (const txn of txns) {
      if (ignored.has(`${bill.bill_id}:${txn.transaction_id}`)) continue;
      const same = samePayee(bill, txn);
      const exact = txn.amount_cents === target.amount;
      const day = dayNumber(txn.date);
      const inWindow =
        target.window !== null &&
        day !== null &&
        day >= target.window.lo &&
        day <= target.window.hi;
      const nearWindow =
        target.window === null ||
        (day !== null &&
          day >= target.window.lo - LOW_SLACK_DAYS &&
          day <= target.window.hi + LOW_SLACK_DAYS);
      const dateDistance =
        day !== null && target.anchor !== null ? Math.abs(day - target.anchor) : 0;
      const amountDiff = Math.abs(txn.amount_cents - target.amount);
      const base = { billIndex, bill, txn, amountDiff, dateDistance, payeeRank: same ? 0 : 1 };
      if (same && exact && inWindow) {
        high.push({
          ...base,
          confidence: "high",
          reason: "Same payee, exact amount, inside the bill's date window.",
        });
      } else if (nearWindow && same && amountDiff * 100 <= target.amount * LOW_AMOUNT_PERCENT) {
        low.push({
          ...base,
          confidence: "low",
          reason: exact
            ? "Same payee and exact amount, outside the usual date window."
            : "Same payee, amount within 10%.",
        });
      } else if (nearWindow && !same && exact) {
        low.push({
          ...base,
          confidence: "low",
          reason: "Exact amount, but a different payee.",
        });
      }
    }
  });

  const perBill: BillMatchSuggestion[][] = bills.map(() => []);
  const taken = new Set<number>();
  const assign = (pairs: Pair[], skipBillsWithHigh: boolean): void => {
    for (const p of [...pairs].sort(comparePairs)) {
      if (taken.has(p.txn.transaction_id)) continue;
      const list = perBill[p.billIndex];
      if (list.length >= MAX_PER_BILL) continue;
      if (skipBillsWithHigh && list.some((s) => s.confidence === "high")) continue;
      taken.add(p.txn.transaction_id);
      list.push({
        bill_id: p.bill.bill_id,
        transaction_id: p.txn.transaction_id,
        confidence: p.confidence,
        reason: p.reason,
        amount_cents: p.txn.amount_cents,
      });
    }
  };
  assign(high, false);
  assign(low, true);

  return bills.map((bill, i) => ({ bill_id: bill.bill_id, suggestions: perBill[i] }));
}
