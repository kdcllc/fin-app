/** Business profit and loss and expense core on a hand-made book. All names and amounts invented. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ValidationError, createBusiness, type Repositories } from "../../src/core";
import {
  businessActivityYears,
  businessExpenseReport,
  businessExpensesTable,
  businessProfitLoss,
  getTransactionBusiness,
  listBusinessAccounts,
  profitLossTable,
  setBusinessAccounts,
  setTransactionBusiness,
} from "../../src/core/business/business-finance";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let repos: Repositories;
let biz: number;
let bank: number;
let personalCard: number;
let sales: number;
let supplies: number;
let software: number;
let travel: number;
let uncategorized: number;
let expRoot = "";

async function role(r: string): Promise<{ id: number; name: string }> {
  return (
    await t.db.select<{ id: number; name: string }>(
      "SELECT id, name FROM accounts WHERE system_role = ?",
      [r],
    )
  )[0];
}

async function account(
  name: string,
  type: "ASSET" | "LIABILITY" | "INCOME" | "EXPENSE",
  root: string,
) {
  const subtype = type === "ASSET" ? "bank" : type === "LIABILITY" ? "credit_card" : null;
  return (
    await repos.ledger.insertAccount({ name, type, subtype, parent_id: (await role(root)).id })
  ).id;
}

async function txn(
  date: string,
  a: number,
  b: number,
  cents: number,
  payeeId: number | null = null,
) {
  return (
    await repos.ledger.insertTransaction({
      date,
      payee_id: payeeId,
      splits: [
        { account_id: a, amount_cents: cents },
        { account_id: b, amount_cents: -cents },
      ],
    })
  ).id;
}

async function pay(invoice: number, txnId: number | null, cents: number, date: string) {
  await t.db.execute(
    "INSERT INTO invoice_payments (invoice_id, transaction_id, amount_cents, paid_date, source) VALUES (?, ?, ?, ?, 'manual')",
    [invoice, txnId, cents, date],
  );
}

/*
 * Book for business B, year 2026 (cents):
 *  Invoice 1: issued 01-05, total 100000, tax 8000. Credit note: issued 03-10, 10000, tax 800.
 *  Invoice 2: issued 02-01, total 30000, tax 0.
 *  T1 01-10 deposit 60000 to Sales, linked to invoice 1 (payment 60000).
 *  T2 01-20 deposit 25000 to Uncategorized, linked to invoice 1 (payment 25000).
 *  Payment 02-05 of 15000 on invoice 1, no deposit (unlinked).
 *  T3 02-10 deposit 50000 to Sales, linked 30000 to invoice 2 -> 20000 unapplied.
 *  T4 03-05 deposit 7000 to Sales, unlinked.
 *  T5 03-15 refund 4000 into Supplies (reduces expense).
 *  T6 04-02 Supplies 12000 (payee Paper Co).
 *  T7 card payment 30000 bank -> card: no income/expense split.
 *  T8 04-10 Travel 9000 on a business-card, override none: excluded.
 *  T9 05-20 Software 6000 on a personal card, override to B: included.
 *  T10 06-01 deposit 1500 to Uncategorized, unlinked -> Uncategorized income.
 * Cash:    invoices 60000+25000+15000+30000 = 130000; unapplied 20000; Sales 7000; uncat 1500
 *          income 158500; expenses Supplies 12000-4000=8000 + Software 6000 = 14000; profit 144500
 *          tax 4800+2000+1200 (share of 8000) + 0 = 8000
 *          months: Jan 85000, Feb 15000+30000+20000=65000, Mar 7000, Jun 1500; expense Mar -4000, Apr 12000, May 6000
 * Accrual: invoices 100000+30000-10000 = 120000; income 148500; profit 134500; tax 8000-800 = 7200
 *          months: Jan 100000, Feb 30000+20000=50000, Mar -10000+7000=-3000, Jun 1500
 */
beforeEach(async () => {
  t = openTestDb();
  repos = t.repos;
  bank = await account("Operating", "ASSET", "root_asset");
  personalCard = await account("Home Card", "LIABILITY", "root_liability");
  const bizCard = await account("Shop Card", "LIABILITY", "root_liability");
  sales = await account("Sales", "INCOME", "root_income");
  supplies = await account("Supplies", "EXPENSE", "root_expense");
  software = await account("Software", "EXPENSE", "root_expense");
  travel = await account("Travel", "EXPENSE", "root_expense");
  uncategorized = (await role("uncategorized")).id;
  expRoot = (await role("root_expense")).name;
  biz = (await createBusiness(repos, { name: "Alpha" })).id;
  await setBusinessAccounts(repos, biz, [bank, bizCard]);

  await t.db.execute("INSERT INTO customers (id, business_id, name) VALUES (1, ?, 'Client')", [
    biz,
  ]);
  await t.db.execute(
    `INSERT INTO invoices (id, business_id, customer_id, kind, status, number, issue_date, total_cents, tax_cents, credits_invoice_id) VALUES
      (1, ?, 1, 'invoice', 'sent', 'X1', '2026-01-05', 100000, 8000, NULL),
      (2, ?, 1, 'invoice', 'sent', 'X2', '2026-02-01', 30000, 0, NULL),
      (3, ?, 1, 'credit_note', 'sent', 'C1', '2026-03-10', 10000, 800, 1)`,
    [biz, biz, biz],
  );
  const t1 = await txn("2026-01-10", bank, sales, 60000);
  const t2 = await txn("2026-01-20", bank, uncategorized, 25000);
  await pay(1, t1, 60000, "2026-01-10");
  await pay(1, t2, 25000, "2026-01-20");
  await pay(1, null, 15000, "2026-02-05");
  const t3 = await txn("2026-02-10", bank, sales, 50000);
  await pay(2, t3, 30000, "2026-02-10");
  await txn("2026-03-05", bank, sales, 7000);
  await txn("2026-03-15", bank, supplies, 4000); // bank +4000, supplies -4000
  const paper = (await t.db.execute("INSERT INTO payees (name) VALUES ('Paper Co')")).lastInsertId;
  await txn("2026-04-02", supplies, bank, 12000, paper);
  await txn("2026-04-05", bizCard, bank, 30000); // card payment
  const t8 = await txn("2026-04-10", travel, bizCard, 9000);
  await setTransactionBusiness(repos, t8, "none");
  const t9 = await txn("2026-05-20", software, personalCard, 6000);
  await setTransactionBusiness(repos, t9, biz);
  await txn("2026-06-01", bank, uncategorized, 1500);
});
afterEach(() => t.close());

const incomeOf = (r: { income: { key: string; total_cents: number }[] }) =>
  Object.fromEntries(r.income.map((l) => [l.key, l.total_cents]));

describe("businessProfitLoss", () => {
  it("computes the exact cash report", async () => {
    const r = await businessProfitLoss(repos, biz, { year: 2026, basis: "cash" });
    expect(incomeOf(r)).toEqual({
      invoices: 130000,
      unapplied_deposits: 20000,
      [`account:${sales}`]: 7000,
      uncategorized_income: 1500,
    });
    expect(r.income_cents).toBe(158500);
    expect(r.expenses.map((c) => [c.label, c.total_cents, c.transaction_count])).toEqual([
      ["Supplies", 8000, 2],
      ["Software", 6000, 1],
    ]);
    // Labels start at the top category, never at the system root.
    expect(r.expenses.some((c) => c.label.startsWith(`${expRoot}:`))).toBe(false);
    expect(r.expense_cents).toBe(14000);
    expect(r.profit_cents).toBe(144500);
    expect(r.sales_tax_cents).toBe(8000);
    expect(r.unlinked_payments).toEqual({ count: 1, total_cents: 15000 });
    expect(r.has_business_accounts).toBe(true);
    expect(r.months).toHaveLength(12);
    expect(r.months.map((m) => m.income_cents)).toEqual([
      85000, 65000, 7000, 0, 0, 1500, 0, 0, 0, 0, 0, 0,
    ]);
    expect(r.months.map((m) => m.expense_cents)).toEqual([
      0, 0, -4000, 12000, 6000, 0, 0, 0, 0, 0, 0, 0,
    ]);
  });

  it("differs on accrual only in invoice income and month", async () => {
    const r = await businessProfitLoss(repos, biz, { year: 2026, basis: "accrual" });
    expect(incomeOf(r)).toEqual({
      invoices: 120000,
      unapplied_deposits: 20000,
      [`account:${sales}`]: 7000,
      uncategorized_income: 1500,
    });
    expect(r.income_cents).toBe(148500);
    expect(r.expense_cents).toBe(14000);
    expect(r.profit_cents).toBe(134500);
    expect(r.sales_tax_cents).toBe(7200);
    expect(r.months.map((m) => m.income_cents)).toEqual([
      100000, 50000, -3000, 0, 0, 1500, 0, 0, 0, 0, 0, 0,
    ]);
  });

  it("keeps totals equal to the sum of their parts on both bases", async () => {
    for (const basis of ["cash", "accrual"] as const) {
      const r = await businessProfitLoss(repos, biz, { year: 2026, basis });
      expect(r.income.reduce((a, l) => a + l.total_cents, 0)).toBe(r.income_cents);
      expect(r.expenses.reduce((a, c) => a + c.total_cents, 0)).toBe(r.expense_cents);
      expect(r.profit_cents).toBe(r.income_cents - r.expense_cents);
      expect(r.months.reduce((a, m) => a + m.income_cents, 0)).toBe(r.income_cents);
      expect(r.months.reduce((a, m) => a + m.expense_cents, 0)).toBe(r.expense_cents);
      expect(r.months.reduce((a, m) => a + m.profit_cents, 0)).toBe(r.profit_cents);
    }
  });

  it("neither lowers expenses nor doubles income for a linked deposit posted to Uncategorized", async () => {
    const r = await businessProfitLoss(repos, biz, { year: 2026, basis: "cash" });
    expect(r.expenses.some((c) => c.is_uncategorized)).toBe(false);
    expect(r.expense_cents).toBe(14000);
    // 25000 appears once, inside invoices (not also as uncategorized income or unapplied).
    expect(incomeOf(r).uncategorized_income).toBe(1500);
    expect(incomeOf(r).unapplied_deposits).toBe(20000);
  });

  it("lowers the income account line for debits, unlinked or inside a linked deposit", async () => {
    await txn("2026-07-08", sales, bank, 2500); // money back to a customer
    const deposit = await repos.ledger.insertTransaction({
      date: "2026-08-03",
      payee_id: null,
      splits: [
        { account_id: bank, amount_cents: 4600 },
        { account_id: sales, amount_cents: 400 },
        { account_id: uncategorized, amount_cents: -5000 },
      ],
    });
    await pay(2, deposit.id, 5000, "2026-08-03");
    const r = await businessProfitLoss(repos, biz, { year: 2026, basis: "cash" });
    expect(incomeOf(r)).toEqual({
      invoices: 135000,
      unapplied_deposits: 20000,
      [`account:${sales}`]: 4100, // 7000 - 2500 - 400
      uncategorized_income: 1500,
    });
    expect(r.months[6].income_cents).toBe(-2500);
    expect(r.months[7].income_cents).toBe(4600);
    expect(r.expense_cents).toBe(14000);
  });

  it("still works without business accounts", async () => {
    await repos.businessFinance.setBusinessAccounts(biz, []);
    const r = await businessProfitLoss(repos, biz, { year: 2026, basis: "cash" });
    expect(r.has_business_accounts).toBe(false);
    expect(r.income_cents).toBe(130000); // invoices only; the override-included expense remains
    expect(r.expense_cents).toBe(6000);
  });

  it("renders a table whose rows carry the totals", async () => {
    const r = await businessProfitLoss(repos, biz, { year: 2026, basis: "cash" });
    const table = profitLossTable(r);
    expect(table.rows.at(-1)?.cells[2]).toEqual({ kind: "cents", amountCents: 144500 });
  });
});

describe("businessExpenseReport", () => {
  it("lists expense rows by category and payee", async () => {
    const r = await businessExpenseReport(repos, biz, 2026);
    expect(r.total_cents).toBe(14000);
    expect(r.rows.map((x) => x.payee_label)).toEqual(["No payee", "Paper Co", "No payee"]);
    expect(r.rows.map((x) => [x.date, x.amount_cents, x.source])).toEqual([
      ["2026-03-15", -4000, "account"],
      ["2026-04-02", 12000, "account"],
      ["2026-05-20", 6000, "override"],
    ]);
    expect(r.by_payee.map((g) => [g.label, g.total_cents, g.transaction_count])).toEqual([
      ["Paper Co", 12000, 1],
      ["No payee", 2000, 2],
    ]);
    expect(r.by_category.map((c) => c.total_cents)).toEqual([8000, 6000]);
    expect(businessExpensesTable(r).rows).toHaveLength(4);
  });
});

describe("validation", () => {
  it("rejects bad input and writes nothing", async () => {
    const before = await listBusinessAccounts(repos, biz);
    await expect(setBusinessAccounts(repos, biz, [sales])).rejects.toBeInstanceOf(ValidationError);
    await expect(setBusinessAccounts(repos, biz, [99999])).rejects.toBeInstanceOf(ValidationError);
    const placeholder = await account("Group", "ASSET", "root_asset");
    await repos.ledger.updateAccount(placeholder, { placeholder: true });
    await expect(setBusinessAccounts(repos, biz, [placeholder])).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(setBusinessAccounts(repos, 99999, [bank])).rejects.toBeInstanceOf(ValidationError);
    expect(await listBusinessAccounts(repos, biz)).toEqual(before);

    await expect(getTransactionBusiness(repos, 99999)).rejects.toBeInstanceOf(ValidationError);
    await expect(setTransactionBusiness(repos, 99999, "none")).rejects.toBeInstanceOf(
      ValidationError,
    );
    const id = await txn("2026-07-01", bank, sales, 100);
    await expect(setTransactionBusiness(repos, id, 99999)).rejects.toBeInstanceOf(ValidationError);
    expect((await getTransactionBusiness(repos, id)).override).toBeUndefined();

    for (const year of [1899, 2201, 2026.5]) {
      await expect(businessProfitLoss(repos, biz, { year, basis: "cash" })).rejects.toBeInstanceOf(
        ValidationError,
      );
      await expect(businessExpenseReport(repos, biz, year)).rejects.toBeInstanceOf(ValidationError);
    }
    await expect(
      businessProfitLoss(repos, 99999, { year: 2026, basis: "cash" }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(businessActivityYears(repos, 99999)).rejects.toBeInstanceOf(ValidationError);
    expect(await businessActivityYears(repos, biz)).toEqual([2026]);
  });
});
