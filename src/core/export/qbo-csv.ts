/**
 * QuickBooks Online bank CSV writer. Pure: selection in, text out.
 *
 * Header `Date,Description,Amount`; one row per split on the chosen account (single-sided);
 * dates `MM/DD/YYYY`; amount from the account's point of view (money in positive, money out or a
 * card charge negative); RFC 4180 quoting; CRLF line endings. Only bank and credit-card accounts.
 */
import { formatCents, formatUsDate } from "./money";
import type { ExportSelection } from "./types";

function quote(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

export function toQboCsv(selection: ExportSelection, accountId: number): string {
  const account = selection.accounts.find((a) => a.id === accountId);
  if (!account) throw new Error("That account has no transactions in this export.");
  if (account.kind !== "bank" && account.kind !== "credit_card") {
    throw new Error(
      `QuickBooks Online CSV supports only bank and credit card accounts, not "${account.name}".`,
    );
  }
  const lines = ["Date,Description,Amount"];
  for (const tx of selection.transactions) {
    for (const s of tx.splits) {
      if (s.accountId !== accountId) continue;
      const description = tx.payee || s.memo || tx.memo || "";
      lines.push([formatUsDate(tx.date), quote(description), formatCents(s.amountCents)].join(","));
    }
  }
  return lines.join("\r\n") + "\r\n";
}
