// TS side of the price-quotes IPC contract (the Rust side is
// src-tauri/src/price_quotes_ipc_tests.rs). Both read tests/fixtures/price-quotes-ipc.json, so a
// renamed command, argument, field or code fails here or there. Errors are matched on `code`
// only: the fixture's messages are not the Rust messages word for word.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fixture from "./fixtures/price-quotes-ipc.json";
import { refreshPrices, type QuoteAttempt, type QuoteProvider } from "../src/core";
import { openTestDb } from "./support/test-db";

const { invokeMock, backing, saves, storeFails } = vi.hoisted(() => ({
  invokeMock: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
  // Outlives module reloads, like settings.json on disk outlives an app restart.
  backing: new Map<string, unknown>(),
  saves: { count: 0 },
  // When on, writing settings.json fails (a full disk, a locked file).
  storeFails: { on: false },
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));
vi.mock("@tauri-apps/plugin-store", () => ({
  LazyStore: vi.fn(function LazyStoreMock() {
    return {
      get: async (key: string) => structuredClone(backing.get(key)),
      set: async (key: string, value: unknown) => {
        if (storeFails.on) throw new Error("Invented store write failure.");
        backing.set(key, structuredClone(value));
      },
      save: async () => {
        saves.count += 1;
      },
    };
  }),
}));

import {
  PriceQuotesError,
  loadAttempts,
  loadLivePrices,
  priceQuotesClearKey,
  priceQuotesFetch,
  priceQuotesKeyStatus,
  priceQuotesSetKey,
  priceQuotesUsage,
  resetKeyChangesForTests,
  saveAttempts,
  saveLivePrices,
  tauriPriceQuotes,
  toPriceQuotesError,
} from "../src/modules/investments/price-quotes";

const C = fixture.commands;

// Key changes are remembered per module by the clock, so pin it: an earlier test's key change
// then never hides a later test's records (RECORDS are dated after this time).
const PINNED_NOW = new Date("2026-12-22T12:00:00.000Z");

beforeEach(() => {
  resetKeyChangesForTests();
  invokeMock.mockReset();
  backing.clear();
  saves.count = 0;
  storeFails.on = false;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(PINNED_NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

/** The module as after an app restart: no key changes remembered. */
async function freshModule() {
  vi.resetModules();
  return import("../src/modules/investments/price-quotes");
}

function onlyCall() {
  expect(invokeMock).toHaveBeenCalledTimes(1);
  return invokeMock.mock.calls[0];
}

const RECORDS: QuoteAttempt[] = [
  { provider: "tiingo", symbol: "ABCD", code: "not_found", at: "2026-12-23T02:00:00.000Z" },
  { provider: "yahoo", symbol: "ABCD", code: "not_found", at: "2026-12-23T02:00:01.000Z" },
  { provider: "goldprice", symbol: "XPT", code: "not_available", at: "2026-12-22T16:00:00.000Z" },
  { provider: "tiingo", symbol: "WXYZ", code: "unauthorized", at: "2026-12-23T02:00:00.000Z" },
];

describe("price-quotes commands against the shared fixture", () => {
  it("price_quotes_key_status takes no arguments and returns the fixture", async () => {
    invokeMock.mockResolvedValue(C.price_quotes_key_status.result);
    expect(await priceQuotesKeyStatus()).toEqual(C.price_quotes_key_status.result);
    const [cmd, args] = onlyCall();
    expect(cmd).toBe("price_quotes_key_status");
    expect(args).toBeUndefined();
    expect(C.price_quotes_key_status.args).toBeNull();
  });

  it("price_quotes_set_key sends provider and key and stores nothing of the key", async () => {
    invokeMock.mockResolvedValue(C.price_quotes_set_key.result);
    const a = C.price_quotes_set_key.args;
    await expect(priceQuotesSetKey(a.provider as QuoteProvider, a.key)).resolves.toBeUndefined();
    expect(onlyCall()).toEqual(["price_quotes_set_key", a]);
    expect(JSON.stringify([...backing.entries()])).not.toContain(a.key);
  });

  it("price_quotes_clear_key sends the provider", async () => {
    invokeMock.mockResolvedValue(C.price_quotes_clear_key.result);
    await priceQuotesClearKey(C.price_quotes_clear_key.args.provider as QuoteProvider);
    expect(onlyCall()).toEqual(["price_quotes_clear_key", C.price_quotes_clear_key.args]);
  });

  it("price_quotes_fetch sends provider and symbols and returns the fixture result", async () => {
    invokeMock.mockResolvedValue(C.price_quotes_fetch.result);
    const a = C.price_quotes_fetch.args;
    const out = await priceQuotesFetch(a.provider as QuoteProvider, a.symbols);
    expect(out).toEqual(C.price_quotes_fetch.result);
    expect(onlyCall()).toEqual(["price_quotes_fetch", a]);
    expect(typeof out.quotes[0].price).toBe("string");
  });

  it("Yahoo and CNBC fetch results round-trip through the TS mapping unchanged", async () => {
    const F = fixture.fetchResults;
    for (const [provider, symbols] of [
      ["yahoo", ["ABCD", "GC=F", "WXYZ"]],
      ["cnbc", ["EFGH", "QRST", "WXYZ"]],
    ] as const) {
      invokeMock.mockReset();
      invokeMock.mockResolvedValue(F[provider]);
      const out = await priceQuotesFetch(provider, [...symbols]);
      expect(out).toEqual(F[provider]);
      expect(onlyCall()).toEqual(["price_quotes_fetch", { provider, symbols }]);
      expect(out.provider).toBe(provider);
      // Prices stay decimal strings; nothing is turned into a float on the way.
      expect(out.quotes.every((x) => typeof x.price === "string")).toBe(true);
    }
    // Yahoo carries a metal future by its futures symbol; CNBC reports a not_found failure.
    expect(F.yahoo.quotes.find((x) => x.symbol === "GC=F")?.price).toBe("4100.5");
    expect(F.cnbc.failures.find((f) => f.symbol === "WXYZ")?.code).toBe("not_found");
    expect(F.yahoo.failures.map((f) => f.code)).toEqual(["not_found"]);
  });

  it("price_quotes_usage takes no arguments and returns the fixture", async () => {
    invokeMock.mockResolvedValue(C.price_quotes_usage.result);
    const out = await priceQuotesUsage();
    expect(out).toEqual(C.price_quotes_usage.result);
    expect(out.providers.map((p) => p.provider)).toEqual(["yahoo", "cnbc", "tiingo", "goldprice"]);
    const [cmd, args] = onlyCall();
    expect(cmd).toBe("price_quotes_usage");
    expect(args).toBeUndefined();
  });

  it("tauriPriceQuotes runs on the same commands", async () => {
    invokeMock.mockResolvedValue(C.price_quotes_key_status.result);
    expect(await tauriPriceQuotes.keyStatus()).toEqual(C.price_quotes_key_status.result);
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(C.price_quotes_fetch.result);
    await tauriPriceQuotes.fetch("tiingo", ["ABCD", "WXYZ"]);
    expect(onlyCall()).toEqual(["price_quotes_fetch", C.price_quotes_fetch.args]);
    await tauriPriceQuotes.saveAttempts(RECORDS);
    expect(await tauriPriceQuotes.loadAttempts()).toEqual(RECORDS);
  });
});

describe("command errors", () => {
  it("every fixture code maps to a PriceQuotesError with that code", async () => {
    expect(fixture.errors.length).toBe(10);
    for (const e of fixture.errors) {
      const mapped = toPriceQuotesError(e);
      expect(mapped).toBeInstanceOf(PriceQuotesError);
      expect(mapped.code).toBe(e.code);
      expect(mapped.retryAfterSecs).toBeNull();
      invokeMock.mockReset();
      invokeMock.mockRejectedValue(e);
      await expect(priceQuotesFetch("tiingo", ["ABCD"])).rejects.toMatchObject({ code: e.code });
    }
    const wait = toPriceQuotesError(fixture.budgetWithWait);
    expect(wait.code).toBe("budget_exhausted");
    expect(wait.retryAfterSecs).toBe(1800);
  });

  it("an unknown code or a non-object rejection becomes failed", () => {
    expect(toPriceQuotesError({ code: "brand_new", message: "x", retryAfterSecs: null }).code).toBe(
      "failed",
    );
    expect(toPriceQuotesError("boom").code).toBe("failed");
    expect(toPriceQuotesError(null).code).toBe("failed");
  });

  it("a failed set or clear keeps the attempt records", async () => {
    await saveAttempts(RECORDS);
    invokeMock.mockRejectedValue(fixture.errors.find((e) => e.code === "no_password_store"));
    await expect(priceQuotesSetKey("tiingo", "fixture-tiingo-key-0002")).rejects.toMatchObject({
      code: "no_password_store",
    });
    await expect(priceQuotesClearKey("tiingo")).rejects.toMatchObject({
      code: "no_password_store",
    });
    expect(await loadAttempts()).toEqual(RECORDS);
  });
});

describe("livePrices setting", () => {
  it("is off with no stored value or a malformed one", async () => {
    expect(await loadLivePrices()).toEqual({ enabled: false });
    for (const bad of [null, 5, "on", { enabled: "yes" }, []]) {
      backing.set("livePrices", bad);
      expect(await loadLivePrices(), JSON.stringify(bad)).toEqual({ enabled: false });
    }
  });

  it("saves and reads back, leaving other keys alone", async () => {
    backing.set("outlook", { clientId: "fixture-client" });
    await saveLivePrices({ enabled: true });
    expect(await loadLivePrices()).toEqual({ enabled: true });
    expect(backing.get("livePrices")).toEqual({ enabled: true });
    expect(backing.get("outlook")).toEqual({ clientId: "fixture-client" });
    expect(saves.count).toBe(1);
  });
});

describe("attempt record in settings.json", () => {
  it("survives a restart (fresh module, same settings.json)", async () => {
    await saveAttempts(RECORDS);
    expect(backing.get("livePricesAttempts")).toEqual({ version: 1, records: RECORDS });
    expect(saves.count).toBe(1);
    vi.resetModules();
    const fresh = await import("../src/modules/investments/price-quotes");
    expect(await fresh.loadAttempts()).toEqual(RECORDS);
  });

  it("reads missing, malformed, wrong-version or partly invalid data as valid records only", async () => {
    expect(await loadAttempts()).toEqual([]);
    for (const bad of [null, "x", [], { records: RECORDS }, { version: 2, records: RECORDS }]) {
      backing.set("livePricesAttempts", bad);
      expect(await loadAttempts(), JSON.stringify(bad)).toEqual([]);
    }
    backing.set("livePricesAttempts", {
      version: 1,
      records: [
        RECORDS[0],
        { provider: "finnhub", symbol: "ABCD", code: "not_found", at: RECORDS[0].at },
        { provider: "tiingo", symbol: "", code: "not_found", at: RECORDS[0].at },
        { provider: "tiingo", symbol: "ABCD", code: "not_found", at: "yesterday" },
        { provider: "tiingo", symbol: "ABCD", at: RECORDS[0].at },
        7,
      ],
    });
    expect(await loadAttempts()).toEqual([RECORDS[0]]);
  });

  it("setting or clearing a key removes only that provider's records", async () => {
    backing.set("livePrices", { enabled: true });
    backing.set("outlook", { clientId: "fixture-client" });
    await saveAttempts(RECORDS);
    invokeMock.mockResolvedValue(null);
    await priceQuotesSetKey("tiingo", "fixture-tiingo-key-0001");
    expect(await loadAttempts()).toEqual([RECORDS[1], RECORDS[2]]);
    expect(backing.get("livePrices")).toEqual({ enabled: true });
    expect(backing.get("outlook")).toEqual({ clientId: "fixture-client" });

    await saveAttempts(RECORDS);
    await priceQuotesClearKey("tiingo");
    expect(await loadAttempts()).toEqual([RECORDS[1], RECORDS[2]]);
    expect(backing.get("livePrices")).toEqual({ enabled: true });
  });
});

describe("key changes and the attempt record", () => {
  it("saving unchanged records does not write settings.json again", async () => {
    await saveAttempts(RECORDS);
    await saveAttempts(structuredClone(RECORDS));
    expect(saves.count).toBe(1);
    await saveAttempts([RECORDS[0]]);
    expect(saves.count).toBe(2);
  });

  it("a key saved while the records cannot be written still resolves, and old records stop counting", async () => {
    vi.setSystemTime(new Date("2026-12-23T03:00:00.000Z"));
    const m = await freshModule();
    await m.saveAttempts(RECORDS);
    invokeMock.mockResolvedValue(null);
    storeFails.on = true;
    await expect(m.priceQuotesSetKey("tiingo", "fixture-tiingo-key-0004")).resolves.toBeUndefined();
    expect(invokeMock).toHaveBeenCalledWith("price_quotes_set_key", {
      provider: "tiingo",
      key: "fixture-tiingo-key-0004",
    });
    expect((backing.get("livePricesAttempts") as { records: unknown[] }).records).toHaveLength(4);
    expect(await m.loadAttempts()).toEqual([RECORDS[1], RECORDS[2]]);
  });

  // AC4b: a refresh loads the records once and saves them once at the end. A key set while its
  // fetch is slow must not have the refresh write the old provider's records back.
  it("a key set during a slow refresh is not undone by the refresh's final save", async () => {
    const T0 = new Date("2026-12-23T02:00:00.000Z"); // Tue 21:00 ET, after the close
    vi.setSystemTime(T0);
    const m = await freshModule();
    const t = openTestDb();
    try {
      for (const symbol of ["ABCD", "WXYZ"]) {
        await t.repos.commodities.create({
          kind: "stock",
          name: `${symbol} Invented Corp`,
          symbol,
          quote_source: "tiingo",
        });
      }
      // ABCD failed with the old key earlier this evening: it waits for the next close.
      const old: QuoteAttempt = {
        provider: "tiingo",
        symbol: "ABCD",
        code: "unauthorized",
        at: "2026-12-23T01:30:00.000Z",
      };
      // Yahoo Finance and CNBC failed for it too, so only Tiingo can take it after a new key.
      const others: QuoteAttempt[] = (["yahoo", "cnbc"] as const).map((provider) => ({
        ...old,
        provider,
      }));
      await m.saveAttempts([old, ...others]);

      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let started!: () => void;
      const fetchStarted = new Promise<void>((r) => (started = r));
      const fetched: string[][] = [];
      invokeMock.mockImplementation(async (cmd, args) => {
        if (cmd === "price_quotes_key_status") {
          return {
            storeAvailable: true,
            keys: { tiingo: true, goldprice: false },
          };
        }
        if (cmd === "price_quotes_set_key") return null;
        if (cmd === "price_quotes_fetch") {
          const symbols = (args as { symbols: string[] }).symbols;
          fetched.push(symbols);
          if (fetched.length === 1) {
            started();
            await gate;
          }
          return {
            provider: "tiingo",
            quotes: symbols.map((symbol) => ({
              symbol,
              price: "12.34",
              date: "2026-12-22",
              asOf: null,
            })),
            failures: [],
            usage: { provider: "tiingo", keyed: true, windows: [], blockedUntil: null },
          };
        }
        throw new Error(`unexpected command ${cmd}`);
      });

      const first = refreshPrices(t.repos, m.tauriPriceQuotes, { now: new Date() });
      await fetchStarted;
      expect(fetched).toEqual([["WXYZ"]]);
      vi.setSystemTime(new Date(T0.getTime() + 60_000));
      await m.priceQuotesSetKey("tiingo", "fixture-tiingo-key-0003");
      expect(await m.loadAttempts()).toEqual(others);
      release();
      await first;

      const stored = backing.get("livePricesAttempts") as { records: QuoteAttempt[] };
      expect(stored.records).not.toContainEqual(old);
      expect(await m.loadAttempts()).toEqual(others);

      vi.setSystemTime(new Date(T0.getTime() + 5 * 60_000));
      const next = await refreshPrices(t.repos, m.tauriPriceQuotes, { now: new Date() });
      expect(fetched).toEqual([["WXYZ"], ["ABCD"]]);
      expect(next.skipped).not.toContainEqual(expect.objectContaining({ code: "unauthorized" }));
    } finally {
      t.close();
    }
  });
});

it("fixture failure codes are the per-symbol codes the core knows", () => {
  expect(fixture.failures.map((f) => f.code).sort()).toEqual(
    ["bad_response", "budget_exhausted", "no_price", "not_available", "not_found"].sort(),
  );
});
