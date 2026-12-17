// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { formatLocalIsoDate } from "../src/core";
import { RegisterPage } from "../src/pages/RegisterPage";
import { BookReadOnlyContext } from "../src/book-access";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;
let bank: number;
let other: number;
let supplies: number;
let tools: number;
const ids: Record<string, number> = {};
const month = formatLocalIsoDate(new Date()).slice(0, 7);

async function spend(account: number, date: string, cents: number): Promise<number> {
  return (
    await t.repos.ledger.insertTransaction({
      date,
      payee_id: null,
      splits: [
        { account_id: supplies, amount_cents: cents },
        { account_id: account, amount_cents: -cents },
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
  other = (await t.repos.accounts.insert({ name: "Spare", kind: "checking", last4: null })).id;
  supplies = (
    await t.repos.ledger.insertAccount({ name: "Supplies", type: "EXPENSE", parent_id: root })
  ).id;
  tools = (await t.repos.ledger.insertAccount({ name: "Tools", type: "EXPENSE", parent_id: root }))
    .id;
  ids.one = await spend(bank, `${month}-05`, 1100);
  ids.two = await spend(bank, `${month}-06`, 2200);
  ids.three = await spend(bank, `${month}-07`, 3300);
  ids.elsewhere = await spend(other, `${month}-08`, 4400);
});
afterEach(() => {
  cleanup();
  t.close();
});

async function openRegister(readOnly = false) {
  const user = userEvent.setup();
  render(
    <BookReadOnlyContext.Provider value={readOnly}>
      <RegisterPage repos={t.repos} initialAccountId={bank} />
    </BookReadOnlyContext.Provider>,
  );
  await waitFor(
    () => expect(document.querySelector(`tr[data-transaction-id="${ids.one}"]`)).not.toBeNull(),
    {
      timeout: 4000,
    },
  );
  return user;
}

describe("Register: move to category", () => {
  it("is off by default: no checkboxes until Select is turned on", async () => {
    const user = await openRegister();
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Move to category…" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Select" }));
    expect(screen.getAllByRole("checkbox").length).toBeGreaterThan(3);
  });

  it("moves the ticked transactions, keeps the others, and Undo restores them", async () => {
    const user = await openRegister();
    await user.click(screen.getByRole("button", { name: "Select" }));
    await user.click(screen.getByRole("checkbox", { name: `Select transaction on ${month}-05` }));
    await user.click(screen.getByRole("checkbox", { name: `Select transaction on ${month}-06` }));
    expect(screen.getByText("2 selected")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Move to category…" }));
    await user.click(await screen.findByRole("radio", { name: /Tools/ }));
    await user.click(await screen.findByRole("button", { name: "Move 2 transactions" }));

    await screen.findByText(/Moved 2 transactions/);
    expect(await categoryOf(ids.one)).toBe(tools);
    expect(await categoryOf(ids.two)).toBe(tools);
    expect(await categoryOf(ids.three)).toBe(supplies);
    expect(await categoryOf(ids.elsewhere)).toBe(supplies);
    await waitFor(() => expect(screen.queryByText("2 selected")).toBeNull());
    // The register is still showing its rows after the reload.
    expect(document.querySelector(`tr[data-transaction-id="${ids.three}"]`)).not.toBeNull();

    await user.click(screen.getByRole("button", { name: "Undo" }));
    await screen.findByText(/Undone: 2 transactions restored/);
    expect(await categoryOf(ids.one)).toBe(supplies);
    expect(await categoryOf(ids.two)).toBe(supplies);
  });

  it("header box selects all shown rows and Clear empties the selection", async () => {
    const user = await openRegister();
    await user.click(screen.getByRole("button", { name: "Select" }));
    await user.click(screen.getByRole("checkbox", { name: "Select all transactions shown" }));
    expect(screen.getByText("3 selected")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Clear" }));
    expect(screen.queryByText("3 selected")).toBeNull();
  });

  it("switching the account clears the selection for good", async () => {
    const user = userEvent.setup();
    render(<RegisterPage repos={t.repos} />);
    const picker = await screen.findByLabelText("Register account");
    await user.selectOptions(picker, String(bank));
    await user.click(await screen.findByRole("button", { name: "Select" }));
    const name = `Select transaction on ${month}-05`;
    await user.click(await screen.findByRole("checkbox", { name }));
    expect(screen.getByText("1 selected")).toBeTruthy();
    await user.selectOptions(picker, String(other));
    await screen.findByRole("checkbox", { name: `Select transaction on ${month}-08` });
    expect(screen.queryByText("1 selected")).toBeNull();
    await user.selectOptions(picker, String(bank));
    const box = (await screen.findByRole("checkbox", { name })) as HTMLInputElement;
    expect(box.checked).toBe(false);
  });

  it("has no Select button in a read-only book", async () => {
    await openRegister(true);
    expect(screen.queryByRole("button", { name: "Select" })).toBeNull();
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
  });
});
