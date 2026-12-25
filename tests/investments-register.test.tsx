// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  addHolding,
  createBrokerageAccount,
  recordBuy,
  recordSell,
  setModuleInstalled,
} from "../src/core";
import { investmentsModule } from "../src/modules/investments";
import { PortfolioCard } from "../src/modules/investments/PortfolioCard";
import { RegisterPage } from "../src/pages/RegisterPage";
import { sidebarGroups } from "../src/shell/page-registry";
import { addAccount } from "./support/entities-fixture";
import { openTestDb, type TestDb } from "./support/test-db";

// Invented brokerage, symbol, quantities and prices only (CLAUDE.md rule 6).
const SH = 1_000_000;

let t: TestDb;
beforeEach(() => {
  t = openTestDb();
});
afterEach(() => {
  cleanup();
  t.close();
});

async function bookWithHolding() {
  const b = await createBrokerageAccount(t.repos, { name: "Sample Brokerage", kind: "brokerage" });
  const c = await t.repos.commodities.create({
    kind: "stock",
    name: "Example Corp",
    symbol: "EXA",
  });
  const holding = await addHolding(t.repos, b.account.id, c.id);
  const buy = await recordBuy(t.repos, {
    holdingAccountId: holding.id,
    date: "2026-01-02",
    quantity: 10.5 * SH,
    costCents: 10_500,
    feeCents: 100,
  });
  const sell = await recordSell(t.repos, {
    holdingAccountId: holding.id,
    date: "2026-03-03",
    quantity: 4 * SH,
    proceedsCents: 6_000,
  });
  return { b, holding, buy, sell };
}

const headers = () =>
  within(screen.getByRole("grid", { name: "Register" }))
    .getAllByRole("columnheader")
    .map((h) => h.textContent);

describe("register on a holding account", () => {
  it("shows Shares, Price and Share balance, hides the entry row and routes Edit to the module", async () => {
    const user = userEvent.setup();
    const { holding, buy, sell } = await bookWithHolding();
    render(<RegisterPage repos={t.repos} initialAccountId={holding.id} />);
    await user.click(await screen.findByRole("button", { name: "Show all dates" }));
    await screen.findByTestId(`shares-${buy.id}`);
    expect(headers().slice(-3)).toEqual(["Shares", "Price", "Share balance"]);
    expect(screen.getByTestId(`shares-${buy.id}`).textContent).toBe("10.5");
    // 106.00 / 10.5 = 10.0952380... per share, rounded half away at six decimals.
    expect(screen.getByTestId(`price-${buy.id}`).textContent).toBe("10.095238");
    expect(screen.getByTestId(`share-balance-${buy.id}`).textContent).toBe("10.5");
    expect(screen.getByTestId(`shares-${sell.id}`).textContent).toBe("-4");
    expect(screen.getByTestId(`share-balance-${sell.id}`).textContent).toBe("6.5");
    const grid = screen.getByRole("grid", { name: "Register" });
    expect(within(grid).getAllByRole("row")).toHaveLength(3);

    await user.click(screen.getByTestId(`shares-${sell.id}`));
    expect((screen.getByRole("button", { name: /^Duplicate/ }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    await user.click(screen.getByRole("button", { name: /^Edit$/ }));
    const sellEdit = await screen.findByRole("dialog", { name: "Edit Sell" });
    await waitFor(() =>
      expect((within(sellEdit).getByLabelText(/^Proceeds/) as HTMLInputElement).value).toBe(
        "60.00",
      ),
    );
    await user.click(within(sellEdit).getByRole("button", { name: "Cancel" }));

    await user.dblClick(screen.getByTestId(`shares-${buy.id}`));
    const edit = await screen.findByRole("dialog", { name: "Edit Buy" });
    await waitFor(() =>
      expect((within(edit).getByLabelText(/^Total cost/) as HTMLInputElement).value).toBe("106.00"),
    );
    await user.clear(within(edit).getByLabelText(/^Total cost/));
    await user.type(within(edit).getByLabelText(/^Total cost/), "126");
    await user.click(within(edit).getByRole("button", { name: "Save" }));
    // An edit replaces the transaction (new id); the buy is still the first row.
    await waitFor(() => expect(screen.getAllByTestId(/^price-/)[0].textContent).toBe("12.00"));
  });

  it("deletes an investment transaction from the register and rebuilds the lots", async () => {
    const user = userEvent.setup();
    const { holding, sell } = await bookWithHolding();
    render(<RegisterPage repos={t.repos} initialAccountId={holding.id} />);
    await user.click(await screen.findByRole("button", { name: "Show all dates" }));
    await screen.findByTestId(`shares-${sell.id}`);
    await user.click(screen.getByTestId(`shares-${sell.id}`));
    await user.click(screen.getByRole("button", { name: /^Delete/ }));
    const confirm = await screen.findByRole("dialog", { name: "Delete transaction" });
    await user.click(within(confirm).getByRole("button", { name: "Confirm delete" }));
    await waitFor(() => expect(screen.queryByTestId(`shares-${sell.id}`)).toBeNull());
    const open = await t.repos.lots.listOpenByAccount(holding.id);
    expect(open.map((l) => l.quantity)).toEqual([10.5 * SH]);
    expect(await t.repos.lots.listAssignmentsByLot(open[0].id)).toEqual([]);
  });
});

describe("the Investments module removed from the book", () => {
  const REFUSAL = /This is an investment transaction/;

  it("uses the generic path, shows the core refusal on delete, and keeps Duplicate disabled", async () => {
    const user = userEvent.setup();
    const { holding, sell } = await bookWithHolding();
    await setModuleInstalled(t.repos.bookSettings, "investments", false);
    render(<RegisterPage repos={t.repos} initialAccountId={holding.id} />);
    await user.click(await screen.findByRole("button", { name: "Show all dates" }));
    await screen.findByTestId(`shares-${sell.id}`);
    await user.click(screen.getByTestId(`shares-${sell.id}`));
    expect((screen.getByRole("button", { name: /^Duplicate/ }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    await user.click(screen.getByRole("button", { name: /^Delete/ }));
    const confirm = await screen.findByRole("dialog", { name: "Delete transaction" });
    await user.click(within(confirm).getByRole("button", { name: "Confirm delete" }));
    expect(await screen.findByText(REFUSAL)).toBeTruthy();
    expect(await t.repos.ledger.getTransaction(sell.id)).not.toBeNull();
    // No module dialog opened for an edit either.
    await user.click(screen.getByRole("button", { name: /^Edit in dialog$/ }));
    expect(screen.queryByRole("dialog", { name: "Edit Sell" })).toBeNull();
  });
});

describe("an empty holding account", () => {
  it("points to Portfolio instead of offering the hidden entry row", async () => {
    const b = await createBrokerageAccount(t.repos, {
      name: "Sample Brokerage",
      kind: "brokerage",
    });
    const c = await t.repos.commodities.create({
      kind: "stock",
      name: "Example Corp",
      symbol: "EXA",
    });
    const holding = await addHolding(t.repos, b.account.id, c.id);
    render(<RegisterPage repos={t.repos} initialAccountId={holding.id} />);
    await screen.findByText("Investment transactions are recorded from Investments › Portfolio.");
    // Only the toolbar's disabled button remains; the empty state offers none.
    const adds = screen.queryAllByRole("button", { name: "Add transaction" });
    expect(adds.every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
    expect(screen.queryByText(/Add a transaction in the entry row/)).toBeNull();
  });
});

describe("a book without investments", () => {
  it("keeps Investments active when the only brokerage is closed (so it can still be deleted)", async () => {
    const b = await createBrokerageAccount(t.repos, {
      name: "Sample Brokerage",
      kind: "brokerage",
    });
    await t.repos.ledger.updateAccount(b.account.id, { archived: true });
    expect(await investmentsModule.install?.hasData(t.repos)).toBe(true);
    const active = new Set(
      (await investmentsModule.install?.hasData(t.repos)) ? [investmentsModule.id] : [],
    );
    expect(sidebarGroups(active).map((g) => g.label)).toContain("Investments");
  });

  it("is inactive for a book with no brokerage at all", async () => {
    expect(await investmentsModule.install?.hasData(t.repos)).toBe(false);
  });

  it("has no Investments nav group, an unchanged register and no dashboard card", async () => {
    const bank = await addAccount(t, "Main Checking", "ASSET");
    expect(await investmentsModule.install?.hasData(t.repos)).toBe(false);
    const active = new Set(
      (await investmentsModule.install?.hasData(t.repos)) ? [investmentsModule.id] : [],
    );
    expect(sidebarGroups(active).map((g) => g.label)).not.toContain("Investments");

    const { container } = render(<PortfolioCard repos={t.repos} />);
    render(<RegisterPage repos={t.repos} initialAccountId={bank} />);
    await waitFor(() => expect(headers()).toContain("Balance"));
    expect(headers()).not.toContain("Shares");
    expect(headers()).not.toContain("Share balance");
    expect(headers().at(-1)).toBe("Balance");
    await new Promise((r) => setTimeout(r, 50));
    expect(container.textContent).toBe("");
    await expect(
      investmentsModule.install?.hasData({ ...t.repos, investmentAccounts: undefined } as never),
    ).resolves.toBe(false);
  });

  it("shows the dashboard card once a brokerage holds a priced security", async () => {
    const { holding } = await bookWithHolding();
    const account = await t.repos.ledger.getAccount(holding.id);
    await t.repos.prices.upsert({
      commodity_id: account?.commodity_id ?? 0,
      date: "2026-06-02",
      price: 12_500_000,
      source: "manual",
    });
    render(<PortfolioCard repos={t.repos} />);
    const card = await screen.findByRole("region", { name: "Portfolio summary" });
    expect(card.textContent).toContain("$81.25");
    expect(card.textContent).toContain("$15.63");
  });
});
