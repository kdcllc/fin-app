import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ForeignKeyViolationError,
  ValidationError,
  getRegisterSummary,
  postTransaction,
  type LedgerAccount,
  type LedgerRepo,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let ledger: LedgerRepo;
let checking: LedgerAccount;
let card: LedgerAccount;
let groceries: LedgerAccount;
let dining: LedgerAccount;

const TODAY = "2025-06-15";

async function root(role: "root_asset" | "root_liability" | "root_expense") {
  const account = await ledger.getSystemAccount(role);
  if (account === null) throw new Error(`missing ${role}`);
  return account;
}

beforeEach(async () => {
  t = openTestDb();
  ledger = t.repos.ledger;
  checking = await ledger.insertAccount({
    name: "Checking",
    type: "ASSET",
    subtype: "bank",
    parent_id: (await root("root_asset")).id,
  });
  card = await ledger.insertAccount({
    name: "Card",
    type: "LIABILITY",
    subtype: "credit_card",
    parent_id: (await root("root_liability")).id,
  });
  const expense = await root("root_expense");
  groceries = await ledger.insertAccount({
    name: "Groceries",
    type: "EXPENSE",
    parent_id: expense.id,
  });
  dining = await ledger.insertAccount({ name: "Dining", type: "EXPENSE", parent_id: expense.id });
});

afterEach(() => t.close());

/** Posts a two-split transaction: `account` gets `cents` (signed), groceries the opposite. */
async function post(date: string, account: LedgerAccount, cents: number) {
  return postTransaction(ledger, {
    date,
    splits: [
      { account_id: account.id, amount_cents: cents },
      { account_id: groceries.id, amount_cents: -cents },
    ],
  });
}

async function setState(transactionId: number, state: "n" | "c" | "y", accountId: number) {
  await t.db.execute(
    "UPDATE splits SET reconcile_state = ? WHERE transaction_id = ? AND account_id = ?",
    [state, transactionId, accountId],
  );
}

describe("getRegisterSummary", () => {
  it("returns zeros for an account with no splits", async () => {
    expect(await getRegisterSummary(ledger, checking.id, TODAY)).toEqual({
      present_cents: 0,
      future_cents: 0,
      cleared_cents: 0,
      reconciled_cents: 0,
      projected_minimum_cents: 0,
    });
  });

  it("splits an ASSET into present, future, cleared and reconciled", async () => {
    const a = await post("2025-06-01", checking, 10000); // n
    const b = await post("2025-06-10", checking, -2000); // c
    const c = await post("2025-06-12", checking, 500); // y
    await post("2025-07-01", checking, 300); // future, n
    await setState(a.id, "n", checking.id);
    await setState(b.id, "c", checking.id);
    await setState(c.id, "y", checking.id);
    const summary = await getRegisterSummary(ledger, checking.id, TODAY);
    expect(summary).toEqual({
      present_cents: 8500,
      future_cents: 8800,
      cleared_cents: -1500,
      reconciled_cents: 500,
      projected_minimum_cents: 8500,
    });
    for (const value of Object.values(summary)) expect(Number.isInteger(value)).toBe(true);
  });

  it("flips the sign for a LIABILITY", async () => {
    const a = await post("2025-06-01", card, -7000); // owe 7000
    await post("2025-06-02", card, 1000); // payment
    await setState(a.id, "c", card.id);
    expect(await getRegisterSummary(ledger, card.id, TODAY)).toEqual({
      present_cents: 6000,
      future_cents: 6000,
      cleared_cents: 7000,
      reconciled_cents: 0,
      projected_minimum_cents: 6000,
    });
  });

  it("projected minimum dips below present after a future withdrawal then recovers", async () => {
    await post("2025-06-01", checking, 5000);
    await post("2025-06-20", checking, -8000); // -3000
    await post("2025-06-25", checking, 10000); // 7000
    const summary = await getRegisterSummary(ledger, checking.id, TODAY);
    expect(summary.present_cents).toBe(5000);
    expect(summary.future_cents).toBe(7000);
    expect(summary.projected_minimum_cents).toBe(-3000);
  });

  it("projected minimum for a LIABILITY uses the natural running balance", async () => {
    await post("2025-06-01", card, -1000); // natural 1000
    await post("2025-06-20", card, 4000); // natural -3000
    const summary = await getRegisterSummary(ledger, card.id, TODAY);
    expect(summary.projected_minimum_cents).toBe(-3000);
  });

  it("counts a transaction exactly on today as present", async () => {
    await post(TODAY, checking, 1234);
    await post("2025-06-16", checking, 100);
    const summary = await getRegisterSummary(ledger, checking.id, TODAY);
    expect(summary.present_cents).toBe(1234);
    expect(summary.future_cents).toBe(1334);
  });

  it("counts a multi-split transaction by its own split amount", async () => {
    const tx = await postTransaction(ledger, {
      date: "2025-06-01",
      splits: [
        { account_id: groceries.id, amount_cents: 3000 },
        { account_id: dining.id, amount_cents: 2000 },
        { account_id: checking.id, amount_cents: -5000 },
      ],
    });
    await setState(tx.id, "y", checking.id);
    const summary = await getRegisterSummary(ledger, checking.id, TODAY);
    expect(summary).toEqual({
      present_cents: -5000,
      future_cents: -5000,
      cleared_cents: -5000,
      reconciled_cents: -5000,
      projected_minimum_cents: -5000,
    });
    expect((await getRegisterSummary(ledger, groceries.id, TODAY)).present_cents).toBe(3000);
  });

  it("rejects an invalid today with a ValidationError naming the label", async () => {
    const error = await getRegisterSummary(ledger, checking.id, "06/15/2025").catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as Error).message).toBe("today must be an ISO date (YYYY-MM-DD).");
    await expect(getRegisterSummary(ledger, checking.id, "2025-02-30")).rejects.toThrow(
      ValidationError,
    );
  });

  it("rejects an unknown account", async () => {
    await expect(getRegisterSummary(ledger, 999999, TODAY)).rejects.toBeInstanceOf(
      ForeignKeyViolationError,
    );
  });
});
