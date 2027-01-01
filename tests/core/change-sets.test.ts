import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ChangeSetStateError,
  ForeignKeyViolationError,
  ProposalValidationError,
  ReconciledTransactionError,
  StaleChangeError,
  commitChangeSet,
  decideItems,
  describeChangeItem,
  rejectChangeSet,
  stageChangeSet,
  undoChangeSet,
  updateTransaction,
  type ChangeSet,
  type NewChangeItem,
  type SplitGuard,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let bank: number;
let savings: number;
let food: number;
let dining: number;
let rootExpense: number;
let txFood: number; // bank -500 / food 500
let txMulti: number; // bank -1000 / food 600 / dining 400
let txTransfer: number; // bank -300 / savings 300
let txMixed: number; // bank -200 (c) / bank -100 (n) / food 300
let taxA: number;
let taxB: number;

beforeEach(async () => {
  t = openTestDb();
  const ledger = t.repos.ledger;
  const asset = (await ledger.getSystemAccount("root_asset"))!;
  const expense = (await ledger.getSystemAccount("root_expense"))!;
  rootExpense = expense.id;
  bank = (
    await ledger.insertAccount({
      name: "Bank",
      type: "ASSET",
      subtype: "bank",
      parent_id: asset.id,
    })
  ).id;
  savings = (
    await ledger.insertAccount({
      name: "Savings",
      type: "ASSET",
      subtype: "bank",
      parent_id: asset.id,
    })
  ).id;
  food = (await ledger.insertAccount({ name: "Food", type: "EXPENSE", parent_id: expense.id })).id;
  dining = (await ledger.insertAccount({ name: "Dining", type: "EXPENSE", parent_id: expense.id }))
    .id;
  const lines = await t.repos.taxLines.list();
  taxA = lines[0].id;
  taxB = lines[1].id;
  txFood = (
    await ledger.insertTransaction({
      date: "2026-01-05",
      memo: "orig",
      splits: [
        { account_id: bank, amount_cents: -500, memo: "s0" },
        { account_id: food, amount_cents: 500, memo: "s1" },
      ],
    })
  ).id;
  txMulti = (
    await ledger.insertTransaction({
      date: "2026-01-06",
      memo: "multi",
      splits: [
        { account_id: bank, amount_cents: -1000 },
        { account_id: food, amount_cents: 600 },
        { account_id: dining, amount_cents: 400 },
      ],
    })
  ).id;
  txTransfer = (
    await ledger.insertTransaction({
      date: "2026-01-07",
      memo: "xfer",
      splits: [
        { account_id: bank, amount_cents: -300 },
        { account_id: savings, amount_cents: 300 },
      ],
    })
  ).id;
  txMixed = (
    await ledger.insertTransaction({
      date: "2026-01-08",
      memo: "mixed",
      splits: [
        { account_id: bank, amount_cents: -200, reconcile_state: "c" },
        { account_id: bank, amount_cents: -100, reconcile_state: "n" },
        { account_id: food, amount_cents: 300 },
      ],
    })
  ).id;
});

afterEach(() => t.close());

async function snap(id: number) {
  const tx = (await t.repos.ledger.getTransaction(id))!;
  return {
    id: tx.id,
    date: tx.date,
    memo: tx.memo,
    payee_id: tx.payee_id,
    splits: [...tx.splits].sort((a, b) => a.id - b.id).map(({ id: _id, ...rest }) => rest), // eslint-disable-line @typescript-eslint/no-unused-vars
  };
}

async function snapAll() {
  return [await snap(txFood), await snap(txMulti), await snap(txTransfer), await snap(txMixed)];
}

async function guard(txId: number, index: number): Promise<SplitGuard> {
  const tx = (await t.repos.ledger.getTransaction(txId))!;
  const splits = [...tx.splits].sort((a, b) => a.id - b.id);
  return { split_count: splits.length, amount_cents: splits[index].amount_cents };
}

async function recat(
  txId: number,
  index: number,
  from: number,
  to: number,
): Promise<NewChangeItem> {
  const g = await guard(txId, index);
  return {
    kind: "recategorize_split",
    transaction_id: txId,
    split_index: index,
    account_id: from,
    before: { account_id: from, guard: g },
    after: { account_id: to, guard: g },
  };
}
function txMemo(txId: number, from: string | null, to: string | null): NewChangeItem {
  return {
    kind: "edit_transaction_memo",
    transaction_id: txId,
    split_index: null,
    account_id: null,
    before: { memo: from },
    after: { memo: to },
  };
}
async function splitMemo(
  txId: number,
  index: number,
  from: string | null,
  to: string | null,
): Promise<NewChangeItem> {
  const g = await guard(txId, index);
  return {
    kind: "edit_split_memo",
    transaction_id: txId,
    split_index: index,
    account_id: null,
    before: { memo: from, guard: g },
    after: { memo: to, guard: g },
  };
}
function payeeItem(
  txId: number,
  before: { payee_id: number | null; payee_name: string | null },
  after: { payee_id: number | null; payee_name: string | null },
): NewChangeItem {
  return {
    kind: "set_payee",
    transaction_id: txId,
    split_index: null,
    account_id: null,
    before,
    after,
  };
}
function taxItem(accountId: number, from: number | null, to: number | null): NewChangeItem {
  return {
    kind: "assign_tax_line",
    transaction_id: null,
    split_index: null,
    account_id: accountId,
    before: { tax_line_id: from },
    after: { tax_line_id: to },
  };
}
async function mark(txId: number, index: number): Promise<NewChangeItem> {
  const g = await guard(txId, index);
  return {
    kind: "reconcile_mark",
    transaction_id: txId,
    split_index: index,
    account_id: null,
    before: { reconcile_state: "n", guard: g },
    after: { reconcile_state: "c", guard: g },
  };
}

function stage(items: NewChangeItem[]): Promise<ChangeSet> {
  return stageChangeSet(t.repos, { title: "T", origin: "agent", conversation_id: null, items });
}
async function acceptAll(set: ChangeSet): Promise<ChangeSet> {
  return decideItems(
    t.repos,
    set.id,
    set.items.map((i) => ({ item_id: i.id, decision: "accepted" as const })),
  );
}
async function stageAccept(items: NewChangeItem[]): Promise<ChangeSet> {
  return acceptAll(await stage(items));
}
async function setYSplit(txId: number, index: number): Promise<void> {
  const tx = (await t.repos.ledger.getTransaction(txId))!;
  const id = [...tx.splits].sort((a, b) => a.id - b.id)[index].id;
  await t.db.execute("UPDATE splits SET reconcile_state = 'y' WHERE id = ?", [id]);
}
async function setCSplit(txId: number, index: number): Promise<void> {
  const tx = (await t.repos.ledger.getTransaction(txId))!;
  const id = [...tx.splits].sort((a, b) => a.id - b.id)[index].id;
  await t.db.execute("UPDATE splits SET reconcile_state = 'c' WHERE id = ?", [id]);
}
async function setCount(): Promise<number> {
  return (await t.repos.changeSets.list()).length;
}
async function stateOf(txId: number): Promise<string[]> {
  const tx = (await t.repos.ledger.getTransaction(txId))!;
  return [...tx.splits].sort((a, b) => a.id - b.id).map((s) => s.reconcile_state);
}

describe("stage validation", () => {
  it("refuses an empty set", async () => {
    await expect(stage([])).rejects.toThrow(ProposalValidationError);
    expect(await setCount()).toBe(0);
  });

  it("names the failing item index and inserts nothing", async () => {
    const good = await recat(txFood, 1, food, dining);
    const bad = await recat(txFood, 1, food, dining);
    (bad.after as { account_id: number }).account_id = 99999;
    await expect(stage([good, bad])).rejects.toThrow(/Item index 1:/);
    expect(await setCount()).toBe(0);
  });

  it("refuses unknown transactions and out-of-range split indexes", async () => {
    const item = txMemo(99999, null, "x");
    await expect(stage([item])).rejects.toThrow(/does not exist/);
    const outOfRange = await recat(txFood, 1, food, dining);
    outOfRange.split_index = 2;
    await expect(stage([outOfRange])).rejects.toThrow(/out of range/);
    const negative = await recat(txFood, 1, food, dining);
    negative.split_index = -1;
    await expect(stage([negative])).rejects.toThrow(/out of range/);
  });

  it("validates the recategorize target and before", async () => {
    await expect(stage([await recat(txFood, 1, food, rootExpense)])).rejects.toThrow(/placeholder/);
    await expect(stage([await recat(txFood, 1, food, food)])).rejects.toThrow(/equals the current/);
    await expect(stage([await recat(txFood, 1, dining, food)])).rejects.toThrow(
      /before.account_id/,
    );
    await t.repos.ledger.updateAccount(dining, { archived: true });
    await expect(stage([await recat(txFood, 1, food, dining)])).rejects.toThrow(/is closed/);
    expect(await setCount()).toBe(0);
  });

  it("takes before from the book; a differing before or guard is an error", async () => {
    await expect(stage([txMemo(txFood, "wrong", "x")])).rejects.toThrow(/before.memo/);
    await expect(
      stage([
        payeeItem(txFood, { payee_id: 5, payee_name: "z" }, { payee_id: null, payee_name: "N" }),
      ]),
    ).rejects.toThrow(/before payee/);
    await expect(stage([await splitMemo(txFood, 0, "wrong", "x")])).rejects.toThrow(/before.memo/);
    const badGuard = await recat(txFood, 1, food, dining);
    (badGuard.before as { guard: SplitGuard }).guard = { split_count: 2, amount_cents: 501 };
    await expect(stage([badGuard])).rejects.toThrow(/guard/);
    await expect(stage([taxItem(food, taxA, taxB)])).rejects.toThrow(/before tax line/);
  });

  async function refuses(items: NewChangeItem[], message: string): Promise<void> {
    await expect(stage(items)).rejects.toThrow(new ProposalValidationError(message));
    expect(await setCount()).toBe(0);
  }

  it("refuses an after guard that differs from the book", async () => {
    const item = await recat(txFood, 1, food, dining);
    (item.after as { guard: SplitGuard }).guard = { split_count: 2, amount_cents: 1 };
    await refuses([item], "Item index 0: after guard does not match the book.");
  });

  it("refuses a recategorize item whose account_id differs from the split's account", async () => {
    const item = await recat(txFood, 1, food, dining);
    item.account_id = dining;
    await refuses([item], "Item index 0: account_id does not match the split's account.");
  });

  it("refuses assign_tax_line on an archived account", async () => {
    await t.repos.ledger.updateAccount(food, { archived: true });
    await refuses([taxItem(food, null, taxA)], 'Item index 0: account "Food" is closed.');
  });

  it("refuses an archived tax line", async () => {
    await t.db.execute("UPDATE tax_lines SET archived = 1 WHERE id = ?", [taxA]);
    await refuses(
      [taxItem(food, null, taxA)],
      `Item index 0: tax line ${taxA} does not exist or is archived.`,
    );
  });

  it("refuses a set_payee before that differs only in payee_name", async () => {
    await refuses(
      [
        payeeItem(
          txFood,
          { payee_id: null, payee_name: "ghost" },
          { payee_id: null, payee_name: "N" },
        ),
      ],
      "Item index 0: before payee does not match the book.",
    );
  });

  it("refuses an empty or whitespace new payee name", async () => {
    await refuses(
      [
        payeeItem(
          txFood,
          { payee_id: null, payee_name: null },
          { payee_id: null, payee_name: "   " },
        ),
      ],
      "Item index 0: payee_name must not be empty.",
    );
  });

  it("refuses a missing transaction_id", async () => {
    const item = txMemo(txFood, "orig", "x");
    item.transaction_id = null;
    await refuses([item], "Item index 0: transaction_id is required.");
  });

  it("refuses a null or non-integer split_index", async () => {
    const nullIndex = await recat(txFood, 1, food, dining);
    nullIndex.split_index = null;
    await refuses([nullIndex], "Item index 0: split_index is required.");
    const fractional = await recat(txFood, 1, food, dining);
    fractional.split_index = 1.5;
    await refuses([fractional], "Item index 0: split_index is required.");
  });

  it("refuses an unknown kind", async () => {
    const item = txMemo(txFood, "orig", "x");
    (item as { kind: string }).kind = "bogus";
    await refuses([item], 'Item index 0: unknown kind "bogus".');
  });

  it("refuses a reconcile_mark whose guard differs from the book", async () => {
    const item = await mark(txFood, 0);
    (item.before as { guard: SplitGuard }).guard = { split_count: 2, amount_cents: 1 };
    await refuses([item], "Item index 0: before guard does not match the book.");
  });

  it("refuses recategorizing the reconciled split itself", async () => {
    const item = await recat(txFood, 0, bank, savings);
    await setYSplit(txFood, 0);
    await refuses([item], "Item index 0: the transaction is reconciled and cannot be changed.");
  });

  it("stages edit_split_memo on a reconciled transaction (memo cannot change a balance)", async () => {
    const item = await splitMemo(txFood, 1, "s1", "x");
    await setYSplit(txFood, 0);
    await expect(stage([item])).resolves.toBeDefined();
  });

  it("validates payees and tax lines", async () => {
    await expect(
      stage([
        payeeItem(
          txFood,
          { payee_id: null, payee_name: null },
          { payee_id: 4242, payee_name: null },
        ),
      ]),
    ).rejects.toThrow(/payee 4242 does not exist/);
    const archived = await t.repos.payees.insert({ name: "Gone" });
    await t.repos.payees.archive(archived.id);
    await expect(
      stage([
        payeeItem(
          txFood,
          { payee_id: null, payee_name: null },
          { payee_id: archived.id, payee_name: null },
        ),
      ]),
    ).rejects.toThrow(/archived/);
    await expect(stage([taxItem(food, null, 987654)])).rejects.toThrow(/tax line/);
    const noAccount = taxItem(food, null, taxA);
    noAccount.account_id = null;
    await expect(stage([noAccount])).rejects.toThrow(/account_id is required/);
    await expect(stage([taxItem(99999, null, taxA)])).rejects.toThrow(/does not exist/);
  });

  it("allows only n -> c reconcile marks on an n split", async () => {
    const wrong = await mark(txFood, 0);
    (wrong.after as { reconcile_state: string }).reconcile_state = "n";
    await expect(stage([wrong])).rejects.toThrow(/only an n -> c/);
    await expect(stage([await mark(txMixed, 0)])).rejects.toThrow(/not n/);
  });

  it("stages recategorize/memo/payee items on a reconciled transaction but refuses the reconciled split", async () => {
    await setYSplit(txFood, 0);
    await expect(stage([txMemo(txFood, "orig", "x")])).resolves.toBeDefined();
    await expect(stage([await recat(txFood, 1, food, dining)])).resolves.toBeDefined();
    await expect(
      stage([
        payeeItem(
          txFood,
          { payee_id: null, payee_name: null },
          { payee_id: null, payee_name: "P" },
        ),
      ]),
    ).resolves.toBeDefined();
    await expect(stage([await recat(txFood, 0, bank, savings)])).rejects.toThrow(/reconciled/);
    expect(await setCount()).toBe(3);
  });

  it("applies a recategorize-only item on a reconciled transaction and keeps the split y", async () => {
    await setYSplit(txFood, 0);
    const set = await stageAccept([await recat(txFood, 1, food, dining)]);
    await commitChangeSet(t.repos, set.id);
    const after = await snap(txFood);
    expect(after.splits[1].account_id).toBe(dining);
    expect(await stateOf(txFood)).toEqual(["y", "n"]);
  });

  it("simulates earlier items so a second item on the same split chains", async () => {
    const first = await recat(txFood, 1, food, dining);
    const second = await recat(txFood, 1, dining, food);
    const set = await stage([first, second]);
    expect(set.items.map((i) => i.seq)).toEqual([1, 2]);
    await expect(stage([first, await recat(txFood, 1, food, dining)])).rejects.toThrow(
      /before.account_id/,
    );
  });
});

describe("commit and undo per kind", () => {
  it("recategorize: exact before/after, amounts unchanged, undo restores", async () => {
    const before = await snapAll();
    const set = await stageAccept([await recat(txMulti, 2, dining, food)]);
    const committed = await commitChangeSet(t.repos, set.id);
    expect(committed.status).toBe("committed");
    expect(committed.committed_at).not.toBeNull();
    expect(committed.items[0].applied).toBe(true);
    const mid = await snap(txMulti);
    expect(mid.splits.map((s) => [s.account_id, s.amount_cents])).toEqual([
      [bank, -1000],
      [food, 600],
      [food, 400],
    ]);
    const undone = await undoChangeSet(t.repos, set.id);
    expect(undone.status).toBe("undone");
    expect(undone.undone_at).not.toBeNull();
    expect(await snapAll()).toEqual(before);
  });

  it("transaction memo", async () => {
    const before = await snapAll();
    const set = await stageAccept([txMemo(txFood, "orig", "new memo")]);
    await commitChangeSet(t.repos, set.id);
    expect((await snap(txFood)).memo).toBe("new memo");
    expect((await snap(txFood)).splits).toEqual(before[0].splits);
    await undoChangeSet(t.repos, set.id);
    expect(await snapAll()).toEqual(before);
  });

  it("split memo", async () => {
    const before = await snapAll();
    const set = await stageAccept([await splitMemo(txFood, 1, "s1", null)]);
    await commitChangeSet(t.repos, set.id);
    expect((await snap(txFood)).splits.map((s) => s.memo)).toEqual(["s0", null]);
    await undoChangeSet(t.repos, set.id);
    expect(await snapAll()).toEqual(before);
  });

  it("set payee: existing payee, then clear", async () => {
    const p = await t.repos.payees.insert({ name: "Shop" });
    const set = await stageAccept([
      payeeItem(
        txFood,
        { payee_id: null, payee_name: null },
        { payee_id: p.id, payee_name: "Shop" },
      ),
    ]);
    await commitChangeSet(t.repos, set.id);
    expect((await snap(txFood)).payee_id).toBe(p.id);
    await undoChangeSet(t.repos, set.id);
    expect((await snap(txFood)).payee_id).toBeNull();
  });

  it("set payee with a new name creates the payee, stores its id in after, leaves it on undo", async () => {
    const set = await stageAccept([
      payeeItem(
        txFood,
        { payee_id: null, payee_name: null },
        { payee_id: null, payee_name: "  Brand New " },
      ),
    ]);
    expect(set.items[0].after).toEqual({ payee_id: null, payee_name: "Brand New" });
    expect(await t.repos.payees.list()).toHaveLength(0);
    const committed = await commitChangeSet(t.repos, set.id);
    const payees = await t.repos.payees.list();
    expect(payees.map((p) => p.name)).toEqual(["Brand New"]);
    expect(committed.items[0].after).toEqual({ payee_id: payees[0].id, payee_name: "Brand New" });
    expect((await snap(txFood)).payee_id).toBe(payees[0].id);
    await undoChangeSet(t.repos, set.id);
    expect((await snap(txFood)).payee_id).toBeNull();
    expect(await t.repos.payees.list()).toHaveLength(1);
  });

  it("assign tax line", async () => {
    const set = await stageAccept([taxItem(food, null, taxA)]);
    await commitChangeSet(t.repos, set.id);
    expect(await t.repos.taxLines.getAccountTaxLine(food)).toBe(taxA);
    await undoChangeSet(t.repos, set.id);
    expect(await t.repos.taxLines.getAccountTaxLine(food)).toBeNull();
    const second = await stageAccept([taxItem(food, null, taxB), taxItem(food, taxB, null)]);
    await commitChangeSet(t.repos, second.id);
    expect(await t.repos.taxLines.getAccountTaxLine(food)).toBeNull();
  });

  it("reconcile mark n -> c and back", async () => {
    const set = await stageAccept([await mark(txFood, 0)]);
    await commitChangeSet(t.repos, set.id);
    expect(await stateOf(txFood)).toEqual(["c", "n"]);
    await undoChangeSet(t.repos, set.id);
    expect(await stateOf(txFood)).toEqual(["n", "n"]);
  });

  it("only accepted items are applied; pending and rejected are not", async () => {
    const set = await stage([
      txMemo(txFood, "orig", "A"),
      txMemo(txMulti, "multi", "B"),
      txMemo(txTransfer, "xfer", "C"),
    ]);
    await decideItems(t.repos, set.id, [
      { item_id: set.items[0].id, decision: "accepted" },
      { item_id: set.items[1].id, decision: "rejected" },
    ]);
    const committed = await commitChangeSet(t.repos, set.id);
    expect(committed.items.map((i) => i.applied)).toEqual([true, false, false]);
    expect((await snap(txFood)).memo).toBe("A");
    expect((await snap(txMulti)).memo).toBe("multi");
    expect((await snap(txTransfer)).memo).toBe("xfer");
  });

  it("a mixed set restores everything exactly after undo (full split arrays, states, ids of transactions)", async () => {
    const before = await snapAll();
    const p = await t.repos.payees.insert({ name: "Shop" });
    const set = await stageAccept([
      await recat(txFood, 1, food, dining),
      txMemo(txFood, "orig", "m1"),
      await splitMemo(txMulti, 0, null, "note"),
      payeeItem(
        txMulti,
        { payee_id: null, payee_name: null },
        { payee_id: p.id, payee_name: "Shop" },
      ),
      taxItem(dining, null, taxA),
      await mark(txTransfer, 0),
      await mark(txMixed, 1),
    ]);
    await commitChangeSet(t.repos, set.id);
    const mid = await snapAll();
    expect(mid[0].splits.map((s) => s.amount_cents)).toEqual([-500, 500]);
    expect(mid[3].splits.map((s) => s.reconcile_state)).toEqual(["c", "c", "n"]);
    await undoChangeSet(t.repos, set.id);
    expect(await snapAll()).toEqual(before);
    expect(await t.repos.taxLines.getAccountTaxLine(dining)).toBeNull();
  });
});

describe("split order and reconcile-state invariants", () => {
  it("updateTransaction keeps split order (ids change) and carries reconcile states", async () => {
    await setCSplit(txFood, 0);
    const before = (await t.repos.ledger.getTransaction(txFood))!;
    const orderedBefore = [...before.splits].sort((a, b) => a.id - b.id);
    await updateTransaction(t.repos.ledger, txFood, {
      date: before.date,
      memo: "changed",
      splits: orderedBefore.map((s) => ({
        account_id: s.account_id,
        amount_cents: s.amount_cents,
        memo: s.memo,
        reconcile_state: s.reconcile_state,
      })),
    });
    const after = [...(await t.repos.ledger.getTransaction(txFood))!.splits].sort(
      (a, b) => a.id - b.id,
    );
    expect(after.map((s) => s.id)).not.toEqual(orderedBefore.map((s) => s.id));
    expect(after.map((s) => [s.account_id, s.amount_cents, s.memo, s.reconcile_state])).toEqual(
      orderedBefore.map((s) => [s.account_id, s.amount_cents, s.memo, s.reconcile_state]),
    );
  });

  it("content items keep every split's reconcile state at commit and undo", async () => {
    const set = await stageAccept([
      await recat(txMixed, 2, food, dining),
      txMemo(txMixed, "mixed", "z"),
    ]);
    await commitChangeSet(t.repos, set.id);
    expect(await stateOf(txMixed)).toEqual(["c", "n", "n"]);
    await undoChangeSet(t.repos, set.id);
    expect(await stateOf(txMixed)).toEqual(["c", "n", "n"]);
  });

  it("a mark on the n split of a mixed transaction leaves the c split c throughout", async () => {
    const set = await stageAccept([await mark(txMixed, 1)]);
    await commitChangeSet(t.repos, set.id);
    expect(await stateOf(txMixed)).toEqual(["c", "c", "n"]);
    await undoChangeSet(t.repos, set.id);
    expect(await stateOf(txMixed)).toEqual(["c", "n", "n"]);
  });

  it("a mark on a transfer whose other side is y stages, commits and undoes", async () => {
    await setYSplit(txTransfer, 1);
    const set = await stageAccept([await mark(txTransfer, 0)]);
    await commitChangeSet(t.repos, set.id);
    expect(await stateOf(txTransfer)).toEqual(["c", "y"]);
    await undoChangeSet(t.repos, set.id);
    expect(await stateOf(txTransfer)).toEqual(["n", "y"]);
  });
});

describe("state machine", () => {
  it("decideItems refuses unknown ids and non-staged sets", async () => {
    const set = await stage([txMemo(txFood, "orig", "x")]);
    await expect(
      decideItems(t.repos, set.id, [{ item_id: 987654, decision: "accepted" }]),
    ).rejects.toThrow(ProposalValidationError);
    await rejectChangeSet(t.repos, set.id);
    await expect(
      decideItems(t.repos, set.id, [{ item_id: set.items[0].id, decision: "accepted" }]),
    ).rejects.toThrow(ChangeSetStateError);
  });

  it("commit refuses non-staged sets and nothing accepted", async () => {
    const set = await stage([txMemo(txFood, "orig", "x")]);
    await expect(commitChangeSet(t.repos, set.id)).rejects.toThrow("Nothing accepted to commit");
    await expect(commitChangeSet(t.repos, 99999)).rejects.toThrow(ChangeSetStateError);
    await acceptAll(set);
    await commitChangeSet(t.repos, set.id);
    await expect(commitChangeSet(t.repos, set.id)).rejects.toThrow(ChangeSetStateError);
    await undoChangeSet(t.repos, set.id);
    await expect(undoChangeSet(t.repos, set.id)).rejects.toThrow(ChangeSetStateError);
  });

  it("undo refuses a staged set", async () => {
    const set = await stage([txMemo(txFood, "orig", "x")]);
    await expect(undoChangeSet(t.repos, set.id)).rejects.toThrow(ChangeSetStateError);
  });

  it("reject marks the set rejected and writes nothing to the book", async () => {
    const before = await snapAll();
    const set = await stageAccept([txMemo(txFood, "orig", "x"), await mark(txFood, 0)]);
    const rejected = await rejectChangeSet(t.repos, set.id);
    expect(rejected.status).toBe("rejected");
    expect(await snapAll()).toEqual(before);
    await expect(rejectChangeSet(t.repos, set.id)).rejects.toThrow(ChangeSetStateError);
    await expect(commitChangeSet(t.repos, set.id)).rejects.toThrow(ChangeSetStateError);
  });
});

describe("stale detection and y lock", () => {
  it("commit is stale when a value changed; lists item ids and writes nothing", async () => {
    const set = await stageAccept([txMemo(txFood, "orig", "x"), txMemo(txMulti, "multi", "y")]);
    const existing = (await t.repos.ledger.getTransaction(txMulti))!;
    await updateTransaction(t.repos.ledger, txMulti, {
      date: existing.date,
      memo: "edited elsewhere",
      splits: [...existing.splits]
        .sort((a, b) => a.id - b.id)
        .map((s) => ({ account_id: s.account_id, amount_cents: s.amount_cents })),
    });
    const err = await commitChangeSet(t.repos, set.id).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StaleChangeError);
    expect((err as StaleChangeError).itemIds).toEqual([set.items[1].id]);
    expect((err as StaleChangeError).message).not.toMatch(/reconciled/);
    expect((await snap(txFood)).memo).toBe("orig");
    const reread = (await t.repos.changeSets.get(set.id))!;
    expect(reread.status).toBe("staged");
    expect(reread.items.map((i) => i.applied)).toEqual([false, false]);
  });

  it("commit is stale for payee, split memo, account and tax line changes", async () => {
    const p = await t.repos.payees.insert({ name: "Shop" });
    const set = await stageAccept([
      payeeItem(
        txFood,
        { payee_id: null, payee_name: null },
        { payee_id: p.id, payee_name: "Shop" },
      ),
      await splitMemo(txMulti, 0, null, "n"),
      await recat(txTransfer, 1, savings, bank),
      taxItem(food, null, taxA),
    ]);
    await t.db.execute("UPDATE transactions SET payee_id = ? WHERE id = ?", [p.id, txFood]);
    await t.db.execute(
      "UPDATE splits SET memo = 'other' WHERE transaction_id = ? AND amount_cents = -1000",
      [txMulti],
    );
    await t.db.execute(
      "UPDATE splits SET account_id = ? WHERE transaction_id = ? AND amount_cents = 300",
      [dining, txTransfer],
    );
    await t.repos.taxLines.setAccountTaxLine(food, taxB);
    const err = (await commitChangeSet(t.repos, set.id).catch(
      (e: unknown) => e,
    )) as StaleChangeError;
    expect(err).toBeInstanceOf(StaleChangeError);
    expect(err.itemIds).toEqual(set.items.map((i) => i.id));
  });

  it("guard mismatch (split inserted after staging) makes commit and undo refuse", async () => {
    const set = await stageAccept([await splitMemo(txFood, 0, "s0", "new")]);
    await t.db.execute(
      "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (?, ?, 0)",
      [txFood, dining],
    );
    await expect(commitChangeSet(t.repos, set.id)).rejects.toThrow(StaleChangeError);
    expect((await snap(txFood)).splits[0].memo).toBe("s0");

    // Undo side: commit on a fresh transaction, then insert a split.
    const set2 = await stageAccept([await splitMemo(txMulti, 0, null, "n")]);
    await commitChangeSet(t.repos, set2.id);
    await t.db.execute(
      "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (?, ?, 0)",
      [txMulti, dining],
    );
    const err = await undoChangeSet(t.repos, set2.id).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StaleChangeError);
    expect((err as StaleChangeError).itemIds).toEqual([set2.items[0].id]);
    expect((await snap(txMulti)).splits[0].memo).toBe("n");
  });

  it("a memo edited elsewhere on a transaction that holds a reconciled split reports reconciled", async () => {
    const set = await stageAccept([txMemo(txFood, "orig", "x")]);
    await t.db.execute("UPDATE transactions SET memo = ? WHERE id = ?", [
      "edited elsewhere",
      txFood,
    ]);
    await setYSplit(txFood, 0);
    const err = (await commitChangeSet(t.repos, set.id).catch(
      (e: unknown) => e,
    )) as StaleChangeError;
    expect(err).toBeInstanceOf(StaleChangeError);
    expect(err.itemIds).toEqual([set.items[0].id]);
    expect(err.message).toMatch(/reconciled/);
    expect(err.message).not.toMatch(/changed since/);
  });

  it("guard mismatch on the split amount at the same index is stale", async () => {
    const set = await stageAccept([await mark(txFood, 0)]);
    await t.db.execute(
      "UPDATE splits SET amount_cents = -499 WHERE transaction_id = ? AND amount_cents = -500",
      [txFood],
    );
    await expect(commitChangeSet(t.repos, set.id)).rejects.toThrow(StaleChangeError);
    expect(await stateOf(txFood)).toEqual(["n", "n"]);
  });

  it("content item that would move a split that gained y: commit is stale with reason reconciled", async () => {
    const set = await stageAccept([await recat(txFood, 1, food, dining)]);
    await setYSplit(txFood, 1);
    const err = await commitChangeSet(t.repos, set.id).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StaleChangeError);
    expect(err).not.toBeInstanceOf(ReconciledTransactionError);
    expect((err as StaleChangeError).itemIds).toEqual([set.items[0].id]);
    expect((err as StaleChangeError).message).toMatch(/reconciled/);
    expect((await snap(txFood)).splits[1].account_id).toBe(food);
  });

  it("undo of a content item after a split became y: stale reason reconciled", async () => {
    const set = await stageAccept([await recat(txFood, 1, food, dining)]);
    await commitChangeSet(t.repos, set.id);
    await setYSplit(txFood, 1);
    const err = await undoChangeSet(t.repos, set.id).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StaleChangeError);
    expect(err).not.toBeInstanceOf(ReconciledTransactionError);
    expect((err as StaleChangeError).message).toMatch(/reconciled/);
    expect((await snap(txFood)).splits[1].account_id).toBe(dining);
    expect((await t.repos.changeSets.get(set.id))!.status).toBe("committed");
  });

  it("reconcile mark: the targeted split becoming y is stale at commit and undo", async () => {
    const set = await stageAccept([await mark(txFood, 0)]);
    await setYSplit(txFood, 0);
    await expect(commitChangeSet(t.repos, set.id)).rejects.toThrow(StaleChangeError);

    const set2 = await stageAccept([await mark(txMulti, 0)]);
    await commitChangeSet(t.repos, set2.id);
    await setYSplit(txMulti, 0);
    const err = await undoChangeSet(t.repos, set2.id).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StaleChangeError);
    expect((err as StaleChangeError).itemIds).toEqual([set2.items[0].id]);
    expect(await stateOf(txMulti)).toEqual(["y", "n", "n"]);
  });

  it("undo is stale when a value no longer equals after", async () => {
    const set = await stageAccept([txMemo(txFood, "orig", "x"), taxItem(food, null, taxA)]);
    await commitChangeSet(t.repos, set.id);
    await t.repos.taxLines.setAccountTaxLine(food, taxB);
    const err = (await undoChangeSet(t.repos, set.id).catch((e: unknown) => e)) as StaleChangeError;
    expect(err).toBeInstanceOf(StaleChangeError);
    expect(err.itemIds).toEqual([set.items[1].id]);
    expect((await snap(txFood)).memo).toBe("x");
    expect((await t.repos.changeSets.get(set.id))!.status).toBe("committed");
  });

  it("a stale reconcile mark with a reconciled other side does not count the other side", async () => {
    const set = await stageAccept([await mark(txTransfer, 0)]);
    await setYSplit(txTransfer, 1);
    await commitChangeSet(t.repos, set.id);
    expect(await stateOf(txTransfer)).toEqual(["c", "y"]);
  });
});

describe("commit re-checks the recategorize target", () => {
  it("an archived target after staging makes commit stale and writes nothing", async () => {
    const before = await snapAll();
    const set = await stageAccept([await recat(txFood, 1, food, dining)]);
    await t.repos.ledger.updateAccount(dining, { archived: true });
    const err = (await commitChangeSet(t.repos, set.id).catch(
      (e: unknown) => e,
    )) as StaleChangeError;
    expect(err).toBeInstanceOf(StaleChangeError);
    expect(err.itemIds).toEqual([set.items[0].id]);
    expect(await snapAll()).toEqual(before);
    expect((await t.repos.changeSets.get(set.id))!.status).toBe("staged");
  });
});

describe("atomicity and ordering", () => {
  it("a forced failure mid-commit leaves book and set unchanged", async () => {
    const p = await t.repos.payees.insert({ name: "Temp" });
    const before = await snapAll();
    const set = await stageAccept([
      txMemo(txFood, "orig", "x"),
      await mark(txMulti, 0),
      payeeItem(
        txTransfer,
        { payee_id: null, payee_name: null },
        { payee_id: p.id, payee_name: "Temp" },
      ),
    ]);
    await t.repos.payees.delete(p.id);
    await expect(commitChangeSet(t.repos, set.id)).rejects.toThrow(ForeignKeyViolationError);
    expect(await snapAll()).toEqual(before);
    const reread = (await t.repos.changeSets.get(set.id))!;
    expect(reread.status).toBe("staged");
    expect(reread.committed_at).toBeNull();
    expect(reread.items.map((i) => i.applied)).toEqual([false, false, false]);
  });

  it("a new-payee commit that fails later leaves no payee behind", async () => {
    const p = await t.repos.payees.insert({ name: "Temp" });
    await t.repos.payees.insert({ name: "Keeper" }); // keeps rowid reuse from reviving p's id
    const set = await stageAccept([
      payeeItem(
        txFood,
        { payee_id: null, payee_name: null },
        { payee_id: null, payee_name: "Fresh" },
      ),
      payeeItem(
        txTransfer,
        { payee_id: null, payee_name: null },
        { payee_id: p.id, payee_name: "Temp" },
      ),
    ]);
    await t.repos.payees.delete(p.id);
    await expect(commitChangeSet(t.repos, set.id)).rejects.toThrow(ForeignKeyViolationError);
    expect((await t.repos.payees.list()).map((x) => x.name)).toEqual(["Keeper"]);
    expect((await t.repos.changeSets.get(set.id))!.items[0].after).toEqual({
      payee_id: null,
      payee_name: "Fresh",
    });
  });

  it("a forced failure mid-undo leaves book and set unchanged", async () => {
    const p0 = await t.repos.payees.insert({ name: "Old" });
    const p1 = await t.repos.payees.insert({ name: "New" });
    await t.db.execute("UPDATE transactions SET payee_id = ? WHERE id = ?", [p0.id, txTransfer]);
    // seq 1 payee (undone last), seq 2 memo (undone first, writes before the failure)
    const set = await stageAccept([
      payeeItem(
        txTransfer,
        { payee_id: p0.id, payee_name: "Old" },
        { payee_id: p1.id, payee_name: "New" },
      ),
      txMemo(txFood, "orig", "x"),
    ]);
    await commitChangeSet(t.repos, set.id);
    await t.db.execute("DELETE FROM payees WHERE id = ?", [p0.id]);
    const afterCommit = await snapAll();
    await expect(undoChangeSet(t.repos, set.id)).rejects.toThrow(ForeignKeyViolationError);
    expect(await snapAll()).toEqual(afterCommit);
    expect((await t.repos.changeSets.get(set.id))!.status).toBe("committed");
  });

  it("several items on one transaction apply in seq order on the evolving transaction", async () => {
    const before = await snapAll();
    const set = await stageAccept([
      await recat(txMulti, 1, food, dining),
      await recat(txMulti, 1, dining, food),
      txMemo(txMulti, "multi", "step1"),
      txMemo(txMulti, "step1", "step2"),
      await splitMemo(txMulti, 1, null, "a"),
      await splitMemo(txMulti, 1, "a", "b"),
    ]);
    await commitChangeSet(t.repos, set.id);
    const mid = await snap(txMulti);
    expect(mid.memo).toBe("step2");
    expect(mid.splits.map((s) => [s.account_id, s.amount_cents, s.memo])).toEqual([
      [bank, -1000, null],
      [food, 600, "b"],
      [dining, 400, null],
    ]);
    await undoChangeSet(t.repos, set.id);
    expect(await snapAll()).toEqual(before);
  });
});

describe("describeChangeItem", () => {
  const names = {
    accounts: new Map([
      [1, "Groceries"],
      [2, "Dining"],
    ]),
    payees: new Map([[7, "Shop"]]),
    taxLines: new Map([[3, "Schedule C line 8"]]),
  };
  const base = {
    id: 1,
    change_set_id: 1,
    seq: 1,
    transaction_id: 1,
    split_index: 0,
    account_id: null,
    decision: "pending" as const,
    applied: false,
    note: null,
  };
  const g = { split_count: 2, amount_cents: -12345 };

  it("labels every kind without amounts", () => {
    const out = [
      describeChangeItem(
        {
          ...base,
          kind: "recategorize_split",
          before: { account_id: 1, guard: g },
          after: { account_id: 2, guard: g },
        },
        names,
      ),
      describeChangeItem(
        { ...base, kind: "edit_transaction_memo", before: { memo: null }, after: { memo: "hi" } },
        names,
      ),
      describeChangeItem(
        {
          ...base,
          kind: "edit_split_memo",
          before: { memo: "a", guard: g },
          after: { memo: "b", guard: g },
        },
        names,
      ),
      describeChangeItem(
        {
          ...base,
          kind: "set_payee",
          before: { payee_id: 7, payee_name: "Shop" },
          after: { payee_id: null, payee_name: "Newco" },
        },
        names,
      ),
      describeChangeItem(
        {
          ...base,
          kind: "assign_tax_line",
          before: { tax_line_id: null },
          after: { tax_line_id: 3 },
        },
        names,
      ),
      describeChangeItem(
        {
          ...base,
          kind: "reconcile_mark",
          before: { reconcile_state: "n", guard: g },
          after: { reconcile_state: "c", guard: g },
        },
        names,
      ),
    ];
    expect(out).toEqual([
      { label: "Recategorize split", before: "Groceries", after: "Dining" },
      { label: "Edit transaction memo", before: "(none)", after: "hi" },
      { label: "Edit split memo", before: "a", after: "b" },
      { label: "Set payee", before: "Shop", after: "Newco (new payee)" },
      { label: "Assign tax line", before: "(none)", after: "Schedule C line 8" },
      { label: "Mark split cleared", before: "Not cleared", after: "Cleared" },
    ]);
    expect(JSON.stringify(out)).not.toMatch(/12345/);
  });
});

describe("check numbers through change sets", () => {
  async function setNumber(txId: number, memo: string | null, check: string | null): Promise<void> {
    await t.db.execute("UPDATE transactions SET memo = ?, check_number = ? WHERE id = ?", [
      memo,
      check,
      txId,
    ]);
  }
  async function row(txId: number) {
    const tx = (await t.repos.ledger.getTransaction(txId))!;
    return { memo: tx.memo, check_number: tx.check_number };
  }

  it("keeps the number through recategorize commit and undo", async () => {
    await setNumber(txFood, "orig", "1042");
    const set = await commitChangeSet(
      t.repos,
      (await stageAccept([await recat(txFood, 1, food, dining)])).id,
    );
    expect(set.status).toBe("committed");
    expect(
      (await t.repos.ledger.getTransaction(txFood))!.splits.map((s) => s.account_id),
    ).toContain(dining);
    expect(await row(txFood)).toEqual({ memo: "orig", check_number: "1042" });
    await undoChangeSet(t.repos, set.id);
    expect(await row(txFood)).toEqual({ memo: "orig", check_number: "1042" });
  });

  it("keeps the number through a memo edit commit and undo", async () => {
    await setNumber(txFood, "orig", "1042");
    const set = await stageAccept([txMemo(txFood, "orig", "changed")]);
    await commitChangeSet(t.repos, set.id);
    expect(await row(txFood)).toEqual({ memo: "changed", check_number: "1042" });
    await undoChangeSet(t.repos, set.id);
    expect(await row(txFood)).toEqual({ memo: "orig", check_number: "1042" });
  });

  describe("proposal made after the upgrade is written and undone exactly", () => {
    it.each([
      ["Check 1042", "1042"],
      ["Check 77", "77"],
      ["Check #1042", "1042"],
      ["Deposit for invoice #1042", "1042"],
      ["Gift (#12)", "12"],
    ])("memo %s with number %s", async (memo, number) => {
      await setNumber(txFood, memo, number);
      const set = await stageAccept([txMemo(txFood, memo, "Renamed")]);
      await commitChangeSet(t.repos, set.id);
      expect(await row(txFood)).toEqual({ memo: "Renamed", check_number: number });
      await undoChangeSet(t.repos, set.id);
      expect(await row(txFood)).toEqual({ memo, check_number: number });
    });

    it("a written memo that holds the number text is kept as proposed", async () => {
      await setNumber(txFood, "orig", "1042");
      const set = await stageAccept([txMemo(txFood, "orig", "Paid invoice #1042: roof")]);
      await commitChangeSet(t.repos, set.id);
      expect(await row(txFood)).toEqual({ memo: "Paid invoice #1042: roof", check_number: "1042" });
      await undoChangeSet(t.repos, set.id);
      expect(await row(txFood)).toEqual({ memo: "orig", check_number: "1042" });
    });
  });

  describe("proposal stored before migration 25 (memo `Check 1042 — Sample`)", () => {
    const OLD = "Check 1042 — Sample";

    it("staged: accepts, commits and undoes after the upgrade, keeping the number", async () => {
      await setNumber(txFood, OLD, null);
      const set = await stageAccept([txMemo(txFood, OLD, "Renamed")]);
      await setNumber(txFood, "Sample", "1042"); // what migration 25 does to the book
      await commitChangeSet(t.repos, set.id);
      expect(await row(txFood)).toEqual({ memo: "Renamed", check_number: "1042" });
      await undoChangeSet(t.repos, set.id);
      expect(await row(txFood)).toEqual({ memo: "Sample", check_number: "1042" });
    });

    it("committed before the upgrade: undo brings the full old text back", async () => {
      await setNumber(txFood, OLD, null);
      const set = await stageAccept([txMemo(txFood, OLD, "Renamed")]);
      await commitChangeSet(t.repos, set.id);
      // Migration 25 finds no number text in "Renamed", so the book is unchanged by it.
      await undoChangeSet(t.repos, set.id);
      expect(await row(txFood)).toEqual({ memo: OLD, check_number: null });
    });

    it("committed before the upgrade, edited to a form the migration cleaned: undo keeps the number", async () => {
      await setNumber(txFood, "Check 1042", null);
      const set = await stageAccept([txMemo(txFood, "Check 1042", "Check 1042 — Sample")]);
      await commitChangeSet(t.repos, set.id);
      await setNumber(txFood, "Sample", "1042");
      await undoChangeSet(t.repos, set.id);
      expect(await row(txFood)).toEqual({ memo: null, check_number: "1042" });
    });

    it.each([
      ["gnucash form", "Gift (#1042)", "Gift"],
      ["quickbooks form", "Check #1042: Rent", "Check: Rent"],
    ])("staged with the %s is accepted after the upgrade", async (_n, stored, cleaned) => {
      await setNumber(txFood, stored, null);
      const set = await stageAccept([txMemo(txFood, stored, "Renamed")]);
      await setNumber(txFood, cleaned, "1042");
      await commitChangeSet(t.repos, set.id);
      expect(await row(txFood)).toEqual({ memo: "Renamed", check_number: "1042" });
    });

    it("a memo changed by hand is still refused", async () => {
      await setNumber(txFood, OLD, null);
      const set = await stageAccept([txMemo(txFood, OLD, "Renamed")]);
      await setNumber(txFood, "Typed by hand", "1042");
      await expect(commitChangeSet(t.repos, set.id)).rejects.toThrow(StaleChangeError);
      expect(await row(txFood)).toEqual({ memo: "Typed by hand", check_number: "1042" });
    });

    it("no check number: the stored memo is written back unchanged on undo", async () => {
      await setNumber(txFood, OLD, null);
      const set = await stageAccept([txMemo(txFood, OLD, "Renamed")]);
      await commitChangeSet(t.repos, set.id);
      await undoChangeSet(t.repos, set.id);
      expect(await row(txFood)).toEqual({ memo: OLD, check_number: null });
    });
  });
});

describe("proposals stored on a version 24 book, through the real migration 25", () => {
  const OLD = "Check 1042 — Sample";

  /** Raw SQL: the version 24 schema predates the code's column lists. */
  async function seedV24(
    memo: string,
    status: "staged" | "committed",
    stored = OLD,
  ): Promise<void> {
    t.close();
    t = openTestDb({ upToVersion: 24 });
    const root = (role: string) => `(SELECT id FROM accounts WHERE system_role = '${role}')`;
    await t.db.execute(
      `INSERT INTO accounts (id, name, type, subtype, parent_id) VALUES
       (101, 'Chk', 'ASSET', 'bank', ${root("root_asset")}),
       (103, 'Misc', 'EXPENSE', NULL, ${root("root_expense")})`,
    );
    await t.db.execute(
      "INSERT INTO statement_imports (id, account_id, format, source_file, content_hash) VALUES (1, 101, 'ofx', 'f.ofx', 'h')",
    );
    await t.db.execute("INSERT INTO transactions (id, date, memo) VALUES (1, '2026-01-05', ?)", [
      memo,
    ]);
    await t.db.execute(
      "INSERT INTO statement_import_lines (import_id, account_id, line_key, action, transaction_id) VALUES (1, 101, 'a', 'created', 1)",
    );
    await t.db.execute(
      "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (1, 103, 500), (1, 101, -500)",
    );
    await t.db.execute(
      "INSERT INTO change_sets (id, title, origin, status, created_at) VALUES (1, 'T', 'agent', ?, '2026-01-06T00:00:00.000Z')",
      [status],
    );
    await t.db.execute(
      `INSERT INTO change_set_items (change_set_id, seq, kind, transaction_id, before_json, after_json, decision, applied)
       VALUES (1, 1, 'edit_transaction_memo', 1, ?, ?, 'accepted', ?)`,
      [
        JSON.stringify({ memo: stored }),
        JSON.stringify({ memo: "Renamed" }),
        status === "committed" ? 1 : 0,
      ],
    );
    t.applyRemainingMigrations();
  }
  async function row() {
    const tx = (await t.repos.ledger.getTransaction(1))!;
    return { memo: tx.memo, check_number: tx.check_number };
  }

  it("staged: migration cleans the memo, then commit and undo keep the number", async () => {
    await seedV24(OLD, "staged");
    expect(await row()).toEqual({ memo: "Sample", check_number: "1042" });
    await commitChangeSet(t.repos, 1);
    expect(await row()).toEqual({ memo: "Renamed", check_number: "1042" });
    await undoChangeSet(t.repos, 1);
    expect(await row()).toEqual({ memo: "Sample", check_number: "1042" });
  });

  it("staged with a memo holding two forms is accepted and undone to the book's real memo", async () => {
    await seedV24("Check 101 — foo (#101)", "staged", "Check 101 — foo (#101)");
    expect(await row()).toEqual({ memo: "foo (#101)", check_number: "101" });
    await commitChangeSet(t.repos, 1);
    expect(await row()).toEqual({ memo: "Renamed", check_number: "101" });
    await undoChangeSet(t.repos, 1);
    expect(await row()).toEqual({ memo: "foo (#101)", check_number: "101" });
  });

  it("committed before the upgrade: undo brings the full old text back", async () => {
    await seedV24("Renamed", "committed");
    expect(await row()).toEqual({ memo: "Renamed", check_number: null });
    await undoChangeSet(t.repos, 1);
    expect(await row()).toEqual({ memo: OLD, check_number: null });
  });
});
