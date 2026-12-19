/** Business expenses without a receipt (uses the Business module through the core index). */
import { businessExpenseReport, type MissingReceiptRow, type Repositories } from "../../../core";

/**
 * A business's expense transactions in a year with no receipt linked, newest first, at or above
 * `minCents` (default 0). Business expenses come from the business expense report's rules.
 */
export async function missingReceipts(
  repos: Repositories,
  businessId: number,
  year: number,
  minCents = 0,
): Promise<MissingReceiptRow[]> {
  const [report, linked] = await Promise.all([
    businessExpenseReport(repos, businessId, year),
    repos.receipts.linkedTransactionIds(),
  ]);
  const byTx = new Map<number, MissingReceiptRow & { categories: Set<string> }>();
  for (const r of report.rows) {
    if (linked.has(r.transaction_id)) continue;
    let row = byTx.get(r.transaction_id);
    if (row === undefined) {
      row = {
        transaction_id: r.transaction_id,
        date: r.date,
        payee_label: r.payee_label,
        category_label: "",
        memo: r.memo,
        amount_cents: 0,
        categories: new Set(),
      };
      byTx.set(r.transaction_id, row);
    }
    row.amount_cents += r.amount_cents;
    row.categories.add(r.category_label);
  }
  return [...byTx.values()]
    .filter((r) => r.amount_cents >= minCents)
    .map(({ categories, ...r }) => ({ ...r, category_label: [...categories].join(", ") }))
    .sort((a, b) => b.date.localeCompare(a.date) || b.transaction_id - a.transaction_id);
}
