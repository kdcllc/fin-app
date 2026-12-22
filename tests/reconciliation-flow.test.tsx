// @vitest-environment jsdom
/**
 * End-to-end reconciliation flows across Accounts -> Reconcile -> Register over a
 * real temp book (better-sqlite3 with the production migrations). A small host
 * component wires the pages' `onReconcile` / `onClose` callbacks exactly like App.tsx.
 */
import React, { useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { listHistory, postTransaction, type LedgerAccount, type Transaction } from "../src/core";
import { AccountsPage } from "../src/pages/AccountsPage";
import { ReconcilePage } from "../src/pages/ReconcilePage";
import { RegisterPage } from "../src/pages/RegisterPage";
import { openTestDb, type TestDb } from "./support/test-db";

type HostPage = "accounts" | "register" | "reconcile";

let t: TestDb;
let checking: LedgerAccount;
let card: LedgerAccount;
let opening: Transaction;
let food: Transaction;
let later: Transaction;
let cardFood: Transaction;

async function sys(role: "root_asset" | "root_liability" | "root_expense" | "opening_balances") {
  const account = await t.repos.ledger.getSystemAccount(role);
  if (account === null) throw new Error(`missing ${role}`);
  return account;
}

/**
 * A register opens on the current month. These tests use older dates, so this clicks "Show all
 * dates" as soon as that button is enabled, once per open register (`count` of them).
 */
let showAllEpoch = 0;
afterEach(() => {
  showAllEpoch += 1; // a waiter left over from one test must not click in the next
});

// findBy*/waitFor default to 1 s; under a parallel full run the shell renders slower than that.
configure({ asyncUtilTimeout: 4000 });

function showAllDatesSoon(count = 1) {
  const epoch = showAllEpoch;
  void waitFor(
    () => {
      if (epoch !== showAllEpoch) return;
      const enabled = screen
        .getAllByRole("button", { name: "Show all dates", hidden: true })
        .filter((b) => !(b as HTMLButtonElement).disabled);
      if (enabled.length < count) throw new Error("Show all dates is not ready");
      enabled.forEach((b) => fireEvent.click(b));
    },
    { timeout: 4000 },
  ).catch(() => {});
}

beforeEach(async () => {
  t = openTestDb();
  const ledger = t.repos.ledger;
  checking = await ledger.insertAccount({
    name: "Checking F",
    type: "ASSET",
    subtype: "bank",
    parent_id: (await sys("root_asset")).id,
  });
  card = await ledger.insertAccount({
    name: "Card F",
    type: "LIABILITY",
    subtype: "credit_card",
    parent_id: (await sys("root_liability")).id,
  });
  const groceries = await ledger.insertAccount({
    name: "Groceries F",
    type: "EXPENSE",
    parent_id: (await sys("root_expense")).id,
  });
  const equity = (await sys("opening_balances")).id;
  opening = await postTransaction(ledger, {
    date: "2020-01-02",
    memo: "Opening",
    splits: [
      { account_id: checking.id, amount_cents: 50000 },
      { account_id: equity, amount_cents: -50000 },
    ],
  });
  food = await postTransaction(ledger, {
    date: "2020-02-01",
    memo: "Food",
    splits: [
      { account_id: groceries.id, amount_cents: 3000 },
      { account_id: checking.id, amount_cents: -3000 },
    ],
  });
  later = await postTransaction(ledger, {
    date: "2020-06-01",
    memo: "Later food",
    splits: [
      { account_id: groceries.id, amount_cents: 1000 },
      { account_id: checking.id, amount_cents: -1000 },
    ],
  });
  cardFood = await postTransaction(ledger, {
    date: "2020-02-05",
    memo: "Card food",
    splits: [
      { account_id: groceries.id, amount_cents: 4000 },
      { account_id: card.id, amount_cents: -4000 },
    ],
  });
});

afterEach(() => {
  cleanup();
  t.close();
});

function Host() {
  const [page, setPage] = useState<HostPage>("accounts");
  const [accountId, setAccountId] = useState<number | undefined>(undefined);
  const openRegister = (id: number) => {
    setAccountId(id);
    setPage("register");
  };
  const openReconcile = (id: number) => {
    setAccountId(id);
    setPage("reconcile");
  };
  // The register opens on the current month; these tests use older dates.
  useEffect(() => {
    if (page === "register") showAllDatesSoon();
  }, [page, accountId]);
  return (
    <div>
      <button type="button" onClick={() => setPage("accounts")}>
        Go to Accounts
      </button>
      {page === "accounts" && (
        <AccountsPage repos={t.repos} onOpenRegister={openRegister} onReconcile={openReconcile} />
      )}
      {page === "register" && (
        <RegisterPage repos={t.repos} initialAccountId={accountId} onReconcile={openReconcile} />
      )}
      {page === "reconcile" && accountId !== undefined && (
        <ReconcilePage repos={t.repos} accountId={accountId} onClose={openRegister} />
      )}
    </div>
  );
}

type User = ReturnType<typeof userEvent.setup>;

async function selectAccountRow(user: User, name: string) {
  const label = await screen.findByRole("button", { name });
  await user.click(label.closest("tr") as HTMLElement);
}

async function openReconcileFor(user: User, name: string) {
  await selectAccountRow(user, name);
  await user.click(screen.getByRole("button", { name: "Reconcile" }));
  await screen.findByRole("heading", { level: 1, name: "Reconcile" });
}

/** The Reconciled cell of an Accounts row; its title carries the last-reconciled date. */
const reconciledCell = (accountId: number) =>
  document.querySelector(`tr[data-account-id="${accountId}"] td[title]`) as HTMLElement;

/** Selects the row and opens it for inline edit; a reconciled row opens in locked (reconciled) mode. */
async function editRegisterRow(user: User, tx: Transaction) {
  const row = document.querySelector(`tr[data-transaction-id="${tx.id}"]`) as HTMLElement;
  await user.click(within(row).getByText(tx.date));
  await user.click(screen.getByRole("button", { name: "Edit" }));
}

const toolbarButton = (name: string) =>
  within(screen.getByRole("toolbar", { name: "Register actions" })).getByRole("button", { name });

async function startSession(user: User, date: string, balance: string, label = "Start") {
  fireEvent.change(await screen.findByLabelText("Statement date"), { target: { value: date } });
  const input = screen.getByLabelText("Ending balance");
  await user.clear(input);
  await user.type(input, balance);
  await user.click(screen.getByRole("button", { name: label }));
}

async function waitForReconciled(accountId: number) {
  await waitFor(() => expect(reconciledCell(accountId)).not.toBeNull());
  return reconciledCell(accountId);
}

const difference = () => screen.getByTestId("reconcile-difference").textContent;
const finishButton = () => screen.getByRole("button", { name: "Finish" }) as HTMLButtonElement;
const rButton = (tx: Transaction) => {
  const row = document.querySelector(`tr[data-transaction-id="${tx.id}"]`);
  if (row === null) throw new Error(`no register row for transaction ${tx.id}`);
  return within(row as HTMLElement).getByRole("button", { name: /^Reconcile state / });
};

async function splitState(tx: Transaction, accountId: number) {
  const stored = await t.repos.ledger.getTransaction(tx.id);
  return stored!.splits.find((s) => s.account_id === accountId)!.reconcile_state;
}

async function tickOpeningAndFood(user: User) {
  await user.click(await screen.findByLabelText(/Clear 2020-01-02/));
  await waitFor(() => expect(difference()).toBe("-$30.00"));
  await user.click(screen.getByLabelText(/Clear 2020-02-01/));
  await waitFor(() => expect(difference()).toBe("$0.00"));
}

// Slow step named: each flow drives the whole reconciliation screen over a real SQLite book
// (about 0.5-2 s alone); the 5 s default is too tight when the full suite runs in parallel.
describe("reconciliation flow", { timeout: 30_000 }, () => {
  it("Flow A: asset account reconciles, locks rows, un-reconciles, and updates Accounts", async () => {
    const user = userEvent.setup({ delay: null });
    render(<Host />);
    await openReconcileFor(user, "Checking F");
    await startSession(user, "2020-02-15", "470.00");
    await waitFor(() => expect(difference()).toBe("$470.00"));
    expect(finishButton().disabled).toBe(true);
    await tickOpeningAndFood(user);
    await waitFor(() => expect(finishButton().disabled).toBe(false));
    await user.click(finishButton());
    await screen.findByText("Reconciled 2 transactions");
    expect(await splitState(opening, checking.id)).toBe("y");
    expect(await splitState(food, checking.id)).toBe("y");
    expect(await splitState(later, checking.id)).toBe("n");

    // Register shows y on those rows; editing one is refused.
    await user.click(screen.getByRole("button", { name: "Back" }));
    await screen.findByRole("heading", { level: 1, name: "Checking F" });
    await waitFor(() => expect(rButton(food).textContent).toBe("y"));
    expect(rButton(opening).textContent).toBe("y");
    expect(rButton(later).textContent).toBe("n");
    await editRegisterRow(user, food);
    expect((screen.getByLabelText("Edit date") as HTMLInputElement).disabled).toBe(true);
    const memo = screen.getByLabelText("Edit memo");
    await user.clear(memo);
    await user.type(memo, "Food edited");
    await user.click(toolbarButton("Enter"));
    // A memo change is allowed on a reconciled row: it saves and the row stays reconciled.
    await waitFor(() => expect(screen.queryByLabelText("Edit memo")).toBeNull());
    await waitFor(async () =>
      expect((await t.repos.ledger.getTransaction(food.id))!.memo).toBe("Food edited"),
    );
    expect(rButton(food).textContent).toBe("y");

    // Accounts: reconciled balance and date.
    await user.click(screen.getByRole("button", { name: "Go to Accounts" }));
    expect((await waitForReconciled(checking.id)).textContent).toBe("$470.00");
    await waitFor(() =>
      expect(reconciledCell(checking.id).title).toBe("Last reconciled 2020-02-15"),
    );

    // Un-reconcile the food row: confirm, becomes c, editable.
    await user.click(screen.getByRole("button", { name: "Checking F" }));
    await screen.findByRole("heading", { level: 1, name: "Checking F" });
    await waitFor(() => expect(rButton(food).textContent).toBe("y"));
    await user.click(rButton(food));
    await user.click(await screen.findByRole("button", { name: "Confirm un-reconcile" }));
    await waitFor(() => expect(rButton(food).textContent).toBe("c"));
    expect(rButton(opening).textContent).toBe("y");
    expect(await splitState(food, checking.id)).toBe("c");
    await editRegisterRow(user, food);
    const memo2 = screen.getByLabelText("Edit memo");
    await user.clear(memo2);
    await user.type(memo2, "Food edited");
    await user.click(toolbarButton("Enter"));
    await waitFor(async () =>
      expect((await t.repos.ledger.getTransaction(food.id))!.memo).toBe("Food edited"),
    );
    expect(await splitState(food, checking.id)).toBe("c");

    // Accounts reflects only the still-reconciled row.
    await user.click(screen.getByRole("button", { name: "Go to Accounts" }));
    await waitFor(() => expect(reconciledCell(checking.id).textContent).toBe("$500.00"));
    expect(reconciledCell(checking.id).title).toBe("Last reconciled 2020-02-15");
  });

  it("Flow B: credit card statement owed is positive and Finish succeeds", async () => {
    const user = userEvent.setup({ delay: null });
    render(<Host />);
    await openReconcileFor(user, "Card F");
    await startSession(user, "2020-02-28", "40.00");
    await screen.findByLabelText(/Clear 2020-02-05/);
    expect(
      within(screen.getByRole("table", { name: "Transactions to reconcile" })).getByText("$40.00"),
    ).toBeTruthy();
    await waitFor(() => expect(difference()).toBe("$40.00"));
    expect(finishButton().disabled).toBe(true);
    await user.click(screen.getByLabelText(/Clear 2020-02-05/));
    await waitFor(() => expect(difference()).toBe("$0.00"));
    await waitFor(() => expect(finishButton().disabled).toBe(false));
    await user.click(finishButton());
    await screen.findByText("Reconciled 1 transaction");
    expect(await splitState(cardFood, card.id)).toBe("y");
    const history = await listHistory(t.repos.ledger, card.id);
    expect(history).toHaveLength(1);
    expect(history[0].ending_balance_cents).toBe(4000);
    await user.click(screen.getByRole("button", { name: "Go to Accounts" }));
    expect((await waitForReconciled(card.id)).textContent).toBe("$40.00");
  });

  it("Flow C: Save and close then reopen keeps values and ticks; later rows hidden until toggled", async () => {
    const user = userEvent.setup({ delay: null });
    render(<Host />);
    await openReconcileFor(user, "Checking F");
    await startSession(user, "2020-02-15", "470.00");
    await user.click(await screen.findByLabelText(/Clear 2020-01-02/));
    await waitFor(() => expect(difference()).toBe("-$30.00"));
    expect(screen.queryByLabelText(/Clear 2020-06-01/)).toBeNull();

    await user.click(screen.getByRole("button", { name: "Save and close" }));
    await screen.findByRole("heading", { level: 1, name: "Checking F" });
    expect(await splitState(opening, checking.id)).toBe("c");
    await user.click(screen.getByRole("button", { name: "Go to Accounts" }));
    await openReconcileFor(user, "Checking F");

    const box = (await screen.findByLabelText(/Clear 2020-01-02/)) as HTMLInputElement;
    expect(box.checked).toBe(true);
    expect((screen.getByLabelText("Statement date") as HTMLInputElement).value).toBe("2020-02-15");
    expect((screen.getByLabelText("Ending balance") as HTMLInputElement).value).toBe("470.00");
    expect((screen.getByLabelText(/Clear 2020-02-01/) as HTMLInputElement).checked).toBe(false);
    await waitFor(() => expect(difference()).toBe("-$30.00"));
    expect(screen.getByRole("button", { name: "Update" })).toBeTruthy();
    expect(screen.queryByLabelText(/Clear 2020-06-01/)).toBeNull();

    await user.click(screen.getByLabelText("Show transactions after the statement date"));
    const laterBox = (await screen.findByLabelText(/Clear 2020-06-01/)) as HTMLInputElement;
    expect(laterBox.disabled).toBe(true);
    expect(laterBox.checked).toBe(false);
    expect(difference()).toBe("-$30.00");
  });

  it("Flow D: unsaved edits to the statement values keep Finish disabled until Update", async () => {
    const user = userEvent.setup({ delay: null });
    render(<Host />);
    await openReconcileFor(user, "Checking F");
    await startSession(user, "2020-02-15", "480.00");
    await user.click(await screen.findByLabelText(/Clear 2020-01-02/));
    await waitFor(() => expect(difference()).toBe("-$20.00"));
    await user.click(screen.getByLabelText(/Clear 2020-02-01/));
    await waitFor(() => expect(difference()).toBe("$10.00"));
    expect(finishButton().disabled).toBe(true);

    // Unsaved edit makes the preview difference 0, but the stored row still says 480.00.
    const input = screen.getByLabelText("Ending balance");
    await user.clear(input);
    await user.type(input, "470.00");
    await waitFor(() => expect(difference()).toBe("$0.00"));
    expect(finishButton().disabled).toBe(true);

    await user.click(screen.getByRole("button", { name: "Update" }));
    await waitFor(() => expect(finishButton().disabled).toBe(false));
    await user.click(finishButton());
    await screen.findByText("Reconciled 2 transactions");
    const history = await listHistory(t.repos.ledger, checking.id);
    expect(history[0].ending_balance_cents).toBe(47000);
  });

  it("Flow D: a later-dated cleared split never affects the balance and stays c after Finish", async () => {
    await t.repos.ledger.setSplitStates(checking.id, later.id, ["n"], "c");
    const user = userEvent.setup({ delay: null });
    render(<Host />);
    await openReconcileFor(user, "Checking F");
    await startSession(user, "2020-02-15", "470.00");
    await waitFor(() => expect(difference()).toBe("$470.00"));
    await tickOpeningAndFood(user);
    await waitFor(() => expect(finishButton().disabled).toBe(false));

    await user.click(screen.getByLabelText("Show transactions after the statement date"));
    const laterBox = (await screen.findByLabelText(/Clear 2020-06-01/)) as HTMLInputElement;
    expect(laterBox.checked).toBe(true);
    expect(difference()).toBe("$0.00");

    await user.click(finishButton());
    await screen.findByText("Reconciled 2 transactions");
    expect(await splitState(later, checking.id)).toBe("c");
    expect(await splitState(opening, checking.id)).toBe("y");
    expect(await splitState(food, checking.id)).toBe("y");
  });
});
