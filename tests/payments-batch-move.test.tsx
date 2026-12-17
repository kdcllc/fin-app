// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { formatLocalIsoDate } from "../src/core";
import { PaymentsPage } from "../src/pages/PaymentsPage";
import { BookReadOnlyContext } from "../src/book-access";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;
let supplies: number;
let tools: number;
let bank: number;
const ids: Record<string, number> = {};

const month = formatLocalIsoDate(new Date()).slice(0, 7);

async function pay(payee: number, day: string, cents: number, cat: number): Promise<number> {
  return (
    await t.repos.ledger.insertTransaction({
      date: `${month}-${day}`,
      payee_id: payee,
      splits: [
        { account_id: cat, amount_cents: cents },
        { account_id: bank, amount_cents: -cents },
      ],
    })
  ).id;
}

async function categoryOf(txId: number): Promise<number> {
  const rows = await t.db.select<{ account_id: number }>(
    "SELECT account_id FROM splits WHERE transaction_id = ? AND amount_cents > 0",
    [txId],
  );
  return rows[0].account_id;
}

beforeEach(async () => {
  t = openTestDb();
  const root = (await t.repos.ledger.getSystemAccount("root_expense"))?.id as number;
  bank = (await t.repos.accounts.insert({ name: "Everyday", kind: "checking", last4: null })).id;
  supplies = (
    await t.repos.ledger.insertAccount({ name: "Supplies", type: "EXPENSE", parent_id: root })
  ).id;
  tools = (await t.repos.ledger.insertAccount({ name: "Tools", type: "EXPENSE", parent_id: root }))
    .id;
  const acme = (await t.repos.payees.insert({ name: "Acme Hardware" })).id;
  const beta = (await t.repos.payees.insert({ name: "Beta Fuel Stop" })).id;
  ids.a1 = await pay(acme, "01", 1000, supplies);
  ids.a2 = await pay(acme, "02", 2000, supplies);
  ids.b1 = await pay(beta, "03", 3000, supplies);
});
afterEach(() => {
  cleanup();
  t.close();
});

async function openPage(readOnly = false) {
  const user = userEvent.setup();
  render(
    <BookReadOnlyContext.Provider value={readOnly}>
      <PaymentsPage repos={t.repos} />
    </BookReadOnlyContext.Provider>,
  );
  await screen.findByText("Beta Fuel Stop");
  return user;
}

async function pickTools(user: ReturnType<typeof userEvent.setup>, label: string) {
  await user.click(screen.getByRole("button", { name: "Move to category…" }));
  await user.click(await screen.findByRole("radio", { name: /Tools/ }));
  await user.click(await screen.findByRole("button", { name: label }));
}

describe("Payments: move to category", () => {
  it("moves only the filtered, selected rows and Undo restores them", async () => {
    const user = await openPage();
    await user.type(screen.getByLabelText("Search payments"), "Acme");
    await waitFor(() => expect(screen.queryByText("Beta Fuel Stop")).toBeNull());
    await user.click(screen.getByRole("checkbox", { name: /Select all rows/ }));
    expect(screen.getByText("2 selected")).toBeTruthy();
    await pickTools(user, "Move 2 transactions");

    await screen.findByText(/Moved 2 transactions/);
    expect(await categoryOf(ids.a1)).toBe(tools);
    expect(await categoryOf(ids.a2)).toBe(tools);
    // A row hidden by the filter is never moved.
    expect(await categoryOf(ids.b1)).toBe(supplies);
    expect(screen.getByText("Tick transactions to move them to another category.")).toBeTruthy();
    // The list shows the new category without losing the filter.
    expect((screen.getByLabelText("Search payments") as HTMLInputElement).value).toBe("Acme");
    const rows = within(screen.getByRole("table", { name: "Payments" })).getAllByRole("row");
    expect(rows).toHaveLength(3);
    expect(within(rows[1]).getByText("Tools")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Undo" }));
    await screen.findByText(/Undone: 2 transactions restored/);
    expect(await categoryOf(ids.a1)).toBe(supplies);
    expect(await categoryOf(ids.a2)).toBe(supplies);
  });

  it("drops selected rows that a filter hides", async () => {
    const user = await openPage();
    await user.click(screen.getByRole("checkbox", { name: /Select all rows/ }));
    expect(screen.getByText("3 selected")).toBeTruthy();
    await user.type(screen.getByLabelText("Search payments"), "Beta");
    await waitFor(() => expect(screen.getByText("1 selected")).toBeTruthy());
    await pickTools(user, "Move 1 transaction");
    await screen.findByText(/Moved 1 transaction\./);
    expect(await categoryOf(ids.b1)).toBe(tools);
    expect(await categoryOf(ids.a1)).toBe(supplies);
  });

  it("shows no checkboxes or Move action in a read-only book", async () => {
    await openPage(true);
    expect(screen.queryAllByRole("checkbox", { name: /^Select/ })).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Move to category…" })).toBeNull();
  });
});
