import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  METALS,
  addHolding,
  createBrokerageAccount,
  currentPrices,
  ensureMetalSpot,
  recordBuy,
  type Commodity,
  type PriceSource,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

// Invented tickers, prices and quantities only (CLAUDE.md rule 6). 1 share = 1_000_000.
const SH = 1_000_000;
const DAY = "2031-05-10";

describe("currentPrices", () => {
  let t: TestDb;
  beforeEach(() => {
    t = openTestDb();
  });
  afterEach(() => t.close());

  async function stock(symbol: string, name = `${symbol} Sample Corp`): Promise<Commodity> {
    return t.repos.commodities.create({ kind: "stock", name, symbol });
  }

  async function held(commodity: Commodity, brokerageName = "Sample Brokerage", quantity = 2 * SH) {
    const b = await createBrokerageAccount(t.repos, { name: brokerageName, kind: "brokerage" });
    const holding = await addHolding(t.repos, b.account.id, commodity.id);
    await recordBuy(t.repos, {
      date: "2031-01-02",
      holdingAccountId: holding.id,
      quantity,
      costCents: 5_000,
    });
    return { b, holding };
  }

  const price = (
    commodity_id: number,
    date: string,
    value: number,
    source: PriceSource = "manual",
    fetched_at: string | null = null,
  ) => t.repos.prices.upsert({ commodity_id, date, price: value, source, fetched_at });

  it("returns four metal rows in order for an empty book, none tracked", async () => {
    const r = await currentPrices(t.repos, { date: DAY });
    expect(r.securities).toEqual([]);
    expect(r.metals.map((m) => m.key)).toEqual(METALS.map((m) => `metal:${m}`));
    expect(r.metals.map((m) => m.metal)).toEqual([...METALS]);
    for (const m of r.metals) {
      expect(m).toMatchObject({
        commodityId: null,
        kind: "metal",
        latest: null,
        previous: null,
        change: null,
        isLive: false,
        priceScale: 1,
      });
    }
  });

  it("lists held securities only, once each, sorted by symbol then name", async () => {
    const zed = await stock("ZED");
    const abc = await stock("ABC");
    await stock("UNHELD");
    await held(zed, "Sample Brokerage A");
    await held(abc, "Sample Brokerage B");
    await held(abc, "Sample Brokerage C");
    const r = await currentPrices(t.repos, { date: DAY });
    expect(r.securities.map((s) => s.symbol)).toEqual(["ABC", "ZED"]);
    expect(r.securities[0]).toMatchObject({
      key: `commodity:${abc.id}`,
      commodityId: abc.id,
      latest: null,
    });
  });

  it("reports tracked metal spots with their prices and leaves the rest untracked", async () => {
    const gold = await ensureMetalSpot(t.repos, "gold");
    await price(gold.id, DAY, 2_000_000_000);
    const r = await currentPrices(t.repos, { date: DAY });
    expect(r.metals[0]).toMatchObject({
      key: "metal:gold",
      commodityId: gold.id,
      metal: "gold",
      symbol: "XAU",
      priceScale: gold.price_scale,
      latest: { price: 2_000_000_000n, date: DAY, source: "manual" },
    });
    expect(r.metals[1]).toMatchObject({ metal: "silver", commodityId: null, latest: null });
  });

  it("never creates rows", async () => {
    const before = (await t.repos.commodities.list({ includeArchived: true })).length;
    await currentPrices(t.repos, { date: DAY });
    expect((await t.repos.commodities.list({ includeArchived: true })).length).toBe(before);
  });

  it("uses the latest price on an earlier date as previous; a same-date older row is ignored", async () => {
    const abc = await stock("ABC");
    await held(abc);
    await price(abc.id, "2031-05-01", 10_000_000);
    await price(abc.id, "2031-05-09", 12_000_000);
    // Same date as latest, another source inserted first: not a "previous".
    await price(abc.id, DAY, 14_000_000, "tiingo");
    await price(abc.id, DAY, 15_000_000, "yahoo", "2031-05-10T20:00:00Z");
    // After the as-of date: ignored.
    await price(abc.id, "2031-05-11", 99_000_000);
    const row = (await currentPrices(t.repos, { date: DAY })).securities[0];
    expect(row.latest).toMatchObject({ price: 15_000_000n, date: DAY, source: "yahoo" });
    expect(row.latest?.fetchedAt).toBe("2031-05-10T20:00:00Z");
    expect(row.previous).toEqual({ price: 12_000_000n, date: "2031-05-09" });
    expect(row.change).toEqual({ amount: 3_000_000n, bp: 2_500n });
  });

  it("rounds basis points half away from zero once, for a positive and a negative half", async () => {
    const up = await stock("UPP");
    const down = await stock("DWN");
    await held(up);
    await held(down);
    // Exact halves: previous 20_000, +1 is 0.5 bp -> 1; previous 20_000, -1 is -0.5 bp -> -1.
    await price(up.id, "2031-05-09", 20_000);
    await price(up.id, DAY, 20_001);
    await price(down.id, "2031-05-09", 20_000);
    await price(down.id, DAY, 19_999);
    const r = await currentPrices(t.repos, { date: DAY });
    const byKey = new Map(r.securities.map((s) => [s.symbol, s]));
    expect(byKey.get("UPP")?.change).toEqual({ amount: 1n, bp: 1n });
    expect(byKey.get("DWN")?.change).toEqual({ amount: -1n, bp: -1n });
  });

  it("has no change without a previous price or when the previous price is zero", async () => {
    const one = await stock("ONE");
    const zero = await stock("ZRO");
    await held(one);
    await held(zero);
    await price(one.id, DAY, 5_000_000);
    await price(zero.id, "2031-05-09", 0);
    await price(zero.id, DAY, 5_000_000);
    const r = await currentPrices(t.repos, { date: DAY });
    const byKey = new Map(r.securities.map((s) => [s.symbol, s]));
    expect(byKey.get("ONE")).toMatchObject({ previous: null, change: null });
    expect(byKey.get("ZRO")?.previous?.price).toBe(0n);
    expect(byKey.get("ZRO")?.change).toBeNull();
  });

  it("marks live sources, including old alphavantage rows, but not manual ones", async () => {
    const symbols = ["MAN", "YAH", "ALP", "GLD"];
    const sources: PriceSource[] = ["manual", "yahoo", "alphavantage", "goldprice"];
    for (const [i, s] of symbols.entries()) {
      const c = await stock(s);
      await held(c);
      await price(c.id, DAY, 1_000_000, sources[i]);
    }
    const r = await currentPrices(t.repos, { date: DAY });
    const live = Object.fromEntries(r.securities.map((s) => [s.symbol, s.isLive]));
    expect(live).toEqual({ ALP: true, GLD: true, MAN: false, YAH: true });
  });

  it("keeps a price times scale past 2^53 exact", async () => {
    const big = await stock("BIG");
    await held(big);
    const top = Number.MAX_SAFE_INTEGER; // 9_007_199_254_740_991
    await price(big.id, "2031-05-09", 20_000);
    await price(big.id, DAY, top);
    const row = (await currentPrices(t.repos, { date: DAY })).securities[0];
    expect(row.latest?.price).toBe(9_007_199_254_740_991n);
    expect(row.change?.amount).toBe(9_007_199_254_720_991n);
    // amount x 10_000 is past 2^53; exact bp is ...495.5, half away -> ...496 (a float gives ...495).
    expect(row.change?.bp).toBe(4_503_599_627_360_496n);
    expect(row.priceScale).toBe(big.price_scale);
  });
});
