/** Category states of the review rows and the reasons a commit is not possible yet. */
import type { ImportReviewRow, LedgerAccount } from "../../core";
import type { UnparsedReviewCell } from "./model";

/** The funding account the commit resolves a row's account name to. */
export function ownAccountId(accountName: string, accounts: LedgerAccount[]): number | undefined {
  const key = accountName.trim().toLowerCase();
  return accounts
    .filter(
      (a) =>
        (a.type === "ASSET" || a.type === "LIABILITY") &&
        !a.placeholder &&
        a.system_role === null &&
        a.name.trim().toLowerCase() === key,
    )
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id - b.id))[0]?.id;
}

/** Expense categories with this name; `open` ones can be posted to. */
export function categoriesNamed(
  name: string,
  accounts: LedgerAccount[],
): { all: LedgerAccount[]; open: LedgerAccount[] } {
  const key = name.trim().toLowerCase();
  const all = accounts.filter(
    (a) => a.type === "EXPENSE" && a.system_role === null && a.name.trim().toLowerCase() === key,
  );
  return { all, open: all.filter((a) => !a.archived && !a.placeholder) };
}

export type CategoryState = "ok" | "new" | "ambiguous" | "own-account";

export function categoryStatesOf(
  rows: ImportReviewRow[],
  accounts: LedgerAccount[],
): Map<string, CategoryState> {
  const ownIds = new Map<string, number | undefined>();
  const byName = new Map<string, CategoryState>();
  const states = new Map<string, CategoryState>();
  for (const row of rows) {
    const name = row.category_name;
    let state: CategoryState = "ok";
    if (row.category_id != null) {
      if (!ownIds.has(row.account_name)) {
        ownIds.set(row.account_name, ownAccountId(row.account_name, accounts));
      }
      if (row.category_id === ownIds.get(row.account_name)) state = "own-account";
    } else if (name !== null) {
      const known = byName.get(name);
      if (known !== undefined) state = known;
      else {
        const { all, open: usable } = categoriesNamed(name, accounts);
        if (all.length === 0) state = "new";
        else if (usable.length > 1) state = "ambiguous";
        byName.set(name, state);
      }
    }
    states.set(row.id, state);
  }
  return states;
}

/** The commit will not import this row, so it needs no category. */
export function willBeSkipped({ dedup }: ImportReviewRow): boolean {
  return (
    dedup.kind === "exact_duplicate" ||
    (dedup.kind === "potential_duplicate" && dedup.decision === "skip")
  );
}

/** Why these rows cannot be committed yet, one sentence per reason. */
export function openReasons(
  rows: ImportReviewRow[],
  categoryStates: ReadonlyMap<string, CategoryState>,
  unparsedCells: UnparsedReviewCell[],
  filePath: string | null,
): string[] {
  const reasons: string[] = [];
  const unparsed = unparsedCells.filter((cell) => cell.state === "pending").length;
  if (unparsed > 0) {
    reasons.push(`${unparsed} unparsed cell(s) must be fixed or skipped before commit.`);
  } else if (rows.length === 0) {
    reasons.push(
      filePath === null ? "Choose a workbook first." : "There are no payment rows to import.",
    );
  }
  const undecided = rows.filter(
    (row) => row.dedup.kind === "potential_duplicate" && row.dedup.decision === null,
  ).length;
  if (undecided > 0) {
    reasons.push(`${undecided} potential duplicate row(s) require keep/skip decisions.`);
  }
  const invalid = rows.filter(
    (row) =>
      row.payee_name.trim().length === 0 ||
      row.account_name.trim().length === 0 ||
      row.date.trim().length === 0 ||
      !Number.isInteger(row.amount_cents),
  ).length;
  if (invalid > 0) reasons.push(`${invalid} row(s) have invalid required fields.`);
  const needCategory = rows.filter((row) => {
    const state = categoryStates.get(row.id);
    return !willBeSkipped(row) && (state === "ambiguous" || state === "own-account");
  }).length;
  if (needCategory > 0) {
    reasons.push(`${needCategory} row(s) need a category choice before commit.`);
  }
  return reasons;
}
