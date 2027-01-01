/**
 * Change-set staging, per-item decisions, atomic commit with stale detection,
 * rejection and persistent undo.
 *
 * Splits are addressed by `(transaction_id, split_index)` (goal D7): the index is
 * the position among the transaction's splits ordered by split id ascending.
 * `updateTransaction` re-inserts splits (new ids) but keeps their order, which is
 * what makes the index stable. Amounts are never changed by any item; every item
 * carries a `guard` (split count + split amount) that is compared at commit and
 * undo, so reordered or inserted splits make the item stale.
 *
 * Items touching the same transaction are applied in `seq` order against the
 * evolving book: each item's stale check compares the book's current value with
 * the item's `before` (commit) or `after` (undo), which the previous item already
 * produced. Staging simulates the same evolution so a second item's `before` is
 * the first item's `after`.
 */
import { memoMatchesBook, memoToWrite } from "./check-number";
import type { Repositories } from "./index";
import type { NewSplit, NewTransaction, Transaction } from "./entities";
import { ReconciledTransactionError, reconciledEditViolation, updateTransaction } from "./ledger";
import {
  ChangeSetStateError,
  ProposalValidationError,
  StaleChangeError,
  type AssignTaxLinePayload,
  type ChangeItem,
  type ChangeItemKind,
  type ChangePayload,
  type ChangeSet,
  type EditSplitMemoPayload,
  type EditTransactionMemoPayload,
  type NewChangeItem,
  type ReconcileMarkPayload,
  type RecategorizeSplitPayload,
  type SetPayeePayload,
  type SplitGuard,
} from "./change-set-types";

const SPLIT_KINDS: ChangeItemKind[] = ["recategorize_split", "edit_split_memo", "reconcile_mark"];

function orderedSplits(transaction: Transaction) {
  return [...transaction.splits].sort((a, b) => a.id - b.id);
}

function guardOf(transaction: Transaction, index: number): SplitGuard {
  const splits = orderedSplits(transaction);
  return { split_count: splits.length, amount_cents: splits[index].amount_cents };
}

function sameGuard(a: SplitGuard, b: SplitGuard): boolean {
  return a.split_count === b.split_count && a.amount_cents === b.amount_cents;
}

// ---------------------------------------------------------------------------
// Staging
// ---------------------------------------------------------------------------

interface VirtualSplit {
  account_id: number;
  amount_cents: number;
  memo: string | null;
  reconcile_state: "n" | "c" | "y";
}
interface VirtualTx {
  check_number: string | null;
  memo: string | null;
  payee_id: number | null;
  payee_name: string | null;
  splits: VirtualSplit[];
}

export async function stageChangeSet(
  repos: Repositories,
  input: {
    title: string;
    origin: "agent" | "user";
    conversation_id: number | null;
    items: NewChangeItem[];
  },
): Promise<ChangeSet> {
  if (input.items.length === 0) {
    throw new ProposalValidationError("A change set needs at least one item.");
  }
  const fail = (index: number, message: string): never => {
    throw new ProposalValidationError(`Item index ${index}: ${message}`);
  };
  const virtualTx = new Map<number, VirtualTx>();
  const virtualTax = new Map<number, number | null>();
  const payeeNames = new Map<number, string>();

  async function payeeName(id: number | null): Promise<string | null> {
    if (id === null) return null;
    const cached = payeeNames.get(id);
    if (cached !== undefined) return cached;
    const payee = await repos.payees.get(id);
    if (payee === null) return null;
    payeeNames.set(id, payee.name);
    return payee.name;
  }

  async function loadTx(index: number, transactionId: number | null): Promise<VirtualTx> {
    if (transactionId === null) return fail(index, "transaction_id is required.");
    const existing = virtualTx.get(transactionId);
    if (existing !== undefined) return existing;
    const transaction = await repos.ledger.getTransaction(transactionId);
    if (transaction === null) return fail(index, `transaction ${transactionId} does not exist.`);
    const loaded: VirtualTx = {
      memo: transaction.memo,
      check_number: transaction.check_number,
      payee_id: transaction.payee_id,
      payee_name: await payeeName(transaction.payee_id),
      splits: orderedSplits(transaction).map((s) => ({
        account_id: s.account_id,
        amount_cents: s.amount_cents,
        memo: s.memo,
        reconcile_state: s.reconcile_state,
      })),
    };
    virtualTx.set(transactionId, loaded);
    return loaded;
  }

  function splitAt(index: number, vtx: VirtualTx, splitIndex: number | null): number {
    if (splitIndex === null || !Number.isInteger(splitIndex)) {
      return fail(index, "split_index is required.");
    }
    if (splitIndex < 0 || splitIndex >= vtx.splits.length) {
      return fail(
        index,
        `split_index ${splitIndex} is out of range (transaction has ${vtx.splits.length} splits).`,
      );
    }
    return splitIndex;
  }

  /** Reject only when the resulting edit would be refused by the ledger's reconciled rule. */
  function requireUnlocked(index: number, vtx: VirtualTx, recategorize?: [number, number]): void {
    const next = vtx.splits.map((s) => ({ ...s }));
    if (recategorize !== undefined) next[recategorize[0]].account_id = recategorize[1];
    if (reconciledEditViolation({ date: "", splits: vtx.splits }, { date: "", splits: next })) {
      fail(index, "the transaction is reconciled and cannot be changed.");
    }
  }

  function bookGuard(vtx: VirtualTx, splitIndex: number): SplitGuard {
    return { split_count: vtx.splits.length, amount_cents: vtx.splits[splitIndex].amount_cents };
  }

  function requireGuard(index: number, label: string, supplied: unknown, book: SplitGuard): void {
    const g = supplied as SplitGuard | undefined;
    if (g === undefined || g === null || !sameGuard(g, book)) {
      fail(index, `${label} guard does not match the book.`);
    }
  }

  const staged: NewChangeItem[] = [];
  for (let i = 0; i < input.items.length; i++) {
    const item = input.items[i];
    switch (item.kind) {
      case "recategorize_split": {
        const vtx = await loadTx(i, item.transaction_id);
        const at = splitAt(i, vtx, item.split_index);
        const before = item.before as RecategorizeSplitPayload;
        const after = item.after as RecategorizeSplitPayload;
        const current = vtx.splits[at].account_id;
        if (before.account_id !== current) {
          fail(i, "before.account_id does not match the split's current account.");
        }
        if (item.account_id !== current) {
          fail(i, "account_id does not match the split's account.");
        }
        const guard = bookGuard(vtx, at);
        requireGuard(i, "before", before.guard, guard);
        requireGuard(i, "after", after.guard, guard);
        const target = await repos.ledger.getAccount(after.account_id);
        if (target === null) fail(i, `account ${after.account_id} does not exist.`);
        if (target!.archived) fail(i, `account "${target!.name}" is closed.`);
        if (target!.placeholder) fail(i, `account "${target!.name}" is a placeholder.`);
        if (after.account_id === current) fail(i, "the target account equals the current account.");
        requireUnlocked(i, vtx, [at, after.account_id]);
        vtx.splits[at].account_id = after.account_id;
        staged.push({
          ...item,
          before: { account_id: current, guard },
          after: { account_id: after.account_id, guard },
        });
        break;
      }
      case "edit_transaction_memo": {
        const vtx = await loadTx(i, item.transaction_id);
        requireUnlocked(i, vtx);
        const before = item.before as EditTransactionMemoPayload;
        const after = item.after as EditTransactionMemoPayload;
        if (!memoMatchesBook(before.memo, vtx.memo, vtx.check_number))
          fail(i, "before.memo does not match the book.");
        const next: EditTransactionMemoPayload = { memo: after.memo };
        const prev: EditTransactionMemoPayload = { memo: vtx.memo };
        vtx.memo = after.memo;
        staged.push({ ...item, before: prev, after: next });
        break;
      }
      case "edit_split_memo": {
        const vtx = await loadTx(i, item.transaction_id);
        requireUnlocked(i, vtx);
        const at = splitAt(i, vtx, item.split_index);
        const before = item.before as EditSplitMemoPayload;
        const after = item.after as EditSplitMemoPayload;
        if (before.memo !== vtx.splits[at].memo) {
          fail(i, "before.memo does not match the book.");
        }
        const guard = bookGuard(vtx, at);
        requireGuard(i, "before", before.guard, guard);
        requireGuard(i, "after", after.guard, guard);
        const prevMemo = vtx.splits[at].memo;
        vtx.splits[at].memo = after.memo;
        staged.push({
          ...item,
          before: { memo: prevMemo, guard },
          after: { memo: after.memo, guard },
        });
        break;
      }
      case "set_payee": {
        const vtx = await loadTx(i, item.transaction_id);
        requireUnlocked(i, vtx);
        const before = item.before as SetPayeePayload;
        const after = item.after as SetPayeePayload;
        if (before.payee_id !== vtx.payee_id || before.payee_name !== vtx.payee_name) {
          fail(i, "before payee does not match the book.");
        }
        let nextName: string | null;
        if (after.payee_id !== null) {
          const payee = await repos.payees.get(after.payee_id);
          if (payee === null) fail(i, `payee ${after.payee_id} does not exist.`);
          if (payee!.archived) fail(i, `payee "${payee!.name}" is archived.`);
          nextName = payee!.name;
        } else if (after.payee_name !== null) {
          nextName = after.payee_name.trim();
          if (nextName === "") fail(i, "payee_name must not be empty.");
        } else {
          nextName = null;
        }
        const prev: SetPayeePayload = { payee_id: vtx.payee_id, payee_name: vtx.payee_name };
        vtx.payee_id = after.payee_id;
        vtx.payee_name = nextName;
        staged.push({
          ...item,
          before: prev,
          after: { payee_id: after.payee_id, payee_name: nextName },
        });
        break;
      }
      case "assign_tax_line": {
        if (item.account_id === null) fail(i, "account_id is required.");
        const accountId = item.account_id as number;
        const account = await repos.ledger.getAccount(accountId);
        if (account === null) fail(i, `account ${accountId} does not exist.`);
        if (account!.archived) fail(i, `account "${account!.name}" is closed.`);
        const before = item.before as AssignTaxLinePayload;
        const after = item.after as AssignTaxLinePayload;
        let current = virtualTax.get(accountId);
        if (current === undefined) current = await repos.taxLines.getAccountTaxLine(accountId);
        if (before.tax_line_id !== current) fail(i, "before tax line does not match the book.");
        if (after.tax_line_id !== null) {
          const lines = await repos.taxLines.list();
          if (!lines.some((l) => l.id === after.tax_line_id)) {
            fail(i, `tax line ${after.tax_line_id} does not exist or is archived.`);
          }
        }
        virtualTax.set(accountId, after.tax_line_id);
        staged.push({
          ...item,
          before: { tax_line_id: current },
          after: { tax_line_id: after.tax_line_id },
        });
        break;
      }
      case "reconcile_mark": {
        const vtx = await loadTx(i, item.transaction_id);
        const at = splitAt(i, vtx, item.split_index);
        const before = item.before as ReconcileMarkPayload;
        const after = item.after as ReconcileMarkPayload;
        if (before.reconcile_state !== "n" || after.reconcile_state !== "c") {
          fail(i, "only an n -> c reconcile mark is allowed.");
        }
        if (vtx.splits[at].reconcile_state !== "n") {
          fail(i, "the split's reconcile state is not n.");
        }
        const guard = bookGuard(vtx, at);
        requireGuard(i, "before", before.guard, guard);
        requireGuard(i, "after", after.guard, guard);
        vtx.splits[at].reconcile_state = "c";
        staged.push({
          ...item,
          before: { reconcile_state: "n", guard },
          after: { reconcile_state: "c", guard },
        });
        break;
      }
      default:
        fail(i, `unknown kind "${String((item as { kind: unknown }).kind)}".`);
    }
  }
  return repos.changeSets.insert({
    title: input.title,
    origin: input.origin,
    conversation_id: input.conversation_id,
    items: staged,
  });
}

// ---------------------------------------------------------------------------
// Decisions, reject
// ---------------------------------------------------------------------------

async function requireSet(repos: Repositories, id: number): Promise<ChangeSet> {
  const set = await repos.changeSets.get(id);
  if (set === null) throw new ChangeSetStateError(`Change set ${id} does not exist.`);
  return set;
}

export async function decideItems(
  repos: Repositories,
  changeSetId: number,
  decisions: { item_id: number; decision: "accepted" | "rejected" }[],
): Promise<ChangeSet> {
  // The repository refuses non-staged sets (ChangeSetStateError) and unknown item ids.
  await repos.changeSets.setDecisions(changeSetId, decisions);
  return requireSet(repos, changeSetId);
}

export async function rejectChangeSet(
  repos: Repositories,
  changeSetId: number,
): Promise<ChangeSet> {
  await repos.changeSets.markRejected(changeSetId, new Date().toISOString());
  return requireSet(repos, changeSetId);
}

/**
 * Delete proposals from the list (any status). Applied changes stay in the ledger; a deleted
 * committed set just can no longer be undone. Returns how many sets were removed.
 */
export async function deleteChangeSets(
  repos: Repositories,
  changeSetIds: number[],
): Promise<number> {
  return repos.changeSets.delete(changeSetIds);
}

// ---------------------------------------------------------------------------
// Apply (commit and undo share one routine)
// ---------------------------------------------------------------------------

type Outcome = "ok" | "changed" | "reconciled";

function toNewTransaction(transaction: Transaction): NewTransaction {
  return {
    date: transaction.date,
    payee_id: transaction.payee_id,
    memo: transaction.memo,
    check_number: transaction.check_number,
    source: transaction.source,
    external_ref: transaction.external_ref,
    source_sheet: transaction.source_sheet,
    source_row: transaction.source_row,
    source_col: transaction.source_col,
    occurrence_index: transaction.occurrence_index,
    import_account_id: transaction.import_account_id,
    import_amount_cents: transaction.import_amount_cents,
    splits: orderedSplits(transaction).map((s): NewSplit => ({
      account_id: s.account_id,
      amount_cents: s.amount_cents,
      memo: s.memo,
      // updateTransaction carries reconcile_state; copying keeps every state unchanged.
      reconcile_state: s.reconcile_state,
    })),
  };
}

/**
 * Move one item's target from `from` (expected current value) to `to`. Writes
 * nothing and returns "changed"/"reconciled" when the book does not match.
 */
async function applyOne(
  repos: Repositories,
  item: ChangeItem,
  from: ChangePayload,
  to: ChangePayload,
  committing: boolean,
): Promise<Outcome> {
  if (item.kind === "assign_tax_line") {
    if (item.account_id === null) return "changed";
    const current = await repos.taxLines.getAccountTaxLine(item.account_id);
    if (current !== (from as AssignTaxLinePayload).tax_line_id) return "changed";
    await repos.taxLines.setAccountTaxLine(
      item.account_id,
      (to as AssignTaxLinePayload).tax_line_id,
    );
    return "ok";
  }
  if (item.transaction_id === null) return "changed";
  const transaction = await repos.ledger.getTransaction(item.transaction_id);
  if (transaction === null) return "changed";
  const splits = orderedSplits(transaction);
  // A stale item on a transaction with a reconciled split says so: the person must unreconcile
  // it first, whatever else moved.
  const stale: Outcome = splits.some((sp) => sp.reconcile_state === "y") ? "reconciled" : "changed";
  let at = -1;
  if (SPLIT_KINDS.includes(item.kind)) {
    at = item.split_index ?? -1;
    if (at < 0 || at >= splits.length) return stale;
    const guard = (from as { guard: SplitGuard }).guard;
    if (!sameGuard(guard, guardOf(transaction, at))) return stale;
  }

  if (item.kind === "reconcile_mark") {
    const f = from as ReconcileMarkPayload;
    const t = to as ReconcileMarkPayload;
    // Only the targeted split matters; the setter changes 0 rows when its state differs.
    const changed = await repos.ledger.setSplitReconcileState(
      splits[at].id,
      f.reconcile_state,
      t.reconcile_state,
    );
    return changed === 1 ? "ok" : "changed";
  }

  const next = toNewTransaction(transaction);
  switch (item.kind) {
    case "recategorize_split": {
      if (splits[at].account_id !== (from as RecategorizeSplitPayload).account_id) return stale;
      // Both directions: the account the split moves onto must still be usable (an undo onto a
      // closed or placeholder account would otherwise fail inside the ledger, not as stale).
      const target = await repos.ledger.getAccount((to as RecategorizeSplitPayload).account_id);
      if (target === null || target.archived || target.placeholder) return stale;
      next.splits[at].account_id = (to as RecategorizeSplitPayload).account_id;
      break;
    }
    case "edit_transaction_memo": {
      const fromMemo = (from as EditTransactionMemoPayload).memo;
      const toMemo = (to as EditTransactionMemoPayload).memo;
      const exact = fromMemo === transaction.memo;
      if (!exact && !memoMatchesBook(fromMemo, transaction.memo, transaction.check_number)) {
        return stale;
      }
      if (committing) {
        // Commit. Clean the written memo only when the stored memo matched through the removed
        // number text; keep the book's real memo so undo can bring it back exactly.
        next.memo = exact ? toMemo : memoToWrite(toMemo, transaction.check_number);
        if (!exact) {
          await repos.changeSets.setItemAfter(item.id, {
            ...(item.after as EditTransactionMemoPayload),
            restore_memo: transaction.memo,
          });
        }
      } else {
        // Undo: a memo saved at commit is written back exactly; a set committed before that was
        // saved keeps the old rule (clean only when the match went through the removed text).
        const saved = (from as EditTransactionMemoPayload).restore_memo;
        next.memo =
          saved !== undefined
            ? saved
            : exact
              ? toMemo
              : memoToWrite(toMemo, transaction.check_number);
      }
      break;
    }
    case "edit_split_memo": {
      if (splits[at].memo !== (from as EditSplitMemoPayload).memo) return stale;
      next.splits[at].memo = (to as EditSplitMemoPayload).memo;
      break;
    }
    case "set_payee": {
      if (transaction.payee_id !== (from as SetPayeePayload).payee_id) return stale;
      const target = to as SetPayeePayload;
      let payeeId = target.payee_id;
      if (committing && payeeId === null && target.payee_name !== null) {
        // F8: reuse a payee of the same name (ignoring case) created since the proposal.
        const wanted = target.payee_name.trim().toLowerCase();
        const existing = (await repos.payees.list({ includeArchived: true }))
          .filter((p) => p.name.trim().toLowerCase() === wanted)
          .sort((a, b) => Number(a.archived) - Number(b.archived) || a.id - b.id)[0];
        if (existing?.archived) return stale;
        const created = existing ?? (await repos.payees.insert({ name: target.payee_name }));
        payeeId = created.id;
        await repos.changeSets.setItemAfter(item.id, {
          payee_id: created.id,
          payee_name: target.payee_name,
        });
      }
      next.payee_id = payeeId;
      break;
    }
    default:
      return stale;
  }
  try {
    await updateTransaction(repos.ledger, transaction.id, next);
  } catch (error) {
    if (error instanceof ReconciledTransactionError) return "reconciled";
    throw error;
  }
  return "ok";
}

function staleError(changed: number[], reconciled: number[], verb: string): StaleChangeError {
  const parts: string[] = [];
  if (changed.length > 0) {
    parts.push(`item ${changed.join(", ")} changed since it was proposed`);
  }
  if (reconciled.length > 0) {
    parts.push(`item ${reconciled.join(", ")} touches a reconciled transaction`);
  }
  return new StaleChangeError(
    [...changed, ...reconciled].sort((a, b) => a - b),
    `Cannot ${verb}: ${parts.join("; ")}.`,
  );
}

export async function commitChangeSet(
  repos: Repositories,
  changeSetId: number,
): Promise<ChangeSet> {
  return repos.withTransaction(async (tx) => {
    const set = await requireSet(tx, changeSetId);
    if (set.status !== "staged") {
      throw new ChangeSetStateError(
        `Change set ${changeSetId} is ${set.status}; only staged sets can be committed.`,
      );
    }
    const accepted = set.items
      .filter((i) => i.decision === "accepted")
      .sort((a, b) => a.seq - b.seq);
    if (accepted.length === 0) throw new ChangeSetStateError("Nothing accepted to commit");
    const changed: number[] = [];
    const reconciled: number[] = [];
    for (const item of accepted) {
      const outcome = await applyOne(tx, item, item.before, item.after, true);
      if (outcome === "changed") changed.push(item.id);
      else if (outcome === "reconciled") reconciled.push(item.id);
    }
    if (changed.length > 0 || reconciled.length > 0) {
      throw staleError(changed, reconciled, "commit");
    }
    await tx.changeSets.markCommitted(
      changeSetId,
      accepted.map((i) => i.id),
      new Date().toISOString(),
    );
    return requireSet(tx, changeSetId);
  });
}

/**
 * Undo restores `before` in reverse seq order. A payee created by the commit is
 * deliberately left in place (it may now be referenced elsewhere).
 */
export async function undoChangeSet(repos: Repositories, changeSetId: number): Promise<ChangeSet> {
  return repos.withTransaction(async (tx) => {
    const set = await requireSet(tx, changeSetId);
    if (set.status !== "committed") {
      throw new ChangeSetStateError(
        `Change set ${changeSetId} is ${set.status}; only committed sets can be undone.`,
      );
    }
    const applied = set.items.filter((i) => i.applied).sort((a, b) => b.seq - a.seq);
    const changed: number[] = [];
    const reconciled: number[] = [];
    for (const item of applied) {
      const outcome = await applyOne(tx, item, item.after, item.before, false);
      if (outcome === "changed") changed.push(item.id);
      else if (outcome === "reconciled") reconciled.push(item.id);
    }
    if (changed.length > 0 || reconciled.length > 0) {
      throw staleError(changed, reconciled, "undo");
    }
    await tx.changeSets.markUndone(changeSetId, new Date().toISOString());
    return requireSet(tx, changeSetId);
  });
}

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

export function describeChangeItem(
  item: ChangeItem,
  names: {
    accounts: Map<number, string>;
    payees: Map<number, string>;
    taxLines: Map<number, string>;
  },
): { label: string; before: string; after: string } {
  const none = "(none)";
  const account = (id: number): string => names.accounts.get(id) ?? `Account ${id}`;
  const memo = (m: string | null): string => (m === null || m === "" ? none : m);
  switch (item.kind) {
    case "recategorize_split": {
      const b = item.before as RecategorizeSplitPayload;
      const a = item.after as RecategorizeSplitPayload;
      return {
        label: "Recategorize split",
        before: account(b.account_id),
        after: account(a.account_id),
      };
    }
    case "edit_transaction_memo":
      return {
        label: "Edit transaction memo",
        before: memo((item.before as EditTransactionMemoPayload).memo),
        after: memo((item.after as EditTransactionMemoPayload).memo),
      };
    case "edit_split_memo":
      return {
        label: "Edit split memo",
        before: memo((item.before as EditSplitMemoPayload).memo),
        after: memo((item.after as EditSplitMemoPayload).memo),
      };
    case "set_payee": {
      const label = (p: SetPayeePayload, isNew: boolean): string => {
        if (p.payee_id !== null)
          return names.payees.get(p.payee_id) ?? p.payee_name ?? `Payee ${p.payee_id}`;
        if (p.payee_name !== null) return isNew ? `${p.payee_name} (new payee)` : p.payee_name;
        return none;
      };
      return {
        label: "Set payee",
        before: label(item.before as SetPayeePayload, false),
        after: label(item.after as SetPayeePayload, true),
      };
    }
    case "assign_tax_line": {
      const line = (id: number | null): string =>
        id === null ? none : (names.taxLines.get(id) ?? `Tax line ${id}`);
      return {
        label: "Assign tax line",
        before: line((item.before as AssignTaxLinePayload).tax_line_id),
        after: line((item.after as AssignTaxLinePayload).tax_line_id),
      };
    }
    case "reconcile_mark":
      return { label: "Mark split cleared", before: "Not cleared", after: "Cleared" };
  }
}
