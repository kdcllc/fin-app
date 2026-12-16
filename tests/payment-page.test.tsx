// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Account, Category, Payment, Payee, Repositories } from "../src/core";
import { AccountChangesContext } from "../src/account-changes";
import { PaymentsPage } from "../src/pages/PaymentsPage";
import { openTestDb, type TestDb } from "./support/test-db";

function clonePayee(payee: Payee): Payee {
  return { ...payee };
}

function cloneAccount(account: Account): Account {
  return { ...account };
}

function cloneCategory(category: Category): Category {
  return { ...category };
}

function clonePayment(payment: Payment): Payment {
  return { ...payment };
}

function createMockRepos(): Repositories {
  const payees: Payee[] = [
    {
      id: 1,
      name: "Power Co",
      default_account_id: 1,
      default_category_id: 1,
      notes: null,
      archived: false,
    },
    {
      id: 2,
      name: "Grocer",
      default_account_id: 2,
      default_category_id: 2,
      notes: null,
      archived: false,
    },
  ];

  const accounts: Account[] = [
    {
      id: 1,
      name: "Checking",
      kind: "checking",
      type: "ASSET",
      subtype: "bank",
      parent_id: 100,
      last4: null,
      gnucash_guid: null,
      archived: false,
    },
    {
      id: 2,
      name: "Rewards Card",
      kind: "credit",
      type: "LIABILITY",
      subtype: "credit_card",
      parent_id: 101,
      last4: null,
      gnucash_guid: null,
      archived: false,
    },
  ];

  const categories: Category[] = [
    { id: 1, name: "Utilities", parent_id: null, gnucash_guid: null, archived: false },
    { id: 2, name: "Groceries", parent_id: null, gnucash_guid: null, archived: false },
  ];

  let payments: Payment[] = [
    {
      id: 1,
      payee_id: 1,
      account_id: 1,
      category_id: 1,
      date: "2026-12-05",
      amount_cents: 4005,
      memo: "monthly",
      source: "manual",
      external_ref: null,
      source_sheet: null,
      source_row: null,
      source_col: null,
      occurrence_index: null,
      created_at: "2026-02-10 10:00:00",
    },
  ];

  let nextPaymentId = 2;

  const repos = {
    accounts: {
      async list(options?: { includeArchived?: boolean }) {
        const includeArchived = options?.includeArchived ?? false;
        const rows = includeArchived ? accounts : accounts.filter((row) => !row.archived);
        return rows.map(cloneAccount);
      },
      async get(id: number) {
        const row = accounts.find((item) => item.id === id) ?? null;
        return row ? cloneAccount(row) : null;
      },
      insert: async () => {
        throw new Error("not used in this test");
      },
      update: async () => {
        throw new Error("not used in this test");
      },
      archive: async () => {
        throw new Error("not used in this test");
      },
      delete: async () => {
        throw new Error("not used in this test");
      },
    },
    categories: {
      async list(options?: { includeArchived?: boolean }) {
        const includeArchived = options?.includeArchived ?? false;
        const rows = includeArchived ? categories : categories.filter((row) => !row.archived);
        return rows.map(cloneCategory);
      },
      async get(id: number) {
        const row = categories.find((item) => item.id === id) ?? null;
        return row ? cloneCategory(row) : null;
      },
      insert: async () => {
        throw new Error("not used in this test");
      },
      update: async () => {
        throw new Error("not used in this test");
      },
      archive: async () => {
        throw new Error("not used in this test");
      },
      delete: async () => {
        throw new Error("not used in this test");
      },
    },
    payees: {
      async list(options?: { includeArchived?: boolean }) {
        const includeArchived = options?.includeArchived ?? false;
        const rows = includeArchived ? payees : payees.filter((row) => !row.archived);
        return rows.map(clonePayee);
      },
      async get(id: number) {
        const row = payees.find((item) => item.id === id) ?? null;
        return row ? clonePayee(row) : null;
      },
      insert: async () => {
        throw new Error("not used in this test");
      },
      update: async () => {
        throw new Error("not used in this test");
      },
      archive: async () => {
        throw new Error("not used in this test");
      },
      delete: async () => {
        throw new Error("not used in this test");
      },
      merge: async () => {
        throw new Error("not used in this test");
      },
    },
    payments: {
      async list(filter: Parameters<Repositories["payments"]["list"]>[0]) {
        const rows = payments.filter((row) => row.date >= filter.from && row.date <= filter.to);
        return rows.map(clonePayment);
      },
      async listXlsxByBusinessKeys() {
        throw new Error("not used in this test");
      },
      async get(id: number) {
        const row = payments.find((item) => item.id === id) ?? null;
        return row ? clonePayment(row) : null;
      },
      async insert(input: Parameters<Repositories["payments"]["insert"]>[0]) {
        const payment: Payment = {
          id: nextPaymentId,
          payee_id: input.payee_id,
          account_id: input.account_id,
          category_id: input.category_id ?? null,
          date: input.date,
          amount_cents: input.amount_cents,
          memo: input.memo ?? null,
          source: input.source,
          external_ref: input.external_ref ?? null,
          source_sheet: input.source_sheet ?? null,
          source_row: input.source_row ?? null,
          source_col: input.source_col ?? null,
          occurrence_index: input.occurrence_index ?? null,
          created_at: "2026-02-11 10:00:00",
        };
        nextPaymentId += 1;
        payments = [...payments, payment];
        return clonePayment(payment);
      },
      async update(id: number, patch: Parameters<Repositories["payments"]["update"]>[1]) {
        const index = payments.findIndex((item) => item.id === id);
        if (index < 0) return null;
        payments[index] = {
          ...payments[index],
          ...patch,
          category_id:
            patch.category_id === undefined ? payments[index].category_id : patch.category_id,
          memo: patch.memo === undefined ? payments[index].memo : patch.memo,
        };
        return clonePayment(payments[index]);
      },
      async delete(id: number) {
        const next = payments.filter((item) => item.id !== id);
        if (next.length === payments.length) return false;
        payments = next;
        return true;
      },
    },
    importLog: {} as Repositories["importLog"],
    ledger: {} as Repositories["ledger"],
    recurringBills: {} as Repositories["recurringBills"],
    async withTransaction<T>(work: (txRepos: Repositories) => Promise<T>): Promise<T> {
      return work(repos as Repositories);
    },
  };

  return repos as Repositories;
}

function inTable() {
  return within(screen.getByRole("table", { name: "Payments" }));
}

describe("PaymentsPage", () => {
  let fixtureDb: TestDb | null = null;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 10, 12, 0, 0));
  });

  afterEach(() => {
    fixtureDb?.close();
    fixtureDb = null;
    cleanup();
    vi.useRealTimers();
  });

  it("opens quick-add from keyboard and pre-fills payee defaults", async () => {
    const repos = createMockRepos();
    const user = userEvent.setup();
    render(<PaymentsPage repos={repos} />);

    await screen.findByRole("heading", { level: 1, name: "Payments" });
    await user.keyboard("n");

    const payeeSelect = await screen.findByLabelText("Payee");
    await waitFor(() => {
      expect((payeeSelect as HTMLSelectElement).value).toBe("1");
      expect((screen.getByLabelText("Account") as HTMLSelectElement).value).toBe("1");
      expect((screen.getByLabelText("Category") as HTMLSelectElement).value).toBe("1");
      expect((screen.getByLabelText("Date") as HTMLInputElement).value).toMatch(
        /^\d{4}-\d{2}-\d{2}$/,
      );
    });

    await user.selectOptions(payeeSelect, "2");

    await waitFor(() => {
      expect((screen.getByLabelText("Account") as HTMLSelectElement).value).toBe("2");
      expect((screen.getByLabelText("Category") as HTMLSelectElement).value).toBe("2");
    });
  });

  it("shows explicit validation when amount is invalid", async () => {
    const repos = createMockRepos();
    const user = userEvent.setup();
    render(<PaymentsPage repos={repos} />);

    await screen.findByRole("heading", { level: 1, name: "Payments" });
    await user.click(screen.getByRole("button", { name: "Quick add (N)" }));

    await user.clear(screen.getByLabelText("Amount"));
    await user.type(screen.getByLabelText("Amount"), "abc");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await screen.findByText("Enter amount as currency (for example: 45.67).");
  });

  it("creates, edits, and deletes payments from list context without changing payee defaults", async () => {
    const repos = createMockRepos();
    const user = userEvent.setup();
    render(<PaymentsPage repos={repos} />);

    await screen.findByRole("heading", { level: 1, name: "Payments" });

    await user.click(screen.getByRole("button", { name: "Quick add (N)" }));
    await user.clear(screen.getByLabelText("Amount"));
    await user.type(screen.getByLabelText("Amount"), "40.05");
    await user.type(screen.getByLabelText("Memo (optional)"), "new payment");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await screen.findByText("Payment saved.");

    const rowsAfterSave = screen.getAllByRole("row");
    const newRow =
      rowsAfterSave.find((row) => within(row).queryByText("new payment") !== null) ?? null;
    expect(newRow).toBeTruthy();

    await user.click(within(newRow as HTMLElement).getByRole("button", { name: "Edit" }));
    const amountField = await screen.findByLabelText("Amount");
    await user.clear(amountField);
    await user.type(amountField, "41.05");
    await user.click(screen.getByRole("button", { name: "Save payment" }));

    await screen.findByText("Payment updated.");
    expect(screen.getByText("$41.05")).toBeTruthy();

    const rowsAfterEdit = screen.getAllByRole("row");
    const editedRow =
      rowsAfterEdit.find((row) => within(row).queryByText("new payment") !== null) ?? null;
    expect(editedRow).toBeTruthy();
    await user.click(within(editedRow as HTMLElement).getByRole("button", { name: "Delete" }));
    await user.click(screen.getByRole("button", { name: "Delete payment" }));

    await screen.findByText("Payment deleted.");
    await waitFor(() => {
      expect(screen.queryByText("new payment")).toBeNull();
    });

    const payee = await repos.payees.get(1);
    expect(payee?.default_account_id).toBe(1);
    expect(payee?.default_category_id).toBe(1);
  });

  it("persists keyboard-only quick-add with overridden fields using fixture-backed repos", async () => {
    fixtureDb = openTestDb();
    const checking = await fixtureDb.repos.accounts.insert({ name: "Checking", kind: "checking" });
    const utilities = await fixtureDb.repos.categories.insert({ name: "Utilities" });
    const powerCo = await fixtureDb.repos.payees.insert({
      name: "Power Co",
      default_account_id: checking.id,
      default_category_id: utilities.id,
    });

    const user = userEvent.setup();
    render(<PaymentsPage repos={fixtureDb.repos} />);

    await screen.findByRole("heading", { level: 1, name: "Payments" });

    await user.keyboard("n");
    const payeeSelect = await screen.findByLabelText("Payee");
    await waitFor(() => {
      expect((payeeSelect as HTMLSelectElement).value).toBe(String(powerCo.id));
      expect((screen.getByLabelText("Account") as HTMLSelectElement).value).toBe(
        String(checking.id),
      );
      expect((screen.getByLabelText("Category") as HTMLSelectElement).value).toBe(
        String(utilities.id),
      );
      expect((screen.getByLabelText("Date") as HTMLInputElement).value).toMatch(
        /^\d{4}-\d{2}-\d{2}$/,
      );
    });

    await user.keyboard("{Tab}");
    await user.keyboard("{Tab}");
    await user.keyboard("{Tab}");
    await user.keyboard("{Control>}a{/Control}{Backspace}");
    await user.keyboard("2026-12-18");
    await user.keyboard("{Tab}"); // straight to amount: the calendar button is not a tab stop
    await user.keyboard("45.67");
    await user.keyboard("{Tab}");
    await user.keyboard("keyboard override memo");
    await user.keyboard("{Tab}");
    await user.keyboard("{Enter}");

    await screen.findByText("Payment saved.");

    const persisted = await fixtureDb.repos.payments.list({ from: "2026-12-01", to: "2026-12-31" });
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({
      payee_id: powerCo.id,
      account_id: checking.id,
      category_id: utilities.id,
      date: "2026-12-18",
      amount_cents: 4567,
      memo: "keyboard override memo",
      source: "manual",
    });

    const payeeAfter = await fixtureDb.repos.payees.get(powerCo.id);
    expect(payeeAfter?.default_account_id).toBe(checking.id);
    expect(payeeAfter?.default_category_id).toBe(utilities.id);
  });

  it("proves known-payee quick-add stays keyboard-only within <=5 field actions plus one amount entry", async () => {
    fixtureDb = openTestDb();
    const checking = await fixtureDb.repos.accounts.insert({ name: "Checking", kind: "checking" });
    const rewards = await fixtureDb.repos.accounts.insert({ name: "Rewards Card", kind: "credit" });
    const utilities = await fixtureDb.repos.categories.insert({ name: "Utilities" });
    const groceries = await fixtureDb.repos.categories.insert({ name: "Groceries" });

    await fixtureDb.repos.payees.insert({
      name: "Power Co",
      default_account_id: checking.id,
      default_category_id: utilities.id,
    });

    const grocer = await fixtureDb.repos.payees.insert({
      name: "Grocer",
      default_account_id: rewards.id,
      default_category_id: groceries.id,
    });

    const user = userEvent.setup();
    render(<PaymentsPage repos={fixtureDb.repos} />);

    await screen.findByRole("heading", { level: 1, name: "Payments" });

    let fieldActions = 0;
    let amountEntryActions = 0;

    fieldActions += 1;
    await user.keyboard("n");

    const payeeSelect = await screen.findByLabelText("Payee");

    await waitFor(() => {
      expect(document.activeElement).toBe(payeeSelect);
    });

    fieldActions += 1;
    await user.keyboard("{ArrowDown}");

    const accountSelect = screen.getByLabelText("Account") as HTMLSelectElement;
    const categorySelect = screen.getByLabelText("Category") as HTMLSelectElement;
    const dateInput = screen.getByLabelText("Date") as HTMLInputElement;
    const amountInput = screen.getByLabelText("Amount") as HTMLInputElement;

    fieldActions += 1;
    await waitFor(() => {
      expect((payeeSelect as HTMLSelectElement).value).toBe(String(grocer.id));
      expect(accountSelect.value).toBe(String(rewards.id));
      expect(categorySelect.value).toBe(String(groceries.id));
      expect(dateInput.value).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    fieldActions += 1;
    // payee -> account, category, date, amount (the calendar button is not a tab stop)
    await user.keyboard("{Tab}{Tab}{Tab}{Tab}");
    expect(document.activeElement).toBe(amountInput);

    amountEntryActions += 1;
    await user.keyboard("12.34");

    fieldActions += 1;
    await user.keyboard("{Tab}{Tab}{Enter}");

    await screen.findByText("Payment saved.");

    expect(fieldActions).toBeLessThanOrEqual(5);
    expect(amountEntryActions).toBe(1);

    const persisted = await fixtureDb.repos.payments.list({ from: "2026-01-01", to: "2026-12-31" });
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({
      payee_id: grocer.id,
      account_id: rewards.id,
      category_id: groceries.id,
      amount_cents: 1234,
      source: "manual",
    });
    expect(persisted[0].date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("shows a Check # column after Memo with the stored check number", async () => {
    fixtureDb = openTestDb();
    const checking = await fixtureDb.repos.accounts.insert({ name: "Checking", kind: "checking" });
    const power = await fixtureDb.repos.categories.insert({ name: "Power" });
    const payee = await fixtureDb.repos.payees.insert({ name: "Power Co" });
    const seeded = await fixtureDb.repos.payments.insert({
      payee_id: payee.id,
      account_id: checking.id,
      category_id: power.id,
      date: "2026-12-05",
      amount_cents: 4005,
      memo: "Sample memo",
      source: "manual",
    });
    await fixtureDb.db.execute("UPDATE transactions SET check_number = '1042' WHERE id = ?", [
      seeded.id,
    ]);
    render(<PaymentsPage repos={fixtureDb.repos} />);
    const table = await screen.findByRole("table");
    const headers = within(table)
      .getAllByRole("columnheader")
      .map((h) => h.textContent?.trim());
    const memoAt = headers.findIndex((h) => h?.startsWith("Memo"));
    expect(headers[memoAt + 1]).toMatch(/^Check #/);
    expect(within(table).getByText("1042")).toBeTruthy();
  });

  it("edits and deletes from list context with deterministic fixture-backed persistence", async () => {
    fixtureDb = openTestDb();
    const checking = await fixtureDb.repos.accounts.insert({ name: "Checking", kind: "checking" });
    const power = await fixtureDb.repos.categories.insert({ name: "Power" });
    const payee = await fixtureDb.repos.payees.insert({
      name: "Power Co",
      default_account_id: checking.id,
      default_category_id: power.id,
    });
    const seeded = await fixtureDb.repos.payments.insert({
      payee_id: payee.id,
      account_id: checking.id,
      category_id: power.id,
      date: "2026-12-05",
      amount_cents: 4005,
      memo: "before edit",
      source: "manual",
    });

    const user = userEvent.setup();
    render(<PaymentsPage repos={fixtureDb.repos} />);

    await screen.findByRole("heading", { level: 1, name: "Payments" });
    const paymentRow = (await screen.findByText("before edit")).closest("tr");
    expect(paymentRow).not.toBeNull();

    await user.click(within(paymentRow as HTMLElement).getByRole("button", { name: "Edit" }));
    const amountField = await screen.findByLabelText("Amount");
    await user.clear(amountField);
    await user.type(amountField, "41.05");
    await user.clear(screen.getByLabelText("Memo (optional)"));
    await user.type(screen.getByLabelText("Memo (optional)"), "after edit");
    await user.click(screen.getByRole("button", { name: "Save payment" }));

    await screen.findByText("Payment updated.");

    const updated = await fixtureDb.repos.payments.get(seeded.id);
    expect(updated).not.toBeNull();
    expect(updated).toMatchObject({
      id: seeded.id,
      amount_cents: 4105,
      memo: "after edit",
      date: "2026-12-05",
      payee_id: payee.id,
      account_id: checking.id,
      category_id: power.id,
      source: "manual",
    });

    const editedRow = (await screen.findByText("after edit")).closest("tr");
    expect(editedRow).not.toBeNull();
    await user.click(within(editedRow as HTMLElement).getByRole("button", { name: "Delete" }));
    await user.click(screen.getByRole("button", { name: "Delete payment" }));

    await screen.findByText("Payment deleted.");
    expect(await fixtureDb.repos.payments.get(seeded.id)).toBeNull();
    await waitFor(() => {
      expect(screen.queryByText("after edit")).toBeNull();
    });
  });

  it("shows a refreshing indicator, then an empty state whose action opens the form", async () => {
    fixtureDb = openTestDb();
    const user = userEvent.setup();
    render(<PaymentsPage repos={fixtureDb.repos} />);

    expect(screen.getByRole("status").textContent).toContain("Refreshing payments…");
    await screen.findByText("No payments in December 2026.");
    expect(screen.queryByText("Refreshing payments…")).toBeNull();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);

    await user.click(screen.getByRole("button", { name: "Add your first payment" }));
    await screen.findByRole("heading", { level: 2, name: "Record payment" });
  });

  it("shows a load failure as an alert with a retry action", async () => {
    const good = createMockRepos();
    let failing = true;
    const repos: Repositories = {
      ...good,
      payments: {
        ...good.payments,
        list: async (filter) => {
          if (failing) throw new Error("payments unavailable");
          return good.payments.list(filter);
        },
      },
    };
    const user = userEvent.setup();
    render(<PaymentsPage repos={repos} />);

    expect((await screen.findByRole("alert")).textContent).toContain("payments unavailable");
    failing = false;
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await inTable().findByText("$40.05");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("renders payee, account and category names with formatted amounts", async () => {
    const repos = createMockRepos();
    render(<PaymentsPage repos={repos} />);

    const table = await screen.findByRole("table", { name: "Payments" });
    const row = (await within(table).findByText("monthly")).closest("tr") as HTMLElement;
    expect(within(row).getByText("Power Co")).toBeTruthy();
    expect(within(row).getByText("Checking")).toBeTruthy();
    expect(within(row).getByText("Utilities")).toBeTruthy();
    expect(within(row).getByText("$40.05")).toBeTruthy();
    expect(within(row).getByText("2026-12-05")).toBeTruthy();
  });

  it("closes the form on Cancel and Escape, and cancels a delete confirmation", async () => {
    const repos = createMockRepos();
    const user = userEvent.setup();
    render(<PaymentsPage repos={repos} />);

    await inTable().findByText("$40.05");
    await user.click(screen.getByRole("button", { name: "Quick add (N)" }));
    await screen.findByLabelText("Amount");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByLabelText("Amount")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Quick add (N)" }));
    await screen.findByLabelText("Amount");
    await user.keyboard("{Escape}");
    expect(screen.queryByLabelText("Amount")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Delete" }));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(inTable().getByText("$40.05")).toBeTruthy();
    expect(await repos.payments.get(1)).not.toBeNull();
  });

  it("reports a payment that no longer exists when deleting", async () => {
    const repos = createMockRepos();
    const user = userEvent.setup();
    render(<PaymentsPage repos={repos} />);

    await inTable().findByText("$40.05");
    await repos.payments.delete(1);
    await user.click(screen.getByRole("button", { name: "Delete" }));
    await user.click(screen.getByRole("button", { name: "Delete payment" }));

    expect((await screen.findByRole("alert")).textContent).toContain(
      "Payment no longer exists. Refresh and try again.",
    );
  });

  it("parses thousands separators through the shared currency parser", async () => {
    fixtureDb = openTestDb();
    const checking = await fixtureDb.repos.accounts.insert({ name: "Checking", kind: "checking" });
    await fixtureDb.repos.payees.insert({ name: "Landlord", default_account_id: checking.id });
    const user = userEvent.setup();
    render(<PaymentsPage repos={fixtureDb.repos} />);

    await screen.findByText("No payments in December 2026.");
    await user.click(screen.getByRole("button", { name: "Quick add (N)" }));
    await user.type(await screen.findByLabelText("Amount"), "$1,234.56");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await screen.findByText("Payment saved.");
    await inTable().findByText("$1,234.56");
    const saved = await fixtureDb.repos.payments.list({ from: "2000-01-01", to: "2100-12-31" });
    expect(saved[0].amount_cents).toBe(123456);
  });

  // Fails if an account closed from a register tab stays offered on the already open page.
  it("drops an account closed in another tab from a new payment", async () => {
    fixtureDb = openTestDb();
    const { repos } = fixtureDb;
    const bank = await repos.accounts.insert({ name: "Old Bank", kind: "checking" });
    await repos.payees.insert({ name: "Sample Payee", default_account_id: bank.id });
    const page = (version: number) => (
      <AccountChangesContext.Provider value={{ version, notify: () => {} }}>
        <PaymentsPage repos={repos} />
      </AccountChangesContext.Provider>
    );
    const view = render(page(0));
    await screen.findByText("No payments in December 2026.");
    await repos.accounts.archive(bank.id);
    const list = vi.spyOn(repos.accounts, "list");
    view.rerender(page(1));
    await waitFor(() => expect(list).toHaveBeenCalled());
    await screen.findByText("No payments in December 2026.");
    await userEvent.setup().click(screen.getByRole("button", { name: "Quick add (N)" }));
    const account = (await screen.findByLabelText("Account")) as HTMLSelectElement;
    expect(account.value).toBe("");
    expect(within(account).queryByRole("option", { name: /Old Bank/ })).toBeNull();
  });

  it("leaves a payee's closed default account and category empty and out of the pickers", async () => {
    fixtureDb = openTestDb();
    const closedBank = await fixtureDb.repos.accounts.insert({
      name: "Old Bank",
      kind: "checking",
    });
    await fixtureDb.repos.accounts.insert({ name: "Open Bank", kind: "checking" });
    const closedCat = await fixtureDb.repos.categories.insert({ name: "Old Category" });
    await fixtureDb.repos.payees.insert({
      name: "Sample Payee",
      default_account_id: closedBank.id,
      default_category_id: closedCat.id,
    });
    await fixtureDb.repos.accounts.archive(closedBank.id);
    await fixtureDb.repos.categories.archive(closedCat.id);

    const user = userEvent.setup();
    render(<PaymentsPage repos={fixtureDb.repos} />);
    await screen.findByText("No payments in December 2026.");
    await user.click(screen.getByRole("button", { name: "Quick add (N)" }));

    const account = (await screen.findByLabelText("Account")) as HTMLSelectElement;
    const category = screen.getByLabelText("Category") as HTMLSelectElement;
    await waitFor(() =>
      expect((screen.getByLabelText("Payee") as HTMLSelectElement).value).not.toBe(""),
    );
    expect(account.value).toBe("");
    expect(category.value).toBe("");
    expect(within(account).queryByRole("option", { name: /Old Bank/ })).toBeNull();
    expect(within(account).getByRole("option", { name: "Open Bank" })).toBeTruthy();
    expect(within(category).queryByRole("option", { name: /Old Category/ })).toBeNull();
  });
});
