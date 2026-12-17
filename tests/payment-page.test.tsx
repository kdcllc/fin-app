// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Account, Category, Payment, Payee, Repositories } from "../src/core";
import { AccountChangesContext } from "../src/account-changes";
import { createManualPayment, updateTransaction } from "../src/core";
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
    ledger: { listAccounts: async () => [] } as unknown as Repositories["ledger"],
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

const newDialog = () => screen.findByRole("dialog", { name: "New payment" });
async function typePayee(
  user: ReturnType<typeof userEvent.setup>,
  dialog: HTMLElement,
  name: string,
) {
  const field = within(dialog).getByLabelText("Payee");
  await user.clear(field);
  await user.type(field, name);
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

  it("opens the new-payment dialog with N and fills defaults from an existing payee", async () => {
    const repos = createMockRepos();
    const user = userEvent.setup();
    render(<PaymentsPage repos={repos} />);
    await screen.findByRole("heading", { level: 1, name: "Payments" });
    await user.keyboard("n");
    const dialog = await newDialog();
    await waitFor(() =>
      expect(document.activeElement).toBe(within(dialog).getByLabelText("Payee")),
    );
    expect((within(dialog).getByLabelText("Date") as HTMLInputElement).value).toMatch(
      /^\d{4}-\d{2}-\d{2}$/,
    );
    await typePayee(user, dialog, "Power Co");
    expect((within(dialog).getByLabelText("Account") as HTMLSelectElement).value).toBe("1");
    expect((within(dialog).getByLabelText("Category") as HTMLSelectElement).value).toBe("1");
    await typePayee(user, dialog, "Grocer");
    expect((within(dialog).getByLabelText("Account") as HTMLSelectElement).value).toBe("2");
    expect((within(dialog).getByLabelText("Category") as HTMLSelectElement).value).toBe("2");
    // A default never replaces a value picked by hand.
    await user.selectOptions(within(dialog).getByLabelText("Account"), "1");
    await typePayee(user, dialog, "Power Co");
    expect((within(dialog).getByLabelText("Account") as HTMLSelectElement).value).toBe("1");
    await typePayee(user, dialog, "Grocer");
    expect((within(dialog).getByLabelText("Account") as HTMLSelectElement).value).toBe("1");
    expect((within(dialog).getByLabelText("Category") as HTMLSelectElement).value).toBe("2");
  });

  it("shows each problem of a new payment on its field", async () => {
    const repos = createMockRepos();
    const user = userEvent.setup();
    render(<PaymentsPage repos={repos} />);
    await screen.findByRole("heading", { level: 1, name: "Payments" });
    await user.click(screen.getByRole("button", { name: "Quick add (N)" }));
    const dialog = await newDialog();
    await user.type(within(dialog).getByLabelText("Amount"), "abc");
    await user.click(within(dialog).getByRole("button", { name: "Save payment" }));
    expect(within(dialog).getByText("Enter a payee.")).toBeTruthy();
    expect(within(dialog).getByText("Choose an account.")).toBeTruthy();
    expect(within(dialog).getByText("Enter an amount such as 45.67.")).toBeTruthy();
    await user.clear(within(dialog).getByLabelText("Amount"));
    await user.type(within(dialog).getByLabelText("Amount"), "0");
    await user.click(within(dialog).getByRole("button", { name: "Save payment" }));
    expect(within(dialog).getByText("Amount must be greater than zero.")).toBeTruthy();
  });

  it("creates, edits, and deletes payments from list context without changing payee defaults", async () => {
    fixtureDb = openTestDb();
    const { repos } = fixtureDb;
    const checking = await repos.accounts.insert({ name: "Checking", kind: "checking" });
    const power = await repos.categories.insert({ name: "Power" });
    const payee = await repos.payees.insert({
      name: "Power Co",
      default_account_id: checking.id,
      default_category_id: power.id,
    });
    const user = userEvent.setup();
    render(<PaymentsPage repos={repos} />);
    await screen.findByText("No payments in December 2026.");

    await user.click(screen.getByRole("button", { name: "Quick add (N)" }));
    let dialog = await newDialog();
    await typePayee(user, dialog, "Power Co");
    await user.type(within(dialog).getByLabelText("Amount"), "40.05");
    await user.type(within(dialog).getByLabelText("Memo"), "new payment");
    await user.click(within(dialog).getByRole("button", { name: "Save payment" }));
    await screen.findByText("Payment saved.");

    const newRow = (await screen.findByText("new payment")).closest("tr") as HTMLElement;
    await user.click(within(newRow).getByRole("button", { name: "Edit" }));
    dialog = await screen.findByRole("dialog", { name: "Edit transaction" });
    const amount = await within(dialog).findByLabelText("Withdrawal");
    await user.clear(amount);
    await user.type(amount, "41.05");
    await user.click(within(dialog).getByRole("button", { name: "Save transaction" }));
    await screen.findByText("Payment updated.");
    expect(await inTable().findByText("$41.05")).toBeTruthy();

    const editedRow = screen.getByText("new payment").closest("tr") as HTMLElement;
    await user.click(within(editedRow).getByRole("button", { name: "Delete" }));
    await user.click(screen.getByRole("button", { name: "Delete payment" }));
    await screen.findByText("Payment deleted.");
    await waitFor(() => expect(screen.queryByText("new payment")).toBeNull());

    const after = await repos.payees.get(payee.id);
    expect(after?.default_account_id).toBe(checking.id);
    expect(after?.default_category_id).toBe(power.id);
  });

  it("stores a dialog payment exactly like createManualPayment, with and without a category", async () => {
    fixtureDb = openTestDb();
    const { repos } = fixtureDb;
    const checking = await repos.accounts.insert({ name: "Checking", kind: "checking" });
    const utilities = await repos.categories.insert({ name: "Utilities" });
    const payee = await repos.payees.insert({ name: "Power Co" });
    const user = userEvent.setup();
    render(<PaymentsPage repos={repos} />);
    await screen.findByText("No payments in December 2026.");

    for (const withCategory of [true, false]) {
      await user.click(screen.getByRole("button", { name: "Quick add (N)" }));
      const dialog = await newDialog();
      await typePayee(user, dialog, "power co");
      await user.selectOptions(within(dialog).getByLabelText("Account"), String(checking.id));
      if (withCategory) {
        await user.selectOptions(within(dialog).getByLabelText("Category"), String(utilities.id));
      }
      await user.clear(within(dialog).getByLabelText("Amount"));
      await user.type(within(dialog).getByLabelText("Amount"), "12.34");
      await user.click(within(dialog).getByRole("button", { name: "Save payment" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    }
    const viaDialog = await repos.payments.list({ from: "2026-12-01", to: "2026-12-31" });
    const direct = await createManualPayment(repos, {
      payee_id: payee.id,
      account_id: checking.id,
      category_id: null,
      date: "2026-12-10",
      amount_cents: 1234,
    });
    expect(viaDialog).toHaveLength(2);
    expect(viaDialog.find((p) => p.category_id === utilities.id)).toMatchObject({
      payee_id: payee.id,
      account_id: checking.id,
      amount_cents: 1234,
      source: "manual",
    });
    const plain = viaDialog.find((p) => p.category_id === null);
    expect(plain).toMatchObject({ ...direct, id: plain?.id, created_at: plain?.created_at });
    expect(await repos.payees.list()).toHaveLength(1);
  });

  it("creates a new payee only when the payment is saved", async () => {
    fixtureDb = openTestDb();
    const { repos } = fixtureDb;
    const checking = await repos.accounts.insert({ name: "Checking", kind: "checking" });
    const user = userEvent.setup();
    render(<PaymentsPage repos={repos} />);
    await screen.findByText("No payments in December 2026.");
    await user.click(screen.getByRole("button", { name: "Quick add (N)" }));
    const dialog = await newDialog();
    await typePayee(user, dialog, "Brand New Payee");
    await user.selectOptions(within(dialog).getByLabelText("Account"), String(checking.id));
    await user.type(within(dialog).getByLabelText("Amount"), "5");
    expect(await repos.payees.list()).toHaveLength(0);
    await user.click(within(dialog).getByRole("button", { name: "Save payment" }));
    await screen.findByText("Payment saved.");
    expect((await repos.payees.list()).map((p) => p.name)).toEqual(["Brand New Payee"]);
  });

  it("does not insert twice when saving again after a failure", async () => {
    fixtureDb = openTestDb();
    const { repos } = fixtureDb;
    const checking = await repos.accounts.insert({ name: "Checking", kind: "checking" });
    const user = userEvent.setup();
    render(<PaymentsPage repos={repos} />);
    await screen.findByText("No payments in December 2026.");
    await user.click(screen.getByRole("button", { name: "Quick add (N)" }));
    const dialog = await newDialog();
    await typePayee(user, dialog, "Flaky Payee");
    await user.selectOptions(within(dialog).getByLabelText("Account"), String(checking.id));
    await user.type(within(dialog).getByLabelText("Amount"), "7");
    const real = repos.payments.insert.bind(repos.payments);
    const insert = vi.spyOn(repos.payments, "insert").mockRejectedValueOnce(new Error("disk busy"));
    await user.click(within(dialog).getByRole("button", { name: "Save payment" }));
    await within(dialog).findByText("disk busy");
    insert.mockImplementation(real);
    await user.click(within(dialog).getByRole("button", { name: "Save payment" }));
    await screen.findByText("Payment saved.");
    expect(await repos.payments.list({ from: "2026-12-01", to: "2026-12-31" })).toHaveLength(1);
    expect(await repos.payees.list()).toHaveLength(1);
  });

  it("keeps what was typed, writes nothing and offers Reload on a conflict", async () => {
    fixtureDb = openTestDb();
    const { repos } = fixtureDb;
    const checking = await repos.accounts.insert({ name: "Checking", kind: "checking" });
    const payee = await repos.payees.insert({ name: "Power Co" });
    const seeded = await repos.payments.insert({
      payee_id: payee.id,
      account_id: checking.id,
      category_id: null,
      date: "2026-12-05",
      amount_cents: 4005,
      memo: "before",
      source: "manual",
    });
    const user = userEvent.setup();
    render(<PaymentsPage repos={repos} />);
    const row = (await screen.findByText("before")).closest("tr") as HTMLElement;
    await user.click(within(row).getByRole("button", { name: "Edit" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit transaction" });
    const memo = await within(dialog).findByLabelText("Memo");
    await user.clear(memo);
    await user.type(memo, "typed here");
    await user.clear(within(dialog).getByLabelText("Payee"));
    await user.type(within(dialog).getByLabelText("Payee"), "Elsewhere Payee");
    await repos.payments.update(seeded.id, { memo: "changed by someone" });
    await user.click(within(dialog).getByRole("button", { name: "Save transaction" }));
    await within(dialog).findByText(/This transaction was changed somewhere else\./);
    expect((within(dialog).getByLabelText("Memo") as HTMLInputElement).value).toBe("typed here");
    expect((await repos.payments.get(seeded.id))?.memo).toBe("changed by someone");
    expect((await repos.payees.list()).map((p) => p.name)).toEqual(["Power Co"]);
    await user.click(within(dialog).getByRole("button", { name: "Reload" }));
    await waitFor(() =>
      expect((within(dialog).getByLabelText("Memo") as HTMLInputElement).value).toBe(
        "changed by someone",
      ),
    );
    expect(within(dialog).queryByText(/changed somewhere else/)).toBeNull();
  });

  it("opens a payment with line memos in the split view and saves it", async () => {
    fixtureDb = openTestDb();
    const { repos } = fixtureDb;
    const checking = await repos.accounts.insert({ name: "Checking", kind: "checking" });
    const power = await repos.categories.insert({ name: "Power" });
    const payee = await repos.payees.insert({ name: "Power Co" });
    const seeded = await repos.payments.insert({
      payee_id: payee.id,
      account_id: checking.id,
      category_id: power.id,
      date: "2026-12-05",
      amount_cents: 4005,
      memo: "split one",
      source: "manual",
    });
    const stored = (await repos.ledger.getTransaction(seeded.id))!;
    await updateTransaction(repos.ledger, seeded.id, {
      date: stored.date,
      payee_id: stored.payee_id,
      memo: stored.memo,
      splits: stored.splits.map((sp) => ({
        account_id: sp.account_id,
        amount_cents: sp.amount_cents,
        memo: sp.amount_cents > 0 ? "line note" : null,
      })),
    });
    const user = userEvent.setup();
    render(<PaymentsPage repos={repos} />);
    const row = (await screen.findByText("split one")).closest("tr") as HTMLElement;
    await user.click(within(row).getByRole("button", { name: "Edit" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit transaction" });
    expect(await within(dialog).findByText("Split lines")).toBeTruthy();
    const memo = within(dialog).getByLabelText("Memo");
    await user.clear(memo);
    await user.type(memo, "split two");
    await user.click(within(dialog).getByRole("button", { name: "Save transaction" }));
    await screen.findByText("Payment updated.");
    expect(await screen.findByText("split two")).toBeTruthy();
  });

  it("asks for a payee when a payment is edited from Payments", async () => {
    fixtureDb = openTestDb();
    const { repos } = fixtureDb;
    const checking = await repos.accounts.insert({ name: "Checking", kind: "checking" });
    const payee = await repos.payees.insert({ name: "Power Co" });
    await repos.payments.insert({
      payee_id: payee.id,
      account_id: checking.id,
      category_id: null,
      date: "2026-12-05",
      amount_cents: 4005,
      memo: "needs payee",
      source: "manual",
    });
    const user = userEvent.setup();
    render(<PaymentsPage repos={repos} />);
    const row = (await screen.findByText("needs payee")).closest("tr") as HTMLElement;
    await user.click(within(row).getByRole("button", { name: "Edit" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit transaction" });
    await user.clear(await within(dialog).findByLabelText("Payee"));
    await user.click(within(dialog).getByRole("button", { name: "Save transaction" }));
    expect(await within(dialog).findByText(/Payee is required/)).toBeTruthy();
  });

  it("answers N only while Payments is visible, no dialog is open and focus is not in a field", async () => {
    fixtureDb = openTestDb();
    const user = userEvent.setup();
    render(
      <div>
        <div data-testid="wrap">
          <PaymentsPage repos={fixtureDb.repos} />
        </div>
      </div>,
    );
    await screen.findByText("No payments in December 2026.");
    const wrap = screen.getByTestId("wrap");
    wrap.hidden = true;
    await user.keyboard("n");
    expect(screen.queryByRole("dialog")).toBeNull();
    wrap.hidden = false;
    await user.keyboard("n");
    await newDialog();
    await user.keyboard("n"); // typed into the focused Payee field, not a second dialog
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect((screen.getByLabelText("Payee") as HTMLInputElement).value).toBe("n");
  });

  it("has no inline payment form any more", async () => {
    const repos = createMockRepos();
    const user = userEvent.setup();
    render(<PaymentsPage repos={repos} />);
    await inTable().findByText("$40.05");
    await user.click(screen.getByRole("button", { name: "Quick add (N)" }));
    await newDialog();
    expect(document.querySelector(".payment-form")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Record payment" })).toBeNull();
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
    const editDialog = await screen.findByRole("dialog", { name: "Edit transaction" });
    const amountField = await within(editDialog).findByLabelText("Withdrawal");
    await user.clear(amountField);
    await user.type(amountField, "41.05");
    await user.clear(within(editDialog).getByLabelText("Memo"));
    await user.type(within(editDialog).getByLabelText("Memo"), "after edit");
    await user.click(within(editDialog).getByRole("button", { name: "Save transaction" }));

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
    await newDialog();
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
    await newDialog();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Quick add (N)" }));
    await newDialog();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();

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
    const dialog = await newDialog();
    await typePayee(user, dialog, "Landlord");
    await user.type(within(dialog).getByLabelText("Amount"), "$1,234.56");
    await user.click(within(dialog).getByRole("button", { name: "Save payment" }));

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
    await typePayee(user, await newDialog(), "Sample Payee");
    expect(account.value).toBe("");
    expect(category.value).toBe("");
    expect(within(account).queryByRole("option", { name: /Old Bank/ })).toBeNull();
    expect(within(account).getByRole("option", { name: "Open Bank" })).toBeTruthy();
    expect(within(category).queryByRole("option", { name: /Old Category/ })).toBeNull();
  });
});
