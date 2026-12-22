/** Migration 0027: merged categories. A version 26 book keeps every row and gains an empty table. */
import { afterEach, describe, expect, it } from "vitest";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;
afterEach(() => t.close());

const root = (role: string) => `(SELECT id FROM accounts WHERE system_role = '${role}')`;

describe("migration 0027", () => {
  it("applies from 26 with every row kept and starts with no merges", async () => {
    t = openTestDb({ upToVersion: 26 });
    await t.db.execute(
      `INSERT INTO accounts (id, name, type, subtype, parent_id) VALUES
         (301, 'Bank', 'ASSET', 'bank', ${root("root_asset")}),
         (302, 'Supplies', 'EXPENSE', NULL, ${root("root_expense")}),
         (303, 'Tools', 'EXPENSE', NULL, ${root("root_expense")})`,
    );
    await t.db.execute(
      "INSERT INTO payees (id, name, default_category_id) VALUES (1, 'Acme', 302)",
    );
    await t.db.execute(
      "INSERT INTO transactions (id, date, source, payee_id) VALUES (1, '2026-03-01', 'manual', 1)",
    );
    await t.db.execute(
      "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (1, 302, 450), (1, 301, -450)",
    );
    const snapshot = async () => ({
      accounts: await t.db.select("SELECT * FROM accounts ORDER BY id"),
      payees: await t.db.select("SELECT * FROM payees ORDER BY id"),
      transactions: await t.db.select("SELECT * FROM transactions ORDER BY id"),
      splits: await t.db.select("SELECT * FROM splits ORDER BY id"),
    });
    const before = await snapshot();

    t.applyRemainingMigrations();

    // Migration 35 adds only the nullable accounts.commodity_id and splits.quantity.
    expect(await snapshot()).toEqual({
      ...before,
      accounts: (before.accounts as object[]).map((row) => ({ ...row, commodity_id: null })),
      splits: (before.splits as object[]).map((row) => ({ ...row, quantity: null })),
    });
    expect(
      await t.db.select("SELECT name FROM sqlite_master WHERE name = 'category_merges'"),
    ).toHaveLength(1);
    expect(await t.db.select("SELECT * FROM category_merges")).toEqual([]);
  });

  it("rejects a merge into itself and removes a merge with either category", async () => {
    t = openTestDb();
    await t.db.execute(
      `INSERT INTO accounts (id, name, type, parent_id) VALUES
         (301, 'Supplies', 'EXPENSE', ${root("root_expense")}),
         (302, 'Tools', 'EXPENSE', ${root("root_expense")})`,
    );
    await expect(
      t.db.execute("INSERT INTO category_merges (source_id, target_id) VALUES (301, 301)"),
    ).rejects.toThrow();
    await t.db.execute("INSERT INTO category_merges (source_id, target_id) VALUES (301, 302)");
    await t.db.execute("DELETE FROM accounts WHERE id = 302");
    expect(await t.db.select("SELECT * FROM category_merges")).toEqual([]);
  });
});
