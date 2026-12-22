// TS side of the price-quotes IPC contract (the Rust side is
// src-tauri/src/price_quotes_ipc_tests.rs). Both read tests/fixtures/price-quotes-ipc.json, so a
// renamed command, argument, field or code fails here or there. Errors are matched on `code`
// only: the fixture's messages are not the Rust messages word for word.
import { beforeEach, describe, expect, it, vi } from "vitest";
import fixture from "./fixtures/price-quotes-ipc.json";
import type { QuoteAttempt, QuoteProvider } from "../src/core";

const { invokeMock, backing, saves } = vi.hoisted(() => ({
  invokeMock: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
  // Outlives module reloads, like settings.json on disk outlives an app restart.
  backing: new Map<string, unknown>(),
  saves: { count: 0 },
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));
vi.mock("@tauri-apps/plugin-store", () => ({
  LazyStore: vi.fn(function LazyStoreMock() {
    return {
      get: async (key: string) => structuredClone(backing.get(key)),
      set: async (key: string, value: unknown) => {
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
  saveAttempts,
  saveLivePrices,
  tauriPriceQuotes,
  toPriceQuotesError,
} from "../src/price-quotes";

const C = fixture.commands;

beforeEach(() => {
  invokeMock.mockReset();
  backing.clear();
  saves.count = 0;
});

function onlyCall() {
  expect(invokeMock).toHaveBeenCalledTimes(1);
  return invokeMock.mock.calls[0];
}

const RECORDS: QuoteAttempt[] = [
  { provider: "tiingo", symbol: "ABCD", code: "not_found", at: "2026-12-23T02:00:00.000Z" },
  { provider: "alphavantage", symbol: "ABCD", code: "not_found", at: "2026-12-23T02:00:01.000Z" },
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

  it("price_quotes_usage takes no arguments and returns the fixture", async () => {
    invokeMock.mockResolvedValue(C.price_quotes_usage.result);
    const out = await priceQuotesUsage();
    expect(out).toEqual(C.price_quotes_usage.result);
    expect(out.providers.map((p) => p.provider)).toEqual(["tiingo", "goldprice", "alphavantage"]);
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
    const fresh = await import("../src/price-quotes");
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

it("fixture failure codes are the per-symbol codes the core knows", () => {
  expect(fixture.failures.map((f) => f.code).sort()).toEqual(
    ["bad_response", "budget_exhausted", "no_price", "not_available", "not_found"].sort(),
  );
});
