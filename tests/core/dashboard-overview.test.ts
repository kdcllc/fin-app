import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  getDashboardOverview,
  overviewPeriods,
  percentChange,
  postTransaction,
  type LedgerAccount,
  type LedgerRepo,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

// Every value is invented.
let t: TestDb;
let ledger: LedgerRepo;
let checking: LedgerAccount;
let savings: LedgerAccount;
let card: LedgerAccount;
let groceries: LedgerAccount;
let dining: LedgerAccount;
let salary: LedgerAccount;

async function root(role: Parameters<LedgerRepo["getSystemAccount"]>[0]) {
  const account = await ledger.getSystemAccount(role);
  if (account === null) throw new Error(`missing ${role}`);
  return account;
}

/** Spend from an account into a category (raw: expense +, funding −). */
function spend(date: string, from: LedgerAccount, category: LedgerAccount, cents: number) {
  return postTransaction(ledger, {
    date,
    splits: [
      { account_id: category.id, amount_cents: cents },
      { account_id: from.id, amount_cents: -cents },
    ],
  });
}

beforeEach(async () => {
  t = openTestDb();
  ledger = t.repos.ledger;
  const assets = await root("root_asset");
  checking = await ledger.insertAccount({
    name: "Sample Checking",
    type: "ASSET",
    subtype: "bank",
    parent_id: assets.id,
  });
  savings = await ledger.insertAccount({
    name: "Sample Savings",
    type: "ASSET",
    subtype: "savings",
    parent_id: assets.id,
  });
  card = await ledger.insertAccount({
    name: "Sample Card",
    type: "LIABILITY",
    subtype: "credit_card",
    parent_id: (await root("root_liability")).id,
  });
  const expenses = await root("root_expense");
  groceries = await ledger.insertAccount({
    name: "Groceries",
    type: "EXPENSE",
    parent_id: expenses.id,
  });
  dining = await ledger.insertAccount({ name: "Dining", type: "EXPENSE", parent_id: expenses.id });
  salary = await ledger.insertAccount({
    name: "Salary",
    type: "INCOME",
    parent_id: (await root("root_income")).id,
  });
});

afterEach(() => t.close());

describe("overviewPeriods", () => {
  it("counts the current month up to today and compares the same days of last month", () => {
    expect(overviewPeriods(2026, 3, "2026-03-20")).toEqual({
      period: { from: "2026-03-01", to: "2026-03-20" },
      compare: { from: "2026-02-01", to: "2026-02-20" },
    });
  });

  it("clamps the comparison day to a shorter month", () => {
    expect(overviewPeriods(2026, 3, "2026-03-31").compare).toEqual({
      from: "2026-02-01",
      to: "2026-02-28",
    });
  });

  it("uses whole months for a past month, across the year boundary", () => {
    expect(overviewPeriods(2026, 1, "2026-05-10")).toEqual({
      period: { from: "2026-01-01", to: "2026-01-31" },
      compare: { from: "2025-12-01", to: "2025-12-31" },
    });
  });
});

describe("percentChange", () => {
  it("rounds to whole percents and has nothing to compare with zero", () => {
    expect(percentChange(11200, 10000)).toBe(12);
    expect(percentChange(7500, 10000)).toBe(-25);
    expect(percentChange(5000, 0)).toBeNull();
  });
});

describe("getDashboardOverview", () => {
  it("sums cash, card debt, income, spending and the top categories in cents", async () => {
    // Opening money and February, for the comparison.
    await postTransaction(ledger, {
      date: "2026-02-01",
      splits: [
        { account_id: checking.id, amount_cents: 300000 },
        { account_id: salary.id, amount_cents: -300000 },
      ],
    });
    await spend("2026-02-10", checking, groceries, 20000);
    await spend("2026-02-25", checking, groceries, 99999); // after Feb 20: not compared
    // March up to the 20th.
    await postTransaction(ledger, {
      date: "2026-03-05",
      splits: [
        { account_id: savings.id, amount_cents: 50000 },
        { account_id: salary.id, amount_cents: -50000 },
      ],
    });
    await spend("2026-03-06", checking, groceries, 15000);
    await spend("2026-03-07", card, dining, 9000);
    await spend("2026-03-08", card, groceries, 1000);
    await spend("2026-03-25", checking, dining, 77777); // after today: not counted

    const o = await getDashboardOverview(ledger, { year: 2026, month: 3, today: "2026-03-20" });
    expect(o.cash).toEqual({ cents: 300000 - 20000 - 99999 - 15000 + 50000, accounts: 2 });
    expect(o.cards).toEqual({ cents: 10000, accounts: 1 });
    expect(o.income).toEqual({ cents: 50000, compare_cents: 300000 });
    expect(o.spending).toEqual({ cents: 25000, compare_cents: 20000 });
    expect(o.top_categories).toEqual([
      { account_id: groceries.id, name: "Groceries", cents: 16000 },
      { account_id: dining.id, name: "Dining", cents: 9000 },
    ]);
  });

  it("leaves archived and placeholder accounts out of cash", async () => {
    await postTransaction(ledger, {
      date: "2026-03-01",
      splits: [
        { account_id: savings.id, amount_cents: 1234 },
        { account_id: salary.id, amount_cents: -1234 },
      ],
    });
    await ledger.updateAccount(savings.id, { archived: true });
    const o = await getDashboardOverview(ledger, { year: 2026, month: 3, today: "2026-03-20" });
    expect(o.cash).toEqual({ cents: 0, accounts: 1 });
  });
});
