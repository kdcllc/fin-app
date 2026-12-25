// @vitest-environment jsdom
/**
 * Task 01 and 02 together through the real App shell: real tabs, the real change provider, the
 * real pages. Register and Payments stay mounted behind their tabs and are never re-mounted, so a
 * save on one must reach the other. Each test also checks the stored book. Every name, date and
 * amount is invented; the database is in memory.
 */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { formatLocalIsoDate, type LedgerAccount, type Transaction } from "../src/core";
import type { AppSettings } from "../src/settings";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;

vi.mock("../src/book", () => ({
  openBook: async () => ({ db: t.db, repos: t.repos }),
}));
vi.mock("../src/backup", () => ({
  runScheduledBackupIfDue: async () => ({ status: "skipped", reason: "disabled" }),
}));
vi.mock("../src/updater", () => ({ checkForUpdate: async () => ({ status: "none" }) }));
vi.mock("../src/settings", () => ({
  loadSettings: async () => ({
    bookPath: "/tmp/flow-book.db",
    bookMode: "local",
    defaultYear: null,
    backups: { enabled: false, retention: 20, intervalDays: 7, lastBackupAt: null },
  }),
  updateSettings: async (patch: Partial<AppSettings>) => patch,
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onCloseRequested: async () => () => {}, destroy: async () => {} }),
}));

import App from "../src/App";
import { openAllSidebarGroups } from "./setup/sidebar-open";

type User = ReturnType<typeof userEvent.setup>;

const today = formatLocalIsoDate(new Date());
let checking: LedgerAccount;
let utilities: LedgerAccount;
let water: LedgerAccount;
let seeded: Transaction;

beforeEach(async () => {
  window.localStorage.clear();
  openAllSidebarGroups();
  t = openTestDb();
  const bank = await t.repos.accounts.insert({ name: "Flow Checking", kind: "checking" });
  const cat = await t.repos.categories.insert({ name: "Flow Utilities" });
  await t.repos.categories.insert({ name: "Flow Water" });
  const payee = await t.repos.payees.insert({
    name: "Flow Power Co",
    default_account_id: bank.id,
    default_category_id: cat.id,
  });
  const created = await t.repos.payments.insert({
    payee_id: payee.id,
    account_id: bank.id,
    category_id: cat.id,
    date: today,
    amount_cents: 4321,
    memo: "flow memo",
    source: "manual",
  });
  const accounts = await t.repos.ledger.listAccounts();
  checking = accounts.find((a) => a.name === "Flow Checking")!;
  utilities = accounts.find((a) => a.name === "Flow Utilities")!;
  water = accounts.find((a) => a.name === "Flow Water")!;
  seeded = (await t.repos.ledger.getTransaction(created.id))!;
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  t.close();
});

const panel = (name: string) => within(screen.getByRole("tabpanel", { name }));
const categoryOfSeeded = async () =>
  (await t.repos.ledger.getTransaction(seeded.id))!.splits.find(
    (s) => s.account_id !== checking.id,
  )!.account_id;

async function boot(user: User) {
  render(<App />);
  await screen.findByRole("heading", { level: 1, name: "Dashboard" });
  await user.click(
    within(screen.getByRole("navigation", { name: "Main" })).getByRole("button", {
      name: "Payments",
    }),
  );
  await panel("Payments").findByText("flow memo");
}

async function openRegisterTab(user: User) {
  await user.click(screen.getByRole("button", { name: "Search pages and accounts" }));
  const options = await screen.findAllByRole("option", { name: /Flow Checking/ });
  await user.click(options.find((o) => (o.textContent ?? "").includes("Account"))!);
  await screen.findByRole("tab", { name: "Flow Checking" });
  await panel("Flow Checking").findByTestId(`balance-${seeded.id}`);
}

const showTab = (user: User, name: string) => user.click(screen.getByRole("tab", { name }));
const registerRow = () =>
  document.querySelector(`tr[data-transaction-id="${seeded.id}"]`) as HTMLElement | null;

async function selectRegisterRow(user: User) {
  await user.click(within(registerRow()!).getByText(seeded.date));
}

async function editInPayments(user: User, categoryName: string) {
  const pay = panel("Payments");
  await user.click(pay.getByRole("button", { name: "Edit" }));
  const dialog = await screen.findByRole("dialog", { name: "Edit transaction" });
  await user.selectOptions(await within(dialog).findByLabelText("Category"), categoryName);
  await user.click(within(dialog).getByRole("button", { name: "Save transaction" }));
  await screen.findByText("Payment updated.");
}

describe("register and Payments in the real shell", () => {
  // Fails if a Payments dialog save does not reach the register tab, or the book is not written.
  it("an edit in the Payments dialog shows in the register; a delete in the register empties Payments", async () => {
    const user = userEvent.setup();
    await boot(user);
    await openRegisterTab(user);
    expect(within(registerRow()!).getByText("Flow Utilities")).toBeTruthy();
    await showTab(user, "Payments");
    await editInPayments(user, "Flow Water");
    expect(await categoryOfSeeded()).toBe(water.id);

    await showTab(user, "Flow Checking");
    await waitFor(() => expect(within(registerRow()!).getByText("Flow Water")).toBeTruthy());
    expect(within(registerRow()!).queryByText("Flow Utilities")).toBeNull();

    await selectRegisterRow(user);
    await user.click(panel("Flow Checking").getByRole("button", { name: "Delete" }));
    await user.click(await screen.findByRole("button", { name: "Confirm delete" }));
    await waitFor(() => expect(registerRow()).toBeNull());
    expect(await t.repos.ledger.getTransaction(seeded.id)).toBeNull();

    await showTab(user, "Payments");
    await waitFor(() => expect(panel("Payments").queryByText("flow memo")).toBeNull());
  });

  // Fails if the register saves over a Payments change made while its row edit was open.
  it("a register save over a Payments change shows the conflict and keeps the Payments change", async () => {
    const user = userEvent.setup();
    await boot(user);
    await openRegisterTab(user);
    await selectRegisterRow(user);
    await user.click(panel("Flow Checking").getByRole("button", { name: "Edit" }));
    const memo = (await panel("Flow Checking").findByLabelText("Edit memo")) as HTMLInputElement;
    await user.clear(memo);
    await user.type(memo, "register typed");

    await showTab(user, "Payments");
    await editInPayments(user, "Flow Water");

    await showTab(user, "Flow Checking");
    await user.click(panel("Flow Checking").getByRole("button", { name: /Enter/ }));
    await panel("Flow Checking").findByText("This transaction was changed somewhere else.");
    const stored = (await t.repos.ledger.getTransaction(seeded.id))!;
    expect(stored.memo).toBe("flow memo");
    expect(await categoryOfSeeded()).toBe(water.id);
    expect((panel("Flow Checking").getByLabelText("Edit memo") as HTMLInputElement).value).toBe(
      "register typed",
    );
  });

  // Fails if a payment added on Payments is missing from the open register or its balance.
  it("a payment added with N on Payments shows in the register and its balance; N there opens nothing", async () => {
    const user = userEvent.setup();
    await boot(user);
    await openRegisterTab(user);
    await showTab(user, "Payments");
    await user.keyboard("n");
    const dialog = await screen.findByRole("dialog", { name: "New payment" });
    await user.type(await within(dialog).findByLabelText("Payee"), "Flow Power Co");
    await user.selectOptions(within(dialog).getByLabelText("Account"), String(checking.id));
    await user.selectOptions(within(dialog).getByLabelText("Category"), String(utilities.id));
    await user.type(within(dialog).getByLabelText("Amount"), "10.00");
    await user.click(within(dialog).getByRole("button", { name: "Save payment" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "New payment" })).toBeNull());

    const rows = await t.db.select<{ id: number }>(
      "SELECT id FROM transactions WHERE id <> ? ORDER BY id",
      [seeded.id],
    );
    expect(rows).toHaveLength(1);
    const added = (await t.repos.ledger.getTransaction(rows[0].id))!;
    expect(added.splits.find((s) => s.account_id === checking.id)?.amount_cents).toBe(-1000);

    await showTab(user, "Flow Checking");
    const balance = await panel("Flow Checking").findByTestId(`balance-${added.id}`);
    expect(balance.textContent).toMatch(/53\.21/);

    await user.keyboard("n");
    expect(screen.queryByRole("dialog")).toBeNull();
    const all = await t.db.select<{ id: number }>("SELECT id FROM transactions");
    expect(all).toHaveLength(2);
  });

  // Fails if the already-open Manage Entities page ignores a payee created by a register edit.
  it("Manage Entities shows a payee created by an edit in the register", async () => {
    const user = userEvent.setup();
    await boot(user);
    await user.click(
      within(screen.getByRole("navigation", { name: "Main" })).getByRole("button", {
        name: "Manage Entities",
      }),
    );
    await screen.findByRole("option", { name: "Flow Power Co" }, { timeout: 10_000 });
    expect(screen.queryByRole("option", { name: "Flow Brand New Payee" })).toBeNull();
    await openRegisterTab(user);
    await selectRegisterRow(user);
    await user.click(panel("Flow Checking").getByRole("button", { name: "Edit" }));
    const payeeField = (await panel("Flow Checking").findByLabelText(
      "Edit description",
    )) as HTMLInputElement;
    await user.clear(payeeField);
    await user.type(payeeField, "Flow Brand New Payee{Enter}");
    await waitFor(async () =>
      expect(
        (await t.repos.payees.list({ includeArchived: true })).some(
          (p) => p.name === "Flow Brand New Payee",
        ),
      ).toBe(true),
    );
    await showTab(user, "Manage Entities");
    expect(await screen.findByRole("option", { name: "Flow Brand New Payee" })).toBeTruthy();
  });
});
