/** Business setting per expense category: attribution rule and core API. Invented data. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ValidationError,
  businessActivityYears,
  businessExpenseReport,
  businessProfitLoss,
  businessTaxReport,
  createBusiness,
  updateBusiness,
  listCategoryBusiness,
  setCategoryBusiness,
  setTransactionBusiness,
  type Repositories,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let repos: Repositories;
let bankA: number;
let bankB: number;
let bankPlain: number;
let uncategorized: number;
let bizA: number;
let bizB: number;

async function role(r: string): Promise<number> {
  return (
    await t.db.select<{ id: number }>("SELECT id FROM accounts WHERE system_role = ?", [r])
  )[0].id;
}
async function acct(name: string, type: "ASSET" | "EXPENSE", parent?: number): Promise<number> {
  return (
    await repos.ledger.insertAccount({
      name,
      type,
      subtype: type === "ASSET" ? "bank" : null,
      parent_id: parent ?? (await role(type === "ASSET" ? "root_asset" : "root_expense")),
    })
  ).id;
}
async function spend(date: string, lines: [number, number][], bank = bankA) {
  // lines: [expense account, cents]; bank pays the sum.
  const total = lines.reduce((s, l) => s + l[1], 0);
  return (
    await repos.ledger.insertTransaction({
      date,
      memo: null,
      splits: [
        ...lines.map(([account_id, amount_cents]) => ({ account_id, amount_cents })),
        { account_id: bank, amount_cents: -total },
      ],
    })
  ).id;
}
const expenseOf = async (biz: number, year = 2026) =>
  (await businessProfitLoss(repos, biz, { year, basis: "cash" })).expense_cents;

beforeEach(async () => {
  t = openTestDb();
  repos = t.repos;
  bankA = await acct("Bank A", "ASSET");
  bankB = await acct("Bank B", "ASSET");
  bankPlain = await acct("Bank Plain", "ASSET");
  uncategorized = await role("uncategorized");
  bizA = (await createBusiness(repos, { name: "Alpha" })).id;
  bizB = (await createBusiness(repos, { name: "Beta" })).id;
  await repos.businessFinance.setBusinessAccounts(bizA, [bankA]);
  await repos.businessFinance.setBusinessAccounts(bizB, [bankB]);
});
afterEach(() => t.close());

describe("category rules decide attribution", () => {
  it("always: a plain-account payment counts for the chosen business", async () => {
    const tools = await acct("Tools", "EXPENSE");
    await spend("2026-02-01", [[tools, 700]], bankPlain);
    expect(await expenseOf(bizA)).toBe(0);
    await setCategoryBusiness(repos, [{ account_id: tools, choice: bizA }]);
    expect(await expenseOf(bizA)).toBe(700);
    const rows = await repos.businessFinance.listAttributedSplits(bizA, 2026);
    expect(rows.map((r) => r.source)).toEqual(["category"]);
  });

  it("never: removes the split from the business of the paying account", async () => {
    const meals = await acct("Meals", "EXPENSE");
    await spend("2026-02-01", [[meals, 300]]);
    expect(await expenseOf(bizA)).toBe(300);
    await setCategoryBusiness(repos, [{ account_id: meals, choice: "never" }]);
    expect(await expenseOf(bizA)).toBe(0);
  });

  it("inherit and nearest rule wins", async () => {
    const parent = await acct("Shop", "EXPENSE");
    const child = await acct("Paper", "EXPENSE", parent);
    const grand = await acct("Glossy", "EXPENSE", child);
    await spend("2026-02-01", [[grand, 100]], bankPlain);
    await setCategoryBusiness(repos, [{ account_id: parent, choice: bizA }]);
    expect(await expenseOf(bizA)).toBe(100);
    await setCategoryBusiness(repos, [{ account_id: child, choice: bizB }]);
    expect(await expenseOf(bizA)).toBe(0);
    expect(await expenseOf(bizB)).toBe(100);
    await setCategoryBusiness(repos, [{ account_id: child, choice: "never" }]);
    expect(await expenseOf(bizA)).toBe(0);
    expect(await expenseOf(bizB)).toBe(0);
  });

  it("leaves Uncategorized alone even under a marked parent", async () => {
    const root = await role("root_expense");
    await setCategoryBusiness(repos, [{ account_id: root, choice: bizB }]);
    await spend("2026-02-01", [[uncategorized, 250]], bankA);
    // Uncategorized follows the paying account (business A), not the marked root.
    expect(await expenseOf(bizA)).toBe(250);
    expect(await expenseOf(bizB)).toBe(0);
    const rows = await repos.businessFinance.listAttributedSplits(bizA, 2026);
    expect(rows.map((r) => r.source)).toEqual(["account"]);
  });

  it("splits a payment line by line", async () => {
    const a = await acct("Parts", "EXPENSE");
    const b = await acct("Gifts", "EXPENSE");
    await setCategoryBusiness(repos, [
      { account_id: a, choice: bizA },
      { account_id: b, choice: "never" },
    ]);
    const id = await spend(
      "2026-02-01",
      [
        [a, 400],
        [b, 90],
      ],
      bankPlain,
    );
    expect(await expenseOf(bizA)).toBe(400);
    const info = await repos.businessFinance.getTransactionBusiness(id);
    expect(info?.category_lines.map((l) => [l.account_id, l.account_name, l.business_id])).toEqual([
      [a, "Parts", bizA],
      [b, "Gifts", null],
    ]);
  });

  it("override beats the category in both directions", async () => {
    const tools = await acct("Tools", "EXPENSE");
    await setCategoryBusiness(repos, [{ account_id: tools, choice: bizA }]);
    const id = await spend("2026-02-01", [[tools, 500]], bankPlain);
    await setTransactionBusiness(repos, id, "none");
    expect(await expenseOf(bizA)).toBe(0);
    await setTransactionBusiness(repos, id, bizB);
    expect(await expenseOf(bizA)).toBe(0);
    expect(await expenseOf(bizB)).toBe(500);
    const rows = await repos.businessFinance.listAttributedSplits(bizB, 2026);
    expect(rows[0].source).toBe("override");
    // The category line is reported whatever the override says.
    expect((await repos.businessFinance.getTransactionBusiness(id))?.category_lines).toHaveLength(
      1,
    );
    // A category of "never" is beaten by an override too.
    await setCategoryBusiness(repos, [{ account_id: tools, choice: "never" }]);
    expect(await expenseOf(bizB)).toBe(500);
  });

  it("a category of business B on an account of business A goes to B", async () => {
    const tools = await acct("Tools", "EXPENSE");
    await setCategoryBusiness(repos, [{ account_id: tools, choice: bizB }]);
    await spend("2026-02-01", [[tools, 800]], bankA);
    expect(await expenseOf(bizA)).toBe(0);
    expect(await expenseOf(bizB)).toBe(800);
  });

  it("refunds follow the category", async () => {
    const tools = await acct("Tools", "EXPENSE");
    await setCategoryBusiness(repos, [{ account_id: tools, choice: bizA }]);
    await spend("2026-02-01", [[tools, 1000]], bankPlain);
    await spend("2026-02-05", [[tools, -300]], bankPlain);
    expect(await expenseOf(bizA)).toBe(700);
  });

  it("tax report total equals profit and loss with category rules", async () => {
    const tools = await acct("Tools", "EXPENSE");
    await setCategoryBusiness(repos, [{ account_id: tools, choice: bizA }]);
    await spend("2026-02-01", [[tools, 1234]], bankPlain);
    const pl = await businessProfitLoss(repos, bizA, { year: 2026, basis: "cash" });
    await updateBusiness(repos, bizA, {
      legal_structure: "sole_proprietor",
      tax_treatment: "schedule_c",
    });
    const tax = await businessTaxReport(repos, bizA, { year: 2026, basis: "cash" });
    expect(pl.expense_cents).toBe(1234);
    expect(tax.expense_cents).toBe(pl.expense_cents);
    const report = await businessExpenseReport(repos, bizA, 2026);
    expect(report.total_cents).toBe(1234);
    expect(report.rows[0].source).toBe("category");
  });

  it("activity years include a year reached only through a category", async () => {
    const tools = await acct("Tools", "EXPENSE");
    await setCategoryBusiness(repos, [{ account_id: tools, choice: bizA }]);
    await spend("2024-06-01", [[tools, 50]], bankPlain);
    expect(await businessActivityYears(repos, bizA)).toEqual([2024]);
  });

  it("deleting a business returns its categories to automatic", async () => {
    const tools = await acct("Tools", "EXPENSE");
    await setCategoryBusiness(repos, [{ account_id: tools, choice: bizB }]);
    expect(
      (await businessProfitLoss(repos, bizB, { year: 2026, basis: "cash" }))
        .has_business_categories,
    ).toBe(true);
    await t.db.execute("DELETE FROM businesses WHERE id = ?", [bizB]);
    const row = (await listCategoryBusiness(repos)).find((r) => r.account_id === tools);
    expect(row?.choice).toBe("auto");
  });

  it("a cycle in account parents does not hang", async () => {
    const x = await acct("X", "EXPENSE");
    const y = await acct("Y", "EXPENSE", x);
    await t.db.execute("PRAGMA foreign_keys = OFF");
    await t.db
      .execute("UPDATE accounts SET parent_id = ? WHERE id = ?", [y, x])
      .catch(() => undefined);
    await t.db.execute("PRAGMA foreign_keys = ON");
    await spend("2026-02-01", [[y, 10]], bankPlain);
    expect(await expenseOf(bizA)).toBe(0);
  });
});

describe("listCategoryBusiness and setCategoryBusiness", () => {
  it("lists expense accounts in tree order with effective choice and suggestion", async () => {
    const parent = await acct("Shop", "EXPENSE");
    const child = await acct("Business travel", "EXPENSE", parent);
    const sub = await acct("Business meals", "EXPENSE", child);
    await setCategoryBusiness(repos, [{ account_id: parent, choice: bizA }]);
    const rows = await listCategoryBusiness(repos);
    expect(rows.some((r) => r.account_id === uncategorized)).toBe(false);
    const idx = (id: number) => rows.findIndex((r) => r.account_id === id);
    expect(idx(parent)).toBeLessThan(idx(child));
    expect(idx(child)).toBeLessThan(idx(sub));
    const c = rows[idx(child)];
    expect(c).toMatchObject({
      choice: "auto",
      effective: bizA,
      inherited_from: parent,
      suggested: false,
    });
    expect(rows[idx(parent)]).toMatchObject({
      choice: bizA,
      effective: bizA,
      inherited_from: null,
    });
    expect(c.path.endsWith("Shop:Business travel")).toBe(true);
  });

  it("suggests only the top account with the word business and no rule above", async () => {
    const parent = await acct("Business costs", "EXPENSE");
    const child = await acct("Business meals", "EXPENSE", parent);
    const other = await acct("Businesses unlimited", "EXPENSE");
    const rows = await listCategoryBusiness(repos);
    const get = (id: number) => rows.find((r) => r.account_id === id)!;
    expect(get(parent).suggested).toBe(true);
    expect(get(child).suggested).toBe(false);
    expect(get(other).suggested).toBe(false);
  });

  it("lists sub-categories of Uncategorized with the inherited choice, and closed ones", async () => {
    const root = await role("root_expense");
    const sub = await acct("Odd jobs", "EXPENSE", uncategorized);
    const closed = await acct("Zeta", "EXPENSE");
    const first = await acct("Alpha costs", "EXPENSE");
    await t.db.execute("UPDATE accounts SET archived = 1 WHERE id = ?", [closed]);
    await setCategoryBusiness(repos, [{ account_id: root, choice: bizA }]);
    const rows = await listCategoryBusiness(repos);
    expect(rows.some((r) => r.account_id === uncategorized)).toBe(false);
    expect(rows.find((r) => r.account_id === sub)).toMatchObject({
      effective: bizA,
      inherited_from: root,
    });
    expect(rows.find((r) => r.account_id === closed)).toMatchObject({ archived: true });
    const names = rows.filter((r) => r.parent_id === root).map((r) => r.name);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
    expect(names.indexOf("Alpha costs")).toBeLessThan(names.indexOf("Zeta"));
    expect(first).toBeGreaterThan(0);
  });

  it("income splits skip the category rule", async () => {
    const sales = (
      await repos.ledger.insertAccount({
        name: "Sales",
        type: "INCOME",
        parent_id: await role("root_income"),
      })
    ).id;
    const tools = await acct("Tools", "EXPENSE");
    // The API rejects a rule on an income account, so write the row directly.
    await t.db.execute(
      "INSERT INTO business_category_rules (account_id, business_id) VALUES (?, ?)",
      [sales, bizB],
    );
    const id = (
      await repos.ledger.insertTransaction({
        date: "2026-02-01",
        memo: null,
        splits: [
          { account_id: bankA, amount_cents: 600 },
          { account_id: sales, amount_cents: -900 },
          { account_id: tools, amount_cents: 300 },
        ],
      })
    ).id;
    const rows = await repos.businessFinance.listAttributedSplits(bizA, 2026);
    expect(rows.find((r) => r.account_id === sales)).toMatchObject({ source: "account" });
    expect(await repos.businessFinance.listAttributedSplits(bizB, 2026)).toEqual([]);
    const info = await repos.businessFinance.getTransactionBusiness(id);
    expect(info?.category_lines.map((l) => l.account_id)).not.toContain(sales);
  });

  it("validates everything first and writes nothing on error", async () => {
    const tools = await acct("Tools", "EXPENSE");
    const ok = { account_id: tools, choice: bizA };
    await expect(
      setCategoryBusiness(repos, [ok, { account_id: 99999, choice: bizA }]),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      setCategoryBusiness(repos, [ok, { account_id: bankA, choice: bizA }]),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      setCategoryBusiness(repos, [ok, { account_id: uncategorized, choice: bizA }]),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      setCategoryBusiness(repos, [{ account_id: tools, choice: 99999 }]),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      setCategoryBusiness(repos, [ok, { account_id: tools, choice: "never" }]),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(await repos.businessFinance.listCategoryRules()).toEqual([]);
    await setCategoryBusiness(repos, []);
    await setCategoryBusiness(repos, [ok]);
    await setCategoryBusiness(repos, [{ account_id: tools, choice: "auto" }]);
    expect(await repos.businessFinance.listCategoryRules()).toEqual([]);
  });
});
