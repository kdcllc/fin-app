/**
 * Category business flow over a real temp book: two businesses, personal spending, suggestions,
 * the three reports and the no-double-count guarantee. All names and amounts are invented.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  businessExpenseReport,
  businessProfitLoss,
  businessTaxReport,
  createBusiness,
  listCategoryBusiness,
  setCategoryBusiness,
  setTransactionBusiness,
  updateBusiness,
  type Repositories,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let repos: Repositories;
let bankA: number;
let bankB: number;
let bankPersonal: number;
let bizA: number;
let bizB: number;
let travel: number; // "Business Travel": suggested
let groceries: number;
let supplies: number;

async function role(r: string): Promise<number> {
  return (
    await t.db.select<{ id: number }>("SELECT id FROM accounts WHERE system_role = ?", [r])
  )[0].id;
}
async function acct(name: string, type: "ASSET" | "EXPENSE"): Promise<number> {
  return (
    await repos.ledger.insertAccount({
      name,
      type,
      subtype: type === "ASSET" ? "bank" : null,
      parent_id: await role(type === "ASSET" ? "root_asset" : "root_expense"),
    })
  ).id;
}
/** One payment from `bank`; lines are [expense account, cents]. */
async function spend(date: string, lines: [number, number][], bank: number): Promise<number> {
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

const period = (year: number) => ({ year, basis: "cash" as const });
/** The three reports' expense totals for one business and year. */
async function totals(biz: number, year = 2026): Promise<[number, number, number]> {
  const pl = await businessProfitLoss(repos, biz, period(year));
  const ex = await businessExpenseReport(repos, biz, year);
  const tax = await businessTaxReport(repos, biz, period(year));
  return [pl.expense_cents, ex.total_cents, tax.expense_cents];
}
const same = (n: number): [number, number, number] => [n, n, n];

beforeEach(async () => {
  t = openTestDb();
  repos = t.repos;
  bankA = await acct("Alpha Checking", "ASSET");
  bankB = await acct("Beta Checking", "ASSET");
  bankPersonal = await acct("Home Checking", "ASSET");
  travel = await acct("Business Travel", "EXPENSE");
  groceries = await acct("Groceries", "EXPENSE");
  supplies = await acct("Supplies", "EXPENSE");
  bizA = (await createBusiness(repos, { name: "Alpha" })).id;
  bizB = (await createBusiness(repos, { name: "Beta" })).id;
  await repos.businessFinance.setBusinessAccounts(bizA, [bankA]);
  await repos.businessFinance.setBusinessAccounts(bizB, [bankB]);
  for (const id of [bizA, bizB]) {
    await updateBusiness(repos, id, {
      legal_structure: "sole_proprietor",
      tax_treatment: "schedule_c",
    });
  }
});
afterEach(() => t.close());

describe("accepting a suggestion", () => {
  it("moves personal spending into the chosen business by exactly its cents, in every report", async () => {
    await spend("2026-03-01", [[travel, 12_50]], bankPersonal);
    await spend("2026-03-02", [[travel, 40_00]], bankPersonal);
    await spend("2026-03-03", [[groceries, 99_99]], bankPersonal);
    await spend("2026-03-04", [[supplies, 7_00]], bankA);

    const row = (await listCategoryBusiness(repos)).find((r) => r.account_id === travel);
    expect(row?.suggested).toBe(true);
    expect(await totals(bizA)).toEqual(same(7_00));
    expect(await totals(bizB)).toEqual(same(0));

    await setCategoryBusiness(repos, [{ account_id: travel, choice: bizB }]);

    expect(await totals(bizB)).toEqual(same(52_50));
    expect(await totals(bizA)).toEqual(same(7_00)); // other business untouched
    const after = (await listCategoryBusiness(repos)).find((r) => r.account_id === travel);
    expect(after?.choice).toBe(bizB);
    expect(after?.suggested).toBe(false);
  });
});

describe("Never on a personal category paid from a business account", () => {
  it("removes it from the paying business in all reports", async () => {
    await spend("2026-04-01", [[groceries, 30_00]], bankA);
    await spend("2026-04-02", [[supplies, 20_00]], bankA);
    expect(await totals(bizA)).toEqual(same(50_00));
    await setCategoryBusiness(repos, [{ account_id: groceries, choice: "never" }]);
    expect(await totals(bizA)).toEqual(same(20_00));
  });
});

describe("a split payment", () => {
  it("counts line by line for the business each line belongs to", async () => {
    await setCategoryBusiness(repos, [{ account_id: travel, choice: bizB }]);
    // Paid from Alpha's account: travel goes to Beta, supplies stay with Alpha, groceries are personal.
    await spend(
      "2026-05-01",
      [
        [travel, 3_00],
        [supplies, 2_00],
      ],
      bankA,
    );
    await spend(
      "2026-05-02",
      [
        [travel, 5_00],
        [groceries, 9_00],
      ],
      bankPersonal,
    );
    expect(await totals(bizA)).toEqual(same(2_00));
    expect(await totals(bizB)).toEqual(same(8_00));
  });
});

describe("a transaction choice", () => {
  it("wins over the category rule in both directions", async () => {
    await setCategoryBusiness(repos, [{ account_id: travel, choice: bizB }]);
    const id = await spend("2026-06-01", [[travel, 25_00]], bankPersonal);
    expect(await totals(bizB)).toEqual(same(25_00));

    await setTransactionBusiness(repos, id, "none");
    expect(await totals(bizB)).toEqual(same(0));
    expect(await totals(bizA)).toEqual(same(0));

    await setTransactionBusiness(repos, id, bizA);
    expect(await totals(bizA)).toEqual(same(25_00));
    expect(await totals(bizB)).toEqual(same(0));
  });
});

describe("an earlier year", () => {
  it("changes together with the current one", async () => {
    await spend("2025-08-01", [[travel, 11_00]], bankPersonal);
    await spend("2026-08-01", [[travel, 22_00]], bankPersonal);
    expect(await totals(bizB, 2025)).toEqual(same(0));
    await setCategoryBusiness(repos, [{ account_id: travel, choice: bizB }]);
    expect(await totals(bizB, 2025)).toEqual(same(11_00));
    expect(await totals(bizB, 2026)).toEqual(same(22_00));
  });
});

describe("no line counted twice", () => {
  it("keeps the sum across businesses within the book's expense total", async () => {
    // No refunds and nothing in Uncategorized.
    await spend(
      "2026-02-01",
      [
        [travel, 10_00],
        [groceries, 20_00],
        [supplies, 30_00],
      ],
      bankA,
    );
    await spend(
      "2026-02-02",
      [
        [travel, 40_00],
        [supplies, 55_00],
      ],
      bankB,
    );
    await spend(
      "2026-02-03",
      [
        [travel, 60_00],
        [groceries, 70_00],
      ],
      bankPersonal,
    );
    await setCategoryBusiness(repos, [
      { account_id: travel, choice: bizA },
      { account_id: groceries, choice: bizB },
    ]);

    const bookTotal = (
      await t.db.select<{ s: number }>(
        `SELECT COALESCE(SUM(s.amount_cents), 0) AS s FROM splits s
           JOIN accounts a ON a.id = s.account_id
          WHERE a.type = 'EXPENSE' AND s.amount_cents > 0`,
        [],
      )
    )[0].s;
    expect(bookTotal).toBe(285_00);
    const [a] = await totals(bizA);
    const [b] = await totals(bizB);
    // Travel (110) to Alpha, groceries (90) to Beta, supplies stay with the paying account (30 + 55).
    expect([a, b]).toEqual([110_00 + 30_00, 90_00 + 55_00]);
    expect(a + b).toBeLessThanOrEqual(bookTotal);
    expect(a + b).toBe(bookTotal);
  });
});
