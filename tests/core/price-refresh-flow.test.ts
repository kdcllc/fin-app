/**
 * Live prices end to end on a real in-memory book (phase 2 task 04): a brokerage buys a
 * stock, two mutual funds and gold, live prices are switched on per security, and refreshes
 * at injected times store, skip, fall back, wait, stop and round exactly as built. Market
 * values and freshness are checked against hand-computed numbers.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  addHolding,
  createBrokerageAccount,
  freshnessFor,
  holdings,
  memoryAttemptLog,
  recordBuy,
  refreshPrices,
  type Commodity,
  type FetchResult,
  type FetchedQuote,
  type KeyStatus,
  type Price,
  type PriceQuotePort,
  type QuoteFailure,
  type QuoteProvider,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

// Invented book, brokerage, tickers, keys, quantities, prices and dates only (CLAUDE.md rule 6).
// Quantities and prices use the default scale: 1 share (or ounce) = 1_000_000, 1 dollar = 1_000_000.
const SH = 1_000_000;

// Metal dates and the local day use the user's zone: pin one where local midnight differs from
// both UTC and New York.
const originalTz = process.env.TZ;
beforeAll(() => {
  process.env.TZ = "America/Chicago";
});
afterAll(() => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

// December: New York is UTC−5, Chicago UTC−6. 2026-12-22 is a Tuesday.
const TUE_2100_ET = new Date("2026-12-23T02:00:00Z");
const WED_2100_ET = new Date("2026-12-24T02:00:00Z");
const WED_2105_ET = new Date("2026-12-24T02:05:00Z");
const WED_2116_ET = new Date("2026-12-24T02:16:00Z");
const THU_2100_ET = new Date("2026-12-25T02:00:00Z");
const THU_2115_ET = new Date("2026-12-25T02:15:00Z");
const FRI_2100_ET = new Date("2026-12-26T02:00:00Z");
const MON_2100_ET = new Date("2026-12-29T02:00:00Z");
const TUE2_2100_ET = new Date("2026-12-30T02:00:00Z");
const WED2_2100_ET = new Date("2026-12-31T02:00:00Z");

// ------------------------------------------------------------------ fake port

type Respond = (provider: QuoteProvider, symbols: string[]) => FetchResult;

function result(
  provider: QuoteProvider,
  quotes: FetchedQuote[],
  failures: QuoteFailure[] = [],
): FetchResult {
  return {
    provider,
    quotes,
    failures,
    usage: { provider, keyed: provider !== "goldprice", windows: [], blockedUntil: null },
  };
}

function q(symbol: string, price: string, date: string, asOf: string | null = null): FetchedQuote {
  return { symbol, price, date, asOf };
}

function notFound(symbol: string): QuoteFailure {
  return { symbol, code: "not_found", message: `Invented: ${symbol} is not known.` };
}

/** A fake port whose answers each step sets; `throwCode` makes every fetch reject. */
function flowPort() {
  const keys: KeyStatus = {
    storeAvailable: true,
    keys: { tiingo: true, goldprice: false, alphavantage: true },
  };
  const state: { respond: Respond; throwCode: string | null } = {
    respond: (provider) => result(provider, []),
    throwCode: null,
  };
  const log = memoryAttemptLog();
  const fetch = vi.fn(async (provider: QuoteProvider, symbols: string[]) => {
    if (state.throwCode !== null) {
      throw { code: state.throwCode, message: `Invented stop ${state.throwCode}.` };
    }
    return state.respond(provider, symbols);
  });
  const port: PriceQuotePort = {
    keyStatus: async () => keys,
    fetch,
    loadAttempts: () => log.loadAttempts(),
    saveAttempts: (records) => log.saveAttempts(records),
  };
  /** The calls made since the last `reset`, as [provider, sorted symbols]. */
  const calls = () =>
    fetch.mock.calls.map(([p, s]) => [p, [...s].sort()] as [QuoteProvider, string[]]);
  const reset = () => fetch.mockClear();
  return { port, state, calls, reset };
}

// ------------------------------------------------------------------ book helpers

let t: TestDb | null = null;
afterEach(() => {
  t?.close();
  t = null;
});

/** The open book; every check below runs after `openTestDb()`. */
function book(): TestDb {
  if (t === null) throw new Error("no test book open");
  return t;
}

async function rowsOf(c: Commodity): Promise<Price[]> {
  return book().repos.prices.listByCommodity(c.id);
}

async function priceCount(): Promise<number> {
  const rows = await book().db.select<{ n: number }>("SELECT COUNT(*) AS n FROM prices");
  return rows[0].n;
}

/** round_half_away(quantity × price × 100 / (1e6 × 1e6)), in BigInt: the expected cents. */
function exactCents(quantity: bigint, price: bigint): bigint {
  const num = quantity * price * 100n;
  const den = 1_000_000n * 1_000_000n;
  const whole = num / den;
  return (num % den) * 2n >= den ? whole + 1n : whole;
}

describe("live prices flow", () => {
  it("runs with the time zone pinned to America/Chicago (UTC−6 in December)", () => {
    // 21:00 ET Tuesday is 20:00 Tuesday in Chicago; 01:55Z Wednesday is still Tuesday there.
    expect(TUE_2100_ET.getHours()).toBe(20);
    expect(new Date("2026-12-23T01:55:00Z").getDate()).toBe(22);
  });

  it("refreshes, keeps manual prices, waits, falls back, stops and rounds exactly", async () => {
    t = openTestDb();
    const { port, state, calls, reset } = flowPort();

    // ---- 1. A brokerage with four holdings, bought with the phase 1 API.
    const { account } = await createBrokerageAccount(book().repos, {
      name: "Sample Brokerage",
      kind: "brokerage",
    });
    const abcd = await book().repos.commodities.create({
      kind: "stock",
      name: "Abcd Invented Corp",
      symbol: "ABCD",
      quote_source: "none",
    });
    const efgh = await book().repos.commodities.create({
      kind: "mutual_fund",
      name: "Efgh Invented Fund",
      symbol: "EFGH",
      quote_source: "none",
    });
    const ijkl = await book().repos.commodities.create({
      kind: "mutual_fund",
      name: "Ijkl Invented Fund",
      symbol: "IJKL",
      quote_source: "none",
    });
    const gold = await book().repos.commodities.create({
      kind: "metal",
      name: "Invented gold ounce",
      symbol: "GOLDOZ",
      quote_source: "none",
    });
    const buy = async (c: Commodity, quantity: number, costCents: number) => {
      const h = await addHolding(book().repos, account.id, c.id);
      await recordBuy(book().repos, {
        holdingAccountId: h.id,
        date: "2026-11-02",
        quantity,
        costCents,
      });
    };
    await buy(abcd, 10 * SH, 100_000); // 10 sh for 1,000.00
    await buy(efgh, 25_500_000, 51_000); // 25.5 sh for 510.00
    await buy(gold, 2 * SH, 400_000); // 2 oz for 4,000.00

    // ---- 2. Live price settings: Tiingo for both securities, goldprice.dev for gold (XAU).
    await book().repos.commodities.update(abcd.id, { quote_source: "tiingo" });
    await book().repos.commodities.update(efgh.id, {
      quote_source: "tiingo",
      quote_symbol: "efgh",
    });
    await book().repos.commodities.update(gold.id, {
      quote_source: "goldprice",
      quote_symbol: "XAU",
    });

    // ---- 3. Tuesday 21:00 ET: three rows with their sources, scaled prices and fetched_at.
    state.respond = (provider) => {
      if (provider === "tiingo") {
        return result(provider, [
          q("ABCD", "123.45", "2026-12-22"),
          q("EFGH", "20.1234", "2026-12-22"),
        ]);
      }
      // 19:55 in Chicago on Tuesday, already Wednesday in UTC: stored on the local Tuesday.
      return result(provider, [q("XAU", "2650.5", "2026-12-23", "2026-12-23T01:55:00Z")]);
    };
    const s3 = await refreshPrices(book().repos, port, { now: TUE_2100_ET });
    expect(s3.stopped).toBeNull();
    expect(s3.failed).toEqual([]);
    expect(calls()).toEqual([
      ["tiingo", ["ABCD", "EFGH"]],
      ["goldprice", ["XAU"]],
    ]);
    const tueFetched = "2026-12-23T02:00:00.000Z";
    const pick = (r: Price) => ({
      date: r.date,
      price: r.price,
      source: r.source,
      fetched_at: r.fetched_at,
    });
    expect((await rowsOf(abcd)).map(pick)).toEqual([
      { date: "2026-12-22", price: 123_450_000, source: "tiingo", fetched_at: tueFetched },
    ]);
    expect((await rowsOf(efgh)).map(pick)).toEqual([
      { date: "2026-12-22", price: 20_123_400, source: "tiingo", fetched_at: tueFetched },
    ]);
    expect((await rowsOf(gold)).map(pick)).toEqual([
      { date: "2026-12-22", price: 2_650_500_000, source: "goldprice", fetched_at: tueFetched },
    ]);
    expect(await rowsOf(ijkl)).toEqual([]);
    // 10 x 123.45 = 1,234.50; 25.5 x 20.1234 = 513.1467 -> 513.15; 2 x 2,650.50 = 5,301.00.
    const tue = await holdings(book().repos, { accountId: account.id, asOf: "2026-12-22" });
    const valueOf = (list: typeof tue, c: Commodity) =>
      list.find((p) => p.commodity.id === c.id)?.marketValueCents;
    expect(valueOf(tue, abcd)).toBe(123_450);
    expect(valueOf(tue, efgh)).toBe(51_315);
    expect(valueOf(tue, gold)).toBe(530_100);
    const total = tue.reduce((sum, p) => sum + (p.marketValueCents ?? 0), 0);
    const expectedTotal =
      exactCents(10_000_000n, 123_450_000n) +
      exactCents(25_500_000n, 20_123_400n) +
      exactCents(2_000_000n, 2_650_500_000n);
    expect(expectedTotal).toBe(704_865n);
    expect(BigInt(total)).toBe(expectedTotal);

    // ---- 4. A manual ABCD price for Wednesday; Wednesday's refresh leaves it unchanged.
    const manual = await book().repos.prices.upsert({
      commodity_id: abcd.id,
      date: "2026-12-23",
      price: 124_000_000,
      source: "manual",
    });
    state.respond = (provider) => {
      if (provider === "tiingo") {
        return result(provider, [q("ABCD", "125", "2026-12-23"), q("EFGH", "20.5", "2026-12-23")]);
      }
      return result(provider, [q("XAU", "2660", "2026-12-24", "2026-12-24T01:58:00Z")]);
    };
    reset();
    const s4 = await refreshPrices(book().repos, port, { now: WED_2100_ET });
    expect(s4.updated.map((u) => [u.commodityId, u.provider, u.date])).toEqual([
      [abcd.id, "tiingo", "2026-12-23"],
      [efgh.id, "tiingo", "2026-12-23"],
      [gold.id, "goldprice", "2026-12-23"],
    ]);
    const abcdWed = (await rowsOf(abcd)).filter((r) => r.date === "2026-12-23");
    expect(abcdWed.find((r) => r.source === "manual")).toEqual(manual);
    expect(abcdWed.find((r) => r.source === "tiingo")?.price).toBe(125_000_000);
    const wed = await holdings(book().repos, { accountId: account.id, asOf: "2026-12-23" });
    expect(wed.find((p) => p.commodity.id === abcd.id)?.price?.source).toBe("manual");
    expect(valueOf(wed, abcd)).toBe(124_000); // 10 x 124.00, not 10 x 125.00

    // ---- 5. Same day again: nothing due, no call; 16 minutes after 21:00 only gold.
    reset();
    const s5 = await refreshPrices(book().repos, port, { now: WED_2105_ET });
    expect(calls()).toEqual([]);
    expect(s5.updated).toEqual([]);
    expect(
      s5.skipped
        .filter((s) => s.reason === "not_due")
        .map((s) => s.commodityId)
        .sort(),
    ).toEqual([abcd.id, efgh.id, gold.id].sort());
    state.respond = (provider) =>
      result(provider, [q("XAU", "2661.25", "2026-12-24", "2026-12-24T02:14:00Z")]);
    reset();
    const s5b = await refreshPrices(book().repos, port, { now: WED_2116_ET });
    expect(calls()).toEqual([["goldprice", ["XAU"]]]);
    expect(s5b.updated.map((u) => u.commodityId)).toEqual([gold.id]);
    const goldWed = (await rowsOf(gold)).find((r) => r.date === "2026-12-23");
    expect(goldWed?.price).toBe(2_661_250_000);
    expect(goldWed?.fetched_at).toBe("2026-12-24T02:16:00.000Z");

    // ---- 6 and 6a. Thursday: Tiingo does not know EFGH or IJKL; Alpha Vantage knows only EFGH.
    await book().repos.commodities.update(ijkl.id, { quote_source: "tiingo" });
    state.respond = (provider) => {
      if (provider === "tiingo") {
        return result(
          provider,
          [q("ABCD", "126", "2026-12-24")],
          [notFound("EFGH"), notFound("IJKL")],
        );
      }
      if (provider === "alphavantage") {
        return result(provider, [q("EFGH", "20.75", "2026-12-24")], [notFound("IJKL")]);
      }
      return result(provider, [q("XAU", "2655", "2026-12-25", "2026-12-25T01:57:00Z")]);
    };
    reset();
    const s6 = await refreshPrices(book().repos, port, { now: THU_2100_ET });
    expect(calls()).toEqual([
      ["tiingo", ["ABCD", "EFGH", "IJKL"]],
      ["goldprice", ["XAU"]],
      ["alphavantage", ["EFGH", "IJKL"]],
    ]);
    const efghThu = (await rowsOf(efgh)).filter((r) => r.date === "2026-12-24");
    expect(efghThu.map((r) => [r.source, r.price])).toEqual([["alphavantage", 20_750_000]]);
    expect(s6.failed).toEqual([
      {
        commodityId: ijkl.id,
        provider: "alphavantage",
        code: "not_found",
        message: "Invented: IJKL is not known.",
      },
    ]);
    // 15 minutes later: no call for IJKL, it waits for the next close.
    state.respond = (provider) =>
      result(provider, [q("XAU", "2656", "2026-12-25", "2026-12-25T02:13:00Z")]);
    reset();
    const s6a = await refreshPrices(book().repos, port, { now: THU_2115_ET });
    expect(calls().some(([, symbols]) => symbols.includes("IJKL"))).toBe(false);
    expect(s6a.skipped).toContainEqual({
      commodityId: ijkl.id,
      reason: "waiting",
      code: "not_found",
    });
    // Friday's close: Tiingo is asked for IJKL again and now knows it.
    state.respond = (provider) => {
      if (provider === "tiingo") {
        return result(provider, [
          q("ABCD", "127", "2026-12-25"),
          q("EFGH", "21", "2026-12-25"),
          q("IJKL", "15.25", "2026-12-25"),
        ]);
      }
      return result(provider, [q("XAU", "2670", "2026-12-26", "2026-12-26T01:59:00Z")]);
    };
    reset();
    await refreshPrices(book().repos, port, { now: FRI_2100_ET });
    expect(calls()[0]).toEqual(["tiingo", ["ABCD", "EFGH", "IJKL"]]);
    expect((await rowsOf(ijkl)).map((r) => [r.date, r.source, r.price])).toEqual([
      ["2026-12-25", "tiingo", 15_250_000],
    ]);

    // ---- 7. Monday: the free limit is used up. Nothing is written; Friday's prices stay.
    const beforeBudget = await priceCount();
    state.throwCode = "budget_exhausted";
    reset();
    const s7 = await refreshPrices(book().repos, port, { now: MON_2100_ET });
    expect(calls().length).toBeGreaterThan(0);
    expect(s7.updated).toEqual([]);
    expect(s7.failed.map((f) => f.code)).toEqual([
      "budget_exhausted",
      "budget_exhausted",
      "budget_exhausted",
      "budget_exhausted",
    ]);
    expect(await priceCount()).toBe(beforeBudget);
    expect((await book().repos.prices.latest(abcd.id, "2026-12-28"))?.price).toBe(127_000_000);
    // Friday's price is fresh on Monday and stale two trading days on (Tuesday's close).
    for (const c of [abcd, efgh, ijkl]) {
      const fresh = await book().repos.commodities.get(c.id);
      expect((await freshnessFor(book().repos, fresh!, "2026-12-28", MON_2100_ET)).state).toBe(
        "fresh",
      );
      expect((await freshnessFor(book().repos, fresh!, "2026-12-29", TUE2_2100_ET)).state).toBe(
        "stale",
      );
    }

    // ---- 8. The book is read-only: nothing written, the refresh stops.
    state.throwCode = "book_read_only";
    reset();
    const s8 = await refreshPrices(book().repos, port, { now: TUE2_2100_ET });
    expect(calls().length).toBeGreaterThan(0);
    expect(s8.stopped).toEqual({
      code: "book_read_only",
      message: "Invented stop book_read_only.",
    });
    expect(s8.updated).toEqual([]);
    expect(await priceCount()).toBe(beforeBudget);

    // ---- 9. A security priced to the cent receives three decimals: rounded half away.
    state.throwCode = null;
    const mnop = await book().repos.commodities.create({
      kind: "stock",
      name: "Mnop Invented Corp",
      symbol: "MNOP",
      price_scale: 100,
      quote_source: "tiingo",
    });
    state.respond = (provider, symbols) => {
      if (provider === "tiingo") {
        return result(
          provider,
          symbols.map((s) => q(s, s === "MNOP" ? "12.345" : "30", "2026-12-30")),
        );
      }
      if (provider === "goldprice") {
        return result(provider, [q("XAU", "2680", "2026-12-31", "2026-12-31T01:56:00Z")]);
      }
      return result(provider, []);
    };
    reset();
    const s9 = await refreshPrices(book().repos, port, { now: WED2_2100_ET });
    expect(s9.updated.find((u) => u.commodityId === mnop.id)).toEqual({
      commodityId: mnop.id,
      provider: "tiingo",
      date: "2026-12-30",
      rounded: true,
    });
    expect(s9.updated.find((u) => u.commodityId === abcd.id)?.rounded).toBe(false);
    expect((await rowsOf(mnop)).map((r) => [r.date, r.source, r.price])).toEqual([
      ["2026-12-30", "tiingo", 1235],
    ]);
  });
});
