// @vitest-environment jsdom
import React, { useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  deleteTransaction,
  formatLocalIsoDate,
  getRegisterSummary,
  postTransaction,
  type LedgerAccount,
  type Payee,
  type Repositories,
  type Transaction,
} from "../src/core";
import { formatCents } from "../src/ui-format";
import { carrySplits } from "../src/pages/register/helpers";
import { RegisterPage } from "../src/pages/RegisterPage";
import { AccountChangesContext } from "../src/account-changes";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;
let checking: LedgerAccount;
let savings: LedgerAccount;
let card: LedgerAccount;
let groceries: LedgerAccount;
let fuel: LedgerAccount;
let salary: LedgerAccount;
let store: Payee;
let opening: Transaction;
let shop1: Transaction;
let shop2: Transaction;
let cardSpend: Transaction;
let cardPayment: Transaction;

async function sys(
  role: "root_asset" | "root_liability" | "root_expense" | "root_income" | "opening_balances",
) {
  const account = await t.repos.ledger.getSystemAccount(role);
  if (account === null) throw new Error(`missing ${role}`);
  return account;
}

beforeEach(async () => {
  t = openTestDb();
  const ledger = t.repos.ledger;
  checking = await ledger.insertAccount({
    name: "Checking R",
    type: "ASSET",
    subtype: "bank",
    parent_id: (await sys("root_asset")).id,
  });
  savings = await ledger.insertAccount({
    name: "Savings R",
    type: "ASSET",
    subtype: "savings",
    parent_id: (await sys("root_asset")).id,
  });
  card = await ledger.insertAccount({
    name: "Card R",
    type: "LIABILITY",
    subtype: "credit_card",
    parent_id: (await sys("root_liability")).id,
  });
  groceries = await ledger.insertAccount({
    name: "Groceries R",
    type: "EXPENSE",
    parent_id: (await sys("root_expense")).id,
  });
  fuel = await ledger.insertAccount({
    name: "Fuel R",
    type: "EXPENSE",
    parent_id: (await sys("root_expense")).id,
  });
  salary = await ledger.insertAccount({
    name: "Salary R",
    type: "INCOME",
    parent_id: (await sys("root_income")).id,
  });
  store = await t.repos.payees.insert({ name: "Corner Store" });
  await t.repos.payees.insert({ name: "Example Employer" });
  const equity = (await sys("opening_balances")).id;

  // checking: +500.00, -30.00, -20.00 -> 500.00, 470.00, 450.00
  opening = await postTransaction(ledger, {
    date: "2020-01-02",
    memo: "Opening",
    splits: [
      { account_id: checking.id, amount_cents: 50000 },
      { account_id: equity, amount_cents: -50000 },
    ],
  });
  shop1 = await postTransaction(ledger, {
    date: "2020-02-01",
    payee_id: store.id,
    memo: "Food",
    splits: [
      { account_id: groceries.id, amount_cents: 3000 },
      { account_id: checking.id, amount_cents: -3000 },
    ],
  });
  shop2 = await postTransaction(ledger, {
    date: "2020-03-01",
    memo: "More food",
    splits: [
      { account_id: groceries.id, amount_cents: 2000 },
      { account_id: checking.id, amount_cents: -2000 },
    ],
  });
  // card (liability): owes 40.00 after the spend, 30.00 after the payment
  cardSpend = await postTransaction(ledger, {
    date: "2020-02-05",
    memo: "Card food",
    splits: [
      { account_id: groceries.id, amount_cents: 4000 },
      { account_id: card.id, amount_cents: -4000 },
    ],
  });
  cardPayment = await postTransaction(ledger, {
    date: "2020-03-02",
    memo: "Card payment",
    splits: [
      { account_id: card.id, amount_cents: 1000 },
      { account_id: checking.id, amount_cents: -1000 },
    ],
  });
});

afterEach(() => {
  cleanup();
  t.close();
});

/**
 * A register opens on the current month. These tests use older dates, so this clicks "Show all
 * dates" as soon as that button is enabled, once per open register (`count` of them).
 */
let showAllEpoch = 0;
afterEach(() => {
  showAllEpoch += 1; // a waiter left over from one test must not click in the next
});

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

function renderPage(
  initialAccountId?: number,
  onReconcile?: (accountId: number) => void,
  onOpenRegister?: (accountId: number) => void,
) {
  const view = renderPageRaw(initialAccountId, onReconcile, onOpenRegister);
  showAllDatesSoon();
  return view;
}

/** Renders the page as it opens: on the current month, without showing every date. */
function renderPageRaw(
  initialAccountId?: number,
  onReconcile?: (accountId: number) => void,
  onOpenRegister?: (accountId: number) => void,
) {
  return render(
    <RegisterPage
      repos={t.repos}
      initialAccountId={initialAccountId}
      onReconcile={onReconcile}
      onOpenRegister={onOpenRegister}
    />,
  );
}

type User = ReturnType<typeof userEvent.setup>;

function cell(kind: "balance" | "increase" | "decrease", tx: Transaction): string {
  return screen.getByTestId(`${kind}-${tx.id}`).textContent ?? "";
}

function selector(): HTMLSelectElement {
  return screen.getByLabelText("Register account") as HTMLSelectElement;
}

/** Renders the picker variant (no initial account) and chooses an account in it. */
async function renderPicked(user: User, account: LedgerAccount, repos: Repositories = t.repos) {
  const view = render(<RegisterPage repos={repos} />);
  await user.selectOptions(await screen.findByLabelText("Register account"), String(account.id));
  showAllDatesSoon();
  return view;
}

function rowEl(tx: Transaction): HTMLElement {
  const row = document.querySelector(`tr[data-transaction-id="${tx.id}"]`);
  if (row === null) throw new Error(`no register row for transaction ${tx.id}`);
  return row as HTMLElement;
}

async function selectRow(user: User, tx: Transaction) {
  await user.click(within(rowEl(tx)).getByText(tx.date));
}

async function deleteRow(user: User, tx: Transaction) {
  await selectRow(user, tx);
  await user.click(screen.getByRole("button", { name: "Delete" }));
}

async function waitForRow(tx: Transaction) {
  return screen.findByTestId(`balance-${tx.id}`);
}

async function typeInto(user: User, label: string, value: string) {
  const field = screen.getByLabelText(label);
  await user.clear(field);
  if (value !== "") await user.type(field, value);
}

describe("RegisterPage rows", () => {
  it("shows running balances, honoring From/To; the running balance starts before From", async () => {
    const user = userEvent.setup();
    renderPageRaw(checking.id);
    // the register opens on the current month: the 2020 rows are outside it until all dates show
    await user.click(await screen.findByRole("button", { name: "Show all dates" }));
    await waitForRow(opening);
    expect(cell("balance", opening)).toBe("$500.00");
    expect(cell("balance", shop1)).toBe("$470.00");
    expect(cell("balance", shop2)).toBe("$450.00");
    // showing all dates leaves both filters empty (unbounded)
    expect((screen.getByLabelText("From date") as HTMLInputElement).value).toBe("");
    expect((screen.getByLabelText("To date") as HTMLInputElement).value).toBe("");

    await user.type(screen.getByLabelText("From date"), "2020-02-15");
    await waitFor(() => expect(screen.queryByTestId(`balance-${shop1.id}`)).toBeNull());
    expect(cell("balance", shop2)).toBe("$450.00"); // still carries the earlier balance
    expect(screen.queryByTestId(`balance-${opening.id}`)).toBeNull();

    await user.type(screen.getByLabelText("To date"), "2020-03-01");
    await waitFor(() => expect(screen.queryByTestId(`balance-${cardPayment.id}`)).toBeNull());
    expect(cell("balance", shop2)).toBe("$450.00");
  });

  it("shows date, payee, memo, counterpart and cents-formatted amounts", async () => {
    renderPage(checking.id);
    const rowCell = await waitForRow(shop1);
    const row = rowCell.closest("tr") as HTMLElement;
    expect(within(row).getByText("2020-02-01")).toBeTruthy();
    expect(within(row).getByText("Corner Store")).toBeTruthy();
    expect(within(row).getByText("Food")).toBeTruthy();
    expect(within(row).getByText("Groceries R")).toBeTruthy();
    expect(cell("decrease", shop1)).toBe("$30.00");
    expect(cell("increase", shop1)).toBe("");
  });

  it("uses the account's natural sign for increase/decrease/balance (liability)", async () => {
    renderPage(card.id);
    await waitForRow(cardSpend);
    expect(cell("increase", cardSpend)).toBe("$40.00");
    expect(cell("decrease", cardSpend)).toBe("");
    expect(cell("balance", cardSpend)).toBe("$40.00");
    expect(cell("decrease", cardPayment)).toBe("$10.00");
    expect(cell("balance", cardPayment)).toBe("$30.00");
  });

  it("selector lists only non-placeholder accounts", async () => {
    renderPage();
    await screen.findByLabelText("Register account");
    const values = Array.from(selector().options).map((o) => o.value);
    for (const role of [
      "root_asset",
      "root_liability",
      "root_expense",
      "root_income",
      "root_equity",
    ] as const) {
      const root = (await t.repos.ledger.getSystemAccount(role))!;
      expect(values).not.toContain(String(root.id));
    }
    expect(values).toContain(String(checking.id));
    expect(values).toContain(String(salary.id));
  });
});

describe("RegisterPage archived accounts", () => {
  it("lists a closed account with the (closed) marker only after Show closed accounts", async () => {
    await t.repos.ledger.archiveAccount(fuel.id);
    renderPage();
    await screen.findByLabelText("Register account");
    expect(Array.from(selector().options).some((o) => o.value === String(fuel.id))).toBe(false);
    await userEvent.setup().click(screen.getByLabelText("Show closed accounts"));
    const option = Array.from(selector().options).find((o) => o.value === String(fuel.id));
    expect(option?.textContent).toMatch(/Fuel R.*\(closed\)$/);
  });
});

describe("RegisterPage initial account", () => {
  it("shows the initial account's register with its name and path and no picker", async () => {
    renderPage(card.id);
    await waitForRow(cardSpend);
    expect(screen.getByRole("heading", { level: 1, name: "Card R" })).toBeTruthy();
    expect(
      screen.getByText(/Card R/, { selector: ".ui-page-header__subtitle" }).textContent,
    ).toMatch(/Card R$/);
    expect(screen.queryByLabelText("Register account")).toBeNull();
  });

  it("shows the picker and a Choose an account empty state for a placeholder id", async () => {
    const root = await sys("root_expense");
    renderPage(root.id);
    expect(await screen.findByLabelText("Register account")).toBeTruthy();
    expect(screen.getByText("Choose an account")).toBeTruthy();
    expect(screen.queryByRole("grid", { name: "Register" })).toBeNull();
  });

  it("shows the picker (no fallback to a funding account) for a missing or unknown id", async () => {
    const view = renderPage(undefined);
    expect(await screen.findByLabelText("Register account")).toBeTruthy();
    expect(selector().value).toBe("");
    expect(screen.getByText("Choose an account")).toBeTruthy();
    view.unmount();
    renderPage(987654);
    expect(await screen.findByLabelText("Register account")).toBeTruthy();
    expect(screen.getByText("Choose an account")).toBeTruthy();
  });

  it("opens the chosen account's register from the picker", async () => {
    const user = userEvent.setup();
    await renderPicked(user, card);
    await waitForRow(cardSpend);
    expect(screen.getByRole("heading", { level: 1, name: "Card R" })).toBeTruthy();
    expect(screen.getByLabelText("Register account")).toBeTruthy();
  });
});

describe("RegisterPage grid", () => {
  function headers(): string[] {
    return screen.getAllByRole("columnheader").map((h) => h.textContent ?? "");
  }

  it("shows D8 columns with Deposit/Withdrawal for a bank account", async () => {
    renderPage(checking.id);
    await waitForRow(opening);
    expect(screen.getByRole("grid", { name: "Register" })).toBeTruthy();
    expect(headers()).toEqual([
      "Date",
      "Check #",
      "Description",
      "Memo",
      "Transfer",
      "R",
      "Deposit",
      "Withdrawal",
      "Balance",
    ]);
    expect(cell("increase", opening)).toBe("$500.00");
    expect(cell("decrease", shop1)).toBe("$30.00");
  });

  it("uses Payment/Charge columns for a credit card with charges in the second column", async () => {
    renderPage(card.id);
    await waitForRow(cardSpend);
    expect(headers().slice(5, 7)).toEqual(["Payment", "Charge"]);
    const cells = within(rowEl(cardSpend)).getAllByRole("gridcell");
    expect(cells[6].textContent).toBe("$40.00");
    expect(cells[5].textContent).toBe("");
  });

  it.each([
    ["Savings R", "savings", ["Deposit", "Withdrawal"]],
    ["Groceries R", "groceries", ["Expense", "Rebate"]],
    ["Salary R", "salary", ["Charge", "Income"]],
  ])("labels amount columns for %s", async (_name, key, expected) => {
    const account = { savings, groceries, salary }[key as "savings" | "groceries" | "salary"];
    renderPage(account.id);
    await screen.findByRole("grid", { name: "Register" });
    // Savings also shows the Check # column after Date, which moves the amount columns by one.
    const first = key === "savings" ? 6 : 5;
    expect(headers().slice(first, first + 2)).toEqual(expected);
  });

  it("labels other liabilities Payment/Increase and equity Decrease/Increase", async () => {
    const loan = await t.repos.ledger.insertAccount({
      name: "Loan R",
      type: "LIABILITY",
      subtype: "loan",
      parent_id: (await sys("root_liability")).id,
    });
    const equity = await sys("opening_balances");
    const view = renderPage(loan.id);
    await screen.findByRole("grid", { name: "Register" });
    expect(headers().slice(5, 7)).toEqual(["Payment", "Increase"]);
    view.unmount();
    renderPage(equity.id);
    await screen.findByRole("grid", { name: "Register" });
    expect(headers().slice(5, 7)).toEqual(["Decrease", "Increase"]);
  });

  it("shows negative balances with a minus sign in the negative style", async () => {
    const overdraft = await postTransaction(t.repos.ledger, {
      date: "2020-05-01",
      memo: "Overdraft",
      splits: [
        { account_id: groceries.id, amount_cents: 100000 },
        { account_id: checking.id, amount_cents: -100000 },
      ],
    });
    renderPage(checking.id);
    await waitForRow(overdraft);
    expect(cell("balance", overdraft)).toBe("-$560.00");
    expect(
      screen.getByTestId(`balance-${overdraft.id}`).querySelector(".ui-money--negative"),
    ).not.toBeNull();
  });

  it("selects a row on click and moves the selection with Up/Down", async () => {
    const user = userEvent.setup();
    const original = Element.prototype.scrollIntoView;
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;
    try {
      renderPage(checking.id);
      await waitForRow(opening);
      expect(rowEl(opening).getAttribute("aria-selected")).toBe("false");
      await user.click(within(rowEl(shop1)).getByText("2020-02-01"));
      expect(rowEl(shop1).getAttribute("aria-selected")).toBe("true");
      rowEl(shop1).focus();
      await user.keyboard("{ArrowDown}");
      expect(rowEl(shop2).getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(rowEl(shop2));
      expect(scrollSpy.mock.contexts).toContain(rowEl(shop2));
    } finally {
      Element.prototype.scrollIntoView = original;
    }
    await user.keyboard("{ArrowUp}{ArrowUp}");
    expect(rowEl(opening).getAttribute("aria-selected")).toBe("true");
  });

  it("marks future rows and draws a separator before the first one", async () => {
    const future1 = await postTransaction(t.repos.ledger, {
      date: "2099-01-01",
      memo: "Far future",
      splits: [
        { account_id: groceries.id, amount_cents: 100 },
        { account_id: checking.id, amount_cents: -100 },
      ],
    });
    const future2 = await postTransaction(t.repos.ledger, {
      date: "2099-02-01",
      memo: "Farther future",
      splits: [
        { account_id: groceries.id, amount_cents: 100 },
        { account_id: checking.id, amount_cents: -100 },
      ],
    });
    renderPage(checking.id);
    await waitForRow(future2);
    expect(rowEl(future1).className).toContain("register-row--future-start");
    expect(rowEl(future2).className).toContain("register-row--future");
    expect(rowEl(future2).className).not.toContain("register-row--future-start");
    expect(rowEl(shop2).className).not.toContain("register-row--future");
  });

  it("shows an empty state when the range has no transactions", async () => {
    const user = userEvent.setup();
    renderPage(checking.id);
    await waitForRow(opening);
    await user.type(screen.getByLabelText("From date"), "2030-01-01");
    // the account has transactions on other dates, so the empty range says so
    expect(
      await screen.findByText("No transactions in the shown dates", {}, { timeout: 5000 }),
    ).toBeTruthy();
  });
});

describe("RegisterPage toolbar", () => {
  const toolbar = () => screen.getByRole("toolbar", { name: "Register actions" });
  const button = (name: string) =>
    within(toolbar()).getByRole("button", { name }) as HTMLButtonElement;

  it("disables selection-dependent buttons until a row is selected", async () => {
    const user = userEvent.setup();
    renderPage(checking.id, vi.fn(), vi.fn());
    await waitForRow(shop1);
    for (const name of ["Edit", "Delete", "Duplicate", "Jump"]) {
      expect(button(name).disabled).toBe(true);
    }
    await selectRow(user, shop1);
    for (const name of ["Edit", "Delete", "Duplicate", "Jump"]) {
      expect(button(name).disabled).toBe(false);
    }
  });

  it("jumps to the counterpart account of a two-split row", async () => {
    const user = userEvent.setup();
    const onOpenRegister = vi.fn();
    renderPage(checking.id, undefined, onOpenRegister);
    await waitForRow(shop1);
    await selectRow(user, shop1);
    await user.click(button("Jump"));
    expect(onOpenRegister).toHaveBeenCalledWith(groceries.id);
  });

  it("disables Jump with an explanation for a multi-split row or without onOpenRegister", async () => {
    const user = userEvent.setup();
    const multi = await postTransaction(t.repos.ledger, {
      date: "2020-04-20",
      memo: "Three way",
      splits: [
        { account_id: checking.id, amount_cents: -1000 },
        { account_id: groceries.id, amount_cents: 600 },
        { account_id: fuel.id, amount_cents: 400 },
      ],
    });
    const view = renderPage(checking.id, undefined, vi.fn());
    await waitForRow(multi);
    await selectRow(user, multi);
    expect(button("Jump").disabled).toBe(true);
    expect(button("Jump").title).toMatch(/two-split/);
    view.unmount();
    renderPage(checking.id);
    await waitForRow(shop1);
    await selectRow(user, shop1);
    expect(button("Jump").disabled).toBe(true);
    expect(button("Jump").title).toMatch(/not available/);
  });

  it("Ctrl+D is ignored while a dialog is open", async () => {
    const user = userEvent.setup();
    renderPage(checking.id);
    await waitForRow(shop1);
    await selectRow(user, shop1);
    await user.click(button("Delete"));
    await screen.findByRole("dialog");
    await user.keyboard("{Control>}d{/Control}");
    expect((screen.getByLabelText("New memo") as HTMLInputElement).value).toBe("");
  });
});

describe("RegisterPage footer", () => {
  it("shows a footer load error inline while the grid still renders", async () => {
    const ledger = new Proxy(t.repos.ledger, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver) as unknown;
        if (prop !== "listSplitsForAccount" || typeof value !== "function") return value;
        return async (...args: unknown[]) => {
          if (args.length === 1) throw new Error("summary unavailable");
          return (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
        };
      },
    });
    render(<RegisterPage repos={{ ...t.repos, ledger }} initialAccountId={checking.id} />);
    showAllDatesSoon();
    await waitForRow(opening);
    const footer = screen.getByRole("contentinfo", { name: "Register summary" });
    const alert = await within(footer).findByRole("alert");
    expect(alert.textContent).toBe("summary unavailable");
    expect(screen.getByRole("grid", { name: "Register" })).toBeTruthy();
  });

  it("drops an open delete confirm when the initial account changes", async () => {
    const user = userEvent.setup();
    const view = renderPage(checking.id);
    await waitForRow(shop1);
    await deleteRow(user, shop1);
    await screen.findByRole("dialog");
    view.rerender(<RegisterPage repos={t.repos} initialAccountId={savings.id} />);
    showAllDatesSoon();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await t.repos.ledger.getTransaction(shop1.id)).not.toBeNull();
  });

  it("shows the core summary figures and refreshes after a post", async () => {
    const user = userEvent.setup();
    await t.repos.ledger.setSplitStates(checking.id, shop1.id, ["n"], "c");
    await postTransaction(t.repos.ledger, {
      date: "2099-01-01",
      memo: "Future",
      splits: [
        { account_id: groceries.id, amount_cents: 99900 },
        { account_id: checking.id, amount_cents: -99900 },
      ],
    });
    renderPage(checking.id);
    await waitForRow(opening);
    const today = formatLocalIsoDate(new Date());
    const expected = await getRegisterSummary(t.repos.ledger, checking.id, today);
    const footer = await screen.findByText("Projected Minimum");
    const list = footer.closest("dl") as HTMLElement;
    const figure = (label: string) => within(list).getByText(label).nextElementSibling?.textContent;
    await waitFor(() => expect(figure("Present")).toBe(formatCents(expected.present_cents)));
    expect(figure("Future")).toBe(formatCents(expected.future_cents));
    expect(figure("Cleared")).toBe(formatCents(expected.cleared_cents));
    expect(figure("Reconciled")).toBe(formatCents(expected.reconciled_cents));
    expect(figure("Projected Minimum")).toBe(formatCents(expected.projected_minimum_cents));
    expect(expected.present_cents).toBe(44000);
    expect(expected.projected_minimum_cents).toBe(-55900);
    expect(figure("Projected Minimum")).toBe("-$559.00");

    await typeInto(user, "New date", "2020-04-02");
    await user.type(screen.getByLabelText("New transfer"), "Savings R");
    await user.type(screen.getByLabelText("New withdrawal"), "10.00");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(figure("Present")).toBe("$430.00"));
  });

  it("updates the Cleared figure after an R change", async () => {
    const user = userEvent.setup();
    renderPage(checking.id);
    await waitForRow(shop1);
    const list = (await screen.findByText("Cleared")).closest("dl") as HTMLElement;
    const cleared = () => within(list).getByText("Cleared").nextElementSibling?.textContent;
    await waitFor(() => expect(cleared()).toBe("$0.00"));
    await user.click(within(rowEl(shop1)).getByRole("button", { name: /^Reconcile state / }));
    await waitFor(() => expect(cleared()).toBe("-$30.00"));
  });
});

describe("RegisterPage transaction editor", () => {
  it("deletes a row only after in-page confirmation", async () => {
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(window, "confirm");
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});
    renderPage(checking.id);
    await waitForRow(shop1);

    await deleteRow(user, shop1);
    expect(await t.repos.ledger.getTransaction(shop1.id)).not.toBeNull();
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Delete this transaction?")).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Keep" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(await t.repos.ledger.getTransaction(shop1.id)).not.toBeNull();

    await deleteRow(user, shop1);
    await user.click(screen.getByRole("button", { name: "Confirm delete" }));
    // The row itself (not just its balance cell) has left the grid; edit mode on it would not do.
    await waitFor(() =>
      expect(document.querySelector(`tr[data-transaction-id="${shop1.id}"]`)).toBeNull(),
    );
    expect(screen.queryByTestId(`balance-${shop1.id}`)).toBeNull();
    expect(await t.repos.ledger.getTransaction(shop1.id)).toBeNull();
    await waitFor(() => expect(cell("balance", shop2)).toBe("$480.00"));
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(alertSpy).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
    alertSpy.mockRestore();
  });

  it("shows the reconciled-transaction error inline and keeps the row", async () => {
    const user = userEvent.setup();
    const locked = await postTransaction(t.repos.ledger, {
      date: "2020-04-01",
      memo: "Locked",
      splits: [
        { account_id: groceries.id, amount_cents: 700 },
        { account_id: checking.id, amount_cents: -700, reconcile_state: "y" },
      ],
    });
    renderPage(checking.id);
    await waitForRow(locked);
    await deleteRow(user, locked);
    // No confirm for a delete that would be refused: the reason shows at once.
    expect(screen.queryByRole("dialog")).toBeNull();
    expect((await screen.findByRole("alert")).textContent).toContain(
      'Transaction on 2020-04-01 "Locked" is reconciled in Checking R and cannot be deleted.',
    );
    expect(await t.repos.ledger.getTransaction(locked.id)).not.toBeNull();
    expect(screen.getByTestId(`balance-${locked.id}`)).toBeTruthy();
  });

  it("names the other account when the row is n here but reconciled there", async () => {
    const user = userEvent.setup();
    const locked = await postTransaction(t.repos.ledger, {
      date: "2020-04-02",
      memo: "Other side",
      splits: [
        { account_id: groceries.id, amount_cents: 800, reconcile_state: "y" },
        { account_id: checking.id, amount_cents: -800 },
      ],
    });
    renderPage(checking.id);
    await waitForRow(locked);
    await deleteRow(user, locked);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect((await screen.findByRole("alert")).textContent).toContain(
      "is reconciled in Groceries R and cannot be deleted. Un-reconcile it in the Groceries R register first.",
    );
    expect(await t.repos.ledger.getTransaction(locked.id)).not.toBeNull();
  });

  it("marks the locked copy with a lock and lets the other n copy be deleted", async () => {
    const user = userEvent.setup();
    // Invented duplicate: one copy is the transfer reconciled on the Groceries side, the
    // other touches only this account and is free to delete.
    const tied = await postTransaction(t.repos.ledger, {
      date: "2020-04-03",
      memo: "Copy tied",
      splits: [
        { account_id: groceries.id, amount_cents: 900, reconcile_state: "y" },
        { account_id: checking.id, amount_cents: -900 },
      ],
    });
    const extra = await postTransaction(t.repos.ledger, {
      date: "2020-04-03",
      memo: "Copy extra",
      splits: [
        { account_id: groceries.id, amount_cents: 900 },
        { account_id: checking.id, amount_cents: -900 },
      ],
    });
    renderPage(checking.id);
    await waitForRow(tied);
    await waitForRow(extra);
    const rowOf = (tx: Transaction) =>
      document.querySelector(`tr[data-transaction-id="${tx.id}"]`) as HTMLElement;
    expect(
      within(rowOf(tied)).getByRole("img", {
        name: "Reconciled in Groceries R: this transaction cannot be deleted here",
      }),
    ).toBeTruthy();
    expect(within(rowOf(extra)).queryByRole("img")).toBeNull();

    await deleteRow(user, extra);
    await user.click(screen.getByRole("button", { name: "Confirm delete" }));
    await waitFor(async () => expect(await t.repos.ledger.getTransaction(extra.id)).toBeNull());
    expect(await t.repos.ledger.getTransaction(tied.id)).not.toBeNull();
  });
});

describe("RegisterPage reconcile column", () => {
  function rButton(tx: Transaction) {
    const row = document.querySelector(`tr[data-transaction-id="${tx.id}"]`);
    if (row === null) throw new Error(`no register row for transaction ${tx.id}`);
    return within(row as HTMLElement).getByRole("button", { name: /^Reconcile state / });
  }
  async function checkingState(tx: Transaction) {
    const stored = await t.repos.ledger.getTransaction(tx.id);
    return stored!.splits.find((x) => x.account_id === checking.id)!.reconcile_state;
  }

  it("renders the R column with each row's state", async () => {
    renderPage(checking.id);
    await waitForRow(shop1);
    expect(screen.getByRole("columnheader", { name: "R" })).toBeTruthy();
    expect(rButton(shop1).textContent).toBe("n");
  });

  it("toggles n -> c -> n and persists through core", async () => {
    const user = userEvent.setup();
    renderPage(checking.id);
    await waitForRow(shop1);
    await user.click(rButton(shop1));
    await waitFor(() => expect(rButton(shop1).textContent).toBe("c"));
    expect(await checkingState(shop1)).toBe("c");
    await user.click(rButton(shop1));
    await waitFor(() => expect(rButton(shop1).textContent).toBe("n"));
    expect(await checkingState(shop1)).toBe("n");
  });

  it("confirms before un-reconciling; Cancel keeps y, confirm makes it c and editable", async () => {
    const user = userEvent.setup();
    const locked = await postTransaction(t.repos.ledger, {
      date: "2020-04-01",
      memo: "Locked",
      splits: [
        { account_id: groceries.id, amount_cents: 700 },
        { account_id: checking.id, amount_cents: -700, reconcile_state: "y" },
      ],
    });
    renderPage(checking.id);
    await waitForRow(locked);
    await user.click(rButton(locked));
    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByText(/Un-reconcile this transaction\? It becomes editable again\./),
    ).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(rButton(locked).textContent).toBe("y");
    expect(await checkingState(locked)).toBe("y");

    await user.click(rButton(locked));
    await user.click(await screen.findByRole("button", { name: "Confirm un-reconcile" }));
    await waitFor(() => expect(rButton(locked).textContent).toBe("c"));
    expect(await checkingState(locked)).toBe("c");
    // editable again: delete is no longer blocked
    await deleteRow(user, locked);
    await user.click(screen.getByRole("button", { name: "Confirm delete" }));
    await waitFor(async () => expect(await t.repos.ledger.getTransaction(locked.id)).toBeNull());
  });

  it("drops an open un-reconcile confirm when the account is switched", async () => {
    const user = userEvent.setup();
    await t.repos.ledger.setSplitStates(checking.id, cardPayment.id, ["n"], "y");
    await renderPicked(user, checking);
    await waitForRow(cardPayment);
    await user.click(rButton(cardPayment));
    expect(await screen.findByRole("button", { name: "Confirm un-reconcile" })).toBeTruthy();
    await user.selectOptions(selector(), String(card.id));
    showAllDatesSoon();
    await waitForRow(cardSpend);
    expect(screen.queryByRole("button", { name: "Confirm un-reconcile" })).toBeNull();
  });

  it("shows the already-reconciled error in the page alert and keeps the split y", async () => {
    const user = userEvent.setup();
    renderPage(checking.id);
    await waitForRow(shop1);
    await t.repos.ledger.setSplitStates(checking.id, shop1.id, ["n"], "y");
    await user.click(rButton(shop1));
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /already reconciled for this account/,
    );
    expect(await checkingState(shop1)).toBe("y");
  });

  it("enables the toolbar Reconcile button only for reconcilable accounts and only with the prop", async () => {
    const user = userEvent.setup();
    const onReconcile = vi.fn();
    const reconcileButton = () =>
      screen.getByRole("button", { name: "Reconcile" }) as HTMLButtonElement;
    const { unmount } = renderPage(checking.id);
    await waitForRow(shop1);
    expect(reconcileButton().disabled).toBe(true);
    unmount();

    const view = renderPage(checking.id, onReconcile);
    await waitForRow(shop1);
    expect(reconcileButton().disabled).toBe(false);
    await user.click(reconcileButton());
    expect(onReconcile).toHaveBeenCalledWith(checking.id);
    view.unmount();

    renderPage(groceries.id, onReconcile);
    await screen.findByRole("grid", { name: "Register" });
    expect(reconcileButton().disabled).toBe(true);
  });
});

describe("RegisterPage reconcile column polish", () => {
  function rowOf(tx: Transaction): HTMLElement {
    const row = document.querySelector(`tr[data-transaction-id="${tx.id}"]`);
    if (row === null) throw new Error(`no register row for transaction ${tx.id}`);
    return row as HTMLElement;
  }
  function rButton(tx: Transaction) {
    return within(rowOf(tx)).getByRole("button", { name: /^Reconcile state / });
  }
  async function stateIn(tx: Transaction, accountId: number) {
    const stored = await t.repos.ledger.getTransaction(tx.id);
    return stored!.splits.find((x) => x.account_id === accountId)!.reconcile_state;
  }

  /** Wraps `getTransaction` so a test can hold calls pending and count them. */
  function gatedRepos() {
    const gate = { hold: false, calls: 0, release: [] as Array<() => void> };
    const ledger = new Proxy(t.repos.ledger, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver) as unknown;
        if (prop !== "getTransaction" || typeof value !== "function") return value;
        return async (...args: unknown[]) => {
          if (gate.hold) {
            gate.calls += 1;
            await new Promise<void>((resolve) => gate.release.push(resolve));
          }
          return (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
        };
      },
    });
    const repos: Repositories = { ...t.repos, ledger };
    return { gate, repos };
  }

  async function lockedTransfer(): Promise<Transaction> {
    return postTransaction(t.repos.ledger, {
      date: "2020-04-10",
      memo: "Move",
      splits: [
        { account_id: checking.id, amount_cents: -500, reconcile_state: "y" },
        { account_id: savings.id, amount_cents: 500, reconcile_state: "y" },
      ],
    });
  }

  it("names the R button by state and date", async () => {
    renderPage(checking.id);
    await waitForRow(shop1);
    expect(
      within(rowOf(shop1)).getByRole("button", {
        name: "Reconcile state n for transaction on 2020-02-01",
      }),
    ).toBeTruthy();
  });

  it("explains a transfer stays locked while the other account is reconciled, then drops the warning", async () => {
    const user = userEvent.setup();
    const move = await lockedTransfer();
    await renderPicked(user, checking);
    await waitForRow(move);
    await user.click(rButton(move));
    expect(
      await screen.findByText(
        "Un-reconcile this transaction for this account? It stays locked until its reconciled splits in other accounts are un-reconciled too.",
      ),
    ).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Confirm un-reconcile" }));
    await waitFor(() => expect(rButton(move).textContent).toBe("c"));
    expect(await stateIn(move, checking.id)).toBe("c");
    expect(await stateIn(move, savings.id)).toBe("y");

    await user.selectOptions(selector(), String(savings.id));

    showAllDatesSoon();
    await waitFor(() => expect(rButton(move).textContent).toBe("y"));
    await user.click(rButton(move));
    expect(
      await screen.findByText("Un-reconcile this transaction? It becomes editable again."),
    ).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Confirm un-reconcile" }));
    await waitFor(() => expect(rButton(move).textContent).toBe("c"));
    expect(await stateIn(move, savings.id)).toBe("c");
  });

  it("opens no confirm and changes nothing when the account is switched while the lookup is pending", async () => {
    const user = userEvent.setup();
    const move = await lockedTransfer();
    const { gate, repos } = gatedRepos();
    await renderPicked(user, checking, repos);
    await waitForRow(move);
    gate.hold = true;
    await user.click(rButton(move));
    await waitFor(() => expect(gate.calls).toBe(1));
    await user.selectOptions(selector(), String(savings.id));
    showAllDatesSoon();
    gate.hold = false;
    // Releasing also lets the new account's register load; the stale lookup must be discarded.
    await act(async () => {
      gate.release.forEach((release) => release());
      await Promise.resolve();
    });
    await waitFor(() => expect(rButton(move).textContent).toBe("y"));
    expect(screen.queryByRole("button", { name: "Confirm un-reconcile" })).toBeNull();
    expect(await stateIn(move, savings.id)).toBe("y");
    expect(await stateIn(move, checking.id)).toBe("y");
  });

  it("shows the zero-change status when the split was already un-reconciled behind the confirm", async () => {
    const user = userEvent.setup();
    const locked = await postTransaction(t.repos.ledger, {
      date: "2020-04-01",
      memo: "Locked",
      splits: [
        { account_id: groceries.id, amount_cents: 700 },
        { account_id: checking.id, amount_cents: -700, reconcile_state: "y" },
      ],
    });
    renderPage(checking.id);
    await waitForRow(locked);
    await user.click(rButton(locked));
    const confirm = await screen.findByRole("button", { name: "Confirm un-reconcile" });
    await t.repos.ledger.setSplitStates(checking.id, locked.id, ["y"], "c");
    await user.click(confirm);
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe(
        "Nothing to un-reconcile — the transaction was already changed.",
      ),
    );
    await waitFor(() => expect(rButton(locked).textContent).toBe("c"));
  });

  it("disables every R button while a toggle is in flight and starts only one request", async () => {
    const user = userEvent.setup();
    const { gate, repos } = gatedRepos();
    render(<RegisterPage repos={repos} initialAccountId={checking.id} />);
    showAllDatesSoon();
    await waitForRow(shop1);
    gate.hold = true;
    await user.click(rButton(shop1));
    await waitFor(() => expect(gate.calls).toBe(1));
    const buttons = screen.getAllByRole("button", { name: /^Reconcile state / });
    expect(buttons.length).toBeGreaterThan(1);
    for (const button of buttons) expect((button as HTMLButtonElement).disabled).toBe(true);
    await user.click(rButton(shop1));
    await user.click(rButton(shop2));
    expect(gate.calls).toBe(1);
    gate.hold = false;
    await act(async () => {
      gate.release.forEach((release) => release());
      await Promise.resolve();
    });
    await waitFor(() => expect(rButton(shop1).textContent).toBe("c"));
    for (const button of screen.getAllByRole("button", { name: /^Reconcile state / })) {
      expect((button as HTMLButtonElement).disabled).toBe(false);
    }
    expect(await stateIn(shop1, checking.id)).toBe("c");
    expect(await stateIn(shop2, checking.id)).toBe("n");
  });

  it("shows the not-found message and reloads when the transaction was deleted elsewhere", async () => {
    const user = userEvent.setup();
    renderPage(checking.id);
    await waitForRow(shop2);
    await deleteTransaction(t.repos.ledger, shop2.id);
    await user.click(rButton(shop2));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "That transaction no longer exists. Refresh and try again.",
    );
    await waitFor(() =>
      expect(document.querySelector(`tr[data-transaction-id="${shop2.id}"]`)).toBeNull(),
    );
  });
});

describe("RegisterPage account details", () => {
  const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;

  function detailsButton(): HTMLButtonElement | null {
    return screen.queryByRole("button", { name: "Account details" });
  }

  async function dialogEdit() {
    const dialog = await screen.findByRole("dialog");
    return within(dialog).findByRole("button", { name: "Edit" });
  }

  async function renameInDialog(user: User, name: string) {
    await user.click(await dialogEdit());
    await user.clear(await screen.findByLabelText("Name"));
    await user.type(screen.getByLabelText("Name"), name);
    await user.click(screen.getByRole("button", { name: "Save changes" }));
  }

  it("shows the header button only with an account and opens its details in view mode", async () => {
    const user = userEvent.setup();
    render(<RegisterPage repos={t.repos} />);
    await screen.findByLabelText("Register account");
    expect(detailsButton()).toBeNull();
    await user.selectOptions(selector(), String(checking.id));
    showAllDatesSoon();
    await waitForRow(opening);
    const header = document.querySelector("header.ui-page-header") as HTMLElement;
    const open = within(header).getByRole("button", { name: "Account details" });
    expect(document.querySelector('[aria-label="Register actions"]')?.contains(open)).toBe(false);
    await user.click(open);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "Account details" })).toBeTruthy();
    expect(await within(dialog).findByRole("button", { name: "Edit" })).toBeTruthy();
  });

  it("hides the button for a system account", async () => {
    const user = userEvent.setup();
    const equity = await sys("opening_balances");
    expect(equity.system_role).not.toBeNull();
    expect(equity.placeholder).toBe(false);
    renderPage(checking.id);
    await waitForRow(opening);
    expect(detailsButton()).not.toBeNull();
    cleanup();
    await renderPicked(user, equity);
    expect(await screen.findByRole("heading", { name: equity.name })).toBeTruthy();
    expect(detailsButton()).toBeNull();
  });

  it("hides the button for a root account", async () => {
    const root = await sys("root_asset");
    renderPage(root.id);
    await screen.findByLabelText("Register account");
    expect(detailsButton()).toBeNull();
  });

  it("keeps register shortcuts and the Enter toolbar button inert while the dialog is open", async () => {
    const user = userEvent.setup();
    renderPage(checking.id);
    await waitForRow(shop1);
    await selectRow(user, shop1);
    await user.type(screen.getByLabelText("New memo"), "draft");
    expect(button("Enter").disabled).toBe(false);
    await user.click(detailsButton() as HTMLButtonElement);
    await screen.findByRole("dialog");
    await user.keyboard("{Control>}d{/Control}");
    expect((screen.getByLabelText("New memo") as HTMLInputElement).value).toBe("draft");
    expect(button("Enter").disabled).toBe(true);
    expect(button("Cancel").disabled).toBe(true);
  });

  it("saves, closes, shows the new name and status, and keeps the unsaved blank-row draft", async () => {
    const user = userEvent.setup();
    renderPage(checking.id);
    await waitForRow(shop1);
    await user.type(screen.getByLabelText("New memo"), "keep me");
    await user.click(detailsButton() as HTMLButtonElement);
    await renameInDialog(user, "Checking Renamed");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Checking Renamed" })).toBeTruthy(),
    );
    expect(screen.getByText('Updated account "Checking Renamed".')).toBeTruthy();
    expect((await t.repos.ledger.getAccount(checking.id))?.name).toBe("Checking Renamed");
    await waitFor(() =>
      expect((screen.getByLabelText("New memo") as HTMLInputElement).value).toBe("keep me"),
    );
  });

  it("keeps an unsaved inline edit across a details save", async () => {
    const user = userEvent.setup();
    renderPage(checking.id);
    await waitForRow(shop1);
    await selectRow(user, shop1);
    await user.click(button("Edit"));
    const memo = (await screen.findByLabelText("Edit memo")) as HTMLInputElement;
    await user.clear(memo);
    await user.type(memo, "edited memo");
    await user.click(detailsButton() as HTMLButtonElement);
    await renameInDialog(user, "Checking Two");
    await waitFor(() => expect(screen.getByRole("heading", { name: "Checking Two" })).toBeTruthy());
    await waitFor(() =>
      expect((screen.getByLabelText("Edit memo") as HTMLInputElement).value).toBe("edited memo"),
    );
  });

  it("shows a save warning as an error alert", async () => {
    const user = userEvent.setup();
    const lines = await t.repos.taxLines.list();
    const taxLines = new Proxy(t.repos.taxLines, {
      get(target, prop, receiver) {
        if (prop === "setAccountTaxLine") return async () => Promise.reject(new Error("tax down"));
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    render(<RegisterPage repos={{ ...t.repos, taxLines }} initialAccountId={checking.id} />);
    showAllDatesSoon();
    await waitForRow(shop1);
    await user.click(detailsButton() as HTMLButtonElement);
    await user.click(await dialogEdit());
    await user.selectOptions(await screen.findByLabelText("Tax line"), String(lines[0].id));
    const added = await postTransaction(t.repos.ledger, {
      date: "2020-04-01",
      memo: "Added meanwhile",
      splits: [
        { account_id: groceries.id, amount_cents: 100 },
        { account_id: checking.id, amount_cents: -100 },
      ],
    });
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    // This row appears only once the reload has landed; the warning must outlive it.
    await waitForRow(added);
    expect(screen.queryByRole("dialog")).toBeNull();
    const alert = screen.getByText("Account saved, but the tax line was not saved: tax down");
    expect(alert.closest('[role="alert"]')).not.toBeNull();
  });

  it("returns focus to the header button after Close and after a save", async () => {
    const user = userEvent.setup();
    renderPage(checking.id);
    await waitForRow(shop1);
    await user.click(detailsButton() as HTMLButtonElement);
    const dialog = await screen.findByRole("dialog");
    await user.click(await within(dialog).findByRole("button", { name: "Close" }));
    await waitFor(() => expect(document.activeElement).toBe(detailsButton()));
    await user.click(detailsButton() as HTMLButtonElement);
    await renameInDialog(user, "Checking Focus");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(detailsButton()));
  });
});

describe("RegisterPage account changes from elsewhere", () => {
  /** Stands in for the app shell: `bump` is a change made on another page; saves here notify. */
  function renderWithChanges(node: ReactNode) {
    let bump!: () => void;
    function Host() {
      const [version, setVersion] = useState(0);
      bump = () => setVersion((n) => n + 1);
      return (
        <AccountChangesContext.Provider value={{ version, notify: () => setVersion((n) => n + 1) }}>
          {node}
        </AccountChangesContext.Provider>
      );
    }
    render(<Host />);
    showAllDatesSoon();
    return () => act(() => bump());
  }

  // Fails if the register ignores the account version: the heading keeps the old name; or if
  // the reload drops the unsaved blank-row draft or a selected row.
  it("reloads the account name and keeps the draft and the selected row", async () => {
    const user = userEvent.setup();
    const changeElsewhere = renderWithChanges(
      <RegisterPage repos={t.repos} initialAccountId={checking.id} />,
    );
    await waitForRow(shop1);
    await selectRow(user, shop1);
    await user.type(screen.getByLabelText("New memo"), "keep me");
    await t.repos.ledger.updateAccount(checking.id, { name: "Changed Elsewhere" });
    changeElsewhere();
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Changed Elsewhere" })).toBeTruthy(),
    );
    expect((screen.getByLabelText("New memo") as HTMLInputElement).value).toBe("keep me");
    const row = screen.getByText(shop1.memo ?? "", { selector: "td, td *" }).closest("tr");
    expect(row?.getAttribute("aria-selected")).toBe("true");
  });

  // Fails if the reload caused by another page clears a warning already on screen.
  it("keeps a save warning through a reload caused by another page", async () => {
    const user = userEvent.setup();
    const lines = await t.repos.taxLines.list();
    const taxLines = new Proxy(t.repos.taxLines, {
      get(target, prop, receiver) {
        if (prop === "setAccountTaxLine") return async () => Promise.reject(new Error("tax down"));
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    const changeElsewhere = renderWithChanges(
      <RegisterPage repos={{ ...t.repos, taxLines }} initialAccountId={checking.id} />,
    );
    await waitForRow(shop1);
    await user.click(screen.getByRole("button", { name: "Account details" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(await within(dialog).findByRole("button", { name: "Edit" }));
    await user.selectOptions(await screen.findByLabelText("Tax line"), String(lines[0].id));
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    const warning = "Account saved, but the tax line was not saved: tax down";
    await screen.findByText(warning);
    await t.repos.ledger.updateAccount(checking.id, { name: "Changed After Warning" });
    changeElsewhere();
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Changed After Warning" })).toBeTruthy(),
    );
    expect(screen.getByText(warning)).toBeTruthy();
  });

  // Fails if a "could not load" error outlives the successful reload another page causes.
  it("clears a load error after a successful reload", async () => {
    let failing = false;
    const ledger = new Proxy(t.repos.ledger, {
      get(target, prop, receiver) {
        if (prop === "listSplitsForAccount") {
          return (...args: unknown[]) =>
            failing
              ? Promise.reject(new Error("load boom"))
              : (target.listSplitsForAccount as (...a: unknown[]) => Promise<unknown>)(...args);
        }
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    const changeElsewhere = renderWithChanges(
      <RegisterPage repos={{ ...t.repos, ledger }} initialAccountId={checking.id} />,
    );
    await waitForRow(shop1);
    failing = true;
    changeElsewhere();
    await screen.findAllByText(/load boom/);
    failing = false;
    changeElsewhere();
    await waitFor(() => expect(screen.queryAllByText(/load boom/)).toHaveLength(0));
    await waitForRow(shop1);
  });

  // Fails if the saving register also reloads for the version change it caused (two loads).
  it("loads once, not twice, after its own details save", async () => {
    const user = userEvent.setup();
    let loadCalls = 0;
    const payees = new Proxy(t.repos.payees, {
      get(target, prop, receiver) {
        if (prop === "list") {
          return (...args: unknown[]) => {
            loadCalls += 1;
            return (target.list as (...a: unknown[]) => Promise<unknown>)(...args);
          };
        }
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    renderWithChanges(
      <RegisterPage repos={{ ...t.repos, payees }} initialAccountId={checking.id} />,
    );
    await waitForRow(shop1);
    await user.click(screen.getByRole("button", { name: "Account details" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(await within(dialog).findByRole("button", { name: "Edit" }));
    await user.clear(await screen.findByLabelText("Name"));
    await user.type(screen.getByLabelText("Name"), "Saved Here");
    const before = loadCalls;
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Saved Here" })).toBeTruthy());
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(loadCalls - before).toBe(1);
  });
});

describe("RegisterPage drafts follow renamed accounts", () => {
  function renderHost(onDirtyChange?: (dirty: boolean) => void) {
    let bump!: () => void;
    function Host() {
      const [version, setVersion] = useState(0);
      bump = () => setVersion((n) => n + 1);
      return (
        <AccountChangesContext.Provider value={{ version, notify: () => setVersion((n) => n + 1) }}>
          <RegisterPage
            repos={t.repos}
            initialAccountId={checking.id}
            onDirtyChange={onDirtyChange}
          />
        </AccountChangesContext.Provider>
      );
    }
    render(<Host />);
    showAllDatesSoon();
    return () => act(() => bump());
  }

  const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
  const splitsOf = async (account: LedgerAccount) =>
    (await t.repos.ledger.listSplitsForAccount(account.id)).length;

  // Fails if a blank-row transfer typed as text is not carried to the renamed account: Enter
  // then reports "Choose a transfer account from the list." and posts nothing.
  it("posts a blank-row transfer to the same account after it is renamed elsewhere", async () => {
    const user = userEvent.setup();
    const changeElsewhere = renderHost();
    await waitForRow(shop1);
    await typeInto(user, "New date", "2020-04-02");
    await user.type(field("New transfer"), "Savings R");
    await user.type(field("New withdrawal"), "10.00");
    await t.repos.ledger.updateAccount(savings.id, { name: "Savings Renamed" });
    changeElsewhere();
    await waitFor(() => expect(field("New transfer").value).toBe("Savings Renamed"));
    await user.click(field("New withdrawal"));
    await user.keyboard("{Enter}");
    await waitFor(async () => expect(await splitsOf(savings)).toBe(1));
  });

  // Fails if only the account's own name is followed: a renamed parent changes every path below.
  it("follows a renamed parent folder", async () => {
    const user = userEvent.setup();
    const folder = await t.repos.ledger.insertAccount({
      name: "Folder R",
      type: "ASSET",
      placeholder: true,
      parent_id: (await sys("root_asset")).id,
    });
    const kid = await t.repos.ledger.insertAccount({
      name: "Kid R",
      type: "ASSET",
      subtype: "bank",
      parent_id: folder.id,
    });
    const changeElsewhere = renderHost();
    await waitForRow(shop1);
    await typeInto(user, "New date", "2020-04-02");
    await user.type(field("New transfer"), "Assets : Folder R : Kid R");
    await user.type(field("New withdrawal"), "5.00");
    await t.repos.ledger.updateAccount(folder.id, { name: "Folder Renamed" });
    changeElsewhere();
    await waitFor(() =>
      expect(field("New transfer").value).toBe("Assets : Folder Renamed : Kid R"),
    );
    await user.click(field("New withdrawal"));
    await user.keyboard("{Enter}");
    await waitFor(async () => expect(await splitsOf(kid)).toBe(1));
  });

  // Fails if the draft keeps a bare name that a rename made non-unique, instead of the path.
  it("switches a typed bare name to the path when a rename makes the name non-unique", async () => {
    const user = userEvent.setup();
    const changeElsewhere = renderHost();
    await waitForRow(shop1);
    await typeInto(user, "New date", "2020-04-02");
    await user.type(field("New transfer"), "Savings R");
    await user.type(field("New withdrawal"), "4.00");
    await t.repos.ledger.updateAccount(savings.id, { name: "fuel r" });
    changeElsewhere();
    await waitFor(() => expect(field("New transfer").value).not.toBe("Savings R"));
    expect(field("New transfer").value).toBe("Assets : fuel r");
    await user.click(field("New withdrawal"));
    await user.keyboard("{Enter}");
    await waitFor(async () => expect(await splitsOf(savings)).toBe(1));
  });

  // Fails if text that matches no account is rewritten or cleared by a reload.
  it("leaves text that matches no account alone", async () => {
    const user = userEvent.setup();
    const changeElsewhere = renderHost();
    await waitForRow(shop1);
    await user.type(field("New transfer"), "Nowhere Account");
    await t.repos.ledger.updateAccount(savings.id, { name: "Savings Renamed" });
    changeElsewhere();
    await waitFor(() => expect(screen.getAllByRole("row").length).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(field("New transfer").value).toBe("Nowhere Account");
  });

  // Fails if an inline edit is not carried along, or its first-opened signature is not, which
  // would turn a clean edit dirty (the page would then ask before closing the tab).
  it("keeps an inline edit clean and savable after its transfer account is renamed", async () => {
    const user = userEvent.setup();
    const dirty = vi.fn();
    const changeElsewhere = renderHost(dirty);
    await waitForRow(shop1);
    await selectRow(user, shop1);
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => expect(field("Edit transfer").value).toBe("Groceries R"));
    await t.repos.ledger.updateAccount(groceries.id, { name: "Groceries Renamed" });
    changeElsewhere();
    await waitFor(() => expect(field("Edit transfer").value).toBe("Groceries Renamed"));
    expect(dirty).not.toHaveBeenCalledWith(true);
    await user.clear(field("Edit memo"));
    await user.type(field("Edit memo"), "Food again");
    await user.keyboard("{Enter}");
    await waitFor(async () => {
      const stored = await t.repos.ledger.getTransaction(shop1.id);
      expect(stored?.memo).toBe("Food again");
      expect(stored?.splits.map((s) => s.account_id).sort()).toEqual(
        [groceries.id, checking.id].sort(),
      );
    });
  });

  // Fails if split lines of an edit keep the old text, so saving cannot find the account.
  it("carries the split lines of an edit to a renamed account", async () => {
    const user = userEvent.setup();
    const multi = await postTransaction(t.repos.ledger, {
      date: "2020-04-20",
      memo: "Three way",
      splits: [
        { account_id: checking.id, amount_cents: -1000 },
        { account_id: groceries.id, amount_cents: 600 },
        { account_id: fuel.id, amount_cents: 400 },
      ],
    });
    const changeElsewhere = renderHost();
    await waitForRow(multi);
    await selectRow(user, multi);
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => expect(field("Edit split 3 account").value).toBe("Fuel R"));
    await t.repos.ledger.updateAccount(fuel.id, { name: "Fuel Renamed" });
    changeElsewhere();
    await waitFor(() => expect(field("Edit split 3 account").value).toBe("Fuel Renamed"));
    await user.clear(field("Edit memo"));
    await user.type(field("Edit memo"), "Three way again");
    await user.keyboard("{Enter}");
    await waitFor(async () => {
      const stored = await t.repos.ledger.getTransaction(multi.id);
      expect(stored?.memo).toBe("Three way again");
      expect(stored?.splits.map((s) => s.account_id).sort()).toEqual(
        [checking.id, groceries.id, fuel.id].sort(),
      );
    });
  });

  // Fails if a reload without a rename rewrites what was typed (a bare name expanded to a path).
  it("leaves a typed bare name exactly as typed when nothing was renamed", async () => {
    const user = userEvent.setup();
    const changeElsewhere = renderHost();
    await waitForRow(shop1);
    await user.type(field("New transfer"), "Savings R");
    changeElsewhere();
    await waitFor(() => expect(screen.getAllByRole("row").length).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(field("New transfer").value).toBe("Savings R");
  });

  // Fails if an archived account sharing the bare name stops the remap for the selectable one.
  it("follows a rename although an archived account shares the typed name", async () => {
    const user = userEvent.setup();
    const old = await t.repos.ledger.insertAccount({
      name: "Savings R",
      type: "ASSET",
      subtype: "savings",
      parent_id: (await sys("root_asset")).id,
    });
    await t.repos.ledger.archiveAccount(old.id);
    const changeElsewhere = renderHost();
    await waitForRow(shop1);
    await user.type(field("New transfer"), "Savings R");
    await t.repos.ledger.updateAccount(savings.id, { name: "Savings Renamed" });
    changeElsewhere();
    await waitFor(() => expect(field("New transfer").value).toBe("Savings Renamed"));
  });

  /** An archived "Twin" carrying a posted transaction, and a new active "Twin" beside it. */
  async function seedTwins(threeWay: boolean) {
    const parent = (await sys("root_asset")).id;
    const archivedTwin = await t.repos.ledger.insertAccount({
      name: "Twin",
      type: "ASSET",
      subtype: "savings",
      parent_id: parent,
    });
    const tx = await postTransaction(t.repos.ledger, {
      date: "2020-05-01",
      memo: "On the old twin",
      splits: threeWay
        ? [
            { account_id: checking.id, amount_cents: -1000 },
            { account_id: archivedTwin.id, amount_cents: 600 },
            { account_id: fuel.id, amount_cents: 400 },
          ]
        : [
            { account_id: checking.id, amount_cents: -1000 },
            { account_id: archivedTwin.id, amount_cents: 1000 },
          ],
    });
    await t.repos.ledger.archiveAccount(archivedTwin.id);
    const activeTwin = await t.repos.ledger.insertAccount({
      name: "Twin",
      type: "ASSET",
      subtype: "savings",
      parent_id: parent,
    });
    return { tx, archivedTwin, activeTwin };
  }

  async function editMemoOnly(user: User, tx: Transaction, memo: string) {
    await user.clear(field("Edit memo"));
    await user.type(field("Edit memo"), memo);
    await user.keyboard("{Enter}");
    await waitFor(async () =>
      expect((await t.repos.ledger.getTransaction(tx.id))?.memo).toBe(memo),
    );
    return (await t.repos.ledger.getTransaction(tx.id))!.splits.map((x) => x.account_id).sort();
  }

  describe.each([
    { shape: "transfer", threeWay: false },
    { shape: "split line", threeWay: true },
  ])("an open edit with a $shape on an archived twin", ({ threeWay }) => {
    // Fails if the edit follows the active twin that shares the path instead of the
    // transaction's own archived account: the stored split would move to the active one.
    it("keeps its account when the active twin is renamed", async () => {
      const user = userEvent.setup();
      const dirty = vi.fn();
      const { tx, archivedTwin, activeTwin } = await seedTwins(threeWay);
      const changeElsewhere = renderHost(dirty);
      await waitForRow(tx);
      await selectRow(user, tx);
      await user.click(screen.getByRole("button", { name: "Edit" }));
      await waitFor(() => expect(screen.getAllByDisplayValue("Assets : Twin").length).toBe(1));
      await t.repos.ledger.updateAccount(activeTwin.id, { name: "Twin Active" });
      changeElsewhere();
      await waitFor(() => expect(screen.queryByDisplayValue("Assets : Twin Active")).toBeNull());
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(screen.getAllByDisplayValue("Assets : Twin").length).toBe(1);
      expect(dirty).not.toHaveBeenCalledWith(true);
      const ids = await editMemoOnly(user, tx, "Still the old twin");
      expect(ids).toContain(archivedTwin.id);
      expect(ids).not.toContain(activeTwin.id);
    });

    // Fails if renaming the archived twin leaves the edit on the old text, which then means the
    // active twin, or sends the text to the active twin's path.
    it("keeps its account when the archived twin is renamed", async () => {
      const user = userEvent.setup();
      const dirty = vi.fn();
      const { tx, archivedTwin, activeTwin } = await seedTwins(threeWay);
      const changeElsewhere = renderHost(dirty);
      await waitForRow(tx);
      await selectRow(user, tx);
      await user.click(screen.getByRole("button", { name: "Edit" }));
      await waitFor(() => expect(screen.getAllByDisplayValue("Assets : Twin").length).toBe(1));
      await t.repos.ledger.updateAccount(archivedTwin.id, { name: "Twin Old" });
      changeElsewhere();
      await waitFor(() => expect(screen.getAllByDisplayValue("Assets : Twin Old").length).toBe(1));
      expect(dirty).not.toHaveBeenCalledWith(true);
      const ids = await editMemoOnly(user, tx, "Still the old twin");
      expect(ids).toContain(archivedTwin.id);
      expect(ids).not.toContain(activeTwin.id);
    });
  });

  // Fails if text of an archived account (not part of an edit) stops following its rename, i.e.
  // if the lookup no longer falls back to all accounts.
  it("still follows an archived account's rename in a blank row", async () => {
    const user = userEvent.setup();
    const old = await t.repos.ledger.insertAccount({
      name: "Old Fund",
      type: "ASSET",
      subtype: "savings",
      parent_id: (await sys("root_asset")).id,
    });
    await t.repos.ledger.archiveAccount(old.id);
    const changeElsewhere = renderHost();
    await waitForRow(shop1);
    await user.type(field("New transfer"), "Assets : Old Fund");
    await t.repos.ledger.updateAccount(old.id, { name: "Old Fund Renamed" });
    changeElsewhere();
    await waitFor(() => expect(field("New transfer").value).toBe("Assets : Old Fund Renamed"));
  });

  // Fails if two accounts that swap names make the typed path silently mean the other one.
  it("keeps following the same account when two accounts swap names", async () => {
    const user = userEvent.setup();
    const other = await t.repos.ledger.insertAccount({
      name: "Cash R",
      type: "ASSET",
      subtype: "cash",
      parent_id: (await sys("root_asset")).id,
    });
    const changeElsewhere = renderHost();
    await waitForRow(shop1);
    await user.type(field("New transfer"), "Assets : Savings R");
    await t.repos.ledger.updateAccount(savings.id, { name: "Temp" });
    await t.repos.ledger.updateAccount(other.id, { name: "Savings R" });
    await t.repos.ledger.updateAccount(savings.id, { name: "Cash R" });
    changeElsewhere();
    await waitFor(() => expect(field("New transfer").value).toBe("Assets : Cash R"));
  });

  // Fails if a kept error flag is never reset: a later reload that is not an account change
  // (a date filter) would then keep an error the user already had a chance to read.
  it("clears a warning on the next ordinary reload after one reload kept it", async () => {
    const user = userEvent.setup();
    const lines = await t.repos.taxLines.list();
    const taxLines = new Proxy(t.repos.taxLines, {
      get(target, prop, receiver) {
        if (prop === "setAccountTaxLine") return async () => Promise.reject(new Error("tax down"));
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    let bump!: () => void;
    function Host() {
      const [version, setVersion] = useState(0);
      bump = () => setVersion((n) => n + 1);
      return (
        <AccountChangesContext.Provider value={{ version, notify: () => setVersion((n) => n + 1) }}>
          <RegisterPage repos={{ ...t.repos, taxLines }} initialAccountId={checking.id} />
        </AccountChangesContext.Provider>
      );
    }
    render(<Host />);
    showAllDatesSoon();
    await waitForRow(shop1);
    await user.click(screen.getByRole("button", { name: "Account details" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(await within(dialog).findByRole("button", { name: "Edit" }));
    await user.selectOptions(await screen.findByLabelText("Tax line"), String(lines[0].id));
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    const warning = "Account saved, but the tax line was not saved: tax down";
    await screen.findByText(warning);
    await t.repos.ledger.updateAccount(savings.id, { name: "Savings Moved" });
    act(() => bump());
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(screen.getByText(warning)).toBeTruthy();
    await typeInto(user, "From date", "2020-01-01");
    await waitFor(() => expect(screen.queryByText(warning)).toBeNull());
  });

  // Fails if the register's own rename through Account details leaves its split line text
  // (this account) pointing at the old name.
  it("follows the register's own rename through Account details", async () => {
    const user = userEvent.setup();
    renderHost();
    await waitForRow(shop1);
    await user.click(screen.getByRole("button", { name: "Split" }));
    await waitFor(() => expect(field("New split 1 account").value).toBe("Checking R"));
    await user.click(screen.getByRole("button", { name: "Account details" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(await within(dialog).findByRole("button", { name: "Edit" }));
    await user.clear(await screen.findByLabelText("Name"));
    await user.type(screen.getByLabelText("Name"), "Checking Own");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(field("New split 1 account").value).toBe("Checking Own"));
  });
});

describe("RegisterPage transfer picker", () => {
  const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement;

  async function folder(name: string, parent: LedgerAccount | null) {
    return t.repos.ledger.insertAccount({
      name,
      type: "EXPENSE",
      parent_id: parent === null ? (await sys("root_expense")).id : parent.id,
    });
  }

  it("shows a child account's name with its parent path and saves a split to it", async () => {
    const user = userEvent.setup();
    const parent = await folder("Home Folder", null);
    const child = await folder("Repairs Child", parent);
    renderPage(checking.id);
    await waitForRow(shop1);
    await user.click(screen.getByRole("button", { name: "Split" }));
    await user.type(field("New split 1 withdrawal"), "5.00");
    await typeInto(user, "New split 2 account", "Repairs");
    const option = await screen.findByRole("option", { name: /Repairs Child/ });
    expect(option.textContent).toContain("Home Folder");
    await user.click(option);
    expect(field("New split 2 account").value).toBe("Repairs Child");
    expect(field("New split 2 account").title).toContain("Home Folder : Repairs Child");
    await user.type(field("New split 2 deposit"), "5.00");
    await user.keyboard("{Enter}");
    await waitFor(async () =>
      expect((await t.repos.ledger.listSplitsForAccount(child.id)).length).toBe(1),
    );
  });

  it("shows full paths for same-named accounts and saves to the chosen one", async () => {
    const user = userEvent.setup();
    const a = await folder("Folder A", null);
    const b = await folder("Folder B", null);
    await folder("Twin R", a);
    const twinB = await folder("Twin R", b);
    renderPage(checking.id);
    await waitForRow(shop1);
    await user.type(field("New transfer"), "Twin");
    const labels = screen.getAllByRole("option").map((o) => o.textContent ?? "");
    expect(labels.filter((l) => l.includes("Folder A : Twin R")).length).toBe(1);
    await user.click(screen.getByRole("option", { name: /Folder B : Twin R/ }));
    expect(field("New transfer").value).toBe("Expenses : Folder B : Twin R");
    expect(field("New transfer").title).toBe("Expenses : Folder B : Twin R");
    await user.type(field("New withdrawal"), "7.00");
    await user.keyboard("{Enter}");
    await waitFor(async () =>
      expect((await t.repos.ledger.listSplitsForAccount(twinB.id)).length).toBe(1),
    );
  });

  it("treats names that differ only in case as duplicates and saves to the chosen one", async () => {
    const user = userEvent.setup();
    const a = await folder("Folder A", null);
    const b = await folder("Folder B", null);
    await folder("Supplies", a);
    const lower = await folder("supplies", b);
    renderPage(checking.id);
    await waitForRow(shop1);
    await user.type(field("New transfer"), "suppl");
    await user.click(screen.getByRole("option", { name: /Folder B : supplies/ }));
    await user.type(field("New withdrawal"), "3.00");
    await user.keyboard("{Enter}");
    await waitFor(async () =>
      expect((await t.repos.ledger.listSplitsForAccount(lower.id)).length).toBe(1),
    );
  });

  it("shows paths and a path title for an active account sharing a name with an archived one", async () => {
    const user = userEvent.setup();
    const a = await folder("Folder A", null);
    const b = await folder("Folder B", null);
    const old = await folder("Twin R", a);
    const active = await folder("Twin R", b);
    const oldTx = await postTransaction(t.repos.ledger, {
      date: "2020-04-03",
      memo: "Old twin",
      splits: [
        { account_id: old.id, amount_cents: 500 },
        { account_id: checking.id, amount_cents: -500 },
      ],
    });
    await t.repos.ledger.archiveAccount(old.id);
    renderPage(checking.id);
    await waitForRow(oldTx);
    await selectRow(user, oldTx);
    await user.click(screen.getByRole("button", { name: "Edit" }));
    expect(field("Edit transfer").value).toBe("Expenses : Folder A : Twin R");
    await typeInto(user, "Edit transfer", "Twin");
    await user.click(screen.getByRole("option", { name: /Folder B : Twin R/ }));
    expect(field("Edit transfer").title).toBe("Expenses : Folder B : Twin R");
    await user.keyboard("{Enter}");
    await waitFor(async () =>
      expect((await t.repos.ledger.listSplitsForAccount(active.id)).length).toBe(1),
    );
  });

  // Fails if the title lookup gives up when an archived account has the very same path.
  it("titles a picked active account whose archived twin has the same path", async () => {
    const user = userEvent.setup();
    const parent = await folder("Folder A", null);
    const old = await folder("Twin R", parent);
    await t.repos.ledger.archiveAccount(old.id);
    const active = await folder("Twin R", parent);
    renderPage(checking.id);
    await waitForRow(shop1);
    await user.type(field("New transfer"), "Twin");
    await user.click(screen.getByRole("option", { name: /Twin R/ }));
    expect(field("New transfer").value).toBe("Expenses : Folder A : Twin R");
    expect(field("New transfer").title).toBe("Expenses : Folder A : Twin R");
    await user.type(field("New withdrawal"), "6.00");
    await user.keyboard("{Enter}");
    await waitFor(async () =>
      expect((await t.repos.ledger.listSplitsForAccount(active.id)).length).toBe(1),
    );
  });

  it("saves a memo-only edit of a transaction with two archived same-named accounts", async () => {
    const user = userEvent.setup();
    const a = await folder("Folder A", null);
    const b = await folder("Folder B", null);
    const one = await folder("Twin R", a);
    const two = await folder("Twin R", b);
    const multi = await postTransaction(t.repos.ledger, {
      date: "2020-04-04",
      memo: "Two twins",
      splits: [
        { account_id: checking.id, amount_cents: -900 },
        { account_id: one.id, amount_cents: 400 },
        { account_id: two.id, amount_cents: 500 },
      ],
    });
    await t.repos.ledger.archiveAccount(one.id);
    await t.repos.ledger.archiveAccount(two.id);
    renderPage(checking.id);
    await waitForRow(multi);
    await selectRow(user, multi);
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await user.type(field("Edit memo"), " more");
    await user.keyboard("{Enter}");
    await waitFor(async () =>
      expect((await t.repos.ledger.getTransaction(multi.id))?.memo).toBe("Two twins more"),
    );
    expect(screen.queryByText("Choose an account for every split.")).toBeNull();
  });

  it("dismisses the error alert with its close button", async () => {
    const user = userEvent.setup();
    const locked = await postTransaction(t.repos.ledger, {
      date: "2020-04-05",
      memo: "Locked",
      splits: [
        { account_id: groceries.id, amount_cents: 700 },
        { account_id: checking.id, amount_cents: -700, reconcile_state: "y" },
      ],
    });
    renderPage(checking.id);
    await waitForRow(locked);
    await deleteRow(user, locked);
    const alert = await screen.findByRole("alert");
    await user.click(within(alert).getByRole("button"));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("removes the Transaction updated message after 5 seconds", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
      renderPage(checking.id);
      await waitForRow(shop1);
      await selectRow(user, shop1);
      await user.click(screen.getByRole("button", { name: "Edit" }));
      await user.type(field("Edit memo"), "x");
      await user.keyboard("{Enter}");
      expect(await screen.findByText("Transaction updated.")).toBeTruthy();
      act(() => {
        vi.advanceTimersByTime(4900);
      });
      expect(screen.queryByText("Transaction updated.")).not.toBeNull();
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(screen.queryByText("Transaction updated.")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("carrySplits (UXP-B44)", () => {
  const line = (key: number, accountText: string, memo: string, state: "n" | "c" | "y" = "n") => ({
    key,
    accountText,
    debit: "",
    credit: "",
    memo,
    reconcileState: state,
  });
  const split = (id: number, account_id: number) =>
    ({
      id,
      transaction_id: 1,
      account_id,
      amount_cents: 0,
      memo: null,
      reconcile_state: "n",
    }) as never;
  const tx = (ids: Array<[number, number]>) =>
    ({ id: 1, splits: ids.map(([id, account]) => split(id, account)) }) as never;

  it("follows the stored split id when an outside change reordered the lines", () => {
    const typed = [line(1, "Food", "typed a"), line(2, "Fuel", "typed b")];
    const snapshot = tx([
      [10, 5],
      [11, 6],
    ]);
    // Outside: the lines now come in the other order.
    const fresh = tx([
      [11, 6],
      [10, 5],
    ]);
    const base = [line(8, "Fuel", "", "c"), line(9, "Food", "", "y")];
    const out = carrySplits(typed, snapshot, fresh, base);
    expect(out.map((l) => l.memo)).toEqual(["typed b", "typed a"]);
    expect(out[0].reconcileState).toBe("c");
    expect(out[1].reconcileState).toBe("y");
    // A reconciled line keeps the stored account, not the typed one.
    expect(out[1].accountText).toBe("Food");
  });

  it("takes a line added outside from the fresh transaction and drops a removed one", () => {
    const typed = [line(1, "Food", "typed a"), line(2, "Fuel", "typed b")];
    const snapshot = tx([
      [10, 5],
      [11, 6],
    ]);
    const fresh = tx([
      [10, 5],
      [12, 7],
    ]);
    const base = [line(8, "Food", ""), line(9, "Gifts", "")];
    const out = carrySplits(typed, snapshot, fresh, base);
    expect(out.map((l) => l.memo)).toEqual(["typed a", ""]);
    expect(out[1].accountText).toBe("Gifts");
  });

  it("uses the fresh lines when the typed lines were added to or removed from", () => {
    const typed = [line(1, "Food", "a"), line(2, "Fuel", "b"), line(3, "New", "c")];
    const snapshot = tx([
      [10, 5],
      [11, 6],
    ]);
    const fresh = tx([
      [10, 5],
      [11, 6],
    ]);
    const base = [line(8, "Food", "x"), line(9, "Fuel", "y")];
    expect(carrySplits(typed, snapshot, fresh, base)).toEqual(base);
  });
});
