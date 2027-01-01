/**
 * Pure search / filter / sort over already-loaded payments, plus month-window
 * helpers. No I/O, no clock, no SQL. Money is integer cents.
 */
import type { Payment } from "./entities";

export type PaymentStatus = "n" | "c" | "y";
export type PaymentSortKey = "date" | "payee" | "account" | "category" | "amount";
export interface PaymentSort {
  key: PaymentSortKey;
  direction: "asc" | "desc";
}
export const DEFAULT_PAYMENT_SORT: PaymentSort = { key: "date", direction: "desc" };

export interface PaymentQuery {
  search?: string;
  accountId?: number | null;
  categoryId?: number | null;
  status?: PaymentStatus | null;
  minCents?: number | null;
  maxCents?: number | null;
  sort?: PaymentSort;
}

export interface PaymentNameLookup {
  payee(id: number): string;
  account(id: number): string;
  category(id: number | null): string;
}

function compareNames(a: string, b: string): number {
  return a.localeCompare(b, undefined, { sensitivity: "base" });
}

export function applyPaymentQuery(
  rows: readonly Payment[],
  query: PaymentQuery,
  names: PaymentNameLookup,
): Payment[] {
  const needle = (query.search ?? "").trim().toLowerCase();
  const { accountId, categoryId, status, minCents, maxCents } = query;
  const sort = query.sort ?? DEFAULT_PAYMENT_SORT;

  const filtered = rows.filter((p) => {
    if (needle !== "") {
      // Each field on its own: a match never spans the end of one field and the start of the next.
      const fields = [names.payee(p.payee_id), p.memo ?? "", p.check_number ?? ""];
      if (!fields.some((f) => f.toLowerCase().includes(needle))) return false;
    }
    if (accountId != null && p.account_id !== accountId) return false;
    if (categoryId != null && p.category_id !== categoryId) return false;
    if (status != null && (p.reconcile_state ?? "n") !== status) return false;
    if (minCents != null && p.amount_cents < minCents) return false;
    if (maxCents != null && p.amount_cents > maxCents) return false;
    return true;
  });

  const compare = (a: Payment, b: Payment): number => {
    switch (sort.key) {
      case "date":
        return a.date < b.date ? -1 : a.date > b.date ? 1 : 0;
      case "amount":
        return a.amount_cents - b.amount_cents;
      case "payee":
        return compareNames(names.payee(a.payee_id), names.payee(b.payee_id));
      case "account":
        return compareNames(names.account(a.account_id), names.account(b.account_id));
      case "category":
        return compareNames(names.category(a.category_id), names.category(b.category_id));
    }
  };
  const dir = sort.direction === "asc" ? 1 : -1;
  return filtered.sort((a, b) => dir * (compare(a, b) || a.id - b.id));
}

const pad = (n: number, width: number): string => String(n).padStart(width, "0");

/** Inclusive first/last day of a month (`month` 1-12). */
export function monthWindow(year: number, month: number): { from: string; to: string } {
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return {
    from: `${pad(year, 4)}-${pad(month, 2)}-01`,
    to: `${pad(year, 4)}-${pad(month, 2)}-${pad(lastDay, 2)}`,
  };
}

/** Move `delta` months from (year, month), wrapping years in both directions. */
export function shiftMonth(
  year: number,
  month: number,
  delta: number,
): { year: number; month: number } {
  const index = year * 12 + (month - 1) + delta;
  return { year: Math.floor(index / 12), month: (((index % 12) + 12) % 12) + 1 };
}
