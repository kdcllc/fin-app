/**
 * Current prices end to end on an in-memory book (goal investments-polish, task 05): a security
 * held in two accounts, four metal spots created by a writable refresh, a second-day refresh
 * that gives each price a previous one and a change, a refresh without `writable` that creates
 * nothing, and a metal product that keeps its own price whatever live source it carries (D3).
 * Invented book, tickers, quantities, prices and dates only (CLAUDE.md rule 6).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  addHolding,
  createBrokerageAccount,
  createMetalProduct,
  currentPrices,
  memoryAttemptLog,
  recordBuy,
  refreshPrices,
  type Commodity,
  type FetchResult,
  type FetchedQuote,
  type PriceQuotePort,
  type QuoteProvider,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

const SH = 1_000_000;

// Metal dates use the user's local day: pin a zone like the other refresh flow tests.
const originalTz = process.env.TZ;
beforeAll(() => {
  process.env.TZ = "America/Chicago";
});
afterAll(() => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

// December: New York is UTC-5, Chicago UTC-6. 2026-12-22 is a Tuesday.
const TUE_2100_ET = new Date("2026-12-23T02:00:00Z");
const WED_2100_ET = new Date("2026-12-24T02:00:00Z");

function q(symbol: string, price: string, date: string, asOf: string | null = null): FetchedQuote {
  return { symbol, price, date, asOf };
}

function result(provider: QuoteProvider, quotes: FetchedQuote[]): FetchResult {
  return {
    provider,
    quotes,
    failures: [],
    usage: { provider, keyed: false, windows: [], blockedUntil: null },
  };
}

/** A fake port: prices per day for ABCD and the four spot symbols; every call is recorded. */
function dayPort(day: "tue" | "wed") {
  const log = memoryAttemptLog();
  const prices =
    day === "tue"
      ? { ABCD: "100", XAU: "2000", XAG: "30", XPT: "1000", XPD: "1000" }
      : { ABCD: "102.5", XAU: "2100", XAG: "33", XPT: "990", XPD: "1001.5" };
  const date = day === "tue" ? "2026-12-22" : "2026-12-23";
  const spotDate = day === "tue" ? "2026-12-23" : "2026-12-24"; // UTC date; local day is `date`
  const asOf = `${spotDate}T01:55:00Z`;
  const fetch = vi.fn(async (provider: QuoteProvider, symbols: string[]) => {
    if (provider === "goldprice") {
      return result(
        provider,
        symbols.map((s) => q(s, prices[s as keyof typeof prices], spotDate, asOf)),
      );
    }
    return result(
      provider,
      symbols.map((s) => q(s, prices[s as keyof typeof prices], date)),
    );
  });
  const port: PriceQuotePort = {
    keyStatus: async () => ({ storeAvailable: true, keys: { tiingo: false, goldprice: false } }),
    fetch,
    loadAttempts: () => log.loadAttempts(),
    saveAttempts: (records) => log.saveAttempts(records),
  };
  return { port, fetch };
}

let t: TestDb | null = null;
afterEach(() => {
  t?.close();
  t = null;
});
function book(): TestDb {
  if (t === null) throw new Error("no test book open");
  return t;
}

/** One security held in two brokerage accounts (10 + 5 shares). */
async function bookWithSecurity(): Promise<Commodity> {
  t = openTestDb();
  const abcd = await book().repos.commodities.create({
    kind: "stock",
    name: "Abcd Invented Corp",
    symbol: "ABCD",
    quote_source: "yahoo",
  });
  let n = 0;
  for (const shares of [10, 5]) {
    n += 1;
    const { account } = await createBrokerageAccount(book().repos, {
      name: `Sample Brokerage ${n}`,
      kind: "brokerage",
    });
    const h = await addHolding(book().repos, account.id, abcd.id);
    await recordBuy(book().repos, {
      holdingAccountId: h.id,
      date: "2026-11-02",
      quantity: shares * SH,
      costCents: shares * 10_000,
    });
  }
  return abcd;
}

describe("current prices flow", () => {
  it("a writable refresh creates the four spots; a second day gives prices, previous and change", async () => {
    const abcd = await bookWithSecurity();
    const { repos } = book();

    // Before any refresh: no spots tracked, the security has no price.
    const before = await currentPrices(repos, { date: "2026-12-22" });
    expect(before.metals.map((m) => [m.key, m.commodityId, m.latest])).toEqual([
      ["metal:gold", null, null],
      ["metal:silver", null, null],
      ["metal:platinum", null, null],
      ["metal:palladium", null, null],
    ]);
    expect(before.securities.map((s) => [s.symbol, s.latest])).toEqual([["ABCD", null]]);

    const day1 = dayPort("tue");
    const s1 = await refreshPrices(repos, day1.port, { now: TUE_2100_ET, writable: true });
    expect(s1.failed).toEqual([]);
    expect(s1.stopped).toBeNull();
    const tue = await currentPrices(repos, { date: "2026-12-22" });
    expect(tue.securities).toHaveLength(1);
    expect(tue.securities[0]).toMatchObject({
      commodityId: abcd.id,
      symbol: "ABCD",
      latest: { price: 100_000_000n, date: "2026-12-22", source: "yahoo" },
      previous: null,
      change: null,
      isLive: true,
    });
    expect(tue.metals.map((m) => [m.metal, m.symbol, m.latest?.price])).toEqual([
      ["gold", "XAU", 2_000_000_000n],
      ["silver", "XAG", 30_000_000n],
      ["platinum", "XPT", 1_000_000_000n],
      ["palladium", "XPD", 1_000_000_000n],
    ]);
    // Metal quotes dated after the local close are stored on the local day.
    expect(tue.metals.every((m) => m.latest?.date === "2026-12-22" && m.change === null)).toBe(
      true,
    );

    const day2 = dayPort("wed");
    const s2 = await refreshPrices(repos, day2.port, { now: WED_2100_ET, writable: true });
    expect(s2.failed).toEqual([]);
    const wed = await currentPrices(repos, { date: "2026-12-23" });
    expect(wed.securities).toHaveLength(1);
    expect(wed.securities[0].latest?.price).toBe(102_500_000n);
    expect(wed.securities[0].previous).toEqual({ price: 100_000_000n, date: "2026-12-22" });
    // +2.50 on 100.00 = +250 bp.
    expect(wed.securities[0].change).toEqual({ amount: 2_500_000n, bp: 250n });
    expect(wed.metals.map((m) => [m.metal, m.latest?.price, m.previous?.price, m.change])).toEqual([
      ["gold", 2_100_000_000n, 2_000_000_000n, { amount: 100_000_000n, bp: 500n }],
      ["silver", 33_000_000n, 30_000_000n, { amount: 3_000_000n, bp: 1000n }],
      ["platinum", 990_000_000n, 1_000_000_000n, { amount: -10_000_000n, bp: -100n }],
      ["palladium", 1_001_500_000n, 1_000_000_000n, { amount: 1_500_000n, bp: 15n }],
    ]);
    expect(wed.metals.every((m) => m.isLive)).toBe(true);
  });

  it("without `writable` (the default) a refresh creates no spot commodities", async () => {
    const abcd = await bookWithSecurity();
    const { repos } = book();
    const { port, fetch } = dayPort("tue");
    const s = await refreshPrices(repos, port, { now: TUE_2100_ET });
    expect(s.updated.map((u) => u.commodityId)).toEqual([abcd.id]);
    // Only the security's request went out; no goldprice call for spots that do not exist.
    expect(fetch.mock.calls.map(([p]) => p)).toEqual(["yahoo"]);
    const all = await repos.commodities.list({ includeArchived: true });
    expect(all.map((c) => c.id)).toEqual([abcd.id]);
    const cur = await currentPrices(repos, { date: "2026-12-22" });
    expect(cur.metals.every((m) => m.commodityId === null && m.latest === null)).toBe(true);
    expect(cur.securities[0].latest?.price).toBe(100_000_000n);
  });

  it("a metal product with a live source set is skipped and never fetched or priced", async () => {
    await bookWithSecurity();
    const { repos } = book();
    const { commodity } = await createMetalProduct(repos, {
      name: "Invented one-ounce round",
      metal: "silver",
      form: "round",
      finenessPpm: 999_000,
      weightUnit: "troy_oz",
      fineWeight: 999_000,
    });
    // A book from before D3 may carry a live source on a product; the repository now refuses
    // it, so write the legacy row state directly.
    await book().db.execute(
      "UPDATE commodities SET quote_source = 'goldprice', quote_symbol = 'XAG' WHERE id = ?",
      [commodity.id],
    );
    expect((await repos.commodities.get(commodity.id))?.quote_source).toBe("goldprice");
    const { port, fetch } = dayPort("tue");
    const s = await refreshPrices(repos, port, { now: TUE_2100_ET, writable: true });
    expect(s.skipped).toContainEqual({ commodityId: commodity.id, reason: "metal_product" });
    expect(s.updated.map((u) => u.commodityId)).not.toContain(commodity.id);
    expect(await repos.prices.listByCommodity(commodity.id)).toEqual([]);
    // The spots (created by createMetalProduct and the writable refresh) were still fetched.
    const asked = fetch.mock.calls.filter(([p]) => p === "goldprice").flatMap(([, syms]) => syms);
    expect([...asked].sort()).toEqual(["XAG", "XAU", "XPD", "XPT"]);
    // The product is not a held security nor a spot row.
    const cur = await currentPrices(repos, { date: "2026-12-22" });
    expect(cur.securities.map((r) => r.symbol)).toEqual(["ABCD"]);
    expect(cur.metals).toHaveLength(4);
  });
});
