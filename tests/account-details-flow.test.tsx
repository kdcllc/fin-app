// @vitest-environment jsdom
/**
 * Account details across the Accounts, Register and Entities pages on one in-memory book.
 */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { LedgerAccount } from "../src/core";
import { BookReadOnlyContext } from "../src/book-access";
import { AccountsPage } from "../src/pages/AccountsPage";
import { EntityManagementPage } from "../src/pages/EntityManagementPage";
import { RegisterPage } from "../src/pages/RegisterPage";
import { openTestDb, type TestDb } from "./support/test-db";

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async () => {}),
  revealItemInDir: vi.fn(async () => {}),
}));

type User = ReturnType<typeof userEvent.setup>;

const ROUTING = "021000021";
const ACCOUNT_NUMBER = "123456789012";
const NEW_ACCOUNT_NUMBER = "555566667777";

let t: TestDb;
let rootAsset: LedgerAccount;
let rootLiability: LedgerAccount;

beforeEach(async () => {
  window.localStorage.clear();
  t = openTestDb();
  rootAsset = (await t.repos.ledger.getSystemAccount("root_asset"))!;
  rootLiability = (await t.repos.ledger.getSystemAccount("root_liability"))!;
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  t.close();
});

function renderAccounts(readOnly = false) {
  return render(
    <BookReadOnlyContext.Provider value={readOnly}>
      <AccountsPage repos={t.repos} onOpenRegister={vi.fn()} />
    </BookReadOnlyContext.Provider>,
  );
}

function renderEntities(readOnly = false) {
  return render(
    <BookReadOnlyContext.Provider value={readOnly}>
      <EntityManagementPage repos={t.repos} />
    </BookReadOnlyContext.Provider>,
  );
}

function renderRegister(accountId: number, readOnly = false) {
  return render(
    <BookReadOnlyContext.Provider value={readOnly}>
      <RegisterPage repos={t.repos} initialAccountId={accountId} />
    </BookReadOnlyContext.Provider>,
  );
}

function toolbarButton(name: string): HTMLButtonElement {
  return within(screen.getByRole("toolbar", { name: "Account actions" })).getByRole("button", {
    name,
  }) as HTMLButtonElement;
}

async function selectAccountRow(user: User, name: string) {
  const button = await screen.findByRole("button", { name });
  const row = button.closest('[role="row"]') as HTMLElement;
  await user.click(within(row).getAllByRole("gridcell")[1]);
}

/** Selects the account on the Accounts page and opens its dialog from the toolbar. */
async function openFromAccounts(user: User, name: string, button: "Details" | "Edit") {
  await selectAccountRow(user, name);
  await user.click(toolbarButton(button));
}

async function openEditDialogOnEntities(user: User, name: string) {
  await screen.findByRole("heading", { level: 1, name: "Manage Entities" });
  await waitFor(() => expect(screen.queryByText("Refreshing entities…")).toBeNull());
  await user.click(screen.getByRole("tab", { name: "Accounts" }));
  await user.click(await screen.findByRole("option", { name }));
  await user.click(await screen.findByRole("button", { name: `Edit ${name}` }));
  return screen.findByRole("dialog", { name: "Edit account" });
}

async function seedBank(name = "Flow Checking", subtype: "bank" | "credit_card" = "bank") {
  const credit = subtype === "credit_card";
  return t.repos.ledger.insertAccount({
    name,
    type: credit ? "LIABILITY" : "ASSET",
    subtype,
    parent_id: credit ? rootLiability.id : rootAsset.id,
  });
}

describe("account details flow across pages", () => {
  // Fails if saving from the Accounts dialog drops the bank details, if the Register dialog
  // reads another source, if the Entities save does not update them, or if Last 4 is not
  // refreshed from the account number.
  it("creates on Accounts, shows in the Register, edits on Entities, and reopens on Accounts", async () => {
    const user = userEvent.setup();
    renderAccounts();
    await screen.findByRole("treegrid");
    await user.click(toolbarButton("New"));
    const addDialog = await screen.findByRole("dialog", { name: "New account" });
    await user.type(within(addDialog).getByLabelText("Name"), "Flow Checking");
    await user.selectOptions(within(addDialog).getByLabelText("Parent"), String(rootAsset.id));
    await user.selectOptions(within(addDialog).getByLabelText("Subtype"), "bank");
    await user.type(within(addDialog).getByLabelText("Bank name"), "Chase");
    await user.type(within(addDialog).getByLabelText("Routing number"), ROUTING);
    await user.type(within(addDialog).getByLabelText("Account number"), ACCOUNT_NUMBER);
    await user.click(within(addDialog).getByRole("button", { name: "Create account" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    const created = (await t.repos.ledger.listAccounts()).find((a) => a.name === "Flow Checking")!;
    expect(created.last4).toBe("9012");
    expect(await t.repos.bankDetails.get(created.id)).toMatchObject({
      bank_name: "Chase",
      routing_number: ROUTING,
      account_number: ACCOUNT_NUMBER,
    });
    cleanup();

    // Register: the same details, with the account number masked.
    const registerUser = userEvent.setup();
    renderRegister(created.id);
    await registerUser.click(await screen.findByRole("button", { name: "Account details" }));
    const registerDialog = await screen.findByRole("dialog");
    expect(await within(registerDialog).findByText("Chase")).toBeTruthy();
    expect(within(registerDialog).getByText(ROUTING)).toBeTruthy();
    expect(within(registerDialog).getByText("••••9012")).toBeTruthy();
    expect(registerDialog.innerHTML).not.toContain(ACCOUNT_NUMBER);
    cleanup();

    // Entities: edit the bank name and account number.
    const entitiesUser = userEvent.setup();
    renderEntities();
    const editDialog = await openEditDialogOnEntities(entitiesUser, "Flow Checking");
    const bank = (await within(editDialog).findByLabelText("Bank name")) as HTMLInputElement;
    await waitFor(() => expect(bank.value).toBe("Chase"));
    await entitiesUser.clear(bank);
    await entitiesUser.type(bank, "Ally");
    const number = within(editDialog).getByLabelText("Account number");
    await entitiesUser.clear(number);
    await entitiesUser.type(number, NEW_ACCOUNT_NUMBER);
    await entitiesUser.click(within(editDialog).getByRole("button", { name: "Save changes" }));
    await screen.findByText('Updated account "Flow Checking".');
    cleanup();

    // Accounts: the change and the new Last 4 are visible; untouched fields are kept.
    const againUser = userEvent.setup();
    renderAccounts();
    await openFromAccounts(againUser, "Flow Checking", "Details");
    const details = await screen.findByRole("dialog", { name: "Account details" });
    expect(await within(details).findByText("Ally")).toBeTruthy();
    expect(within(details).queryByText("Chase")).toBeNull();
    expect(within(details).getByText(ROUTING)).toBeTruthy();
    expect(within(details).getByText("7777")).toBeTruthy();
    expect(within(details).getByText("••••7777")).toBeTruthy();
    expect(within(details).queryByText("9012")).toBeNull();
  });

  // Fails if the dialog does not return focus to the toolbar button that opened it.
  it("returns focus to the Accounts toolbar button after the dialog closes", async () => {
    const user = userEvent.setup();
    const account = await seedBank();
    await t.repos.bankDetails.save(account.id, { bank_name: "Chase" });
    renderAccounts();
    await openFromAccounts(user, "Flow Checking", "Details");
    const dialog = await screen.findByRole("dialog", { name: "Account details" });
    await within(dialog).findByText("Chase");
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(toolbarButton("Details")));
  });
});

describe("account details flow: statement numbers", () => {
  async function linkStatement(accountId: number) {
    await t.db.execute(
      "INSERT INTO statement_accounts (statement_key, account_id, updated_at) VALUES (?, ?, ?)",
      [`ofx:${ROUTING}:${ACCOUNT_NUMBER}`, accountId, "2026-01-01 00:00:00"],
    );
  }

  // Fails if "Use these numbers" writes to the book before Save, or Discard does not discard.
  it("stores nothing when the suggested numbers are used and the edit is cancelled", async () => {
    const user = userEvent.setup();
    const account = await seedBank();
    await linkStatement(account.id);
    renderAccounts();
    await openFromAccounts(user, "Flow Checking", "Edit");
    const dialog = await screen.findByRole("dialog", { name: "Edit account" });
    await user.click(await within(dialog).findByRole("button", { name: "Use these numbers" }));
    expect((within(dialog).getByLabelText("Account number") as HTMLInputElement).value).toBe(
      ACCOUNT_NUMBER,
    );
    expect((within(dialog).getByLabelText("Routing number") as HTMLInputElement).value).toBe(
      ROUTING,
    );
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await user.click(await screen.findByRole("button", { name: "Discard" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await t.repos.bankDetails.get(account.id)).toBeNull();
    expect((await t.repos.ledger.getAccount(account.id))?.last4).toBeNull();
  });

  // Fails if the offered numbers are missing or are not stored on Save.
  it("offers the statement numbers and stores them when saved", async () => {
    const user = userEvent.setup();
    const account = await seedBank();
    await linkStatement(account.id);
    renderAccounts();
    await openFromAccounts(user, "Flow Checking", "Edit");
    const dialog = await screen.findByRole("dialog", { name: "Edit account" });
    await screen.findByText(
      "fin-app found this account's numbers in an imported statement (account ending in 9012).",
    );
    await user.click(within(dialog).getByRole("button", { name: "Use these numbers" }));
    await user.click(within(dialog).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await t.repos.bankDetails.get(account.id)).toMatchObject({
      routing_number: ROUTING,
      account_number: ACCOUNT_NUMBER,
    });
    expect((await t.repos.ledger.getAccount(account.id))?.last4).toBe("9012");
  });

  // Fails if the suggestion is shown for an account no statement is linked to.
  it("offers nothing for an account with no linked statement", async () => {
    const user = userEvent.setup();
    await seedBank();
    renderAccounts();
    await openFromAccounts(user, "Flow Checking", "Edit");
    const dialog = await screen.findByRole("dialog", { name: "Edit account" });
    await within(dialog).findByLabelText("Account number");
    expect(screen.queryByRole("button", { name: "Use these numbers" })).toBeNull();
  });
});

describe("account details flow: changing type and subtype", () => {
  // Fails if an account can be turned into a credit card, or moved under a liability parent.
  it("makes bank to credit card impossible across types", async () => {
    const user = userEvent.setup();
    const account = await seedBank();
    await t.repos.bankDetails.save(account.id, { bank_name: "Chase" });
    renderAccounts();
    await openFromAccounts(user, "Flow Checking", "Edit");
    const dialog = await screen.findByRole("dialog", { name: "Edit account" });
    const subtype = (await within(dialog).findByLabelText("Subtype")) as HTMLSelectElement;
    const subtypes = [...subtype.options].map((o) => o.value);
    expect(subtypes).toContain("cash");
    expect(subtypes).toContain("bank");
    expect(subtypes).not.toContain("credit_card");
    expect(subtypes).not.toContain("loan");
    const parent = within(dialog).getByLabelText("Parent") as HTMLSelectElement;
    const parentValues = [...parent.options].map((o) => o.value);
    expect(parentValues).toContain(String(rootAsset.id));
    expect(parentValues).not.toContain(String(rootLiability.id));
  });

  // Fails if saving a hidden subtype clears the stored details, e.g. making buildSave send
  // null bank details when the subtype shows no bank fields.
  it("keeps the stored details across bank to cash and back to bank", async () => {
    const user = userEvent.setup();
    const account = await seedBank();
    await t.repos.bankDetails.save(account.id, { bank_name: "Chase", routing_number: ROUTING });
    renderAccounts();

    await openFromAccounts(user, "Flow Checking", "Edit");
    let dialog = await screen.findByRole("dialog", { name: "Edit account" });
    await user.selectOptions(await within(dialog).findByLabelText("Subtype"), "cash");
    expect(within(dialog).queryByLabelText("Bank name")).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect((await t.repos.ledger.getAccount(account.id))?.subtype).toBe("cash");
    expect(await t.repos.bankDetails.get(account.id)).toMatchObject({
      bank_name: "Chase",
      routing_number: ROUTING,
    });

    await user.click(toolbarButton("Edit"));
    dialog = await screen.findByRole("dialog", { name: "Edit account" });
    await user.selectOptions(await within(dialog).findByLabelText("Subtype"), "bank");
    expect((within(dialog).getByLabelText("Bank name") as HTMLInputElement).value).toBe("Chase");
    expect((within(dialog).getByLabelText("Routing number") as HTMLInputElement).value).toBe(
      ROUTING,
    );
    await user.click(within(dialog).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect((await t.repos.ledger.getAccount(account.id))?.subtype).toBe("bank");
    expect(await t.repos.bankDetails.get(account.id)).toMatchObject({
      bank_name: "Chase",
      routing_number: ROUTING,
    });
  });
});

describe("account details flow: fields a subtype hides", () => {
  // Fails if saving sends or clears fields the subtype does not show, e.g. making the
  // repository write NULL for every field missing from the patch.
  it("keeps a stored routing number when a credit card is edited", async () => {
    const user = userEvent.setup();
    const card = await seedBank("Flow Visa", "credit_card");
    await t.repos.bankDetails.save(card.id, { bank_name: "Chase", routing_number: ROUTING });
    renderAccounts();
    await openFromAccounts(user, "Flow Visa", "Edit");
    const dialog = await screen.findByRole("dialog", { name: "Edit account" });
    const lender = (await within(dialog).findByLabelText("Lender")) as HTMLInputElement;
    await waitFor(() => expect(lender.value).toBe("Chase"));
    // Precondition: the routing number is hidden for this subtype, so it is never sent.
    expect(within(dialog).queryByLabelText("Routing number")).toBeNull();
    await user.clear(lender);
    await user.type(lender, "Citi");
    await user.click(within(dialog).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await t.repos.bankDetails.get(card.id)).toMatchObject({
      bank_name: "Citi",
      routing_number: ROUTING,
    });
  });
});

describe("account details flow: read-only book", () => {
  const SAVE_CONTROLS = ["Save changes", "Create account", "Add bank details", "Edit"];

  async function seedWithDetails() {
    const account = await seedBank();
    await t.repos.bankDetails.save(account.id, { bank_name: "Chase" });
    return account;
  }

  // Fails if the Accounts page offers a way to edit or create while the book is read-only.
  it("Accounts opens view mode with no save control, and Edit and New are disabled", async () => {
    const user = userEvent.setup();
    await seedWithDetails();
    renderAccounts(true);
    await selectAccountRow(user, "Flow Checking");
    expect(toolbarButton("Edit").disabled).toBe(true);
    expect(toolbarButton("New").disabled).toBe(true);
    await user.click(toolbarButton("Details"));
    const dialog = await screen.findByRole("dialog", { name: "Account details" });
    expect(await within(dialog).findByText("Chase")).toBeTruthy();
    for (const name of SAVE_CONTROLS) {
      expect(within(dialog).queryByRole("button", { name }), name).toBeNull();
    }
    expect(screen.queryByRole("form", { name: "Account form" })).toBeNull();
  });

  // Fails if the Register's details dialog offers editing in a read-only book.
  it("Register opens view mode with no save control", async () => {
    const user = userEvent.setup();
    const account = await seedWithDetails();
    renderRegister(account.id, true);
    await user.click(await screen.findByRole("button", { name: "Account details" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("Chase")).toBeTruthy();
    for (const name of SAVE_CONTROLS) {
      expect(within(dialog).queryByRole("button", { name }), name).toBeNull();
    }
    expect(screen.queryByRole("form", { name: "Account form" })).toBeNull();
  });

  // Fails if Entities lets an account be created or edited in a read-only book.
  it("Entities offers no way into the account form", async () => {
    const user = userEvent.setup();
    await seedWithDetails();
    renderEntities(true);
    await screen.findByRole("heading", { level: 1, name: "Manage Entities" });
    await waitFor(() => expect(screen.queryByText("Refreshing entities…")).toBeNull());
    await user.click(screen.getByRole("tab", { name: "Accounts" }));
    await user.click(await screen.findByRole("option", { name: "Flow Checking" }));
    const edit = (await screen.findByRole("button", {
      name: "Edit Flow Checking",
    })) as HTMLButtonElement;
    expect(edit.disabled).toBe(true);
    for (const button of screen.getAllByRole("button", { name: "New account" })) {
      expect((button as HTMLButtonElement).disabled).toBe(true);
    }
    await user.click(edit);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(await t.repos.bankDetails.get((await seedLookup()).id)).toMatchObject({
      bank_name: "Chase",
    });
  });

  async function seedLookup() {
    return (await t.repos.ledger.listAccounts()).find((a) => a.name === "Flow Checking")!;
  }
});
