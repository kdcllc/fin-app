/**
 * Book-wide transaction search over a small invented ledger (CLAUDE.md rule 6):
 * a deposit, a transfer, a 3-way split, a payment-shaped expense, a no-payee
 * purchase and a split-less transaction. Amounts are integer cents.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  TRANSACTION_SEARCH_DEFAULT_LIMIT,
  TRANSACTION_SEARCH_MAX_LIMIT,
  ValidationError,
  hasSearchCriteria,
  matchesSearchWords,
  normalizeSearchText,
  parseSearchAmount,
  postTransaction,
  searchTransactions,
  type LedgerAccount,
  type TransactionSearchQuery,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

interface Book {
  accounts: {
    checking: number;
    savings: number;
    food: number;
    groceries: number;
    dining: number;
    household: number;
    wages: number;
  };
  tx: {
    deposit: number;
    transfer: number;
    split: number;
    cafe: number;
    tip: number;
    empty: number;
  };
}

let t: TestDb;
let b: Book;

async function root(
  db: TestDb,
  role: "root_asset" | "root_income" | "root_expense",
): Promise<LedgerAccount> {
  const account = await db.repos.ledger.getSystemAccount(role);
  if (account === null) throw new Error(`missing ${role}`);
  return account;
}

async function buildBook(db: TestDb): Promise<Book> {
  const { ledger, payees } = db.repos;
  const [assets, income, expenses] = await Promise.all([
    root(db, "root_asset"),
    root(db, "root_income"),
    root(db, "root_expense"),
  ]);
  const checking = await ledger.insertAccount({
    name: "Checking",
    type: "ASSET",
    subtype: "bank",
    parent_id: assets.id,
  });
  const savings = await ledger.insertAccount({
    name: "Savings",
    type: "ASSET",
    subtype: "bank",
    parent_id: assets.id,
  });
  const food = await ledger.insertAccount({
    name: "Food",
    type: "EXPENSE",
    parent_id: expenses.id,
  });
  const groceries = await ledger.insertAccount({
    name: "Groceries",
    type: "EXPENSE",
    parent_id: food.id,
  });
  const dining = await ledger.insertAccount({
    name: "Dining",
    type: "EXPENSE",
    parent_id: food.id,
  });
  const household = await ledger.insertAccount({
    name: "Household",
    type: "EXPENSE",
    parent_id: expenses.id,
  });
  const wages = await ledger.insertAccount({ name: "Wages", type: "INCOME", parent_id: income.id });

  const payroll = await payees.insert({ name: "Northwind Payroll" });
  const hardware = await payees.insert({ name: "Bluebird Hardware" });
  const cafe = await payees.insert({ name: "Café Lumière" });

  const deposit = await postTransaction(ledger, {
    date: "2026-01-05",
    payee_id: payroll.id,
    memo: "January pay",
    splits: [
      { account_id: checking.id, amount_cents: 250_000, reconcile_state: "y" },
      { account_id: wages.id, amount_cents: -250_000 },
    ],
  });
  const transfer = await postTransaction(ledger, {
    date: "2026-01-10",
    memo: "Move to reserve",
    splits: [
      { account_id: checking.id, amount_cents: -50_000, reconcile_state: "c" },
      { account_id: savings.id, amount_cents: 50_000 },
    ],
  });
  const split = await postTransaction(ledger, {
    date: "2026-01-15",
    payee_id: hardware.id,
    check_number: "2041",
    splits: [
      { account_id: checking.id, amount_cents: -12_000 },
      { account_id: household.id, amount_cents: 7_000, memo: "paint rollers" },
      { account_id: groceries.id, amount_cents: 5_000, memo: "snacks" },
    ],
  });
  const cafeTx = await postTransaction(ledger, {
    date: "2026-01-20",
    payee_id: cafe.id,
    splits: [
      { account_id: checking.id, amount_cents: -4_510, reconcile_state: "c" },
      { account_id: dining.id, amount_cents: 4_510 },
    ],
  });
  const tip = await postTransaction(ledger, {
    date: "2026-01-20",
    memo: "Cash tip",
    splits: [
      { account_id: dining.id, amount_cents: 700 },
      { account_id: checking.id, amount_cents: -700 },
    ],
  });
  // A transaction with no splits cannot be posted through core; insert it directly.
  const empty = await db.db.execute(
    "INSERT INTO transactions (date, memo) VALUES ('2025-12-01', 'Opening note')",
  );
  return {
    accounts: {
      checking: checking.id,
      savings: savings.id,
      food: food.id,
      groceries: groceries.id,
      dining: dining.id,
      household: household.id,
      wages: wages.id,
    },
    tx: {
      deposit: deposit.id,
      transfer: transfer.id,
      split: split.id,
      cafe: cafeTx.id,
      tip: tip.id,
      empty: empty.lastInsertId,
    },
  };
}

async function ids(query: TransactionSearchQuery): Promise<number[]> {
  const res = await searchTransactions(t.repos, query);
  return res.rows.map((r) => r.transaction_id);
}

beforeEach(async () => {
  t = openTestDb();
  b = await buildBook(t);
});
afterEach(() => t.close());

describe("searchTransactions: row shape", () => {
  it("empty criteria returns every transaction newest first (date, then id)", async () => {
    const res = await searchTransactions(t.repos, {});
    expect(res.count).toBe(6);
    expect(res.truncated).toBe(false);
    expect(res.rows.map((r) => r.transaction_id)).toEqual([
      b.tx.tip,
      b.tx.cafe,
      b.tx.split,
      b.tx.transfer,
      b.tx.deposit,
      b.tx.empty,
    ]);
    expect(b.tx.tip).toBeGreaterThan(b.tx.cafe); // same date: id breaks the tie
  });

  it("deposit shows the funding account, its amount and state, and the counterpart", async () => {
    const [row] = (await searchTransactions(t.repos, { text: "northwind" })).rows;
    expect(row).toEqual({
      transaction_id: b.tx.deposit,
      date: "2026-01-05",
      payee_id: expect.any(Number),
      payee_name: "Northwind Payroll",
      account_id: b.accounts.checking,
      account_name: "Checking",
      category_name: "Wages",
      memo: "January pay",
      check_number: null,
      amount_cents: 250_000,
      reconcile_state: "y",
    });
  });

  it("transfer between two asset accounts uses the first asset split", async () => {
    const [row] = (await searchTransactions(t.repos, { text: "reserve" })).rows;
    expect(row.transaction_id).toBe(b.tx.transfer);
    expect(row.account_id).toBe(b.accounts.checking);
    expect(row.amount_cents).toBe(-50_000);
    expect(row.category_name).toBe("Savings");
    expect(row.payee_name).toBeNull();
  });

  it("3-way split is one row labelled Split (2) with its check number", async () => {
    const res = await searchTransactions(t.repos, { text: "bluebird" });
    expect(res.count).toBe(1);
    expect(res.rows[0]).toMatchObject({
      transaction_id: b.tx.split,
      account_name: "Checking",
      category_name: "Split (2)",
      amount_cents: -12_000,
      check_number: "2041",
      memo: "",
      reconcile_state: "n",
    });
  });

  it("payment-shaped expense and no-payee purchase", async () => {
    const res = await searchTransactions(t.repos, { from: "2026-01-20", to: "2026-01-20" });
    expect(res.rows.map((r) => [r.transaction_id, r.payee_name, r.category_name])).toEqual([
      [b.tx.tip, null, "Dining"],
      [b.tx.cafe, "Café Lumière", "Dining"],
    ]);
    // tip has no asset split first: the first ASSET split (checking) is still the row split.
    expect(res.rows[0].account_id).toBe(b.accounts.checking);
    expect(res.rows[0].amount_cents).toBe(-700);
  });

  it("transaction with no splits still appears with empty account fields", async () => {
    const [row] = (await searchTransactions(t.repos, { text: "opening" })).rows;
    expect(row).toMatchObject({
      transaction_id: b.tx.empty,
      account_id: null,
      account_name: "",
      category_name: "",
      amount_cents: 0,
      reconcile_state: "n",
      memo: "Opening note",
    });
  });
});

describe("searchTransactions: text matching", () => {
  it.each([
    ["payee", "payroll", "deposit"],
    ["transaction memo", "january", "deposit"],
    ["split memo", "rollers", "split"],
    ["check number", "2041", "split"],
    ["account name", "savings", "transfer"],
    ["category name", "groceries", "split"],
    ["accent and case", "CAFE lumiere", "cafe"],
    ["multi-word across fields", "bluebird snacks", "split"],
    ["full path", "food:groceries", "split"],
  ] as const)("%s", async (_label, text, key) => {
    expect(await ids({ text })).toEqual([b.tx[key]]);
  });

  it("a parent name finds transactions on its child accounts", async () => {
    expect(await ids({ text: "food" })).toEqual([b.tx.tip, b.tx.cafe, b.tx.split]);
  });

  it("every word must match somewhere", async () => {
    expect(await ids({ text: "bluebird payroll" })).toEqual([]);
  });

  it("amount text matches the absolute value of any split", async () => {
    // precondition: the café transaction has both a -4510 and a +4510 split
    expect(await ids({ text: "45.10" })).toEqual([b.tx.cafe]);
    expect(await ids({ text: "$45.10" })).toEqual([b.tx.cafe]);
    expect(await ids({ text: "-45.10" })).toEqual([b.tx.cafe]);
    expect(await ids({ text: "70" })).toEqual([b.tx.split]); // household +7000
    expect(await ids({ text: "45.11" })).toEqual([]);
    expect(await ids({ text: "120" })).toEqual([b.tx.split]); // checking -12000 only
  });

  it("blank text is no condition", async () => {
    expect((await searchTransactions(t.repos, { text: "   " })).count).toBe(6);
  });
});

describe("searchTransactions: filters", () => {
  it("from/to are inclusive; absent is unbounded", async () => {
    expect(await ids({ from: "2026-01-10", to: "2026-01-15" })).toEqual([
      b.tx.split,
      b.tx.transfer,
    ]);
    expect(await ids({ to: "2025-12-01" })).toEqual([b.tx.empty]);
    expect(await ids({ from: "2026-01-20" })).toEqual([b.tx.tip, b.tx.cafe]);
  });

  it("accountId keeps transactions with a split there and uses that split as the row", async () => {
    const res = await searchTransactions(t.repos, { accountId: b.accounts.dining });
    expect(res.rows.map((r) => [r.transaction_id, r.account_id, r.amount_cents])).toEqual([
      [b.tx.tip, b.accounts.dining, 700],
      [b.tx.cafe, b.accounts.dining, 4_510],
    ]);
    expect(res.rows[0].category_name).toBe("Checking");
    expect(await ids({ accountId: b.accounts.savings })).toEqual([b.tx.transfer]);
    expect((await searchTransactions(t.repos, { accountId: null })).count).toBe(6);
  });

  it("status compares the row split's state", async () => {
    expect(await ids({ status: "c" })).toEqual([b.tx.cafe, b.tx.transfer]);
    expect(await ids({ status: "y" })).toEqual([b.tx.deposit]);
    expect(await ids({ status: "n" })).toEqual([b.tx.tip, b.tx.split, b.tx.empty]);
    expect((await searchTransactions(t.repos, { status: null })).count).toBe(6);
  });

  it("minCents/maxCents bound |amount| inclusively", async () => {
    expect(await ids({ minCents: 4_510, maxCents: 50_000 })).toEqual([
      b.tx.cafe,
      b.tx.split,
      b.tx.transfer,
    ]);
    expect(await ids({ minCents: 4_511, maxCents: 49_999 })).toEqual([b.tx.split]);
    expect(await ids({ minCents: 250_000 })).toEqual([b.tx.deposit]);
    expect(await ids({ maxCents: 700 })).toEqual([b.tx.tip, b.tx.empty]);
    expect((await searchTransactions(t.repos, { minCents: null, maxCents: null })).count).toBe(6);
  });

  it("text and filters combine", async () => {
    expect(await ids({ text: "checking", status: "c", from: "2026-01-15" })).toEqual([b.tx.cafe]);
  });
});

describe("searchTransactions: limit and validation", () => {
  it("limit returns the first rows with the full count and truncated", async () => {
    const res = await searchTransactions(t.repos, { limit: 2 });
    expect(res.rows.map((r) => r.transaction_id)).toEqual([b.tx.tip, b.tx.cafe]);
    expect(res.count).toBe(6);
    expect(res.truncated).toBe(true);
    const exact = await searchTransactions(t.repos, { limit: 6 });
    expect(exact.truncated).toBe(false);
    expect(TRANSACTION_SEARCH_DEFAULT_LIMIT).toBe(500);
    expect(TRANSACTION_SEARCH_MAX_LIMIT).toBe(5000);
    expect((await searchTransactions(t.repos, { limit: 5000 })).count).toBe(6);
  });

  it.each<[string, TransactionSearchQuery]>([
    ["impossible date", { from: "2026-02-30" }],
    ["wrong date format", { to: "2026/01/01" }],
    ["from after to", { from: "2026-02-01", to: "2026-01-31" }],
    ["negative min", { minCents: -1 }],
    ["fractional max", { maxCents: 1.5 }],
    ["min above max", { minCents: 200, maxCents: 100 }],
    ["zero limit", { limit: 0 }],
    ["limit above max", { limit: 5001 }],
    ["fractional limit", { limit: 2.5 }],
  ])("rejects %s", async (_label, query) => {
    await expect(searchTransactions(t.repos, query)).rejects.toBeInstanceOf(ValidationError);
  });

  it("issues the same number of selects for 3 and for 30 transactions", async () => {
    async function selectsFor(n: number): Promise<number> {
      const db = openTestDb();
      try {
        const [assets, expenses] = await Promise.all([
          root(db, "root_asset"),
          root(db, "root_expense"),
        ]);
        const bank = await db.repos.ledger.insertAccount({
          name: "Bank",
          type: "ASSET",
          parent_id: assets.id,
        });
        const misc = await db.repos.ledger.insertAccount({
          name: "Misc",
          type: "EXPENSE",
          parent_id: expenses.id,
        });
        for (let i = 0; i < n; i += 1) {
          await postTransaction(db.repos.ledger, {
            date: "2026-03-01",
            memo: `item ${i}`,
            splits: [
              { account_id: bank.id, amount_cents: -(100 + i) },
              { account_id: misc.id, amount_cents: 100 + i },
            ],
          });
        }
        const spy = vi.spyOn(db.db, "select");
        const res = await searchTransactions(db.repos, { text: "item", minCents: 1 });
        expect(res.count).toBe(n); // precondition: every transaction was examined
        const count = spy.mock.calls.length;
        spy.mockRestore();
        return count;
      } finally {
        db.close();
      }
    }
    const small = await selectsFor(3);
    const large = await selectsFor(30);
    expect(small).toBeGreaterThan(0);
    expect(large).toBe(small);
  });
});

describe("search helpers", () => {
  it("normalizeSearchText lowercases, strips accents and collapses whitespace", () => {
    expect(normalizeSearchText("  Café   LUMIÈRE\t")).toBe("cafe lumiere");
  });

  it("matchesSearchWords needs every word in some field", () => {
    expect(matchesSearchWords("cafe tip", ["Café", null, "Cash tip"])).toBe(true);
    expect(matchesSearchWords("cafe rent", ["Café", "Cash tip"])).toBe(false);
    expect(matchesSearchWords("  ", [])).toBe(true);
  });

  it("parseSearchAmount returns integer cents or null", () => {
    expect(parseSearchAmount("45.10")).toBe(4510);
    expect(parseSearchAmount("$1,200")).toBe(120_000);
    expect(parseSearchAmount("7")).toBe(700);
    expect(parseSearchAmount(" -3.5 ")).toBe(-350);
    expect(parseSearchAmount("0.07")).toBe(7);
    expect(parseSearchAmount("1,20")).toBeNull();
    expect(parseSearchAmount("4.567")).toBeNull();
    expect(parseSearchAmount("12abc")).toBeNull();
    expect(parseSearchAmount("")).toBeNull();
  });

  it("hasSearchCriteria is true for text or any filter", () => {
    expect(hasSearchCriteria({})).toBe(false);
    expect(hasSearchCriteria({ text: "  ", accountId: null, status: null })).toBe(false);
    expect(hasSearchCriteria({ text: "x" })).toBe(true);
    expect(hasSearchCriteria({ from: "2026-01-01" })).toBe(true);
    expect(hasSearchCriteria({ to: "2026-01-01" })).toBe(true);
    expect(hasSearchCriteria({ accountId: 3 })).toBe(true);
    expect(hasSearchCriteria({ status: "c" })).toBe(true);
    expect(hasSearchCriteria({ minCents: 0 })).toBe(true);
    expect(hasSearchCriteria({ maxCents: 10 })).toBe(true);
  });
});
