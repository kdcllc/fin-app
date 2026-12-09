import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let bank: number;
let other: number;
let txn: number;
let bankSplit: number;
let otherSplit: number;

async function state(splitId: number): Promise<string> {
  const rows = await t.db.select<{ reconcile_state: string }>(
    "SELECT reconcile_state FROM splits WHERE id = ?",
    [splitId],
  );
  return rows[0].reconcile_state;
}

async function addSplit(transactionId: number, account: number, amount: number, st: string) {
  return (
    await t.db.execute(
      "INSERT INTO splits (transaction_id, account_id, amount_cents, reconcile_state) VALUES (?, ?, ?, ?)",
      [transactionId, account, amount, st],
    )
  ).lastInsertId;
}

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
  other = (await ledger.insertAccount({ name: "Food", type: "EXPENSE", parent_id: expense.id })).id;
  txn = (await t.db.execute("INSERT INTO transactions (date) VALUES ('2026-01-05')")).lastInsertId;
  bankSplit = await addSplit(txn, bank, -500, "n");
  otherSplit = await addSplit(txn, other, 500, "n");
});

afterEach(() => t.close());

describe("LedgerRepo.setSplitReconcileState", () => {
  it("moves n to c and returns 1", async () => {
    expect(await t.repos.ledger.setSplitReconcileState(bankSplit, "n", "c")).toBe(1);
    expect(await state(bankSplit)).toBe("c");
  });

  it("moves c back to n and returns 1", async () => {
    await t.db.execute("UPDATE splits SET reconcile_state = 'c' WHERE id = ?", [bankSplit]);
    expect(await t.repos.ledger.setSplitReconcileState(bankSplit, "c", "n")).toBe(1);
    expect(await state(bankSplit)).toBe("n");
  });

  it("returns 0 and leaves the split unchanged when it is not in the from state", async () => {
    expect(await t.repos.ledger.setSplitReconcileState(bankSplit, "c", "n")).toBe(0);
    expect(await state(bankSplit)).toBe("n");
    await t.db.execute("UPDATE splits SET reconcile_state = 'c' WHERE id = ?", [bankSplit]);
    expect(await t.repos.ledger.setSplitReconcileState(bankSplit, "n", "c")).toBe(0);
    expect(await state(bankSplit)).toBe("c");
  });

  it("never touches a reconciled (y) split, whatever from is", async () => {
    await t.db.execute("UPDATE splits SET reconcile_state = 'y' WHERE id = ?", [bankSplit]);
    expect(await t.repos.ledger.setSplitReconcileState(bankSplit, "n", "c")).toBe(0);
    expect(await t.repos.ledger.setSplitReconcileState(bankSplit, "c", "n")).toBe(0);
    expect(await state(bankSplit)).toBe("y");
  });

  it("returns 0 for a missing split id", async () => {
    expect(await t.repos.ledger.setSplitReconcileState(987654, "n", "c")).toBe(0);
  });

  it("changes only the targeted split, not siblings in the transaction or other transactions", async () => {
    const txn2 = (await t.db.execute("INSERT INTO transactions (date) VALUES ('2026-01-06')"))
      .lastInsertId;
    const sameAccount = await addSplit(txn2, bank, -100, "n");
    const sibling = await addSplit(txn, bank, 0, "n");
    expect(await t.repos.ledger.setSplitReconcileState(bankSplit, "n", "c")).toBe(1);
    expect(await state(bankSplit)).toBe("c");
    expect(await state(otherSplit)).toBe("n");
    expect(await state(sameAccount)).toBe("n");
    expect(await state(sibling)).toBe("n");
    const ids = await t.db.select<{ id: number }>(
      "SELECT id FROM splits WHERE transaction_id = ? ORDER BY id",
      [txn],
    );
    expect(ids.map((r) => r.id)).toEqual([bankSplit, otherSplit, sibling]);
  });
});
