/** Loads match suggestions and transaction details for the Bills UI; data access via core repos only. */
import {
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
  payee: string;
  amount_cents: number;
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
        payee: s.payee_id === null ? "" : (payeeName.get(s.payee_id) ?? ""),
        amount_cents: -s.amount_cents,
      });
    }
  }
  return [...out.values()].sort((a, b) => a.date.localeCompare(b.date));
}
