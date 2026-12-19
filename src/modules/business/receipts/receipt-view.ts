/** Small view helpers for the Receipts page (no React, no SQL). */
import type { Business, ReceiptRow, Repositories } from "../../../core";

export const businessKey = (id: number): string => String(id);

/** The business new receipts go to by default: the default business, else the only one. */
export function defaultBusiness(businesses: Business[]): Business | null {
  return businesses.find((b) => b.is_default) ?? (businesses.length === 1 ? businesses[0] : null);
}

/** What a receipt is called in lists: payee, else merchant, else the file name. */
export function receiptLabel(
  r: Pick<ReceiptRow, "payee_name" | "merchant" | "original_name">,
): string {
  return r.payee_name ?? r.merchant ?? r.original_name;
}

/** This year and the five before it, newest first. */
export function yearOptions(now: Date = new Date()): number[] {
  const y = now.getFullYear();
  return Array.from({ length: 6 }, (_, i) => y - i);
}

/** The funding account (bank or card) of a transaction, for opening its register. */
export async function fundingAccountOf(
  repos: Repositories,
  transactionId: number,
): Promise<number | null> {
  const [tx, accounts] = await Promise.all([
    repos.ledger.getTransaction(transactionId),
    repos.accounts.list({ includeArchived: true }),
  ]);
  const ids = new Set(accounts.map((a) => a.id));
  return tx?.splits.find((s) => ids.has(s.account_id))?.account_id ?? null;
}
