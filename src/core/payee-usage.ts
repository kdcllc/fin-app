/**
 * Payee housekeeping for Manage Entities: what keeps a payee from being deleted, and active
 * payees that share a name (copies to merge). Pure functions; the counts come from
 * `PayeesRepo.usage`.
 */
import type { PayeeUsage } from "./repositories/payees";
import { payeeDuplicateKey } from "./payee-match";
import { normalizeText } from "./text-match";

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** Whether anything keeps the payee from being deleted (receipts do not: they are cleared). */
export function payeeIsInUse(u: PayeeUsage): boolean {
  return u.transactions + u.bills + u.recurringBills + u.insurancePolicies > 0;
}

/**
 * One line for the payee's details: `Used by 12 transactions · 2 bills · 1 receipt`, or
 * `Not used by any transaction, bill or policy: it can be deleted` (with its receipts noted).
 */
export function payeeUsageText(u: PayeeUsage): string {
  const parts = [
    u.transactions > 0 ? plural(u.transactions, "transaction", "transactions") : null,
    u.bills > 0 ? plural(u.bills, "bill", "bills") : null,
    u.recurringBills > 0 ? plural(u.recurringBills, "recurring bill", "recurring bills") : null,
    u.insurancePolicies > 0
      ? plural(u.insurancePolicies, "insurance policy", "insurance policies")
      : null,
  ].filter((p): p is string => p !== null);
  const receipts = u.receipts > 0 ? plural(u.receipts, "receipt", "receipts") : null;
  if (parts.length > 0) return `Used by ${[...parts, ...(receipts ? [receipts] : [])].join(" · ")}`;
  const base = "Not used by any transaction, bill or policy: it can be deleted";
  return receipts === null ? base : `${base} (its ${receipts} will have no payee)`;
}

/** The key two payee names share when they are copies: case, spaces and punctuation ignored. */
export function payeeNameKey(name: string): string {
  return normalizeText(name);
}

/**
 * Active payees whose names share a key (`payeeDuplicateKey`: the merchant part of a statement
 * name, case, spaces, punctuation and suffixes such as ".com" ignored), as groups of two or more,
 * each group in id order and the groups by name. Archived payees are left out: they are already
 * out of the way.
 */
export function duplicatePayeeGroups<T extends { id: number; name: string; archived: boolean }>(
  payees: readonly T[],
): T[][] {
  const byKey = new Map<string, T[]>();
  for (const p of payees) {
    if (p.archived) continue;
    const key = payeeDuplicateKey(p.name);
    if (key === "") continue;
    const list = byKey.get(key) ?? [];
    list.push(p);
    byKey.set(key, list);
  }
  return [...byKey.entries()]
    .filter(([, list]) => list.length > 1)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, list]) => [...list].sort((x, y) => x.id - y.id));
}
