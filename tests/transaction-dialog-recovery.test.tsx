// @vitest-environment jsdom
/** The transaction dialog after a failed save, with payee defaults, by keyboard, and its focus. */
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountChangesContext } from "../src/account-changes";
import { formatLocalIsoDate, postTransaction } from "../src/core";
import { PaymentsPage } from "../src/pages/PaymentsPage";
import { RegisterPage } from "../src/pages/RegisterPage";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;
beforeEach(() => {
  t = openTestDb();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  t.close();
});

const today = () => formatLocalIsoDate(new Date());
const stored = () => t.repos.payments.list({ from: "2000-01-01", to: "2099-12-31" });
const field = (dialog: HTMLElement, name: string) =>
  within(dialog).getByLabelText<HTMLInputElement>(name);
const save = (user: UserEvent, dialog: HTMLElement) =>
  user.click(within(dialog).getByRole("button", { name: "Save payment" }));

async function retype(user: UserEvent, dialog: HTMLElement, name: string, text: string) {
  await user.clear(field(dialog, name));
  await user.type(field(dialog, name), text);
}

async function seed() {
  const checking = await t.repos.accounts.insert({ name: "Checking", kind: "checking" });
  const utilities = await t.repos.categories.insert({ name: "Utilities" });
  const alpha = await t.repos.payees.insert({
    name: "Alpha",
    default_account_id: checking.id,
    default_category_id: utilities.id,
  });
  const alphaBeta = await t.repos.payees.insert({ name: "Alpha Beta" });
  return { checking, utilities, alpha, alphaBeta };
}

async function openNew(user: UserEvent) {
  const notify = vi.fn();
  render(
    <AccountChangesContext.Provider value={{ version: 0, notify }}>
      <PaymentsPage repos={t.repos} />
    </AccountChangesContext.Provider>,
  );
  await screen.findByText(/No payments in/);
  await user.keyboard("n");
  const dialog = await screen.findByRole("dialog", { name: "New payment" });
  await within(dialog).findByLabelText("Amount");
  return { dialog, notify };
}

/** The payment is stored, then writing its check number fails once. */
async function halfSave(user: UserEvent, dialog: HTMLElement) {
  await user.type(field(dialog, "Payee"), "Alpha");
  await user.type(field(dialog, "Amount"), "10");
  await user.type(field(dialog, "Check number"), "77");
  vi.spyOn(t.repos.ledger, "getTransaction").mockRejectedValueOnce(new Error("busy now"));
  await save(user, dialog);
  await within(dialog).findByText(/The payment is stored, but not your last changes: .*busy now/);
  expect((await stored()).map((p) => p.amount_cents)).toEqual([1000]);
}

describe("new payment after a failed save", () => {
  it("stores an amount changed after the payment was half saved, in the same payment", async () => {
    const user = userEvent.setup();
    await seed();
    const { dialog } = await openNew(user);
    await halfSave(user, dialog);
    await retype(user, dialog, "Amount", "25");
    await save(user, dialog);
    await screen.findByText("Payment saved.");
    const payments = await stored();
    expect(payments.map((p) => p.amount_cents)).toEqual([2500]);
    const transaction = await t.repos.ledger.getTransaction(payments[0].id);
    expect(transaction?.check_number).toBe("77");
  });

  it("lists a half-saved payment and tells other screens when the dialog is closed", async () => {
    const user = userEvent.setup();
    await seed();
    const { dialog, notify } = await openNew(user);
    await halfSave(user, dialog);
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await screen.findByText("The payment is stored. Your last changes are not.");
    await user.click(screen.getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(screen.queryByText(/No payments in/)).toBeNull());
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("refuses a check number that is too long before storing anything", async () => {
    const user = userEvent.setup();
    await seed();
    const { dialog } = await openNew(user);
    await user.type(field(dialog, "Payee"), "Alpha");
    await user.type(field(dialog, "Amount"), "10");
    await user.type(field(dialog, "Check number"), "1".repeat(21));
    await save(user, dialog);
    await within(dialog).findByText(/A check number can be at most/);
    expect(await stored()).toEqual([]);
  });

  it("uses the payee shown when saving again, not the first one", async () => {
    const user = userEvent.setup();
    const { checking, alphaBeta } = await seed();
    const { dialog } = await openNew(user);
    await user.type(field(dialog, "Payee"), "Alpha");
    await user.type(field(dialog, "Amount"), "10");
    vi.spyOn(t.repos.payments, "insert").mockRejectedValueOnce(new Error("busy now"));
    await save(user, dialog);
    await within(dialog).findByText(/busy now/);
    await retype(user, dialog, "Payee", "Alpha Beta");
    await user.selectOptions(field(dialog, "Account"), String(checking.id));
    await save(user, dialog);
    await screen.findByText("Payment saved.");
    expect((await stored()).map((p) => p.payee_id)).toEqual([alphaBeta.id]);
  });

  it("creates no payee while the date is missing", async () => {
    const user = userEvent.setup();
    const { checking } = await seed();
    const { dialog } = await openNew(user);
    await user.type(field(dialog, "Payee"), "Brand New");
    await user.selectOptions(field(dialog, "Account"), String(checking.id));
    await user.type(field(dialog, "Amount"), "10");
    await user.clear(field(dialog, "Date"));
    await save(user, dialog);
    await within(dialog).findByText("Enter a date.");
    expect((await t.repos.payees.list()).map((p) => p.name)).not.toContain("Brand New");
  });
});

describe("new payment fields", () => {
  it("drops the defaults of a payee matched while typing a longer name", async () => {
    const user = userEvent.setup();
    const { utilities } = await seed();
    const { dialog } = await openNew(user);
    await user.type(field(dialog, "Payee"), "Alpha");
    expect(field(dialog, "Category").value).toBe(String(utilities.id));
    await user.type(field(dialog, "Payee"), " Beta");
    expect(field(dialog, "Account").value).toBe("");
    expect(field(dialog, "Category").value).toBe("");
  });

  it("adds a payment with the keyboard alone, and N works again afterwards", async () => {
    const user = userEvent.setup();
    const { alpha } = await seed();
    const { dialog } = await openNew(user);
    expect(document.activeElement).toBe(field(dialog, "Payee"));
    await user.keyboard("Alpha{Tab}{Tab}{Tab}{Tab}");
    expect(document.activeElement).toBe(field(dialog, "Amount"));
    await user.keyboard("12.34{Enter}");
    await screen.findByText("Payment saved.");
    expect((await stored()).map((p) => [p.payee_id, p.amount_cents])).toEqual([[alpha.id, 1234]]);
    await user.keyboard("n");
    await screen.findByRole("dialog", { name: "New payment" });
  });
});

it("returns focus to the register row and notifies once after Edit in dialog", async () => {
  const user = userEvent.setup();
  const { checking, utilities, alpha } = await seed();
  await postTransaction(t.repos.ledger, {
    date: today(),
    payee_id: alpha.id,
    memo: "Weekly",
    splits: [
      { account_id: utilities.id, amount_cents: 3000 },
      { account_id: checking.id, amount_cents: -3000 },
    ],
  });
  const notify = vi.fn();
  render(
    <AccountChangesContext.Provider value={{ version: 0, notify }}>
      <RegisterPage repos={t.repos} initialAccountId={checking.id} />
    </AccountChangesContext.Provider>,
  );
  await user.click(await screen.findByText("Weekly"));
  await user.click(screen.getByRole("button", { name: "Edit in dialog" }));
  const dialog = await screen.findByRole("dialog", { name: "Edit transaction" });
  await within(dialog).findByLabelText("Memo");
  await retype(user, dialog, "Memo", "Monthly{Enter}");
  await screen.findByText("Transaction updated.");
  const row = (await screen.findByText("Monthly")).closest("tr");
  await waitFor(() => expect(document.activeElement).toBe(row));
  expect(row?.getAttribute("aria-selected")).toBe("true");
  expect(notify).toHaveBeenCalledTimes(1);
});
