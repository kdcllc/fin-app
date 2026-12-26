/** Chooses what the export contains and what it leaves out, and why. */
import type { Repositories } from "../index";
import {
  HOLDING_ACCOUNT_SKIP_REASON,
  type ExportAccountSkip,
  type ExportRequest,
  type ExportSelection,
  type ExportSkip,
  type ExportTransaction,
} from "./types";

/**
 * Selects the transactions and accounts of an export.
 *
 * `skips` are accounts modules ask to leave out (reason each). Holding accounts (shares or
 * metals) are ALWAYS skipped too, whether or not Investments is installed. A transaction is
 * exported only when none of its splits touches a skipped account; otherwise it is left out and
 * counted on one summary `ExportSkip` per skipped account (no per-transaction entries). A skipped
 * account that was chosen explicitly is listed even with a count of 0.
 *
 * Transactions are read once (not per account), so a transfer between two chosen accounts
 * appears once. Split accounts outside the chosen set stay in `accounts` so a writer can name
 * the category or transfer target.
 */
export async function selectForExport(
  repos: Repositories,
  request: ExportRequest,
  skips: readonly ExportAccountSkip[] = [],
): Promise<ExportSelection> {
  const [accountRows, data] = await Promise.all([
    repos.exportData.listAccounts(),
    repos.exportData.listTransactions(request),
  ]);
  const accountById = new Map(accountRows.map((a) => [a.id, a]));

  // Core's holding-account reason wins over a module's for the same account.
  const skipReason = new Map<number, string>();
  for (const s of skips) skipReason.set(s.id, s.reason);
  for (const a of accountRows) if (a.holding) skipReason.set(a.id, HOLDING_ACCOUNT_SKIP_REASON);

  const splitsByTx = new Map<number, typeof data.splits>();
  for (const s of data.splits) {
    const list = splitsByTx.get(s.transactionId);
    if (list) list.push(s);
    else splitsByTx.set(s.transactionId, [s]);
  }

  const skippedCounts = new Map<number, number>();
  const transactions: ExportTransaction[] = [];
  for (const t of data.transactions) {
    const splits = splitsByTx.get(t.id) ?? [];
    const touched = new Set(splits.map((s) => s.accountId).filter((id) => skipReason.has(id)));
    if (touched.size > 0) {
      for (const id of touched) skippedCounts.set(id, (skippedCounts.get(id) ?? 0) + 1);
      continue;
    }
    transactions.push({
      id: t.id,
      date: t.date,
      payee: t.payee,
      memo: t.memo,
      checkNumber: t.checkNumber,
      splits: splits.map((s) => ({
        accountId: s.accountId,
        amountCents: s.amountCents,
        memo: s.memo,
      })),
    });
  }

  const chosen = request.accountIds === "all" ? null : new Set(request.accountIds);
  const skipped: ExportSkip[] = [];
  for (const [id, reason] of skipReason) {
    const count = skippedCounts.get(id) ?? 0;
    if (count === 0 && !(chosen?.has(id) ?? false)) continue;
    const name = accountById.get(id)?.name ?? `Account ${id}`;
    skipped.push({ kind: "account", id, name, reason, count });
  }
  skipped.sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id);

  const usedIds = new Set(transactions.flatMap((t) => t.splits.map((s) => s.accountId)));
  const accounts = accountRows
    .filter((a) => usedIds.has(a.id))
    .map(({ id, name, type, kind, archived }) => ({ id, name, type, kind, archived }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id);

  return { accounts, transactions, skipped };
}

/** Active, non-placeholder asset and liability accounts: what the Export page offers to choose. */
export async function listExportPickerAccounts(repos: Repositories) {
  const rows = await repos.exportData.listAccounts();
  return rows
    .filter(
      (a) =>
        (a.type === "ASSET" || a.type === "LIABILITY") &&
        !a.placeholder &&
        !a.archived &&
        !a.holding,
    )
    .map(({ id, name, type, kind, archived }) => ({ id, name, type, kind, archived }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id);
}
