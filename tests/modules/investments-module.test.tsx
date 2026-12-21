// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { getRegister, type LedgerAccount } from "../../src/core";
import { investmentsModule } from "../../src/modules/investments";
import { PortfolioPage } from "../../src/modules/investments/PortfolioPage";
import { SecuritiesPage } from "../../src/modules/investments/SecuritiesPage";
import { openTestDb, type TestDb } from "../support/test-db";

// Invented brokerage, symbol, quantities and prices only (CLAUDE.md rule 6).

let t: TestDb;
beforeEach(() => {
  t = openTestDb();
});
afterEach(() => {
  cleanup();
  t.close();
});

type User = ReturnType<typeof userEvent.setup>;

async function fill(user: User, scope: HTMLElement, label: RegExp, text: string) {
  const input = within(scope).getByLabelText(label);
  await user.clear(input);
  await user.type(input, text);
}

async function holdingAccount(): Promise<LedgerAccount> {
  const found = (await t.repos.ledger.listAccounts()).find((a) => a.commodity_id != null);
  if (found === undefined) throw new Error("no holding account");
  return found;
}

/** Realized gain of the sale: the credit on the Short-term gains account, as a positive number. */
async function realizedGain(): Promise<number> {
  const holding = await holdingAccount();
  const sale = (await getRegister(t.repos.ledger, holding.id)).find((r) => (r.quantity ?? 0) < 0);
  if (sale === undefined) throw new Error("no sale");
  const accounts = await t.repos.ledger.listAccounts();
  const shortTerm = accounts.find((a) => a.name === "Short-term");
  const split = sale.transaction.splits.find((s) => s.account_id === shortTerm?.id);
  return -(split?.amount_cents ?? 0);
}

function holdingRow(): HTMLElement {
  const table = screen.getByRole("table", { name: "Holdings in Sample Brokerage" });
  return within(table).getAllByRole("row")[1];
}

async function setUpBook(user: User) {
  // Brokerage through the setup path (Settings opens Portfolio with {setup: true}).
  const onModuleChanged = vi.fn();
  render(
    <PortfolioPage
      repos={t.repos}
      params={{ setup: true }}
      onOpenPage={vi.fn()}
      onModuleChanged={onModuleChanged}
    />,
  );
  const add = await screen.findByRole("dialog", { name: "Add brokerage account" });
  await fill(user, add, /^Account name/, "Sample Brokerage");
  await user.click(within(add).getByRole("button", { name: "Save" }));
  await waitFor(() => expect(onModuleChanged).toHaveBeenCalledTimes(1));
  expect(await investmentsModule.isActive(t.repos)).toBe(true);
  cleanup();

  // A security with a manual price.
  render(
    <SecuritiesPage repos={t.repos} params={null} onOpenPage={vi.fn()} onModuleChanged={vi.fn()} />,
  );
  const page = await screen.findByRole("heading", { name: "Securities and prices" });
  const root = page.closest("section") as HTMLElement;
  await fill(user, root, /^Symbol/, "exa");
  await fill(user, root, /^Name/, "Example Corp");
  expect((within(root).getByLabelText(/^Quantity decimals/) as HTMLSelectElement).value).toBe("6");
  expect((within(root).getByLabelText(/^Price decimals/) as HTMLSelectElement).value).toBe("6");
  await user.click(within(root).getByRole("button", { name: "Add security" }));
  await screen.findByText("Added EXA.");
  await fill(user, root, /^Price date/, "2025-06-02");
  await fill(user, root, /^Price \*/, "12.5");
  await user.click(within(root).getByRole("button", { name: "Save price" }));
  const history = await screen.findByRole("table", { name: "Price history" });
  await waitFor(() => expect(history.textContent).toContain("2025-06-0212.50manual"));
  cleanup();

  render(
    <PortfolioPage repos={t.repos} params={null} onOpenPage={vi.fn()} onModuleChanged={vi.fn()} />,
  );
  await screen.findByRole("heading", { name: "Sample Brokerage" });
}

async function buyAndSell(user: User) {
  await user.click(screen.getByRole("button", { name: "Buy" }));
  const buy = await screen.findByRole("dialog", { name: "Buy" });
  await waitFor(() =>
    expect((within(buy).getByLabelText(/^Security/) as HTMLSelectElement).value).not.toBe(""),
  );
  await fill(user, buy, /^Date/, "2025-01-02");
  await fill(user, buy, /^Shares/, "10.5");
  await fill(user, buy, /^Price per share/, "10");
  await fill(user, buy, /^Fee/, "1");
  expect(within(buy).getByText(/Total cost:/).textContent).toBe("Total cost: $106.00");
  await user.click(within(buy).getByRole("button", { name: "Save" }));
  await screen.findByText("Bought 10.5 EXA.");
  await waitFor(() =>
    expect(holdingRow().textContent).toBe(
      "EXA10.5$106.0012.50 on 2025-06-02 (manual)$131.25$25.25 (23.82%)",
    ),
  );

  await user.click(screen.getByRole("button", { name: "Sell" }));
  const sell = await screen.findByRole("dialog", { name: "Sell" });
  await waitFor(() =>
    expect((within(sell).getByLabelText(/^Holding/) as HTMLSelectElement).value).not.toBe(""),
  );
  expect((within(sell).getByLabelText(/Oldest first/) as HTMLInputElement).checked).toBe(true);
  await fill(user, sell, /^Date/, "2025-03-03");
  await fill(user, sell, /^Shares/, "4");
  await fill(user, sell, /^Price per share/, "15");
  await user.click(within(sell).getByRole("button", { name: "Save" }));
  await screen.findByText("Sold 4 EXA.");
  await waitFor(() =>
    expect(holdingRow().textContent).toBe(
      "EXA6.5$65.6212.50 on 2025-06-02 (manual)$81.25$15.63 (23.82%)",
    ),
  );
  expect(screen.getByLabelText("Portfolio totals").textContent).toBe(
    "Market value $81.25Unrealized gain $15.63 (23.82%)",
  );
}

describe("Investments module flow", () => {
  it("creates a brokerage, adds a priced security, buys and sells through the dialogs", async () => {
    const user = userEvent.setup();
    await setUpBook(user);
    await buyAndSell(user);
    expect(await realizedGain()).toBe(6000 - 4038);

    await user.click(screen.getByRole("button", { name: "Open EXA details" }));
    const lots = await screen.findByRole("table", { name: "Open lots" });
    await waitFor(() =>
      expect(within(lots).getAllByRole("row")[1].textContent).toBe("2025-01-026.5$65.62"),
    );
    const txs = screen.getByRole("table", { name: "Holding transactions" });
    const rows = within(txs).getAllByRole("row").slice(1);
    expect(rows.map((r) => r.textContent?.slice(0, 13))).toEqual([
      "2025-01-02Buy",
      "2025-03-03Sel",
    ]);
    expect(within(rows[1]).getByText("Delete and record again to change")).toBeTruthy();
  });

  it("editing the buy changes the sale's realized gain; deleting the sale reopens the lot", async () => {
    const user = userEvent.setup();
    await setUpBook(user);
    await buyAndSell(user);
    await user.click(screen.getByRole("button", { name: "Open EXA details" }));
    const txs = await screen.findByRole("table", { name: "Holding transactions" });
    await waitFor(() => expect(within(txs).getAllByRole("row")).toHaveLength(3));

    await user.click(
      within(within(txs).getAllByRole("row")[1]).getByRole("button", { name: "Edit" }),
    );
    const edit = await screen.findByRole("dialog", { name: "Edit Buy" });
    await waitFor(() =>
      expect((within(edit).getByLabelText(/^Total cost/) as HTMLInputElement).value).toBe("106.00"),
    );
    expect((within(edit).getByLabelText(/^Shares/) as HTMLInputElement).value).toBe("10.5");
    await fill(user, edit, /^Total cost/, "126");
    await user.click(within(edit).getByRole("button", { name: "Save" }));
    await screen.findByText("Buy updated.");
    expect(await realizedGain()).toBe(6000 - 4800);
    await waitFor(() =>
      expect(holdingRow().textContent).toBe(
        "EXA6.5$78.0012.50 on 2025-06-02 (manual)$81.25$3.25 (4.17%)",
      ),
    );

    const sellRow = () =>
      within(screen.getByRole("table", { name: "Holding transactions" }))
        .getAllByRole("row")
        .find((r) => r.textContent?.includes("Sell")) as HTMLElement;
    await waitFor(() => expect(sellRow()).toBeTruthy());
    await user.click(within(sellRow()).getByRole("button", { name: "Delete" }));
    const confirm = await screen.findByRole("dialog", { name: "Delete transaction" });
    await user.click(within(confirm).getByRole("button", { name: "Delete" }));
    await screen.findByText("Transaction deleted.");
    const lots = screen.getByRole("table", { name: "Open lots" });
    await waitFor(() =>
      expect(within(lots).getAllByRole("row")[1].textContent).toBe("2025-01-0210.5$126.00"),
    );
    await waitFor(() =>
      expect(holdingRow().textContent).toBe(
        "EXA10.5$126.0012.50 on 2025-06-02 (manual)$131.25$5.25 (4.17%)",
      ),
    );
  });

  it("shows an error from core in the dialog and saves nothing", async () => {
    const user = userEvent.setup();
    await setUpBook(user);
    await user.click(screen.getByRole("button", { name: "Buy" }));
    const buy = await screen.findByRole("dialog", { name: "Buy" });
    await fill(user, buy, /^Shares/, "1.1234567");
    await fill(user, buy, /^Price per share/, "10");
    await user.click(within(buy).getByRole("button", { name: "Save" }));
    expect((await within(buy).findByRole("alert")).textContent).toContain(
      "more than 6 decimal places",
    );
    await fill(user, buy, /^Shares/, "0");
    await user.click(within(buy).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(within(buy).getByRole("alert").textContent).toContain("Quantity must be"),
    );
    expect((await t.repos.ledger.listAccounts()).some((a) => a.commodity_id != null)).toBe(false);
  });
});
