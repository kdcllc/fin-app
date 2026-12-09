import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let txn: number;
let ids: number[];

beforeEach(async () => {
  t = openTestDb();
  const ledger = t.repos.ledger;
  const asset = (await ledger.getSystemAccount("root_asset"))!;
  const expense = (await ledger.getSystemAccount("root_expense"))!;
  const bank = (
    await ledger.insertAccount({
      name: "Bank",
      type: "ASSET",
      subtype: "bank",
      parent_id: asset.id,
    })
  ).id;
  const food = (
    await ledger.insertAccount({ name: "Food", type: "EXPENSE", parent_id: expense.id })
  ).id;
  txn = (await t.db.execute("INSERT INTO transactions (date) VALUES ('2026-01-05')")).lastInsertId;
  const other = (await t.db.execute("INSERT INTO transactions (date) VALUES ('2026-01-04')"))
    .lastInsertId;
  await t.db.execute(
    "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (?, ?, ?)",
    [other, bank, 0],
  );
  ids = [];
  for (const [acct, amt] of [
    [bank, -1000],
    [food, 400],
    [food, 300],
    [food, 300],
  ]) {
    ids.push(
      (
        await t.db.execute(
          "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (?, ?, ?)",
          [txn, acct, amt],
        )
      ).lastInsertId,
    );
  }
});

afterEach(() => t.close());

describe("LedgerRepo.getSplitLocation", () => {
  it("returns the index matching getTransaction().splits for first, middle and last", async () => {
    const stored = (await t.repos.ledger.getTransaction(txn))!;
    for (const i of [0, 2, stored.splits.length - 1]) {
      expect(await t.repos.ledger.getSplitLocation(stored.splits[i].id)).toEqual({
        transaction_id: txn,
        split_index: i,
      });
    }
  });

  it("returns null for unknown, non-integer, zero and negative ids", async () => {
    for (const bad of [999999, 1.5, 0, -1]) {
      expect(await t.repos.ledger.getSplitLocation(bad)).toBeNull();
    }
  });

  it("issues a single SELECT by id", async () => {
    const spy = vi.spyOn(t.db, "select");
    await t.repos.ledger.getSplitLocation(ids[2]);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0]).toMatch(/^SELECT /);
    expect(spy.mock.calls[0][1]).toEqual([ids[2]]);
  });
});
