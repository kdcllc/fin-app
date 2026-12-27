// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  METAL_CATALOG,
  addHolding,
  createBrokerageAccount,
  createMetalLocation,
  createMetalProduct,
  defaultProductName,
  ensureMetalSpot,
  recordBuy,
  recordMetalBuy,
  setSpotPrice,
  type Metal,
  type MetalProductCreateInput,
} from "../src/core";
import { MetalProductDialog } from "../src/modules/investments/MetalProductDialog";
import { MetalsPage } from "../src/modules/investments/MetalsPage";
import { PortfolioPage } from "../src/modules/investments/PortfolioPage";
import {
  formatPremiumBp,
  formatWeight,
  parseWeight,
} from "../src/modules/investments/metal-labels";
import { openTestDb, type TestDb } from "./support/test-db";

// Invented locations, products, spot prices and amounts only (CLAUDE.md rule 6). No network:
// the Tauri invoke and the settings store are mocked.

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
type User = ReturnType<typeof userEvent.setup>;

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

const OZ = 1_000_000;
const SPOT = 1_000_000;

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

const pageProps = () => ({
  repos: t.repos,
  onOpenPage: vi.fn(),
  params: null,
  onModuleChanged: vi.fn(),
});

async function fill(user: User, scope: HTMLElement, label: RegExp, text: string) {
  const input = within(scope).getByLabelText(label);
  await user.clear(input);
  await user.type(input, text);
}

async function fillBox(user: User, scope: HTMLElement, name: RegExp, text: string) {
  const input = within(scope).getByRole("textbox", { name });
  await user.clear(input);
  await user.type(input, text);
}

function silver(over: Partial<MetalProductCreateInput> = {}): MetalProductCreateInput {
  return {
    name: "Sample silver round",
    metal: "silver",
    form: "round",
    finenessPpm: 999_000,
    weightUnit: "troy_oz",
    fineWeight: OZ,
    ...over,
  };
}

async function checking(name = "Sample Checking") {
  const root = await t.repos.ledger.getSystemAccount("root_asset");
  return t.repos.ledger.insertAccount({
    name,
    type: "ASSET",
    subtype: "bank",
    parent_id: root!.id,
  });
}

/** A location with one silver product bought on 2025-01-10 (2 pieces, $60.00, spot $25.00). */
async function stocked() {
  const place = await createMetalLocation(t.repos, { name: "Sample Safe" });
  const made = await createMetalProduct(t.repos, silver());
  await setSpotPrice(t.repos, "silver", { date: "2025-01-10", price: 25 * SPOT });
  const buy = await recordMetalBuy(t.repos, {
    date: "2025-01-10",
    locationId: place.account.id,
    commodityId: made.commodity.id,
    quantity: 2,
    costCents: 6_000,
  });
  return { place, made, buy };
}

describe("labels", () => {
  it("formats weights and premiums exactly", () => {
    expect(formatWeight(OZ, "troy_oz")).toBe("1 troy oz");
    expect(formatWeight(100 * OZ, "gram")).toBe("100 g");
    expect(formatWeight(100_000, "troy_oz")).toBe("0.1 troy oz");
    expect(formatPremiumBp(409)).toBe("4.09%");
    expect(formatPremiumBp(-150)).toBe("-1.50%");
    expect(parseWeight("0.5")).toBe(500_000);
    expect(() => parseWeight("0.1234567")).toThrow(/more than 6/);
  });
});

describe("Metals page: product prices link (MET-F11)", () => {
  it("links to Securities and prices for entering a product's own price", async () => {
    await createMetalProduct(t.repos, silver());
    const props = pageProps();
    const user = userEvent.setup();
    render(<MetalsPage {...props} />);
    // The own-price note appears exactly once on the page, with one link inside it.
    const notes = await screen.findAllByText(/To enter a product's own price/);
    expect(notes).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Open Securities and prices" })).toHaveLength(1);
    await user.click(await screen.findByRole("button", { name: "Open Securities and prices" }));
    expect(props.onOpenPage).toHaveBeenCalledWith("investments-securities");
  });

  it("hides the own-price note while there are no products", async () => {
    render(<MetalsPage {...pageProps()} />);
    await screen.findByText(/No metal products yet/);
    expect(screen.queryByRole("button", { name: "Open Securities and prices" })).toBeNull();
    expect(screen.queryByText(/To enter a product's own price/)).toBeNull();
  });

  it("labels a product with no own price instead of a dash", async () => {
    await createMetalProduct(t.repos, silver());
    render(<MetalsPage {...pageProps()} />);
    const products = await screen.findByRole("table", { name: "Metal products" });
    expect(within(products).getByText("No own price")).toBeTruthy();
  });
});

describe("Metals page: locations", () => {
  it("shows the empty state and saves a quick-added location", async () => {
    const user = userEvent.setup();
    render(<MetalsPage {...pageProps()} />);
    await screen.findByText("Add a place where you keep metal");
    await user.click(screen.getByRole("button", { name: "Home safe" }));
    const dialog = await screen.findByRole("dialog", { name: "Add location" });
    expect((within(dialog).getByLabelText(/^Name/) as HTMLInputElement).value).toBe("Home safe");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await screen.findByText("Home safe", { selector: "strong" });
    expect(screen.queryByText("Add a place where you keep metal")).toBeNull();
  });

  it("shows the core refusal when archiving a location that still holds pieces", async () => {
    const user = userEvent.setup();
    await stocked();
    render(<MetalsPage {...pageProps()} />);
    await user.click(await screen.findByRole("button", { name: "Archive Sample Safe" }));
    const dialog = await screen.findByRole("dialog", { name: "Archive location" });
    await user.click(within(dialog).getByRole("button", { name: "Archive" }));
    expect((await within(dialog).findByRole("alert")).textContent).toMatch(/still holds/);
  });
});

describe("Product dialog", () => {
  async function openDialog() {
    const user = userEvent.setup();
    const onSaved = vi.fn();
    render(
      <MetalProductDialog
        repos={t.repos}
        mode={{ kind: "add" }}
        onClose={vi.fn()}
        onSaved={onSaved}
      />,
    );
    const dialog = await screen.findByRole("dialog");
    return { user, dialog, onSaved };
  }

  it("stores a fineness typed in parts per thousand as ppm", async () => {
    const { user, dialog, onSaved } = await openDialog();
    await fill(user, dialog, /^Name/, "Sample bar");
    await user.selectOptions(within(dialog).getByLabelText("Metal"), "gold");
    await fill(user, dialog, /^Fineness/, "916.7");
    expect(within(dialog).getByText("Fineness: 0.9167")).toBeTruthy();
    await fillBox(user, dialog, /^Fine weight/, "1");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const [row] = await t.repos.metalProducts.list();
    expect(row.fineness_ppm).toBe(916_700);
    expect(row.fine_weight).toBe(OZ);
    expect(row.year).toBeNull();
  });

  it("works fine weight out of gross weight and fineness, and says when it rounded", async () => {
    const { user, dialog, onSaved } = await openDialog();
    await fill(user, dialog, /^Name/, "Sample gram bar");
    await user.selectOptions(within(dialog).getByLabelText("Unit"), "gram");
    await user.click(within(dialog).getByRole("radio", { name: "Gross weight and fineness" }));
    await fill(user, dialog, /^Fineness/, "0.999");
    await fillBox(user, dialog, /^Gross weight/, "100");
    const note = await within(dialog).findByText(/^Fine weight: 99\.9 g/);
    expect(note.textContent).not.toMatch(/rounded/);
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const [row] = await t.repos.metalProducts.list();
    expect(row.fine_weight).toBe(99_900_000);
    expect(row.gross_weight).toBe(100 * OZ);
    expect(row.weight_unit).toBe("gram");
  });

  it("shows rounded when the multiplication drops a remainder", async () => {
    const { user, dialog } = await openDialog();
    await user.click(within(dialog).getByRole("radio", { name: "Gross weight and fineness" }));
    await fill(user, dialog, /^Fineness/, "916.7");
    await fillBox(user, dialog, /^Gross weight/, "0.000003");
    expect(
      (await within(dialog).findByText(/^Fine weight: 0\.000003 troy oz/)).textContent,
    ).toMatch(/rounded to 6 decimals/);
  });

  it("refuses a negative gross weight before working out the fine weight", async () => {
    const { user, dialog } = await openDialog();
    await user.click(within(dialog).getByRole("radio", { name: "Gross weight and fineness" }));
    await fill(user, dialog, /^Fineness/, "0.999");
    await fillBox(user, dialog, /^Gross weight/, "-5");
    expect(await within(dialog).findByText("Gross weight must be above zero.")).toBeTruthy();
  });

  it("fills every field from a common product, and the Name follows until edited", async () => {
    const { user, dialog, onSaved } = await openDialog();
    const entry = METAL_CATALOG.find((c) => c.id === "american-gold-eagle-1oz")!;
    await user.selectOptions(
      within(dialog).getByLabelText(/Start from a common product/),
      entry.id,
    );
    expect((within(dialog).getByLabelText("Metal") as HTMLSelectElement).value).toBe("gold");
    expect((within(dialog).getByLabelText("Form") as HTMLSelectElement).value).toBe("coin");
    expect((within(dialog).getByLabelText(/^Fineness/) as HTMLInputElement).value).toBe("0.9167");
    expect((within(dialog).getByLabelText("Unit") as HTMLSelectElement).value).toBe("troy_oz");
    expect(
      (within(dialog).getByRole("textbox", { name: /^Fine weight/ }) as HTMLInputElement).value,
    ).toBe("1");
    expect(
      (within(dialog).getByRole("textbox", { name: /^Gross weight/ }) as HTMLInputElement).value,
    ).toBe("1.0909");
    expect((within(dialog).getByLabelText("Series") as HTMLInputElement).value).toBe(entry.series);
    expect((within(dialog).getByLabelText("Mint") as HTMLInputElement).value).toBe(entry.mint);
    expect((within(dialog).getByLabelText("Country") as HTMLInputElement).value).toBe(
      entry.country,
    );
    const nameBox = within(dialog).getByLabelText(/^Name/) as HTMLInputElement;
    const named = (year: number | null) =>
      defaultProductName({
        year,
        series: entry.series,
        fine_weight: entry.fine_weight,
        weight_unit: entry.weight_unit,
        form: entry.form,
      });
    expect(nameBox.value).toBe(named(null));
    await fill(user, dialog, /^Year/, "2024");
    expect(nameBox.value).toBe(named(2024));
    await user.clear(nameBox);
    await user.type(nameBox, "My eagle");
    await fill(user, dialog, /^Year/, "2025");
    expect(nameBox.value).toBe("My eagle");
    await user.clear(within(dialog).getByLabelText(/^Year/));
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const [row] = await t.repos.metalProducts.list();
    expect(row).toMatchObject({
      metal: "gold",
      fineness_ppm: 916_700,
      fine_weight: OZ,
      gross_weight: 1_090_900,
      series: entry.series,
      mint: entry.mint,
      country: entry.country,
      year: null,
    });
    expect((await t.repos.commodities.get(row.commodity_id))!.name).toBe("My eagle");
  });

  it("shows the saved series, mint, country and year in the Products card", async () => {
    const user = userEvent.setup();
    render(<MetalsPage {...pageProps()} />);
    await user.click(await screen.findByRole("button", { name: "Add product" }));
    const dialog = await screen.findByRole("dialog", { name: "Add product" });
    await user.selectOptions(
      within(dialog).getByLabelText(/Start from a common product/),
      "american-gold-eagle-1oz",
    );
    await fill(user, dialog, /^Year/, "2024");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    const products = await screen.findByRole("table", { name: "Metal products" });
    const row = within(products).getByText(
      /American Gold Eagle · U\.S\. Mint · United States · 2024/,
    );
    expect(row).toBeTruthy();
    expect(within(products).getByText("Collectible")).toBeTruthy();
    expect(within(products).getByText("0.9167")).toBeTruthy();
    expect(within(products).getByText("1 troy oz")).toBeTruthy();
  });
});

describe("Metals page: buy and lots", () => {
  it("buys paid from a checking account with a typed spot and shows melt, premium and ounces", async () => {
    const user = userEvent.setup();
    const place = await createMetalLocation(t.repos, { name: "Sample Safe" });
    await createMetalProduct(t.repos, silver());
    const bank = await checking();
    render(<MetalsPage {...pageProps()} />);
    await user.click(await screen.findByRole("button", { name: "Record purchase" }));
    const dialog = await screen.findByRole("dialog", { name: "Buy metal" });
    await waitFor(() =>
      expect((within(dialog).getByLabelText("Product") as HTMLSelectElement).value).not.toBe(""),
    );
    await fill(user, dialog, /^Date/, "2025-01-10");
    await fill(user, dialog, /^Pieces/, "2");
    await fill(user, dialog, /^Total price/, "60");
    await fill(user, dialog, /^Spot that day/, "25");
    expect(await within(dialog).findByText(/Melt at that spot:/)).toBeTruthy();
    expect(dialog.textContent).toMatch(
      /Melt at that spot: \$50\.00 · Premium: \$10\.00 \(20\.00%\)/,
    );
    await user.selectOptions(within(dialog).getByLabelText("Paid from"), String(bank.id));
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    const byMetal = await screen.findByRole("table", { name: "By metal" });
    const silverRow = await waitFor(() => {
      const r = byMetal.querySelector('tbody [data-metal="silver"]') as HTMLElement | null;
      expect(r).not.toBeNull();
      return r!;
    });
    const cells = [...silverRow.querySelectorAll("td")].map((c) => c.textContent);
    expect(cells).toEqual(["Silver", "2", "2.0000", "$50.00", "$50.00", "$60.00", "$10.00"]);
    const spots = screen.getByRole("table", { name: "Spot prices" });
    expect(within(spots).getByText("$25.00")).toBeTruthy();
    expect(within(spots).getByText("Manual")).toBeTruthy();
    const funding = await t.db.select<{ n: number }>(
      "SELECT COUNT(*) AS n FROM splits WHERE account_id = ?",
      [bank.id],
    );
    expect(funding[0].n).toBe(1);
    expect(place.account.id).toBeGreaterThan(0);
  });

  it("lists lots with their premium and says when a day has no spot price", async () => {
    const user = userEvent.setup();
    const { place, made } = await stocked();
    await recordMetalBuy(t.repos, {
      date: "2025-02-10",
      locationId: place.account.id,
      commodityId: made.commodity.id,
      quantity: 1,
      costCents: 3_100,
    });
    render(<MetalsPage {...pageProps()} />);
    await user.click(await screen.findByRole("button", { name: "Lots of Sample silver round" }));
    const lots = await screen.findByRole("table", { name: "Lots of Sample silver round" });
    const rows = await waitFor(() => {
      const r = [...lots.querySelectorAll(":scope > tbody > tr")];
      expect(r).toHaveLength(2);
      return r.map((x) => [...x.querySelectorAll("td")].map((c) => c.textContent));
    });
    expect(rows[0]).toEqual([
      "2025-01-10",
      "2",
      "2",
      "$60.00",
      "$25.00",
      "$50.00",
      "$10.00",
      "20.00%",
    ]);
    expect(rows[1]).toEqual([
      "2025-02-10",
      "1",
      "1",
      "$31.00",
      "No spot price for that day",
      "—",
      "—",
      "—",
    ]);
  });
});

describe("Metals page: move, spot and values", () => {
  it("moves one piece to another location and never offers a retirement account", async () => {
    const user = userEvent.setup();
    await stocked();
    await createMetalLocation(t.repos, { name: "Second Safe" });
    await createBrokerageAccount(t.repos, {
      name: "Sample IRA",
      kind: "retirement",
      retirementType: "traditional_ira",
    });
    render(<MetalsPage {...pageProps()} />);
    await user.click(await screen.findByRole("button", { name: "Move Sample silver round" }));
    const dialog = await screen.findByRole("dialog", { name: "Move metal" });
    await waitFor(() => expect(within(dialog).getByLabelText("To")).toBeTruthy());
    const options = [...within(dialog).getByLabelText("To").querySelectorAll("option")].map(
      (o) => o.textContent,
    );
    expect(options).toEqual(["Second Safe"]);
    expect(dialog.textContent).toMatch(/A move is not a sale/);
    await fill(user, dialog, /^Pieces/, "1");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    const second = await screen.findByRole("table", { name: "Holdings at Second Safe" });
    const row = await within(second).findByText("Sample silver round");
    const cells = [...row.closest("tr")!.querySelectorAll("td")].map((c) => c.textContent);
    expect(cells[1]).toBe("1");
    const first = screen.getByRole("table", { name: "Holdings at Sample Safe" });
    expect(
      [...within(first).getByText("Sample silver round").closest("tr")!.querySelectorAll("td")][1]
        .textContent,
    ).toBe("1");
  });

  it("changes the melt value when a spot price is set, and values a My prices product at its price", async () => {
    const user = userEvent.setup();
    const { place } = await stocked();
    const own = await createMetalProduct(
      t.repos,
      silver({ name: "Sample proof coin", form: "coin", valueBy: "price" }),
    );
    await recordMetalBuy(t.repos, {
      date: "2025-01-12",
      locationId: place.account.id,
      commodityId: own.commodity.id,
      quantity: 1,
      costCents: 5_000,
    });
    await t.repos.prices.upsert({
      commodity_id: own.commodity.id,
      date: "2025-01-12",
      price: 40 * SPOT,
      source: "manual",
    });
    render(<MetalsPage {...pageProps()} />);
    const holdings = await screen.findByRole("table", { name: "Holdings at Sample Safe" });
    const proof = within(holdings).getByText("Sample proof coin").closest("tr")!;
    expect(proof.textContent).toMatch(/\$40\.00\s*at your price/);
    const round = within(holdings).getByText("Sample silver round").closest("tr")!;
    expect(round.textContent).toMatch(/\$50\.00\s*at melt/);
    await user.click(screen.getByRole("button", { name: "Set spot for Silver" }));
    const dialog = await screen.findByRole("dialog", { name: "Set spot price" });
    expect(dialog.textContent).toMatch(/Manual prices win over live prices/);
    await fill(user, dialog, /^Price per troy oz/, "30");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => {
      const again = screen.getByRole("table", { name: "Holdings at Sample Safe" });
      expect(within(again).getByText("Sample silver round").closest("tr")!.textContent).toMatch(
        /\$60\.00\s*at melt/,
      );
    });
    expect(
      within(screen.getByRole("table", { name: "Spot prices" })).getByText("$30.00"),
    ).toBeTruthy();
  });
});

describe("Metals page: live prices", () => {
  async function oldLiveSpot(metal: Metal) {
    const spot = await ensureMetalSpot(t.repos, metal);
    await t.repos.prices.upsert({
      commodity_id: spot.id,
      date: "2025-01-10",
      price: 25 * SPOT,
      source: "goldprice",
      fetched_at: "2025-01-10T12:00:00Z",
    });
  }

  it("shows a Stale badge and the Refresh prices button when live prices are on and the spot is old", async () => {
    h.store.set("livePrices", { enabled: true });
    await oldLiveSpot("silver");
    render(<MetalsPage {...pageProps()} />);
    const spots = await screen.findByRole("table", { name: "Spot prices" });
    await waitFor(() => expect(within(spots).getByText("Stale")).toBeTruthy());
    expect(within(spots).getByText("goldprice.dev")).toBeTruthy();
    // The shared Refresh prices button now lives on this page (the old Portfolio hint is gone).
    expect(screen.getByRole("button", { name: "Refresh prices" })).toBeTruthy();
    expect(screen.queryByText(/Live prices refresh from Portfolio/)).toBeNull();
    expect(h.invoke.mock.calls.filter(([c]) => String(c).startsWith("price_quotes_"))).toHaveLength(
      0,
    );
  });

  it("shows no badge and makes no bridge call when live prices are off", async () => {
    await oldLiveSpot("silver");
    render(<MetalsPage {...pageProps()} />);
    const spots = await screen.findByRole("table", { name: "Spot prices" });
    await within(spots).findByText("goldprice.dev");
    expect(within(spots).queryByText("Stale")).toBeNull();
    expect(screen.queryByText(/Live prices refresh from Portfolio/)).toBeNull();
    expect(h.invoke).not.toHaveBeenCalled();
  });
});

describe("Portfolio melt label", () => {
  it("says Melt value for a melt product and still says No price for a stock without one", async () => {
    await stocked();
    const brokerage = await createBrokerageAccount(t.repos, {
      name: "Sample Brokerage",
      kind: "brokerage",
    });
    const stock = await t.repos.commodities.create({
      kind: "stock",
      name: "Example Corp",
      symbol: "EXA",
    });
    const holding = await addHolding(t.repos, brokerage.account.id, stock.id);
    await recordBuy(t.repos, {
      holdingAccountId: holding.id,
      date: "2025-01-02",
      quantity: 10 * OZ,
      costCents: 10_000,
    });
    render(<PortfolioPage {...pageProps()} />);
    expect(await screen.findByText("Melt value (spot on 2025-01-10)")).toBeTruthy();
    expect(screen.getByText("No price")).toBeTruthy();
  });
});

describe("Metals page layout", () => {
  it("keeps every table inside a wrapper that scrolls within its card, not the page panel", async () => {
    await stocked();
    render(<MetalsPage {...pageProps()} />);
    const spot = await screen.findByRole("table", { name: "Spot prices" });
    expect((spot.parentElement as HTMLElement).classList.contains("metals-table-scroll")).toBe(
      true,
    );
    expect(document.querySelector(".metals-page")).not.toBeNull();
    // maintenance F4/03a: every top-level table (spot prices, by metal, holdings, products), not
    // only the first one; a table inside another (the lots) scrolls with the wrapper around it.
    await screen.findByRole("table", { name: "Metal products" });
    const tables = [...document.querySelectorAll("table")].filter(
      (table) => table.parentElement?.closest("table") === null,
    );
    expect(tables.length).toBeGreaterThanOrEqual(4);
    for (const table of tables) {
      expect(
        (table.parentElement as HTMLElement).classList.contains("metals-table-scroll"),
        table.getAttribute("aria-label") ?? "table",
      ).toBe(true);
    }
  });
});

describe("Metals page: Products card actions (record purchase, check price)", () => {
  it("shows held pieces and your price with its dealer, and records a purchase from the row", async () => {
    const user = userEvent.setup();
    await createMetalLocation(t.repos, { name: "Sample Safe" });
    await createMetalProduct(t.repos, silver());
    const second = await createMetalProduct(
      t.repos,
      silver({ name: "Sample silver bar 10 oz", form: "bar", fineWeight: 10 * OZ }),
    );
    await t.repos.prices.upsert({
      commodity_id: second.commodity.id,
      date: "2025-01-10",
      price: 300 * SPOT,
      source: "manual",
      dealer: "Sample Dealer",
    });
    render(<MetalsPage {...pageProps()} />);
    const products = await screen.findByRole("table", { name: "Metal products" });
    const row = within(products).getByText("Sample silver bar 10 oz").closest("tr") as HTMLElement;
    expect(row.textContent).toContain("None recorded");
    expect(row.textContent).toContain("$300.00");
    expect(row.textContent).toContain("Sample Dealer,");

    await user.click(
      within(row).getByRole("button", { name: "Record purchase of Sample silver bar 10 oz" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Buy metal" });
    await waitFor(() =>
      expect((within(dialog).getByLabelText("Product") as HTMLSelectElement).value).toBe(
        String(second.commodity.id),
      ),
    );
    await fill(user, dialog, /^Date/, "2025-01-10");
    await fill(user, dialog, /^Pieces/, "3");
    await fill(user, dialog, /^Total price/, "900");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(
        (
          within(screen.getByRole("table", { name: "Metal products" }))
            .getByText("Sample silver bar 10 oz")
            .closest("tr") as HTMLElement
        ).textContent,
      ).not.toContain("None recorded"),
    );

    await user.click(
      within(
        within(screen.getByRole("table", { name: "Metal products" }))
          .getByText("Sample silver bar 10 oz")
          .closest("tr") as HTMLElement,
      ).getByRole("button", { name: "Check price for Sample silver bar 10 oz (product)" }),
    );
    expect(await screen.findByRole("dialog", { name: "Check price" })).toBeTruthy();
  });

  it("tells you to add a location before recording a purchase", async () => {
    const user = userEvent.setup();
    await createMetalProduct(t.repos, silver());
    render(<MetalsPage {...pageProps()} />);
    await user.click(await screen.findByRole("button", { name: "Record purchase" }));
    const dialog = await screen.findByRole("dialog", { name: "Buy metal" });
    expect((await within(dialog).findByRole("alert")).textContent).toContain(
      "Add a location first",
    );
  });
});

describe("Metals page: price precision", () => {
  it("shows a whole-cent spot through Money and a sub-cent price exactly", async () => {
    const { place } = await stocked();
    const own = await createMetalProduct(
      t.repos,
      silver({ name: "Sample tiny token", form: "coin", valueBy: "price" }),
    );
    await recordMetalBuy(t.repos, {
      date: "2025-01-12",
      locationId: place.account.id,
      commodityId: own.commodity.id,
      quantity: 1,
      costCents: 1,
    });
    await t.repos.prices.upsert({
      commodity_id: own.commodity.id,
      date: "2025-01-12",
      price: 4_000,
      source: "manual",
    });
    await setSpotPrice(t.repos, "gold", { date: "2025-01-10", price: 1_234_500 });
    render(<MetalsPage {...pageProps()} />);
    const spots = await screen.findByRole("table", { name: "Spot prices" });
    // Whole cents: formatted by <Money> (its class marks the wiring).
    const whole = await within(spots).findByText("$25.00");
    expect(whole.className).toContain("ui-money");
    // $1.2345 keeps its fraction of a cent.
    expect(within(spots).getByText("$1.2345")).toBeTruthy();
    const holdings = await screen.findByRole("table", { name: "Holdings at Sample Safe" });
    const row = within(holdings).getByText("Sample tiny token").closest("tr")!;
    const yourPrice = row.querySelectorAll("td")[4];
    expect(yourPrice.textContent).toMatch(/^\$0\.004/);
  });
});
