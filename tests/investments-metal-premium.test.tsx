// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const { openUrlMock } = vi.hoisted(() => ({ openUrlMock: vi.fn(async () => {}) }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: openUrlMock, revealItemInDir: vi.fn() }));

import {
  METAL_DEALERS,
  createMetalLocation,
  createMetalProduct,
  dealerSearchQuery,
  isPriceOutOfDate,
  metalProductValue,
  metalsOverview,
  premiumValueCents,
  priceAgeText,
  recordMetalBuy,
  setSpotPrice,
  updateMetalProduct,
} from "../src/core";
import { MetalPriceDialog } from "../src/modules/investments/MetalPriceDialog";
import { MetalProductDialog } from "../src/modules/investments/MetalProductDialog";
import { openTestDb, type TestDb } from "./support/test-db";

// Invented products, prices and amounts only (CLAUDE.md rule 6).
const OZ = 1_000_000;
const SPOT = 1_000_000;

let t: TestDb;
beforeEach(() => {
  t = openTestDb();
  openUrlMock.mockClear();
});
afterEach(() => {
  cleanup();
  t.close();
});

function sampleCoin(extra: Partial<Parameters<typeof createMetalProduct>[1]> = {}) {
  return createMetalProduct(t.repos, {
    name: "Sample Gold Coin 1 oz",
    metal: "gold",
    form: "coin",
    finenessPpm: 916_700,
    weightUnit: "troy_oz",
    fineWeight: OZ,
    ...extra,
  });
}

describe("premiumValueCents", () => {
  it("adds cents per whole piece, scaled by the quantity scale", () => {
    expect(premiumValueCents(200_000, 2, 1, "per_piece", 8_500)).toBe(217_000);
    // Half a piece at a quantity scale of 10.
    expect(premiumValueCents(100_000, 5, 10, "per_piece", 8_501)).toBe(104_251);
  });

  it("adds basis points of melt, rounding half away from zero", () => {
    expect(premiumValueCents(200_000, 1, 1, "percent", 450)).toBe(209_000);
    expect(premiumValueCents(333, 1, 1, "percent", 150)).toBe(338); // 337.995
  });

  it("takes a negative premium for a buy-back value, never below zero", () => {
    expect(premiumValueCents(200_000, 1, 1, "per_piece", -2_500)).toBe(197_500);
    expect(premiumValueCents(200_000, 1, 1, "percent", -300)).toBe(194_000);
    expect(premiumValueCents(1_000, 1, 1, "per_piece", -5_000)).toBe(0);
  });
});

describe("premium products in the core", () => {
  it("values a product by spot + premium and keeps melt beside it", async () => {
    const made = await sampleCoin({
      valueBy: "premium",
      premiumKind: "per_piece",
      premiumAmount: 8_500,
    });
    await setSpotPrice(t.repos, "gold", { date: "2026-03-01", price: 2_000 * SPOT });
    const v = await metalProductValue(t.repos, {
      commodity: made.commodity,
      product: made.product,
      quantity: 2,
      asOf: "2026-03-02",
    });
    expect(v.valuation).toBe("premium");
    expect(v.meltCents).toBe(400_000);
    expect(v.valueCents).toBe(417_000);
  });

  it("falls back to no value when there is no spot price", async () => {
    const made = await sampleCoin({
      valueBy: "premium",
      premiumKind: "percent",
      premiumAmount: 500,
    });
    const v = await metalProductValue(t.repos, {
      commodity: made.commodity,
      product: made.product,
      quantity: 1,
      asOf: "2026-03-02",
    });
    expect(v.valuation).toBeNull();
    expect(v.valueCents).toBeNull();
  });

  it("shows premium positions in the Metals overview", async () => {
    const made = await sampleCoin({
      valueBy: "premium",
      premiumKind: "percent",
      premiumAmount: 450,
    });
    const loc = await createMetalLocation(t.repos, { name: "Sample Safe" });
    await setSpotPrice(t.repos, "gold", { date: "2026-03-01", price: 2_000 * SPOT });
    await recordMetalBuy(t.repos, {
      date: "2026-03-01",
      locationId: loc.account.id,
      commodityId: made.commodity.id,
      quantity: 1,
      costCents: 215_000,
    });
    const o = await metalsOverview(t.repos, { today: "2026-03-02" });
    const row = o.positions.find((p) => p.commodity.id === made.commodity.id);
    expect(row?.valuation).toBe("premium");
    expect(row?.valueCents).toBe(209_000);
  });

  it("refuses a premium valuation without a premium, half a premium, or a bad dealer link", async () => {
    await expect(sampleCoin({ valueBy: "premium" })).rejects.toThrow(/needs a premium/);
    await expect(sampleCoin({ premiumKind: "percent" })).rejects.toThrow(/kind and its amount/);
    await expect(sampleCoin({ premiumKind: "percent", premiumAmount: 100_001 })).rejects.toThrow(
      /-100% to 1000%/,
    );
    await expect(sampleCoin({ priceUrl: "http://dealer.example/p" })).rejects.toThrow(/https/);
    await expect(sampleCoin({ priceUrl: "not a link" })).rejects.toThrow(/https/);
  });

  it("keeps the premium and the dealer link through an edit that changes something else", async () => {
    const made = await sampleCoin({
      valueBy: "premium",
      premiumKind: "per_piece",
      premiumAmount: -1_500,
      priceUrl: " https://dealer.example/p/1 ",
    });
    expect(made.product.price_url).toBe("https://dealer.example/p/1");
    const edited = await updateMetalProduct(t.repos, made.commodity.id, { valueBy: "melt" });
    expect(edited.product).toMatchObject({
      value_by: "melt",
      premium_kind: "per_piece",
      premium_amount: -1_500,
      price_url: "https://dealer.example/p/1",
    });
  });
});

describe("dealer prices", () => {
  it("stores the dealer with a typed price and refuses it on other sources", async () => {
    const made = await sampleCoin();
    const saved = await t.repos.prices.upsert({
      commodity_id: made.commodity.id,
      date: "2026-03-01",
      price: 2_100 * SPOT,
      source: "manual",
      dealer: " Sample Dealer ",
    });
    expect(saved.dealer).toBe("Sample Dealer");
    await expect(
      t.repos.prices.upsert({
        commodity_id: made.commodity.id,
        date: "2026-03-01",
        price: 1,
        source: "yahoo",
        dealer: "Sample Dealer",
      }),
    ).rejects.toThrow(/Only a price you type/);
    await expect(
      t.repos.prices.upsert({
        commodity_id: made.commodity.id,
        date: "2026-03-02",
        price: 1,
        source: "manual",
        dealer: "x".repeat(61),
      }),
    ).rejects.toThrow(/60 characters/);
  });

  it("tells how old a price is and when it is out of date", () => {
    expect(priceAgeText({ date: "2026-03-10" }, "2026-03-10")).toBe("today");
    expect(priceAgeText({ date: "2026-03-09" }, "2026-03-10")).toBe("yesterday");
    expect(priceAgeText({ date: "2026-02-28" }, "2026-03-10")).toBe("10 days ago");
    expect(isPriceOutOfDate({ date: "2026-03-03" }, "2026-03-10")).toBe(false);
    expect(isPriceOutOfDate({ date: "2026-03-02" }, "2026-03-10")).toBe(true);
  });

  it("builds https search links for each dealer", () => {
    const q = dealerSearchQuery("  Sample  Gold Coin 1 oz ");
    expect(q).toBe("Sample Gold Coin 1 oz");
    for (const d of METAL_DEALERS) {
      const url = new URL(d.searchUrl(q));
      expect(url.protocol).toBe("https:");
      expect(url.searchParams.get("q")).toBe(q);
    }
  });
});

describe("Edit product: Spot + premium and the dealer link", () => {
  it("saves a premium per piece and a dealer link", async () => {
    const made = await sampleCoin();
    const user = userEvent.setup();
    const onSaved = vi.fn();
    render(
      <MetalProductDialog
        repos={t.repos}
        mode={{ kind: "edit", commodity: made.commodity, product: made.product }}
        onClose={vi.fn()}
        onSaved={onSaved}
      />,
    );
    const dialog = await screen.findByRole("dialog", { name: "Edit product" });
    await user.selectOptions(within(dialog).getByLabelText("Value by"), "premium");
    await user.type(within(dialog).getByLabelText("Premium per piece (dollars)"), "85.25");
    await user.type(
      within(dialog).getByLabelText("Dealer link (optional)"),
      "https://dealer.example/p/9",
    );
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(await t.repos.metalProducts.get(made.commodity.id)).toMatchObject({
      value_by: "premium",
      premium_kind: "per_piece",
      premium_amount: 8_525,
      price_url: "https://dealer.example/p/9",
    });
  });

  it("saves a percent premium and asks for a premium when it is blank", async () => {
    const made = await sampleCoin();
    const user = userEvent.setup();
    const onSaved = vi.fn();
    render(
      <MetalProductDialog
        repos={t.repos}
        mode={{ kind: "edit", commodity: made.commodity, product: made.product }}
        onClose={vi.fn()}
        onSaved={onSaved}
      />,
    );
    const dialog = await screen.findByRole("dialog", { name: "Edit product" });
    await user.selectOptions(within(dialog).getByLabelText("Value by"), "premium");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain("Enter the premium");
    await user.selectOptions(within(dialog).getByLabelText("Premium as"), "percent");
    await user.type(within(dialog).getByLabelText("Premium (%)"), "-3.5");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(await t.repos.metalProducts.get(made.commodity.id)).toMatchObject({
      value_by: "premium",
      premium_kind: "percent",
      premium_amount: -350,
    });
  });
});

describe("Check price", () => {
  it("opens the dealer's search in the browser and saves the typed price with the dealer", async () => {
    const made = await sampleCoin({ priceUrl: "https://dealer.example/p/1" });
    const user = userEvent.setup();
    const onSaved = vi.fn();
    render(
      <MetalPriceDialog
        repos={t.repos}
        commodity={made.commodity}
        product={made.product}
        onClose={vi.fn()}
        onSaved={onSaved}
      />,
    );
    const dialog = await screen.findByRole("dialog", { name: "Check price" });
    await user.click(
      within(dialog).getByRole("button", { name: "Search APMEX for Sample Gold Coin 1 oz" }),
    );
    expect(openUrlMock).toHaveBeenCalledWith(
      "https://www.apmex.com/search?q=Sample%20Gold%20Coin%201%20oz",
    );
    expect((within(dialog).getByLabelText("Dealer") as HTMLInputElement).value).toBe("APMEX");

    await user.click(
      within(dialog).getByRole("button", {
        name: "Open your dealer link for Sample Gold Coin 1 oz",
      }),
    );
    expect(openUrlMock).toHaveBeenLastCalledWith("https://dealer.example/p/1");

    await user.type(within(dialog).getByLabelText(/^Price per piece/), "2,150.40");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(onSaved.mock.calls[0][0]).toContain("(APMEX)");
    const [row] = await t.repos.prices.listByCommodity(made.commodity.id);
    expect(row).toMatchObject({ source: "manual", dealer: "APMEX", price: 2_150_400_000 });
  });

  it("starts from the dealer of the last typed price", async () => {
    const made = await sampleCoin();
    await t.repos.prices.upsert({
      commodity_id: made.commodity.id,
      date: "2026-03-01",
      price: 2_000 * SPOT,
      source: "manual",
      dealer: "JM Bullion",
    });
    render(
      <MetalPriceDialog
        repos={t.repos}
        commodity={made.commodity}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    const dialog = await screen.findByRole("dialog", { name: "Check price" });
    await waitFor(() =>
      expect((within(dialog).getByLabelText("Dealer") as HTMLInputElement).value).toBe(
        "JM Bullion",
      ),
    );
    expect(within(dialog).queryByRole("button", { name: /Open your dealer link/ })).toBeNull();
  });
});
