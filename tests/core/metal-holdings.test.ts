import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addHolding,
  createBrokerageAccount,
  createMetalLocation,
  createMetalProduct,
  ensureMetalSpot,
  holdings,
  recordBuy,
  recordMetalBuy,
  setSpotPrice,
  type MetalProductCreateInput,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

// Invented values only (CLAUDE.md rule 6).
const SPOT = 2_345_678_901; // 2,345.678901 per troy ounce
const DAY = "2031-03-03";

const COIN: MetalProductCreateInput = {
  name: "Sample Gold Coin 1 oz",
  metal: "gold",
  form: "coin",
  finenessPpm: 916_700,
  weightUnit: "troy_oz",
  fineWeight: 1_000_000,
};

describe("holdings() with metal products", () => {
  let t: TestDb;
  beforeEach(() => {
    t = openTestDb();
  });
  afterEach(() => t.close());

  async function bought(input: Partial<MetalProductCreateInput>, quantity = 2) {
    const loc = await createMetalLocation(t.repos, { name: "Sample Home Safe" });
    const p = await createMetalProduct(t.repos, { ...COIN, ...input });
    const buy = await recordMetalBuy(t.repos, {
      date: DAY,
      locationId: loc.account.id,
      commodityId: p.commodity.id,
      quantity,
      costCents: 500_000,
    });
    return { loc, p, buy };
  }

  async function row(accountId: number, asOf = "2031-06-01") {
    const all = await holdings(t.repos, { asOf });
    return all.find((h) => h.accountId === accountId)!;
  }

  it("values a melt product at melt and ignores its own prices", async () => {
    const { p, buy } = await bought({});
    await setSpotPrice(t.repos, "gold", { date: DAY, price: SPOT });
    await t.repos.prices.upsert({
      commodity_id: p.commodity.id,
      date: DAY,
      price: 9_000_000_000,
      source: "manual",
    });
    const h = await row(buy.holdingAccountId);
    expect(h.valuation).toBe("melt");
    expect(h.price).toBeNull();
    expect(h.spotPrice?.price).toBe(SPOT);
    expect(h.marketValueCents).toBe(469_136); // 2 x 2,345.678901 = 4,691.357802
    expect(h.unrealizedGainCents).toBe(469_136 - 500_000);
  });

  it("values a price product from its own price, and falls back to melt without one", async () => {
    const { p, buy } = await bought({ valueBy: "price" });
    await setSpotPrice(t.repos, "gold", { date: DAY, price: SPOT });
    const fallback = await row(buy.holdingAccountId);
    expect(fallback).toMatchObject({ valuation: "melt", price: null, marketValueCents: 469_136 });
    await t.repos.prices.upsert({
      commodity_id: p.commodity.id,
      date: DAY,
      price: 2_500_000_000,
      source: "manual",
    });
    const own = await row(buy.holdingAccountId);
    expect(own.valuation).toBe("price");
    expect(own.price?.price).toBe(2_500_000_000);
    expect(own.marketValueCents).toBe(500_000);
    expect(own.unrealizedGainCents).toBe(0);
    expect(own.spotPrice?.price).toBe(SPOT);
  });

  it("gives a null value with no spot price, and with no spot commodity at all", async () => {
    const { buy } = await bought({});
    const noPrice = await row(buy.holdingAccountId);
    expect(noPrice).toMatchObject({
      marketValueCents: null,
      unrealizedGainCents: null,
      price: null,
    });
    expect(noPrice.spotPrice).toBeNull();
    expect(noPrice.valuation).toBeUndefined();

    const loc = await createMetalLocation(t.repos, { name: "Sample Bank Box" });
    const bare = await t.repos.commodities.create({ kind: "metal", name: "Sample Bare Bar" });
    await t.repos.metalProducts.set(bare.id, {
      metal: "platinum",
      form: "bar",
      fineness_ppm: 999_500,
      weight_unit: "gram",
      fine_weight: 31_000_000,
    });
    await t.repos.commodities.update(bare.id, { quote_source: "none" });
    const account = await addHolding(t.repos, loc.account.id, bare.id);
    await recordBuy(t.repos, {
      date: DAY,
      holdingAccountId: account.id,
      quantity: 1_000_000,
      costCents: 10_000,
    });
    const h = await row(account.id);
    expect(h.marketValueCents).toBeNull();
    expect(h.spotPrice).toBeNull();
  });

  it("keeps phase 1 valuation for a spot-commodity ounce holding and for a stock", async () => {
    const spot = await ensureMetalSpot(t.repos, "gold");
    const b = await createBrokerageAccount(t.repos, {
      name: "Sample Brokerage",
      kind: "brokerage",
    });
    const oz = await addHolding(t.repos, b.account.id, spot.id);
    await recordBuy(t.repos, {
      date: DAY,
      holdingAccountId: oz.id,
      quantity: 2_000_000,
      costCents: 400_000,
    });
    await setSpotPrice(t.repos, "gold", { date: DAY, price: SPOT });
    const ounces = await row(oz.id);
    expect(ounces.marketValueCents).toBe(469_136);
    expect(ounces.price?.price).toBe(SPOT);
    expect("valuation" in ounces).toBe(false);
    expect("spotPrice" in ounces).toBe(false);

    const stock = await t.repos.commodities.create({
      kind: "stock",
      name: "Sample Stock",
      symbol: "SMPL",
    });
    const sh = await addHolding(t.repos, b.account.id, stock.id);
    await recordBuy(t.repos, {
      date: DAY,
      holdingAccountId: sh.id,
      quantity: 3_000_000,
      costCents: 30_000,
    });
    await t.repos.prices.upsert({
      commodity_id: stock.id,
      date: DAY,
      price: 12_000_000,
      source: "manual",
    });
    const s = await row(sh.id);
    expect(Object.keys(s).sort()).toEqual(
      [
        "accountId",
        "accountName",
        "brokerageId",
        "commodity",
        "quantity",
        "costBasisCents",
        "price",
        "marketValueCents",
        "unrealizedGainCents",
      ].sort(),
    );
    expect(s.marketValueCents).toBe(3_600);
  });
});

describe("holdings() loading", () => {
  let t: TestDb;
  beforeEach(() => {
    t = openTestDb();
  });
  afterEach(() => t.close());

  it("F6: loads metal products and commodities once per call, however many product rows", async () => {
    const loc = await createMetalLocation(t.repos, { name: "Sample Home Safe" });
    for (const name of ["Sample Coin A", "Sample Coin B", "Sample Coin C"]) {
      const p = await createMetalProduct(t.repos, { ...COIN, name });
      await recordMetalBuy(t.repos, {
        date: DAY,
        locationId: loc.account.id,
        commodityId: p.commodity.id,
        quantity: 1,
        costCents: 100_000,
      });
    }
    await setSpotPrice(t.repos, "gold", { date: DAY, price: SPOT });
    const products = vi.spyOn(t.repos.metalProducts, "list");
    const commodities = vi.spyOn(t.repos.commodities, "list");
    const rows = await holdings(t.repos, { asOf: "2031-06-01" });
    expect(rows.filter((r) => r.quantity !== 0)).toHaveLength(3);
    expect(products).toHaveBeenCalledTimes(1);
    expect(commodities).toHaveBeenCalledTimes(1);
  });
});
