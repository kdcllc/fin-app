// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  formatLocalIsoDate,
  postTransaction,
  startOrResume,
  type LedgerAccount,
  type Transaction,
} from "../src/core";
import { BookReadOnlyContext } from "../src/book-access";
import { AccountsPage } from "../src/pages/AccountsPage";
import { RegisterPage } from "../src/pages/RegisterPage";
import { ReconcilePage } from "../src/pages/ReconcilePage";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;
let parent: LedgerAccount;
let child: LedgerAccount;
let spare: LedgerAccount;
let spend: LedgerAccount;
let tx: Transaction;
const today = formatLocalIsoDate(new Date());

async function sys(role: "root_asset" | "root_expense") {
  return (await t.repos.ledger.getSystemAccount(role))!;
}

beforeEach(async () => {
  window.localStorage.clear();
  t = openTestDb();
  const ledger = t.repos.ledger;
  parent = await ledger.insertAccount({
    name: "Parent Zed",
    type: "ASSET",
    parent_id: (await sys("root_asset")).id,
  });
  child = await ledger.insertAccount({
    name: "Child Zed",
    type: "ASSET",
    subtype: "bank",
    parent_id: parent.id,
  });
  spare = await ledger.insertAccount({
    name: "Spare Zed",
    type: "ASSET",
    subtype: "bank",
    parent_id: (await sys("root_asset")).id,
  });
  spend = await ledger.insertAccount({
    name: "Spend Zed",
    type: "EXPENSE",
    parent_id: (await sys("root_expense")).id,
  });
  tx = await postTransaction(ledger, {
    date: today,
    memo: "Zed memo",
    splits: [
      { account_id: spend.id, amount_cents: 4321 },
      { account_id: child.id, amount_cents: -4321 },
    ],
  });
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
  t.close();
});

type User = ReturnType<typeof userEvent.setup>;

function renderAccounts(readOnly = false) {
  return render(
    <BookReadOnlyContext.Provider value={readOnly}>
      <AccountsPage repos={t.repos} onOpenRegister={vi.fn()} onReconcile={vi.fn()} />
    </BookReadOnlyContext.Provider>,
  );
}

async function select(user: User, name: string) {
  const button = await screen.findByRole("button", { name });
  await user.click(
    within(button.closest('[role="row"]') as HTMLElement).getAllByRole("gridcell")[1],
  );
}

function toolbar(name: string): HTMLButtonElement {
  return within(screen.getByRole("toolbar", { name: "Account actions" })).getByRole("button", {
    name,
  }) as HTMLButtonElement;
}

function confirmButton(): HTMLElement {
  return within(screen.getByRole("dialog", { name: "Close account" })).getByRole("button", {
    name: "Close account",
  });
}

async function flag(account: LedgerAccount): Promise<boolean> {
  return (await t.repos.ledger.getAccount(account.id))!.archived;
}

describe("closing from the Accounts toolbar", () => {
  it("confirms with the history, reports and reopen wording, then closes and reopens", async () => {
    const user = userEvent.setup();
    renderAccounts();
    await select(user, "Spare Zed");
    await user.click(toolbar("Close account"));
    const dialog = screen.getByRole("dialog", { name: "Close account" });
    expect(dialog.textContent).toMatch(/hidden from lists/);
    expect(dialog.textContent).toMatch(/keeps its history/);
    expect(dialog.textContent).toMatch(/still counts in reports/);
    expect(dialog.textContent).toMatch(/can be reopened/);
    expect(dialog.textContent).not.toMatch(/balance today/);
    expect(await flag(spare)).toBe(false);
    await user.click(confirmButton());
    await waitFor(async () => expect(await flag(spare)).toBe(true));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Spare Zed" })).toBeNull());
    expect(screen.getByRole("status").textContent).toBe('Closed account "Spare Zed".');

    await user.click(screen.getByLabelText("Show closed accounts"));
    await select(user, "Spare Zed");
    expect(toolbar("Reopen account").disabled).toBe(false);
    await user.click(toolbar("Reopen account"));
    await waitFor(async () => expect(await flag(spare)).toBe(false));
    expect(screen.getByRole("status").textContent).toBe('Reopened account "Spare Zed".');
  });

  it("shows a non-zero balance that stays in the totals, and closing is still allowed", async () => {
    const user = userEvent.setup();
    renderAccounts();
    await select(user, "Child Zed");
    await user.click(toolbar("Close account"));
    const dialog = screen.getByRole("dialog", { name: "Close account" });
    await waitFor(() => expect(dialog.textContent).toMatch(/balance today is.*43\.21/));
    expect(dialog.textContent).toMatch(/stays in the totals/);
    await user.click(confirmButton());
    await waitFor(async () => expect(await flag(child)).toBe(true));
  });

  it("refuses an account with an open subaccount and names it", async () => {
    const user = userEvent.setup();
    renderAccounts();
    await select(user, "Parent Zed");
    await user.click(toolbar("Close account"));
    await user.click(confirmButton());
    expect(
      await screen.findByText(/Child Zed/, { selector: "[role=alert] *, [role=alert]" }),
    ).toBeTruthy();
    expect(await flag(parent)).toBe(false);
  });

  it("gives a reason when a root account or a read-only book disables it", async () => {
    const user = userEvent.setup();
    renderAccounts();
    await select(user, "Assets");
    expect(toolbar("Close account").disabled).toBe(true);
    expect(toolbar("Close account").title).toMatch(/cannot be closed/i);
    cleanup();
    renderAccounts(true);
    await select(user, "Spare Zed");
    expect(toolbar("Close account").disabled).toBe(true);
    expect(toolbar("Close account").title).toBe("This book is read-only.");
  });
});

describe("closing from account details", () => {
  it("closes and reopens from the details dialog", async () => {
    const user = userEvent.setup();
    renderAccounts();
    await select(user, "Spare Zed");
    await user.click(toolbar("Details"));
    const details = await screen.findByRole("dialog", { name: "Account details" });
    await user.click(await within(details).findByRole("button", { name: "Close account" }));
    await user.click(confirmButton());
    await waitFor(async () => expect(await flag(spare)).toBe(true));
    const reopen = await within(details).findByRole("button", { name: "Reopen account" });
    await user.click(reopen);
    await waitFor(async () => expect(await flag(spare)).toBe(false));
    expect(await within(details).findByRole("button", { name: "Close account" })).toBeTruthy();
  });

  // Fails if Close account sits beside the dialog's own Close button or looks like it.
  it("keeps Close account apart from the dialog's Close button, in order and in look", async () => {
    const user = userEvent.setup();
    renderAccounts();
    await select(user, "Spare Zed");
    await user.click(toolbar("Details"));
    const details = await screen.findByRole("dialog", { name: "Account details" });
    const toggle = await within(details).findByRole("button", { name: "Close account" });
    const dialogClose = within(details).getByRole("button", { name: "Close" });
    const footer = toggle.parentElement as HTMLElement;
    const buttons = Array.from(footer.querySelectorAll("button"));
    expect(buttons[0]).toBe(toggle);
    expect(buttons[buttons.length - 1]).toBe(dialogClose);
    expect(buttons.indexOf(dialogClose) - buttons.indexOf(toggle)).toBeGreaterThan(1);
    expect(toggle.className).toContain("ui-button--danger");
    expect(toggle.className).toContain("account-details__toggle-closed");
    expect(dialogClose.className).not.toContain("ui-button--danger");
  });

  it("disables both with the read-only reason", async () => {
    const user = userEvent.setup();
    renderAccounts(true);
    await select(user, "Spare Zed");
    await user.click(toolbar("Details"));
    const details = await screen.findByRole("dialog", { name: "Account details" });
    const button = await within(details).findByRole("button", { name: "Close account" });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(button.title).toBe("This book is read-only.");
  });
});

describe("a closed account's register and reconciliation", () => {
  it("stays open with a Closed note when closed from its own Account details", async () => {
    const user = userEvent.setup();
    render(<RegisterPage repos={t.repos} initialAccountId={child.id} />);
    const row = () => document.querySelector(`tr[data-transaction-id="${tx.id}"]`) as HTMLElement;
    await waitFor(() => expect(row()).not.toBeNull());
    expect(screen.queryByText(/This account is closed/)).toBeNull();
    await user.click(screen.getByRole("button", { name: "Account details" }));
    const details = await screen.findByRole("dialog", { name: "Account details" });
    await user.click(await within(details).findByRole("button", { name: "Close account" }));
    await user.click(confirmButton());
    await waitFor(async () => expect(await flag(child)).toBe(true));
    expect(await screen.findByText(/This account is closed/)).toBeTruthy();
    expect(row()).not.toBeNull();
  });

  it("still shows the closed account's name on a transaction and lets it be edited", async () => {
    const user = userEvent.setup();
    await t.repos.ledger.updateAccount(child.id, { archived: true });
    await t.repos.ledger.updateAccount(spend.id, { archived: true });
    render(<RegisterPage repos={t.repos} initialAccountId={child.id} />);
    const row = () => document.querySelector(`tr[data-transaction-id="${tx.id}"]`) as HTMLElement;
    await waitFor(() => expect(row()).not.toBeNull());
    expect(within(row()).getByText("Spend Zed")).toBeTruthy();
    await user.click(within(row()).getByText(today));
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await user.type(screen.getByLabelText("Edit memo"), " more");
    await user.keyboard("{Enter}");
    await waitFor(async () =>
      expect((await t.repos.ledger.getTransaction(tx.id))?.memo).toBe("Zed memo more"),
    );
  });

  it("disables Start with a reason, but an in-progress reconciliation can be finished", async () => {
    await t.repos.ledger.updateAccount(spare.id, { archived: true });
    render(<ReconcilePage repos={t.repos} accountId={spare.id} onClose={vi.fn()} />);
    const start = await screen.findByRole("button", { name: "Start" });
    expect((start as HTMLButtonElement).disabled).toBe(true);
    expect(start.title).toMatch(/closed/i);
    expect(screen.getByText(/Reopen it to start a reconciliation/)).toBeTruthy();
    cleanup();

    await startOrResume(t.repos.ledger, spare.id, today, 0);
    render(<ReconcilePage repos={t.repos} accountId={spare.id} onClose={vi.fn()} />);
    const update = await screen.findByRole("button", { name: "Update" });
    expect((update as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText(/Reopen it to start a reconciliation/)).toBeNull();
    const finish = screen.getByRole("button", { name: "Finish" }) as HTMLButtonElement;
    await waitFor(() => expect(finish.disabled).toBe(false));
  });
});
