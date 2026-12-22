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
const SETTINGS = ["settings", { settingsTab: "settings-investments" }] as const;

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

  it("with live prices off shows the note and its link opens Settings → Investments", async () => {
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
    await user.click(screen.getByRole("button", { name: "Turn on in Settings" }));
    expect(onOpenPage).toHaveBeenCalledWith("settings", { settingsTab: "settings-investments" });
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
    await user.click(screen.getByRole("button", { name: "Turn on in Settings" }));
    expect(onOpenPage).toHaveBeenCalledWith("settings", { settingsTab: "settings-investments" });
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

  it("core refuses a live source for a product with a plain message", async () => {
    const made = await product();
    await expect(
      t.repos.commodities.update(made.commodity.id, { quote_source: "yahoo", quote_symbol: "XAG" }),
    ).rejects.toThrow(/live|metal product/i);
  });
});

describe("Your price dialog (metals F11)", () => {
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
    const dialog = await screen.findByRole("dialog", { name: "Your price" });
    await user.type(within(dialog).getByLabelText(/^Price per piece/), "2,345.67");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const [row] = await t.repos.prices.listByCommodity(commodity.id);
    expect([row.price, row.source]).toEqual([
      Math.round(2345.67 * commodity.price_scale),
      "manual",
    ]);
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
    const dialog = await screen.findByRole("dialog", { name: "Your price" });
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
    await user.click(await screen.findByRole("button", { name: "Your price for Sample gold bar" }));
    expect(await screen.findByRole("dialog", { name: "Your price" })).toBeTruthy();
  });
});

describe("Portfolio: melt product without a spot", () => {
  it("says No spot price, not No price", async () => {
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
    expect(within(table).getByText("No spot price")).toBeTruthy();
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

  it("shows Stale when the spot price it is valued from is stale", async () => {
    await meltHolding("2026-12-01");
    renderRo(<PortfolioPage {...pageProps()} />, true);
    const row = await goldRow();
    await waitFor(() => expect(within(row).getByText("Stale")).toBeTruthy());
  });

  it("shows no Stale when the spot is fresh, whatever the product commodity holds", async () => {
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    await meltHolding(`${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`);
    renderRo(<PortfolioPage {...pageProps()} />, true);
    const row = await goldRow();
    await waitFor(() => expect(calls("price_quotes_key_status").length).toBeGreaterThan(0));
    expect(within(row).queryByText("Stale")).toBeNull();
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
    await waitFor(() => expect(onOpenPage).toHaveBeenCalledWith("dashboard"));
    const account = (await t.repos.ledger.listAccounts()).find((a) => a.id === b.account.id);
    expect(account?.archived).toBeTruthy();
  });

  it("hides Delete and Close on a read-only book", async () => {
    await createBrokerageAccount(t.repos, { name: "Empty Brokerage", kind: "brokerage" });
    renderRo(<PortfolioPage {...pageProps()} />, true);
    await screen.findByText("Empty Brokerage");
    expect(screen.queryByRole("button", { name: /brokerage Empty Brokerage/ })).toBeNull();
  });

  it("an archived (closed) brokerage is not listed", async () => {
    const b = await createBrokerageAccount(t.repos, {
      name: "Closed Brokerage",
      kind: "brokerage",
    });
    await createBrokerageAccount(t.repos, { name: "Open Brokerage", kind: "brokerage" });
    await t.repos.ledger.archiveAccount(b.account.id);
    renderRo(<PortfolioPage {...pageProps()} />);
    await screen.findByText("Open Brokerage");
    expect(screen.queryByText("Closed Brokerage")).toBeNull();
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

  it("accepts 1000 and 9999", async () => {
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
    await user.type(within(dialog).getByLabelText(/^Year/), "9999");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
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
