// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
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
import { RegisterPage } from "../src/pages/RegisterPage";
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

function renderPage(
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
    renderPage(checking.id);
    await waitForRow(opening);
    expect(cell("balance", opening)).toBe("$500.00");
    expect(cell("balance", shop1)).toBe("$470.00");
    expect(cell("balance", shop2)).toBe("$450.00");
    // the filters default to empty (unbounded)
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
  it("lists an archived non-placeholder account with the (archived) marker", async () => {
    await t.repos.ledger.archiveAccount(fuel.id);
    renderPage();
    await screen.findByLabelText("Register account");
    const option = Array.from(selector().options).find((o) => o.value === String(fuel.id));
    expect(option?.textContent).toMatch(/Fuel R.*\(archived\)$/);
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
    expect(headers().slice(5, 7)).toEqual(expected);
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
    expect(await screen.findByText("No transactions")).toBeTruthy();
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
    await waitFor(() => expect(screen.queryByTestId(`balance-${shop1.id}`)).toBeNull());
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
    await user.click(screen.getByRole("button", { name: "Confirm delete" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/reconciled/i);
    expect(await t.repos.ledger.getTransaction(locked.id)).not.toBeNull();
    expect(screen.getByTestId(`balance-${locked.id}`)).toBeTruthy();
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
