// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import {
  addHolding,
  createBrokerageAccount,
  createMetalProduct,
  recordBuy,
  recordSell,
  setSpotPrice,
  type Commodity,
} from "../src/core";
import { formatScaled } from "../src/modules/investments/decimal";
import { BookReadOnlyContext } from "../src/book-access";
import { CurrentPricesStrip } from "../src/modules/investments/CurrentPricesStrip";
import { MarketPricesCard } from "../src/modules/investments/MarketPricesCard";
import { MetalPriceDialog } from "../src/modules/investments/MetalPriceDialog";
import { MetalProductDialog } from "../src/modules/investments/MetalProductDialog";
import { MetalsPage } from "../src/modules/investments/MetalsPage";
import { PortfolioPage } from "../src/modules/investments/PortfolioPage";
import { SecuritiesPage } from "../src/modules/investments/SecuritiesPage";
import { investmentsModule } from "../src/modules/investments";
import { openTestDb, type TestDb } from "./support/test-db";

// Invented brokerage, tickers, prices and amounts only (CLAUDE.md rule 6). No network: the Tauri
// invoke and the settings store are mocked.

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
const OZ = 1_000_000;
const SETTINGS = ["investments-settings"] as const;

let t: TestDb;
beforeEach(() => {
  t = openTestDb();
  h.store.clear();
  h.invoke.mockReset();
  h.invoke.mockImplementation(async () => null);
});
afterEach(() => {
  cleanup();
  t.close();
});

function calls(cmd: string) {
  return h.invoke.mock.calls.filter(([c]) => c === cmd);
}

function renderRo(ui: ReactElement, readOnly = false) {
  return render(<BookReadOnlyContext.Provider value={readOnly}>{ui}</BookReadOnlyContext.Provider>);
}

const pageProps = (onOpenPage = vi.fn()) => ({
  repos: t.repos,
  onOpenPage,
  params: null,
  onModuleChanged: vi.fn(),
});

/** Brokerage "Sample Brokerage" holding 10 ABCD; prices 50.00 on 2026-12-01, 51.50 on 2026-12-10. */
async function heldStock() {
  const b = await createBrokerageAccount(t.repos, { name: "Sample Brokerage", kind: "brokerage" });
  const abcd = await t.repos.commodities.create({
    kind: "stock",
    name: "Alpha Beta Corp",
    symbol: "ABCD",
  });
  const holding = await addHolding(t.repos, b.account.id, abcd.id);
  await recordBuy(t.repos, {
    holdingAccountId: holding.id,
    date: "2026-11-01",
    quantity: 10 * SH,
    costCents: 50_000,
  });
  await t.repos.prices.upsert({
    commodity_id: abcd.id,
    date: "2026-12-01",
    price: 50 * SH,
    source: "manual",
  });
  await t.repos.prices.upsert({
    commodity_id: abcd.id,
    date: "2026-12-10",
    price: 51_500_000,
    source: "manual",
  });
  return { b, abcd, holding };
}

function priceRow(key: string): HTMLElement {
  const table = screen.getByRole("table", { name: "Current prices" });
  const found = within(table)
    .getAllByRole("row")
    .find((r) => r.getAttribute("data-price-key") === key);
  if (found === undefined) throw new Error(`no ${key} row`);
  return found;
}

describe("Current prices strip", () => {
  it("shows price, signed change with percent, source and date; untracked metals say so", async () => {
    await heldStock();
    renderRo(<CurrentPricesStrip repos={t.repos} section="all" />);
    await screen.findByRole("table", { name: "Current prices" });
    await waitFor(() => expect(priceRow("metal:gold").textContent).toContain("Not tracked yet"));
    const row = priceRow(
      (await screen.findByText("Alpha Beta Corp")).closest("tr")!.getAttribute("data-price-key")!,
    );
    expect(row.textContent).toContain("$51.50");
    // 51.50 - 50.00 = +1.50, 300 basis points of 50.00.
    const change = within(row).getByText("+1.50 (+3.00%)");
    expect(change.getAttribute("data-change")).toBe("up");
    expect(row.textContent).toContain("Manual");
    expect(row.textContent).toContain("2026-12-10");
    // Four metal rows, in addition to the held security.
    expect(screen.getAllByRole("row").filter((r) => r.hasAttribute("data-price-key"))).toHaveLength(
      5,
    );
  });

  it("shows a negative change with a minus sign and a down tone, and a dash without a previous price", async () => {
    const { abcd } = await heldStock();
    await t.repos.prices.upsert({
      commodity_id: abcd.id,
      date: "2026-12-12",
      price: 49_000_000,
      source: "manual",
    });
    await setSpotPrice(t.repos, "gold", { date: "2026-12-12", price: 2_000 * OZ });
    renderRo(<CurrentPricesStrip repos={t.repos} section="all" />);
    const down = await screen.findByText("-2.50 (-4.85%)");
    expect(down.getAttribute("data-change")).toBe("down");
    // Gold has one price only: no previous, so the change is a dash.
    await waitFor(() => expect(priceRow("metal:gold").textContent).toContain("$2,000.00"));
    expect(within(priceRow("metal:gold")).getAllByRole("cell")[2].textContent).toBe("—");
  });

  it("with live prices off shows the note and its link opens Investments settings", async () => {
    await heldStock();
    const onOpenPage = vi.fn();
    const user = userEvent.setup();
    renderRo(
      <CurrentPricesStrip
        repos={t.repos}
        section="all"
        onOpenSettings={() => onOpenPage(...SETTINGS)}
      />,
    );
    await screen.findByText(/Live prices are off on this computer\./);
    await user.click(screen.getByRole("button", { name: "Turn on in Investments settings" }));
    expect(onOpenPage).toHaveBeenCalledWith("investments-settings");
  });

  it("with live prices on shows no live-off note", async () => {
    await heldStock();
    h.store.set("livePrices", { enabled: true });
    renderRo(<CurrentPricesStrip repos={t.repos} section="securities" />);
    await screen.findByText("Alpha Beta Corp");
    expect(screen.queryByText(/Live prices are off/)).toBeNull();
    // Securities only: no metal rows.
    expect(screen.queryByText("Gold spot")).toBeNull();
  });

  it("Track tracks an untracked metal on a writable book and is hidden on a read-only one", async () => {
    const user = userEvent.setup();
    const first = renderRo(<CurrentPricesStrip repos={t.repos} section="metals" />);
    await user.click(await screen.findByRole("button", { name: "Track Gold spot" }));
    await waitFor(() => expect(priceRow("metal:gold").textContent).toContain("No price yet"));
    expect((await t.repos.commodities.list()).filter((c) => c.symbol === "XAU")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Track Gold spot" })).toBeNull();
    expect(screen.getByRole("button", { name: "Track Silver spot" })).toBeTruthy();
    first.unmount();

    renderRo(<CurrentPricesStrip repos={t.repos} section="metals" />, true);
    await screen.findByText("Silver spot");
    expect(screen.queryByRole("button", { name: /^Track/ })).toBeNull();
  });
});

describe("Portfolio, Dashboard card and Metals", () => {
  it("Portfolio shows the strip with the held security and four metals", async () => {
    await heldStock();
    renderRo(<PortfolioPage {...pageProps()} />);
    const table = await screen.findByRole("table", { name: "Current prices" });
    await waitFor(() => expect(within(table).getByText("Alpha Beta Corp")).toBeTruthy());
    for (const n of ["Gold spot", "Silver spot", "Platinum spot", "Palladium spot"]) {
      expect(within(table).getByText(n)).toBeTruthy();
    }
    expect(calls("price_quotes_fetch")).toHaveLength(0);
  });

  it("registers the Market prices dashboard card after the portfolio card", () => {
    expect(investmentsModule.dashboardCards?.map((c) => c.id)).toEqual([
      "portfolio",
      "market-prices",
    ]);
  });

  it("the Dashboard card renders a compact strip and links to Portfolio and Settings", async () => {
    await heldStock();
    const onOpenPage = vi.fn();
    const user = userEvent.setup();
    renderRo(<MarketPricesCard repos={t.repos} onOpenPage={onOpenPage} />);
    await screen.findByText("Market prices");
    await screen.findByText("Alpha Beta Corp");
    expect(screen.queryByRole("columnheader", { name: "Source" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Open Portfolio" }));
    expect(onOpenPage).toHaveBeenCalledWith("investments-portfolio");
    await user.click(screen.getByRole("button", { name: "Turn on in Investments settings" }));
    expect(onOpenPage).toHaveBeenCalledWith("investments-settings");
  });

  it("the Dashboard card is hidden without a brokerage", async () => {
    const view = renderRo(<MarketPricesCard repos={t.repos} onOpenPage={vi.fn()} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(view.container.textContent).toBe("");
  });

  it("Metals Refresh prices uses the shared refresh once and tracks the spots; hidden when live is off or read-only", async () => {
    h.store.set("livePrices", { enabled: true });
    h.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === "price_quotes_key_status") {
        return { storeAvailable: true, keys: { tiingo: false, goldprice: false } };
      }
      if (cmd === "price_quotes_fetch") {
        return {
          provider: args?.provider,
          quotes: ((args?.symbols as string[]) ?? []).map((symbol) => ({
            symbol,
            price: "100",
            date: "2026-12-18",
            asOf: null,
          })),
          failures: [],
          usage: { provider: args?.provider, keyed: false, windows: [], blockedUntil: null },
        };
      }
      return null;
    });
    const user = userEvent.setup();
    const view = renderRo(<MetalsPage {...pageProps()} />);
    await user.click(await screen.findByRole("button", { name: "Refresh prices" }));
    await waitFor(() => expect(calls("price_quotes_key_status")).toHaveLength(1));
    await waitFor(() =>
      expect(screen.getByRole("table", { name: "Current prices" }).textContent).not.toContain(
        "Not tracked yet",
      ),
    );
    expect((await t.repos.commodities.list()).filter((c) => c.kind === "metal")).toHaveLength(4);
    view.unmount();

    renderRo(<MetalsPage {...pageProps()} />, true);
    await screen.findByText("This book is open read-only, so prices are not refreshed here.");
    expect(screen.queryByRole("button", { name: "Refresh prices" })).toBeNull();
  });

  it("Metals with live off has no Refresh button and shows the live-off note", async () => {
    renderRo(<MetalsPage {...pageProps()} />);
    await screen.findByText(/Live prices are off on this computer\./);
    expect(screen.queryByRole("button", { name: "Refresh prices" })).toBeNull();
  });

  it("Metals shows a loading message while it loads", () => {
    renderRo(<MetalsPage {...pageProps()} />);
    expect(screen.getByText("Loading metals…")).toBeTruthy();
  });
});

describe("Securities and prices", () => {
  it("shows Latest price and As of columns with live prices off", async () => {
    await heldStock();
    renderRo(<SecuritiesPage {...pageProps()} />);
    const table = await screen.findByRole("table", { name: "Securities" });
    await waitFor(() => expect(within(table).getByText("51.50")).toBeTruthy());
    expect(within(table).getByRole("columnheader", { name: "As of" })).toBeTruthy();
    expect(within(table).getByText("2026-12-10")).toBeTruthy();
  });

  it("shows a live row's fetched time, not just the date", async () => {
    const { abcd } = await heldStock();
    await t.repos.prices.upsert({
      commodity_id: abcd.id,
      date: "2026-12-11",
      price: 52 * SH,
      source: "yahoo",
      fetched_at: "2026-12-11T15:30:00.000Z",
    });
    renderRo(<SecuritiesPage {...pageProps()} />);
    const table = await screen.findByRole("table", { name: "Securities" });
    const cell = await within(table).findByText(/^2026-12-1[12] \d\d:\d\d$/);
    expect(cell).toBeTruthy();
  });

  async function product() {
    return createMetalProduct(t.repos, {
      name: "Sample silver round",
      metal: "silver",
      form: "round",
      finenessPpm: 999_000,
      weightUnit: "troy_oz",
      fineWeight: OZ,
    });
  }

  it("offers only Off for a metal product and lists it by its name", async () => {
    h.store.set("livePrices", { enabled: true });
    const made = await product();
    const user = userEvent.setup();
    renderRo(<SecuritiesPage {...pageProps()} />);
    await user.click(await screen.findByRole("button", { name: "Sample silver round" }));
    // The second "Live price" select belongs to the selected product (the first is the add form).
    await screen.findByLabelText("Edit name");
    const select = screen.getAllByLabelText("Live price")[1] as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(["Off"]);
    expect(made.commodity.symbol).toBeNull();
  });

  it("N17: a metal product has no Quote symbol field (the first one is the add form)", async () => {
    h.store.set("livePrices", { enabled: true });
    await product();
    const user = userEvent.setup();
    renderRo(<SecuritiesPage {...pageProps()} />);
    await user.click(await screen.findByRole("button", { name: "Sample silver round" }));
    await screen.findByLabelText("Edit name");
    expect(screen.getAllByLabelText(/^Quote symbol/)).toHaveLength(1);
  });

  it("MET-F10: explains why a metal product has no live price", async () => {
    h.store.set("livePrices", { enabled: true });
    await product();
    const user = userEvent.setup();
    renderRo(<SecuritiesPage {...pageProps()} />);
    await user.click(await screen.findByRole("button", { name: "Sample silver round" }));
    await screen.findByLabelText("Edit name");
    expect(
      screen.getAllByText(
        "Metal products are valued from the spot price; set it on the Metals page.",
      ).length,
    ).toBe(1);
  });

  it("core refuses a live source for a product with a plain message", async () => {
    const made = await product();
    await expect(
      t.repos.commodities.update(made.commodity.id, { quote_source: "yahoo", quote_symbol: "XAG" }),
    ).rejects.toThrow(/live|metal product/i);
  });
});

describe("Check price dialog (metals F11)", () => {
  async function productCommodity(): Promise<Commodity> {
    return (
      await createMetalProduct(t.repos, {
        name: "Sample gold bar",
        metal: "gold",
        form: "bar",
        finenessPpm: 999_900,
        weightUnit: "troy_oz",
        fineWeight: OZ,
      })
    ).commodity;
  }

  it("saves a manual price as a scaled integer", async () => {
    const commodity = await productCommodity();
    const onSaved = vi.fn();
    const user = userEvent.setup();
    render(
      <MetalPriceDialog
        repos={t.repos}
        commodity={commodity}
        onClose={vi.fn()}
        onSaved={onSaved}
      />,
    );
    const dialog = await screen.findByRole("dialog", { name: "Check price" });
    await user.type(within(dialog).getByLabelText(/^Price per piece/), "2,345.67");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const [row] = await t.repos.prices.listByCommodity(commodity.id);
    // 2,345.67 at a price scale of 1,000,000 (a literal, not float math).
    expect(commodity.price_scale).toBe(1_000_000);
    expect([row.price, row.source]).toEqual([2_345_670_000, "manual"]);
  });

  it.each([["0"], ["-5"], [""]])("refuses %j and saves nothing", async (text) => {
    const commodity = await productCommodity();
    const onSaved = vi.fn();
    const user = userEvent.setup();
    render(
      <MetalPriceDialog
        repos={t.repos}
        commodity={commodity}
        onClose={vi.fn()}
        onSaved={onSaved}
      />,
    );
    const dialog = await screen.findByRole("dialog", { name: "Check price" });
    if (text !== "") await user.type(within(dialog).getByLabelText(/^Price per piece/), text);
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await within(dialog).findByRole("alert")).toBeTruthy();
    expect(onSaved).not.toHaveBeenCalled();
    expect(await t.repos.prices.listByCommodity(commodity.id)).toHaveLength(0);
  });

  it("the Metals page row action opens the dialog", async () => {
    const commodity = await productCommodity();
    const place = await t.repos.ledger.getSystemAccount("root_asset");
    expect(place).not.toBeNull();
    const { createMetalLocation, recordMetalBuy } = await import("../src/core");
    const loc = await createMetalLocation(t.repos, { name: "Sample Safe" });
    await setSpotPrice(t.repos, "gold", { date: "2026-12-01", price: 2_000 * OZ });
    await recordMetalBuy(t.repos, {
      date: "2026-12-01",
      locationId: loc.account.id,
      commodityId: commodity.id,
      quantity: 1,
      costCents: 200_000,
    });
    const user = userEvent.setup();
    renderRo(<MetalsPage {...pageProps()} />);
    await user.click(
      await screen.findByRole("button", { name: "Check price for Sample gold bar" }),
    );
    expect(await screen.findByRole("dialog", { name: "Check price" })).toBeTruthy();
  });
});

describe("Portfolio: own-price product without a price (maintenance F5)", () => {
  it("investments-polish F5: says No price, not No spot price, for a metal valued by its own price", async () => {
    const made = await createMetalProduct(t.repos, {
      name: "Sample proof coin",
      metal: "gold",
      form: "coin",
      finenessPpm: 999_900,
      weightUnit: "troy_oz",
      fineWeight: OZ,
      valueBy: "price",
    });
    const b = await createBrokerageAccount(t.repos, {
      name: "Sample Brokerage",
      kind: "brokerage",
    });
    const holding = await addHolding(t.repos, b.account.id, made.commodity.id);
    await recordBuy(t.repos, {
      holdingAccountId: holding.id,
      date: "2026-12-01",
      quantity: 1 * OZ,
      costCents: 100_000,
    });
    renderRo(<PortfolioPage {...pageProps()} />);
    const table = await screen.findByRole("table", { name: "Holdings in Sample Brokerage" });
    expect(within(table).getByText("No price")).toBeTruthy();
    expect(within(table).queryByText("No spot price")).toBeNull();
  });
});

describe("maintenance F7 / F8 / F9: Securities labels and exact price text", () => {
  it("maintenance F7: a manual price keeps its date even if it carries a fetched time", async () => {
    const { abcd } = await heldStock();
    await t.repos.prices.upsert({
      commodity_id: abcd.id,
      date: "2026-12-11",
      price: 52 * SH,
      source: "manual",
      fetched_at: "2026-12-11T15:30:00.000Z",
    });
    renderRo(<SecuritiesPage {...pageProps()} />);
    const table = await screen.findByRole("table", { name: "Securities" });
    await within(table).findByText("2026-12-11");
    expect(within(table).queryByText(/^2026-12-1[12] \d\d:\d\d$/)).toBeNull();
  });

  it("maintenance F8: the add form names the metal source Yahoo Finance, futures", async () => {
    h.store.set("livePrices", { enabled: true });
    const user = userEvent.setup();
    renderRo(<SecuritiesPage {...pageProps()} />);
    await user.selectOptions(await screen.findByLabelText(/^Kind/), "metal");
    const select = screen.getAllByLabelText(/^Live price/)[0] as HTMLSelectElement;
    const labels = [...select.options].map((o) => o.textContent);
    expect(labels).toContain("Yahoo Finance, futures");
    expect(labels).not.toContain("Yahoo Finance (futures)");
  });

  it("maintenance F9: scaled price text is exact above 2^53", () => {
    expect(formatScaled(9_007_199_254_740_993n, 100, 2)).toBe("90,071,992,547,409.93");
    expect(formatScaled(-9_007_199_254_740_993n, 100, 2)).toBe("-90,071,992,547,409.93");
    expect(formatScaled(12_345, 100, 2)).toBe("123.45");
  });
});

describe("Portfolio: melt product without a spot", () => {
  it("MET-F8: says which spot price is missing, not just No price", async () => {
    const made = await createMetalProduct(t.repos, {
      name: "Sample platinum bar",
      metal: "platinum",
      form: "bar",
      finenessPpm: 999_500,
      weightUnit: "troy_oz",
      fineWeight: OZ,
    });
    const b = await createBrokerageAccount(t.repos, {
      name: "Sample Brokerage",
      kind: "brokerage",
    });
    const holding = await addHolding(t.repos, b.account.id, made.commodity.id);
    await recordBuy(t.repos, {
      holdingAccountId: holding.id,
      date: "2026-12-01",
      quantity: 1 * OZ,
      costCents: 100_000,
    });
    renderRo(<PortfolioPage {...pageProps()} />);
    const table = await screen.findByRole("table", { name: "Holdings in Sample Brokerage" });
    expect(within(table).getByText("No spot price for platinum")).toBeTruthy();
    expect(within(table).queryByText("No price")).toBeNull();
  });
});

function quotesPort(price: string | null) {
  h.invoke.mockImplementation(async (cmd, args) => {
    if (cmd === "price_quotes_key_status") {
      return { storeAvailable: true, keys: { tiingo: false, goldprice: false } };
    }
    if (cmd === "price_quotes_fetch") {
      return {
        provider: args?.provider,
        quotes:
          price === null
            ? []
            : ((args?.symbols as string[]) ?? []).map((symbol) => ({
                symbol,
                price,
                date: "2026-12-18",
                asOf: null,
              })),
        failures: [],
        usage: { provider: args?.provider, keyed: false, windows: [], blockedUntil: null },
      };
    }
    return null;
  });
}

describe("Portfolio Refresh prices tracks the metal spots (D1)", () => {
  it("on a writable book the click creates the four spot commodities and the strip drops Not tracked yet", async () => {
    h.store.set("livePrices", { enabled: true });
    quotesPort("100");
    await heldStock();
    const user = userEvent.setup();
    renderRo(<PortfolioPage {...pageProps()} />);
    await user.click(await screen.findByRole("button", { name: "Refresh prices" }));
    await waitFor(async () =>
      expect((await t.repos.commodities.list()).filter((c) => c.kind === "metal")).toHaveLength(4),
    );
    await waitFor(() =>
      expect(screen.getByRole("table", { name: "Current prices" }).textContent).not.toContain(
        "Not tracked yet",
      ),
    );
  });

  it("on a read-only book the same click creates no metal commodity", async () => {
    h.store.set("livePrices", { enabled: true });
    quotesPort("100");
    await heldStock();
    const user = userEvent.setup();
    renderRo(<PortfolioPage {...pageProps()} />, true);
    await user.click(await screen.findByRole("button", { name: "Refresh prices" }));
    await screen.findByRole("status", { name: "Price refresh" });
    expect((await t.repos.commodities.list()).filter((c) => c.kind === "metal")).toHaveLength(0);
    expect(screen.getByRole("table", { name: "Current prices" }).textContent).toContain(
      "Not tracked yet",
    );
  });
});

describe("Portfolio: melt row Stale follows the spot price (F8)", () => {
  /** A local date `days` before today, as YYYY-MM-DD. */
  function daysAgo(days: number): string {
    const d = new Date();
    d.setDate(d.getDate() - days);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  async function meltHolding(spotDate: string) {
    h.store.set("livePrices", { enabled: true });
    quotesPort(null);
    const made = await createMetalProduct(t.repos, {
      name: "Sample gold coin",
      metal: "gold",
      form: "coin",
      finenessPpm: 999_900,
      weightUnit: "troy_oz",
      fineWeight: OZ,
    });
    await setSpotPrice(t.repos, "gold", { date: spotDate, price: 2_000 * OZ });
    const b = await createBrokerageAccount(t.repos, {
      name: "Sample Brokerage",
      kind: "brokerage",
    });
    const holding = await addHolding(t.repos, b.account.id, made.commodity.id);
    await recordBuy(t.repos, {
      holdingAccountId: holding.id,
      date: "2026-11-01",
      quantity: 1 * OZ,
      costCents: 100_000,
    });
  }

  async function goldRow(): Promise<HTMLElement> {
    const table = await screen.findByRole("table", { name: "Holdings in Sample Brokerage" });
    const found = await waitFor(() => {
      const r = within(table)
        .getAllByRole("row")
        .find((x) => x.textContent?.includes("Melt value"));
      if (r === undefined) throw new Error("no melt row yet");
      return r;
    });
    return found;
  }

  it("investments-polish F13: shows Stale when the spot price it is valued from is stale", async () => {
    await meltHolding(daysAgo(30));
    renderRo(<PortfolioPage {...pageProps()} />, true);
    const row = await goldRow();
    await waitFor(() => expect(within(row).getByText("Stale")).toBeTruthy());
  });

  it("investments-polish F13: shows no Stale when the spot is fresh, whatever the product commodity holds", async () => {
    await meltHolding(daysAgo(0));
    // A second holding with an old silver spot: the page finishes its freshness check once, for
    // every row, so "Stale" on this row proves the check is done before the gold row is judged.
    const silver = await createMetalProduct(t.repos, {
      name: "Sample silver coin",
      metal: "silver",
      form: "coin",
      finenessPpm: 999_000,
      weightUnit: "troy_oz",
      fineWeight: OZ,
    });
    await setSpotPrice(t.repos, "silver", { date: daysAgo(60), price: 25 * OZ });
    const b = (await t.repos.ledger.listAccounts()).find((a) => a.name === "Sample Brokerage")!;
    const holding = await addHolding(t.repos, b.id, silver.commodity.id);
    await recordBuy(t.repos, {
      holdingAccountId: holding.id,
      date: "2026-11-01",
      quantity: 1 * OZ,
      costCents: 2_500,
    });
    renderRo(<PortfolioPage {...pageProps()} />, true);
    const table = await screen.findByRole("table", { name: "Holdings in Sample Brokerage" });
    const rowOf = (name: string) =>
      within(table)
        .getAllByRole("row")
        .find((r) => r.textContent?.includes(name)) as HTMLElement;
    await waitFor(() =>
      expect(within(rowOf("Sample silver coin")).getByText("Stale")).toBeTruthy(),
    );
    expect(within(rowOf("Sample gold coin")).queryByText("Stale")).toBeNull();
  });
});

describe("Portfolio: delete or close a brokerage", () => {
  it("offers Delete for an empty brokerage; confirm deletes it and lands on the Dashboard", async () => {
    await createBrokerageAccount(t.repos, { name: "Empty Brokerage", kind: "brokerage" });
    const onOpenPage = vi.fn();
    const props = pageProps(onOpenPage);
    const user = userEvent.setup();
    renderRo(<PortfolioPage {...props} />);
    expect(screen.queryByRole("button", { name: /^Close brokerage/ })).toBeNull();
    await user.click(
      await screen.findByRole("button", { name: "Delete brokerage Empty Brokerage" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Delete brokerage" });
    expect(dialog.textContent).toContain("Empty Brokerage");
    expect(dialog.textContent).toContain("removed for good");
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(onOpenPage).toHaveBeenCalledWith("dashboard"));
    expect(props.onModuleChanged).toHaveBeenCalled();
    expect(await t.repos.investmentAccounts.list()).toHaveLength(0);
    await screen.findByText("No brokerage accounts yet");
  });

  it("offers Close for a brokerage with history; core's refusal shows in the dialog, then a clean close works", async () => {
    const { b, abcd, holding } = await heldStock();
    const user = userEvent.setup();
    const onOpenPage = vi.fn();
    renderRo(<PortfolioPage {...pageProps(onOpenPage)} />);
    expect(screen.queryByRole("button", { name: /^Delete brokerage/ })).toBeNull();
    await user.click(
      await screen.findByRole("button", { name: "Close brokerage Sample Brokerage" }),
    );
    let dialog = await screen.findByRole("dialog", { name: "Close brokerage" });
    expect(dialog.textContent).toContain("history is kept");
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain(
      "Sell or move its holdings and cash first.",
    );
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));

    // Sell everything for the cost, so no position and no cash is left.
    await recordSell(t.repos, {
      holdingAccountId: holding.id,
      date: "2026-12-12",
      quantity: 10 * SH,
      proceedsCents: 50_000,
    });
    expect(abcd.id).toBeGreaterThan(0);
    await user.click(
      await screen.findByRole("button", { name: "Close brokerage Sample Brokerage" }),
    );
    dialog = await screen.findByRole("dialog", { name: "Close brokerage" });
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    // The closed brokerage is still reachable (Closed brokerages, Reopen): no jump to Dashboard.
    await screen.findByText("Closed brokerages (1)");
    expect(onOpenPage).not.toHaveBeenCalled();
    const account = (await t.repos.ledger.listAccounts()).find((a) => a.id === b.account.id);
    expect(account?.archived).toBeTruthy();
  });

  it("hides Delete and Close on a read-only book", async () => {
    await createBrokerageAccount(t.repos, { name: "Empty Brokerage", kind: "brokerage" });
    renderRo(<PortfolioPage {...pageProps()} />, true);
    await screen.findByText("Empty Brokerage");
    expect(screen.queryByRole("button", { name: /brokerage Empty Brokerage/ })).toBeNull();
  });

  it("maintenance F1: a closed brokerage is not a card; it is under Closed brokerages with Reopen", async () => {
    const b = await createBrokerageAccount(t.repos, {
      name: "Closed Brokerage",
      kind: "brokerage",
    });
    await createBrokerageAccount(t.repos, { name: "Open Brokerage", kind: "brokerage" });
    await t.repos.ledger.archiveAccount(b.account.id);
    const onModuleChanged = vi.fn();
    const user = userEvent.setup();
    renderRo(<PortfolioPage {...pageProps()} onModuleChanged={onModuleChanged} />);
    await screen.findByRole("heading", { name: "Open Brokerage" });
    expect(screen.queryByRole("heading", { name: "Closed Brokerage" })).toBeNull();
    const closed = await screen.findByText("Closed brokerages (1)");
    expect(closed.closest("details")?.textContent).toContain("Closed Brokerage");
    await user.click(screen.getByRole("button", { name: "Reopen brokerage Closed Brokerage" }));
    await screen.findByRole("heading", { name: "Closed Brokerage" });
    expect(screen.queryByText(/^Closed brokerages/)).toBeNull();
    expect(onModuleChanged).toHaveBeenCalled();
    const account = (await t.repos.ledger.listAccounts()).find((a) => a.id === b.account.id);
    expect(account?.archived).toBeFalsy();
  });

  it("investments-polish F5: with only closed brokerages the module stays active and Portfolio offers Reopen", async () => {
    const b = await createBrokerageAccount(t.repos, {
      name: "Closed Brokerage",
      kind: "brokerage",
    });
    await t.repos.ledger.archiveAccount(b.account.id);
    expect(await investmentsModule.install?.hasData(t.repos)).toBe(true);
    const user = userEvent.setup();
    renderRo(<PortfolioPage {...pageProps()} />);
    await screen.findByText("No brokerage accounts yet");
    await screen.findByText("Closed brokerages (1)");
    await user.click(screen.getByRole("button", { name: "Reopen brokerage Closed Brokerage" }));
    await screen.findByRole("heading", { name: "Closed Brokerage" });
    expect(screen.queryByText("No brokerage accounts yet")).toBeNull();
  });

  it("investments-polish F5: removing the last open brokerage stays on Portfolio while a closed one remains", async () => {
    const old = await createBrokerageAccount(t.repos, { name: "Old Brokerage", kind: "brokerage" });
    await createBrokerageAccount(t.repos, { name: "Sample Brokerage", kind: "brokerage" });
    await t.repos.ledger.archiveAccount(old.account.id);
    const onOpenPage = vi.fn();
    const user = userEvent.setup();
    renderRo(<PortfolioPage {...pageProps(onOpenPage)} />);
    await user.click(
      await screen.findByRole("button", { name: "Delete brokerage Sample Brokerage" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Delete brokerage" });
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    await screen.findByText("No brokerage accounts yet");
    await screen.findByText("Closed brokerages (1)");
    expect(onOpenPage).not.toHaveBeenCalled();
  });

  it("maintenance F1: a read-only book shows no Closed brokerages and no Reopen", async () => {
    const b = await createBrokerageAccount(t.repos, {
      name: "Closed Brokerage",
      kind: "brokerage",
    });
    await createBrokerageAccount(t.repos, { name: "Open Brokerage", kind: "brokerage" });
    await t.repos.ledger.archiveAccount(b.account.id);
    renderRo(<PortfolioPage {...pageProps()} />, true);
    await screen.findByText("Open Brokerage");
    expect(screen.queryByText(/^Closed brokerages/)).toBeNull();
    expect(screen.queryByRole("button", { name: /^Reopen/ })).toBeNull();
    expect(screen.queryByText("Closed Brokerage")).toBeNull();
  });

  it("maintenance F9: Portfolio reads the Delete/Close choice for all brokerages together", async () => {
    async function listCalls(names: string[], total: number) {
      cleanup();
      const spy = vi.spyOn(t.repos.ledger, "listAccounts");
      for (const name of names) await createBrokerageAccount(t.repos, { name, kind: "brokerage" });
      spy.mockClear();
      renderRo(<PortfolioPage {...pageProps()} />);
      await screen.findByRole("heading", { name: names[names.length - 1] });
      await waitFor(() =>
        expect(screen.getAllByRole("button", { name: /^Delete brokerage / })).toHaveLength(total),
      );
      const n = spy.mock.calls.length;
      spy.mockRestore();
      return n;
    }
    const one = await listCalls(["Alpha Brokerage"], 1);
    const four = await listCalls(["Beta Brokerage", "Gamma Brokerage", "Delta Brokerage"], 4);
    expect(four).toBe(one);
  });
});

describe("Metal product dialog: year range", () => {
  it.each([["999"], ["10000"], ["20x4"]])("refuses year %s before saving", async (year) => {
    const onSaved = vi.fn();
    const user = userEvent.setup();
    render(
      <MetalProductDialog
        repos={t.repos}
        mode={{ kind: "add" }}
        onClose={vi.fn()}
        onSaved={onSaved}
      />,
    );
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText(/^Name/), "Sample bar");
    await user.type(within(dialog).getByLabelText(/^Fineness/), "0.999");
    await user.type(within(dialog).getByRole("textbox", { name: /^Fine weight/ }), "1");
    await user.type(within(dialog).getByLabelText(/^Year/), year);
    expect(within(dialog).getByText(/from 1000 to 9999/)).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    const alerts = await within(dialog).findAllByRole("alert");
    expect(alerts.some((a) => /1000 to 9999/.test(a.textContent ?? ""))).toBe(true);
    expect(onSaved).not.toHaveBeenCalled();
    expect(await t.repos.metalProducts.list()).toHaveLength(0);
  });

  it.each([["1000"], ["9999"]])("investments-polish F6: accepts the bound %s", async (year) => {
    const onSaved = vi.fn();
    const user = userEvent.setup();
    render(
      <MetalProductDialog
        repos={t.repos}
        mode={{ kind: "add" }}
        onClose={vi.fn()}
        onSaved={onSaved}
      />,
    );
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText(/^Name/), "Sample bar");
    await user.type(within(dialog).getByLabelText(/^Fineness/), "0.999");
    await user.type(within(dialog).getByRole("textbox", { name: /^Fine weight/ }), "1");
    await user.type(within(dialog).getByLabelText(/^Year/), year);
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect((await t.repos.metalProducts.list()).map((p) => p.year)).toEqual([Number(year)]);
  });

  it("maintenance F6: the Metals page shows the year error from the product dialog it opened", async () => {
    const user = userEvent.setup();
    renderRo(<MetalsPage {...pageProps()} />);
    await user.click(await screen.findByRole("button", { name: "Add product" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText(/^Name/), "Sample bar");
    await user.type(within(dialog).getByLabelText(/^Fineness/), "0.999");
    await user.type(within(dialog).getByRole("textbox", { name: /^Fine weight/ }), "1");
    await user.type(within(dialog).getByLabelText(/^Year/), "10000");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    const alerts = await screen.findAllByRole("alert");
    expect(alerts.some((a) => /1000 to 9999/.test(a.textContent ?? ""))).toBe(true);
    expect(await t.repos.metalProducts.list()).toHaveLength(0);
  });

  it("is bounded to the viewport with no horizontal overflow rules missing", () => {
    // jsdom has no layout: assert the dialog carries the bounded-width class the CSS targets.
    render(
      <MetalProductDialog
        repos={t.repos}
        mode={{ kind: "add" }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    expect(screen.getByRole("dialog").className).toContain("metals-product-dialog");
  });
});

describe("Portfolio: holdings without a price (stable-0-58 E27)", () => {
  it("E27: a zero-quantity row that still says No price is counted in 'holdings without a price'", async () => {
    const b = await createBrokerageAccount(t.repos, {
      name: "Sample Brokerage",
      kind: "brokerage",
    });
    const sold = await t.repos.commodities.create({
      kind: "stock",
      name: "Sold Out Corp",
      symbol: "SOLD",
    });
    const held = await t.repos.commodities.create({
      kind: "stock",
      name: "Still Held Corp",
      symbol: "HELD",
    });
    for (const [commodity, sellAll] of [
      [sold, true],
      [held, false],
    ] as const) {
      const holding = await addHolding(t.repos, b.account.id, commodity.id);
      await recordBuy(t.repos, {
        holdingAccountId: holding.id,
        date: "2026-11-01",
        quantity: 10 * SH,
        costCents: 50_000,
      });
      if (sellAll) {
        await recordSell(t.repos, {
          holdingAccountId: holding.id,
          date: "2026-11-15",
          quantity: 10 * SH,
          proceedsCents: 52_000,
        });
      }
    }
    renderRo(<PortfolioPage {...pageProps()} />);
    const table = await screen.findByRole("table", { name: "Holdings in Sample Brokerage" });
    // Both rows show No price, so the note counts both.
    await waitFor(() => expect(within(table).getAllByText("No price")).toHaveLength(2));
    expect(screen.getAllByText("2 holdings without a price").length).toBeGreaterThan(0);
  });
});
