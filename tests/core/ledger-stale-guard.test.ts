import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  StaleTransactionError,
  deleteTransaction,
  getTransaction,
  postTransaction,
  updateTransaction,
  type LedgerAccount,
  type LedgerRepo,
  type NewTransaction,
  type Transaction,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let ledger: LedgerRepo;
let checking: LedgerAccount;
let food: LedgerAccount;
let fuel: LedgerAccount;
let payeeA: number;
let payeeB: number;

async function account(
  name: string,
  type: "ASSET" | "EXPENSE",
  role: "root_asset" | "root_expense",
) {
  const root = (await ledger.getSystemAccount(role))!;
  return ledger.insertAccount({ name, type, parent_id: root.id });
}

function input(over: Partial<NewTransaction> = {}): NewTransaction {
  return {
    date: "2031-03-04",
    payee_id: payeeA,
    memo: "stale memo",
    check_number: "501",
    splits: [
      { account_id: food.id, amount_cents: 1234, memo: "s1" },
      { account_id: checking.id, amount_cents: -1234 },
    ],
    ...over,
  };
}

beforeEach(async () => {
  t = openTestDb();
  ledger = t.repos.ledger;
  checking = await account("Guard Checking", "ASSET", "root_asset");
  food = await account("Guard Food", "EXPENSE", "root_expense");
  fuel = await account("Guard Fuel", "EXPENSE", "root_expense");
  payeeA = (await t.db.execute("INSERT INTO payees (name) VALUES (?)", ["Guard A"])).lastInsertId;
  payeeB = (await t.db.execute("INSERT INTO payees (name) VALUES (?)", ["Guard B"])).lastInsertId;
});
afterEach(() => t.close());

async function seed(): Promise<Transaction> {
  return postTransaction(ledger, input());
}

/** Change the stored row behind the caller's back, keeping the rest. */
const outside: Record<string, (tx: Transaction) => NewTransaction> = {
  date: () => input({ date: "2031-03-05" }),
  payee: () => input({ payee_id: payeeB }),
  memo: () => input({ memo: "other" }),
  "check number": () => input({ check_number: "502" }),
  "split account": () =>
    input({
      splits: [
        { account_id: fuel.id, amount_cents: 1234, memo: "s1" },
        { account_id: checking.id, amount_cents: -1234 },
      ],
    }),
  "split amount": () =>
    input({
      splits: [
        { account_id: food.id, amount_cents: 1300, memo: "s1" },
        { account_id: checking.id, amount_cents: -1300 },
      ],
    }),
  "split memo": () =>
    input({
      splits: [
        { account_id: food.id, amount_cents: 1234, memo: "changed" },
        { account_id: checking.id, amount_cents: -1234 },
      ],
    }),
};

describe("stale guard", () => {
  for (const [field, change] of Object.entries(outside)) {
    it(`refuses update and delete after a changed ${field}`, async () => {
      const seen = await seed();
      await updateTransaction(ledger, seen.id, change(seen));
      const stored = (await getTransaction(ledger, seen.id))!;
      await expect(
        updateTransaction(ledger, seen.id, input({ memo: "mine" }), { expected: seen }),
      ).rejects.toBeInstanceOf(StaleTransactionError);
      await expect(deleteTransaction(ledger, seen.id, { expected: seen })).rejects.toBeInstanceOf(
        StaleTransactionError,
      );
      expect(await getTransaction(ledger, seen.id)).toEqual(stored);
    });
  }

  it("refuses after a changed reconcile state", async () => {
    const seen = await seed();
    await t.db.execute("UPDATE splits SET reconcile_state = 'c' WHERE id = ?", [seen.splits[0].id]);
    await expect(
      updateTransaction(ledger, seen.id, input(), { expected: seen }),
    ).rejects.toBeInstanceOf(StaleTransactionError);
  });

  it("saves when expected matches, ignoring split order and ids", async () => {
    const seen = await seed();
    const reordered = { ...seen, splits: [...seen.splits].reverse().map((s) => ({ ...s, id: 0 })) };
    const saved = await updateTransaction(ledger, seen.id, input({ memo: "fresh" }), {
      expected: reordered,
    });
    expect(saved?.memo).toBe("fresh");
    expect(await deleteTransaction(ledger, seen.id, { expected: saved! })).toBe(true);
  });

  it("behaves as before without expected", async () => {
    const seen = await seed();
    await updateTransaction(ledger, seen.id, input({ memo: "x" }));
    const saved = await updateTransaction(ledger, seen.id, input({ memo: "y" }));
    expect(saved?.memo).toBe("y");
    expect(await deleteTransaction(ledger, seen.id)).toBe(true);
  });

  it("keeps null / false for an unknown id even with expected", async () => {
    const seen = await seed();
    expect(await updateTransaction(ledger, 9999, input(), { expected: seen })).toBeNull();
    expect(await deleteTransaction(ledger, 9999, { expected: seen })).toBe(false);
  });
});
