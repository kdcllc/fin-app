/** Payee names and the duplicate check of the workbook Import page. */
import {
  annotateImportRowsWithDedup,
  matchPayee,
  type ImportReviewRow,
  type Payee,
  type PayeeMatch,
  type Repositories,
} from "../../core";

export function nameKey(name: string): string {
  return name.replace(/\s+/g, " ").trim().toLowerCase();
}

/** A payee name as typed: the existing payee it means (a live one first), else tidied spacing. */
export function resolvePayeeName(text: string, payees: Payee[]): string {
  const name = text.trim();
  if (payees.some((p) => !p.archived && p.name.trim() === name)) return name;
  const key = nameKey(text);
  const same = payees.filter((p) => nameKey(p.name) === key);
  return (same.find((p) => !p.archived) ?? same[0])?.name ?? text.replace(/\s+/g, " ").trim();
}

export const DEDUP_RANK = { new: 0, potential_duplicate: 1, exact_duplicate: 2 } as const;

/**
 * Duplicate check that also looks under the payee the workbook name matches without the remembered
 * aliases: an alias learned after an earlier import must not hide what that import posted.
 */
export async function annotateMatchedRows(
  repos: Repositories,
  rows: ImportReviewRow[],
  payees: Payee[],
  matches: ReadonlyMap<string, PayeeMatch>,
): Promise<ImportReviewRow[]> {
  const annotated = await annotateImportRowsWithDedup(repos, rows);
  const plainNames = new Map<string, string | null>();
  for (const { source_payee_label: label } of rows) {
    if (label == null || plainNames.has(label)) continue;
    const match = matches.get(label);
    plainNames.set(
      label,
      match?.kind === "remembered"
        ? matchPayee(label, payees, new Map()).name
        : (match?.name ?? null),
    );
  }
  const alternates = rows.flatMap((row) => {
    const name = plainNames.get(row.source_payee_label ?? "") ?? null;
    return name === null || name === row.payee_name ? [] : [{ ...row, payee_name: name }];
  });
  if (alternates.length === 0) return annotated;
  const other = new Map(
    (await annotateImportRowsWithDedup(repos, alternates)).map((row) => [row.id, row.dedup]),
  );
  // Where both results are possible duplicates with different counts, one can come from the source
  // cell alone. The same row without any name gives the cell's count; the payee match's count wins.
  const unclear = annotated.filter((row) => {
    const dedup = other.get(row.id);
    return (
      row.dedup.kind === "potential_duplicate" &&
      dedup?.kind === "potential_duplicate" &&
      dedup.match_count !== row.dedup.match_count
    );
  });
  const byCell = new Map(
    unclear.length === 0
      ? []
      : (
          await annotateImportRowsWithDedup(
            repos,
            unclear.map((row) => ({ ...row, payee_name: "", source_payee_label: null })),
          )
        ).map((row) => [row.id, row.dedup]),
  );
  return annotated.map((row) => {
    const dedup = other.get(row.id);
    const cell = byCell.get(row.id);
    if (
      dedup !== undefined &&
      cell?.kind === "potential_duplicate" &&
      row.dedup.kind === "potential_duplicate" &&
      row.dedup.match_count === cell.match_count
    ) {
      return { ...row, dedup };
    }
    return dedup !== undefined && DEDUP_RANK[dedup.kind] > DEDUP_RANK[row.dedup.kind]
      ? { ...row, dedup }
      : row;
  });
}

/** What the duplicate check of a row depends on. */
export function dedupKey(row: ImportReviewRow): string {
  return JSON.stringify([
    row.source_payee_label ?? null,
    row.payee_name,
    row.account_name,
    row.date,
    row.amount_cents,
  ]);
}

/** Rows the user chose to skip, by workbook content hash, for the rest of the session. */
const rememberedSkips = new Map<string, ReadonlySet<string>>();

/** Remembers which possible duplicates of this workbook are skipped (none clears the memory). */
export function rememberSkips(contentHash: string, rows: readonly ImportReviewRow[]): void {
  if (contentHash === "") return;
  const ids = rows
    .filter((row) => row.dedup.kind === "potential_duplicate" && row.dedup.decision === "skip")
    .map((row) => row.id);
  if (ids.length === 0) rememberedSkips.delete(contentHash);
  else rememberedSkips.set(contentHash, new Set(ids));
}

/** Forgets every remembered skip (a new book session, and tests). */
export function clearRememberedSkips(): void {
  rememberedSkips.clear();
}

/** Puts the remembered skip choices of an earlier read of this workbook on freshly checked rows. */
export function applyRememberedSkips(
  contentHash: string,
  rows: ImportReviewRow[],
): ImportReviewRow[] {
  const ids = rememberedSkips.get(contentHash);
  if (ids === undefined) return rows;
  return rows.map((row) =>
    row.dedup.kind === "potential_duplicate" && row.dedup.decision === null && ids.has(row.id)
      ? { ...row, dedup: { ...row.dedup, decision: "skip" as const } }
      : row,
  );
}

/** "Skip all possible duplicates": every possible duplicate still waiting for a decision. */
export function skipUndecided(rows: ImportReviewRow[]): ImportReviewRow[] {
  return rows.map((row) =>
    row.dedup.kind === "potential_duplicate" && row.dedup.decision === null
      ? { ...row, dedup: { ...row.dedup, decision: "skip" as const } }
      : row,
  );
}
