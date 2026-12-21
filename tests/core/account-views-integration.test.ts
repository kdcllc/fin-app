import { afterEach, describe, expect, it } from "vitest";
import {
  ACCOUNT_VIEW_PRESETS,
  reportScopeForView,
  runReportQuery,
  type AccountViewCriteria,
  type ReportDimension,
  type ReportFilter,
  type ReportGrain,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;

afterEach(() => {
  t.close();
});

interface SeedPayment {
  account: string;
  category: string | null;
  payee: "Alpha" | "Beta";
  date: string;
  cents: number;
}

/**
 * Seed payments with literal expectations below. Odd-numbered payments are
 * dated 2026-01-15, even-numbered 2026-02-20. Accounts: Checking (bank),
 * Wallet (cash), Old Bank (bank, ARCHIVED), Visa (credit_card), Car Loan (loan).
 * Categories: Groceries, Utilities, Legacy (ARCHIVED), plus uncategorized (null).
 */
const PAYMENTS: SeedPayment[] = [
  { account: "Checking", category: "Groceries", payee: "Alpha", date: "2026-01-15", cents: 1000 },
  { account: "Checking", category: "Utilities", payee: "Alpha", date: "2026-02-20", cents: 2000 },
  { account: "Wallet", category: "Groceries", payee: "Alpha", date: "2026-01-15", cents: 300 },
  { account: "Old Bank", category: "Utilities", payee: "Alpha", date: "2026-02-20", cents: 4000 },
  { account: "Visa", category: "Groceries", payee: "Alpha", date: "2026-01-15", cents: 5000 },
  { account: "Visa", category: "Legacy", payee: "Beta", date: "2026-02-20", cents: 600 },
  { account: "Car Loan", category: "Utilities", payee: "Beta", date: "2026-01-15", cents: 70 },
  { account: "Checking", category: null, payee: "Beta", date: "2026-02-20", cents: 80 },
  { account: "Old Bank", category: "Legacy", payee: "Beta", date: "2026-01-15", cents: 900 },
  { account: "Visa", category: null, payee: "Beta", date: "2026-02-20", cents: 11 },
];

const WINDOW = { from: "2026-01-01", to: "2026-02-28" };

async function seedBook(): Promise<void> {
  const { repos } = t;
  const accountIds = new Map<string, number>();
  for (const [name, kind] of [
    ["Checking", "checking"],
    ["Wallet", "cash"],
    ["Old Bank", "checking"],
    ["Visa", "credit"],
    ["Car Loan", "loan"],
  ] as const) {
    accountIds.set(name, (await repos.accounts.insert({ name, kind })).id);
  }
  const categoryIds = new Map<string, number>();
  for (const name of ["Groceries", "Utilities", "Legacy"]) {
    categoryIds.set(name, (await repos.categories.insert({ name })).id);
  }
  const payeeIds = new Map<string, number>();
  for (const name of ["Alpha", "Beta"]) {
    payeeIds.set(name, (await repos.payees.insert({ name })).id);
  }
  for (const p of PAYMENTS) {
    await repos.payments.insert({
      payee_id: payeeIds.get(p.payee)!,
      account_id: accountIds.get(p.account)!,
      category_id: p.category === null ? null : categoryIds.get(p.category)!,
      date: p.date,
      amount_cents: p.cents,
      source: "manual",
    });
  }
  // Archive AFTER the payments exist: archived entities keep their history.
  await repos.accounts.archive(accountIds.get("Old Bank")!);
  await repos.categories.archive(categoryIds.get("Legacy")!);
}

async function scopeFilter(criteria: AccountViewCriteria): Promise<ReportFilter> {
  const accounts = await t.repos.ledger.listAccounts();
  const uncategorized = await t.repos.ledger.getSystemAccount("uncategorized");
  const scope = reportScopeForView(criteria, accounts, uncategorized?.id ?? null);
  const filter: ReportFilter = { ...WINDOW };
  if (scope.accountIds !== undefined) filter.accountIds = scope.accountIds;
  if (scope.categoryIds !== undefined) {
    filter.categoryIds = scope.categoryIds;
    filter.includeUncategorized = scope.includeUncategorized;
  }
  return filter;
}

async function query(dimension: ReportDimension, grain: ReportGrain, filter: ReportFilter) {
  return runReportQuery(t.repos, { dimension, grain, filter });
}

const sum = (rows: Array<{ total_cents: number }>) => rows.reduce((n, r) => n + r.total_cents, 0);

/** Independent oracle: sum seed payments whose funding account is in `accounts`. */
function expectedSum(pred: (p: SeedPayment) => boolean): number {
  return PAYMENTS.filter(pred).reduce((n, p) => n + p.cents, 0);
}

function preset(id: string): AccountViewCriteria {
  const found = ACCOUNT_VIEW_PRESETS.find((p) => p.id === id);
  if (!found) throw new Error(`no preset ${id}`);
  return found.criteria;
}

describe("account views: migration upgrade 13 -> 14", () => {
  it("preserves existing rows and creates both tables empty", async () => {
    t = openTestDb({ upToVersion: 13 });
    const tables13 = await t.db.select<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('account_views', 'account_view_state')",
    );
    expect(tables13).toEqual([]); // precondition: not yet migrated

    // The current repositories write `check_number` (migration 25); give this old schema a
    // stand-in column while seeding, and drop it again so migration 25 upgrades a genuine v13 book.
    await t.db.execute("ALTER TABLE transactions ADD COLUMN check_number TEXT");
    await seedBook();
    await t.db.execute("ALTER TABLE transactions DROP COLUMN check_number");
    const snapshot = async () => ({
      accounts: await t.db.select("SELECT * FROM accounts ORDER BY id"),
      transactions: await t.db.select("SELECT * FROM transactions ORDER BY id"),
      splits: await t.db.select("SELECT * FROM splits ORDER BY id"),
      payees: await t.db.select("SELECT * FROM payees ORDER BY id"),
    });
    const before = await snapshot();
    expect(before.transactions).toHaveLength(PAYMENTS.length);
    expect(before.splits).toHaveLength(PAYMENTS.length * 2);

    t.applyRemainingMigrations();

    // Migration 25 only adds the nullable check_number column to transactions;
    // migration 34 only adds nullable accounts.commodity_id and splits.quantity.
    expect(await snapshot()).toEqual({
      ...before,
      accounts: (before.accounts as object[]).map((row) => ({ ...row, commodity_id: null })),
      transactions: (before.transactions as object[]).map((row) => ({
        ...row,
        check_number: null,
      })),
      splits: (before.splits as object[]).map((row) => ({ ...row, quantity: null })),
    });
    const tables = await t.db.select<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('account_views', 'account_view_state') ORDER BY name",
    );
    expect(tables.map((r) => r.name)).toEqual(["account_view_state", "account_views"]);
    expect(await t.db.select("SELECT * FROM account_views")).toEqual([]);
    expect(await t.db.select("SELECT * FROM account_view_state")).toEqual([]);
    // Fresh state reads as the default after upgrade.
    expect((await t.repos.accountViews.getState()).ref).toEqual({ kind: "preset", id: "all" });
  });
});

describe("account views: report scope on a seeded book", () => {
  it("every preset's category grand total equals the independent seed sum (archived entities count)", async () => {
    t = openTestDb();
    await seedBook();

    const bankCash = ["Checking", "Wallet", "Old Bank"];
    const expected: Array<[string, number]> = [
      // Includes the ARCHIVED Old Bank (4000 + 900): report scope treats includeArchived as true.
      ["bank-cash", expectedSum((p) => bankCash.includes(p.account))],
      ["credit-cards", expectedSum((p) => p.account === "Visa")],
      ["loans", expectedSum((p) => p.account === "Car Loan")],
      // Income-only view restricts neither role -> unrestricted.
      ["income", expectedSum(() => true)],
      // Expenses includes every EXPENSE account incl. Uncategorized + archived Legacy.
      ["expenses", expectedSum(() => true)],
      ["all", expectedSum(() => true)],
    ];
    // Hard-coded literals guard the oracle itself.
    expect(Object.fromEntries(expected)).toEqual({
      "bank-cash": 8280,
      "credit-cards": 5611,
      loans: 70,
      income: 13961,
      expenses: 13961,
      all: 13961,
    });

    for (const [id, cents] of expected) {
      const rows = await query("category", "all", await scopeFilter(preset(id)));
      expect(sum(rows), `preset ${id}`).toBe(cents);
    }
  });

  it("archived account and archived category payments are included, not dropped", async () => {
    t = openTestDb();
    await seedBook();
    const rows = await query("category", "all", await scopeFilter(preset("bank-cash")));
    const byLabel = Object.fromEntries(rows.map((r) => [r.groupLabel, r.total_cents]));
    expect(byLabel.Utilities).toBe(2000 + 4000); // 4000 is from archived Old Bank
    expect(byLabel.Legacy).toBe(900); // archived category via archived account
  });

  it("an Expense-category view restricts categories and excludes Uncategorized", async () => {
    t = openTestDb();
    await seedBook();
    const criteria: AccountViewCriteria = {
      types: ["EXPENSE"],
      subtypes: [],
      search: "Groceries",
      accountIds: [],
      hideZero: false,
      includeArchived: false,
    };
    const rows = await query("category", "all", await scopeFilter(criteria));
    expect(sum(rows)).toBe(expectedSum((p) => p.category === "Groceries")); // 6300
    expect(rows.map((r) => r.groupLabel)).toEqual(["Groceries"]);
  });

  it("a view matching nothing yields zero rows", async () => {
    t = openTestDb();
    await seedBook();
    const criteria: AccountViewCriteria = {
      ...preset("all"),
      types: ["EQUITY"],
      search: "no-such-account-zzz",
    };
    expect(await query("category", "all", await scopeFilter(criteria))).toEqual([]);
  });

  it("'All accounts' totals are identical to an unfiltered query on every dimension/grain", async () => {
    t = openTestDb();
    await seedBook();
    const filter = await scopeFilter(preset("all"));
    expect(filter.accountIds).toBeUndefined();
    expect(filter.categoryIds).toBeUndefined();
    for (const [dimension, grain] of [
      ["category", "all"],
      ["payee", "all"],
      ["account", "all"],
      ["total", "month"],
      ["total", "year"],
    ] as const) {
      const scoped = await query(dimension, grain, filter);
      const unfiltered = await query(dimension, grain, { ...WINDOW });
      expect(scoped, `${dimension}/${grain}`).toEqual(unfiltered);
      expect(sum(scoped)).toBe(13961);
    }
  });

  it("scope filters apply on payee/all, total/month and total/year dimensions", async () => {
    t = openTestDb();
    await seedBook();
    const filter = await scopeFilter(preset("bank-cash"));

    // payee/all: bank-cash payments are 1-4 (Alpha) and 8, 9 (Beta).
    const payees = await query("payee", "all", filter);
    const byPayee = Object.fromEntries(payees.map((r) => [r.groupLabel, r.total_cents]));
    expect(byPayee).toEqual({
      Alpha: expectedSum((p) => p.payee === "Alpha" && p.account !== "Visa"),
      Beta: expectedSum(
        (p) => p.payee === "Beta" && ["Checking", "Wallet", "Old Bank"].includes(p.account),
      ),
    });
    expect(byPayee).toEqual({ Alpha: 7300, Beta: 980 });

    // total/month
    const months = await query("total", "month", filter);
    const byMonth = Object.fromEntries(months.map((r) => [r.periodKey, r.total_cents]));
    expect(byMonth["2026-01"]).toBe(1000 + 300 + 900);
    expect(byMonth["2026-02"]).toBe(2000 + 4000 + 80);
    expect(sum(months)).toBe(8280);

    // total/year
    const years = await query("total", "year", filter);
    expect(years.map((r) => r.periodKey)).toEqual(["2026"]);
    expect(sum(years)).toBe(8280);
  });

  it("account dimension under the credit-cards view only lists Visa", async () => {
    t = openTestDb();
    await seedBook();
    const rows = await query("account", "all", await scopeFilter(preset("credit-cards")));
    expect(rows.map((r) => [r.groupLabel, r.total_cents])).toEqual([["Visa", 5611]]);
  });
});
