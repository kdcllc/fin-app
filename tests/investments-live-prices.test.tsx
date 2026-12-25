// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  addHolding,
  createBrokerageAccount,
  recordBuy,
  type Commodity,
  type LedgerAccount,
  type PriceSource,
} from "../src/core";
import { BookReadOnlyContext } from "../src/book-access";
import { resetKeyChangesForTests } from "../src/modules/investments/price-quotes";
import { InvestmentsSettingsCard } from "../src/modules/investments/InvestmentsSettingsCard";
import { PortfolioCard } from "../src/modules/investments/PortfolioCard";
import { PortfolioPage } from "../src/modules/investments/PortfolioPage";
import { SecuritiesPage } from "../src/modules/investments/SecuritiesPage";
import { openTestDb, type TestDb } from "./support/test-db";

// Invented brokerage, tickers, prices and keys only (CLAUDE.md rule 6). No network: the Tauri
// invoke and the settings store are mocked; the real bridge (src/modules/investments/price-quotes.ts) runs on them.

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

const h = vi.hoisted(() => ({
  invoke: vi.fn<Invoke>(),
  store: new Map<string, unknown>(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("@tauri-apps/plugin-store", () => ({
  LazyStore: vi.fn(function LazyStoreMock() {
    return {
      get: async (k: string) => structuredClone(h.store.get(k)),
      set: async (k: string, v: unknown) => {
        h.store.set(k, structuredClone(v));
      },
      save: async () => undefined,
    };
  }),
}));

const SH = 1_000_000;
/** A price source id an older version wrote; it has no label, so the raw id shows. */
const OLD_SOURCE = ["alpha", "vantage"].join("") as PriceSource;
const KEY = "fixture-tiingo-key-0001";
const AUTO_REFRESH_MS = 15 * 60_000;
/** Friday 2026-12-18, 22:00 in New York: after that day's close. */
const AFTER_CLOSE = new Date("2026-12-19T03:00:00Z");

let t: TestDb;

beforeEach(() => {
  resetKeyChangesForTests();
  t = openTestDb();
  h.store.clear();
  h.invoke.mockReset();
  h.invoke.mockImplementation(async () => null);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  t.close();
});

function calls(cmd: string) {
  return h.invoke.mock.calls.filter(([c]) => c === cmd);
}

function liveOn() {
  h.store.set("livePrices", { enabled: true });
}

function usageRow(provider: string, windows: unknown[], blockedUntil: string | null = null) {
  return { provider, keyed: provider === "tiingo", windows, blockedUntil };
}

const USAGE = {
  providers: [
    usageRow("yahoo", [{ label: "hour", limit: 60, used: 5, resetsAt: "2026-12-19T04:00:00Z" }]),
    usageRow(
      "cnbc",
      [{ label: "day", limit: 300, used: 300, resetsAt: "2026-12-20T03:00:00Z" }],
      "2026-12-19T09:30:00Z",
    ),
    usageRow("tiingo", [
      { label: "hour", limit: 50, used: 3, resetsAt: "2026-12-19T04:00:00Z" },
      { label: "day", limit: 1000, used: 7, resetsAt: "2026-12-20T03:00:00Z" },
      { label: "symbols this month", limit: 500, used: 4, resetsAt: "2027-01-01T00:00:00Z" },
    ]),
    usageRow("goldprice", [
      { label: "minute", limit: 10, used: 1, resetsAt: "2026-12-19T03:01:00Z" },
      { label: "hour", limit: 100, used: 2, resetsAt: "2026-12-19T04:00:00Z" },
    ]),
  ],
};

function localDateTime(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// ------------------------------------------------------------------ Settings

describe("Settings → Investments → Live prices", () => {
  /** Key status kept by the mock, changed by set/clear like the Rust side. */
  function keyStore(storeAvailable = true) {
    const keys = { tiingo: false, goldprice: false };
    h.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === "price_quotes_key_status") return { storeAvailable, keys: { ...keys } };
      if (cmd === "price_quotes_usage") return structuredClone(USAGE);
      if (cmd === "price_quotes_set_key") {
        keys[args?.provider as keyof typeof keys] = true;
        return null;
      }
      if (cmd === "price_quotes_clear_key") {
        keys[args?.provider as keyof typeof keys] = false;
        return null;
      }
      return null;
    });
    return keys;
  }

  async function renderCard() {
    await createBrokerageAccount(t.repos, { name: "Sample Brokerage", kind: "brokerage" });
    render(<InvestmentsSettingsCard repos={t.repos} onOpenPage={vi.fn()} />);
    return screen.findByRole("switch", { name: "Get live prices on this computer" });
  }

  function providerRow(provider: string): HTMLElement {
    const row = document.querySelector(`[data-provider="${provider}"]`);
    if (row === null) throw new Error(`no ${provider} row`);
    return row as HTMLElement;
  }

  it("is hidden without a brokerage", async () => {
    keyStore();
    render(<InvestmentsSettingsCard repos={t.repos} onOpenPage={vi.fn()} />);
    await screen.findByText("Investments are off until you add a brokerage account.");
    expect(screen.queryByRole("switch")).toBeNull();
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it("switch starts off, persists on and off, and usage is read only while on", async () => {
    keyStore();
    const user = userEvent.setup();
    const sw = (await renderCard()) as HTMLInputElement;
    await waitFor(() => expect(sw.disabled).toBe(false));
    expect(sw.checked).toBe(false);
    expect(screen.getByText(/The default sources need no key\./)).toBeTruthy();
    expect(screen.getByText(/typing a price still works/)).toBeTruthy();
    await waitFor(() => expect(calls("price_quotes_key_status")).toHaveLength(1));
    expect(calls("price_quotes_usage")).toHaveLength(0);
    expect(screen.queryByRole("list", { name: "Free-tier usage" })).toBeNull();

    await user.click(sw);
    await waitFor(() => expect(h.store.get("livePrices")).toEqual({ enabled: true }));
    expect(sw.checked).toBe(true);
    const usage = await screen.findByRole("list", { name: "Free-tier usage" });
    const items = within(usage)
      .getAllByRole("listitem")
      .map((li) => li.textContent);
    expect(items).toEqual([
      "Yahoo Finance: used 5 of 60 this hour",
      `CNBC: used 300 of 300 this day. Paused until ${localDateTime("2026-12-19T09:30:00Z")}`,
      "Tiingo: used 3 of 50 this hour, used 7 of 1000 this day, used 4 of 500 symbols this month",
      "goldprice.dev: used 1 of 10 this minute, used 2 of 100 this hour",
    ]);

    await user.click(sw);
    await waitFor(() => expect(h.store.get("livePrices")).toEqual({ enabled: false }));
    cleanup();

    // A new card reads the saved value back.
    render(<InvestmentsSettingsCard repos={t.repos} onOpenPage={vi.fn()} />);
    const again = (await screen.findByRole("switch")) as HTMLInputElement;
    await waitFor(() => expect(again.disabled).toBe(false));
    expect(again.checked).toBe(false);
  });

  it("saves a key from the password field, clears the input, never shows or logs it", async () => {
    keyStore();
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
      vi.spyOn(console, m),
    );
    const user = userEvent.setup();
    await renderCard();
    await waitFor(() => expect(providerRow("tiingo").textContent).toContain("No key"));
    expect(providerRow("tiingo").textContent).toContain(
      "Tiingo (optional — used after Yahoo Finance and CNBC)",
    );
    expect(providerRow("goldprice").textContent).toContain(
      "goldprice.dev (optional — raises the free limit)",
    );

    const input = screen.getByLabelText("Tiingo key") as HTMLInputElement;
    expect(input.type).toBe("password");
    const save = screen.getByRole("button", { name: "Save key for Tiingo" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(within(providerRow("tiingo")).queryByRole("button", { name: /Clear/ })).toBeNull();

    await user.type(input, KEY);
    expect(save.disabled).toBe(false);
    await user.click(save);

    await waitFor(() => expect(providerRow("tiingo").textContent).toContain("Key saved"));
    expect(calls("price_quotes_set_key")).toEqual([
      ["price_quotes_set_key", { provider: "tiingo", key: KEY }],
    ]);
    expect(input.value).toBe("");
    expect(save.disabled).toBe(true);
    expect(calls("price_quotes_key_status").length).toBeGreaterThanOrEqual(2);
    expect(document.body.textContent).not.toContain(KEY);
    for (const spy of spies) {
      for (const args of spy.mock.calls) expect(JSON.stringify(args)).not.toContain(KEY);
    }

    await user.click(screen.getByRole("button", { name: "Clear key for Tiingo" }));
    await waitFor(() => expect(providerRow("tiingo").textContent).toContain("No key"));
    expect(calls("price_quotes_clear_key")).toEqual([
      ["price_quotes_clear_key", { provider: "tiingo" }],
    ]);
    expect(screen.queryByRole("button", { name: "Clear key for Tiingo" })).toBeNull();
  });

  it("turns on with no key, shows no key prompt, only Tiingo and goldprice.dev key rows and four usage rows", async () => {
    keyStore();
    const user = userEvent.setup();
    const sw = (await renderCard()) as HTMLInputElement;
    await waitFor(() => expect(sw.disabled).toBe(false));
    await user.click(sw);
    await waitFor(() => expect(h.store.get("livePrices")).toEqual({ enabled: true }));
    const usage = await screen.findByRole("list", { name: "Free-tier usage" });
    expect(within(usage).getAllByRole("listitem")).toHaveLength(4);
    expect(
      within(usage)
        .getAllByRole("listitem")
        .map((li) => li.querySelector("strong")?.textContent),
    ).toEqual(["Yahoo Finance", "CNBC", "Tiingo", "goldprice.dev"]);
    await waitFor(() => expect(document.querySelectorAll("[data-provider]")).toHaveLength(2));
    expect(
      Array.from(document.querySelectorAll("[data-provider]")).map((e) =>
        e.getAttribute("data-provider"),
      ),
    ).toEqual(["tiingo", "goldprice"]);
    expect(screen.queryByText(/Vantage/)).toBeNull();
    expect(screen.queryByText(/add a key|No key is saved/i)).toBeNull();
  });

  it("shows the rule from an invalid_input error", async () => {
    keyStore();
    h.invoke.mockImplementation(async (cmd) => {
      if (cmd === "price_quotes_key_status") {
        return {
          storeAvailable: true,
          keys: { tiingo: false, goldprice: false },
        };
      }
      if (cmd === "price_quotes_set_key") {
        throw {
          code: "invalid_input",
          message: "A key is 8 to 128 visible characters with no spaces.",
          retryAfterSecs: null,
        };
      }
      return null;
    });
    const user = userEvent.setup();
    await renderCard();
    const input = await screen.findByLabelText("Tiingo key");
    await user.type(input, "short");
    await user.click(screen.getByRole("button", { name: "Save key for Tiingo" }));
    expect(
      await screen.findByText("A key is 8 to 128 visible characters with no spaces."),
    ).toBeTruthy();
    expect(providerRow("tiingo").textContent).toContain("No key");
  });

  it("with no password store, disables every key and says prices still work", async () => {
    keyStore(false);
    await renderCard();
    expect(
      await screen.findByText(
        "This computer has no password store, so keys can't be saved. Prices still work without a key.",
      ),
    ).toBeTruthy();
    for (const label of ["Tiingo key", "goldprice.dev key"]) {
      expect((screen.getByLabelText(label) as HTMLInputElement).disabled).toBe(true);
    }
    for (const name of ["Save key for Tiingo", "Save key for goldprice.dev"]) {
      expect((screen.getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(true);
    }
  });
});

// ------------------------------------------------------------------ Securities and prices

describe("Securities and prices with live prices", () => {
  async function renderPage(): Promise<HTMLElement> {
    render(
      <SecuritiesPage
        repos={t.repos}
        params={null}
        onOpenPage={vi.fn()}
        onModuleChanged={vi.fn()}
      />,
    );
    const heading = await screen.findByRole("heading", { name: "Securities and prices" });
    return heading.closest("section") as HTMLElement;
  }

  const addLive = () => screen.getAllByLabelText(/^Live price/)[0] as HTMLSelectElement;
  const addQuote = () => screen.getAllByLabelText(/^Quote symbol/)[0] as HTMLElement;
  const optionLabels = (el: HTMLElement) =>
    Array.from((el as HTMLSelectElement).options).map((o) => o.textContent);

  it("adds a stock with Yahoo Finance and the upper-cased quote symbol", async () => {
    liveOn();
    const user = userEvent.setup();
    const root = await renderPage();
    await waitFor(() => expect(addLive().value).toBe("yahoo"));
    expect(optionLabels(addLive())).toEqual(["Off", "Yahoo Finance", "CNBC", "Tiingo"]);
    await user.type(within(root).getByLabelText(/^Symbol/), "abcd");
    expect((addQuote() as HTMLInputElement).value).toBe("abcd");
    await user.clear(addQuote());
    await user.type(addQuote(), "abcd.x");
    await user.type(within(root).getByLabelText(/^Name/), "Alpha Bravo Corp");
    await user.click(screen.getByRole("button", { name: "Add security" }));
    await screen.findByText("Added ABCD.");

    const [row] = await t.repos.commodities.list({ includeArchived: true });
    expect(row.quote_source).toBe("yahoo");
    expect(row.quote_symbol).toBe("ABCD.X");
    expect(await screen.findByText("Live: Yahoo Finance close")).toBeTruthy();
  });

  it("offers a metal goldprice.dev, Yahoo Finance (futures) or Off, and Yahoo Finance accepts XPT", async () => {
    liveOn();
    const user = userEvent.setup();
    const root = await renderPage();
    await waitFor(() => expect(addLive().value).toBe("yahoo"));
    await user.selectOptions(within(root).getByLabelText(/^Kind/), "metal");
    expect(addLive().value).toBe("goldprice");
    expect(optionLabels(addLive())).toEqual(["Off", "goldprice.dev", "Yahoo Finance, futures"]);
    expect(optionLabels(addQuote())).toEqual([
      "XAU gold",
      "XAG silver",
      "XPT platinum",
      "XPD palladium",
    ]);
    const add = screen.getByRole("button", { name: "Add security" }) as HTMLButtonElement;

    await user.selectOptions(addLive(), "yahoo");
    await user.selectOptions(addQuote(), "XPT");
    await user.type(within(root).getByLabelText(/^Name/), "Platinum bar");
    expect(add.disabled).toBe(false);
    await user.click(add);
    await screen.findByText("Added Platinum bar.");
    const [row] = await t.repos.commodities.list({ includeArchived: true });
    expect([row.kind, row.quote_source, row.quote_symbol]).toEqual(["metal", "yahoo", "XPT"]);
  });

  it("shows Yahoo Finance futures and the (futures) price label for a metal priced by Yahoo", async () => {
    liveOn();
    const g = await t.repos.commodities.create({
      kind: "metal",
      name: "Gold coin",
      symbol: "XAU",
      quote_source: "yahoo",
    });
    await t.repos.prices.upsert({
      commodity_id: g.id,
      date: "2020-01-02",
      price: 2_000_000_000,
      source: "yahoo",
      fetched_at: "2020-01-02T10:00:00.000Z",
    });
    await t.repos.prices.upsert({
      commodity_id: g.id,
      date: "2020-01-01",
      price: 1_990_000_000,
      source: OLD_SOURCE,
      fetched_at: "2020-01-01T10:00:00.000Z",
    });
    const user = userEvent.setup();
    const root = await renderPage();
    await user.click(await within(root).findByRole("button", { name: "XAU" }));
    expect(await screen.findByText("Live: Yahoo Finance futures")).toBeTruthy();
    const history = await screen.findByRole("table", { name: "Price history" });
    await waitFor(() => expect(within(history).getAllByRole("row")).toHaveLength(3));
    const sources = within(history)
      .getAllByRole("row")
      .slice(1)
      .map((r) => within(r).getAllByRole("cell")[2].textContent);
    // A row from a source this version no longer has shows its raw id.
    expect(sources).toEqual([OLD_SOURCE, "Yahoo Finance, futures"]);
  });

  it("defaults to Off while live prices are off", async () => {
    const root = await renderPage();
    await waitFor(() => expect(within(root).getAllByLabelText(/^Live price/)).toHaveLength(1));
    expect(addLive().value).toBe("none");
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it("stores no quote symbol for a metal added with Live price Off", async () => {
    const user = userEvent.setup();
    const root = await renderPage();
    await user.selectOptions(within(root).getByLabelText(/^Kind/), "metal");
    expect(addLive().value).toBe("none");
    await user.type(within(root).getByLabelText(/^Name/), "Gold coin");
    await user.click(screen.getByRole("button", { name: "Add security" }));
    await screen.findByText("Added Gold coin.");
    const [row] = await t.repos.commodities.list({ includeArchived: true });
    expect([row.kind, row.quote_source, row.quote_symbol]).toEqual(["metal", "none", null]);
  });

  it("shows price status, Stale, source labels and the Fetched column; manual prices still save", async () => {
    liveOn();
    const user = userEvent.setup();
    const c = await t.repos.commodities.create({
      kind: "stock",
      name: "Whiskey Yankee Corp",
      symbol: "WXYZ",
      quote_source: "tiingo",
    });
    const fetchedAt = "2020-01-03T01:30:00.000Z";
    await t.repos.prices.upsert({
      commodity_id: c.id,
      date: "2020-01-02",
      price: 42_500_000,
      source: "tiingo",
      fetched_at: fetchedAt,
    });
    const root = await renderPage();
    await user.click(await within(root).findByRole("button", { name: "WXYZ" }));
    expect(await screen.findByText("Live: Tiingo close")).toBeTruthy();
    expect(
      screen.getByText("Manual prices always win over live prices for the same date."),
    ).toBeTruthy();
    const status = screen.getByText("Live: Tiingo close");
    await waitFor(() => expect(status.textContent).toBe("Live: Tiingo closeStale"));

    await user.clear(within(root).getByLabelText(/^Price date/));
    await user.type(within(root).getByLabelText(/^Price date/), "2020-01-06");
    await user.type(within(root).getByLabelText(/^Price \*/), "43.25");
    await user.click(screen.getByRole("button", { name: "Save price" }));
    await screen.findByText("Price saved for 2020-01-06.");

    const history = screen.getByRole("table", { name: "Price history" });
    expect(
      within(history)
        .getAllByRole("columnheader")
        .map((th) => th.textContent),
    ).toEqual(["Date", "Price", "Source", "Fetched"]);
    await waitFor(() => expect(within(history).getAllByRole("row")).toHaveLength(3));
    const cells = within(history)
      .getAllByRole("row")
      .slice(1)
      .map((r) =>
        within(r)
          .getAllByRole("cell")
          .map((td) => td.textContent),
      );
    expect(cells).toEqual([
      ["2020-01-02", "42.50", "Tiingo", localDateTime(fetchedAt)],
      ["2020-01-06", "43.25", "Manual", ""],
    ]);
  });

  it("shows the metal status line", async () => {
    liveOn();
    await t.repos.commodities.create({
      kind: "metal",
      name: "Gold coin",
      symbol: "XAU",
      quote_source: "goldprice",
    });
    const user = userEvent.setup();
    const root = await renderPage();
    await user.click(await within(root).findByRole("button", { name: "XAU" }));
    expect(await screen.findByText("Live: goldprice.dev spot (15 min delayed)")).toBeTruthy();
  });
});

// ------------------------------------------------------------------ Portfolio

describe("Portfolio with live prices", () => {
  interface Book {
    abcd: Commodity;
    wxyz: Commodity;
    holdings: LedgerAccount[];
  }

  /** ABCD (10 shares, no price) and WXYZ (5 shares, manual price 2026-12-01), both Yahoo Finance. */
  async function book(): Promise<Book> {
    const b = await createBrokerageAccount(t.repos, {
      name: "Sample Brokerage",
      kind: "brokerage",
    });
    const abcd = await t.repos.commodities.create({
      kind: "stock",
      name: "Alpha Bravo Corp",
      symbol: "ABCD",
      quote_source: "yahoo",
    });
    const wxyz = await t.repos.commodities.create({
      kind: "stock",
      name: "Whiskey Yankee Corp",
      symbol: "WXYZ",
      quote_source: "yahoo",
    });
    const holdings: LedgerAccount[] = [];
    for (const [c, qty, cost] of [
      [abcd, 10, 100_000],
      [wxyz, 5, 25_000],
    ] as const) {
      const holding = await addHolding(t.repos, b.account.id, c.id);
      await recordBuy(t.repos, {
        holdingAccountId: holding.id,
        date: "2026-12-01",
        quantity: qty * SH,
        costCents: cost,
      });
      holdings.push(holding);
    }
    await t.repos.prices.upsert({
      commodity_id: wxyz.id,
      date: "2026-12-01",
      price: 51_000_000,
      source: "manual",
    });
    return { abcd, wxyz, holdings };
  }

  function quotesPort(keys = { tiingo: false, goldprice: false }) {
    h.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === "price_quotes_key_status") return { storeAvailable: true, keys };
      if (cmd === "price_quotes_fetch") {
        const symbols = (args?.symbols as string[]) ?? [];
        return {
          provider: args?.provider,
          quotes: symbols
            .filter((s) => s === "ABCD")
            .map((s) => ({ symbol: s, price: "123.4567", date: "2026-12-18", asOf: null })),
          failures: symbols
            .filter((s) => s !== "ABCD")
            .map((s) => ({
              symbol: s,
              code: "not_found",
              message: `Tiingo has no prices for ${s}.`,
            })),
          usage: usageRow("tiingo", []),
        };
      }
      return null;
    });
  }

  /**
   * These tests pin the refresh of the securities and metals they create; a writable book also
   * tracks (and quotes) the four metal spots (D1, covered in investments-current-prices), so they
   * render read-only-aware: `readOnly` true leaves the spots untracked.
   */
  function renderPortfolio(onOpenPage = vi.fn(), readOnly = true) {
    return render(
      <BookReadOnlyContext.Provider value={readOnly}>
        <PortfolioPage
          repos={t.repos}
          params={null}
          onOpenPage={onOpenPage}
          onModuleChanged={vi.fn()}
        />
      </BookReadOnlyContext.Provider>,
    );
  }

  function row(symbol: string): HTMLElement {
    const table = screen.getByRole("table", { name: "Holdings in Sample Brokerage" });
    const found = within(table)
      .getAllByRole("row")
      .find((r) => r.textContent?.startsWith(symbol));
    if (found === undefined) throw new Error(`no ${symbol} row`);
    return found;
  }

  function useClock() {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(AFTER_CLOSE);
  }

  it("refreshes on open, stores the price exactly, lists the failure, marks stale, repeats every 15 minutes", async () => {
    useClock();
    const { abcd } = await book();
    liveOn();
    quotesPort();
    const view = renderPortfolio();

    const summary = await screen.findByRole("status", { name: "Price refresh" });
    await waitFor(() =>
      expect(summary.textContent).toBe(
        "Updated 1 price. 1 could not be updated: WXYZ (not found).",
      ),
    );
    expect(calls("price_quotes_fetch")).toEqual([
      ["price_quotes_fetch", { provider: "yahoo", symbols: ["ABCD", "WXYZ"] }],
      ["price_quotes_fetch", { provider: "cnbc", symbols: ["WXYZ"] }],
    ]);
    const stored = await t.repos.prices.listByCommodity(abcd.id);
    expect(stored).toHaveLength(1);
    expect([stored[0].source, stored[0].price, stored[0].date]).toEqual([
      "yahoo",
      123_456_700,
      "2026-12-18",
    ]);
    // The refresh's own clock: the fake clock, a moment after it was set.
    const fetchedMs = Date.parse(stored[0].fetched_at ?? "");
    expect(fetchedMs - AFTER_CLOSE.getTime()).toBeGreaterThanOrEqual(0);
    expect(fetchedMs - AFTER_CLOSE.getTime()).toBeLessThan(5_000);

    // 10 × 123.4567 = 1,234.567 → $1,234.57; the holdings reloaded after the refresh.
    await waitFor(() =>
      expect(row("ABCD").textContent).toBe(
        "ABCD10$1,000.00123.4567 on 2026-12-18 (Yahoo Finance)$1,234.57$234.57 (23.46%)",
      ),
    );
    await waitFor(() =>
      expect(row("WXYZ").textContent).toBe(
        "WXYZ5$250.0051.00 on 2026-12-01 (Manual)Stale$255.00$5.00 (2.00%)",
      ),
    );
    expect(within(row("ABCD")).queryByText("Stale")).toBeNull();
    expect(screen.getByRole("button", { name: "Refresh prices" })).toBeTruthy();

    // 15 minutes later: ABCD is not due; WXYZ's lasting failure waits for the next close.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_REFRESH_MS);
    });
    await waitFor(() => expect(calls("price_quotes_key_status")).toHaveLength(2));
    await waitFor(() =>
      expect(screen.getByRole("status", { name: "Price refresh" }).textContent).toBe(
        "Nothing was due. 1 will be tried again after the next close (securities) or tomorrow (metals): WXYZ (not found).",
      ),
    );
    expect(calls("price_quotes_fetch")).toHaveLength(2);

    // Unmounted: the interval is cleared.
    view.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_REFRESH_MS * 2);
    });
    expect(calls("price_quotes_key_status")).toHaveLength(2);
  });

  it("Refresh prices is disabled and reads Refreshing… while a refresh runs", async () => {
    useClock();
    await book();
    liveOn();
    let release: (v: unknown) => void = () => undefined;
    h.invoke.mockImplementation(async (cmd) => {
      if (cmd === "price_quotes_key_status") {
        return new Promise((res) => {
          release = res;
        });
      }
      return null;
    });
    renderPortfolio();
    const busy = (await screen.findByRole("button", { name: "Refreshing…" })) as HTMLButtonElement;
    expect(busy.disabled).toBe(true);
    await waitFor(() => expect(calls("price_quotes_key_status")).toHaveLength(1));
    await act(async () => {
      release({
        storeAvailable: true,
        keys: { tiingo: false, goldprice: false },
      });
    });
    const ready = (await screen.findByRole("button", {
      name: "Refresh prices",
    })) as HTMLButtonElement;
    expect(ready.disabled).toBe(false);
  });

  it("a read-only book shows the quiet note and fetches nothing", async () => {
    useClock();
    await book();
    liveOn();
    h.invoke.mockImplementation(async (cmd) => {
      if (cmd === "price_quotes_key_status") {
        throw {
          code: "book_read_only",
          message: "The book is open read-only.",
          retryAfterSecs: null,
        };
      }
      return null;
    });
    renderPortfolio();
    expect(
      await screen.findByText("This book is open read-only, so prices are not refreshed here."),
    ).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(calls("price_quotes_fetch")).toHaveLength(0);
    expect(h.store.has("livePricesAttempts")).toBe(false);
  });

  it("no key needed: the default setup refreshes with no key prompt, and the status region is in the page from the start", async () => {
    useClock();
    await book();
    liveOn();
    quotesPort({ tiingo: false, goldprice: false });
    // Hold the key check so the refresh cannot finish yet: the status region must already be in
    // the page, empty, so screen readers announce its first message when it is filled.
    let releaseKeys = () => {};
    const keysHeld = new Promise<void>((resolve) => {
      releaseKeys = resolve;
    });
    const answer = h.invoke.getMockImplementation() as Invoke;
    h.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === "price_quotes_key_status") await keysHeld;
      return answer(cmd, args);
    });
    renderPortfolio();
    const summary = await screen.findByRole("status", { name: "Price refresh" });
    await waitFor(() => expect(calls("price_quotes_key_status")).toHaveLength(1));
    expect(summary.textContent).toBe("");
    releaseKeys();
    await waitFor(() => expect(summary.textContent).toContain("Updated 1 price."));
    expect(summary.textContent).not.toMatch(/key/i);
    expect(within(summary).queryByRole("button")).toBeNull();
    expect(calls("price_quotes_fetch").length).toBeGreaterThan(0);
  });

  /** Gold held with a chosen source; goldprice.dev answers `goldAnswers`, Yahoo Finance answers GC=F. */
  async function goldBook(source: "goldprice" | "yahoo", goldBlockedUntil: string | null = null) {
    const b = await createBrokerageAccount(t.repos, {
      name: "Sample Brokerage",
      kind: "brokerage",
    });
    const gold = await t.repos.commodities.create({
      kind: "metal",
      name: "Gold coin",
      symbol: "XAU",
      quote_source: source,
    });
    const holding = await addHolding(t.repos, b.account.id, gold.id);
    await recordBuy(t.repos, {
      holdingAccountId: holding.id,
      date: "2026-12-01",
      quantity: 2 * SH,
      costCents: 400_000,
    });
    liveOn();
    h.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === "price_quotes_key_status") {
        return { storeAvailable: true, keys: { tiingo: false, goldprice: false } };
      }
      if (cmd === "price_quotes_usage") {
        return { providers: [usageRow("goldprice", [], goldBlockedUntil)] };
      }
      if (cmd === "price_quotes_fetch") {
        const provider = args?.provider as string;
        const ok = provider === "yahoo";
        return {
          provider,
          quotes: ok
            ? [
                {
                  symbol: "GC=F",
                  price: "2650.5",
                  date: "2026-12-18",
                  asOf: "2026-12-19T02:00:00Z",
                },
              ]
            : [],
          failures: ok ? [] : [{ symbol: "XAU", code: "not_available", message: "No spot price." }],
          usage: usageRow(provider, []),
        };
      }
      return null;
    });
  }

  it("names a futures fallback: a metal goldprice.dev cannot price comes from Yahoo Finance futures", async () => {
    useClock();
    await goldBook("goldprice");
    renderPortfolio();
    const summary = await screen.findByRole("status", { name: "Price refresh" });
    await waitFor(() =>
      expect(summary.textContent).toBe(
        "Updated 1 price. Gold: futures price from Yahoo Finance (goldprice.dev gave no spot price).",
      ),
    );
    expect(
      calls("price_quotes_fetch").map(([, a]) => (a as { provider: string }).provider),
    ).toEqual(["goldprice", "yahoo"]);
    await waitFor(() => expect(row("XAU").textContent).toContain("(Yahoo Finance, futures)"));
  });

  it("names Yahoo Finance as the reason when it is the chosen source (live F5)", async () => {
    useClock();
    await goldBook("yahoo");
    renderPortfolio();
    const summary = await screen.findByRole("status", { name: "Price refresh" });
    await waitFor(() =>
      expect(summary.textContent).toBe(
        "Updated 1 price. Gold: futures price from Yahoo Finance (Yahoo Finance is the chosen source).",
      ),
    );
  });

  it("names goldprice.dev cooling down as the reason (live F5)", async () => {
    useClock();
    await goldBook("goldprice", "2026-12-19T09:30:00Z");
    renderPortfolio();
    const summary = await screen.findByRole("status", { name: "Price refresh" });
    await waitFor(() =>
      expect(summary.textContent).toBe(
        "Updated 1 price. Gold: futures price from Yahoo Finance (goldprice.dev is cooling down).",
      ),
    );
  });

  it("with live prices off: no refresh, no button, no badges, no bridge calls", async () => {
    useClock();
    await book();
    quotesPort();
    renderPortfolio();
    await waitFor(() =>
      expect(row("WXYZ").textContent).toBe(
        "WXYZ5$250.0051.00 on 2026-12-01 (manual)$255.00$5.00 (2.00%)",
      ),
    );
    expect(row("ABCD").textContent).toContain("No price");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_REFRESH_MS + 1_000);
    });
    expect(screen.queryByRole("button", { name: "Refresh prices" })).toBeNull();
    expect(screen.queryByText("Stale")).toBeNull();
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it("Portfolio card counts stale held prices only with live prices on", async () => {
    useClock();
    const { abcd } = await book();
    // ABCD has the latest close (fresh); WXYZ's manual price is old (stale).
    await t.repos.prices.upsert({
      commodity_id: abcd.id,
      date: "2026-12-18",
      price: 123_456_700,
      source: "tiingo",
      fetched_at: AFTER_CLOSE.toISOString(),
    });
    render(<PortfolioCard repos={t.repos} onOpenPage={vi.fn()} />);
    await screen.findByText("Market value");
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.queryByText(/out of date/)).toBeNull();
    cleanup();

    liveOn();
    render(<PortfolioCard repos={t.repos} onOpenPage={vi.fn()} />);
    expect(await screen.findByText("1 price is out of date")).toBeTruthy();
    expect(h.invoke).not.toHaveBeenCalled();
  });
});
