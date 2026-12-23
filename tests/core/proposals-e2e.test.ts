/**
 * Agent proposals end to end against a real temp book (better-sqlite3 + production migrations):
 * a scripted agent turn stages one change set per `propose_*` tool -> the book is untouched ->
 * a subset is accepted and committed -> the book is exactly the hand-computed result -> an unrelated
 * edit blocks undo -> reverting it lets undo restore the pre-commit book. Expected values are
 * literal / computed independently from the seed data, never read back from the code under test.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ChangeSetStateError,
  StaleChangeError,
  commitChangeSet,
  createAgentToolCatalog,
  decideItems,
  postTransaction,
  undoChangeSet,
  updateTransaction,
  type ChangeSet,
  type Transaction,
} from "../../src/core";
import { runAgentTurn, type AgentEvent, type AgentLoopDeps } from "../../src/core/agent-loop";
import type {
  LlmChatRequest,
  LlmChatResult,
  LlmProvider,
  LlmStreamEvent,
  LlmToolCall,
} from "../../src/core/llm-types";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;

interface Ids {
  checking: number;
  groceries: number;
  dining: number;
  medical: number;
  cornerMarket: number;
  taxLineMedical: number;
  t1: number; // 50.00 groceries, payee Corner Market
  t2: number; // 12.00 groceries, memo null
  t3: number; // 33.00 groceries, no payee
  t4: number; // 7.00 dining, unreconciled checking split
  t5: number; // 9.00 dining, used by the stale-protection tests
}
let ids: Ids;

async function sys(role: "root_asset" | "root_expense") {
  const a = await t.repos.ledger.getSystemAccount(role);
  if (a === null) throw new Error(role);
  return a;
}

async function seed(): Promise<Ids> {
  const l = t.repos.ledger;
  const checking = await l.insertAccount({
    name: "Checking",
    type: "ASSET",
    subtype: "bank",
    parent_id: (await sys("root_asset")).id,
  });
  const expense = async (name: string) =>
    (await l.insertAccount({ name, type: "EXPENSE", parent_id: (await sys("root_expense")).id }))
      .id;
  const groceries = await expense("Groceries");
  const dining = await expense("Dining");
  const medical = await expense("Medical");
  const cornerMarket = (await t.repos.payees.insert({ name: "Corner Market" })).id;
  const lines = await t.db.select<{ id: number }>(
    "SELECT id FROM tax_lines WHERE code = 'SCH_A_MEDICAL'",
  );
  const post = async (
    date: string,
    to: number,
    cents: number,
    payee: number | null,
    memo: string | null = null,
  ) =>
    (
      await postTransaction(l, {
        date,
        payee_id: payee,
        memo,
        splits: [
          { account_id: checking.id, amount_cents: -cents, reconcile_state: "n" },
          { account_id: to, amount_cents: cents, reconcile_state: "n" },
        ],
      })
    ).id;
  return {
    checking: checking.id,
    groceries,
    dining,
    medical,
    cornerMarket,
    taxLineMedical: lines[0].id,
    t1: await post("2025-05-01", groceries, 5000, cornerMarket),
    t2: await post("2025-05-02", groceries, 1200, null),
    t3: await post("2025-05-03", groceries, 3300, null),
    t4: await post("2025-05-04", dining, 700, null),
    t5: await post("2025-05-05", dining, 900, null),
  };
}

/** Book state without split ids; transaction ids, split order and every field otherwise kept. */
interface BookTx {
  id: number;
  date: string;
  payee_id: number | null;
  memo: string | null;
  splits: {
    account_id: number;
    amount_cents: number;
    memo: string | null;
    reconcile_state: string;
  }[];
}
interface Book {
  transactions: BookTx[];
  taxMappings: { account_id: number; tax_line_id: number }[];
}

async function snapshot(): Promise<Book> {
  const rows = await t.db.select<{ id: number }>("SELECT id FROM transactions ORDER BY id");
  const transactions: BookTx[] = [];
  for (const { id } of rows) {
    const tx = (await t.repos.ledger.getTransaction(id)) as Transaction;
    transactions.push({
      id: tx.id,
      date: tx.date,
      payee_id: tx.payee_id,
      memo: tx.memo,
      splits: [...tx.splits]
        .sort((a, b) => a.id - b.id)
        .map((s) => ({
          account_id: s.account_id,
          amount_cents: s.amount_cents,
          memo: s.memo,
          reconcile_state: s.reconcile_state,
        })),
    });
  }
  const taxMappings = await t.db.select<{ account_id: number; tax_line_id: number }>(
    "SELECT account_id, tax_line_id FROM account_tax_lines ORDER BY account_id",
  );
  return { transactions, taxMappings };
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

async function splitId(txId: number, index: number): Promise<number> {
  const tx = (await t.repos.ledger.getTransaction(txId)) as Transaction;
  return [...tx.splits].sort((a, b) => a.id - b.id)[index].id;
}

class ScriptedProposer implements LlmProvider {
  requests: LlmChatRequest[] = [];
  constructor(private readonly calls: { name: string; args: Record<string, unknown> }[]) {}
  async chat(req: LlmChatRequest, onEvent: (e: LlmStreamEvent) => void): Promise<LlmChatResult> {
    this.requests.push(req);
    if (this.requests.length === 1) {
      const toolCalls: LlmToolCall[] = this.calls.map((c, i) => ({
        id: `call-${i}`,
        name: c.name,
        arguments: c.args,
      }));
      return { message: { role: "assistant", content: "", toolCalls }, cancelled: false };
    }
    const text = "I staged five proposals for you to review on the Proposals page.";
    onEvent({ kind: "token", text });
    return { message: { role: "assistant", content: text }, cancelled: false };
  }
  async cancel(): Promise<void> {}
}

/** Run one scripted turn that calls every propose_* tool; returns the staged set per tool name. */
async function stageViaAgent(): Promise<Map<string, ChangeSet>> {
  const calls = [
    {
      name: "propose_recategorize_splits",
      args: {
        title: "Dining, not groceries",
        items: [
          { split_id: await splitId(ids.t1, 1), to_account_id: ids.dining },
          { split_id: await splitId(ids.t2, 1), to_account_id: ids.dining },
        ],
      },
    },
    {
      name: "propose_edit_memos",
      args: {
        title: "Add memos",
        items: [
          { transaction_id: ids.t2, memo: "Weekly shop" },
          { transaction_id: ids.t3, split_id: await splitId(ids.t3, 1), memo: "birthday" },
        ],
      },
    },
    {
      name: "propose_set_payees",
      args: {
        title: "Name the payee",
        items: [{ transaction_id: ids.t3, payee_name: "Fresh Bakery" }],
      },
    },
    {
      name: "propose_tax_lines",
      args: {
        title: "Medical is deductible",
        items: [{ account_id: ids.medical, tax_line_id: ids.taxLineMedical }],
      },
    },
    {
      name: "propose_reconcile_marks",
      args: { title: "Clear one", account_id: ids.checking, transaction_ids: [ids.t4] },
    },
  ];
  const provider = new ScriptedProposer(calls);
  let n = 0;
  const deps: AgentLoopDeps = {
    provider,
    tools: createAgentToolCatalog({ sqlToolEnabled: false, proposalsEnabled: true }),
    toolContext: { repos: t.repos, today: "2025-06-01", sqlTool: null },
    chat: null,
    newRequestId: () => `req-${(n += 1)}`,
  };
  const events: AgentEvent[] = [];
  const answer = await runAgentTurn(
    {
      conversationId: null,
      userText: "tidy my books",
      model: "scripted",
      numCtx: 8192,
      persist: false,
    },
    deps,
    (e) => events.push(e),
  );
  expect(answer.toolCalls.map((c) => [c.name, c.ok])).toEqual(calls.map((c) => [c.name, true]));
  const out = new Map<string, ChangeSet>();
  for (const e of events) {
    if (e.kind !== "toolResult") continue;
    if (!e.result.ok) throw new Error(`${e.name} failed: ${e.result.error.message}`);
    const data = e.result.data as { change_set_id: number; status: string };
    expect(data.status).toBe("staged");
    const set = await t.repos.changeSets.get(data.change_set_id);
    out.set(e.name, set as ChangeSet);
  }
  return out;
}

beforeEach(async () => {
  t = openTestDb();
  ids = await seed();
});
afterEach(() => t.close());

describe("agent proposals: stage -> commit -> undo against a real book", () => {
  it("round-trips exactly, with stale protection on undo", async () => {
    const before = await snapshot();
    const payeesBefore = (await t.repos.payees.list({ includeArchived: true })).length;
    const sets = await stageViaAgent();
    expect([...sets.keys()]).toEqual([
      "propose_recategorize_splits",
      "propose_edit_memos",
      "propose_set_payees",
      "propose_tax_lines",
      "propose_reconcile_marks",
    ]);

    // Staging wrote nothing: book, tax mappings, reconcile states and payees are untouched.
    expect(await snapshot()).toEqual(before);
    expect(await t.db.select("SELECT id FROM splits WHERE reconcile_state <> 'n'")).toEqual([]);
    expect((await t.repos.payees.list({ includeArchived: true })).length).toBe(payeesBefore);
    for (const set of sets.values()) {
      expect(set.status).toBe("staged");
      expect(set.origin).toBe("agent");
      expect(set.items.every((i) => i.decision === "pending" && !i.applied)).toBe(true);
    }
    expect(sets.get("propose_recategorize_splits")?.items.map((i) => i.kind)).toEqual([
      "recategorize_split",
      "recategorize_split",
    ]);
    expect(sets.get("propose_edit_memos")?.items.map((i) => i.kind)).toEqual([
      "edit_transaction_memo",
      "edit_split_memo",
    ]);

    // Accept a subset: the second recategorization (T2) is rejected; everything else accepted.
    const recat = sets.get("propose_recategorize_splits") as ChangeSet;
    await decideItems(t.repos, recat.id, [
      { item_id: recat.items[0].id, decision: "accepted" },
      { item_id: recat.items[1].id, decision: "rejected" },
    ]);
    for (const name of [
      "propose_edit_memos",
      "propose_set_payees",
      "propose_tax_lines",
      "propose_reconcile_marks",
    ]) {
      const set = sets.get(name) as ChangeSet;
      await decideItems(
        t.repos,
        set.id,
        set.items.map((i) => ({ item_id: i.id, decision: "accepted" as const })),
      );
    }
    expect(await snapshot()).toEqual(before); // deciding is not committing

    for (const set of sets.values()) {
      expect((await commitChangeSet(t.repos, set.id)).status).toBe("committed");
    }

    // The book is exactly the accepted items, amounts untouched (hand-computed expectation).
    const freshBakery = (await t.repos.payees.list({ includeArchived: true })).find(
      (p) => p.name === "Fresh Bakery",
    );
    expect(freshBakery).toBeDefined();
    const expected = clone(before);
    const tx = (id: number) => expected.transactions.find((x) => x.id === id) as BookTx;
    tx(ids.t1).splits[1].account_id = ids.dining; // accepted
    // T2's split stays in Groceries (rejected) but its memo was accepted.
    tx(ids.t2).memo = "Weekly shop";
    tx(ids.t3).splits[1].memo = "birthday";
    tx(ids.t3).payee_id = freshBakery!.id;
    tx(ids.t4).splits[0].reconcile_state = "c";
    expected.taxMappings = [{ account_id: ids.medical, tax_line_id: ids.taxLineMedical }];
    const committed = await snapshot();
    expect(committed).toEqual(expected);
    expect(committed.transactions.map((x) => x.splits.map((s) => s.amount_cents))).toEqual(
      before.transactions.map((x) => x.splits.map((s) => s.amount_cents)),
    );

    // The set records what was applied: rejected items stay unapplied.
    const recatAfter = (await t.repos.changeSets.get(recat.id)) as ChangeSet;
    expect(recatAfter.items.map((i) => [i.decision, i.applied])).toEqual([
      ["accepted", true],
      ["rejected", false],
    ]);

    // An edit to T2 (hand-changed memo) makes the memo item stale: undo is refused, naming it.
    const memos = sets.get("propose_edit_memos") as ChangeSet;
    const memoItem = memos.items[0];
    const t2 = (await t.repos.ledger.getTransaction(ids.t2)) as Transaction;
    const asNew = (x: Transaction, memo: string | null) => ({
      date: x.date,
      payee_id: x.payee_id,
      memo,
      splits: [...x.splits]
        .sort((a, b) => a.id - b.id)
        .map((s) => ({
          account_id: s.account_id,
          amount_cents: s.amount_cents,
          memo: s.memo,
          reconcile_state: s.reconcile_state,
        })),
    });
    await updateTransaction(t.repos.ledger, ids.t2, asNew(t2, "Edited by hand"));
    const edited = await snapshot();
    const refused = await undoChangeSet(t.repos, memos.id).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(StaleChangeError);
    expect((refused as StaleChangeError).itemIds).toEqual([memoItem.id]);
    expect((refused as StaleChangeError).message).toContain(`item ${memoItem.id}`);
    expect(((await t.repos.changeSets.get(memos.id)) as ChangeSet).status).toBe("committed");
    expect(await snapshot()).toEqual(edited); // refused undo is atomic: nothing rolled back halfway

    // Revert the edit; undo of every set (newest first) restores the pre-commit book.
    await updateTransaction(
      t.repos.ledger,
      ids.t2,
      asNew((await t.repos.ledger.getTransaction(ids.t2)) as Transaction, "Weekly shop"),
    );
    for (const set of [...sets.values()].reverse()) {
      expect((await undoChangeSet(t.repos, set.id)).status).toBe("undone");
    }
    expect(await snapshot()).toEqual(before);
    // A payee created by a commit is deliberately kept (documented in change-sets.ts).
    expect((await t.repos.payees.list({ includeArchived: true })).length).toBe(payeesBefore + 1);
  });

  it("refuses to commit or undo a set in the wrong state", async () => {
    const sets = await stageViaAgent();
    const tax = sets.get("propose_tax_lines") as ChangeSet;
    await expect(commitChangeSet(t.repos, tax.id)).rejects.toBeInstanceOf(ChangeSetStateError); // nothing accepted
    await expect(undoChangeSet(t.repos, tax.id)).rejects.toBeInstanceOf(ChangeSetStateError); // not committed
    expect(await t.db.select("SELECT 1 FROM account_tax_lines")).toEqual([]);
  });

  it("a recategorize target reconciled between stage and commit makes commit throw StaleChangeError", async () => {
    const sets = await stageViaAgent();
    const recat = sets.get("propose_recategorize_splits") as ChangeSet;
    await decideItems(
      t.repos,
      recat.id,
      recat.items.map((i) => ({ item_id: i.id, decision: "accepted" as const })),
    );
    const before = await snapshot();
    // Reconcile (y) T2's targeted split after staging; that recategorize item must now be refused.
    await t.db.execute("UPDATE splits SET reconcile_state = 'y' WHERE id = ?", [
      await splitId(ids.t2, 1),
    ]);
    const afterReconcile = await snapshot();
    expect(
      afterReconcile.transactions.find((x) => x.id === ids.t2)?.splits[1].reconcile_state,
    ).toBe("y");

    const err = await commitChangeSet(t.repos, recat.id).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StaleChangeError);
    expect((err as StaleChangeError).itemIds).toEqual([recat.items[1].id]); // T2's split only
    expect((err as StaleChangeError).message).toContain("reconciled");
    // All-or-nothing: T1's recategorize (item 0, valid) was rolled back too, and the set is still staged.
    expect(await snapshot()).toEqual(afterReconcile);
    expect(before.transactions.find((x) => x.id === ids.t1)?.splits[1].account_id).not.toBe(
      ids.dining,
    );
    expect(((await t.repos.changeSets.get(recat.id)) as ChangeSet).status).toBe("staged");
  });

  it("a memo item on a transaction reconciled after staging still commits, leaving split 0 y (D7)", async () => {
    const sets = await stageViaAgent();
    const memos = sets.get("propose_edit_memos") as ChangeSet;
    await decideItems(
      t.repos,
      memos.id,
      memos.items.map((i) => ({ item_id: i.id, decision: "accepted" as const })),
    );
    await t.db.execute("UPDATE splits SET reconcile_state = 'y' WHERE id = ?", [
      await splitId(ids.t3, 0),
    ]);
    const done = await commitChangeSet(t.repos, memos.id);
    expect(done.status).toBe("committed");
    const t3 = (await snapshot()).transactions.find((x) => x.id === ids.t3)!;
    expect(t3.splits[0].reconcile_state).toBe("y");
    expect(t3.splits[1].memo).toBe("birthday");
  });

  it("an edit to a DIFFERENT field of the transaction does not make the memo undo stale, and survives it (F25)", async () => {
    const sets = await stageViaAgent();
    const memos = sets.get("propose_edit_memos") as ChangeSet;
    await decideItems(
      t.repos,
      memos.id,
      memos.items.map((i) => ({ item_id: i.id, decision: "accepted" as const })),
    );
    await commitChangeSet(t.repos, memos.id);
    const t2 = (await t.repos.ledger.getTransaction(ids.t2)) as Transaction;
    expect(t2.memo).toBe("Weekly shop");
    // Change the date and the payee by hand: the memo (the item's field) is still what the set wrote.
    await updateTransaction(t.repos.ledger, ids.t2, {
      date: "2025-05-20",
      payee_id: ids.cornerMarket,
      memo: t2.memo,
      splits: [...t2.splits]
        .sort((a, b) => a.id - b.id)
        .map((s) => ({
          account_id: s.account_id,
          amount_cents: s.amount_cents,
          memo: s.memo,
          reconcile_state: s.reconcile_state,
        })),
    });
    expect((await undoChangeSet(t.repos, memos.id)).status).toBe("undone");
    const after = (await t.repos.ledger.getTransaction(ids.t2)) as Transaction;
    expect(after.memo).toBeNull(); // the set's own change is reverted
    expect(after.date).toBe("2025-05-20"); // the hand edits are kept
    expect(after.payee_id).toBe(ids.cornerMarket);
  });

  it("a reconcile mark whose split was reconciled meanwhile is stale, and marks never touch splits before commit", async () => {
    const sets = await stageViaAgent();
    const marks = sets.get("propose_reconcile_marks") as ChangeSet;
    expect(marks.items).toHaveLength(1);
    expect(await t.db.select("SELECT id FROM splits WHERE reconcile_state = 'c'")).toEqual([]);
    await decideItems(t.repos, marks.id, [{ item_id: marks.items[0].id, decision: "accepted" }]);
    expect(await t.db.select("SELECT id FROM splits WHERE reconcile_state = 'c'")).toEqual([]);

    await t.db.execute("UPDATE splits SET reconcile_state = 'y' WHERE id = ?", [
      await splitId(ids.t4, 0),
    ]);
    await expect(commitChangeSet(t.repos, marks.id)).rejects.toBeInstanceOf(StaleChangeError);
    const state = await t.db.select<{ reconcile_state: string }>(
      "SELECT reconcile_state FROM splits WHERE id = ?",
      [await splitId(ids.t4, 0)],
    );
    expect(state[0].reconcile_state).toBe("y"); // never downgraded to c
    expect(((await t.repos.changeSets.get(marks.id)) as ChangeSet).status).toBe("staged");
  });

  it("commit refuses an item whose split amount changed since staging (guard), leaving the book as is", async () => {
    const sets = await stageViaAgent();
    const recat = sets.get("propose_recategorize_splits") as ChangeSet;
    await decideItems(t.repos, recat.id, [{ item_id: recat.items[0].id, decision: "accepted" }]);
    const t1 = (await t.repos.ledger.getTransaction(ids.t1)) as Transaction;
    const ordered = [...t1.splits].sort((a, b) => a.id - b.id);
    await updateTransaction(t.repos.ledger, ids.t1, {
      date: t1.date,
      payee_id: t1.payee_id,
      memo: t1.memo,
      splits: [
        {
          account_id: ordered[0].account_id,
          amount_cents: -5100,
          memo: null,
          reconcile_state: "n",
        },
        { account_id: ordered[1].account_id, amount_cents: 5100, memo: null, reconcile_state: "n" },
      ],
    });
    const edited = await snapshot();
    await expect(commitChangeSet(t.repos, recat.id)).rejects.toBeInstanceOf(StaleChangeError);
    expect(await snapshot()).toEqual(edited);
  });
});
