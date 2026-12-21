/** Migration 0033: several bills per payee and month. Every bill-related row and id survives. */
import { afterEach, describe, expect, it } from "vitest";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;
afterEach(() => t.close());

describe("migration 0033", () => {
  it("keeps every bill, document, link and ignore with the same ids, then allows two bills a month", async () => {
    t = openTestDb({ upToVersion: 32 });
    const root = (role: string) => `(SELECT id FROM accounts WHERE system_role = '${role}')`;
    await t.db.execute(
      `INSERT INTO accounts (id, name, type, parent_id) VALUES (401, 'Utilities', 'EXPENSE', ${root("root_expense")})`,
    );
    await t.db.execute(
      "INSERT INTO payees (id, name) VALUES (1, 'Lumen Satellite'), (2, 'Harbor Water')",
    );
    await t.db.execute(
      `INSERT INTO bills (id, payee_id, period, amount_due_cents, due_date, statement_date, fields_reviewed, notes)
       VALUES (11, 1, '2026-03', 4321, '2026-03-20', '2026-03-05', 1, 'first'),
              (12, 2, '2026-03', NULL, NULL, NULL, 0, NULL)`,
    );
    await t.db.execute(
      `INSERT INTO bill_documents (id, bill_id, kind, archived_path, sha256, original_name, source)
       VALUES (21, 11, 'statement', 'bills/Lumen Satellite/2026/03-2026-statement.pdf', 'aa', 'a.pdf', 'upload'),
              (22, 12, 'payment', 'bills/Harbor Water/2026/03-2026-payment.pdf', 'bb', 'b.pdf', 'upload')`,
    );
    await t.db.execute(
      "INSERT INTO transactions (id, date, source, payee_id) VALUES (1, '2026-03-21', 'manual', 1), (2, '2026-03-22', 'manual', 2)",
    );
    await t.db.execute(
      `INSERT INTO bill_payment_links (id, bill_id, transaction_id, amount_cents, source)
       VALUES (31, 11, 1, 4321, 'manual')`,
    );
    await t.db.execute("INSERT INTO bill_match_ignores (bill_id, transaction_id) VALUES (12, 2)");
    const snap = async () => ({
      bills: await t.db.select("SELECT * FROM bills ORDER BY id"),
      docs: await t.db.select("SELECT * FROM bill_documents ORDER BY id"),
      links: await t.db.select("SELECT * FROM bill_payment_links ORDER BY id"),
      ignores: await t.db.select("SELECT * FROM bill_match_ignores ORDER BY bill_id"),
    });
    const before = await snap();
    await expect(
      t.db.execute("INSERT INTO bills (payee_id, period) VALUES (1, '2026-03')"),
    ).rejects.toThrow();

    t.applyRemainingMigrations();

    expect(await snap()).toEqual(before);
    expect(await t.db.select("PRAGMA foreign_key_check")).toEqual([]);
    await t.db.execute("INSERT INTO bills (payee_id, period) VALUES (1, '2026-03')");
    const march = await t.db.select(
      "SELECT id FROM bills WHERE payee_id = 1 AND period = '2026-03'",
    );
    expect(march).toHaveLength(2);
    const idx = await t.db.select<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'bills'",
    );
    expect(idx.map((i) => i.name)).toEqual(
      expect.arrayContaining(["idx_bills_period", "idx_bills_payee_period"]),
    );
    await expect(
      t.db.execute("INSERT INTO bills (payee_id, period) VALUES (1, '2026-13')"),
    ).rejects.toThrow();
  });
});
