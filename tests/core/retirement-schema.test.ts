import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openTestDb, type TestDb } from "../support/test-db";

const KINDS = [
  "elective_deferral",
  "elective_catch_up_50",
  "elective_catch_up_60_63",
  "deferral_457b",
  "simple_deferral",
  "simple_catch_up_50",
  "simple_catch_up_60_63",
  "ira",
  "ira_catch_up_50",
  "hsa_self",
  "hsa_family",
  "hsa_catch_up_55",
  "annual_additions",
];

// Invented names and amounts only.
describe("retirement schema (migration 0037)", () => {
  let t: TestDb;
  beforeEach(async () => {
    t = openTestDb();
    // The legacy chain records modules at version 1; catch investments up like an open.
    await t.db.applyModuleSchema?.("investments");
  });
  afterEach(() => t.close());

  async function names(type: "table" | "index"): Promise<string[]> {
    const rows = await t.db.select<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = ?",
      [type],
    );
    return rows.map((r) => r.name);
  }

  async function amount(year: number, kind: string): Promise<number | undefined> {
    const rows = await t.db.select<{ amount_cents: number }>(
      "SELECT amount_cents FROM contribution_limits WHERE tax_year = ? AND limit_kind = ?",
      [year, kind],
    );
    return rows[0]?.amount_cents;
  }

  /** A "Sample IRA" investment account and one transaction; returns their ids. */
  async function fixture(): Promise<{ accountId: number; txnId: number }> {
    const root = (await t.repos.ledger.getSystemAccount("root_asset"))!.id;
    const acct = await t.db.execute(
      "INSERT INTO accounts (name, type, parent_id) VALUES (?, ?, ?)",
      ["Sample IRA", "ASSET", root],
    );
    await t.db.execute(
      "INSERT INTO investment_accounts (account_id, kind, retirement_type) VALUES (?, 'retirement', 'traditional_ira')",
      [acct.lastInsertId],
    );
    const txn = await t.db.execute("INSERT INTO transactions (date) VALUES (?)", ["2026-01-05"]);
    return { accountId: acct.lastInsertId, txnId: txn.lastInsertId };
  }

  it("creates the three tables and four indexes", async () => {
    const tables = await names("table");
    for (const n of ["contribution_limits", "retirement_contributions", "retirement_distributions"])
      expect(tables).toContain(n);
    const indexes = await names("index");
    for (const n of [
      "idx_retirement_contributions_account_year",
      "idx_retirement_contributions_tax_year",
      "idx_retirement_distributions_account_year",
      "idx_retirement_distributions_tax_year",
    ])
      expect(indexes).toContain(n);
  });

  describe("seed rows", () => {
    it("has 39 rows, an exact kind set per year, IRS urls and edited = 0", async () => {
      const rows = await t.db.select<{
        tax_year: number;
        limit_kind: string;
        source_url: string;
        edited: number;
      }>("SELECT tax_year, limit_kind, source_url, edited FROM contribution_limits");
      expect(rows).toHaveLength(39);
      for (const year of [2025, 2026, 2027]) {
        const expected = KINDS;
        const got = rows
          .filter((r) => r.tax_year === year)
          .map((r) => r.limit_kind)
          .sort();
        expect(got).toEqual([...expected].sort());
      }
      for (const r of rows) {
        expect(r.source_url.startsWith("https://www.irs.gov/")).toBe(true);
        expect(r.edited).toBe(0);
      }
    });

    it("matches the hand-checked spot rows", async () => {
      expect(await amount(2025, "elective_deferral")).toBe(2_350_000);
      expect(await amount(2026, "annual_additions")).toBe(7_200_000);
      expect(await amount(2027, "hsa_family")).toBe(900_000);
      expect(await amount(2026, "elective_catch_up_60_63")).toBe(1_125_000);
      expect(await amount(2027, "hsa_catch_up_55")).toBe(100_000);
    });
  });

  describe("CHECK constraints", () => {
    const insertLimit = (year: number, kind: string, cents: number, edited = 0) =>
      t.db.execute(
        "INSERT INTO contribution_limits (tax_year, limit_kind, amount_cents, edited) VALUES (?, ?, ?, ?)",
        [year, kind, cents, edited],
      );

    it("rejects bad limit rows", async () => {
      await expect(insertLimit(2030, "made_up", 100)).rejects.toThrow();
      await expect(insertLimit(2030, "ira", -1)).rejects.toThrow();
      await expect(insertLimit(1999, "ira", 100)).rejects.toThrow();
      await expect(insertLimit(2030, "ira", 100, 2)).rejects.toThrow();
      await expect(insertLimit(2026, "ira", 100)).rejects.toThrow(); // duplicate seed
      await insertLimit(2030, "ira", 123_456, 1); // a valid user row works
    });

    it("F4: rejects bad tag rows (tax_year 1999 on both tables) and duplicates", async () => {
      const { accountId, txnId } = await fixture();
      const add = (table: string, kind: string, year = 2026) =>
        t.db.execute(
          `INSERT INTO ${table} (transaction_id, account_id, kind, tax_year) VALUES (?, ?, ?, ?)`,
          [txnId, accountId, kind, year],
        );
      await expect(add("retirement_contributions", "bogus")).rejects.toThrow();
      await expect(add("retirement_distributions", "bogus")).rejects.toThrow();
      await expect(add("retirement_contributions", "personal", 1999)).rejects.toThrow();
      await expect(add("retirement_distributions", "rmd", 1999)).rejects.toThrow(); // F4
      await add("retirement_contributions", "personal");
      await expect(add("retirement_contributions", "employer")).rejects.toThrow();
      await add("retirement_distributions", "rmd");
      await expect(add("retirement_distributions", "early")).rejects.toThrow();
    });
  });

  describe("foreign keys", () => {
    const tables = ["retirement_contributions", "retirement_distributions"];
    const kindFor = (table: string) => (table === tables[0] ? "personal" : "qualified");

    it("refuses a missing transaction or a non-investment account", async () => {
      const { accountId, txnId } = await fixture();
      const root = (await t.repos.ledger.getSystemAccount("root_asset"))!.id;
      for (const table of tables) {
        const sql = `INSERT INTO ${table} (transaction_id, account_id, kind, tax_year) VALUES (?, ?, ?, 2026)`;
        await expect(t.db.execute(sql, [999_999, accountId, kindFor(table)])).rejects.toThrow();
        await expect(t.db.execute(sql, [txnId, root, kindFor(table)])).rejects.toThrow();
      }
    });

    it("cascades when the transaction, investment row or account is deleted", async () => {
      for (const table of tables) {
        const count = async () =>
          (await t.db.select<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`))[0].n;
        const tag = async (accountId: number, txnId: number) =>
          t.db.execute(
            `INSERT INTO ${table} (transaction_id, account_id, kind, tax_year) VALUES (?, ?, ?, 2026)`,
            [txnId, accountId, kindFor(table)],
          );

        let f = await fixture();
        await tag(f.accountId, f.txnId);
        expect(await count()).toBe(1);
        await t.db.execute("DELETE FROM transactions WHERE id = ?", [f.txnId]);
        expect(await count()).toBe(0);

        f = await fixture();
        await tag(f.accountId, f.txnId);
        await t.db.execute("DELETE FROM investment_accounts WHERE account_id = ?", [f.accountId]);
        expect(await count()).toBe(0);

        f = await fixture();
        await tag(f.accountId, f.txnId);
        await t.db.execute("DELETE FROM accounts WHERE id = ?", [f.accountId]);
        expect(await count()).toBe(0);
      }
    });
  });

  describe("upgrade from version 36", () => {
    it("F4: keeps old rows, the transactions row too, and adds the new tables with 39 seeds", async () => {
      const old = openTestDb({ upToVersion: 36 });
      try {
        const root = await old.db.select<{ id: number }>(
          "SELECT id FROM accounts WHERE system_role = 'root_asset'",
        );
        const acct = await old.db.execute(
          "INSERT INTO accounts (name, type, parent_id) VALUES ('Sample IRA', 'ASSET', ?)",
          [root[0].id],
        );
        const txn = await old.db.execute("INSERT INTO transactions (date, memo) VALUES (?, ?)", [
          "2026-01-05",
          "sample",
        ]);
        await old.db.execute(
          "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (?, ?, 123456)",
          [txn.lastInsertId, acct.lastInsertId],
        );
        const before = await old.db.select("SELECT * FROM splits");
        const txnBefore = await old.db.select("SELECT * FROM transactions"); // F4
        const tablesBefore = (
          await old.db.select<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'")
        ).map((r) => r.name);
        expect(tablesBefore).not.toContain("contribution_limits");

        old.applyRemainingMigrations();
        await old.db.applyModuleSchema?.("investments");

        expect(await old.db.select("SELECT * FROM splits")).toEqual(before);
        expect(await old.db.select("SELECT * FROM transactions")).toEqual(txnBefore);
        const acctRows = await old.db.select<{ name: string }>(
          "SELECT name FROM accounts WHERE id = ?",
          [acct.lastInsertId],
        );
        expect(acctRows[0].name).toBe("Sample IRA");
        const n = await old.db.select<{ n: number }>(
          "SELECT COUNT(*) AS n FROM contribution_limits",
        );
        expect(n[0].n).toBe(39);
        const tables = (
          await old.db.select<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'")
        ).map((r) => r.name);
        expect(tables).toContain("retirement_contributions");
        expect(tables).toContain("retirement_distributions");
      } finally {
        old.close();
      }
    });
  });
});
