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
const DEFAULT_MAX_COMBINATION_SIZE = 8;
const DEFAULT_MAX_CANDIDATES_PER_CUSTOMER = 12;
const DEFAULT_MAX_CROSS_CUSTOMER_CANDIDATES = 16;
const DEFAULT_FEE_TOLERANCE_BP = 300;
const DEFAULT_ALLOW_CROSS_CUSTOMER = true;
const BASIS_POINTS = 10000;

/**
 * Most search nodes (subsets tried) one subset search may visit before it stops and keeps the
 * best combination found so far. Each tier searches each of its pools with its own budget, so a
 * tier gets at least this many nodes per deposit; the search order is fixed, so output stays
 * deterministic even when the budget is hit.
 */
const MAX_SEARCH_NODES = 200_000;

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

function sortedIds(list: Eligible[]): number[] {
  return list.map((i) => i.invoice_id).sort((x, y) => x - y);
}

/** Exact-combination ordering: size, oldest first-invoice date, lowest sorted ids. */
function compareCombos(a: Eligible[], b: Eligible[]): number {
  if (a.length !== b.length) return a.length - b.length;
  if (a[0].issue_date !== b[0].issue_date) return a[0].issue_date < b[0].issue_date ? -1 : 1;
  return compareIdLists(sortedIds(a), sortedIds(b));
}

function customerCount(list: Eligible[]): number {
  return new Set(list.map((inv) => inv.customer_id)).size;
}

/**
 * Combinations (size 2..max, from the date-ordered list) whose balances sum to `target`; the best
 * by `compareCombos` among those `accept` allows. Prunes any invoice larger than what is left of
 * the target and stops after `MAX_SEARCH_NODES` nodes.
 */
function findCombination(
  candidates: Eligible[],
  target: number,
  maxSize: number,
  accept: (combo: Eligible[]) => boolean = () => true,
): Eligible[] | null {
  let best: Eligible[] | null = null;
  let nodes = 0;
  const walk = (start: number, chosen: Eligible[], remaining: number): void => {
    nodes += 1;
    if (remaining === 0 && chosen.length >= 2) {
      if (accept(chosen) && (best === null || compareCombos(chosen, best) < 0)) best = [...chosen];
      return;
    }
    if (chosen.length >= maxSize) return;
    for (let i = start; i < candidates.length; i += 1) {
      if (nodes >= MAX_SEARCH_NODES) return;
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

/** A fee-shortfall candidate: its invoices (date-ordered) and how much they exceed the deposit. */
interface ShortfallCombo {
  invoices: Eligible[];
  shortfall: number;
}

/** Fee-shortfall ordering: smallest shortfall, then size, oldest first-invoice date, lowest ids. */
function compareShortfalls(a: ShortfallCombo, b: ShortfallCombo): number {
  if (a.shortfall !== b.shortfall) return a.shortfall - b.shortfall;
  return compareCombos(a.invoices, b.invoices);
}

/**
 * Whether balances summing to `sum` may pay a deposit of `remaining` short by a processing fee:
 * `sum > remaining` and `sum − remaining ≤ floor(sum × bp / 10000)`. Integer-only: for an integer
 * shortfall d, `d ≤ floor(x)` is equivalent to `d ≤ x`, i.e. `d × 10000 ≤ sum × bp`.
 */
function withinFeeTolerance(sum: number, remaining: number, feeToleranceBp: number): boolean {
  const shortfall = sum - remaining;
  return shortfall > 0 && shortfall * BASIS_POINTS <= sum * feeToleranceBp;
}

/** The invoice that absorbs the write-off: largest balance, ties earliest (issue_date, id). */
function writeOffInvoice(invoices: Eligible[]): Eligible {
  return invoices.reduce((best, inv) => (inv.balance_cents > best.balance_cents ? inv : best));
}

/**
 * Combinations (size 1..max, from the date-ordered list) whose balances exceed `remaining` within
 * the fee tolerance; the best by `compareShortfalls` among those `accept` allows. A branch keeps
 * extending while its sum is ≤ `remaining` or its overshoot S − R is within the tolerance (a
 * larger combination may be the only one `accept` allows), and is pruned once S − R exceeds the
 * tolerance: balances are positive, so each added invoice x raises (S − R) × 10000 by x × 10000
 * but S × bp only by x × bp, and with bp < 10000 an overshoot beyond the tolerance stays beyond
 * it (with bp ≥ 10000 every overshoot S − R < S is within it, so nothing is pruned). Stops after
 * `MAX_SEARCH_NODES` nodes, in a fixed order, so output stays deterministic.
 */
function findShortfall(
  candidates: Eligible[],
  remaining: number,
  maxSize: number,
  feeToleranceBp: number,
  accept: (combo: Eligible[]) => boolean = () => true,
): ShortfallCombo | null {
  let best: ShortfallCombo | null = null;
  let nodes = 0;
  const walk = (start: number, chosen: Eligible[], sum: number): void => {
    nodes += 1;
    if (chosen.length >= maxSize) return;
    for (let i = start; i < candidates.length; i += 1) {
      if (nodes >= MAX_SEARCH_NODES) return;
      const next = sum + candidates[i].balance_cents;
      chosen.push(candidates[i]);
      if (next <= remaining) {
        walk(i + 1, chosen, next);
      } else if (withinFeeTolerance(next, remaining, feeToleranceBp)) {
        const combo = { invoices: [...chosen], shortfall: next - remaining };
        const allPositive = writeOffInvoice(combo.invoices).balance_cents > combo.shortfall;
        if (allPositive && accept(combo.invoices)) {
          if (best === null || compareShortfalls(combo, best) < 0) best = combo;
        }
        // A larger combination may still be within the tolerance and be the only one `accept`
        // allows (e.g. one that adds a second customer), so keep extending it.
        walk(i + 1, chosen, next);
      } else {
        nodes += 1;
      }
      chosen.pop();
    }
  };
  walk(0, [], 0);
  return best;
}

function payerMatches(customer: Customer, deposit: DepositCandidate): boolean {
  const needle = customer.payer_match?.trim().toLowerCase();
  if (!needle) return false;
  const haystack =
    `${deposit.payee_name ?? ""}\n${deposit.memo ?? ""}\n${deposit.check_number ?? ""}`.toLowerCase();
  return haystack.includes(needle);
}

function groupByCustomer(eligible: Eligible[], maxCandidates: number): Eligible[][] {
  const byCustomer = new Map<number, Eligible[]>();
  for (const inv of eligible) {
    const list = byCustomer.get(inv.customer_id) ?? [];
    list.push(inv);
    byCustomer.set(inv.customer_id, list);
  }
  return [...byCustomer.values()].map((list) => list.slice(0, maxCandidates));
}

function fullAllocations(invoices: Eligible[]): MatchSuggestion["allocations"] {
  return invoices.map((inv) => ({ invoice_id: inv.invoice_id, amount_cents: inv.balance_cents }));
}

function shortfallSuggestion(
  transactionId: number,
  combo: ShortfallCombo,
  crossCustomer: boolean,
): MatchSuggestion {
  const target = writeOffInvoice(combo.invoices);
  const suggestion: MatchSuggestion = {
    transaction_id: transactionId,
    allocations: combo.invoices.map((inv) => ({
      invoice_id: inv.invoice_id,
      amount_cents: inv === target ? inv.balance_cents - combo.shortfall : inv.balance_cents,
    })),
    rule: "fee_shortfall",
    confidence: "low",
  };
  if (crossCustomer) suggestion.cross_customer = true;
  suggestion.fee_write_off = { invoice_id: target.invoice_id, amount_cents: combo.shortfall };
  return suggestion;
}

/**
 * Suggests which open invoices each deposit pays. Pure and deterministic: no I/O, no clock,
 * integer cents only. Deposits are taken oldest first (date, then transaction id); ignored
 * deposits and those with `remaining_cents` ≤ 0 are skipped. An invoice is eligible for a deposit
 * when it has an issue date, a balance > 0, is not used by an earlier suggestion of this run, was
 * issued at most `window_days` before the deposit (and not after it), and — when the deposit's
 * payee, memo or check number contains some customers' `payer_match` — belongs to one of those customers.
 * Every invoice of a suggestion is used up for later deposits.
 *
 * Two passes, so a fallback never takes an invoice that an exact rule matches for any deposit:
 * - Pass 1, over every deposit: T1 then T2.
 *   - T1 exact: the oldest invoice whose balance equals the deposit; rule `exact`, confidence
 *     `high` when payer-narrowed, else `medium`.
 *   - T2 same-customer combination: 2..`max_combination_size` invoices of one customer (its
 *     oldest `max_candidates_per_customer`) summing exactly to the deposit; rule `combination`,
 *     confidence `medium`; best by size, oldest first-invoice date, lowest ids.
 * - Pass 2, over deposits still unmatched and invoices still unused: T4a, T3, T4b; first hit wins.
 *   - T4a same-customer fee shortfall: 1..max invoices of one customer whose balances S exceed
 *     the deposit R by at most floor(S × `fee_tolerance_bp` / 10000); rule `fee_shortfall`,
 *     confidence `low`; best by smallest shortfall, size, oldest first-invoice date, lowest ids.
 *     The largest-balance invoice (ties: earliest issue date, id) gets balance − shortfall and is
 *     named in `fee_write_off`; the others get their full balance, so allocations sum to R.
 *   - T3 cross-customer combination: 2..max invoices from the oldest
 *     `max_cross_customer_candidates`, spanning ≥ 2 customers, summing exactly to R; rule
 *     `combination`, confidence `low`, `cross_customer: true`; best as T2.
 *   - T4b cross-customer fee shortfall: as T4a over the T3 pool, spanning ≥ 2 customers; adds
 *     `cross_customer: true`.
 *   T3 and T4b run only when `allow_cross_customer` and the eligible invoices span ≥ 2 customers;
 *   T4a and T4b only when `fee_tolerance_bp` > 0.
 *
 * Defaults: `window_days` 180, `max_combination_size` 8, `max_candidates_per_customer` 12,
 * `max_cross_customer_candidates` 16, `fee_tolerance_bp` 300 (3%), `allow_cross_customer` true.
 * Each subset search stops after a fixed node budget (`MAX_SEARCH_NODES`, 200,000).
 */
export function suggestMatches(
  deposits: DepositCandidate[],
  openInvoices: OpenInvoiceForMatch[],
  customers: Customer[],
  opts?: MatchOptions,
): MatchSuggestion[] {
  const windowDays = opts?.window_days ?? DEFAULT_WINDOW_DAYS;
  const maxSize = opts?.max_combination_size ?? DEFAULT_MAX_COMBINATION_SIZE;
  const maxCandidates = opts?.max_candidates_per_customer ?? DEFAULT_MAX_CANDIDATES_PER_CUSTOMER;
  const maxCrossCandidates =
    opts?.max_cross_customer_candidates ?? DEFAULT_MAX_CROSS_CUSTOMER_CANDIDATES;
  const feeToleranceBp = opts?.fee_tolerance_bp ?? DEFAULT_FEE_TOLERANCE_BP;
  const allowCrossCustomer = opts?.allow_cross_customer ?? DEFAULT_ALLOW_CROSS_CUSTOMER;

  const used = new Set<number>();
  /** Winning suggestion per position in `ordered`, so output keeps the oldest-first order. */
  const chosen: (MatchSuggestion | undefined)[] = [];
  const ordered = [...deposits]
    .sort(
      (a, b) =>
        (a.date === b.date ? 0 : a.date < b.date ? -1 : 1) || a.transaction_id - b.transaction_id,
    )
    .filter((deposit) => !deposit.ignored && deposit.remaining_cents > 0);

  const eligibleFor = (deposit: DepositCandidate) => {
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
    return { eligible, narrowed };
  };

  const accept = (index: number, suggestion: MatchSuggestion): void => {
    for (const a of suggestion.allocations) used.add(a.invoice_id);
    chosen[index] = suggestion;
  };

  // Pass 1: T1 exact, then T2 same-customer combination, for every deposit.
  ordered.forEach((deposit, index) => {
    const { eligible, narrowed } = eligibleFor(deposit);
    const exact = eligible.find((inv) => inv.balance_cents === deposit.remaining_cents);
    if (exact) {
      accept(index, {
        transaction_id: deposit.transaction_id,
        allocations: fullAllocations([exact]),
        rule: "exact",
        confidence: narrowed ? "high" : "medium",
      });
      return;
    }
    let best: Eligible[] | null = null;
    for (const pool of groupByCustomer(eligible, maxCandidates)) {
      const found = findCombination(pool, deposit.remaining_cents, maxSize);
      if (found === null) continue;
      if (best === null || compareCombos(found, best) < 0) best = found;
    }
    if (best) {
      accept(index, {
        transaction_id: deposit.transaction_id,
        allocations: fullAllocations(best),
        rule: "combination",
        confidence: "medium",
      });
    }
  });

  // Pass 2: fallbacks T4a → T3 → T4b for deposits pass 1 left unmatched.
  ordered.forEach((deposit, index) => {
    if (chosen[index] !== undefined) return;
    const { eligible } = eligibleFor(deposit);
    const remaining = deposit.remaining_cents;
    const feeEnabled = feeToleranceBp > 0;

    if (feeEnabled) {
      let best: ShortfallCombo | null = null;
      for (const pool of groupByCustomer(eligible, maxCandidates)) {
        const found = findShortfall(pool, remaining, maxSize, feeToleranceBp);
        if (found === null) continue;
        if (best === null || compareShortfalls(found, best) < 0) best = found;
      }
      if (best) {
        accept(index, shortfallSuggestion(deposit.transaction_id, best, false));
        return;
      }
    }

    if (!allowCrossCustomer || customerCount(eligible) < 2) return;
    const crossPool = eligible.slice(0, maxCrossCandidates);
    const spansCustomers = (combo: Eligible[]) => customerCount(combo) >= 2;

    const cross = findCombination(crossPool, remaining, maxSize, spansCustomers);
    if (cross) {
      accept(index, {
        transaction_id: deposit.transaction_id,
        allocations: fullAllocations(cross),
        rule: "combination",
        confidence: "low",
        cross_customer: true,
      });
      return;
    }

    if (feeEnabled) {
      const found = findShortfall(crossPool, remaining, maxSize, feeToleranceBp, spansCustomers);
      if (found) accept(index, shortfallSuggestion(deposit.transaction_id, found, true));
    }
  });

  return chosen.filter((s): s is MatchSuggestion => s !== undefined);
}
