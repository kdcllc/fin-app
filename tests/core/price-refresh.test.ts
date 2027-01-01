// Phase 2 task 02: exact conversion, schedule, refresh with fallback and the attempt record,
// and freshness. Every ticker, price and key is invented; no test touches the network.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ValidationError,
  createMetalProduct,
  decimalToScaled,
  defaultQuoteSource,
  expectedClose,
  freshnessFor,
  memoryAttemptLog,
  priceFreshness,
  quoteSettingProblem,
  refreshPrices,
  type Commodity,
  type FetchResult,
  type FetchedQuote,
  type KeyStatus,
  type NewCommodity,
  type Price,
  type PriceQuotePort,
  type QuoteAttempt,
  type QuoteFailure,
  type QuoteProvider,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

// Local dates (metal re-dating, local day, freshness) depend on the zone: pin one where local
// midnight differs from both UTC and New York.
const originalTz = process.env.TZ;
beforeAll(() => {
  process.env.TZ = "America/Chicago";
});
afterAll(() => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

it("the time zone is pinned to America/Chicago (UTC−6 in December)", () => {
  expect(new Date("2026-12-22T16:00:00Z").getHours()).toBe(10);
  expect(new Date("2026-12-23T03:30:00Z").getDate()).toBe(22);
});

// 2026-12-22 is a Tuesday; New York is UTC−5 and Chicago UTC−6 in December.
const TUE_1959_ET = new Date("2026-12-23T00:59:00Z");
const TUE_2000_ET = new Date("2026-12-23T01:00:00Z");
const TUE_2005_ET = new Date("2026-12-23T01:05:00Z");
const TUE_2100_ET = new Date("2026-12-23T02:00:00Z");
const TUE_2110_ET = new Date("2026-12-23T02:10:00Z");
const TUE_2115_ET = new Date("2026-12-23T02:15:00Z");
const TUE_2300_ET = new Date("2026-12-23T04:00:00Z");
const WED_1959_ET = new Date("2026-12-24T00:59:00Z");
const WED_2000_ET = new Date("2026-12-24T01:00:00Z");

// ------------------------------------------------------------------ fake port

type Respond = (provider: QuoteProvider, symbols: string[]) => FetchResult | Promise<FetchResult>;

function usage(provider: QuoteProvider) {
  return { provider, keyed: true, windows: [], blockedUntil: null };
}

function result(
  provider: QuoteProvider,
  quotes: FetchedQuote[] = [],
  failures: QuoteFailure[] = [],
): FetchResult {
  return { provider, quotes, failures, usage: usage(provider) };
}

function quote(symbol: string, price: string, date = "2026-12-22", asOf: string | null = null) {
  return { symbol, price, date, asOf };
}

function fail(symbol: string, code: string): QuoteFailure {
  return { symbol, code, message: `Invented failure ${code} for ${symbol}.` };
}

function cmdError(code: string) {
  return { code, message: `Invented command error ${code}.`, retryAfterSecs: null };
}

function fakePort(opts: {
  keys?: Partial<Record<"tiingo" | "goldprice", boolean>>;
  storeAvailable?: boolean;
  respond: Respond;
  log?: ReturnType<typeof memoryAttemptLog>;
}) {
  const log = opts.log ?? memoryAttemptLog();
  const status: KeyStatus = {
    storeAvailable: opts.storeAvailable ?? true,
    keys: { tiingo: false, goldprice: false, ...opts.keys },
  };
  const fetch = vi.fn(async (provider: QuoteProvider, symbols: string[]) =>
    opts.respond(provider, symbols),
  );
  const keyStatus = vi.fn(async () => status);
  const saveAttempts = vi.fn((records: QuoteAttempt[]) => log.saveAttempts(records));
  const port: PriceQuotePort = {
    keyStatus,
    fetch,
    loadAttempts: () => log.loadAttempts(),
    saveAttempts,
  };
  const calls = (p: QuoteProvider) => fetch.mock.calls.filter(([prov]) => prov === p);
  return { port, fetch, keyStatus, saveAttempts, log, status, calls };
}

let t: TestDb;
beforeEach(() => {
  t = openTestDb();
});
afterEach(() => {
  t.close();
});

function stock(symbol: string, extra: Partial<NewCommodity> = {}): Promise<Commodity> {
  return t.repos.commodities.create({
    kind: "stock",
    name: `${symbol} Invented Corp`,
    symbol,
    quote_source: "yahoo",
    ...extra,
  });
}

function metal(symbol: string, extra: Partial<NewCommodity> = {}): Promise<Commodity> {
  return t.repos.commodities.create({
    kind: "metal",
    name: `${symbol} invented ounce`,
    symbol,
    quote_source: "goldprice",
    ...extra,
  });
}

// ------------------------------------------------------------------ AC1 conversion

describe("decimalToScaled", () => {
  it("converts exactly and rounds half away from zero", () => {
    expect(decimalToScaled("123.4567", 1_000_000)).toEqual({ value: 123_456_700, rounded: false });
    expect(decimalToScaled("0.0000005", 1_000_000)).toEqual({ value: 1, rounded: true });
    expect(decimalToScaled("2.675", 100)).toEqual({ value: 268, rounded: true });
    expect(decimalToScaled("1.5", 3)).toEqual({ value: 5, rounded: true });
    expect(decimalToScaled("7", 100)).toEqual({ value: 700, rounded: false });
    // Above 2^53 in the intermediate product, still exact.
    expect(decimalToScaled("9007199.254740991", 1_000_000_000)).toEqual({
      value: 9_007_199_254_740_991,
      rounded: false,
    });
  });

  it("refuses zero after rounding, non-canonical text and results above the safe range", () => {
    expect(() => decimalToScaled("0.00000049", 1_000_000)).toThrow(ValidationError);
    expect(() => decimalToScaled("0", 100)).toThrow(ValidationError);
    for (const bad of ["1e3", "-1", "01.5", "1.", ".5", "1.50", " 1", "", "1,000"]) {
      expect(() => decimalToScaled(bad, 100), bad).toThrow(ValidationError);
    }
    expect(() => decimalToScaled("9007199254740992", 1)).toThrow(ValidationError);
    expect(() => decimalToScaled("1", 0)).toThrow(ValidationError);
  });
});

describe("quote settings", () => {
  it("allows each provider only for what it prices", () => {
    expect(quoteSettingProblem("stock", "tiingo", "ABCD")).toBeNull();
    expect(quoteSettingProblem("mutual_fund", "tiingo", "ABCDX")).toBeNull();
    expect(quoteSettingProblem("metal", "tiingo", "XAU")).not.toBeNull();
    expect(quoteSettingProblem("metal", "goldprice", "XPD")).toBeNull();
    expect(quoteSettingProblem("metal", "goldprice", "GOLD")).not.toBeNull();
    expect(quoteSettingProblem("etf", "goldprice", "XAU")).not.toBeNull();
    // Yahoo Finance prices securities and all four metals; CNBC and Tiingo securities only.
    expect(quoteSettingProblem("etf", "yahoo", "ABC.D")).toBeNull();
    for (const m of ["XAU", "XAG", "XPT", "XPD"]) {
      expect(quoteSettingProblem("metal", "yahoo", m)).toBeNull();
    }
    expect(quoteSettingProblem("metal", "yahoo", "GOLD")).not.toBeNull();
    expect(quoteSettingProblem("bond", "yahoo", "ABCD")).not.toBeNull();
    expect(quoteSettingProblem("stock", "cnbc", "ABCD")).toBeNull();
    expect(quoteSettingProblem("metal", "cnbc", "XAU")).toBe(
      "CNBC prices only stocks, ETFs and mutual funds.",
    );
    expect(quoteSettingProblem("stock", "metalcharts", "ABCD")).toMatch(/not available/);
    expect(quoteSettingProblem("stock", "tiingo", null)).not.toBeNull();
    expect(quoteSettingProblem("stock", "tiingo", "-ABCD")).not.toBeNull();
    expect(quoteSettingProblem("stock", "tiingo", "A".repeat(17))).not.toBeNull();
    expect(quoteSettingProblem("other", "none", null)).toBeNull();
  });

  it("defaults by kind", () => {
    expect(defaultQuoteSource("stock")).toBe("yahoo");
    expect(defaultQuoteSource("etf")).toBe("yahoo");
    expect(defaultQuoteSource("mutual_fund")).toBe("yahoo");
    expect(defaultQuoteSource("metal")).toBe("goldprice");
    expect(defaultQuoteSource("bond")).toBe("none");
  });
});

// ------------------------------------------------------------------ AC2 schedule

describe("schedule", () => {
  it("expectedClose is the latest weekday whose 20:00 ET has passed", () => {
    expect(expectedClose(TUE_1959_ET)).toEqual({
      date: "2026-12-21",
      instant: new Date("2026-12-22T01:00:00Z"),
    });
    expect(expectedClose(TUE_2000_ET)).toEqual({
      date: "2026-12-22",
      instant: new Date("2026-12-23T01:00:00Z"),
    });
    // Saturday noon ET → Friday's close.
    expect(expectedClose(new Date("2026-12-26T17:00:00Z"))).toEqual({
      date: "2026-12-25",
      instant: new Date("2026-12-26T01:00:00Z"),
    });
    // Monday 08:00 ET → Friday's close.
    expect(expectedClose(new Date("2026-12-28T13:00:00Z"))).toEqual({
      date: "2026-12-25",
      instant: new Date("2026-12-26T01:00:00Z"),
    });
    // Daylight time: Tuesday 2026-07-14 20:00 EDT is 00:00 UTC.
    expect(expectedClose(new Date("2026-07-15T00:00:00Z"))).toEqual({
      date: "2026-07-14",
      instant: new Date("2026-07-15T00:00:00Z"),
    });
  });

  it("a security fetched Tuesday 20:05 ET is due again only from Wednesday 20:00 ET", async () => {
    await stock("ABCD");
    const f = fakePort({
      respond: (p, s) =>
        result(
          p,
          s.map((x) => quote(x, "10.5")),
        ),
    });
    await refreshPrices(t.repos, f.port, { now: TUE_2005_ET });
    expect(f.fetch).toHaveBeenCalledTimes(1);
    const second = await refreshPrices(t.repos, f.port, { now: WED_1959_ET });
    expect(f.fetch).toHaveBeenCalledTimes(1);
    expect(second.skipped[0]).toMatchObject({ reason: "not_due" });
    await refreshPrices(t.repos, f.port, { now: WED_2000_ET });
    expect(f.fetch).toHaveBeenCalledTimes(2);
  });

  it("a metal fetched 14 minutes ago is not due; 15 minutes ago it is", async () => {
    await metal("XAU");
    const f = fakePort({
      respond: (p, s) =>
        result(
          p,
          s.map((x) => quote(x, "4000.25", "2026-12-22", null)),
        ),
    });
    const start = new Date("2026-12-22T16:00:00Z");
    await refreshPrices(t.repos, f.port, { now: start });
    expect(f.fetch).toHaveBeenCalledTimes(1);
    await refreshPrices(t.repos, f.port, { now: new Date(start.getTime() + 14 * 60_000) });
    expect(f.fetch).toHaveBeenCalledTimes(1);
    await refreshPrices(t.repos, f.port, { now: new Date(start.getTime() + 15 * 60_000) });
    expect(f.fetch).toHaveBeenCalledTimes(2);
  });
});

// ------------------------------------------------------------------ AC3 refresh

describe("refreshPrices on a real book", () => {
  it("fetches once per provider, stores live rows and never touches a manual price", async () => {
    const a = await stock("ABCD");
    const w = await stock("wxyz", { kind: "etf" });
    // Shares the quote symbol of `a`: one symbol in the call, two rows.
    const a2 = await stock("ABCD2", { quote_symbol: "ABCD", price_scale: 100 });
    const g = await metal("XAU", { price_scale: 100 });
    const manual = await t.repos.prices.upsert({
      commodity_id: a.id,
      date: "2026-12-22",
      price: 99_000_000,
      source: "manual",
    });
    const f = fakePort({
      respond: (p) =>
        p === "yahoo"
          ? result(p, [quote("ABCD", "123.4567"), quote("WXYZ", "45.000001")])
          : result(p, [quote("XAU", "4012.755", "2026-12-23", "2026-12-23T03:30:00.221118+00:00")]),
    });
    const now = TUE_2300_ET; // 2026-12-23T04:00Z, 22:00 on the 22nd in Chicago
    const summary = await refreshPrices(t.repos, f.port, { now });

    expect(f.calls("yahoo")).toEqual([["yahoo", ["ABCD", "WXYZ"]]]);
    expect(f.calls("goldprice")).toEqual([["goldprice", ["XAU"]]]);
    expect(f.calls("tiingo")).toEqual([]);
    expect(summary.stopped).toBeNull();
    expect(summary.failed).toEqual([]);
    expect(summary.updated).toEqual(
      expect.arrayContaining([
        { commodityId: a.id, provider: "yahoo", date: "2026-12-22", rounded: false },
        { commodityId: a2.id, provider: "yahoo", date: "2026-12-22", rounded: true },
        { commodityId: w.id, provider: "yahoo", date: "2026-12-22", rounded: false },
        // Re-dated to the local (Chicago) date of asOf, not the UTC date.
        { commodityId: g.id, provider: "goldprice", date: "2026-12-22", rounded: true },
      ]),
    );
    expect(summary.updated).toHaveLength(4);

    const rowsA = await t.repos.prices.listByCommodity(a.id);
    expect(rowsA).toContainEqual(manual);
    expect(rowsA.find((r) => r.source === "yahoo")).toMatchObject({
      date: "2026-12-22",
      price: 123_456_700,
      fetched_at: now.toISOString(),
    });
    expect(await t.repos.prices.latest(a.id, "2026-12-22")).toEqual(manual);
    expect((await t.repos.prices.listByCommodity(a2.id))[0]).toMatchObject({ price: 12_346 });
    expect((await t.repos.prices.listByCommodity(w.id))[0]).toMatchObject({ price: 45_000_001 });
    expect((await t.repos.prices.listByCommodity(g.id))[0]).toMatchObject({
      date: "2026-12-22",
      price: 401_276,
      source: "goldprice",
      fetched_at: now.toISOString(),
    });

    const again = await refreshPrices(t.repos, f.port, { now });
    expect(f.fetch).toHaveBeenCalledTimes(2);
    expect(again.skipped.every((s) => s.reason === "not_due")).toBe(true);
    expect(await t.repos.prices.latest(a.id, "2026-12-22")).toEqual(manual);
  });

  it("reads a zone-less asOf as UTC, never as local time", async () => {
    const g = await metal("XAG", { quote_source: "yahoo" });
    const f = fakePort({
      respond: (p) => result(p, [quote("SI=F", "31.5", "2026-12-23", "2026-12-23 03:30:00")]),
    });
    await refreshPrices(t.repos, f.port, { now: TUE_2300_ET });
    // 03:30 UTC on the 23rd is 21:30 on the 22nd in Chicago; read as local it would be the 23rd.
    expect((await t.repos.prices.listByCommodity(g.id))[0]).toMatchObject({
      date: "2026-12-22",
      source: "yahoo",
    });
  });

  it("skips archived, off, unsupported and symbol-less commodities without calling", async () => {
    const archived = await stock("ARCH");
    await t.repos.commodities.archive(archived.id);
    const off = await stock("OFFS", { quote_source: "none" });
    const charts = await metal("XAU", { quote_source: "metalcharts" });
    const wrongKind = await t.repos.commodities.create({
      kind: "bond",
      name: "Invented bond",
      symbol: "BNDX",
      quote_source: "tiingo",
    });
    const noSymbol = await t.repos.commodities.create({
      kind: "stock",
      name: "No ticker",
      quote_source: "tiingo",
    });
    const badMetal = await metal("GOLD");
    const f = fakePort({ respond: (p) => result(p) });
    const summary = await refreshPrices(t.repos, f.port, { now: TUE_2100_ET });
    expect(f.fetch).not.toHaveBeenCalled();
    expect(f.keyStatus).not.toHaveBeenCalled();
    const reasons = Object.fromEntries(summary.skipped.map((s) => [s.commodityId, s.reason]));
    expect(reasons).toEqual({
      [archived.id]: "archived",
      [off.id]: "off",
      [charts.id]: "unsupported",
      [wrongKind.id]: "unsupported",
      [noSymbol.id]: "no_symbol",
      [badMetal.id]: "no_symbol",
    });
  });

  it("splits more than 50 symbols into calls of at most 50", async () => {
    for (let i = 0; i < 51; i += 1) await stock(`T${String(i).padStart(3, "0")}`);
    const f = fakePort({
      respond: (p, s) =>
        result(
          p,
          s.map((x) => quote(x, "1.25")),
        ),
    });
    const summary = await refreshPrices(t.repos, f.port, { now: TUE_2100_ET });
    expect(f.fetch.mock.calls.map(([, s]) => s.length)).toEqual([50, 1]);
    expect(summary.updated).toHaveLength(51);
  });
});

// ------------------------------------------------------------------ AC4 chains and stops

/** Per-provider answers: a quote for every symbol unless the provider has a handler. */
function answers(handlers: Partial<Record<QuoteProvider, Respond>>, price = "8.5"): Respond {
  return (p, s) =>
    handlers[p] !== undefined
      ? handlers[p](p, s)
      : result(
          p,
          s.map((x) => quote(x, price)),
        );
}

const notFound = (symbol: string): Respond => {
  return (p) => result(p, [], [fail(symbol, "not_found")]);
};

describe("provider chains", () => {
  it("with no keys a security is priced by Yahoo Finance", async () => {
    const a = await stock("ABCD");
    const f = fakePort({ respond: answers({}) });
    const summary = await refreshPrices(t.repos, f.port, { now: TUE_2100_ET });
    expect(f.fetch.mock.calls.map(([p]) => p)).toEqual(["yahoo"]);
    expect(summary.updated).toEqual([
      { commodityId: a.id, provider: "yahoo", date: "2026-12-22", rounded: false },
    ]);
    expect(summary.updated[0]).not.toHaveProperty("futures");
  });

  it("a Yahoo per-symbol not_found goes to CNBC", async () => {
    const a = await stock("ABCD");
    const f = fakePort({ respond: answers({ yahoo: notFound("ABCD") }) });
    const summary = await refreshPrices(t.repos, f.port, { now: TUE_2100_ET });
    expect(f.calls("cnbc")).toEqual([["cnbc", ["ABCD"]]]);
    expect(summary.updated).toEqual([
      { commodityId: a.id, provider: "cnbc", date: "2026-12-22", rounded: false },
    ]);
    expect(summary.failed).toEqual([]);
    expect((await t.repos.prices.listByCommodity(a.id))[0].source).toBe("cnbc");
  });

  it("a Yahoo call-level offline goes to CNBC", async () => {
    const a = await stock("ABCD");
    const f = fakePort({
      respond: answers({
        yahoo: () => {
          throw cmdError("offline");
        },
      }),
    });
    const summary = await refreshPrices(t.repos, f.port, { now: TUE_2100_ET });
    expect(f.calls("yahoo")).toHaveLength(1);
    expect(f.calls("cnbc")).toEqual([["cnbc", ["ABCD"]]]);
    expect(summary.updated[0]).toMatchObject({ commodityId: a.id, provider: "cnbc" });
    expect(summary.failed).toEqual([]);
  });

  it("only the symbols that failed move on: a round groups symbols by their next provider", async () => {
    await stock("ABCD");
    await stock("EFGH");
    const f = fakePort({
      respond: answers({
        yahoo: (p) => result(p, [quote("ABCD", "3")], [fail("EFGH", "not_found")]),
      }),
    });
    await refreshPrices(t.repos, f.port, { now: TUE_2100_ET });
    expect(f.calls("yahoo")).toEqual([["yahoo", ["ABCD", "EFGH"]]]);
    expect(f.calls("cnbc")).toEqual([["cnbc", ["EFGH"]]]);
  });

  it("Yahoo and CNBC fail and a Tiingo key is saved: Tiingo prices it", async () => {
    const a = await stock("ABCD");
    const f = fakePort({
      keys: { tiingo: true },
      respond: answers({ yahoo: notFound("ABCD"), cnbc: notFound("ABCD") }),
    });
    const summary = await refreshPrices(t.repos, f.port, { now: TUE_2100_ET });
    expect(f.fetch.mock.calls.map(([p]) => p)).toEqual(["yahoo", "cnbc", "tiingo"]);
    expect(summary.updated).toEqual([
      { commodityId: a.id, provider: "tiingo", date: "2026-12-22", rounded: false },
    ]);
  });

  it("Yahoo and CNBC fail with no Tiingo key: the failure is reported and Tiingo is never called", async () => {
    const a = await stock("ABCD");
    const f = fakePort({ respond: answers({ yahoo: notFound("ABCD"), cnbc: notFound("ABCD") }) });
    const summary = await refreshPrices(t.repos, f.port, { now: TUE_2100_ET });
    expect(f.calls("tiingo")).toEqual([]);
    expect(f.fetch).toHaveBeenCalledTimes(2);
    expect(summary.updated).toEqual([]);
    expect(summary.failed).toEqual([
      expect.objectContaining({ commodityId: a.id, provider: "cnbc", code: "not_found" }),
    ]);
  });

  it("a Tiingo key with no password store is not usable: the chain stops at CNBC", async () => {
    await stock("ABCD");
    const f = fakePort({
      storeAvailable: false,
      keys: { tiingo: true },
      respond: answers({ yahoo: notFound("ABCD"), cnbc: notFound("ABCD") }),
    });
    await refreshPrices(t.repos, f.port, { now: TUE_2100_ET });
    expect(f.calls("tiingo")).toEqual([]);
  });

  it("a security whose primary is Tiingo with no key starts at Yahoo Finance", async () => {
    const a = await stock("ABCD", { quote_source: "tiingo" });
    const f = fakePort({ respond: answers({}) });
    const summary = await refreshPrices(t.repos, f.port, { now: TUE_2100_ET });
    expect(f.fetch.mock.calls.map(([p]) => p)).toEqual(["yahoo"]);
    expect(summary.updated[0]).toMatchObject({ commodityId: a.id, provider: "yahoo" });
    expect(summary.skipped).toEqual([]);
  });

  it("a security whose primary is Tiingo with a key asks Tiingo first, then the rest", async () => {
    await stock("ABCD", { quote_source: "tiingo" });
    const f = fakePort({
      keys: { tiingo: true },
      respond: answers({ tiingo: notFound("ABCD"), yahoo: notFound("ABCD") }),
    });
    await refreshPrices(t.repos, f.port, { now: TUE_2100_ET });
    expect(f.fetch.mock.calls.map(([p]) => p)).toEqual(["tiingo", "yahoo", "cnbc"]);
  });

  it("a CNBC primary tries CNBC, then Yahoo", async () => {
    await stock("ABCD", { quote_source: "cnbc" });
    const f = fakePort({ respond: answers({ cnbc: notFound("ABCD") }) });
    await refreshPrices(t.repos, f.port, { now: TUE_2100_ET });
    expect(f.fetch.mock.calls.map(([p]) => p)).toEqual(["cnbc", "yahoo"]);
  });

  it("a metal whose goldprice.dev call fails is priced by Yahoo with the futures flag", async () => {
    const g = await metal("XAU", { price_scale: 100 });
    const f = fakePort({
      respond: answers({ goldprice: notFound("XAU") }, "4010.5"),
    });
    const summary = await refreshPrices(t.repos, f.port, { now: TUE_2100_ET });
    expect(f.fetch.mock.calls.map(([p]) => p)).toEqual(["goldprice", "yahoo"]);
    expect(summary.updated).toEqual([
      { commodityId: g.id, provider: "yahoo", date: "2026-12-22", rounded: false, futures: true },
    ]);
    expect((await t.repos.prices.listByCommodity(g.id))[0]).toMatchObject({
      source: "yahoo",
      price: 401_050,
    });
  });

  it("a metal priced by goldprice.dev has no futures flag; a Yahoo metal primary asks Yahoo first", async () => {
    const g = await metal("XAG");
    const y = await metal("XPT", { quote_source: "yahoo" });
    const f = fakePort({ respond: answers({}, "31.25") });
    const summary = await refreshPrices(t.repos, f.port, { now: TUE_2100_ET });
    expect(f.calls("goldprice")).toEqual([["goldprice", ["XAG"]]]);
    expect(f.calls("yahoo")).toEqual([["yahoo", ["PL=F"]]]);
    const byId = new Map(summary.updated.map((u) => [u.commodityId, u]));
    expect(byId.get(g.id)).not.toHaveProperty("futures");
    expect(byId.get(y.id)).toHaveProperty("futures", true);
  });

  it("a manual price on the same day stays untouched", async () => {
    const a = await stock("ABCD");
    const manual = await t.repos.prices.upsert({
      commodity_id: a.id,
      date: "2026-12-22",
      price: 99_000_000,
      source: "manual",
    });
    const f = fakePort({ respond: answers({}, "5") });
    await refreshPrices(t.repos, f.port, { now: TUE_2100_ET });
    const rows = await t.repos.prices.listByCommodity(a.id);
    expect(rows).toContainEqual(manual);
    expect(rows.map((r) => r.source).sort()).toEqual(["manual", "yahoo"]);
  });

  it("a provider with a cooling budget_exhausted record is skipped to the next", async () => {
    const a = await stock("ABCD");
    const log = memoryAttemptLog([
      {
        provider: "yahoo",
        symbol: "ABCD",
        code: "budget_exhausted",
        at: "2026-12-23T01:55:00.000Z",
      },
    ]);
    const f = fakePort({ log, respond: answers({}) });
    const summary = await refreshPrices(t.repos, f.port, { now: TUE_2100_ET });
    expect(f.calls("yahoo")).toEqual([]);
    expect(f.calls("cnbc")).toHaveLength(1);
    expect(summary.updated[0]).toMatchObject({ commodityId: a.id, provider: "cnbc" });
  });

  it("a recorded failure at Yahoo stops a retry there but not at CNBC", async () => {
    await stock("ABCD");
    const f = fakePort({ respond: answers({ yahoo: notFound("ABCD"), cnbc: notFound("ABCD") }) });
    await refreshPrices(t.repos, f.port, { now: TUE_2100_ET });
    expect(f.fetch).toHaveBeenCalledTimes(2);
    // Yahoo's record is settled; CNBC's is cleared by a later success of its own.
    const log = memoryAttemptLog([
      { provider: "yahoo", symbol: "ABCD", code: "not_found", at: TUE_2100_ET.toISOString() },
    ]);
    const g = fakePort({ log, respond: answers({}) });
    const summary = await refreshPrices(t.repos, g.port, { now: TUE_2115_ET });
    expect(g.calls("yahoo")).toEqual([]);
    expect(g.calls("cnbc")).toEqual([["cnbc", ["ABCD"]]]);
    expect(summary.updated).toHaveLength(1);
  });

  it("with no password store the keyless providers still run", async () => {
    const a = await stock("ABCD");
    const x = await metal("XAU");
    const f = fakePort({ storeAvailable: false, respond: answers({}) });
    const summary = await refreshPrices(t.repos, f.port, { now: TUE_2100_ET });
    expect(f.calls("yahoo")).toEqual([["yahoo", ["ABCD"]]]);
    expect(f.calls("goldprice")).toEqual([["goldprice", ["XAU"]]]);
    expect(summary.updated.map((u) => u.commodityId).sort()).toEqual([a.id, x.id].sort());
  });

  it("book_read_only writes nothing, sets stopped and saves no attempts", async () => {
    const a = await stock("ABCD");
    const g = await metal("XAU");
    const f = fakePort({
      respond: answers({
        goldprice: () => {
          throw cmdError("book_read_only");
        },
      }),
    });
    const summary = await refreshPrices(t.repos, f.port, { now: TUE_2100_ET });
    expect(f.calls("yahoo")).toHaveLength(1);
    expect(summary.stopped).toEqual({
      code: "book_read_only",
      message: "Invented command error book_read_only.",
    });
    expect(summary.updated).toEqual([]);
    expect(await t.repos.prices.listByCommodity(a.id)).toEqual([]);
    expect(await t.repos.prices.listByCommodity(g.id)).toEqual([]);
    expect(f.saveAttempts).not.toHaveBeenCalled();
  });

  it("invalid_input ends the chain: failed at once, no next provider", async () => {
    const a = await stock("ABCD");
    const f = fakePort({
      respond: answers({
        yahoo: () => {
          throw cmdError("invalid_input");
        },
      }),
    });
    const summary = await refreshPrices(t.repos, f.port, { now: TUE_2100_ET });
    expect(f.calls("cnbc")).toEqual([]);
    expect(summary.failed).toEqual([
      expect.objectContaining({ commodityId: a.id, provider: "yahoo", code: "invalid_input" }),
    ]);
  });

  it("two concurrent refreshes hit the port once", async () => {
    await stock("ABCD");
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const f = fakePort({
      respond: async (p, s) => {
        await gate;
        return result(
          p,
          s.map((x) => quote(x, "10")),
        );
      },
    });
    const first = refreshPrices(t.repos, f.port, { now: TUE_2100_ET });
    const second = refreshPrices(t.repos, f.port, { now: TUE_2100_ET });
    expect(second).toBe(first);
    release();
    await Promise.all([first, second]);
    expect(f.fetch).toHaveBeenCalledTimes(1);
    expect(f.keyStatus).toHaveBeenCalledTimes(1);
  });
});

// ------------------------------------------------------------------ AC4a attempt record

describe("attempt record", () => {
  it("(a) a lasting failure on every provider waits until the next close", async () => {
    await stock("ABCD");
    const f = fakePort({
      respond: (p) => result(p, [], [fail("ABCD", "not_found")]),
    });
    await refreshPrices(t.repos, f.port, { now: TUE_2100_ET });
    expect(f.calls("yahoo")).toHaveLength(1);
    expect(f.calls("cnbc")).toHaveLength(1);
    expect(await f.log.loadAttempts()).toEqual(
      expect.arrayContaining([
        { provider: "yahoo", symbol: "ABCD", code: "not_found", at: TUE_2100_ET.toISOString() },
        { provider: "cnbc", symbol: "ABCD", code: "not_found", at: TUE_2100_ET.toISOString() },
      ]),
    );
    expect(await f.log.loadAttempts()).toHaveLength(2);
    for (const now of [TUE_2115_ET, TUE_2300_ET, WED_1959_ET]) {
      const s = await refreshPrices(t.repos, f.port, { now });
      expect(f.fetch, now.toISOString()).toHaveBeenCalledTimes(2);
      expect(s.skipped).toEqual([
        expect.objectContaining({ reason: "waiting", code: "not_found" }),
      ]);
    }
    await refreshPrices(t.repos, f.port, { now: WED_2000_ET });
    expect(f.calls("yahoo")).toHaveLength(2);
  });

  it("(c) an unauthorized command error records every symbol until the next close", async () => {
    await stock("ABCD");
    await stock("WXYZ");
    const f = fakePort({
      respond: () => {
        throw cmdError("unauthorized");
      },
    });
    await refreshPrices(t.repos, f.port, { now: TUE_2100_ET });
    expect(f.fetch).toHaveBeenCalledTimes(2);
    expect((await f.log.loadAttempts()).map((r) => [r.provider, r.symbol, r.code]).sort()).toEqual([
      ["cnbc", "ABCD", "unauthorized"],
      ["cnbc", "WXYZ", "unauthorized"],
      ["yahoo", "ABCD", "unauthorized"],
      ["yahoo", "WXYZ", "unauthorized"],
    ]);
    for (const now of [TUE_2115_ET, WED_1959_ET]) {
      const s = await refreshPrices(t.repos, f.port, { now });
      expect(s.skipped.map((x) => x.code)).toEqual(["unauthorized", "unauthorized"]);
    }
    expect(f.fetch).toHaveBeenCalledTimes(2);
    await refreshPrices(t.repos, f.port, { now: WED_2000_ET });
    expect(f.fetch).toHaveBeenCalledTimes(4);
  });

  // offline, rate_limited and budget_exhausted cool for 15 minutes at the provider that gave
  // them; the symbol still moves on to the next provider of its chain.
  for (const code of ["offline", "rate_limited", "budget_exhausted"]) {
    it(`(d) ${code} cools a provider for 15 minutes; the chain moves on`, async () => {
      await stock("ABCD");
      const f = fakePort({
        respond: () => {
          throw cmdError(code);
        },
      });
      const first = await refreshPrices(t.repos, f.port, { now: TUE_2100_ET });
      expect(f.fetch.mock.calls.map(([p]) => p)).toEqual(["yahoo", "cnbc"]);
      expect(first.failed).toEqual([expect.objectContaining({ provider: "cnbc", code })]);
      const cooling = await refreshPrices(t.repos, f.port, { now: TUE_2110_ET });
      expect(f.fetch).toHaveBeenCalledTimes(2);
      expect(cooling.skipped).toEqual([expect.objectContaining({ reason: "waiting", code })]);
      await refreshPrices(t.repos, f.port, { now: TUE_2115_ET });
      expect(f.calls("yahoo")).toHaveLength(2);
      expect(f.calls("cnbc")).toHaveLength(2);
    });
  }

  it("(e) goldprice not_available for XPT waits for the next local day at both metal providers", async () => {
    await metal("XPT");
    const f = fakePort({
      respond: (p) => result(p, [], [fail("XPT", "not_available"), fail("PL=F", "not_available")]),
    });
    // 10:00, 10:15 and 23:59 on the 22nd in Chicago; then 00:00 on the 23rd.
    await refreshPrices(t.repos, f.port, { now: new Date("2026-12-22T16:00:00Z") });
    expect(f.calls("goldprice")).toHaveLength(1);
    expect(f.calls("yahoo")).toHaveLength(1);
    for (const iso of ["2026-12-22T16:15:00Z", "2026-12-23T05:59:00Z"]) {
      const s = await refreshPrices(t.repos, f.port, { now: new Date(iso) });
      expect(f.fetch, iso).toHaveBeenCalledTimes(2);
      expect(s.skipped).toEqual([
        expect.objectContaining({ reason: "waiting", code: "not_available" }),
      ]);
    }
    await refreshPrices(t.repos, f.port, { now: new Date("2026-12-23T06:00:00Z") });
    expect(f.calls("goldprice")).toHaveLength(2);
  });

  it("(f) a lasting record from before the period start does not block", async () => {
    await stock("ABCD");
    const log = memoryAttemptLog([
      // Tuesday 19:59 ET: before Tuesday's close, the period start at 21:00 ET.
      { provider: "yahoo", symbol: "ABCD", code: "not_found", at: "2026-12-23T00:59:00.000Z" },
    ]);
    const f = fakePort({ log, respond: (p) => result(p, [quote("ABCD", "3")]) });
    const s = await refreshPrices(t.repos, f.port, { now: TUE_2100_ET });
    expect(f.calls("yahoo")).toHaveLength(1);
    expect(s.updated).toHaveLength(1);
    // A quote removes that provider's records.
    expect(await log.loadAttempts()).toEqual([]);
  });

  it("the same record at the period start blocks (boundary)", async () => {
    await stock("ABCD");
    const log = memoryAttemptLog([
      { provider: "yahoo", symbol: "ABCD", code: "not_found", at: "2026-12-23T01:00:00.000Z" },
      { provider: "cnbc", symbol: "ABCD", code: "not_found", at: "2026-12-23T01:00:00.000Z" },
    ]);
    const f = fakePort({ log, respond: (p) => result(p) });
    const s = await refreshPrices(t.repos, f.port, { now: TUE_2100_ET });
    expect(f.fetch).not.toHaveBeenCalled();
    expect(s.skipped).toEqual([expect.objectContaining({ reason: "waiting", code: "not_found" })]);
  });

  it("prunes records older than 8 days and keeps the newest 1,000", async () => {
    await stock("ABCD");
    const old: QuoteAttempt[] = [
      { provider: "tiingo", symbol: "OLDS", code: "not_found", at: "2026-12-14T01:59:00.000Z" },
    ];
    for (let i = 0; i < 1_005; i += 1) {
      old.push({
        provider: "goldprice",
        symbol: `S${i}`,
        code: "failed",
        at: new Date(Date.parse("2026-12-20T00:00:00Z") + i * 1000).toISOString(),
      });
    }
    const log = memoryAttemptLog(old);
    const f = fakePort({ log, respond: (p) => result(p, [quote("ABCD", "3")]) });
    await refreshPrices(t.repos, f.port, { now: TUE_2100_ET });
    expect(f.saveAttempts).toHaveBeenCalledTimes(1);
    const saved = await log.loadAttempts();
    expect(saved).toHaveLength(1_000);
    expect(saved.some((r) => r.symbol === "OLDS")).toBe(false);
    expect(saved.some((r) => r.symbol === "S1004")).toBe(true);
    expect(saved.some((r) => r.symbol === "S4")).toBe(false);
  });
});

// ------------------------------------------------------------------ AC5 freshness

function priceRow(over: Partial<Price>): Price {
  return {
    id: 1,
    commodity_id: 1,
    date: "2026-12-18",
    price: 1,
    source: "tiingo",
    fetched_at: null,
    dealer: null,
    ...over,
  };
}

describe("freshness", () => {
  // Tuesday 2026-12-22 12:00 ET: expected close Monday the 21st, weekday before it Friday the 18th.
  const NOON = new Date("2026-12-22T17:00:00Z");

  it("securities: live or manual, fresh from the weekday before the expected close", async () => {
    const s = await stock("ABCD");
    const live = priceRow({ date: "2026-12-18", fetched_at: "2026-12-19T01:30:00.000Z" });
    expect(priceFreshness(s, live, live.fetched_at, NOON)).toBe("fresh");
    expect(priceFreshness(s, { ...live, date: "2026-12-17" }, live.fetched_at, NOON)).toBe("stale");
    const manual = priceRow({ date: "2026-12-18", source: "manual" });
    expect(priceFreshness(s, manual, null, NOON)).toBe("fresh");
    expect(priceFreshness(s, { ...manual, date: "2026-12-17" }, null, NOON)).toBe("stale");
    expect(priceFreshness(s, null, null, NOON)).toBe("none");
    expect(priceFreshness({ ...s, quote_source: "none" }, manual, null, NOON)).toBe("off");
  });

  it("metals: live rows go stale after 60 minutes; manual ones after the local day", async () => {
    const g = await metal("XAU");
    const live = priceRow({ source: "goldprice", date: "2026-12-22" });
    const at = (minutes: number) => new Date(NOON.getTime() - minutes * 60_000).toISOString();
    expect(priceFreshness(g, live, at(60), NOON)).toBe("fresh");
    expect(priceFreshness(g, live, at(61), NOON)).toBe("stale");
    expect(priceFreshness(g, null, null, NOON)).toBe("none");
    expect(priceFreshness({ ...g, quote_source: "none" }, live, at(1), NOON)).toBe("off");
    // 21:00 on the 22nd in Chicago is already the 23rd in UTC: the local day is the 22nd.
    const evening = new Date("2026-12-23T03:00:00Z");
    const manual = priceRow({ source: "manual", date: "2026-12-22" });
    expect(priceFreshness(g, manual, at(600), evening)).toBe("fresh");
    expect(priceFreshness(g, { ...manual, date: "2026-12-21" }, null, evening)).toBe("stale");
  });

  it("freshnessFor reads the latest price and the newest live fetch", async () => {
    const g = await metal("XAU");
    expect(await freshnessFor(t.repos, g, "2026-12-22", NOON)).toEqual({
      state: "none",
      price: null,
    });
    const live = await t.repos.prices.upsert({
      commodity_id: g.id,
      date: "2026-12-22",
      price: 400_000_000,
      source: "goldprice",
      fetched_at: new Date(NOON.getTime() - 30 * 60_000).toISOString(),
    });
    expect(await freshnessFor(t.repos, g, "2026-12-22", NOON)).toEqual({
      state: "fresh",
      price: live,
    });
    expect(
      await freshnessFor(t.repos, g, "2026-12-22", new Date(NOON.getTime() + 31 * 60_000)),
    ).toMatchObject({ state: "stale" });
  });
});

describe("investments-polish: Yahoo futures symbols, spot creation, metal products", () => {
  it("D4: a gold spot on Yahoo is asked as GC=F and the quote is saved on it", async () => {
    const g = await metal("XAU", { quote_source: "yahoo" });
    const f = fakePort({ respond: answers({}, "2345.5") });
    const summary = await refreshPrices(t.repos, f.port, { now: TUE_2100_ET });
    expect(f.calls("yahoo")).toEqual([["yahoo", ["GC=F"]]]);
    expect(summary.updated).toEqual([
      expect.objectContaining({ commodityId: g.id, futures: true }),
    ]);
    expect((await t.repos.prices.listByCommodity(g.id))[0]).toMatchObject({ source: "yahoo" });
  });

  it("D4: the goldprice to Yahoo fallback also asks GC=F and records attempts under it", async () => {
    const g = await metal("XAU");
    const f = fakePort({
      respond: (p, symbols) =>
        p === "goldprice"
          ? result(p, [], [fail("XAU", "not_available")])
          : result(
              p,
              symbols.map((x) => quote(x, "2345.5")),
            ),
    });
    await refreshPrices(t.repos, f.port, { now: TUE_2100_ET });
    expect(f.calls("goldprice")).toEqual([["goldprice", ["XAU"]]]);
    expect(f.calls("yahoo")).toEqual([["yahoo", ["GC=F"]]]);
    expect((await t.repos.prices.listByCommodity(g.id)).map((r) => r.source)).toEqual(["yahoo"]);
    const log = await f.log.loadAttempts();
    expect(log).toEqual([expect.objectContaining({ provider: "goldprice", symbol: "XAU" })]);
  });

  it("D4: the four metals map to their futures symbols; a stock ticker XAU stays XAU", async () => {
    await metal("XAG", { quote_source: "yahoo" });
    await metal("XPT", { quote_source: "yahoo" });
    await metal("XPD", { quote_source: "yahoo" });
    await stock("XAU");
    const f = fakePort({ respond: answers({}, "10") });
    await refreshPrices(t.repos, f.port, { now: TUE_2100_ET });
    const asked = f.calls("yahoo").flatMap(([, symbols]) => symbols);
    expect([...asked].sort()).toEqual(["PA=F", "PL=F", "SI=F", "XAU"]);
  });

  it("D1: writable creates the four spots and quotes them; the default creates none", async () => {
    const quiet = fakePort({ respond: answers({}, "10") });
    await refreshPrices(t.repos, quiet.port, { now: TUE_2100_ET });
    expect(quiet.fetch).not.toHaveBeenCalled();
    expect(await t.repos.commodities.list()).toEqual([]);

    const f = fakePort({ respond: answers({}, "10") });
    const summary = await refreshPrices(t.repos, f.port, { now: TUE_2100_ET, writable: true });
    const spots = await t.repos.commodities.list();
    expect(spots.map((c) => c.symbol).sort()).toEqual(["XAG", "XAU", "XPD", "XPT"]);
    expect(f.calls("goldprice").flatMap(([, symbols]) => [...symbols].sort())).toEqual([
      "XAG",
      "XAU",
      "XPD",
      "XPT",
    ]);
    expect(summary.updated).toHaveLength(4);
  });

  it("F10: a refresh skips a metal product that already has a live source and writes no price", async () => {
    const made = await createMetalProduct(t.repos, {
      name: "Sample Silver Round",
      metal: "silver",
      form: "round",
      finenessPpm: 999_000,
      weightUnit: "troy_oz",
      fineWeight: 999_000,
    });
    // Simulate an older book: the source was set before the guard existed.
    await t.db.execute(
      "UPDATE commodities SET quote_source = 'yahoo', symbol = 'SMPL' WHERE id = ?",
      [made.commodity.id],
    );
    const f = fakePort({ respond: answers({}, "10") });
    const summary = await refreshPrices(t.repos, f.port, { now: TUE_2100_ET });
    expect(summary.skipped).toContainEqual({
      commodityId: made.commodity.id,
      reason: "metal_product",
    });
    // Only the silver spot (created with the product) is asked; never the product's SMPL.
    expect(f.fetch.mock.calls.flatMap(([, symbols]) => symbols)).toEqual(["XAG"]);
    expect(await t.repos.prices.listByCommodity(made.commodity.id)).toEqual([]);
  });

  it("F3: alphavantage price rows count as live for freshness", async () => {
    const g = await metal("XAU");
    const now = new Date("2026-12-22T17:00:00Z");
    const row = priceRow({
      source: "alphavantage",
      date: "2026-12-18",
      fetched_at: new Date(now.getTime() - 30 * 60_000).toISOString(),
    });
    expect(priceFreshness(g, row, row.fetched_at, now)).toBe("fresh");
    expect(priceFreshness(g, { ...row, source: "manual" }, null, now)).toBe("stale");
  });
});
