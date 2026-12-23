import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BatchStatement, ExecuteResult } from "../../src/core";
import { updateTransaction } from "../../src/core";
import { openRustSqliteDatabase } from "../../src/core/adapters/rust-sqlite";
import { openTestDb, type TestDb } from "../support/test-db";

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

let t: TestDb;
let bank: number;
let food: number;
let taxLineId: number;
let txn: number;
let bankSplit: number;
let setId: number;
let itemId: number;

beforeEach(async () => {
  t = openTestDb();
  const ledger = t.repos.ledger;
  const asset = (await ledger.getSystemAccount("root_asset"))!;
  const expense = (await ledger.getSystemAccount("root_expense"))!;
  bank = (
    await ledger.insertAccount({
      name: "Bank",
      type: "ASSET",
      subtype: "bank",
      parent_id: asset.id,
    })
  ).id;
  food = (await ledger.insertAccount({ name: "Food", type: "EXPENSE", parent_id: expense.id })).id;
  taxLineId = (await t.repos.taxLines.list())[0].id;
  const created = await ledger.insertTransaction({
    date: "2026-01-05",
    memo: "orig",
    splits: [
      { account_id: bank, amount_cents: -500 },
      { account_id: food, amount_cents: 500 },
    ],
  });
  txn = created.id;
  bankSplit = created.splits[0].id;
  const set = await t.repos.changeSets.insert({
    title: "Tidy",
    origin: "agent",
    conversation_id: null,
    items: [
      {
        kind: "set_payee",
        transaction_id: txn,
        split_index: null,
        account_id: null,
        before: { payee_id: null, payee_name: null },
        after: { payee_id: null, payee_name: "New Payee" },
      },
    ],
  });
  setId = set.id;
  itemId = set.items[0].id;
});

afterEach(() => t.close());

async function applyAll(repos: TestDb["repos"]): Promise<void> {
  const payee = await repos.payees.insert({ name: "New Payee" });
  await repos.changeSets.setItemAfter(itemId, { payee_id: payee.id, payee_name: "New Payee" });
  await updateTransaction(repos.ledger, txn, {
    date: "2026-02-01",
    memo: "changed",
    payee_id: payee.id,
    splits: [
      { account_id: bank, amount_cents: -700 },
      { account_id: food, amount_cents: 700 },
    ],
  });
  await repos.taxLines.setAccountTaxLine(food, taxLineId);
  const split = (await repos.ledger.getTransaction(txn))!.splits.find(
    (s) => s.account_id === bank,
  )!;
  expect(await repos.ledger.setSplitReconcileState(split.id, "n", "c")).toBe(1);
  await repos.changeSets.setDecisions(setId, [{ item_id: itemId, decision: "accepted" }]);
  await repos.changeSets.markCommitted(setId, [itemId], "2026-03-01T00:00:00Z");
}

describe("withTransaction composes batch-based and nested-transaction repo calls", () => {
  it("persists every call of a task-05 style commit", async () => {
    await t.repos.withTransaction(applyAll);

    const tx = (await t.repos.ledger.getTransaction(txn))!;
    expect(tx.date).toBe("2026-02-01");
    expect(tx.memo).toBe("changed");
    expect(tx.splits.map((s) => s.amount_cents).sort((a, b) => a - b)).toEqual([-700, 700]);
    expect(await t.repos.taxLines.getAccountTaxLine(food)).toBe(taxLineId);
    const states = await t.db.select<{ reconcile_state: string }>(
      "SELECT reconcile_state FROM splits WHERE transaction_id = ? AND account_id = ?",
      [txn, bank],
    );
    expect(states[0].reconcile_state).toBe("c");
    expect(await t.repos.payees.list()).toHaveLength(1);
    const set = (await t.repos.changeSets.get(setId))!;
    expect(set.status).toBe("committed");
    expect(set.committed_at).toBe("2026-03-01T00:00:00Z");
    expect(set.items[0].decision).toBe("accepted");
    expect(set.items[0].applied).toBe(true);
    expect(set.items[0].after).toEqual({ payee_id: tx.payee_id, payee_name: "New Payee" });
  });

  it("rolls every call back when the transaction throws afterwards", async () => {
    await expect(
      t.repos.withTransaction(async (repos) => {
        await applyAll(repos);
        throw new Error("forced");
      }),
    ).rejects.toThrow(/forced/);

    const tx = (await t.repos.ledger.getTransaction(txn))!;
    expect(tx.date).toBe("2026-01-05");
    expect(tx.memo).toBe("orig");
    expect(tx.payee_id).toBeNull();
    expect(tx.splits.map((s) => s.amount_cents).sort((a, b) => a - b)).toEqual([-500, 500]);
    expect(await t.repos.taxLines.getAccountTaxLine(food)).toBeNull();
    const states = await t.db.select<{ reconcile_state: string }>(
      "SELECT reconcile_state FROM splits WHERE transaction_id = ? AND account_id = ?",
      [txn, bank],
    );
    expect(states[0].reconcile_state).toBe("n");
    // The rolled-back bank split is still the original row, not a re-created one.
    const rolledBack = tx.splits.find((s) => s.account_id === bank)!;
    expect(rolledBack.id).toBe(bankSplit);
    expect(rolledBack.amount_cents).toBe(-500);
    expect(await t.repos.payees.list()).toHaveLength(0);
    const set = (await t.repos.changeSets.get(setId))!;
    expect(set.status).toBe("staged");
    expect(set.committed_at).toBeNull();
    expect(set.items[0].decision).toBe("pending");
    expect(set.items[0].applied).toBe(false);
    expect(set.items[0].after).toEqual({ payee_id: null, payee_name: "New Payee" });
  });
});

describe("inline batch savepoint cleanup (F5)", () => {
  it("sends ROLLBACK TO and then RELEASE of the same savepoint when a statement fails", async () => {
    const ok: ExecuteResult = { lastInsertId: 1, rowsAffected: 1 };
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (cmd, args) => {
      if (cmd === "open_book") return "/tmp/book.db";
      if ((args as { sql?: string } | undefined)?.sql === "BAD") throw "constraint failed";
      return ok;
    });
    const db = await openRustSqliteDatabase("/tmp/book.db");
    invokeMock.mockClear();
    const statements: BatchStatement[] = [
      { sql: "INSERT 1", params: [] },
      { sql: "BAD", params: [] },
    ];
    // The caller catches the batch error, so the outer transaction still commits.
    await db.transaction(async (tx) => {
      await expect(tx.batch(statements)).rejects.toThrow(/batch statement 1 failed/);
    });
    const sql = invokeMock.mock.calls.map(([, args]) => (args as { sql: string }).sql);
    const savepoint = /^SAVEPOINT (\S+)$/.exec(sql[1])![1];
    expect(sql).toEqual([
      "BEGIN IMMEDIATE",
      `SAVEPOINT ${savepoint}`,
      "INSERT 1",
      "BAD",
      `ROLLBACK TO ${savepoint}`,
      `RELEASE ${savepoint}`,
      "COMMIT",
    ]);
  });
});
