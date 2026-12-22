/** Loads match suggestions and transaction details for the Bills UI; data access via core repos only. */
import {
  statementNameKey,
  suggestBillMatches,
  type BillForMatch,
  type BillMatchSuggestion,
  type BillTxnCandidate,
  type Repositories,
} from "../../core";
import { todayIso } from "./bill-ui-helpers";

export interface SuggestionRowData {
  bill: BillForMatch;
  suggestion: BillMatchSuggestion;
  candidate: BillTxnCandidate | null;
  account: string;
}

function shiftDays(iso: string, days: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + days));
  return date.toISOString().slice(0, 10);
}

/** Date window that covers every given bill's dates plus slack on both sides. */
export function matchWindow(bills: readonly BillForMatch[]): { from: string; to: string } {
  const dates = bills
    .flatMap((b) => [
      b.due_date,
      b.statement_date,
      b.payment_date ?? null,
      // A bill with only its month still needs that month (and the next) in the window.
      b.period ? `${b.period}-01` : null,
    ])
    .filter((d): d is string => d !== null && d !== "")
    .sort();
  if (dates.length === 0) {
    const today = todayIso();
    return { from: shiftDays(today, -120), to: shiftDays(today, 30) };
  }
  return { from: shiftDays(dates[0], -40), to: shiftDays(dates[dates.length - 1], 60) };
}

/** Account names of the asset/liability side of each transaction. */
export async function accountNamesFor(
  repos: Pick<Repositories, "ledger">,
  transactionIds: readonly number[],
): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  if (transactionIds.length === 0) return out;
  const accounts = new Map((await repos.ledger.listAccounts()).map((a) => [a.id, a]));
  for (const id of transactionIds) {
    const txn = await repos.ledger.getTransaction(id);
    if (txn === null) continue;
    const names = txn.splits
      .map((s) => accounts.get(s.account_id))
      .filter((a) => a !== undefined && (a.type === "ASSET" || a.type === "LIABILITY"))
      .map((a) => a!.name);
    out.set(id, names.join(", "));
  }
  return out;
}

/** Suggestions for the given bill ids (all unpaid bills when omitted), high confidence first. */
export async function loadSuggestionRows(
  repos: Repositories,
  billIds?: readonly number[],
): Promise<SuggestionRowData[]> {
  const all = await repos.bills.listBillsForMatching();
  const bills = billIds === undefined ? all : all.filter((b) => billIds.includes(b.bill_id));
  if (bills.length === 0) return [];
  const [candidates, ignores, links] = await Promise.all([
    repos.bills.listCandidateTransactions(matchWindow(bills)),
    repos.bills.listIgnores(),
    repos.bills.listLinks(),
  ]);
  const results = suggestBillMatches(bills, candidates, ignores, links);
  const byTxn = new Map(candidates.map((c) => [c.transaction_id, c]));
  const billById = new Map(bills.map((b) => [b.bill_id, b]));
  const flat = results.flatMap((r) => r.suggestions);
  const accounts = await accountNamesFor(
    repos,
    flat.map((s) => s.transaction_id),
  );
  const rows = flat.map((suggestion) => ({
    bill: billById.get(suggestion.bill_id)!,
    suggestion,
    candidate: byTxn.get(suggestion.transaction_id) ?? null,
    account: accounts.get(suggestion.transaction_id) ?? "",
  }));
  return rows.sort(
    (a, b) =>
      Number(b.suggestion.confidence === "high") - Number(a.suggestion.confidence === "high"),
  );
}

export interface ManualCandidate {
  transaction_id: number;
  date: string;
  account: string;
  payee_id: number | null;
  payee: string;
  memo: string;
  amount_cents: number;
}

/** Date ranges the manual picker offers. */
export type ManualRange = "bill" | "3m" | "12m" | "custom";

function monthBounds(period: string): { first: string; last: string } {
  const [y, m] = period.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  return { first: `${period}-01`, last };
}

/**
 * The window of a preset around a bill: its dates when set, else its month. "bill" is the
 * month (or statement-to-due span) with a little slack; "3m" and "12m" reach further back.
 */
export function manualWindow(
  bill: { period: string; due_date: string | null; statement_date: string | null },
  range: Exclude<ManualRange, "custom">,
): { from: string; to: string } {
  const month = monthBounds(bill.period);
  const start = bill.statement_date ?? bill.due_date ?? month.first;
  const end = bill.due_date ?? bill.statement_date ?? month.last;
  const lo = start < end ? start : end;
  const hi = start < end ? end : start;
  if (range === "bill") return { from: shiftDays(lo, -10), to: shiftDays(hi, 20) };
  if (range === "3m") return { from: shiftDays(lo, -60), to: shiftDays(hi, 30) };
  return { from: shiftDays(lo, -365), to: shiftDays(hi, 30) };
}

const plain = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/** True when the row is (probably) a payment to the bill's payee. */
export function isBillPayee(
  row: ManualCandidate,
  bill: { payee_id: number; payee_name: string },
): boolean {
  if (row.payee_id !== null && row.payee_id === bill.payee_id) return true;
  const key = statementNameKey(bill.payee_name);
  if (key !== null && row.payee !== "" && statementNameKey(row.payee) === key) return true;
  // A transaction with no payee yet: its memo may still name the payee.
  const name = plain(bill.payee_name);
  return row.payee_id === null && name !== "" && plain(row.memo).includes(name);
}

/**
 * The rows to show: the bill's payee only (unless `allPayees`), then the search text over
 * payee, memo, account and amount. An amount equal to the bill's amount due comes first,
 * then by date nearest the bill.
 */
export function filterManualCandidates(
  rows: readonly ManualCandidate[],
  bill: { payee_id: number; payee_name: string; amount_due_cents: number | null; anchor: string },
  opts: { allPayees: boolean; search: string },
): ManualCandidate[] {
  const words = plain(opts.search).split(" ").filter(Boolean);
  const anchorDay = Date.parse(`${bill.anchor}T00:00:00Z`);
  const distance = (r: ManualCandidate): number =>
    Math.abs(Date.parse(`${r.date}T00:00:00Z`) - anchorDay);
  return rows
    .filter((r) => opts.allPayees || isBillPayee(r, bill))
    .filter((r) => {
      if (words.length === 0) return true;
      const amount = (r.amount_cents / 100).toFixed(2);
      const text = `${plain(r.payee)} ${plain(r.memo)} ${plain(r.account)} ${amount} ${r.date}`;
      return words.every((w) => text.includes(w));
    })
    .sort(
      (a, b) =>
        Number(b.amount_cents === bill.amount_due_cents) -
          Number(a.amount_cents === bill.amount_due_cents) ||
        distance(a) - distance(b) ||
        a.transaction_id - b.transaction_id,
    );
}

/**
 * Outflows from asset and liability accounts in a window (card and loan bills paid by transfer
 * have no expense split, so the matcher's candidate query would miss them), not yet linked.
 */
export async function loadManualCandidates(
  repos: Repositories,
  from: string,
  to: string,
): Promise<ManualCandidate[]> {
  const [accounts, payees, links] = await Promise.all([
    repos.ledger.listAccounts(),
    repos.payees.list({ includeArchived: true }),
    repos.bills.listLinks(),
  ]);
  const payeeName = new Map(payees.map((p) => [p.id, p.name]));
  const linked = new Set(links.map((l) => l.transaction_id));
  const out = new Map<number, ManualCandidate>();
  for (const account of accounts) {
    if (account.placeholder || (account.type !== "ASSET" && account.type !== "LIABILITY")) continue;
    const splits = await repos.ledger.listSplitsForAccount(account.id, { from, to });
    for (const s of splits) {
      if (s.amount_cents >= 0 || linked.has(s.transaction_id) || out.has(s.transaction_id))
        continue;
      out.set(s.transaction_id, {
        transaction_id: s.transaction_id,
        date: s.date,
        account: account.name,
        payee_id: s.payee_id,
        payee: s.payee_id === null ? "" : (payeeName.get(s.payee_id) ?? ""),
        memo: s.transaction_memo ?? s.split_memo ?? "",
        amount_cents: -s.amount_cents,
      });
    }
  }
  return [...out.values()].sort((a, b) => a.date.localeCompare(b.date));
}
