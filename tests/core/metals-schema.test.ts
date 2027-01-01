import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openTestDb, type TestDb } from "../support/test-db";

// Invented names and amounts only.
describe("metal products schema (migration 0038)", () => {
  let t: TestDb;
  beforeEach(async () => {
    t = openTestDb();
    await t.db.execute("PRAGMA foreign_keys = ON");
  });
  afterEach(() => t.close());

  async function commodity(symbol = "SGC1"): Promise<number> {
    const r = await t.db.execute(
      "INSERT INTO commodities (kind, symbol, name) VALUES ('other', ?, 'Sample Gold Coin 1 oz')",
      [symbol],
    );
    return r.lastInsertId;
  }

  const base = {
    metal: "gold",
    form: "coin",
    fineness_ppm: 999900,
    weight_unit: "troy_oz",
    fine_weight: 1000000,
    gross_weight: null as number | null,
    value_by: "melt",
    series: null as string | null,
    mint: null as string | null,
    country: null as string | null,
    year: null as number | null,
  };

  async function insert(id: number, over: Partial<typeof base> = {}): Promise<void> {
    const r = { ...base, ...over };
    await t.db.execute(
      `INSERT INTO metal_products (commodity_id, metal, form, fineness_ppm, weight_unit,
         fine_weight, gross_weight, value_by, series, mint, country, year)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        r.metal,
        r.form,
        r.fineness_ppm,
        r.weight_unit,
        r.fine_weight,
        r.gross_weight,
        r.value_by,
        r.series,
        r.mint,
        r.country,
        r.year,
      ],
    );
  }

  it("creates the table and index with the fifteen columns in order (0038 + 0046)", async () => {
    const names = (
      await t.db.select<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
    ).map((r) => r.name);
    expect(names).toContain("metal_products");
    const idx = (
      await t.db.select<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index'")
    ).map((r) => r.name);
    expect(idx).toContain("idx_metal_products_metal");
    const cols = (await t.db.select<{ name: string }>("PRAGMA table_info(metal_products)")).map(
      (r) => r.name,
    );
    expect(cols).toEqual([
      "commodity_id",
      "metal",
      "form",
      "fineness_ppm",
      "weight_unit",
      "fine_weight",
      "gross_weight",
      "value_by",
      "series",
      "mint",
      "country",
      "year",
      "premium_kind",
      "premium_amount",
      "price_url",
    ]);
  });

  it("defaults value_by to melt and gross_weight to NULL", async () => {
    const id = await commodity();
    await t.db.execute(
      `INSERT INTO metal_products (commodity_id, metal, form, fineness_ppm, weight_unit, fine_weight)
       VALUES (?, 'silver', 'bar', 999000, 'gram', 31103477)`,
      [id],
    );
    const rows = await t.db.select<{ value_by: string; gross_weight: number | null }>(
      "SELECT value_by, gross_weight FROM metal_products WHERE commodity_id = ?",
      [id],
    );
    expect(rows[0].value_by).toBe("melt");
    expect(rows[0].gross_weight).toBeNull();
  });

  describe("CHECK constraints", () => {
    const rejected: [string, Partial<typeof base>][] = [
      ["unknown metal", { metal: "copper" }],
      ["unknown form", { form: "ingot" }],
      ["fineness 0", { fineness_ppm: 0 }],
      ["fineness 1000001", { fineness_ppm: 1000001 }],
      ["unknown weight_unit", { weight_unit: "pound" }],
      ["fine_weight 0", { fine_weight: 0 }],
      ["gross below fine", { gross_weight: 999999 }],
      ["unknown value_by", { value_by: "guess" }],
      ["year 999", { year: 999 }],
      ["year 10000", { year: 10000 }],
      ["101-character series", { series: "x".repeat(101) }],
    ];
    for (const [label, over] of rejected) {
      it(`rejects ${label}`, async () => {
        const id = await commodity();
        await expect(insert(id, over)).rejects.toThrow();
      });
    }

    const accepted: [string, Partial<typeof base>][] = [
      ["fineness 1", { fineness_ppm: 1 }],
      ["fineness 1000000", { fineness_ppm: 1000000 }],
      ["gross equal to fine", { gross_weight: 1000000 }],
      ["all optional columns NULL", {}],
    ];
    for (const [label, over] of accepted) {
      it(`accepts ${label}`, async () => {
        const id = await commodity();
        await insert(id, over);
        const n = await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM metal_products");
        expect(n[0].n).toBe(1);
      });
    }
  });

  describe("foreign key and primary key", () => {
    it("refuses a row for a missing commodity", async () => {
      await expect(insert(987654)).rejects.toThrow();
    });

    it("deletes the row with its commodity", async () => {
      const id = await commodity();
      await insert(id);
      await t.db.execute("DELETE FROM commodities WHERE id = ?", [id]);
      const n = await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM metal_products");
      expect(n[0].n).toBe(0);
    });

    it("refuses a second row for the same commodity", async () => {
      const id = await commodity();
      await insert(id);
      await expect(insert(id)).rejects.toThrow();
    });
  });

  describe("upgrade from version 37", () => {
    it("keeps old rows and phase 3 tables and adds metal_products", async () => {
      const old = openTestDb({ upToVersion: 37 });
      try {
        const root = await old.db.select<{ id: number }>(
          "SELECT id FROM accounts WHERE system_role = 'root_asset'",
        );
        const acct = await old.db.execute(
          "INSERT INTO accounts (name, type, parent_id) VALUES ('Sample Vault', 'ASSET', ?)",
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
        const tablesBefore = (
          await old.db.select<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'")
        ).map((r) => r.name);
        expect(tablesBefore).not.toContain("metal_products");

        old.applyRemainingMigrations();
        await old.db.applyModuleSchema?.("investments");

        expect(await old.db.select("SELECT * FROM splits")).toEqual(before);
        const accts = await old.db.select<{ name: string }>(
          "SELECT name FROM accounts WHERE id = ?",
          [acct.lastInsertId],
        );
        expect(accts[0].name).toBe("Sample Vault");
        const tables = (
          await old.db.select<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'")
        ).map((r) => r.name);
        for (const n of [
          "metal_products",
          "contribution_limits",
          "retirement_contributions",
          "retirement_distributions",
        ])
          expect(tables).toContain(n);
        const n = await old.db.select<{ n: number }>(
          "SELECT COUNT(*) AS n FROM contribution_limits",
        );
        expect(n[0].n).toBe(39);
      } finally {
        old.close();
      }
    });
  });
});
