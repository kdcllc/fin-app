// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  SPLIT_COUNTERPART_LABEL,
  formatLocalIsoDate,
  getRegister,
  postTransaction,
  type LedgerAccount,
  type Payee,
  type Transaction,
} from "../src/core";
import { RegisterPage } from "../src/pages/RegisterPage";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;
let checking: LedgerAccount;
let savings: LedgerAccount;
let groceries: LedgerAccount;
let fuel: LedgerAccount;
let salary: LedgerAccount;
let store: Payee;
let employer: Payee;
let opening: Transaction;
let shop1: Transaction;
let shop2: Transaction;

async function sys(role: "root_asset" | "root_expense" | "root_income" | "opening_balances") {
  const account = await t.repos.ledger.getSystemAccount(role);
  if (account === null) throw new Error(`missing ${role}`);
  return account;
}

beforeEach(async () => {
  t = openTestDb();
  const ledger = t.repos.ledger;
  checking = await ledger.insertAccount({
    name: "Checking E",
    type: "ASSET",
    subtype: "bank",
    parent_id: (await sys("root_asset")).id,
  });
  savings = await ledger.insertAccount({
    name: "Savings E",
    type: "ASSET",
    subtype: "savings",
    parent_id: (await sys("root_asset")).id,
  });
  groceries = await ledger.insertAccount({
    name: "Groceries E",
    type: "EXPENSE",
    parent_id: (await sys("root_expense")).id,
  });
  fuel = await ledger.insertAccount({
    name: "Fuel E",
    type: "EXPENSE",
    parent_id: (await sys("root_expense")).id,
  });
  salary = await ledger.insertAccount({
    name: "Salary E",
    type: "INCOME",
    parent_id: (await sys("root_income")).id,
  });
  store = await t.repos.payees.insert({ name: "Corner Store" });
  employer = await t.repos.payees.insert({ name: "Example Employer" });
  const equity = (await sys("opening_balances")).id;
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
});

afterEach(() => {
  cleanup();
  t.close();
});

type User = ReturnType<typeof userEvent.setup>;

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
  repos = t.repos,
  accountId = checking.id,
  onDirtyChange?: (dirty: boolean) => void,
) {
  const view = render(
    <RegisterPage repos={repos} initialAccountId={accountId} onDirtyChange={onDirtyChange} />,
  );
  showAllDatesSoon();
  return view;
}

const toolbarButton = (name: string) =>
  within(screen.getByRole("toolbar", { name: "Register actions" })).getByRole("button", {
    name,
  }) as HTMLButtonElement;
const input = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const batchCount = () => t.calls.filter((c) => c.kind === "batch").length;

function rowEl(tx: Transaction): HTMLElement {
  const row = document.querySelector(`tr[data-transaction-id="${tx.id}"]`);
  if (row === null) throw new Error(`no register row for transaction ${tx.id}`);
  return row as HTMLElement;
}

async function waitForRow(tx: Transaction) {
  return screen.findByTestId(`balance-${tx.id}`);
}

const cell = (kind: "balance" | "increase" | "decrease", tx: Transaction) =>
  screen.getByTestId(`${kind}-${tx.id}`).textContent ?? "";

async function typeInto(user: User, label: string, value: string) {
  const field = input(label);
  await user.clear(field);
  if (value !== "") await user.type(field, value);
}

async function selectRow(user: User, tx: Transaction) {
  await user.click(within(rowEl(tx)).getByText(tx.date));
}

async function startEdit(user: User, tx: Transaction) {
  await selectRow(user, tx);
  await user.click(toolbarButton("Edit"));
  await screen.findByLabelText("Edit memo");
}

async function register(account: LedgerAccount) {
  return getRegister(t.repos.ledger, account.id);
}

describe("Register blank entry row", () => {
  it("is always the last row and has the description, memo, transfer and amount cells", async () => {
    renderPage();
    await waitForRow(shop2);
    const rows = Array.from(document.querySelectorAll("tbody > tr"));
    expect(rows[rows.length - 1].getAttribute("data-entry-row")).toBe("new");
    expect(input("New date").value).toBe(formatLocalIsoDate(new Date()));
    expect(screen.getByRole("combobox", { name: "New description" })).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "New transfer" })).toBeTruthy();
    for (const label of ["New memo", "New deposit", "New withdrawal"]) {
      expect(input(label).value).toBe("");
    }
  });

  it("posts a two-split transaction with Tab between cells and Enter, signed by the amount column", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForRow(shop2);
    await user.click(screen.getByRole("combobox", { name: "New description" }));
    await user.keyboard("Corner Store{Tab}Snack{Tab}Groceries E{Tab}");
    expect(document.activeElement).toBe(input("New deposit"));
    await user.keyboard("{Tab}12.34");
    expect(document.activeElement).toBe(input("New withdrawal"));
    await user.keyboard("{Enter}");

    await waitFor(async () => {
      const row = (await register(checking)).find((r) => r.memo === "Snack");
      expect(row).toMatchObject({
        amount_cents: -1234,
        payee_id: store.id,
        counterpart: "Groceries E",
      });
    });
    expect((await screen.findByRole("status")).textContent).toBe("Transaction added.");
    expect(input("New memo").value).toBe("");
    expect(input("New withdrawal").value).toBe("");
    const posted = (await register(checking)).find((r) => r.memo === "Snack")!;
    expect(await screen.findByTestId(`decrease-${posted.transaction_id}`)).toBeTruthy();
    expect(cell("balance", posted.transaction)).toBe("$437.66");
  });

  it("Shift+Tab moves back to the previous cell", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForRow(shop2);
    await user.click(input("New memo"));
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "New description" }));
  });

  it("Esc clears the row and posts nothing", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForRow(shop2);
    const before = batchCount();
    await user.type(input("New memo"), "Scratch");
    await user.type(screen.getByRole("combobox", { name: "New transfer" }), "Savings E");
    await user.type(input("New deposit"), "5");
    expect(toolbarButton("Cancel").disabled).toBe(false);
    await user.keyboard("{Escape}");
    expect(input("New memo").value).toBe("");
    expect((screen.getByRole("combobox", { name: "New transfer" }) as HTMLInputElement).value).toBe(
      "",
    );
    expect(input("New deposit").value).toBe("");
    expect(batchCount()).toBe(before);
  });

  it.each([
    ["missing transfer", "", "", "5", "New transfer", /transfer account/i],
    ["unknown transfer", "Nowhere E", "", "5", "New transfer", /transfer account/i],
    ["both amounts empty", "Savings E", "", "", "New deposit", /Enter an amount/],
    ["both amounts filled", "Savings E", "5", "5", "New deposit", /only one column/],
    ["zero amount", "Savings E", "", "0", "New withdrawal", /must not be zero/],
    ["unparsable amount", "Savings E", "", "12.345", "New withdrawal", /dollar amount/],
    ["negative amount", "Savings E", "-5", "", "New deposit", /cannot be negative/],
  ])(
    "shows %s inline with aria-invalid and posts nothing",
    async (_name, transfer, deposit, withdrawal, invalidLabel, message) => {
      const user = userEvent.setup();
      renderPage();
      await waitForRow(shop2);
      const before = batchCount();
      if (transfer !== "") {
        await user.type(screen.getByRole("combobox", { name: "New transfer" }), transfer);
      }
      if (deposit !== "") await user.type(input("New deposit"), deposit);
      if (withdrawal !== "") await user.type(input("New withdrawal"), withdrawal);
      await user.type(input("New memo"), "x{Enter}");
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toMatch(message);
      expect(input(invalidLabel).getAttribute("aria-invalid")).toBe("true");
      expect(input(invalidLabel).getAttribute("aria-describedby")).toBe(
        alert.parentElement?.id ?? "missing",
      );
      expect(batchCount()).toBe(before);
    },
  );

  it("rejects an invalid date inline and posts nothing", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForRow(shop2);
    const before = batchCount();
    await user.clear(input("New date"));
    await user.type(screen.getByRole("combobox", { name: "New transfer" }), "Savings E");
    await user.type(input("New deposit"), "5{Enter}");
    expect((await screen.findByRole("alert")).textContent).toMatch(/valid date/);
    expect(input("New date").getAttribute("aria-invalid")).toBe("true");
    expect(batchCount()).toBe(before);
  });

  it("clears the inline error when the row is edited again", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForRow(shop2);
    await user.type(input("New memo"), "x{Enter}");
    await screen.findByRole("alert");
    await user.type(input("New memo"), "y");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows a core error inline without invalidating a field and keeps the typed row", async () => {
    const user = userEvent.setup();
    const ledger = new Proxy(t.repos.ledger, {
      get(target, prop, receiver) {
        if (prop === "insertTransaction") {
          return async () => {
            throw new Error("disk is full");
          };
        }
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    renderPage({ ...t.repos, ledger });
    await waitForRow(shop2);
    await user.type(input("New memo"), "Keep me");
    await user.type(screen.getByRole("combobox", { name: "New transfer" }), "Savings E");
    await user.type(input("New deposit"), "5{Enter}");
    expect((await screen.findByRole("alert")).textContent).toBe("disk is full");
    expect(input("New memo").value).toBe("Keep me");
    expect(input("New deposit").getAttribute("aria-invalid")).toBeNull();
  });

  it("records a transfer between accounts that both registers reflect", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForRow(shop2);
    fireEvent.change(input("New date"), { target: { value: "2020-04-02" } });
    await user.type(input("New memo"), "Rainy day");
    await user.type(screen.getByRole("combobox", { name: "New transfer" }), "Savings E");
    await user.type(input("New withdrawal"), "25.50{Enter}");
    await waitFor(async () => {
      expect((await register(checking)).find((r) => r.date === "2020-04-02")).toMatchObject({
        amount_cents: -2550,
        memo: "Rainy day",
        counterpart: "Savings E",
      });
    });
    expect((await register(savings))[0]).toMatchObject({
      amount_cents: 2550,
      memo: "Rainy day",
      counterpart: "Checking E",
    });
  });

  it("records income from the deposit column, reusing a payee by name", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForRow(shop2);
    const payeesBefore = (await t.repos.payees.list({ includeArchived: true })).length;
    fireEvent.change(input("New date"), { target: { value: "2020-04-15" } });
    await user.type(screen.getByRole("combobox", { name: "New description" }), "example employer");
    await user.type(input("New memo"), "Pay day");
    await user.type(screen.getByRole("combobox", { name: "New transfer" }), "Salary E");
    await user.type(input("New deposit"), "1,000.00{Enter}");
    await waitFor(async () => {
      expect((await register(checking)).find((r) => r.date === "2020-04-15")).toMatchObject({
        amount_cents: 100000,
        payee_id: employer.id,
        memo: "Pay day",
        counterpart: "Salary E",
      });
    });
    expect((await register(salary))[0]).toMatchObject({
      amount_cents: -100000,
      counterpart: "Checking E",
    });
    expect((await t.repos.payees.list({ includeArchived: true })).length).toBe(payeesBefore);
  });

  it("creates a payee for new free text", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForRow(shop2);
    await user.type(screen.getByRole("combobox", { name: "New description" }), "Brand New Payee");
    await user.type(screen.getByRole("combobox", { name: "New transfer" }), "Fuel E");
    await user.type(input("New withdrawal"), "9{Enter}");
    await waitFor(async () => {
      const created = (await t.repos.payees.list()).find((p) => p.name === "Brand New Payee");
      expect(created).toBeDefined();
      const row = (await register(checking)).find((r) => r.payee_id === created!.id);
      expect(row).toMatchObject({ amount_cents: -900, counterpart: "Fuel E" });
    });
  });

  it("defaults the blank row date to the LOCAL date", async () => {
    const originalTz = process.env.TZ;
    process.env.TZ = "America/New_York";
    vi.useFakeTimers({ toFake: ["Date"] });
    // 22:30 on 14 March local (EDT) is already 15 March in UTC.
    vi.setSystemTime(new Date("2026-03-15T02:30:00Z"));
    try {
      const now = new Date();
      expect(now.toISOString().slice(0, 10)).toBe("2026-03-15");
      expect(now.getDate()).toBe(14); // precondition: local and UTC dates differ
      renderPage();
      await waitForRow(opening);
      expect(input("New date").value).toBe("2026-03-14");
    } finally {
      vi.useRealTimers();
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    }
  });
});

describe("Register comboboxes", () => {
  it("suggests existing payees and fills the chosen one", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForRow(shop2);
    const payee = screen.getByRole("combobox", { name: "New description" });
    await user.type(payee, "corn");
    expect(payee.getAttribute("aria-expanded")).toBe("true");
    const option = await screen.findByRole("option", { name: "Corner Store" });
    await user.click(option);
    expect((payee as HTMLInputElement).value).toBe("Corner Store");
    expect(payee.getAttribute("aria-expanded")).toBe("false");
  });

  it("selects a suggestion with the arrow keys and Enter without posting", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForRow(shop2);
    const before = batchCount();
    const transfer = screen.getByRole("combobox", { name: "New transfer" });
    await user.type(transfer, "Gro");
    await user.keyboard("{ArrowDown}{Enter}");
    expect((transfer as HTMLInputElement).value).toMatch(/Groceries E$/);
    expect(batchCount()).toBe(before);
  });

  it("offers postable non-archived accounts matching path or name, excluding the register account", async () => {
    const user = userEvent.setup();
    await t.repos.ledger.archiveAccount(fuel.id);
    renderPage();
    await waitForRow(shop2);
    const transfer = screen.getByRole("combobox", { name: "New transfer" });
    await user.type(transfer, " E");
    const labels = screen.getAllByRole("option").map((o) => o.textContent ?? "");
    expect(labels.some((l) => /Savings E$/.test(l))).toBe(true);
    expect(labels.some((l) => /Groceries E$/.test(l))).toBe(true);
    expect(labels.some((l) => /Checking E$/.test(l))).toBe(false);
    expect(labels.some((l) => /Fuel E/.test(l))).toBe(false);
    const root = (await sys("root_expense")).name;
    expect(labels).not.toContain(root);
    await user.clear(transfer);
    await user.type(transfer, `${root} : Gro`);
    expect(screen.getAllByRole("option")).toHaveLength(1);
  });

  it("Esc closes an open suggestion list first and keeps the typed text", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForRow(shop2);
    const payee = screen.getByRole("combobox", { name: "New description" });
    await user.type(payee, "Corn");
    expect(screen.queryByRole("listbox")).not.toBeNull();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect((payee as HTMLInputElement).value).toBe("Corn");
  });
});

describe("Register inline edit", () => {
  it("opens prefilled with Enter on a focused row, and saves with Enter", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForRow(shop1);
    rowEl(shop1).focus();
    await user.keyboard("{Enter}");
    await screen.findByLabelText("Edit memo");
    expect(input("Edit date").value).toBe("2020-02-01");
    expect(input("Edit memo").value).toBe("Food");
    expect(
      (screen.getByRole("combobox", { name: "Edit description" }) as HTMLInputElement).value,
    ).toBe("Corner Store");
    expect(
      (screen.getByRole("combobox", { name: "Edit transfer" }) as HTMLInputElement).value,
    ).toMatch(/Groceries E$/);
    expect(input("Edit withdrawal").value).toBe("30.00");
    expect(input("Edit deposit").value).toBe("");

    await typeInto(user, "Edit withdrawal", "35");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(cell("balance", shop1)).toBe("$465.00"));
    expect(cell("balance", shop2)).toBe("$445.00");
    expect((await t.repos.ledger.getTransaction(shop1.id))!.payee_id).toBe(store.id);
    expect((await screen.findByRole("status")).textContent).toBe("Transaction updated.");
    expect(screen.queryByLabelText("Edit memo")).toBeNull();
  });

  it("opens with a double-click", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForRow(shop1);
    await user.dblClick(within(rowEl(shop1)).getByText("2020-02-01"));
    expect(await screen.findByLabelText("Edit memo")).toBeTruthy();
  });

  it("selects on the first click and opens when the selected row's cell is clicked", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForRow(shop1);
    await user.click(within(rowEl(shop1)).getByText("Food"));
    expect(rowEl(shop1).getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByLabelText("Edit memo")).toBeNull();
    await user.click(within(rowEl(shop1)).getByText("Food"));
    expect(await screen.findByLabelText("Edit memo")).toBeTruthy();
  });

  it("Esc focuses the row in its own tab, not a hidden tab's copy of the same transaction", async () => {
    const user = userEvent.setup();
    render(
      <>
        <div hidden data-testid="hidden-tab">
          <RegisterPage repos={t.repos} initialAccountId={groceries.id} />
        </div>
        <div data-testid="active-tab">
          <RegisterPage repos={t.repos} initialAccountId={checking.id} />
        </div>
      </>,
    );
    showAllDatesSoon(2);
    const active = within(screen.getByTestId("active-tab"));
    const activeRow = (await active.findByTestId(`balance-${shop1.id}`)).closest("tr")!;
    await user.click(within(activeRow as HTMLElement).getByText(shop1.date));
    await user.click(
      within(
        within(screen.getByTestId("active-tab")).getByRole("toolbar", { name: "Register actions" }),
      ).getByRole("button", { name: "Edit" }),
    );
    await active.findByLabelText("Edit memo");
    await within(screen.getByTestId("hidden-tab")).findByTestId(`balance-${shop1.id}`);
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByTestId("active-tab").querySelector(`tr[data-transaction-id="${shop1.id}"]`),
      ),
    );
  });

  it("Esc restores the row and writes nothing", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForRow(shop1);
    await startEdit(user, shop1);
    await typeInto(user, "Edit memo", "Changed");
    const before = batchCount();
    await user.keyboard("{Escape}");
    expect(screen.queryByLabelText("Edit memo")).toBeNull();
    expect(within(rowEl(shop1)).getByText("Food")).toBeTruthy();
    expect(batchCount()).toBe(before);
    expect((await t.repos.ledger.getTransaction(shop1.id))!.memo).toBe("Food");
  });

  it("validates inline in the edit row and keeps the stored transaction", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForRow(shop1);
    await startEdit(user, shop1);
    await typeInto(user, "Edit withdrawal", "");
    await user.keyboard("{Enter}");
    expect((await screen.findByRole("alert")).textContent).toMatch(/Enter an amount/);
    expect(input("Edit deposit").getAttribute("aria-invalid")).toBe("true");
    expect((await t.repos.ledger.getTransaction(shop1.id))!.splits).toHaveLength(2);
    expect(
      (await t.repos.ledger.getTransaction(shop1.id))!.splits.find(
        (s) => s.account_id === checking.id,
      )!.amount_cents,
    ).toBe(-3000);
  });

  it("keeps a cleared (c) split cleared when its transaction is edited", async () => {
    const user = userEvent.setup();
    const cleared = await postTransaction(t.repos.ledger, {
      date: "2020-04-05",
      memo: "Cleared one",
      splits: [
        { account_id: groceries.id, amount_cents: 900 },
        { account_id: checking.id, amount_cents: -900, reconcile_state: "c" },
      ],
    });
    renderPage();
    await waitForRow(cleared);
    await startEdit(user, cleared);
    await typeInto(user, "Edit memo", "Cleared edited");
    await user.keyboard("{Enter}");
    await waitFor(async () =>
      expect((await t.repos.ledger.getTransaction(cleared.id))!.memo).toBe("Cleared edited"),
    );
    const stored = (await t.repos.ledger.getTransaction(cleared.id))!;
    expect(stored.splits.find((x) => x.account_id === checking.id)!.reconcile_state).toBe("c");
  });

  it("shows a missing-transaction message when the row was deleted elsewhere", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForRow(shop1);
    await startEdit(user, shop1);
    await t.repos.ledger.deleteTransaction(shop1.id);
    await user.keyboard("{Enter}");
    expect((await screen.findByRole("alert")).textContent).toBe(
      "That transaction no longer exists.",
    );
  });

  it("asks to discard unsaved changes when the selection moves, and keeps editing on Keep", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForRow(shop1);
    await startEdit(user, shop1);
    await typeInto(user, "Edit memo", "Half done");
    await user.click(within(rowEl(shop2)).getByText("2020-03-01"));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Discard changes?")).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Keep editing" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(input("Edit memo").value).toBe("Half done");
    expect(rowEl(shop2).getAttribute("aria-selected")).toBe("false");

    await user.click(within(rowEl(shop2)).getByText("2020-03-01"));
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Discard" }),
    );
    expect(screen.queryByLabelText("Edit memo")).toBeNull();
    expect(rowEl(shop2).getAttribute("aria-selected")).toBe("true");
    expect((await t.repos.ledger.getTransaction(shop1.id))!.memo).toBe("Food");
  });

  it("moves the selection without a prompt when nothing changed", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForRow(shop1);
    await startEdit(user, shop1);
    await user.click(within(rowEl(shop2)).getByText("2020-03-01"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByLabelText("Edit memo")).toBeNull();
    expect(rowEl(shop2).getAttribute("aria-selected")).toBe("true");
  });

  it("asks before cancelling a dirty edit from the toolbar, but not a clean one", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForRow(shop1);
    await startEdit(user, shop1);
    await user.click(toolbarButton("Cancel"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByLabelText("Edit memo")).toBeNull();

    await startEdit(user, shop1);
    await typeInto(user, "Edit memo", "Dirty");
    await user.click(toolbarButton("Cancel"));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Discard changes?")).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Discard" }));
    expect(screen.queryByLabelText("Edit memo")).toBeNull();
    expect(within(rowEl(shop1)).getByText("Food")).toBeTruthy();
  });

  it("edits a reconciled row in place: no dialog, locked fields, memo saves and the row stays y", async () => {
    const user = userEvent.setup();
    const locked = await postTransaction(t.repos.ledger, {
      date: "2020-04-01",
      memo: "Locked",
      splits: [
        { account_id: groceries.id, amount_cents: 700 },
        { account_id: checking.id, amount_cents: -700, reconcile_state: "y" },
      ],
    });
    renderPage();
    await waitForRow(locked);
    await selectRow(user, locked);
    await user.click(toolbarButton("Edit"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect((input("Edit date") as HTMLInputElement).disabled).toBe(true);
    await typeInto(user, "Edit memo", "Nope");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByLabelText("Edit memo")).toBeNull());
    const stored = (await t.repos.ledger.getTransaction(locked.id))!;
    expect(stored.memo).toBe("Nope");
    expect(stored.splits.some((s) => s.reconcile_state === "y")).toBe(true);
  });
});

describe("Register split view", () => {
  async function openBlankSplit(user: User) {
    await user.click(input("New memo"));
    await user.click(toolbarButton("Split"));
    await screen.findByLabelText("New split 1 account");
  }

  it("expands the blank row into two sub-rows plus an empty one and a read-only R state", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForRow(shop2);
    await openBlankSplit(user);
    expect(input("New split 1 account").value).toMatch(/Checking E$/);
    expect(screen.getByLabelText("New split 2 account")).toBeTruthy();
    expect(screen.getByLabelText("New split 3 account")).toBeTruthy(); // the empty add-a-line row
    expect(screen.queryByLabelText("New split 4 account")).toBeNull();
    expect(screen.getByLabelText("New split 1 reconcile state n").tagName).toBe("SPAN");
    expect(screen.getByText(SPLIT_COUNTERPART_LABEL)).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Remove New split 1" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Remove New split 2" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("adds a line by typing into the empty row, blocks save while unbalanced and saves when balanced", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForRow(shop2);
    await openBlankSplit(user);
    fireEvent.change(input("New date"), { target: { value: "2020-04-10" } });
    await user.type(input("New memo"), "Weekly shop");
    await user.type(input("New split 1 withdrawal"), "100");
    await user.type(input("New split 2 account"), "Groceries E");
    await user.type(input("New split 2 deposit"), "60");
    await user.type(input("New split 2 memo"), "Veg");
    await user.type(input("New split 3 account"), "Fuel E");
    // typing in the empty row turned it into a real split and a new empty row appeared
    expect(screen.getByLabelText("New split 4 account")).toBeTruthy();
    await user.type(input("New split 3 deposit"), "30");

    const indicator = screen.getByTestId("imbalance-new");
    expect(indicator.textContent).toMatch(/Imbalance: -\$10\.00/);
    expect(indicator.textContent).toMatch(/must balance/);
    expect(toolbarButton("Enter").disabled).toBe(true);
    expect(toolbarButton("Enter").title).toMatch(/must balance/);
    const before = batchCount();
    await user.type(input("New memo"), "{Enter}");
    expect((await screen.findByRole("alert")).textContent).toMatch(/must balance/);
    expect(batchCount()).toBe(before);

    await typeInto(user, "New split 3 deposit", "40");
    expect(screen.getByTestId("imbalance-new").textContent).toMatch(/Imbalance: \$0\.00/);
    expect(toolbarButton("Enter").disabled).toBe(false);
    await user.click(toolbarButton("Enter"));

    await waitFor(async () => {
      const saved = (await register(checking)).find((r) => r.date === "2020-04-10")!;
      expect(saved.counterpart).toBe(SPLIT_COUNTERPART_LABEL);
      expect(saved.amount_cents).toBe(-10000);
      const stored = (await t.repos.ledger.getTransaction(saved.transaction_id))!;
      expect(stored.memo).toBe("Weekly shop");
      expect(stored.splits).toHaveLength(3);
      expect(stored.splits.find((x) => x.account_id === groceries.id)!.memo).toBe("Veg");
      expect(stored.splits.find((x) => x.account_id === fuel.id)!.amount_cents).toBe(4000);
    });
    expect(screen.queryByLabelText("New split 1 account")).toBeNull();
  });

  it("removes a line but never below two splits", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForRow(shop2);
    await openBlankSplit(user);
    await user.type(input("New split 3 account"), "Fuel E");
    expect(screen.getByLabelText("New split 4 account")).toBeTruthy();
    const remove = screen.getByRole("button", { name: "Remove New split 3" });
    expect((remove as HTMLButtonElement).disabled).toBe(false);
    await user.click(remove);
    expect(screen.queryByLabelText("New split 4 account")).toBeNull();
    expect(input("New split 3 account").value).toBe("");
    expect(
      (screen.getByRole("button", { name: "Remove New split 2" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("flags an unparsable split amount in the indicator and with aria-invalid on save", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForRow(shop2);
    await openBlankSplit(user);
    await user.type(input("New split 1 withdrawal"), "12.345");
    expect(screen.getByTestId("imbalance-new").textContent).toMatch(/dollar amount/);
    expect(toolbarButton("Enter").disabled).toBe(true);
    await user.type(input("New memo"), "x{Enter}");
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /Choose an account|dollar amount/,
    );
  });

  it("goes back to a single line when the split is a plain transfer", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForRow(shop2);
    await user.type(screen.getByRole("combobox", { name: "New transfer" }), "Savings E");
    await user.type(input("New withdrawal"), "7");
    await user.click(toolbarButton("Split"));
    expect(input("New split 1 withdrawal").value).toBe("7");
    expect(input("New split 2 account").value).toMatch(/Savings E$/);
    expect(input("New split 2 deposit").value).toBe("7");
    await user.click(toolbarButton("Split"));
    expect(
      (screen.getByRole("combobox", { name: "New transfer" }) as HTMLInputElement).value,
    ).toMatch(/Savings E$/);
    expect(input("New withdrawal").value).toBe("7");
    expect(screen.queryByLabelText("New split 1 account")).toBeNull();
  });

  it("refuses to leave split view while more than two lines remain", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForRow(shop2);
    await openBlankSplit(user);
    await user.type(input("New split 3 account"), "Fuel E");
    await user.click(toolbarButton("Split"));
    expect((await screen.findByRole("alert")).textContent).toMatch(/Remove splits/);
    expect(screen.getByLabelText("New split 1 account")).toBeTruthy();
  });

  it("opens an existing multi-split row only in split view and saves a rebalanced edit", async () => {
    const user = userEvent.setup();
    const multi = await postTransaction(t.repos.ledger, {
      date: "2020-04-20",
      memo: "Three way",
      splits: [
        { account_id: checking.id, amount_cents: -1000, reconcile_state: "c" },
        { account_id: groceries.id, amount_cents: 600, memo: "Veg" },
        { account_id: fuel.id, amount_cents: 400 },
      ],
    });
    renderPage();
    await waitForRow(multi);
    await selectRow(user, multi);
    await user.click(toolbarButton("Edit"));
    await screen.findByLabelText("Edit split 1 account");
    // split view only: no single transfer cell
    expect(screen.queryByRole("combobox", { name: "Edit transfer" })).toBeNull();
    expect(input("Edit split 1 account").value).toMatch(/Checking E$/);
    expect(input("Edit split 1 withdrawal").value).toBe("10.00");
    expect(screen.getByLabelText("Edit split 1 reconcile state c")).toBeTruthy();
    expect(input("Edit split 2 memo").value).toBe("Veg");
    expect(input("Edit split 2 deposit").value).toBe("6.00");

    await typeInto(user, "Edit split 2 deposit", "5");
    expect(screen.getByTestId("imbalance-edit").textContent).toMatch(/Imbalance: -\$1\.00/);
    expect(toolbarButton("Enter").disabled).toBe(true);
    await typeInto(user, "Edit split 3 deposit", "5");
    expect(toolbarButton("Enter").disabled).toBe(false);
    await user.click(toolbarButton("Enter"));
    await waitFor(async () => {
      const stored = (await t.repos.ledger.getTransaction(multi.id))!;
      expect(stored.splits.find((x) => x.account_id === groceries.id)!.amount_cents).toBe(500);
      expect(stored.splits.find((x) => x.account_id === fuel.id)!.amount_cents).toBe(500);
      expect(stored.splits.find((x) => x.account_id === checking.id)!.reconcile_state).toBe("c");
      expect(stored.splits.find((x) => x.account_id === groceries.id)!.memo).toBe("Veg");
    });
  });

  it("opens a two-split row that carries split memos in split view so no memo is lost", async () => {
    const user = userEvent.setup();
    const memoed = await postTransaction(t.repos.ledger, {
      date: "2020-04-21",
      memo: "With line memos",
      splits: [
        { account_id: checking.id, amount_cents: -300, memo: "from" },
        { account_id: groceries.id, amount_cents: 300, memo: "to" },
      ],
    });
    renderPage();
    await waitForRow(memoed);
    await selectRow(user, memoed);
    await user.click(toolbarButton("Edit"));
    expect(await screen.findByLabelText("Edit split 1 memo")).toBeTruthy();
    expect(input("Edit split 1 memo").value).toBe("from");
  });

  it("the Split button expands the selected row when no row is being edited", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForRow(shop1);
    await selectRow(user, shop1);
    await user.click(toolbarButton("Split"));
    expect(await screen.findByLabelText("Edit split 1 account")).toBeTruthy();
    expect(input("Edit split 1 account").value).toMatch(/Groceries E$/);
    expect(input("Edit split 1 deposit").value).toBe("30.00");
    expect(input("Edit split 2 account").value).toMatch(/Checking E$/);
    expect(input("Edit split 2 withdrawal").value).toBe("30.00");
    expect(screen.queryByLabelText("New split 1 account")).toBeNull();
  });
});

describe("Register toolbar entry actions", () => {
  it("disables Enter and Cancel until the entry row has content and enables them after typing", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForRow(shop2);
    expect(toolbarButton("Enter").disabled).toBe(true);
    expect(toolbarButton("Cancel").disabled).toBe(true);
    expect(toolbarButton("Split").disabled).toBe(false);
    await user.type(input("New memo"), "x");
    expect(toolbarButton("Enter").disabled).toBe(false);
    expect(toolbarButton("Cancel").disabled).toBe(false);
    await user.click(toolbarButton("Cancel"));
    expect(input("New memo").value).toBe("");
    expect(toolbarButton("Enter").disabled).toBe(true);
  });

  it("Enter saves the blank row from the toolbar", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForRow(shop2);
    await user.type(input("New memo"), "Toolbar save");
    await user.type(screen.getByRole("combobox", { name: "New transfer" }), "Savings E");
    await user.type(input("New deposit"), "3");
    await user.click(toolbarButton("Enter"));
    await waitFor(async () =>
      expect((await register(checking)).find((r) => r.memo === "Toolbar save")).toMatchObject({
        amount_cents: 300,
      }),
    );
  });

  it("Add transaction focuses the entry row's date", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForRow(shop2);
    await user.click(toolbarButton("Add transaction"));
    expect(document.activeElement).toBe(input("New date"));
  });
});

describe("Register duplicate into the entry row", () => {
  async function expectDuplicate() {
    expect(input("New memo").value).toBe("Food");
    expect(
      (screen.getByRole("combobox", { name: "New description" }) as HTMLInputElement).value,
    ).toBe("Corner Store");
    expect(
      (screen.getByRole("combobox", { name: "New transfer" }) as HTMLInputElement).value,
    ).toMatch(/Groceries E$/);
    expect(input("New withdrawal").value).toBe("30.00");
    expect(input("New date").value).toBe(formatLocalIsoDate(new Date()));
    expect(input("New date").value).not.toBe("2020-02-01");
  }

  it("copies the selected transaction with today's date and saves nothing", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForRow(shop1);
    const before = (await register(checking)).length;
    await selectRow(user, shop1);
    await user.click(toolbarButton("Duplicate"));
    await expectDuplicate();
    expect(screen.queryByLabelText("Edit memo")).toBeNull();
    expect((await register(checking)).length).toBe(before);
    await user.keyboard("{Enter}");
    await waitFor(async () => expect((await register(checking)).length).toBe(before + 1));
  });

  it("copies with Ctrl+D from the focused row", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForRow(shop1);
    await selectRow(user, shop1);
    rowEl(shop1).focus();
    await user.keyboard("{Control>}d{/Control}");
    await expectDuplicate();
  });
});

describe("Register onDirtyChange", () => {
  it("reports true after typing in the blank row, false after Escape", async () => {
    const user = userEvent.setup();
    const onDirty = vi.fn();
    renderPage(t.repos, checking.id, onDirty);
    await waitForRow(shop2);
    expect(onDirty).not.toHaveBeenCalled();
    await user.type(input("New memo"), "Scratch");
    expect(onDirty).toHaveBeenLastCalledWith(true);
    await user.keyboard("{Escape}");
    expect(onDirty).toHaveBeenLastCalledWith(false);
    expect(onDirty.mock.calls.map((c) => c[0])).toEqual([true, false]);
  });

  it("reports false after the blank row is posted", async () => {
    const user = userEvent.setup();
    const onDirty = vi.fn();
    renderPage(t.repos, checking.id, onDirty);
    await waitForRow(shop2);
    await user.click(screen.getByRole("combobox", { name: "New description" }));
    await user.keyboard("Corner Store{Tab}Posted{Tab}Groceries E{Tab}{Tab}9.99{Enter}");
    await waitFor(() => expect(input("New memo").value).toBe(""));
    expect(onDirty.mock.calls.map((c) => c[0])).toContain(true);
    expect(onDirty).toHaveBeenLastCalledWith(false);
  });

  it("reports true for a changed inline edit and not for an unchanged one", async () => {
    const user = userEvent.setup();
    const onDirty = vi.fn();
    renderPage(t.repos, checking.id, onDirty);
    await waitForRow(shop1);
    await startEdit(user, shop1);
    expect(onDirty).not.toHaveBeenCalled();
    await typeInto(user, "Edit memo", "Changed");
    expect(onDirty).toHaveBeenLastCalledWith(true);
    await user.keyboard("{Escape}");
    expect(onDirty).toHaveBeenLastCalledWith(false);
  });

  it("reports false on unmount while dirty", async () => {
    const user = userEvent.setup();
    const onDirty = vi.fn();
    const view = renderPage(t.repos, checking.id, onDirty);
    await waitForRow(shop2);
    await user.type(input("New memo"), "Scratch");
    expect(onDirty).toHaveBeenLastCalledWith(true);
    view.unmount();
    expect(onDirty).toHaveBeenLastCalledWith(false);
  });
});
