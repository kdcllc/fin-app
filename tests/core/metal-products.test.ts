import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ForeignKeyViolationError, ValidationError, type MetalProductInput } from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

// Invented products and amounts only.
describe("metalProducts repository", () => {
  let t: TestDb;
  beforeEach(() => {
    t = openTestDb();
  });
  afterEach(() => t.close());

  const gold: MetalProductInput = {
    metal: "gold",
    form: "coin",
    fineness_ppm: 916700,
    weight_unit: "troy_oz",
    fine_weight: 1000000,
  };

  const make = (name: string, extra: Record<string, unknown> = {}) =>
    t.repos.commodities.create({ kind: "metal", name, ...extra });

  it("round-trips, applies defaults and lists by commodity id", async () => {
    const a = await make("Sample Gold Coin 1 oz");
    const b = await make("Sample Silver Bar 100 g");
    const set = await t.repos.metalProducts.set(a.id, gold);
    expect(set).toEqual({
      commodity_id: a.id,
      ...gold,
      gross_weight: null,
      value_by: "melt",
      series: null,
      mint: null,
      country: null,
      year: null,
      premium_kind: null,
      premium_amount: null,
      price_url: null,
    });
    await t.repos.metalProducts.set(b.id, {
      metal: "silver",
      form: "bar",
      fineness_ppm: 999000,
      weight_unit: "gram",
      fine_weight: 99900000,
      gross_weight: 100000000,
      value_by: "price",
    });
    expect(await t.repos.metalProducts.get(a.id)).toEqual(set);
    expect(await t.repos.metalProducts.get(a.id + 999)).toBeNull();
    const all = await t.repos.metalProducts.list();
    expect(all.map((p) => p.commodity_id)).toEqual([a.id, b.id]);
    expect(all[1]).toMatchObject({ value_by: "price", weight_unit: "gram" });
  });

  it("upsert keeps one row", async () => {
    const a = await make("Sample Gold Coin 1 oz");
    await t.repos.metalProducts.set(a.id, gold);
    const again = await t.repos.metalProducts.set(a.id, { ...gold, fine_weight: 500000 });
    expect(again.fine_weight).toBe(500000);
    expect(await t.repos.metalProducts.list()).toHaveLength(1);
  });

  it("trims identity text, turns blanks into null and stores the year", async () => {
    const a = await make("Sample Gold Coin 1 oz");
    const p = await t.repos.metalProducts.set(a.id, {
      ...gold,
      series: "  Sample Series ",
      mint: "   ",
      country: " Exampleland ",
      year: 2027,
    });
    expect(p).toMatchObject({
      series: "Sample Series",
      mint: null,
      country: "Exampleland",
      year: 2027,
    });
  });

  it("refuses invalid input with a message", async () => {
    const a = await make("Sample Gold Coin 1 oz");
    const set = (patch: Record<string, unknown>) =>
      t.repos.metalProducts.set(a.id, { ...gold, ...patch } as MetalProductInput);
    await expect(set({ metal: "copper" })).rejects.toThrow(/Unknown metal/);
    await expect(set({ form: "ingot" })).rejects.toThrow(/Unknown metal form/);
    await expect(set({ weight_unit: "kg" })).rejects.toThrow(/Unknown weight unit/);
    await expect(set({ value_by: "x" })).rejects.toThrow(/value-by/);
    await expect(set({ fineness_ppm: 0 })).rejects.toThrow(/Fineness/);
    await expect(set({ fineness_ppm: 1000001 })).rejects.toThrow(/Fineness/);
    await expect(set({ fine_weight: 0 })).rejects.toThrow(/Fine weight/);
    await expect(set({ gross_weight: 999999 })).rejects.toThrow(/Gross weight/);
    await expect(set({ series: "x".repeat(101) })).rejects.toThrow(/at most 100/);
    await expect(set({ year: 999 })).rejects.toThrow(/Year/);
    await expect(set({ year: 10000 })).rejects.toThrow(/Year/);
    await expect(set({ year: 2027.5 })).rejects.toThrow(ValidationError);
    expect(await set({ gross_weight: 1000000, year: 1000 })).toMatchObject({ year: 1000 });
    expect(await set({ series: "x".repeat(100), year: 9999 })).toMatchObject({ year: 9999 });
  });

  it("refuses a bad commodity", async () => {
    const stock = await t.repos.commodities.create({ kind: "stock", name: "Sample Stock" });
    await expect(t.repos.metalProducts.set(stock.id, gold)).rejects.toThrow(/kind Metal/);
    const spot = await make("Sample Spot", { symbol: "xau" });
    await expect(t.repos.metalProducts.set(spot.id, gold)).rejects.toThrow(/spot symbol/);
    const quoted = await make("Sample Quoted", { quote_source: "tiingo", quote_symbol: "SMPL" });
    await expect(t.repos.metalProducts.set(quoted.id, gold)).rejects.toThrow(
      "A metal product is valued from spot; its quote source must be None.",
    );
    await expect(t.repos.metalProducts.set(9999, gold)).rejects.toThrow(ForeignKeyViolationError);
  });

  it("deleting the commodity removes the row", async () => {
    const a = await make("Sample Gold Coin 1 oz");
    await t.repos.metalProducts.set(a.id, gold);
    await t.db.execute("DELETE FROM commodities WHERE id = ?", [a.id]);
    expect(await t.repos.metalProducts.list()).toEqual([]);
  });

  it("withTransaction rolls back a set on a later throw", async () => {
    const a = await make("Sample Gold Coin 1 oz");
    await expect(
      t.repos.withTransaction(async (tx) => {
        await tx.metalProducts.set(a.id, gold);
        throw new Error("later failure");
      }),
    ).rejects.toThrow("later failure");
    expect(await t.repos.metalProducts.get(a.id)).toBeNull();
  });
});

describe("metalProducts and commodities guards", () => {
  let t: TestDb;
  beforeEach(() => {
    t = openTestDb();
  });
  afterEach(() => t.close());

  const base: MetalProductInput = {
    metal: "gold",
    form: "coin",
    fineness_ppm: 916700,
    weight_unit: "troy_oz",
    fine_weight: 1000000,
  };
  const make = (name: string) => t.repos.commodities.create({ kind: "metal", name });

  it("F3: the 100-character limit counts characters, not UTF-16 units", async () => {
    const c = await make("Sample Coin");
    const hundred = "\u{1F600}".repeat(100);
    expect((await t.repos.metalProducts.set(c.id, { ...base, series: hundred })).series).toBe(
      hundred,
    );
    await expect(
      t.repos.metalProducts.set(c.id, { ...base, series: hundred + "x" }),
    ).rejects.toThrow(/at most 100 characters/);
  });

  it("F3: a gross weight that is not a safe integer gets its own message", async () => {
    const c = await make("Sample Coin");
    const err = await t.repos.metalProducts
      .set(c.id, { ...base, gross_weight: 2 ** 53 })
      .catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as Error).message).toMatch(/whole number/);
    expect((err as Error).message).not.toMatch(/less than/);
  });

  it("F10: refuses every live quote source on a commodity that has a product", async () => {
    const c = await make("Sample Coin");
    await t.repos.metalProducts.set(c.id, base);
    for (const source of ["tiingo", "yahoo", "cnbc", "goldprice"] as const) {
      await expect(
        t.repos.commodities.update(c.id, { quote_source: source }),
        source,
      ).rejects.toThrow(/cannot use a live price source/);
    }
    expect((await t.repos.commodities.update(c.id, { quote_source: "none" })).quote_source).toBe(
      "none",
    );
  });

  it("F10: a commodity without a product can still take a live source", async () => {
    const c = await make("Sample Spot Like");
    expect(
      (await t.repos.commodities.update(c.id, { quote_source: "goldprice" })).quote_source,
    ).toBe("goldprice");
  });
});
