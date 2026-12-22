import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ValidationError } from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

// Invented symbols, names and amounts only.
describe("investment repositories", () => {
  let t: TestDb;
  beforeEach(() => {
    t = openTestDb();
  });
  afterEach(() => t.close());

  async function assetAccount(name: string): Promise<number> {
    const root = (await t.repos.ledger.getSystemAccount("root_asset"))!.id;
    const r = await t.db.execute("INSERT INTO accounts (name, type, parent_id) VALUES (?, ?, ?)", [
      name,
      "ASSET",
      root,
    ]);
    return r.lastInsertId;
  }

  /** A balanced two-split transaction; returns the split id on `accountId`. */
  async function split(accountId: number, otherId: number, cents: number): Promise<number> {
    const txn = await t.db.execute("INSERT INTO transactions (date) VALUES (?)", ["2026-01-05"]);
    await t.db.execute(
      "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (?, ?, ?), (?, ?, ?)",
      [txn.lastInsertId, accountId, cents, txn.lastInsertId, otherId, -cents],
    );
    const rows = await t.db.select<{ id: number }>(
      "SELECT id FROM splits WHERE transaction_id = ? AND account_id = ?",
      [txn.lastInsertId, accountId],
    );
    return rows[0].id;
  }

  describe("commodities", () => {
    it("creates with SQL defaults and round-trips", async () => {
      const c = await t.repos.commodities.create({
        kind: "stock",
        name: "Example Corp",
        symbol: " EXA ",
      });
      expect(c).toMatchObject({
        kind: "stock",
        name: "Example Corp",
        symbol: "EXA",
        exchange: null,
        quantity_scale: 1_000_000,
        price_scale: 1_000_000,
        quote_source: "none",
        collectible: 0,
        archived: 0,
      });
      expect(await t.repos.commodities.get(c.id)).toEqual(c);
      expect(await t.repos.commodities.get(c.id + 999)).toBeNull();
    });

    it("stores explicit fields, updates only given keys, and archives", async () => {
      const metal = await t.repos.commodities.create({
        kind: "metal",
        name: "Test Round 1 oz",
        quantity_scale: 1000,
        price_scale: 100,
        quote_source: "goldprice",
        quote_symbol: "XTEST",
        collectible: true,
      });
      expect(metal).toMatchObject({ quantity_scale: 1000, price_scale: 100, collectible: 1 });

      const updated = await t.repos.commodities.update(metal.id, { name: "Test Bar 1 oz" });
      expect(updated).toMatchObject({
        name: "Test Bar 1 oz",
        quote_symbol: "XTEST",
        kind: "metal",
      });

      const other = await t.repos.commodities.create({ kind: "etf", name: "Alpha Index Fund" });
      expect((await t.repos.commodities.list()).map((c) => c.id)).toEqual([other.id, metal.id]);

      await t.repos.commodities.archive(metal.id);
      expect((await t.repos.commodities.list()).map((c) => c.id)).toEqual([other.id]);
      expect((await t.repos.commodities.list({ includeArchived: true })).map((c) => c.id)).toEqual([
        other.id,
        metal.id,
      ]);
    });

    it("rejects invalid scales and empty names", async () => {
      await expect(
        t.repos.commodities.create({ kind: "stock", name: "Bad", quantity_scale: 3 }),
      ).rejects.toBeInstanceOf(ValidationError);
      await expect(
        t.repos.commodities.create({ kind: "stock", name: "   " }),
      ).rejects.toBeInstanceOf(ValidationError);
    });
  });

  describe("investment accounts", () => {
    it("sets, reads back and replaces details", async () => {
      const id = await assetAccount("Sample Brokerage");
      expect(await t.repos.investmentAccounts.get(id)).toBeNull();
      const first = await t.repos.investmentAccounts.set(id, { kind: "brokerage" });
      expect(first).toEqual({
        account_id: id,
        kind: "brokerage",
        retirement_type: null,
        tax_treatment: "taxable",
        institution: null,
        cost_basis_method: "fifo",
      });
      const second = await t.repos.investmentAccounts.set(id, {
        kind: "retirement",
        retirement_type: "roth_ira",
        tax_treatment: "tax_free",
        institution: "Sample Custodian",
        cost_basis_method: "specific",
      });
      expect(second).toMatchObject({ kind: "retirement", retirement_type: "roth_ira" });
      expect(await t.repos.investmentAccounts.get(id)).toEqual(second);
    });

    it("requires a retirement type only on retirement accounts", async () => {
      const id = await assetAccount("Sample Retirement");
      await expect(
        t.repos.investmentAccounts.set(id, { kind: "retirement" }),
      ).rejects.toBeInstanceOf(ValidationError);
      await expect(
        t.repos.investmentAccounts.set(id, { kind: "brokerage", retirement_type: "401k" }),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(await t.repos.investmentAccounts.get(id)).toBeNull();
    });
  });

  describe("prices", () => {
    it("upserts on commodity, date and source", async () => {
      const c = await t.repos.commodities.create({ kind: "stock", name: "Example Corp" });
      const a = await t.repos.prices.upsert({
        commodity_id: c.id,
        date: "2026-03-02",
        price: 10_000_000,
        source: "tiingo",
      });
      const b = await t.repos.prices.upsert({
        commodity_id: c.id,
        date: "2026-03-02",
        price: 11_000_000,
        source: "tiingo",
        fetched_at: "2026-03-02T21:00:00Z",
      });
      expect(b.id).toBe(a.id);
      expect(b).toMatchObject({ price: 11_000_000, fetched_at: "2026-03-02T21:00:00Z" });
      expect(await t.repos.prices.listByCommodity(c.id)).toHaveLength(1);
    });

    it("returns the newest price on or before a date, manual first on ties", async () => {
      const c = await t.repos.commodities.create({ kind: "stock", name: "Example Corp" });
      const up = (date: string, price: number, source: "manual" | "tiingo") =>
        t.repos.prices.upsert({ commodity_id: c.id, date, price, source });
      await up("2026-03-01", 1_000_000, "tiingo");
      await up("2026-03-03", 3_000_000, "manual");
      await up("2026-03-03", 3_500_000, "tiingo");
      await up("2026-03-05", 5_000_000, "tiingo");

      expect(await t.repos.prices.latest(c.id, "2026-02-28")).toBeNull();
      expect((await t.repos.prices.latest(c.id, "2026-03-02"))?.price).toBe(1_000_000);
      expect(await t.repos.prices.latest(c.id, "2026-03-04")).toMatchObject({
        price: 3_000_000,
        source: "manual",
      });
      expect((await t.repos.prices.latest(c.id, "2026-12-31"))?.price).toBe(5_000_000);
    });
  });

  describe("lots", () => {
    it("creates lots, assigns closes and lists open lots", async () => {
      const c = await t.repos.commodities.create({ kind: "etf", name: "Alpha Index Fund" });
      const holding = await assetAccount("Alpha Index Fund holding");
      const cash = await assetAccount("Sample cash");
      const buy1 = await split(holding, cash, 50_000);
      const buy2 = await split(holding, cash, 30_000);
      const sell = await split(cash, holding, 20_000);

      const lot1 = await t.repos.lots.create({
        account_id: holding,
        commodity_id: c.id,
        open_split_id: buy1,
        open_date: "2026-01-05",
        quantity: 5_000_000,
        cost_cents: 50_000,
      });
      const lot2 = await t.repos.lots.create({
        account_id: holding,
        commodity_id: c.id,
        open_split_id: buy2,
        open_date: "2026-02-05",
        quantity: 3_000_000,
        cost_cents: 30_000,
      });
      expect(await t.repos.lots.get(lot1.id)).toEqual(lot1);
      expect((await t.repos.lots.listOpenByAccount(holding)).map((l) => l.id)).toEqual([
        lot1.id,
        lot2.id,
      ]);

      const part = await t.repos.lots.assign({
        lot_id: lot1.id,
        close_split_id: sell,
        quantity: 2_000_000,
        cost_cents: 20_000,
        proceeds_cents: 22_000,
        term: "short",
      });
      expect(part).toMatchObject({ lot_id: lot1.id, quantity: 2_000_000, term: "short" });
      expect(await t.repos.lots.listAssignmentsByLot(lot1.id)).toEqual([part]);
      expect((await t.repos.lots.listOpenByAccount(holding)).map((l) => l.id)).toEqual([
        lot1.id,
        lot2.id,
      ]);

      await t.repos.lots.assign({
        lot_id: lot1.id,
        close_split_id: sell,
        quantity: 3_000_000,
        cost_cents: 30_000,
        proceeds_cents: 33_000,
        term: "short",
      });
      expect((await t.repos.lots.listOpenByAccount(holding)).map((l) => l.id)).toEqual([lot2.id]);

      await expect(
        t.repos.lots.assign({
          lot_id: lot1.id,
          close_split_id: sell,
          quantity: 1,
          cost_cents: 0,
          proceeds_cents: 0,
          term: "long",
        }),
      ).rejects.toBeInstanceOf(ValidationError);
    });
  });
});
