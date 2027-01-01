/** Rows of the Dashboard Statements card (pure). */
import type { StatementFile } from "../../core";

const RECENT_MONTHS = 3;

export interface StatementsCardRow {
  accountId: number;
  name: string;
  latestMonth: string | null;
  missing: number;
}

/** The `count` completed months before `today`'s month, newest first, as `YYYY-MM`. */
export function lastCompletedMonths(today: Date, count: number): string[] {
  const out: string[] = [];
  let index = today.getFullYear() * 12 + today.getMonth();
  for (let i = 0; i < count; i += 1) {
    index -= 1;
    out.push(`${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`);
  }
  return out;
}

/**
 * One row per account that has library files. With `only`, accounts outside that set get no row
 * (the card lists bank and card accounts only).
 */
export function buildStatementRows(
  files: readonly StatementFile[],
  names: ReadonlyMap<number, string>,
  today: Date,
  only?: ReadonlySet<number>,
): StatementsCardRow[] {
  const recent = lastCompletedMonths(today, RECENT_MONTHS);
  const byAccount = new Map<number, StatementFile[]>();
  for (const f of files) {
    if (only !== undefined && !only.has(f.accountId)) continue;
    byAccount.set(f.accountId, [...(byAccount.get(f.accountId) ?? []), f]);
  }
  const rows: StatementsCardRow[] = [];
  for (const [accountId, list] of byAccount) {
    const months = new Set(list.map((f) => f.periodMonth).filter((m): m is string => m !== null));
    const sorted = [...months].sort();
    const latest = sorted.length > 0 ? sorted[sorted.length - 1] : null;
    rows.push({
      accountId,
      name: names.get(accountId) ?? `Account ${accountId}`,
      latestMonth: latest,
      missing: recent.filter((m) => !months.has(m)).length,
    });
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name));
}
