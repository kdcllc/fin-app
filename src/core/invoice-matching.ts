/** Deposit-to-invoice matching (pure, deterministic). */
import type {
  Customer,
  DepositCandidate,
  MatchOptions,
  MatchSuggestion,
  OpenInvoiceForMatch,
} from "./business-types";
import { diffDaysIso } from "./invoice-math";

const DEFAULT_WINDOW_DAYS = 180;
const DEFAULT_MAX_COMBINATION_SIZE = 4;
const DEFAULT_MAX_CANDIDATES_PER_CUSTOMER = 12;

type Eligible = OpenInvoiceForMatch & { issue_date: string };

function compareInvoices(a: Eligible, b: Eligible): number {
  if (a.issue_date !== b.issue_date) return a.issue_date < b.issue_date ? -1 : 1;
  return a.invoice_id - b.invoice_id;
}

function compareIdLists(a: number[], b: number[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

/** Combinations (size 2..max, from the date-ordered list) whose balances sum to `target`. */
function findCombination(
  candidates: Eligible[],
  target: number,
  maxSize: number,
): Eligible[] | null {
  let best: Eligible[] | null = null;
  const better = (next: Eligible[], current: Eligible[]): boolean => {
    if (next.length !== current.length) return next.length < current.length;
    if (next[0].issue_date !== current[0].issue_date) {
      return next[0].issue_date < current[0].issue_date;
    }
    const ids = (list: Eligible[]) => list.map((i) => i.invoice_id).sort((x, y) => x - y);
    return compareIdLists(ids(next), ids(current)) < 0;
  };
  const walk = (start: number, chosen: Eligible[], remaining: number): void => {
    if (remaining === 0 && chosen.length >= 2) {
      if (best === null || better(chosen, best)) best = [...chosen];
      return;
    }
    if (chosen.length >= maxSize) return;
    for (let i = start; i < candidates.length; i += 1) {
      const balance = candidates[i].balance_cents;
      if (balance > remaining) continue;
      chosen.push(candidates[i]);
      walk(i + 1, chosen, remaining - balance);
      chosen.pop();
    }
  };
  walk(0, [], target);
  return best;
}

function payerMatches(customer: Customer, deposit: DepositCandidate): boolean {
  const needle = customer.payer_match?.trim().toLowerCase();
  if (!needle) return false;
  const haystack = `${deposit.payee_name ?? ""}\n${deposit.memo ?? ""}`.toLowerCase();
  return haystack.includes(needle);
}

/** Defaults: window 180 days, combinations up to 4, 12 candidates per customer. */
export function suggestMatches(
  deposits: DepositCandidate[],
  openInvoices: OpenInvoiceForMatch[],
  customers: Customer[],
  opts?: MatchOptions,
): MatchSuggestion[] {
  const windowDays = opts?.window_days ?? DEFAULT_WINDOW_DAYS;
  const maxSize = opts?.max_combination_size ?? DEFAULT_MAX_COMBINATION_SIZE;
  const maxCandidates = opts?.max_candidates_per_customer ?? DEFAULT_MAX_CANDIDATES_PER_CUSTOMER;

  const used = new Set<number>();
  const result: MatchSuggestion[] = [];
  const ordered = [...deposits].sort(
    (a, b) =>
      (a.date === b.date ? 0 : a.date < b.date ? -1 : 1) || a.transaction_id - b.transaction_id,
  );

  for (const deposit of ordered) {
    if (deposit.ignored || deposit.remaining_cents <= 0) continue;
    const narrowedIds = new Set(customers.filter((c) => payerMatches(c, deposit)).map((c) => c.id));
    const narrowed = narrowedIds.size > 0;

    const eligible = openInvoices
      .filter((inv): inv is Eligible => {
        if (inv.issue_date === null || inv.balance_cents <= 0 || used.has(inv.invoice_id)) {
          return false;
        }
        if (narrowed && !narrowedIds.has(inv.customer_id)) return false;
        const age = diffDaysIso(inv.issue_date, deposit.date);
        return age >= 0 && age <= windowDays;
      })
      .sort(compareInvoices);

    const exact = eligible.find((inv) => inv.balance_cents === deposit.remaining_cents);
    if (exact) {
      used.add(exact.invoice_id);
      result.push({
        transaction_id: deposit.transaction_id,
        allocations: [{ invoice_id: exact.invoice_id, amount_cents: exact.balance_cents }],
        rule: "exact",
        confidence: narrowed ? "high" : "medium",
      });
      continue;
    }

    const byCustomer = new Map<number, Eligible[]>();
    for (const inv of eligible) {
      const list = byCustomer.get(inv.customer_id) ?? [];
      list.push(inv);
      byCustomer.set(inv.customer_id, list);
    }
    let best: Eligible[] | null = null;
    for (const list of byCustomer.values()) {
      const found = findCombination(list.slice(0, maxCandidates), deposit.remaining_cents, maxSize);
      if (found === null) continue;
      if (best === null || compareCombos(found, best) < 0) best = found;
    }
    if (best) {
      for (const inv of best) used.add(inv.invoice_id);
      result.push({
        transaction_id: deposit.transaction_id,
        allocations: best.map((inv) => ({
          invoice_id: inv.invoice_id,
          amount_cents: inv.balance_cents,
        })),
        rule: "combination",
        confidence: "medium",
      });
    }
  }
  return result;
}

/** Cross-customer ordering of per-customer winners: size, oldest date, lowest ids. */
function compareCombos(a: Eligible[], b: Eligible[]): number {
  if (a.length !== b.length) return a.length - b.length;
  if (a[0].issue_date !== b[0].issue_date) return a[0].issue_date < b[0].issue_date ? -1 : 1;
  const ids = (list: Eligible[]) => list.map((i) => i.invoice_id).sort((x, y) => x - y);
  return compareIdLists(ids(a), ids(b));
}
