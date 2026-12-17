/** Migration 0026: a version 25 book reports the same after the upgrade. Invented data. */
import { afterEach, describe, expect, it } from "vitest";
import {
  businessActivityYears,
  businessExpenseReport,
  businessProfitLoss,
  businessTaxReport,
  createBusiness,
  updateBusiness,
  type AttributedSplitRow,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
afterEach(() => t.close());

/** The version 25 rule as literal SQL: override, else the account rule of the transaction. */
const V25_SPLITS = `SELECT t.id AS transaction_id, s.id AS split_id, s.account_id AS account_id,
    s.amount_cents AS amount_cents,
    CASE WHEN o.transaction_id IS NOT NULL THEN 'override' ELSE 'account' END AS source
  FROM transactions t
  LEFT JOIN business_transaction_overrides o ON o.transaction_id = t.id
  JOIN splits s ON s.transaction_id = t.id
  JOIN accounts a ON a.id = s.account_id
 WHERE (CASE WHEN o.transaction_id IS NOT NULL THEN o.business_id
        ELSE (SELECT ba.business_id FROM splits bs JOIN business_accounts ba ON ba.account_id = bs.account_id
               WHERE bs.transaction_id = t.id ORDER BY bs.id LIMIT 1) END) = ?
   AND SUBSTR(t.date, 1, 4) = '2026' AND a.type IN ('INCOME', 'EXPENSE')
 ORDER BY t.date, t.id, s.id`;

describe("migration 0026", () => {
  it("keeps every business report identical and starts with no rules", async () => {
    t = openTestDb({ upToVersion: 25 });
    const root = (r: string) => `(SELECT id FROM accounts WHERE system_role = '${r}')`;
    await t.db.execute(
      `INSERT INTO accounts (id, name, type, subtype, parent_id) VALUES
         (201, 'Bank', 'ASSET', 'bank', ${root("root_asset")}),
         (202, 'Supplies', 'EXPENSE', NULL, ${root("root_expense")}),
         (203, 'Sales', 'INCOME', NULL, ${root("root_income")}),
         (204, 'Fuel', 'EXPENSE', NULL, ${root("root_expense")}),
         (205, 'Other bank', 'ASSET', 'bank', ${root("root_asset")})`,
    );
    const a = (await createBusiness(t.repos, { name: "Alpha" })).id;
    const b = (await createBusiness(t.repos, { name: "Beta" })).id;
    await updateBusiness(t.repos, a, {
      legal_structure: "sole_proprietor",
      tax_treatment: "schedule_c",
    });
    await t.db.execute("INSERT INTO business_accounts (account_id, business_id) VALUES (201, ?)", [
      a,
    ]);
    await t.db.execute(
      "INSERT INTO transactions (id, date, source) VALUES (1, '2026-03-01', 'manual'), (2, '2026-03-02', 'manual'), (3, '2026-04-01', 'manual'), (4, '2026-04-02', 'manual'), (5, '2026-05-01', 'manual'), (6, '2025-06-01', 'manual'), (7, '2026-05-02', 'manual')",
    );
    const uncategorized = `(SELECT id FROM accounts WHERE system_role = 'uncategorized')`;
    await t.db.execute(
      `INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES
         (1, 202, 450), (1, 201, -450),
         (2, 201, 900), (2, 203, -900),
         (3, 202, 100), (3, 204, 250), (3, 205, -350),
         (4, 202, 700), (4, 201, -700),
         (5, ${uncategorized}, 330), (5, 201, -330),
         (6, 204, 80), (6, 201, -80), (7, ${uncategorized}, -70), (7, 201, 70)`,
    );
    await t.db.execute(
      "INSERT INTO business_transaction_overrides (transaction_id, business_id) VALUES (3, ?), (4, NULL)",
      [a],
    );
    await t.db.execute(
      "INSERT INTO business_tax_lines (business_id, account_id, line_key) VALUES (?, 202, 'schedule_c.supplies')",
      [a],
    );

    const before = await t.db.select<Record<string, unknown>>(V25_SPLITS, [a]);
    expect(before.map((r) => [r.transaction_id, r.source])).toEqual([
      [1, "account"],
      [2, "account"],
      [3, "override"],
      [3, "override"],
      [5, "account"],
      [7, "account"],
    ]);

    t.applyRemainingMigrations();

    const after: AttributedSplitRow[] = await t.repos.businessFinance.listAttributedSplits(a, 2026);
    expect(
      after.map((r) => ({
        transaction_id: r.transaction_id,
        split_id: r.split_id,
        account_id: r.account_id,
        amount_cents: r.amount_cents,
        source: r.source,
      })),
    ).toEqual(before);

    const pl = await businessProfitLoss(t.repos, a, { year: 2026, basis: "cash" });
    expect(pl).toMatchObject({
      income_cents: 970,
      expense_cents: 450 + 100 + 250 + 330,
      profit_cents: 970 - 1130,
      has_business_categories: false,
    });
    const expenses = await businessExpenseReport(t.repos, a, 2026);
    expect(expenses.total_cents).toBe(1130);
    expect(expenses.rows.map((r) => r.source)).toEqual([
      "account",
      "override",
      "override",
      "account",
    ]);
    const tax = await businessTaxReport(t.repos, a, { year: 2026, basis: "cash" });
    expect(tax).toMatchObject({ income_cents: 970, expense_cents: 1130 });
    expect(tax.lines.map((l) => [l.line_key, l.total_cents])).toEqual([
      ["schedule_c.gross_receipts", 900],
      ["schedule_c.supplies", 550],
    ]);
    expect(tax.unassigned.map((u) => [u.label, u.total_cents])).toEqual([
      ["Uncategorized income", 70],
      ["Expenses:Uncategorized", 330],
      ["Expenses:Fuel", 250],
    ]);
    expect(await businessActivityYears(t.repos, a)).toEqual([2026, 2025]);
    expect(await businessActivityYears(t.repos, b)).toEqual([]);
    expect(await t.db.select("SELECT * FROM business_category_rules")).toEqual([]);
  });
});
