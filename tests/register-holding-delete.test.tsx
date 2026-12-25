// @vitest-environment jsdom
import { useState } from "react";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addHolding, createBrokerageAccount, recordBuy, recordSell } from "../src/core";
import type { Repositories } from "../src/core";
import { AccountChangesContext } from "../src/account-changes";
import { RegisterPage } from "../src/pages/RegisterPage";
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
  return { holding, buy, sell };
}

describe("deleting a holding-account transaction the page no longer shows", () => {
  it("goes through the investments editor, so the lots are rebuilt", async () => {
    const user = userEvent.setup();
    const { holding, sell } = await bookWithHolding();
    // The register list hides the sell once `hidden` is set, as if another page had moved it out
    // of view while the confirm dialog was open; it still exists in the book.
    let hidden: number | null = null;
    const repos: Repositories = {
      ...t.repos,
      ledger: {
        ...t.repos.ledger,
        listSplitsForAccount: async (
          ...args: Parameters<typeof t.repos.ledger.listSplitsForAccount>
        ) =>
          (await t.repos.ledger.listSplitsForAccount(...args)).filter(
            (s) => s.transaction_id !== hidden,
          ),
      },
    };
    let bump: () => void = () => {};
    function Harness() {
      const [version, setVersion] = useState(0);
      bump = () => setVersion((v) => v + 1);
      return (
        <AccountChangesContext.Provider value={{ version, notify: () => {} }}>
          <RegisterPage repos={repos} initialAccountId={holding.id} />
        </AccountChangesContext.Provider>
      );
    }
    render(<Harness />);
    await user.click(await screen.findByRole("button", { name: "Show all dates" }));
    await user.click(await screen.findByTestId(`shares-${sell.id}`));
    await user.click(screen.getByRole("button", { name: /^Delete/ }));
    const confirm = await screen.findByRole("dialog", { name: "Delete transaction" });

    // Precondition: the sell is still booked and has consumed part of the buy lot.
    expect(await t.repos.ledger.getTransaction(sell.id)).not.toBeNull();
    const lot = (await t.repos.lots.listOpenByAccount(holding.id))[0];
    expect(await t.repos.lots.listAssignmentsByLot(lot.id)).toHaveLength(1);

    hidden = sell.id;
    act(() => bump());
    await waitFor(() => expect(screen.queryByTestId(`shares-${sell.id}`)).toBeNull());
    // Precondition: the page no longer holds the transaction, yet the confirm dialog is open.
    expect(screen.getByRole("dialog", { name: "Delete transaction" })).toBe(confirm);

    await user.click(within(confirm).getByRole("button", { name: "Confirm delete" }));
    expect(await screen.findByText("Transaction deleted.")).toBeTruthy();
    expect(screen.queryByText(/This is an investment transaction/)).toBeNull();
    expect(await t.repos.ledger.getTransaction(sell.id)).toBeNull();
    expect(await t.repos.lots.listAssignmentsByLot(lot.id)).toEqual([]);
  });
});
