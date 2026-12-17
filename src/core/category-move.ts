/**
 * Moving transactions to another category and merging categories, each with an undo value.
 * A move only changes `splits.account_id`: split ids, amounts, memos, reconcile states, dates
 * and import snapshots stay as they are. Every write is one `Repositories.batch`, so it is
 * atomic. Money is integer cents; no SQL here (see `repositories/category-move.ts`).
 */
import type { BatchStatement } from "./db";
import type { LedgerAccount } from "./entities";
import { ValidationError } from "./errors";
import type { Repositories } from "./index";
import type { CategoryMergeRow, SplitMoveRow } from "./repositories/category-move";

export type CategoryMoveSelection = { splitIds: number[] } | { transactionIds: number[] };

export type CategoryMoveSkipReason = "no_category" | "split_payment" | "already_there" | "missing";

export interface CategoryMoveItem {
  split_id: number;
  transaction_id: number;
  /** The category the split is on now. */
  from_account_id: number;
  /** Debit-positive integer cents. */
  amount_cents: number;
  date: string;
  reconcile_state: SplitMoveRow["reconcile_state"];
  payee_id: number | null;
}

export interface CategoryMoveSkip {
  /** The id the caller selected: a split id or a transaction id. */
  id: number;
  kind: "split" | "transaction";
  reason: CategoryMoveSkipReason;
}

export interface CategoryMovePlan {
  target_id: number;
  target_name: string;
  items: CategoryMoveItem[];
  /** Transactions that would move. */
  count: number;
  split_count: number;
  total_cents: number;
  /** Distinct years of the transactions, ascending. */
  years: number[];
  /** Transactions with at least one reconciled split. */
  reconciled_count: number;
  payee_ids: number[];
  skipped: CategoryMoveSkip[];
}

export interface CategoryMergePlan extends CategoryMovePlan {
  source_ids: number[];
  /** Payees whose default category is one of the sources. */
  payee_default_count: number;
}

/** What a split looked like right after a move, so an undo can tell if it changed since. */
interface UndoSplit {
  split_id: number;
  transaction_id: number;
  from_account_id: number;
  amount_cents: number;
  date: string;
  created_at: string;
}

interface UndoPayeeDefault {
  payee_id: number;
  previous_category_id: number | null;
}

export interface CategoryMoveUndo {
  kind: "move";
  target_id: number;
  splits: UndoSplit[];
  payee_defaults: UndoPayeeDefault[];
}

export interface CategoryMergeUndo {
  kind: "merge";
  target_id: number;
  source_ids: number[];
  splits: UndoSplit[];
  payee_defaults: UndoPayeeDefault[];
  sources_archived_before: { account_id: number; archived: boolean }[];
  /** The merge rows that existed before, among the ones the merge touched. */
  merge_rows_before: CategoryMergeRow[];
  /** Accounts whose own merge row the merge may have written or removed. */
  merge_rows_touched: number[];
}

export interface CategoryMoveResult {
  moved_splits: number;
  moved_transactions: number;
  skipped: CategoryMoveSkip[];
  payee_defaults_set: number;
  undo: CategoryMoveUndo;
}

export interface CategoryMergeResult {
  moved_splits: number;
  moved_transactions: number;
  payee_defaults_repointed: number;
  undo: CategoryMergeUndo;
}

export interface UndoResult {
  restored: number;
  changed_since: number;
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

function requireTarget(accounts: readonly LedgerAccount[], targetId: number): LedgerAccount {
  const target = accounts.find((a) => a.id === targetId);
  if (target === undefined) throw new ValidationError("The chosen category does not exist.");
  if (target.type !== "EXPENSE") {
    throw new ValidationError(`"${target.name}" is not an expense category.`);
  }
  if (target.system_role !== null) {
    throw new ValidationError(`"${target.name}" is a system category and cannot be chosen.`);
  }
  if (target.placeholder) {
    throw new ValidationError(`"${target.name}" is a heading, not a category you can post to.`);
  }
  if (target.archived) {
    throw new ValidationError(`"${target.name}" is closed. Reopen it first.`);
  }
  return target;
}

function undoSplit(row: SplitMoveRow): UndoSplit {
  return {
    split_id: row.split_id,
    transaction_id: row.transaction_id,
    from_account_id: row.account_id,
    amount_cents: row.amount_cents,
    date: row.date,
    created_at: row.created_at,
  };
}

function figures(
  target: LedgerAccount,
  rows: readonly SplitMoveRow[],
  reconciledIds: ReadonlySet<number>,
  skipped: CategoryMoveSkip[],
): CategoryMovePlan {
  const items: CategoryMoveItem[] = rows.map((r) => ({
    split_id: r.split_id,
    transaction_id: r.transaction_id,
    from_account_id: r.account_id,
    amount_cents: r.amount_cents,
    date: r.date,
    reconcile_state: r.reconcile_state,
    payee_id: r.payee_id,
  }));
  const transactions = new Set(items.map((i) => i.transaction_id));
  const years = [...new Set(items.map((i) => Number(i.date.slice(0, 4))))].sort((a, b) => a - b);
  const payees = new Set<number>();
  for (const i of items) if (i.payee_id !== null) payees.add(i.payee_id);
  return {
    target_id: target.id,
    target_name: target.name,
    items,
    count: transactions.size,
    split_count: items.length,
    total_cents: items.reduce((sum, i) => sum + i.amount_cents, 0),
    years,
    reconciled_count: [...transactions].filter((id) => reconciledIds.has(id)).length,
    payee_ids: [...payees].sort((a, b) => a - b),
    skipped,
  };
}

/** The rows a selection moves (in id order) and what it skips; every selected id lands in one. */
async function selectRows(
  repos: Repositories,
  selection: CategoryMoveSelection,
  target: LedgerAccount,
): Promise<{ rows: SplitMoveRow[]; skipped: CategoryMoveSkip[] }> {
  const rows: SplitMoveRow[] = [];
  const skipped: CategoryMoveSkip[] = [];
  if ("splitIds" in selection) {
    const ids = [...new Set(selection.splitIds)];
    const found = new Map(
      (await repos.categoryMove.listSplitsById(ids)).map((r) => [r.split_id, r]),
    );
    for (const id of ids) {
      const row = found.get(id);
      if (row === undefined) skipped.push({ id, kind: "split", reason: "missing" });
      else if (row.account_type !== "EXPENSE") {
        skipped.push({ id, kind: "split", reason: "no_category" });
      } else if (row.account_id === target.id) {
        skipped.push({ id, kind: "split", reason: "already_there" });
      } else rows.push(row);
    }
  } else {
    const ids = [...new Set(selection.transactionIds)];
    const byTransaction = new Map<number, SplitMoveRow[]>();
    for (const r of await repos.categoryMove.listSplitsByTransaction(ids)) {
      const list = byTransaction.get(r.transaction_id) ?? [];
      list.push(r);
      byTransaction.set(r.transaction_id, list);
    }
    for (const id of ids) {
      const splits = byTransaction.get(id);
      if (splits === undefined) {
        skipped.push({ id, kind: "transaction", reason: "missing" });
        continue;
      }
      const expense = splits.filter((s) => s.account_type === "EXPENSE");
      if (expense.length === 0) skipped.push({ id, kind: "transaction", reason: "no_category" });
      else if (expense.length > 1) {
        skipped.push({ id, kind: "transaction", reason: "split_payment" });
      } else if (expense[0].account_id === target.id) {
        skipped.push({ id, kind: "transaction", reason: "already_there" });
      } else rows.push(expense[0]);
    }
  }
  return { rows, skipped };
}

// ---------------------------------------------------------------------------
// Move
// ---------------------------------------------------------------------------

/**
 * What moving the selection to `targetId` would do. Pure read.
 * @throws ValidationError when the target is not an open, non-system expense category
 */
export async function planCategoryMove(
  repos: Repositories,
  selection: CategoryMoveSelection,
  targetId: number,
): Promise<CategoryMovePlan> {
  const target = requireTarget(await repos.ledger.listAccounts(), targetId);
  const { rows, skipped } = await selectRows(repos, selection, target);
  const reconciled = await repos.categoryMove.listReconciledTransactionIds([
    ...new Set(rows.map((r) => r.transaction_id)),
  ]);
  return figures(target, rows, new Set(reconciled), skipped);
}

/**
 * Move the selection to `targetId` in one atomic write: only `splits.account_id` changes (the
 * transaction's id, amounts, memos, reconcile states, dates and import snapshots stay). With
 * `setPayeeDefaults` the active payees involved get the target as their default category.
 */
export async function moveToCategory(
  repos: Repositories,
  selection: CategoryMoveSelection,
  targetId: number,
  options: { setPayeeDefaults: boolean },
): Promise<CategoryMoveResult> {
  const target = requireTarget(await repos.ledger.listAccounts(), targetId);
  const { rows, skipped } = await selectRows(repos, selection, target);
  const statements: BatchStatement[] = rows.map((r) =>
    repos.categoryMove.setSplitAccount(r.split_id, target.id, r.account_id),
  );
  const payeeDefaults: UndoPayeeDefault[] = [];
  if (options.setPayeeDefaults) {
    const payeeIds = [...new Set(rows.flatMap((r) => (r.payee_id === null ? [] : [r.payee_id])))];
    for (const payee of await repos.categoryMove.listPayeeDefaults(payeeIds)) {
      if (payee.archived || payee.default_category_id === target.id) continue;
      payeeDefaults.push({ payee_id: payee.id, previous_category_id: payee.default_category_id });
      statements.push(
        repos.categoryMove.setPayeeDefault(payee.id, target.id, payee.default_category_id),
      );
    }
  }
  if (statements.length > 0) await repos.batch(statements);
  return {
    moved_splits: rows.length,
    moved_transactions: new Set(rows.map((r) => r.transaction_id)).size,
    skipped,
    payee_defaults_set: payeeDefaults.length,
    undo: {
      kind: "move",
      target_id: target.id,
      splits: rows.map(undoSplit),
      payee_defaults: payeeDefaults,
    },
  };
}

/** Statements that put splits back, only those still exactly as the move left them. */
async function restoreSplits(
  repos: Repositories,
  undo: { target_id: number; splits: UndoSplit[] },
): Promise<{ statements: BatchStatement[]; restored: number; changed_since: number }> {
  const current = new Map(
    (await repos.categoryMove.listSplitsById(undo.splits.map((s) => s.split_id))).map((r) => [
      r.split_id,
      r,
    ]),
  );
  const accountIds = new Set((await repos.ledger.listAccounts()).map((a) => a.id));
  const statements: BatchStatement[] = [];
  let changed = 0;
  for (const s of undo.splits) {
    const row = current.get(s.split_id);
    if (
      row === undefined ||
      row.account_id !== undo.target_id ||
      row.transaction_id !== s.transaction_id ||
      row.amount_cents !== s.amount_cents ||
      row.date !== s.date ||
      row.created_at !== s.created_at ||
      !accountIds.has(s.from_account_id)
    ) {
      changed += 1;
      continue;
    }
    statements.push(
      repos.categoryMove.setSplitAccount(s.split_id, s.from_account_id, undo.target_id),
    );
  }
  return { statements, restored: statements.length, changed_since: changed };
}

async function restorePayeeDefaults(
  repos: Repositories,
  targetId: number,
  defaults: readonly UndoPayeeDefault[],
): Promise<BatchStatement[]> {
  const current = new Map(
    (await repos.categoryMove.listPayeeDefaults(defaults.map((d) => d.payee_id))).map((p) => [
      p.id,
      p,
    ]),
  );
  const accountIds = new Set((await repos.ledger.listAccounts()).map((a) => a.id));
  const statements: BatchStatement[] = [];
  for (const d of defaults) {
    if (current.get(d.payee_id)?.default_category_id !== targetId) continue;
    if (d.previous_category_id !== null && !accountIds.has(d.previous_category_id)) continue;
    statements.push(
      repos.categoryMove.setPayeeDefault(d.payee_id, d.previous_category_id, targetId),
    );
  }
  return statements;
}

/**
 * Undo a move. Each split goes back only while it is still in the target with the same
 * transaction id, amount, date and creation time (ids are reused after a delete); the rest are
 * counted as `changed_since`. Payee defaults go back only while still the target.
 */
export async function undoCategoryMove(
  repos: Repositories,
  undo: CategoryMoveUndo,
): Promise<UndoResult> {
  const splits = await restoreSplits(repos, undo);
  const statements = [
    ...splits.statements,
    ...(await restorePayeeDefaults(repos, undo.target_id, undo.payee_defaults)),
  ];
  if (statements.length > 0) await repos.batch(statements);
  return { restored: splits.restored, changed_since: splits.changed_since };
}

// ---------------------------------------------------------------------------
// Merge
// ---------------------------------------------------------------------------

interface MergeContext {
  accounts: LedgerAccount[];
  target: LedgerAccount;
  sources: LedgerAccount[];
}

async function mergeContext(
  repos: Repositories,
  sourceIds: readonly number[],
  targetId: number,
): Promise<MergeContext> {
  const accounts = await repos.ledger.listAccounts();
  const target = requireTarget(accounts, targetId);
  const ids = [...new Set(sourceIds)];
  if (ids.length === 0) throw new ValidationError("Choose at least one category to merge.");
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const sources: LedgerAccount[] = [];
  for (const id of ids) {
    const source = byId.get(id);
    if (source === undefined) throw new ValidationError(`Category ${id} does not exist.`);
    if (source.type !== "EXPENSE") {
      throw new ValidationError(`"${source.name}" is not an expense category.`);
    }
    if (source.system_role !== null) {
      throw new ValidationError(`"${source.name}" is a system category and cannot be merged.`);
    }
    if (source.id === target.id) {
      throw new ValidationError(`"${source.name}" cannot be merged into itself.`);
    }
    sources.push(source);
  }
  const sourceSet = new Set(ids);
  // The target must not sit below a source.
  const seen = new Set<number>();
  let current: number | null = target.parent_id;
  while (current !== null && !seen.has(current)) {
    seen.add(current);
    const above: LedgerAccount | undefined = byId.get(current);
    if (above !== undefined && sourceSet.has(above.id)) {
      throw new ValidationError(
        `"${target.name}" is inside "${above.name}", so it cannot be the merge target.`,
      );
    }
    current = above?.parent_id ?? null;
  }
  // Open subcategories of a source must be merged along with it.
  for (const source of sources) {
    const open: string[] = [];
    const queue = [source.id];
    const visited = new Set<number>([source.id]);
    while (queue.length > 0) {
      const parentId = queue.shift() as number;
      for (const child of accounts) {
        if (child.parent_id !== parentId || visited.has(child.id)) continue;
        visited.add(child.id);
        queue.push(child.id);
        if (!child.archived && !sourceSet.has(child.id)) open.push(child.name);
      }
    }
    if (open.length > 0) {
      throw new ValidationError(
        `"${source.name}" has open subcategories that are not part of the merge: ${open.join(", ")}.`,
      );
    }
  }
  return { accounts, target, sources };
}

/**
 * What merging `sourceIds` into `targetId` would do: the same figures as a move of every split
 * of the sources, plus how many payee defaults would be repointed. Pure read.
 * @throws ValidationError for an invalid target, an unknown or system source, a source equal
 *   to the target, a target below a source, or an open subcategory left out of the merge
 */
export async function planCategoryMerge(
  repos: Repositories,
  sourceIds: readonly number[],
  targetId: number,
): Promise<CategoryMergePlan> {
  const { target, sources } = await mergeContext(repos, sourceIds, targetId);
  const rows = await repos.categoryMove.listSplitsByAccount(sources.map((s) => s.id));
  const reconciled = await repos.categoryMove.listReconciledTransactionIds([
    ...new Set(rows.map((r) => r.transaction_id)),
  ]);
  const payees = await repos.categoryMove.listPayeesDefaultingTo(sources.map((s) => s.id));
  return {
    ...figures(target, rows, new Set(reconciled), []),
    source_ids: sources.map((s) => s.id),
    payee_default_count: payees.length,
  };
}

/**
 * Merge categories into `targetId` atomically: move every split of the sources, repoint payee
 * defaults, close the sources and record `category_merges`. Earlier merges into a source are
 * repointed to the final target, so there are no chains and no cycles.
 */
export async function mergeCategories(
  repos: Repositories,
  sourceIds: readonly number[],
  targetId: number,
): Promise<CategoryMergeResult> {
  const { target, sources } = await mergeContext(repos, sourceIds, targetId);
  const ids = sources.map((s) => s.id);
  const rows = await repos.categoryMove.listSplitsByAccount(ids);
  const payees = await repos.categoryMove.listPayeesDefaultingTo(ids);
  const merges = await repos.categoryMove.listMerges();

  const touched = new Set<number>([...ids, target.id]);
  for (const m of merges) if (ids.includes(m.target_id)) touched.add(m.source_id);
  const before = merges.filter((m) => touched.has(m.source_id));

  const move = repos.categoryMove;
  const statements: BatchStatement[] = [
    ...move.moveAllSplits(ids, target.id),
    ...move.repointPayeeDefaults(ids, target.id),
    // A stale row whose source is the new target would point the target at itself.
    ...move.deleteMergeRows([target.id]),
    ...move.repointMergeTargets(ids, target.id),
  ];
  for (const s of sources) {
    statements.push(move.setArchived(s.id, true), move.upsertMerge(s.id, target.id));
  }
  await repos.batch(statements);

  return {
    moved_splits: rows.length,
    moved_transactions: new Set(rows.map((r) => r.transaction_id)).size,
    payee_defaults_repointed: payees.length,
    undo: {
      kind: "merge",
      target_id: target.id,
      source_ids: ids,
      splits: rows.map(undoSplit),
      payee_defaults: payees.map((p) => ({
        payee_id: p.id,
        previous_category_id: p.default_category_id,
      })),
      sources_archived_before: sources.map((s) => ({ account_id: s.id, archived: s.archived })),
      merge_rows_before: before,
      merge_rows_touched: [...touched],
    },
  };
}

/**
 * Undo a merge atomically: splits and payee defaults as in `undoCategoryMove`, each source's
 * earlier closed state, and the merge rows as they were before.
 */
export async function undoCategoryMerge(
  repos: Repositories,
  undo: CategoryMergeUndo,
): Promise<UndoResult> {
  const splits = await restoreSplits(repos, undo);
  const move = repos.categoryMove;
  const accountIds = new Set((await repos.ledger.listAccounts()).map((a) => a.id));
  const rowNow = new Map((await move.listMerges()).map((m) => [m.source_id, m.target_id]));
  // Only accounts whose merge row is still as this merge left it: a later merge or a reopen wins.
  const ours = new Set(
    undo.merge_rows_touched.filter(
      (id) =>
        accountIds.has(id) &&
        rowNow.get(id) === (id === undo.target_id ? undefined : undo.target_id),
    ),
  );
  const statements: BatchStatement[] = [
    ...splits.statements,
    ...(await restorePayeeDefaults(repos, undo.target_id, undo.payee_defaults)),
    ...undo.sources_archived_before
      .filter((s) => ours.has(s.account_id))
      .map((s) => move.setArchived(s.account_id, s.archived)),
    ...move.deleteMergeRows([...ours]),
    ...undo.merge_rows_before
      .filter((m) => ours.has(m.source_id) && accountIds.has(m.target_id))
      .map((m) => move.upsertMerge(m.source_id, m.target_id)),
  ];
  if (statements.length > 0) await repos.batch(statements);
  return { restored: splits.restored, changed_since: splits.changed_since };
}

// ---------------------------------------------------------------------------
// Imports follow merges
// ---------------------------------------------------------------------------

/**
 * Closed merged categories by id, each with the open category new postings go to. A merge is
 * followed only while the source is closed and the target is open.
 */
export async function loadMergeRedirects(
  repos: Pick<Repositories, "ledger" | "categoryMove">,
): Promise<Map<number, LedgerAccount>> {
  const [accounts, merges] = await Promise.all([
    repos.ledger.listAccounts(),
    repos.categoryMove.listMerges(),
  ]);
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const out = new Map<number, LedgerAccount>();
  for (const m of merges) {
    const source = byId.get(m.source_id);
    const target = byId.get(m.target_id);
    if (
      source !== undefined &&
      source.archived &&
      target !== undefined &&
      !target.archived &&
      target.type === "EXPENSE"
    ) {
      out.set(source.id, target);
    }
  }
  return out;
}

/** The plan text for an account whose new postings go to a merge target. */
export function mergeRedirectReason(target: LedgerAccount): string {
  return `merged into ${target.name}; new transactions post there`;
}
