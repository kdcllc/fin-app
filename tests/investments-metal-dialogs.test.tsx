// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMetalLocation, createMetalProduct, setSpotPrice } from "../src/core";
import { MetalBuyDialog } from "../src/modules/investments/MetalBuyDialog";
import { openTestDb, type TestDb } from "./support/test-db";

// Invented products, prices and amounts only (CLAUDE.md rule 6).
const OZ = 1_000_000;
const SPOT = 1_000_000;

let t: TestDb;
beforeEach(() => {
  t = openTestDb();
});
afterEach(() => {
  cleanup();
  t.close();
});

describe("MetalBuyDialog", () => {
  it("F9: the preview never prices the new metal with the previous metal's spot on the first render", async () => {
    const user = userEvent.setup();
    await createMetalLocation(t.repos, { name: "Sample Safe" });
    const silver = await createMetalProduct(t.repos, {
      name: "Sample silver round",
      metal: "silver",
      form: "round",
      finenessPpm: 999_000,
      weightUnit: "troy_oz",
      fineWeight: OZ,
    });
    const gold = await createMetalProduct(t.repos, {
      name: "Sample gold bar",
      metal: "gold",
      form: "bar",
      finenessPpm: 999_900,
      weightUnit: "troy_oz",
      fineWeight: OZ,
    });
    await setSpotPrice(t.repos, "silver", { date: "2025-01-10", price: 25 * SPOT });
    render(<MetalBuyDialog repos={t.repos} onClose={vi.fn()} onSaved={vi.fn()} />);
    const dialog = await screen.findByRole("dialog", { name: "Buy metal" });
    const product = within(dialog).getByLabelText("Product") as HTMLSelectElement;
    await waitFor(() => expect(product.value).toBe(String(silver.commodity.id)));
    for (const [label, text] of [
      [/^Date/, "2025-01-10"],
      [/^Pieces/, "2"],
      [/^Total price/, "60"],
    ] as const) {
      const input = within(dialog).getByLabelText(label);
      await user.clear(input);
      await user.type(input, text);
    }
    await waitFor(() => expect(dialog.textContent).toMatch(/Melt at that spot: \$50\.00/));

    // fireEvent flushes the render but not the async spot lookup: this is the first render.
    fireEvent.change(product, { target: { value: String(gold.commodity.id) } });
    expect(product.value).toBe(String(gold.commodity.id));
    expect(dialog.textContent).not.toMatch(/Melt at that spot/);
    expect(dialog.textContent).toMatch(/Enter a spot price/);
    await within(dialog).findByLabelText(/^Spot that day/);
    expect(dialog.textContent).not.toMatch(/Melt at that spot/);
  });
});
