// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { readFileSync } from "node:fs";
import type { LedgerAccount, Repositories } from "../src/core";
import { BookReadOnlyContext } from "../src/book-access";
import {
  AccountDetailsDialog,
  type AccountDetailsDialogProps,
  type AccountDetailsTarget,
} from "../src/pages/accounts/AccountDetailsDialog";
import { openTestDb, type TestDb } from "./support/test-db";

const openUrlMock = vi.fn<(url: string) => Promise<void>>(async () => {});
vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: (url: string) => openUrlMock(url),
  revealItemInDir: vi.fn(async () => {}),
}));

const ROUTING = "021000021";
const ACCOUNT_NUMBER = "123456789012";
const WIRE = "011401533";

let t: TestDb;
let rootAsset: LedgerAccount;
let rootLiability: LedgerAccount;
let checking: LedgerAccount;
let card: LedgerAccount;
let cash: LedgerAccount;
let group: LedgerAccount;
const onClose = vi.fn();
const onSaved = vi.fn();
const writeText = vi.fn<(text: string) => Promise<void>>(async () => {});
let noClipboard = false;

async function sys(role: "root_asset" | "root_liability") {
  const account = await t.repos.ledger.getSystemAccount(role);
  if (account === null) throw new Error(`missing ${role}`);
  return account;
}

beforeEach(async () => {
  onClose.mockClear();
  onSaved.mockClear();
  openUrlMock.mockReset();
  openUrlMock.mockResolvedValue(undefined);
  writeText.mockReset();
  writeText.mockResolvedValue(undefined);
  noClipboard = false;
  t = openTestDb();
  rootAsset = await sys("root_asset");
  rootLiability = await sys("root_liability");
  const ledger = t.repos.ledger;
  checking = await ledger.insertAccount({
    name: "Checking",
    type: "ASSET",
    subtype: "bank",
    parent_id: rootAsset.id,
  });
  card = await ledger.insertAccount({
    name: "Visa",
    type: "LIABILITY",
    subtype: "credit_card",
    parent_id: rootLiability.id,
  });
  cash = await ledger.insertAccount({
    name: "Wallet",
    type: "ASSET",
    subtype: "cash",
    parent_id: rootAsset.id,
  });
  group = await ledger.insertAccount({
    name: "Group",
    type: "ASSET",
    subtype: "bank",
    parent_id: rootAsset.id,
    placeholder: true,
  });
});

afterEach(() => {
  cleanup();
  t.close();
});

function ui(
  target: AccountDetailsTarget,
  extra: Partial<AccountDetailsDialogProps> = {},
  readOnly = false,
  repos: Repositories = t.repos,
) {
  return (
    <BookReadOnlyContext.Provider value={readOnly}>
      <AccountDetailsDialog
        repos={repos}
        target={target}
        onClose={onClose}
        onSaved={onSaved}
        {...extra}
      />
    </BookReadOnlyContext.Provider>
  );
}

async function open(
  target: AccountDetailsTarget,
  extra: Partial<AccountDetailsDialogProps> = {},
  readOnly = false,
  repos: Repositories = t.repos,
) {
  const user = userEvent.setup();
  Object.defineProperty(navigator, "clipboard", {
    value: noClipboard ? undefined : { writeText },
    configurable: true,
  });
  const view = render(ui(target, extra, readOnly, repos));
  const headingName = target.mode === "view" ? "Account details" : undefined;
  if (headingName !== undefined) await screen.findByRole("heading", { name: headingName });
  else await screen.findByRole("form", { name: "Account form" });
  return { user, ...view };
}

async function seedDetails(id: number, patch: Parameters<Repositories["bankDetails"]["save"]>[1]) {
  await t.repos.bankDetails.save(id, patch);
}

function reposWith(overrides: Record<string, Record<string, unknown>>): Repositories {
  const out: Record<string, unknown> = { ...t.repos };
  for (const [key, patch] of Object.entries(overrides)) {
    out[key] = { ...(t.repos as unknown as Record<string, object>)[key], ...patch };
  }
  return out as unknown as Repositories;
}

describe("AccountDetailsDialog loading", () => {
  it("shows the spinner then the details", async () => {
    render(ui({ mode: "view", accountId: checking.id }));
    expect(screen.getByRole("status")).toBeTruthy();
    await screen.findByRole("heading", { name: "General" });
    expect(screen.getByText("Checking")).toBeTruthy();
  });

  it("shows an error and only Close for a missing account", async () => {
    render(ui({ mode: "view", accountId: 99999 }));
    await screen.findByText("This account no longer exists.");
    const dialog = screen.getByRole("dialog");
    expect(
      within(dialog)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Close"]);
  });

  it("shows an error and only Close when the account list fails", async () => {
    const repos = reposWith({
      ledger: { listAccounts: vi.fn(async () => Promise.reject(new Error("boom"))) },
    });
    render(ui({ mode: "view", accountId: checking.id }, {}, false, repos));
    await screen.findByText("Couldn't load the account details.");
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    expect(screen.getByRole("button", { name: "Close" })).toBeTruthy();
  });

  it("keeps General working when bank details fail, and leaves stored details untouched", async () => {
    await seedDetails(checking.id, { bank_name: "Harborline Bank", routing_number: ROUTING });
    const repos = reposWith({
      bankDetails: { get: vi.fn(async () => Promise.reject(new Error("nope"))) },
    });
    const { user } = await open({ mode: "edit", accountId: checking.id }, {}, false, repos);
    expect(screen.getByText("Bank details couldn't be loaded.")).toBeTruthy();
    expect(screen.queryByRole("group", { name: "Bank details" })).toBeNull();
    await user.clear(screen.getByLabelText("Name"));
    await user.type(screen.getByLabelText("Name"), "Renamed");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect((await t.repos.ledger.getAccount(checking.id))?.name).toBe("Renamed");
    expect(await t.repos.bankDetails.get(checking.id)).toMatchObject({
      bank_name: "Harborline Bank",
      routing_number: ROUTING,
    });
  });

  it("shows the bank-details load failure in view mode", async () => {
    const repos = reposWith({
      bankDetails: { get: vi.fn(async () => Promise.reject(new Error("nope"))) },
    });
    await open({ mode: "view", accountId: checking.id }, {}, false, repos);
    expect(screen.getByText("Bank details couldn't be loaded.")).toBeTruthy();
  });

  it("disables the Tax line picker when tax lines fail and leaves the mapping untouched", async () => {
    const lines = await t.repos.taxLines.list();
    await t.repos.taxLines.setAccountTaxLine(checking.id, lines[0].id);
    const repos = reposWith({
      taxLines: { list: vi.fn(async () => Promise.reject(new Error("nope"))) },
    });
    const { user } = await open({ mode: "edit", accountId: checking.id }, {}, false, repos);
    expect((screen.getByLabelText("Tax line") as HTMLSelectElement).disabled).toBe(true);
    await user.clear(screen.getByLabelText("Name"));
    await user.type(screen.getByLabelText("Name"), "Renamed");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(await t.repos.taxLines.getAccountTaxLine(checking.id)).toBe(lines[0].id);
  });

  it("makes a failed statement lookup silent", async () => {
    const repos = reposWith({
      bankDetails: { statementNumbers: vi.fn(async () => Promise.reject(new Error("x"))) },
    });
    await open({ mode: "edit", accountId: checking.id }, {}, false, repos);
    expect(screen.queryByText(/found this account's numbers/)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

/** The failure is a visible alert inside the dialog, and nothing else announces it. */
async function expectVisibleFailure(message: string) {
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toBe(message);
  expect(alert.closest(".ui-visually-hidden")).toBeNull();
  expect(screen.getAllByText(message)).toHaveLength(1);
}

describe("AccountDetailsDialog view", () => {
  it("shows General, Bank details, Contact and Notes with Not set for empty fields", async () => {
    await seedDetails(checking.id, { bank_name: "Harborline Bank", phone: "555-0100" });
    await open({ mode: "view", accountId: checking.id });
    for (const name of ["General", "Bank details", "Contact", "Notes"]) {
      expect(screen.getByRole("heading", { level: 3, name })).toBeTruthy();
    }
    expect(screen.getByText("Bank name")).toBeTruthy();
    expect(screen.getByText("Harborline Bank")).toBeTruthy();
    expect(screen.getByText("Wire routing number")).toBeTruthy();
    expect(screen.getAllByText("Not set").length).toBeGreaterThan(3);
    expect(screen.getByText("Asset")).toBeTruthy();
    expect(screen.getAllByText(rootAsset.name).length).toBeGreaterThan(0);
  });

  it("labels the lender for a credit card and hides routing fields", async () => {
    await seedDetails(card.id, {
      bank_name: "Harborline Bank",
      account_number: "4111111111111111",
    });
    await open({ mode: "view", accountId: card.id });
    expect(screen.getByText("Lender")).toBeTruthy();
    expect(screen.queryByText("Bank name")).toBeNull();
    expect(screen.queryByText("Routing number")).toBeNull();
    expect(screen.queryByText("SWIFT code")).toBeNull();
    expect(screen.getByText("Phone")).toBeTruthy();
  });

  it("shows only General for cash and placeholder accounts", async () => {
    await open({ mode: "view", accountId: cash.id });
    expect(screen.queryByRole("heading", { name: "Bank details" })).toBeNull();
    expect(screen.queryByText("No bank details yet.")).toBeNull();
    cleanup();
    await open({ mode: "view", accountId: group.id });
    expect(screen.getByRole("heading", { name: "General" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Bank details" })).toBeNull();
    expect(screen.queryByText("No bank details yet.")).toBeNull();
  });

  it("replaces the groups with one message and an Add bank details button", async () => {
    const { user } = await open({ mode: "view", accountId: checking.id });
    expect(screen.getByText("No bank details yet.")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Contact" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Add bank details" }));
    expect(screen.getByRole("heading", { name: "Edit account" })).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("Bank name")));
  });

  it("offers no Add bank details button when read-only", async () => {
    await open({ mode: "view", accountId: checking.id }, {}, true);
    expect(screen.getByText("No bank details yet.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add bank details" })).toBeNull();
  });

  it("masks the account number, never puts the full number in the DOM while hidden", async () => {
    await seedDetails(checking.id, { account_number: ACCOUNT_NUMBER });
    const { user } = await open({ mode: "view", accountId: checking.id });
    expect(document.body.innerHTML).not.toContain(ACCOUNT_NUMBER);
    expect(screen.getByText("••••9012")).toBeTruthy();
    expect(screen.getByText("Account number ending in 9012")).toBeTruthy();
    const toggle = screen.getByRole("button", { name: "Show account number" });
    expect(toggle.hasAttribute("aria-pressed")).toBe(false);
    await user.click(toggle);
    expect(screen.getByText(ACCOUNT_NUMBER)).toBeTruthy();
    const hide = screen.getByRole("button", { name: "Hide account number" });
    expect(hide.hasAttribute("aria-pressed")).toBe(false);
    await user.click(hide);
    expect(document.body.innerHTML).not.toContain(ACCOUNT_NUMBER);
  });

  it("masks short numbers as four bullets only and masks again after the mode changes", async () => {
    await seedDetails(checking.id, { account_number: "1234" });
    const { user } = await open({ mode: "view", accountId: checking.id });
    expect(screen.getByText("••••")).toBeTruthy();
    expect(document.body.innerHTML).not.toContain("1234");
    cleanup();
    await seedDetails(checking.id, { account_number: ACCOUNT_NUMBER });
    const second = await open({ mode: "view", accountId: checking.id });
    await second.user.click(screen.getByRole("button", { name: "Show account number" }));
    expect(screen.getByText(ACCOUNT_NUMBER)).toBeTruthy();
    await second.user.click(screen.getByRole("button", { name: "Edit" }));
    await second.user.click(screen.getByRole("button", { name: "Cancel" }));
    await screen.findByRole("heading", { name: "Account details" });
    expect(document.body.innerHTML).not.toContain(ACCOUNT_NUMBER);
    void user;
  });

  it("copies the full stored values while masked and announces once", async () => {
    await seedDetails(checking.id, {
      routing_number: ROUTING,
      wire_routing_number: WIRE,
      swift_code: "CHASUS33",
      account_number: ACCOUNT_NUMBER,
    });
    const { user } = await open({ mode: "view", accountId: checking.id });
    for (const name of ["routing number", "wire routing number", "SWIFT code", "account number"]) {
      expect(screen.getByRole("button", { name: `Copy ${name}` })).toBeTruthy();
    }
    await user.click(screen.getByRole("button", { name: "Copy account number" }));
    expect(writeText).toHaveBeenCalledWith(ACCOUNT_NUMBER);
    const copied = await screen.findByRole("button", { name: "Copy account number" });
    expect(copied.textContent).toBe("Copied");
    const live = document.querySelectorAll('[aria-live="polite"]');
    expect(live).toHaveLength(1);
    expect(live[0].textContent).toBe("Copied");
    expect(document.body.innerHTML).not.toContain(ACCOUNT_NUMBER);
    await user.click(screen.getByRole("button", { name: "Copy routing number" }));
    expect(writeText).toHaveBeenLastCalledWith(ROUTING);
  });

  it("returns the Copied label to Copy after about two seconds and clears the timer on unmount", async () => {
    await seedDetails(checking.id, { routing_number: ROUTING });
    const { user, unmount } = await open({ mode: "view", accountId: checking.id });
    await user.click(screen.getByRole("button", { name: "Copy routing number" }));
    const button = screen.getByRole("button", { name: "Copy routing number" });
    expect(button.textContent).toBe("Copied");
    await waitFor(() => expect(button.textContent).toBe("Copy"), { timeout: 3000 });
    await user.click(button);
    const spy = vi.spyOn(globalThis, "clearTimeout");
    unmount();
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it("announces a copy failure and treats a missing clipboard as a failure", async () => {
    await seedDetails(checking.id, { routing_number: ROUTING });
    const { user } = await open({ mode: "view", accountId: checking.id });
    writeText.mockRejectedValueOnce(new Error("denied"));
    await user.click(screen.getByRole("button", { name: "Copy routing number" }));
    const failure = "Couldn't copy. Select the number and copy it yourself.";
    await expectVisibleFailure(failure);
    cleanup();
    noClipboard = true;
    const second = await open({ mode: "view", accountId: checking.id });
    await second.user.click(screen.getByRole("button", { name: "Copy routing number" }));
    await expectVisibleFailure(failure);
  });

  it("opens an http website with openUrl, shows other protocols as plain text", async () => {
    await seedDetails(checking.id, { website: "chase.com" });
    const { user } = await open({ mode: "view", accountId: checking.id });
    await user.click(screen.getByRole("button", { name: "https://chase.com" }));
    await waitFor(() => expect(openUrlMock).toHaveBeenCalledWith("https://chase.com"));
  });

  it("says so when the website cannot be opened", async () => {
    await seedDetails(checking.id, { website: "chase.com" });
    openUrlMock.mockRejectedValue(new Error("no"));
    const { user } = await open({ mode: "view", accountId: checking.id });
    await user.click(screen.getByRole("button", { name: "https://chase.com" }));
    await expectVisibleFailure("Couldn't open the website.");
  });

  it("renders a stored non-http website as plain text", async () => {
    await seedDetails(checking.id, { bank_name: "Harborline Bank" });
    await t.db.execute("UPDATE account_bank_details SET website = ? WHERE account_id = ?", [
      "ftp://files.example.com",
      checking.id,
    ]);
    await open({ mode: "view", accountId: checking.id });
    expect(screen.getByText("ftp://files.example.com")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "ftp://files.example.com" })).toBeNull();
  });

  it("offers Close and Edit, but no Edit for root accounts", async () => {
    await open({ mode: "view", accountId: checking.id });
    expect(screen.getByRole("button", { name: "Edit" })).toBeTruthy();
    cleanup();
    await open({ mode: "view", accountId: rootAsset.id });
    expect(screen.getByRole("button", { name: "Close" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
  });

  it("drops Edit and says the book is read-only", async () => {
    await open({ mode: "view", accountId: checking.id }, {}, true);
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    expect(screen.getByText("This book is read-only, so details can't be changed.")).toBeTruthy();
  });
});

describe("AccountDetailsDialog form", () => {
  it("keeps the control labels and buttons, with the right titles", async () => {
    await open({ mode: "edit", accountId: checking.id });
    expect(screen.getByRole("heading", { name: "Edit account" })).toBeTruthy();
    for (const label of ["Name", "Parent", "Subtype", "Last 4 digits", "Tax line"]) {
      expect(screen.getByLabelText(label)).toBeTruthy();
    }
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save changes" })).toBeTruthy();
    cleanup();
    await open({ mode: "add", parentId: rootAsset.id });
    expect(screen.getByRole("heading", { name: "New account" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Create account" })).toBeTruthy();
  });

  it("creates an account in add mode and reports created", async () => {
    const { user } = await open({ mode: "add", parentId: rootAsset.id });
    await user.type(screen.getByLabelText("Name"), "Savings One");
    await user.selectOptions(screen.getByLabelText("Subtype"), "savings");
    await user.type(screen.getByLabelText("Bank name"), "Ally");
    await user.click(screen.getByRole("button", { name: "Create account" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    const result = onSaved.mock.calls[0][0];
    expect(result).toMatchObject({ created: true, warning: null });
    expect(result.account.name).toBe("Savings One");
    expect((await t.repos.bankDetails.get(result.account.id))?.bank_name).toBe("Ally");
  });

  it("limits parents to allowedTypes in add mode", async () => {
    await open({ mode: "add", parentId: null }, { allowedTypes: ["LIABILITY"] });
    const parent = screen.getByLabelText("Parent") as HTMLSelectElement;
    const labels = [...parent.options].map((o) => o.textContent);
    expect(labels.some((l) => l?.includes(rootLiability.name))).toBe(true);
    expect(labels.some((l) => l?.includes(rootAsset.name))).toBe(false);
  });

  it("follows the subtype live and keeps typed values", async () => {
    const { user } = await open({ mode: "add", parentId: rootAsset.id });
    expect(screen.getByText("Choose a subtype to add bank details.")).toBeTruthy();
    await user.selectOptions(screen.getByLabelText("Subtype"), "cash");
    expect(screen.queryByText("Choose a subtype to add bank details.")).toBeNull();
    expect(screen.queryByRole("group", { name: "Bank details" })).toBeNull();
    await user.selectOptions(screen.getByLabelText("Subtype"), "bank");
    expect(screen.getByRole("group", { name: "Bank details" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "Contact" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "Notes" })).toBeTruthy();
    await user.type(screen.getByLabelText("Phone"), "555-0100");
    await user.selectOptions(screen.getByLabelText("Subtype"), "cash");
    expect(screen.queryByLabelText("Phone")).toBeNull();
    await user.selectOptions(screen.getByLabelText("Subtype"), "bank");
    expect((screen.getByLabelText("Phone") as HTMLInputElement).value).toBe("555-0100");
  });

  it("labels the lender and drops routing fields for a loan", async () => {
    const { user } = await open({ mode: "add", parentId: rootLiability.id });
    await user.selectOptions(screen.getByLabelText("Subtype"), "loan");
    expect(screen.getByLabelText("Lender")).toBeTruthy();
    expect(screen.queryByLabelText("Routing number")).toBeNull();
  });

  it("shows no subtype message for non-asset types", async () => {
    const inc = await t.repos.ledger.getSystemAccount("root_income");
    await open({ mode: "add", parentId: inc?.id ?? null });
    expect(screen.queryByText("Choose a subtype to add bank details.")).toBeNull();
    expect(screen.queryByLabelText("Subtype")).toBeNull();
  });

  it("never sends hidden fields and keeps stored details for a hidden subtype", async () => {
    await seedDetails(checking.id, { routing_number: ROUTING, bank_name: "Harborline Bank" });
    const { user } = await open({ mode: "edit", accountId: checking.id });
    expect(
      screen.queryByText("Saved bank details are kept but hidden for this subtype."),
    ).toBeNull();
    await user.clear(screen.getByLabelText("Routing number"));
    await user.selectOptions(screen.getByLabelText("Subtype"), "cash");
    expect(
      screen.getByText("Saved bank details are kept but hidden for this subtype."),
    ).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect((await t.repos.ledger.getAccount(checking.id))?.subtype).toBe("cash");
    expect(await t.repos.bankDetails.get(checking.id)).toMatchObject({
      routing_number: ROUTING,
      bank_name: "Harborline Bank",
    });
  });

  it("renames a placeholder with subtype bank without bank sections or details", async () => {
    const { user } = await open({ mode: "edit", accountId: group.id });
    expect(screen.queryByRole("group", { name: "Bank details" })).toBeNull();
    expect(screen.queryByText("Choose a subtype to add bank details.")).toBeNull();
    await user.clear(screen.getByLabelText("Name"));
    await user.type(screen.getByLabelText("Name"), "Group renamed");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect((await t.repos.ledger.getAccount(group.id))?.name).toBe("Group renamed");
    expect(await t.repos.bankDetails.get(group.id)).toBeNull();
  });

  it("hides the account number by default and sets input attributes", async () => {
    const { user } = await open({ mode: "edit", accountId: checking.id });
    const number = screen.getByLabelText("Account number") as HTMLInputElement;
    expect(number.type).toBe("password");
    expect(screen.getByText("Stored unencrypted in your book and its backups.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Show account number" }));
    expect(number.type).toBe("text");
    expect(screen.getByRole("button", { name: "Hide account number" })).toBeTruthy();
    for (const [label, name] of [
      ["Routing number", "routing_number"],
      ["Account number", "account_number"],
      ["SWIFT code", "swift_code"],
      ["Phone", "phone"],
      ["Bank name", "bank_name"],
    ]) {
      const input = screen.getByLabelText(label) as HTMLInputElement;
      expect(input.getAttribute("autocomplete")).toBe("off");
      expect(input.name).toBe(name);
    }
    expect((screen.getByLabelText("Phone") as HTMLInputElement).type).toBe("tel");
    expect(screen.getByLabelText("Routing number").getAttribute("inputmode")).toBe("numeric");
    expect(screen.getByLabelText("Last 4 digits").getAttribute("inputmode")).toBe("numeric");
    expect(screen.getByLabelText("Address").tagName).toBe("TEXTAREA");
    expect(screen.getByLabelText("Notes").tagName).toBe("TEXTAREA");
    expect(screen.getByLabelText("SWIFT code").getAttribute("spellcheck")).toBe("false");
  });

  it("derives Last 4 from the account number and makes it read-only", async () => {
    const { user } = await open({ mode: "edit", accountId: checking.id });
    const last4 = screen.getByLabelText("Last 4 digits") as HTMLInputElement;
    await user.type(last4, "7777");
    expect(last4.readOnly).toBe(false);
    await user.type(screen.getByLabelText("Account number"), ACCOUNT_NUMBER);
    expect(last4.readOnly).toBe(true);
    expect(last4.value).toBe("9012");
    expect(screen.getByText("Taken from the account number.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect((await t.repos.ledger.getAccount(checking.id))?.last4).toBe("9012");
  });

  it("keeps Last 4 editable when the number does not end in four digits", async () => {
    const { user } = await open({ mode: "edit", accountId: checking.id });
    await user.type(screen.getByLabelText("Account number"), "ABCDEFGH");
    const last4 = screen.getByLabelText("Last 4 digits") as HTMLInputElement;
    expect(last4.readOnly).toBe(false);
    await user.type(last4, "4321");
    expect(last4.value).toBe("4321");
  });

  describe("statement suggestion", () => {
    async function addKey(accountId: number, key: string) {
      await t.db.execute(
        "INSERT INTO statement_accounts (statement_key, account_id, updated_at) VALUES (?, ?, ?)",
        [key, accountId, "2026-01-01 00:00:00"],
      );
    }

    it("fills the numbers only on request and never overwrites typed text", async () => {
      await addKey(checking.id, `ofx:${ROUTING}:${ACCOUNT_NUMBER}`);
      const { user } = await open({ mode: "edit", accountId: checking.id });
      await screen.findByText(
        "fin-app found this account's numbers in an imported statement (account ending in 9012).",
      );
      expect((screen.getByLabelText("Account number") as HTMLInputElement).value).toBe("");
      await user.type(screen.getByLabelText("Routing number"), WIRE);
      await user.click(screen.getByRole("button", { name: "Use these numbers" }));
      expect((screen.getByLabelText("Account number") as HTMLInputElement).value).toBe(
        ACCOUNT_NUMBER,
      );
      expect((screen.getByLabelText("Routing number") as HTMLInputElement).value).toBe(WIRE);
      expect(screen.queryByText(/found this account's numbers/)).toBeNull();
      expect(await t.repos.bankDetails.get(checking.id)).toBeNull();
    });

    it("is hidden when the account number already has text, in add mode and for cash", async () => {
      await addKey(checking.id, `ofx:${ROUTING}:${ACCOUNT_NUMBER}`);
      await addKey(cash.id, `ofx:${ROUTING}:55556666`);
      await seedDetails(checking.id, { account_number: "99998888" });
      await open({ mode: "edit", accountId: checking.id });
      expect(screen.queryByText(/found this account's numbers/)).toBeNull();
      cleanup();
      await open({ mode: "edit", accountId: cash.id });
      expect(screen.queryByText(/found this account's numbers/)).toBeNull();
      cleanup();
      await open({ mode: "add", parentId: rootAsset.id });
      expect(screen.queryByText(/found this account's numbers/)).toBeNull();
    });
  });

  it("validates on blur and on submit, focuses the first invalid field and writes nothing", async () => {
    const { user } = await open({ mode: "edit", accountId: checking.id });
    await user.clear(screen.getByLabelText("Name"));
    await user.tab();
    expect(await screen.findByText("Account name is required.")).toBeTruthy();
    await user.type(screen.getByLabelText("Last 4 digits"), "12");
    await user.type(screen.getByLabelText("Routing number"), "123456789");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(onSaved).not.toHaveBeenCalled();
    expect(screen.getByText("Last 4 must be exactly four digits.")).toBeTruthy();
    expect(screen.getByText("This routing number isn't valid. Check for a typo.")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByLabelText("Name"));
    expect((await t.repos.ledger.getAccount(checking.id))?.name).toBe("Checking");
    expect(await t.repos.bankDetails.get(checking.id)).toBeNull();
    await user.type(screen.getByLabelText("Name"), "X");
    await waitFor(() => expect(screen.queryByText("Account name is required.")).toBeNull());
    expect(screen.getByText("Last 4 must be exactly four digits.")).toBeTruthy();
  });

  it("requires a parent in add mode", async () => {
    const { user } = await open({ mode: "add", parentId: null });
    await user.type(screen.getByLabelText("Name"), "Orphan");
    await user.click(screen.getByRole("button", { name: "Create account" }));
    expect(await screen.findByText("Choose a parent account.")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByLabelText("Parent"));
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("saves bank details with the account and the tax line", async () => {
    const lines = await t.repos.taxLines.list();
    const { user } = await open({ mode: "edit", accountId: checking.id });
    await user.type(screen.getByLabelText("Routing number"), ROUTING);
    await user.selectOptions(screen.getByLabelText("Tax line"), String(lines[0].id));
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(onSaved.mock.calls[0][0]).toMatchObject({ created: false, warning: null });
    expect((await t.repos.bankDetails.get(checking.id))?.routing_number).toBe(ROUTING);
    expect(await t.repos.taxLines.getAccountTaxLine(checking.id)).toBe(lines[0].id);
  });

  it("returns a warning when only the tax line fails, keeping the saved account", async () => {
    const lines = await t.repos.taxLines.list();
    const repos = reposWith({
      taxLines: {
        setAccountTaxLine: vi.fn(async () => Promise.reject(new Error("tax down"))),
      },
    });
    const { user } = await open({ mode: "edit", accountId: checking.id }, {}, false, repos);
    await user.clear(screen.getByLabelText("Name"));
    await user.type(screen.getByLabelText("Name"), "Renamed");
    await user.selectOptions(screen.getByLabelText("Tax line"), String(lines[0].id));
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(onSaved.mock.calls[0][0].warning).toBe(
      "Account saved, but the tax line was not saved: tax down",
    );
    expect((await t.repos.ledger.getAccount(checking.id))?.name).toBe("Renamed");
  });

  it("shows other save failures at the top, keeps input and stays open", async () => {
    const repos = reposWith({
      withTransaction: { call: undefined },
    });
    (repos as unknown as { withTransaction: unknown }).withTransaction = vi.fn(async () =>
      Promise.reject(new Error("disk full")),
    );
    const { user } = await open({ mode: "edit", accountId: checking.id }, {}, false, repos);
    await user.type(screen.getByLabelText("Bank name"), "Harborline Bank");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText("disk full")).toBeTruthy();
    expect((screen.getByLabelText("Bank name") as HTMLInputElement).value).toBe("Harborline Bank");
    expect(onSaved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("ignores a second submit while saving", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = t.repos.withTransaction.bind(t.repos);
    const slow = vi.fn(async (work: Parameters<typeof original>[0]) => {
      await gate;
      return original(work);
    });
    const repos = { ...t.repos, withTransaction: slow } as unknown as Repositories;
    const { user } = await open({ mode: "edit", accountId: checking.id }, {}, false, repos);
    await user.type(screen.getByLabelText("Bank name"), "Harborline Bank");
    const save = screen.getByRole("button", { name: "Save changes" });
    await user.click(save);
    expect(save.getAttribute("aria-busy")).toBe("true");
    fireEvent.submit(screen.getByRole("form", { name: "Account form" }));
    release();
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(slow).toHaveBeenCalledTimes(1);
  });
});

describe("AccountDetailsDialog leaving and focus", () => {
  it("closes at once without changes", async () => {
    const { user } = await open({ mode: "edit", accountId: checking.id });
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText("Discard changes?")).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("asks before discarding changes and honours Keep editing", async () => {
    const { user } = await open({ mode: "edit", accountId: checking.id });
    await user.type(screen.getByLabelText("Bank name"), "Harborline Bank");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("heading", { name: "Discard changes?" })).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.queryByRole("heading", { name: "Discard changes?" })).toBeNull();
    expect((screen.getByLabelText("Bank name") as HTMLInputElement).value).toBe("Harborline Bank");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.click(await screen.findByRole("button", { name: "Discard" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("returns to view on discard when opened in view mode", async () => {
    const { user } = await open({ mode: "view", accountId: checking.id });
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await user.type(screen.getByLabelText("Bank name"), "Harborline Bank");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.click(await screen.findByRole("button", { name: "Discard" }));
    expect(await screen.findByRole("heading", { name: "Account details" })).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByText("Harborline Bank")).toBeNull();
  });

  it("keeps the form when Esc is pressed inside the confirm", async () => {
    const { user } = await open({ mode: "edit", accountId: checking.id });
    await user.type(screen.getByLabelText("Bank name"), "Harborline Bank");
    fireEvent.keyDown(screen.getByRole("form", { name: "Account form" }), { key: "Escape" });
    const confirm = await screen.findByRole("heading", { name: "Discard changes?" });
    fireEvent.keyDown(confirm, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Discard changes?" })).toBeNull(),
    );
    expect(screen.getByRole("form", { name: "Account form" })).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("ignores closing while saving", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = t.repos.withTransaction.bind(t.repos);
    const repos = {
      ...t.repos,
      withTransaction: async (work: Parameters<typeof original>[0]) => {
        await gate;
        return original(work);
      },
    } as unknown as Repositories;
    const { user } = await open({ mode: "edit", accountId: checking.id }, {}, false, repos);
    await user.type(screen.getByLabelText("Bank name"), "Harborline Bank");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    fireEvent.keyDown(screen.getByRole("form", { name: "Account form" }), { key: "Escape" });
    expect(screen.queryByRole("heading", { name: "Discard changes?" })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    release();
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  });

  it("moves focus to Name on edit and back to Edit on return", async () => {
    const { user } = await open({ mode: "view", accountId: checking.id });
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("Name")));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Edit" })),
    );
  });

  it("disables saving and shows the line when the book turns read-only mid-edit", async () => {
    const { rerender } = await open({ mode: "edit", accountId: checking.id });
    const save = screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement;
    expect(save.disabled).toBe(false);
    expect(screen.queryByText("This book is read-only, so details can't be changed.")).toBeNull();
    rerender(ui({ mode: "edit", accountId: checking.id }, {}, true));
    await waitFor(() => expect(save.disabled).toBe(true));
    expect(screen.getByText("This book is read-only, so details can't be changed.")).toBeTruthy();
  });
});

describe("AccountDetailsDialog fix cycle 1", () => {
  it("replaces the Edit button node with a different Save changes node", async () => {
    const { user } = await open({ mode: "view", accountId: checking.id });
    const editNode = screen.getByRole("button", { name: "Edit" });
    await user.click(editNode);
    const save = await screen.findByRole("button", { name: "Save changes" });
    expect(save).not.toBe(editNode);
    expect(editNode.isConnected).toBe(false);
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("keeps focus on the account number after Use these numbers", async () => {
    await t.db.execute(
      "INSERT INTO statement_accounts (statement_key, account_id, updated_at) VALUES (?, ?, ?)",
      [`ofx:${ROUTING}:${ACCOUNT_NUMBER}`, checking.id, "2026-01-01 00:00:00"],
    );
    const { user } = await open({ mode: "edit", accountId: checking.id });
    await user.click(await screen.findByRole("button", { name: "Use these numbers" }));
    expect(document.activeElement).toBe(screen.getByLabelText("Account number"));
  });

  it("moves focus to the error after a failed save", async () => {
    const repos = reposWith({});
    (repos as unknown as { withTransaction: unknown }).withTransaction = vi.fn(async () =>
      Promise.reject(new Error("disk full")),
    );
    const { user } = await open({ mode: "edit", accountId: checking.id }, {}, false, repos);
    await user.type(screen.getByLabelText("Bank name"), "Harborline Bank");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    const message = await screen.findByText("disk full");
    await waitFor(() => expect(document.activeElement?.contains(message)).toBe(true));
    expect(document.activeElement).not.toBe(document.body);
  });

  it("moves focus to Close when read-only removes the focused Edit button", async () => {
    const { rerender } = await open({ mode: "view", accountId: checking.id });
    const edit = screen.getByRole("button", { name: "Edit" });
    edit.focus();
    expect(document.activeElement).toBe(edit);
    rerender(ui({ mode: "view", accountId: checking.id }, {}, true));
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Close" })),
    );
  });

  it("moves focus into the dialog when read-only removes Add bank details", async () => {
    const { rerender } = await open({ mode: "view", accountId: checking.id });
    screen.getByRole("button", { name: "Add bank details" }).focus();
    rerender(ui({ mode: "view", accountId: checking.id }, {}, true));
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Close" })),
    );
  });

  it("announces a repeated copy result again", async () => {
    await seedDetails(checking.id, { routing_number: ROUTING });
    const { user } = await open({ mode: "view", accountId: checking.id });
    const button = screen.getByRole("button", { name: "Copy routing number" });
    await user.click(button);
    const region = document.querySelector('[aria-live="polite"]') as HTMLElement;
    const first = await waitFor(() => {
      const node = region.firstElementChild;
      expect(node?.textContent).toBe("Copied");
      return node;
    });
    await user.click(button);
    await waitFor(() => expect(region.firstElementChild).not.toBe(first));
    expect(region.textContent).toBe("Copied");
    expect(document.querySelectorAll('[aria-live="polite"]')).toHaveLength(1);
  });

  it("does not derive Last 4 from the account number once the subtype hides it", async () => {
    const { user } = await open({ mode: "edit", accountId: checking.id });
    await user.type(screen.getByLabelText("Account number"), ACCOUNT_NUMBER);
    expect((screen.getByLabelText("Last 4 digits") as HTMLInputElement).value).toBe("9012");
    await user.selectOptions(screen.getByLabelText("Subtype"), "cash");
    const last4 = screen.getByLabelText("Last 4 digits") as HTMLInputElement;
    expect(last4.readOnly).toBe(false);
    expect(last4.value).toBe("");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect((await t.repos.ledger.getAccount(checking.id))?.last4).toBeNull();
  });

  it("ignores Cancel while saving", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = t.repos.withTransaction.bind(t.repos);
    const repos = {
      ...t.repos,
      withTransaction: async (work: Parameters<typeof original>[0]) => {
        await gate;
        return original(work);
      },
    } as unknown as Repositories;
    const { user } = await open({ mode: "edit", accountId: checking.id }, {}, false, repos);
    await user.type(screen.getByLabelText("Bank name"), "Harborline Bank");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("heading", { name: "Discard changes?" })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    release();
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  });
});

/** Text of the visible (not visually hidden) labels in a view or form. */
function visibleTexts(root: Element, selector: string): string[] {
  return Array.from(root.querySelectorAll(selector))
    .filter((el) => !el.classList.contains("ui-visually-hidden"))
    .map((el) => el.textContent ?? "");
}

describe("AccountDetailsDialog view and form consistency", () => {
  const GENERAL = ["Name", "Parent", "Type", "Subtype", "Last 4 digits", "Tax line"];

  // Fails if the subtype words go back to the stored values ("bank", "credit card").
  it("uses the same subtype words in the view and the form options", async () => {
    await open({ mode: "view", accountId: card.id });
    expect(screen.getByText("Credit card")).toBeTruthy();
    cleanup();
    await open({ mode: "edit", accountId: checking.id });
    const options = within(screen.getByLabelText("Subtype")).getAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual(["None", "Bank", "Cash", "Savings"]);
    cleanup();
    await open({ mode: "edit", accountId: card.id });
    const cardOptions = within(screen.getByLabelText("Subtype")).getAllByRole("option");
    expect(cardOptions.map((o) => o.textContent)).toEqual(["None", "Credit card", "Loan"]);
  });

  it("shows Type as a labelled read-only value in the form, with a dash before a parent is chosen", async () => {
    await open({ mode: "edit", accountId: card.id });
    const label = screen.getByText("Type", { selector: ".ui-field__label" });
    expect(label.parentElement?.textContent).toBe("TypeLiability");
    expect(screen.queryByLabelText("Type")).toBeNull();
    expect(screen.queryByText(/^Type:/)).toBeNull();
    cleanup();
    await open({ mode: "add", parentId: null });
    const empty = screen.getByText("Type", { selector: ".ui-field__label" });
    expect(empty.parentElement?.textContent).toBe("Type—");
  });

  it("keeps the same field order and labels in the view and the form", async () => {
    await seedDetails(checking.id, {
      bank_name: "Harborline Bank",
      phone: "555-0100",
      website: "chase.com",
      address: "1 Main St",
      notes: "hello",
    });
    await open({ mode: "view", accountId: checking.id });
    const dialog = screen.getByRole("dialog");
    const viewLabels = visibleTexts(dialog, "dt");
    expect(viewLabels.slice(0, 6)).toEqual(GENERAL);
    cleanup();
    await open({ mode: "edit", accountId: checking.id });
    const form = screen.getByRole("form", { name: "Account form" });
    const formLabels = [...visibleTexts(form, ".ui-field__label")];
    expect(formLabels.slice(0, 6)).toEqual(GENERAL);
    const bankOnly = (labels: string[]) => labels.slice(6).filter((l) => l !== "Notes");
    expect(bankOnly(formLabels)).toEqual(bankOnly(viewLabels));
    expect(bankOnly(viewLabels).slice(-3)).toEqual(["Phone", "Website", "Address"]);
  });

  it("puts Phone beside Website and Address on its own line in the view", async () => {
    await seedDetails(checking.id, { phone: "555-0100", website: "chase.com", address: "1 Main" });
    await open({ mode: "view", accountId: checking.id });
    const row = (label: string) => screen.getByText(label, { selector: "dt" }).parentElement;
    expect(row("Phone")?.classList.contains("account-details__row--wide")).toBe(false);
    expect(row("Website")?.classList.contains("account-details__row--wide")).toBe(false);
    expect(row("Address")?.classList.contains("account-details__row--wide")).toBe(true);
  });

  it("makes a Last 4 taken from the account number look read-only", async () => {
    await seedDetails(checking.id, { account_number: ACCOUNT_NUMBER });
    await open({ mode: "edit", accountId: checking.id });
    const last4 = screen.getByLabelText("Last 4 digits") as HTMLInputElement;
    expect(last4.readOnly).toBe(true);
    expect(last4.classList.contains("account-details-form__derived")).toBe(true);
    expect(screen.getByText("Taken from the account number.")).toBeTruthy();
    expect(
      (screen.getByLabelText("Routing number") as HTMLInputElement).classList.contains(
        "account-details-form__derived",
      ),
    ).toBe(false);
  });

  // Fails if "Notes" shows twice in the view or the form, or the textarea loses its name.
  it("shows Notes once in the view and once in the form", async () => {
    await seedDetails(checking.id, { bank_name: "Harborline Bank", notes: "remember" });
    await open({ mode: "view", accountId: checking.id });
    const dialog = screen.getByRole("dialog");
    expect(visibleTexts(dialog, "h3, dt").filter((t) => t === "Notes")).toHaveLength(1);
    const dt = screen.getAllByText("Notes", { selector: "dt" })[0];
    expect(dt.closest("dl")).not.toBeNull();
    expect(screen.getByText("remember")).toBeTruthy();
    cleanup();
    await open({ mode: "edit", accountId: checking.id });
    const textarea = screen.getByLabelText("Notes");
    expect(textarea.tagName).toBe("TEXTAREA");
    expect(textarea.closest(".account-details-form__notes")).not.toBeNull();
    expect(screen.getByRole("group", { name: "Notes" })).toBeTruthy();
  });

  it("uses the same small bordered button for Show, Hide and Copy in the view and the form", async () => {
    await seedDetails(checking.id, { account_number: ACCOUNT_NUMBER, routing_number: ROUTING });
    const { user } = await open({ mode: "view", accountId: checking.id });
    const classes = (button: HTMLElement) => button.className;
    const show = screen.getByRole("button", { name: "Show account number" });
    const copy = screen.getByRole("button", { name: "Copy routing number" });
    expect(classes(show)).toBe(classes(copy));
    expect(show.classList.contains("ui-button--ghost")).toBe(false);
    expect(show.classList.contains("ui-button--sm")).toBe(true);
    await user.click(show);
    expect(show.hasAttribute("aria-pressed")).toBe(false);
    expect(show.textContent).toBe("Hide");
    expect(show.getAttribute("aria-label")).toBe("Hide account number");
    const viewClass = classes(show);
    cleanup();
    const second = await open({ mode: "edit", accountId: checking.id });
    const formShow = screen.getByRole("button", { name: "Show account number" });
    expect(classes(formShow)).toBe(viewClass.replace(/\s+/g, " "));
    await second.user.click(formShow);
    expect(formShow.hasAttribute("aria-pressed")).toBe(false);
    expect(formShow.textContent).toBe("Hide");
  });

  it("draws Not set in the body font and muted colour, not as code", async () => {
    await open({ mode: "view", accountId: checking.id });
    const last4 = screen.getByText("Last 4 digits", { selector: "dt" }).nextElementSibling;
    const unset = last4?.querySelector(".account-details__unset");
    expect(unset?.textContent).toBe("Not set");
    expect(last4?.querySelector(".account-details__code")).toBeNull();
  });

  it("styles the form sections as block fieldsets so the legend sits inside an unbroken border", () => {
    const css = readFileSync("src/styles/pages/account-details.css", "utf8");
    const rule = /\.account-details-form__section\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toMatch(/display:\s*block/);
    expect(rule).not.toMatch(/display:\s*flex/);
    const body = /\.account-details-dialog \.ui-dialog__body\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(body).toMatch(
      /padding:\s*var\(--space-1\) var\(--space-4\) var\(--space-1\) var\(--space-1\)/,
    );
    expect(body).not.toMatch(/scrollbar-gutter/);
    const dd = /\.account-details__row dd\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(dd).toMatch(/min-height:\s*var\(--control-height\)/);
  });

  // Fails if the read-only line moves back below the details.
  it("puts the read-only line above General in the view", async () => {
    await open({ mode: "view", accountId: checking.id }, {}, true);
    const note = screen.getByText("This book is read-only, so details can't be changed.");
    const general = screen.getByRole("heading", { name: "General" });
    expect(note.compareDocumentPosition(general) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  // Fails if a failed copy or website open is only announced and never shown.
  it("shows a failed copy in the dialog, announces it once, and clears it on the next success", async () => {
    await seedDetails(checking.id, { routing_number: ROUTING });
    const { user } = await open({ mode: "view", accountId: checking.id });
    writeText.mockRejectedValueOnce(new Error("denied"));
    // jsdom has no scrollIntoView; record what the dialog scrolls into view.
    const scrolled: Element[] = [];
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      value(this: Element) {
        scrolled.push(this);
      },
      configurable: true,
    });
    try {
      await user.click(screen.getByRole("button", { name: "Copy routing number" }));
      await expectVisibleFailure("Couldn't copy. Select the number and copy it yourself.");
      expect(screen.getAllByRole("alert")).toHaveLength(1);
      expect(scrolled.some((el) => el.contains(screen.getByRole("alert")))).toBe(true);
    } finally {
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
    expect(document.querySelector('[aria-live="polite"]')?.textContent).toBe("");
    const dialog = screen.getByRole("dialog");
    const alert = screen.getByRole("alert");
    const general = within(dialog).getByRole("heading", { name: "General" });
    expect(alert.compareDocumentPosition(general) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Copy routing number" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(document.querySelector('[aria-live="polite"]')?.textContent).toBe("Copied");
  });

  it("clears a website failure when the view changes mode", async () => {
    await seedDetails(checking.id, { website: "chase.com" });
    openUrlMock.mockRejectedValue(new Error("no"));
    const { user } = await open({ mode: "view", accountId: checking.id });
    await user.click(screen.getByRole("button", { name: "https://chase.com" }));
    await expectVisibleFailure("Couldn't open the website.");
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await screen.findByRole("heading", { name: "Account details" });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("clears a website failure when a later open succeeds", async () => {
    await seedDetails(checking.id, { website: "chase.com" });
    openUrlMock.mockRejectedValueOnce(new Error("no"));
    const { user } = await open({ mode: "view", accountId: checking.id });
    const link = screen.getByRole("button", { name: "https://chase.com" });
    await user.click(link);
    await expectVisibleFailure("Couldn't open the website.");
    await user.click(link);
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  // Fails if Add bank details opens with focus on Name.
  it("focuses Bank name (Lender for cards) after Add bank details, and Name after Edit", async () => {
    const { user } = await open({ mode: "view", accountId: checking.id });
    await user.click(screen.getByRole("button", { name: "Add bank details" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("Bank name")));
    cleanup();
    const second = await open({ mode: "view", accountId: card.id });
    await second.user.click(screen.getByRole("button", { name: "Add bank details" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("Lender")));
    cleanup();
    const third = await open({ mode: "view", accountId: checking.id });
    await third.user.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("Name")));
  });

  // Fails if Keep editing leaves focus on Cancel after a field was edited.
  it("returns focus to the field edited last after Keep editing", async () => {
    const { user } = await open({ mode: "edit", accountId: checking.id });
    await user.type(screen.getByLabelText("Bank name"), "Harborline Bank");
    await user.type(screen.getByLabelText("Phone"), "5");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.click(await screen.findByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("Phone")));
    await user.keyboard("{Escape}");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("Phone")));
  });

  it("returns focus to the opening button after Keep editing when no field was edited", async () => {
    await t.db.execute(
      "INSERT INTO statement_accounts (statement_key, account_id, updated_at) VALUES (?, ?, ?)",
      [`ofx:${ROUTING}:${ACCOUNT_NUMBER}`, checking.id, "2026-01-01 00:00:00"],
    );
    const { user } = await open({ mode: "edit", accountId: checking.id });
    await user.click(await screen.findByRole("button", { name: "Use these numbers" }));
    const cancel = screen.getByRole("button", { name: "Cancel" });
    await user.click(cancel);
    await user.click(await screen.findByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(document.activeElement).toBe(cancel));
  });

  // Fails if the stored or shown address loses its line break.
  it("keeps the line break of a multi-line address from the form to the view", async () => {
    const { user } = await open({ mode: "edit", accountId: checking.id });
    await user.type(screen.getByLabelText("Bank name"), "Harborline Bank");
    await user.type(screen.getByLabelText("Address"), "1 Test St{Enter}Springfield");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect((await t.repos.bankDetails.get(checking.id))?.address).toBe("1 Test St\nSpringfield");
    cleanup();
    await open({ mode: "view", accountId: checking.id });
    const shown = screen.getByText(/1 Test St/);
    expect(shown.textContent).toBe("1 Test St\nSpringfield");
    expect(shown.classList.contains("account-details__multiline")).toBe(true);
    expect(readFileSync("src/styles/pages/account-details.css", "utf8")).toMatch(
      /\.account-details__multiline\s*\{[^}]*white-space:\s*pre-wrap/,
    );
  });
});

describe("AccountDetailsDialog read-only gaps and spacing", () => {
  function stubScrollIntoView(): { scrolled: Element[]; restore: () => void } {
    const scrolled: Element[] = [];
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      value(this: Element) {
        scrolled.push(this);
      },
      configurable: true,
    });
    return {
      scrolled,
      restore: () => {
        delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
      },
    };
  }

  // Fails if the read-only line is not scrolled into view when the book turns read-only.
  it("scrolls the read-only line into view when the book turns read-only, keeping focus and text", async () => {
    const { user, rerender } = await open({ mode: "edit", accountId: checking.id });
    const notes = screen.getByLabelText("Notes") as HTMLTextAreaElement;
    await user.type(notes, "kept text");
    expect(document.activeElement).toBe(notes);
    const stub = stubScrollIntoView();
    try {
      rerender(ui({ mode: "edit", accountId: checking.id }, {}, true));
      const line = await screen.findByText("This book is read-only, so details can't be changed.");
      await waitFor(() => expect(stub.scrolled.some((el) => el.contains(line))).toBe(true));
    } finally {
      stub.restore();
    }
    expect(document.activeElement).toBe(notes);
    expect(notes.value).toBe("kept text");
  });

  // Fails if a section loses its group role or accessible name.
  it("keeps every form section as a group with its accessible name", async () => {
    await seedDetails(checking.id, { bank_name: "Harborline Bank", phone: "555-0100", notes: "n" });
    await open({ mode: "edit", accountId: checking.id });
    for (const name of ["General", "Bank details", "Contact", "Notes"]) {
      const group = screen.getByRole("group", { name });
      expect(group.tagName).toBe("FIELDSET");
      expect(group.querySelector(":scope > legend")?.textContent).toBe(name);
    }
  });

  it("takes the legend out of flow and keeps the hidden Notes label from scrolling the dialog", () => {
    const css = readFileSync("src/styles/pages/account-details.css", "utf8");
    const legend = /\.account-details-form__section legend\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(legend).toMatch(/position:\s*absolute/);
    const section = /\.account-details-form__section\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(section).toMatch(/position:\s*relative/);
    const body = /\.account-details-dialog \.ui-dialog__body\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(body).toMatch(/position:\s*relative/);
  });

  // Fails if the polite region keeps an old "Copied" once a failure is shown.
  it("empties the polite status region when a failure is shown", async () => {
    await seedDetails(checking.id, { routing_number: ROUTING });
    const { user } = await open({ mode: "view", accountId: checking.id });
    await user.click(screen.getByRole("button", { name: "Copy routing number" }));
    await waitFor(() =>
      expect(document.querySelector('[aria-live="polite"]')?.textContent).toBe("Copied"),
    );
    writeText.mockRejectedValueOnce(new Error("denied"));
    await user.click(screen.getByRole("button", { name: "Copy routing number" }));
    await expectVisibleFailure("Couldn't copy. Select the number and copy it yourself.");
    expect(document.querySelector('[aria-live="polite"]')?.textContent).toBe("");
  });
});
