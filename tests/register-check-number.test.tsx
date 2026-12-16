// @vitest-environment jsdom
/**
 * The Register's Check # column: shown for bank and savings accounts only, editable in the entry
 * and edit rows, sortable by number, and kept when a transaction is edited elsewhere.
 * All data is invented; the database is a temp book.
 */
import React from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { getRegister, postTransaction, type LedgerAccount, type Transaction } from "../src/core";
import { RegisterPage } from "../src/pages/RegisterPage";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;
let checking: LedgerAccount;
let savings: LedgerAccount;
let cash: LedgerAccount;
let card: LedgerAccount;
let groceries: LedgerAccount;
let rent: Transaction;
let food: Transaction;
let fuel: Transaction;
let plain: Transaction;

async function sys(role: "root_asset" | "root_liability" | "root_expense") {
  const account = await t.repos.ledger.getSystemAccount(role);
  if (account === null) throw new Error(`missing ${role}`);
  return account;
}

async function spend(
  date: string,
  amount: number,
  from: LedgerAccount,
  checkNumber?: string,
): Promise<Transaction> {
  return postTransaction(t.repos.ledger, {
    date,
    memo: `Spend ${amount}`,
    ...(checkNumber === undefined ? {} : { check_number: checkNumber }),
    splits: [
      { account_id: groceries.id, amount_cents: amount },
      { account_id: from.id, amount_cents: -amount },
    ],
  });
}

beforeEach(async () => {
  t = openTestDb();
  const ledger = t.repos.ledger;
  const asset = (await sys("root_asset")).id;
  checking = await ledger.insertAccount({
    name: "Checking C",
    type: "ASSET",
    subtype: "bank",
    parent_id: asset,
  });
  savings = await ledger.insertAccount({
    name: "Savings C",
    type: "ASSET",
    subtype: "savings",
    parent_id: asset,
  });
  cash = await ledger.insertAccount({
    name: "Cash C",
    type: "ASSET",
    subtype: "cash",
    parent_id: asset,
  });
  card = await ledger.insertAccount({
    name: "Card C",
    type: "LIABILITY",
    subtype: "credit_card",
    parent_id: (await sys("root_liability")).id,
  });
  groceries = await ledger.insertAccount({
    name: "Groceries C",
    type: "EXPENSE",
    parent_id: (await sys("root_expense")).id,
  });
  // Dates are old on purpose; every test clicks "Show all dates" first.
  rent = await spend("2020-01-10", 1000, checking, "101");
  food = await spend("2020-01-12", 2000, checking, "9");
  fuel = await spend("2020-01-14", 3000, checking, "20");
  plain = await spend("2020-01-16", 4000, checking);
});

afterEach(() => {
  cleanup();
  t.close();
});

async function open(account: LedgerAccount) {
  const user = userEvent.setup();
  render(<RegisterPage repos={t.repos} initialAccountId={account.id} />);
  fireEvent.click(await screen.findByRole("button", { name: "Show all dates" }));
  return user;
}

const headers = () => screen.getAllByRole("columnheader").map((h) => h.textContent ?? "");
const rowEl = (tx: Transaction) =>
  document.querySelector(`tr[data-transaction-id="${tx.id}"]`) as HTMLElement;
const balanceTexts = () =>
  [rent, food, fuel, plain].map((tx) => screen.getByTestId(`balance-${tx.id}`).textContent);
/** Transaction ids of the displayed register rows, top to bottom. */
const order = () =>
  [...document.querySelectorAll("tbody tr[data-transaction-id][aria-rowindex]")].map((r) =>
    Number(r.getAttribute("data-transaction-id")),
  );

describe("Check # column visibility", () => {
  it("shows after Date for bank and savings accounts only", async () => {
    for (const [account, shown] of [
      [checking, true],
      [savings, true],
      [cash, false],
      [card, false],
      [groceries, false],
    ] as const) {
      cleanup();
      render(<RegisterPage repos={t.repos} initialAccountId={account.id} />);
      await screen.findByRole("grid", { name: "Register" });
      expect(headers().includes("Check #")).toBe(shown);
      if (shown) expect(headers().slice(0, 2)).toEqual(["Date", "Check #"]);
      expect((screen.queryByLabelText("New check number") !== null) === shown).toBe(true);
    }
  });

  it("shows each row's number", async () => {
    await open(checking);
    await screen.findByTestId(`balance-${rent.id}`);
    expect(within(rowEl(rent)).getByText("101")).toBeTruthy();
    expect(within(rowEl(food)).getByText("9")).toBeTruthy();
  });
});

describe("Check # entry and edit", () => {
  it("posts a typed number, and clears it when the edit empties the field", async () => {
    const user = await open(checking);
    await screen.findByTestId(`balance-${rent.id}`);
    await user.type(screen.getByLabelText("New check number"), " 555 ");
    await user.type(screen.getByLabelText("New transfer"), "Groceries C");
    await user.type(screen.getByLabelText("New withdrawal"), "5.00");
    await user.click(screen.getByRole("button", { name: /^Enter/ }));
    const stored = async () =>
      (await getRegister(t.repos.ledger, checking.id)).find((r) => r.check_number === "555");
    await waitFor(async () => expect(await stored()).toBeDefined());
    const created = (await stored())!;
    expect(created.check_number).toBe("555");

    // Edit that transaction and clear the number.
    const row = (await screen.findByText("555")).closest("tr") as HTMLElement;
    await user.dblClick(row);
    const field = (await screen.findByLabelText("Edit check number")) as HTMLInputElement;
    expect(field.value).toBe("555");
    await user.clear(field);
    await user.click(screen.getByRole("button", { name: /^Enter/ }));
    await waitFor(async () => {
      const after = await t.repos.ledger.getTransaction(created.transaction_id);
      expect(after?.check_number).toBeNull();
    });
  });

  it("rejects a number over 20 characters naming the limit, and posts nothing", async () => {
    const user = await open(checking);
    await screen.findByTestId(`balance-${rent.id}`);
    fireEvent.change(screen.getByLabelText("New check number"), {
      target: { value: "1".repeat(21) },
    });
    await user.type(screen.getByLabelText("New transfer"), "Groceries C");
    await user.type(screen.getByLabelText("New withdrawal"), "5.00");
    await user.click(screen.getByRole("button", { name: /^Enter/ }));
    const alert = await screen.findByText(/at most 20 characters/);
    expect(alert).toBeTruthy();
    expect(screen.getByLabelText("New check number").getAttribute("aria-invalid")).toBe("true");
    expect((await t.repos.ledger.listSplitsForAccount(checking.id)).length).toBe(4);
  });

  it("accepts exactly 20 characters", async () => {
    const user = await open(checking);
    await screen.findByTestId(`balance-${rent.id}`);
    fireEvent.change(screen.getByLabelText("New check number"), {
      target: { value: "2".repeat(20) },
    });
    await user.type(screen.getByLabelText("New transfer"), "Groceries C");
    await user.type(screen.getByLabelText("New withdrawal"), "5.00");
    await user.click(screen.getByRole("button", { name: /^Enter/ }));
    await waitFor(async () =>
      expect((await t.repos.ledger.listSplitsForAccount(checking.id)).length).toBe(5),
    );
  });

  it("edits in the split view too, and the edit row is labelled", async () => {
    const user = await open(checking);
    await screen.findByTestId(`balance-${rent.id}`);
    await user.click(within(rowEl(rent)).getByText("2020-01-10"));
    await user.click(screen.getByRole("button", { name: "Split" }));
    const field = (await screen.findByLabelText("Edit check number")) as HTMLInputElement;
    expect(field.value).toBe("101");
    await user.clear(field);
    await user.type(field, "102");
    await user.click(screen.getByRole("button", { name: /^Enter/ }));
    await waitFor(async () =>
      expect((await t.repos.ledger.getTransaction(rent.id))?.check_number).toBe("102"),
    );
  });

  it("counts the number as an unsaved change in the entry row", async () => {
    const user = await open(checking);
    await screen.findByTestId(`balance-${rent.id}`);
    const enter = screen.getByRole("button", { name: /^Enter/ }) as HTMLButtonElement;
    expect(enter.disabled).toBe(true);
    await user.type(screen.getByLabelText("New check number"), "7");
    expect(enter.disabled).toBe(false);
  });

  it("keeps the number when edited from a register without the column", async () => {
    const user = userEvent.setup();
    render(<RegisterPage repos={t.repos} initialAccountId={groceries.id} />);
    fireEvent.click(await screen.findByRole("button", { name: "Show all dates" }));
    await screen.findByTestId(`balance-${rent.id}`);
    await user.click(within(rowEl(rent)).getByText("2020-01-10"));
    await user.click(screen.getByRole("button", { name: "Edit" }));
    const memo = await screen.findByLabelText("Edit memo");
    await user.clear(memo);
    await user.type(memo, "Renamed");
    await user.click(screen.getByRole("button", { name: /^Enter/ }));
    await waitFor(async () =>
      expect((await t.repos.ledger.getTransaction(rent.id))?.memo).toBe("Renamed"),
    );
    expect((await t.repos.ledger.getTransaction(rent.id))?.check_number).toBe("101");
  });

  it("saves a number on a reconciled transaction", async () => {
    await t.db.execute("UPDATE splits SET reconcile_state = 'y' WHERE transaction_id = ?", [
      rent.id,
    ]);
    const user = await open(checking);
    await screen.findByTestId(`balance-${rent.id}`);
    await user.dblClick(rowEl(rent));
    const field = await screen.findByLabelText("Edit check number");
    await user.clear(field);
    await user.type(field, "103");
    await user.click(screen.getByRole("button", { name: /^Enter/ }));
    await waitFor(async () =>
      expect((await t.repos.ledger.getTransaction(rent.id))?.check_number).toBe("103"),
    );
  });

  it("asks before discarding an edit that changed only the number", async () => {
    const user = await open(checking);
    await screen.findByTestId(`balance-${rent.id}`);
    await user.dblClick(rowEl(rent));
    await user.type(await screen.findByLabelText("Edit check number"), "5");
    await user.click(within(rowEl(food)).getByText("2020-01-12"));
    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect((screen.getByLabelText("Edit check number") as HTMLInputElement).value).toBe("1015");
  });

  it("duplicates with an empty number", async () => {
    const user = await open(checking);
    await screen.findByTestId(`balance-${rent.id}`);
    await user.click(within(rowEl(rent)).getByText("2020-01-10"));
    await user.click(screen.getByRole("button", { name: "Duplicate" }));
    expect((screen.getByLabelText("New check number") as HTMLInputElement).value).toBe("");
  });
});

describe("Check # sort", () => {
  it("cycles ascending, descending and back to date order; empty values last", async () => {
    const user = await open(checking);
    await screen.findByTestId(`balance-${rent.id}`);
    const dateOrder = [rent.id, food.id, fuel.id, plain.id];
    expect(order()).toEqual(dateOrder);
    const header = screen.getByRole("columnheader", { name: /Check #/ });
    expect(header.getAttribute("aria-sort")).toBe("none");
    const button = within(header).getByRole("button", { name: /Check #/ });

    await user.click(button);
    expect(header.getAttribute("aria-sort")).toBe("ascending");
    expect(order()).toEqual([food.id, fuel.id, rent.id, plain.id]);

    await user.click(button);
    expect(header.getAttribute("aria-sort")).toBe("descending");
    expect(order()).toEqual([rent.id, fuel.id, food.id, plain.id]);

    await user.click(button);
    expect(header.getAttribute("aria-sort")).toBe("none");
    expect(order()).toEqual(dateOrder);
  });

  it("keeps each row's own date-order balance and hides the future divider while sorted", async () => {
    const future = await postTransaction(t.repos.ledger, {
      date: "2099-01-01",
      memo: "Far future",
      check_number: "1",
      splits: [
        { account_id: groceries.id, amount_cents: 100 },
        { account_id: checking.id, amount_cents: -100 },
      ],
    });
    const user = await open(checking);
    await screen.findByTestId(`balance-${rent.id}`);
    const before = balanceTexts();
    expect(before).toEqual(["-$10.00", "-$30.00", "-$60.00", "-$100.00"]);
    expect(screen.getByTestId(`balance-${future.id}`).textContent).toBe("-$101.00");
    expect(document.querySelector(".register-row--future-start")).not.toBeNull();

    await user.click(screen.getByRole("button", { name: /Check #/ }));
    expect(order()[0]).toBe(future.id);
    expect(balanceTexts()).toEqual(before);
    expect(screen.getByTestId(`balance-${future.id}`).textContent).toBe("-$101.00");
    expect(document.querySelector(".register-row--future-start")).toBeNull();

    await user.click(screen.getByRole("button", { name: /Check #/ }));
    await user.click(screen.getByRole("button", { name: /Check #/ }));
    expect(document.querySelector(".register-row--future-start")).not.toBeNull();
  });
});
