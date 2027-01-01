// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  finish,
  getRegister,
  postTransaction,
  setCleared,
  startOrResume,
  type LedgerAccount,
} from "../src/core";
import { AccountChangesContext } from "../src/account-changes";
import { BookReadOnlyContext } from "../src/book-access";
import { AccountsPage } from "../src/pages/AccountsPage";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;
let checking: LedgerAccount;
let card: LedgerAccount;
let groceries: LedgerAccount;
let bank: LedgerAccount;
const onOpenRegister = vi.fn();

async function sys(role: "root_asset" | "root_liability" | "root_expense") {
  const account = await t.repos.ledger.getSystemAccount(role);
  if (account === null) throw new Error(`missing ${role}`);
  return account;
}

beforeEach(async () => {
  window.localStorage.clear();
  onOpenRegister.mockClear();
  t = openTestDb();
  const ledger = t.repos.ledger;
  const rootAsset = await sys("root_asset");
  bank = await ledger.insertAccount({ name: "Bank Group", type: "ASSET", parent_id: rootAsset.id });
  checking = await ledger.insertAccount({
    name: "Checking X",
    type: "ASSET",
    subtype: "bank",
    parent_id: bank.id,
  });
  card = await ledger.insertAccount({
    name: "Card X",
    type: "LIABILITY",
    subtype: "credit_card",
    last4: "4321",
    parent_id: (await sys("root_liability")).id,
  });
  groceries = await ledger.insertAccount({
    name: "Groceries",
    type: "EXPENSE",
    parent_id: (await sys("root_expense")).id,
  });
  // $500.00 into checking via opening balance, then $120.50 of groceries on the card.
  await postTransaction(ledger, {
    date: "2020-01-02",
    splits: [
      { account_id: checking.id, amount_cents: 50000 },
      { account_id: (await ledger.getSystemAccount("opening_balances"))!.id, amount_cents: -50000 },
    ],
  });
  await postTransaction(ledger, {
    date: "2020-01-03",
    splits: [
      { account_id: groceries.id, amount_cents: 12050 },
      { account_id: card.id, amount_cents: -12050 },
    ],
  });
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
  t.close();
});

const COLUMNS_KEY = "finapp.accounts.columns";
const ALL_COLUMNS = ["type", "subtype", "last4", "own", "total", "reconciled"];
type User = ReturnType<typeof userEvent.setup>;

function renderPage(onReconcile?: (accountId: number) => void, readOnly = false) {
  return render(
    <BookReadOnlyContext.Provider value={readOnly}>
      <AccountsPage repos={t.repos} onOpenRegister={onOpenRegister} onReconcile={onReconcile} />
    </BookReadOnlyContext.Provider>,
  );
}

function showAllColumns() {
  window.localStorage.setItem(COLUMNS_KEY, JSON.stringify(ALL_COLUMNS));
}

function dataRows(): HTMLElement[] {
  return within(screen.getByRole("treegrid")).getAllByRole("row").slice(1);
}

function nameOf(row: HTMLElement): string {
  const button = within(row)
    .getAllByRole("button")
    .find((b) => !b.hasAttribute("aria-label"));
  return button?.textContent ?? "";
}

function names(): string[] {
  return dataRows().map(nameOf);
}

async function rowFor(name: string): Promise<HTMLElement> {
  const button = await screen.findByRole("button", { name });
  return button.closest('[role="row"]') as HTMLElement;
}

/** Cell texts of a row in column order (name, then the visible optional columns). */
function cells(row: HTMLElement): string[] {
  return within(row)
    .getAllByRole("gridcell")
    .map((c) => c.textContent ?? "");
}

async function selectRow(user: User, name: string): Promise<HTMLElement> {
  const row = await rowFor(name);
  await user.click(within(row).getAllByRole("gridcell")[1]);
  return row;
}

function toolbarButton(name: string): HTMLButtonElement {
  return within(screen.getByRole("toolbar", { name: "Account actions" })).getByRole("button", {
    name,
  }) as HTMLButtonElement;
}

async function waitForTree() {
  await screen.findByRole("treegrid");
}

describe("AccountsPage treegrid", () => {
  it("treegrid renders the hierarchy with aria levels, expansion state and roll-up totals", async () => {
    showAllColumns();
    renderPage();
    const bankRow = await rowFor("Bank Group");
    expect(screen.getByRole("treegrid")).toBeTruthy();
    expect(bankRow.getAttribute("aria-level")).toBe("2");
    expect(bankRow.getAttribute("aria-expanded")).toBe("true");
    expect((await rowFor("Assets")).getAttribute("aria-level")).toBe("1");
    const checkingRow = await rowFor("Checking X");
    expect(checkingRow.getAttribute("aria-level")).toBe("3");
    expect(checkingRow.hasAttribute("aria-expanded")).toBe(false);

    // type, subtype, last 4, own, total, reconciled
    expect(cells(checkingRow).slice(1, 6)).toEqual(["Asset", "Bank", "", "$500.00", "$500.00"]);
    expect(cells(bankRow).slice(4, 6)).toEqual(["$0.00", "$500.00"]); // parent rolls up its child
    const cardCells = cells(await rowFor("Card X"));
    expect(cardCells.slice(1, 6)).toEqual([
      "Liability",
      "Credit card",
      "4321",
      "$120.50",
      "$120.50",
    ]);
    const liabilitiesRoot = await rowFor("Liabilities");
    expect(cells(liabilitiesRoot)[5]).toBe("$120.50");
  });

  it("treegrid shows muted placeholder rows, Closed badges and a type icon per row", async () => {
    const user = userEvent.setup();
    const oldBank = await newAsset("Old Bank");
    await t.repos.ledger.archiveAccount(oldBank.id);
    renderPage();
    expect((await rowFor("Assets")).className).toContain("accounts-row--muted");
    expect((await rowFor("Checking X")).className).not.toContain("accounts-row--muted");
    expect(screen.queryByRole("button", { name: "Old Bank" })).toBeNull();
    await user.click(screen.getByLabelText("Show closed accounts"));
    const archived = await rowFor("Old Bank");
    expect(within(archived).getByText("Closed")).toBeTruthy();
    expect(archived.querySelector(".accounts-type-icon svg")).not.toBeNull();
  });

  it("treegrid chevron buttons collapse and expand a parent and hide its descendants", async () => {
    const user = userEvent.setup();
    renderPage();
    await rowFor("Checking X");
    await user.click(screen.getByRole("button", { name: "Collapse Bank Group" }));
    expect(names()).not.toContain("Checking X");
    expect((await rowFor("Bank Group")).getAttribute("aria-expanded")).toBe("false");
    await user.click(screen.getByRole("button", { name: "Expand Bank Group" }));
    expect(names()).toContain("Checking X");
  });

  it("treegrid keyboard: Up, Down, Home and End move the selection and keep one tab stop", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForTree();
    const bankRow = await selectRow(user, "Bank Group");
    expect(bankRow.getAttribute("aria-selected")).toBe("true");
    await user.keyboard("{ArrowDown}");
    const checkingRow = await rowFor("Checking X");
    expect(checkingRow.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(checkingRow);
    expect(bankRow.getAttribute("aria-selected")).toBe("false");
    await user.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(bankRow);

    await user.keyboard("{End}");
    const rows = dataRows();
    expect(document.activeElement).toBe(rows[rows.length - 1]);
    await user.keyboard("{Home}");
    expect(document.activeElement).toBe(dataRows()[0]);
    expect(dataRows()[0].getAttribute("aria-selected")).toBe("true");

    const tabStops = dataRows().filter((r) => r.getAttribute("tabindex") === "0");
    expect(tabStops).toHaveLength(1);
    expect(tabStops[0]).toBe(dataRows()[0]);
  });

  it("treegrid keyboard: Left and Right collapse, expand and move between parent and child", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForTree();
    const bankRow = await selectRow(user, "Bank Group");
    await user.keyboard("{ArrowRight}"); // expanded parent: first child
    const checkingRow = await rowFor("Checking X");
    expect(document.activeElement).toBe(checkingRow);
    await user.keyboard("{ArrowLeft}"); // leaf: its parent
    expect(document.activeElement).toBe(bankRow);
    await user.keyboard("{ArrowLeft}"); // expanded parent: collapse
    expect(bankRow.getAttribute("aria-expanded")).toBe("false");
    expect(names()).not.toContain("Checking X");
    await user.keyboard("{ArrowRight}"); // collapsed parent: expand, selection stays
    expect(bankRow.getAttribute("aria-expanded")).toBe("true");
    expect(names()).toContain("Checking X");
    expect(document.activeElement).toBe(bankRow);
  });

  it("treegrid keyboard: Enter and double-click open the register, also for placeholders", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForTree();
    const assets = await selectRow(user, "Assets");
    expect((await t.repos.ledger.getSystemAccount("root_asset"))!.placeholder).toBe(true);
    await user.keyboard("{Enter}");
    expect(onOpenRegister).toHaveBeenLastCalledWith((await sys("root_asset")).id);
    expect(document.activeElement).toBe(assets);

    const checkingRow = await rowFor("Checking X");
    await user.dblClick(within(checkingRow).getAllByRole("gridcell")[1]);
    expect(onOpenRegister).toHaveBeenLastCalledWith(checking.id);
  });

  it("opens the register when an account name is clicked", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Checking X" }));
    expect(onOpenRegister).toHaveBeenCalledWith(checking.id);
  });

  it("defaults As of to today and re-queries balances when it changes", async () => {
    const user = userEvent.setup();
    showAllColumns();
    renderPage();
    const asOf = (await screen.findByLabelText("As of")) as HTMLInputElement;
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    expect(asOf.value).toBe(today);
    expect((screen.getByLabelText("Show closed accounts") as HTMLInputElement).checked).toBe(false);

    await rowFor("Checking X");
    await user.clear(asOf);
    await user.type(asOf, "2020-01-02");
    await waitFor(async () => expect(cells(await rowFor("Card X"))[4]).toBe("$0.00"));
    expect(cells(await rowFor("Checking X"))[4]).toBe("$500.00");
  });

  it("shows a loading indicator, then an error alert when accounts fail to load", async () => {
    vi.spyOn(t.repos.ledger, "listAccounts").mockRejectedValue(new Error("load boom"));
    renderPage();
    expect((await screen.findByRole("alert")).textContent).toContain("load boom");
  });
});

describe("AccountsPage toolbar", () => {
  it("disables actions until a row is selected and explains why in the title", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForTree();
    for (const name of ["Open", "Edit", "Close account"]) {
      expect(toolbarButton(name).disabled).toBe(true);
      expect(toolbarButton(name).title).toMatch(/select an account/i);
    }
    expect(toolbarButton("New").disabled).toBe(false);
    expect(toolbarButton("Opening balance").disabled).toBe(false);
    expect(toolbarButton("Tax lines").disabled).toBe(false);
    expect(screen.getByRole("toolbar", { name: "Account actions" })).toBeTruthy();

    await selectRow(user, "Groceries");
    expect(toolbarButton("Open").disabled).toBe(false);
    expect(toolbarButton("Edit").disabled).toBe(false);
    expect(toolbarButton("Close account").disabled).toBe(false);
    await user.click(toolbarButton("Open"));
    expect(onOpenRegister).toHaveBeenCalledWith(groceries.id);
  });

  it("allows Open but not Edit or Close account on roots and system accounts", async () => {
    const user = userEvent.setup();
    renderPage();
    await selectRow(user, "Assets");
    expect(toolbarButton("Open").disabled).toBe(false);
    expect(toolbarButton("Edit").disabled).toBe(true);
    expect(toolbarButton("Edit").title).toMatch(/cannot be edited/i);
    expect(toolbarButton("Close account").disabled).toBe(true);
    expect(toolbarButton("Close account").title).toMatch(/cannot be closed/i);
    await selectRow(user, "Opening Balances");
    expect(toolbarButton("Edit").disabled).toBe(true);
    expect(toolbarButton("Close account").disabled).toBe(true);
  });

  it("renders the Reconcile action only with the prop and enables it for reconcilable accounts", async () => {
    const user = userEvent.setup();
    const onReconcile = vi.fn();
    renderPage(onReconcile);
    await waitForTree();
    expect(toolbarButton("Reconcile").disabled).toBe(true);
    await selectRow(user, "Groceries");
    expect(toolbarButton("Reconcile").disabled).toBe(true);
    expect(toolbarButton("Reconcile").title).toMatch(/asset and liability/i);
    await selectRow(user, "Assets"); // placeholder root
    expect(toolbarButton("Reconcile").disabled).toBe(true);
    await selectRow(user, "Checking X");
    expect(toolbarButton("Reconcile").disabled).toBe(false);
    await user.click(toolbarButton("Reconcile"));
    expect(onReconcile).toHaveBeenCalledWith(checking.id);
  });

  it("renders no Reconcile action without the prop", async () => {
    renderPage();
    await waitForTree();
    expect(screen.queryByRole("button", { name: "Reconcile" })).toBeNull();
  });
});

describe("AccountsPage column chooser", () => {
  function headers(): string[] {
    return within(screen.getByRole("treegrid"))
      .getAllByRole("columnheader")
      .map((h) => h.textContent ?? "");
  }

  it("shows Name, Type, Total and Reconciled by default", async () => {
    renderPage();
    await waitForTree();
    expect(headers()).toEqual(["Account", "Type", "Total", "Reconciled"]);
  });

  it("toggles columns and persists the choice in localStorage", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForTree();
    await user.click(screen.getByRole("button", { name: "Columns" }));
    const group = screen.getByRole("group", { name: "Visible columns" });
    expect(within(group).queryByLabelText("Account")).toBeNull(); // the name column is fixed
    await user.click(within(group).getByLabelText("Own balance"));
    expect(headers()).toEqual(["Account", "Type", "Own balance", "Total", "Reconciled"]);
    expect(JSON.parse(window.localStorage.getItem(COLUMNS_KEY) ?? "null")).toEqual([
      "type",
      "own",
      "total",
      "reconciled",
    ]);
    cleanup();

    renderPage(); // restored from storage
    await waitForTree();
    expect(headers()).toEqual(["Account", "Type", "Own balance", "Total", "Reconciled"]);
  });

  it("keeps at least one optional column visible", async () => {
    const user = userEvent.setup();
    window.localStorage.setItem(COLUMNS_KEY, JSON.stringify(["type", "total"]));
    renderPage();
    await waitForTree();
    await user.click(screen.getByRole("button", { name: "Columns" }));
    const group = screen.getByRole("group", { name: "Visible columns" });
    await user.click(within(group).getByLabelText("Type"));
    expect(headers()).toEqual(["Account", "Total"]);
    expect((within(group).getByLabelText("Total") as HTMLInputElement).disabled).toBe(true);
    await user.click(within(group).getByLabelText("Total"));
    expect(headers()).toEqual(["Account", "Total"]);
  });

  it("falls back to the defaults for invalid or unreadable stored values", async () => {
    for (const stored of ["not json", JSON.stringify(["bogus"]), JSON.stringify({ a: 1 }), "[]"]) {
      window.localStorage.setItem(COLUMNS_KEY, stored);
      renderPage();
      await waitForTree();
      expect(headers()).toEqual(["Account", "Type", "Total", "Reconciled"]);
      cleanup();
    }
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage denied");
    });
    renderPage();
    await waitForTree();
    expect(headers()).toEqual(["Account", "Type", "Total", "Reconciled"]);
  });

  it("ignores storage errors when saving the choice", async () => {
    const user = userEvent.setup();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    renderPage();
    await waitForTree();
    await user.click(screen.getByRole("button", { name: "Columns" }));
    await user.click(screen.getByLabelText("Last 4"));
    expect(headers()).toContain("Last 4");
  });
});

async function newAsset(name: string, parentId?: number, extra: object = {}) {
  return t.repos.ledger.insertAccount({
    name,
    type: "ASSET",
    parent_id: parentId ?? (await sys("root_asset")).id,
    ...extra,
  });
}

async function openNew(user: User) {
  await user.click(toolbarButton("New"));
  return screen.findByRole("form", { name: "Account form" });
}

async function openEdit(user: User, name: string) {
  await selectRow(user, name);
  await user.click(toolbarButton("Edit"));
  return screen.findByRole("form", { name: "Account form" });
}

describe("AccountsPage account dialogs", () => {
  it("adds an account under a chosen parent", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForTree();
    await openNew(user);
    await user.type(screen.getByLabelText("Name"), "Rainy Day");
    await user.selectOptions(screen.getByLabelText("Parent"), String(bank.id));
    await user.selectOptions(screen.getByLabelText("Subtype"), "savings");
    await user.type(screen.getByLabelText("Last 4 digits"), "9876");
    await user.click(screen.getByRole("button", { name: "Create account" }));

    expect(await screen.findByRole("button", { name: "Rainy Day" })).toBeTruthy();
    expect(screen.queryByRole("form", { name: "Account form" })).toBeNull();
    expect(screen.getByRole("status").textContent).toBe('Added account "Rainy Day".');
    const created = (await t.repos.ledger.listAccounts()).find((a) => a.name === "Rainy Day");
    expect(created).toMatchObject({
      type: "ASSET",
      subtype: "savings",
      last4: "9876",
      parent_id: bank.id,
    });
  });

  it("preselects the selected account as the parent of a new account", async () => {
    const user = userEvent.setup();
    renderPage();
    await selectRow(user, "Bank Group");
    await openNew(user);
    expect((screen.getByLabelText("Parent") as HTMLSelectElement).value).toBe(String(bank.id));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await selectRow(user, "Card X");
    await openNew(user);
    expect((screen.getByLabelText("Parent") as HTMLSelectElement).value).toBe(String(card.id));
  });

  it("offers placeholder folders as parents but never a closed account", async () => {
    const user = userEvent.setup();
    const placeholder = await t.repos.ledger.insertAccount({
      name: "Placeholder Bucket",
      type: "EXPENSE",
      placeholder: true,
      parent_id: (await sys("root_expense")).id,
    });
    const closed = await t.repos.ledger.insertAccount({
      name: "Closed Bucket",
      type: "EXPENSE",
      parent_id: (await sys("root_expense")).id,
    });
    await t.repos.ledger.updateAccount(closed.id, { archived: true });
    renderPage();
    await waitForTree();
    await openNew(user);
    const values = Array.from((screen.getByLabelText("Parent") as HTMLSelectElement).options).map(
      (o) => o.value,
    );
    expect(values).toContain(String(placeholder.id));
    expect(values).not.toContain(String(closed.id));
    expect(values).toContain(String((await sys("root_expense")).id));
    expect(values).toContain(String(groceries.id));
  });

  it("edits an account name", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForTree();
    await openEdit(user, "Groceries");
    const name = screen.getByLabelText("Name");
    await user.clear(name);
    await user.type(name, "Food");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByRole("button", { name: "Food" })).toBeTruthy();
    expect((await t.repos.ledger.getAccount(groceries.id))!.name).toBe("Food");
    expect(screen.getByRole("status").textContent).toBe('Updated account "Food".');
  });

  it("closes an account only after confirmation", async () => {
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(window, "confirm");
    renderPage();
    await selectRow(user, "Groceries");
    await user.click(toolbarButton("Close account"));
    expect((await t.repos.ledger.getAccount(groceries.id))!.archived).toBe(false);
    expect(screen.getByText(/Close Groceries\?/)).toBeTruthy();

    await user.click(
      screen
        .getByRole("dialog", { name: "Close account" })
        .querySelector("button.ui-button--danger")!,
    );
    await waitFor(() => expect(names()).not.toContain("Groceries"));
    expect((await t.repos.ledger.getAccount(groceries.id))!.archived).toBe(true);
    expect(screen.getByRole("status").textContent).toBe('Closed account "Groceries".');
    expect(confirmSpy).not.toHaveBeenCalled();

    await user.click(screen.getByLabelText("Show closed accounts"));
    expect(await screen.findByRole("button", { name: "Groceries" })).toBeTruthy();
  });

  it("cancelling the close confirmation leaves the account active", async () => {
    const user = userEvent.setup();
    renderPage();
    await selectRow(user, "Groceries");
    await user.click(toolbarButton("Close account"));
    await user.click(screen.getByRole("button", { name: "Keep open" }));
    expect((await t.repos.ledger.getAccount(groceries.id))!.archived).toBe(false);
    expect(names()).toContain("Groceries");
    expect(screen.queryByText(/Close Groceries\?/)).toBeNull();
  });

  it("rejects invalid account input inline and writes nothing", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForTree();
    const before = (await t.repos.ledger.listAccounts()).length;
    const batchesBefore = t.calls.filter((c) => c.kind === "batch").length;

    await openNew(user);
    await user.selectOptions(screen.getByLabelText("Parent"), String(bank.id));
    await user.click(screen.getByRole("button", { name: "Create account" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/name is required/i);

    await user.type(screen.getByLabelText("Name"), "Oops");
    await user.type(screen.getByLabelText("Last 4 digits"), "12a4");
    await user.click(screen.getByRole("button", { name: "Create account" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/four digits/i));

    await user.clear(screen.getByLabelText("Last 4 digits"));
    await user.selectOptions(screen.getByLabelText("Parent"), "");
    await user.click(screen.getByRole("button", { name: "Create account" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/parent/i));

    expect((await t.repos.ledger.listAccounts()).length).toBe(before);
    expect(t.calls.filter((c) => c.kind === "batch").length).toBe(batchesBefore);
  });

  it("offers Subtype for an ASSET parent but not EXPENSE or INCOME parents", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForTree();
    await openNew(user);
    const parent = screen.getByLabelText("Parent");
    await user.selectOptions(parent, String(bank.id));
    expect(screen.queryByLabelText("Subtype")).not.toBeNull();
    await user.selectOptions(parent, String((await sys("root_expense")).id));
    expect(screen.queryByLabelText("Subtype")).toBeNull();
    const incomeRoot = (await t.repos.ledger.getSystemAccount("root_income"))!;
    await user.selectOptions(parent, String(incomeRoot.id));
    expect(screen.queryByLabelText("Subtype")).toBeNull();
  });

  it("edit form lists only same-type parents, never the account or its descendants", async () => {
    const user = userEvent.setup();
    await newAsset("Other Bank");
    renderPage();
    await waitForTree();
    await openEdit(user, "Bank Group");
    const labels = Array.from((screen.getByLabelText("Parent") as HTMLSelectElement).options).map(
      (o) => o.textContent ?? "",
    );
    expect(labels.some((l) => l.includes("Other Bank"))).toBe(true);
    expect(labels.some((l) => l.startsWith("Assets"))).toBe(true);
    for (const forbidden of [
      "Card X",
      "Groceries",
      "Liabilities",
      "Expenses",
      "Income",
      "Equity",
    ]) {
      expect(labels.some((l) => l.includes(forbidden))).toBe(false);
    }
    expect(labels.some((l) => l.includes("Bank Group"))).toBe(false); // itself
    expect(labels.some((l) => l.includes("Checking X"))).toBe(false); // descendant
  });

  it("keeps a placeholder or archived current parent selected in the edit form", async () => {
    const user = userEvent.setup();
    const hold = await newAsset("Hold", undefined, { placeholder: true });
    await newAsset("Kid", hold.id);
    const old = await newAsset("Old Parent");
    await newAsset("Kid Two", old.id);
    await t.repos.ledger.archiveAccount(old.id);
    renderPage();
    await waitForTree();
    await user.click(screen.getByLabelText("Show closed accounts"));
    for (const [account, parent] of [
      ["Kid", hold],
      ["Kid Two", old],
    ] as const) {
      await openEdit(user, account);
      const select = screen.getByLabelText("Parent") as HTMLSelectElement;
      expect(select.value).toBe(String(parent.id));
      expect(select.selectedOptions[0].textContent).toMatch(/\(current\)$/);
      await user.click(screen.getByRole("button", { name: "Cancel" }));
    }
  });

  it("keeps the subtype when the parent changes in the edit form", async () => {
    const user = userEvent.setup();
    const other = await newAsset("Other Bank");
    renderPage();
    await waitForTree();
    await openEdit(user, "Checking X");
    expect((screen.getByLabelText("Subtype") as HTMLSelectElement).value).toBe("bank");
    await user.selectOptions(screen.getByLabelText("Parent"), String(other.id));
    expect((screen.getByLabelText("Subtype") as HTMLSelectElement).value).toBe("bank");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(async () => {
      const saved = await t.repos.ledger.getAccount(checking.id);
      expect(saved).toMatchObject({ parent_id: other.id, subtype: "bank" });
    });
  });
});

describe("AccountsPage details dialog", () => {
  it("Details sits between Open and Edit and explains why it is disabled", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForTree();
    const labels = within(screen.getByRole("toolbar", { name: "Account actions" }))
      .getAllByRole("button")
      .map((b) => b.textContent);
    expect(labels.indexOf("Details")).toBe(labels.indexOf("Open") + 1);
    expect(labels.indexOf("Edit")).toBe(labels.indexOf("Details") + 1);
    expect(toolbarButton("Details").disabled).toBe(true);
    expect(toolbarButton("Details").title).toBe("Select an account first.");
    await selectRow(user, "Assets");
    expect(toolbarButton("Details").disabled).toBe(true);
    expect(toolbarButton("Details").title).toBe("Root and system accounts have no details.");
    await selectRow(user, "Opening Balances");
    expect(toolbarButton("Details").disabled).toBe(true);
    await selectRow(user, "Groceries");
    expect(toolbarButton("Details").disabled).toBe(false);
  });

  it("Details opens view mode, Edit opens edit mode and New opens add mode", async () => {
    const user = userEvent.setup();
    renderPage();
    await selectRow(user, "Groceries");
    await user.click(toolbarButton("Details"));
    expect(await screen.findByRole("heading", { name: "Account details" })).toBeTruthy();
    expect(screen.queryByRole("form", { name: "Account form" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("heading", { name: "Account details" })).toBeNull();

    await user.click(toolbarButton("Edit"));
    await screen.findByRole("form", { name: "Account form" });
    expect(screen.getByRole("heading", { name: "Edit account" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    await user.click(toolbarButton("New"));
    await screen.findByRole("form", { name: "Account form" });
    expect(screen.getByRole("heading", { name: "New account" })).toBeTruthy();
  });

  it("Edit from the details dialog saves, closes and reports the update", async () => {
    const user = userEvent.setup();
    renderPage();
    await selectRow(user, "Groceries");
    await user.click(toolbarButton("Details"));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Edit" }));
    const name = await screen.findByLabelText("Name");
    await user.clear(name);
    await user.type(name, "Food Stuff");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByRole("button", { name: "Food Stuff" })).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("status").textContent).toBe('Updated account "Food Stuff".');
  });

  it("selects a newly created account and closes the dialog", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForTree();
    await openNew(user);
    await user.type(screen.getByLabelText("Name"), "Rainy Day");
    await user.selectOptions(screen.getByLabelText("Parent"), String(bank.id));
    await user.click(screen.getByRole("button", { name: "Create account" }));
    const row = await rowFor("Rainy Day");
    await waitFor(() => expect(row.getAttribute("aria-selected")).toBe("true"));
    expect(screen.queryByRole("form", { name: "Account form" })).toBeNull();
  });

  it("read-only book: Edit, New, Close account, Opening balance and Reconcile are disabled with a reason, Details still opens", async () => {
    const user = userEvent.setup();
    renderPage(vi.fn(), true);
    await selectRow(user, "Groceries");
    for (const name of ["Edit", "New", "Close account", "Opening balance", "Reconcile"]) {
      expect(toolbarButton(name).disabled).toBe(true);
      expect(toolbarButton(name).title).toBe("This book is read-only.");
    }
    expect(toolbarButton("Details").disabled).toBe(false);
    expect(toolbarButton("Open").disabled).toBe(false);
    expect(toolbarButton("Open").title).not.toBe("This book is read-only.");
    await user.click(toolbarButton("Details"));
    expect(await screen.findByRole("heading", { name: "Account details" })).toBeTruthy();
  });
});

async function openOpening(user: User) {
  await user.click(toolbarButton("Opening balance"));
  return screen.getByRole("form", { name: "Opening balance form" });
}

async function setOpening(user: User, accountId: number, amount: string) {
  await openOpening(user);
  await user.selectOptions(screen.getByLabelText("Opening balance account"), String(accountId));
  await user.type(screen.getByLabelText("Opening balance amount"), amount);
  await user.click(screen.getByRole("button", { name: "Set opening balance" }));
}

async function ownTotal(name: string): Promise<string> {
  return cells(await rowFor(name))[4];
}

describe("AccountsPage opening balance", () => {
  beforeEach(showAllColumns);

  it("sets an opening balance (date defaults to today) and updates the tree", async () => {
    const user = userEvent.setup();
    renderPage();
    await rowFor("Card X");
    await openOpening(user);
    const now = new Date();
    expect((screen.getByLabelText("Opening balance date") as HTMLInputElement).value).toBe(
      `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`,
    );
    await user.selectOptions(screen.getByLabelText("Opening balance account"), String(card.id));
    await user.type(screen.getByLabelText("Opening balance amount"), "$1,000.05");
    await user.click(screen.getByRole("button", { name: "Set opening balance" }));
    // owed 120.50 + 1000.05 opening balance owed, formatted with a thousands separator
    await waitFor(async () => expect(await ownTotal("Card X")).toBe("$1,120.55"));
    expect(screen.queryByRole("form", { name: "Opening balance form" })).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("Opening balance set to $1,000.05.");
  });

  it("preselects the selected account in the opening balance dialog", async () => {
    const user = userEvent.setup();
    renderPage();
    await selectRow(user, "Checking X");
    await openOpening(user);
    expect((screen.getByLabelText("Opening balance account") as HTMLSelectElement).value).toBe(
      String(checking.id),
    );
  });

  it("rejects invalid opening balance input inline and writes nothing", async () => {
    const user = userEvent.setup();
    renderPage();
    await rowFor("Card X");
    const batches = t.calls.filter((c) => c.kind === "batch").length;
    await openOpening(user);
    await user.click(screen.getByRole("button", { name: "Set opening balance" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/choose an account/i);
    await user.selectOptions(screen.getByLabelText("Opening balance account"), String(checking.id));
    await user.type(screen.getByLabelText("Opening balance amount"), "12.345x");
    await user.click(screen.getByRole("button", { name: "Set opening balance" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/dollar amount/i));
    expect(t.calls.filter((c) => c.kind === "batch").length).toBe(batches);
    expect(await ownTotal("Checking X")).toBe("$500.00");
  });

  it("rejects three decimals inline and writes nothing", async () => {
    const user = userEvent.setup();
    const target = await newAsset("Blank One");
    renderPage();
    await rowFor("Blank One");
    const batches = t.calls.filter((c) => c.kind === "batch").length;
    await setOpening(user, target.id, "12.345");
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/dollar amount/i));
    expect(t.calls.filter((c) => c.kind === "batch").length).toBe(batches);
    expect(await ownTotal("Blank One")).toBe("$0.00");
  });

  it("keeps the minus sign: -250.00 shows -$250.00", async () => {
    const user = userEvent.setup();
    const target = await newAsset("Blank Two");
    renderPage();
    await rowFor("Blank Two");
    await setOpening(user, target.id, "-250.00");
    await waitFor(async () => expect(await ownTotal("Blank Two")).toBe("-$250.00"));
    const negative = within(await rowFor("Blank Two")).getAllByText("-$250.00")[0];
    expect(negative.className).toContain("ui-money--negative");
  });

  it("clears an opening balance when 0 is entered", async () => {
    const user = userEvent.setup();
    const target = await newAsset("Blank Three");
    renderPage();
    await rowFor("Blank Three");
    await setOpening(user, target.id, "75.00");
    await waitFor(async () => expect(await ownTotal("Blank Three")).toBe("$75.00"));
    await setOpening(user, target.id, "0");
    await waitFor(async () => expect(await ownTotal("Blank Three")).toBe("$0.00"));
    expect(screen.getByRole("status").textContent).toBe("Opening balance cleared.");
  });

  it("shows core validation errors inline without a stack trace", async () => {
    const user = userEvent.setup();
    renderPage();
    await rowFor("Card X");
    await openOpening(user);
    await user.selectOptions(screen.getByLabelText("Opening balance account"), String(checking.id));
    const date = screen.getByLabelText("Opening balance date");
    await user.clear(date);
    await user.type(date, "2021-02-30").catch(() => undefined);
    await user.type(screen.getByLabelText("Opening balance amount"), "5");
    await user.click(screen.getByRole("button", { name: "Set opening balance" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/date/i);
    expect(alert.textContent).not.toMatch(/\bat\b.*\.(ts|tsx):\d+/);
  });
});

describe("AccountsPage local-date defaults", () => {
  const originalTz = process.env.TZ;
  beforeEach(() => {
    process.env.TZ = "America/New_York";
    vi.useFakeTimers({ toFake: ["Date"] });
    // 22:30 on 14 March local (EDT) is already 15 March in UTC.
    vi.setSystemTime(new Date("2026-03-15T02:30:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  it("uses the local date, not the UTC date, for As of and Opening balance date", async () => {
    const user = userEvent.setup();
    const now = new Date();
    expect(now.toISOString().slice(0, 10)).toBe("2026-03-15");
    expect(now.getDate()).toBe(14); // precondition: local and UTC dates differ
    renderPage();
    expect(((await screen.findByLabelText("As of")) as HTMLInputElement).value).toBe("2026-03-14");
    await waitForTree();
    await user.click(toolbarButton("Opening balance"));
    expect((screen.getByLabelText("Opening balance date") as HTMLInputElement).value).toBe(
      "2026-03-14",
    );
  });
});

describe("AccountsPage reconcile info", () => {
  it("shows the reconciled amount with the last reconciled date, blank for non-reconcilable accounts", async () => {
    const rows = await getRegister(t.repos.ledger, checking.id, {});
    await setCleared(t.repos.ledger, checking.id, rows[0].transaction_id, true);
    await startOrResume(t.repos.ledger, checking.id, "2020-02-01", 50000);
    await finish(t.repos.ledger, checking.id);

    renderPage();
    const reconciledCell = async (name: string) => {
      const row = await rowFor(name);
      const all = within(row).getAllByRole("gridcell");
      return all[all.length - 1];
    };
    const checkingCell = await reconciledCell("Checking X");
    expect(checkingCell.textContent).toBe("$500.00");
    expect(checkingCell.title).toBe("Last reconciled 2020-02-01");
    const cardCell = await reconciledCell("Card X");
    expect(cardCell.textContent).toBe("$0.00");
    expect(cardCell.title).toBe("Never reconciled");
    expect((await reconciledCell("Groceries")).textContent).toBe("");
    expect((await reconciledCell("Assets")).textContent).toBe("");
  });
});

describe("AccountsPage views", () => {
  let savings: LedgerAccount;
  let food: LedgerAccount;

  beforeEach(async () => {
    const ledger = t.repos.ledger;
    const rootAsset = await sys("root_asset");
    savings = await ledger.insertAccount({
      name: "Savings X",
      type: "ASSET",
      subtype: "savings",
      parent_id: rootAsset.id,
    });
    const oldBank = await ledger.insertAccount({
      name: "Old Bank",
      type: "ASSET",
      subtype: "bank",
      parent_id: rootAsset.id,
    });
    await ledger.archiveAccount(oldBank.id);
    const loan = await ledger.insertAccount({
      name: "Car Loan",
      type: "LIABILITY",
      subtype: "loan",
      parent_id: (await sys("root_liability")).id,
    });
    const rootExpense = await sys("root_expense");
    food = await ledger.insertAccount({ name: "Food", type: "EXPENSE", parent_id: rootExpense.id });
    await ledger.insertAccount({ name: "Dining", type: "EXPENSE", parent_id: food.id });
    await ledger.insertAccount({ name: "Coffee", type: "EXPENSE", parent_id: food.id });
    const rootIncome = (await ledger.listAccounts()).find(
      (a) => a.type === "INCOME" && a.parent_id === null,
    );
    await ledger.insertAccount({ name: "Salary", type: "INCOME", parent_id: rootIncome!.id });
    // Savings $200.00 and a $1000.00 loan, both from the opening-balance account.
    const opening = (await ledger.getSystemAccount("opening_balances"))!;
    await postTransaction(ledger, {
      date: "2020-01-04",
      splits: [
        { account_id: savings.id, amount_cents: 20000 },
        { account_id: opening.id, amount_cents: -20000 },
      ],
    });
    await postTransaction(ledger, {
      date: "2020-01-05",
      splits: [
        { account_id: opening.id, amount_cents: 100000 },
        { account_id: loan.id, amount_cents: -100000 },
      ],
    });
  });

  async function selectView(user: User, value: string) {
    await user.selectOptions(await screen.findByLabelText("Account view"), value);
  }

  async function saveAs(user: User, name: string) {
    await user.click(screen.getByRole("button", { name: "Save as new view" }));
    const form = screen.getByRole("form", { name: "Save view form" });
    await user.clear(within(form).getByLabelText("View name"));
    await user.type(within(form).getByLabelText("View name"), name);
    await user.click(within(form).getByRole("button", { name: "Save" }));
  }

  it("starts on All accounts with nothing filtered and archived hidden", async () => {
    renderPage();
    await screen.findByRole("button", { name: "Checking X" });
    expect((screen.getByLabelText("Account view") as HTMLSelectElement).value).toBe("preset:all");
    expect(names()).not.toContain("Old Bank");
    expect(screen.queryByLabelText("View modified")).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete view" })).toBeNull();
  });

  it("Bank & cash shows only the active bank accounts with context ancestors and an Assets total in the status bar", async () => {
    const user = userEvent.setup();
    renderPage();
    await selectView(user, "preset:bank-cash");
    await waitFor(() => expect(names()).not.toContain("Card X"));
    expect(names()).toContain("Checking X");
    expect(names()).toContain("Savings X");
    expect(names()).not.toContain("Old Bank");
    expect((await rowFor("Bank Group")).className).toContain("accounts-row--context");
    const totals = screen.getByRole("group", { name: "View totals" });
    expect(within(totals).getByText("Assets").nextElementSibling?.textContent).toBe("$700.00");
    expect(within(totals).queryByText("Liabilities")).toBeNull();
    expect(within(totals).getByText("Net").nextElementSibling?.textContent).toBe("$700.00");
    await waitFor(async () =>
      expect((await t.repos.accountViews.getState()).ref).toEqual({
        kind: "preset",
        id: "bank-cash",
      }),
    );
  });

  it("narrows rows with search, pick-accounts and hide-zero", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("button", { name: "Checking X" });
    await user.type(screen.getByLabelText("Search accounts"), "sAvIngs");
    await waitFor(() => expect(names()).not.toContain("Checking X"));
    expect(names()).toContain("Savings X");
    expect(screen.getByLabelText("View modified")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    await waitFor(() => expect(names()).toContain("Checking X"));

    await pickAccount(user, "Expenses:Food");
    await waitFor(() => expect(names()).not.toContain("Checking X"));
    expect(names()).toEqual(expect.arrayContaining(["Food", "Dining", "Coffee"]));
    await user.click(screen.getByRole("button", { name: "Clear filters" }));

    await user.click(screen.getByLabelText("Hide zero balances"));
    await waitFor(() => expect(names()).not.toContain("Coffee"));
    expect(names()).toContain("Checking X");
  });

  async function openPicker(user: User): Promise<HTMLElement> {
    const input = screen.getByRole("combobox", { name: "Pick accounts" });
    await user.click(input);
    return screen.getByRole("listbox", { name: "Pick accounts options" });
  }

  async function pickAccount(user: User, path: string) {
    const list = await openPicker(user);
    await user.click(within(list).getByRole("option", { name: path }));
  }

  function optionNames(list: HTMLElement): string[] {
    return within(list)
      .queryAllByRole("option")
      .map((o) => o.textContent ?? "");
  }

  it("lists archived accounts in the picker only when Show closed accounts is on", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("button", { name: "Checking X" });
    const list = await openPicker(user);
    expect(optionNames(list)).not.toContain("Assets:Old Bank");
    await user.click(screen.getByLabelText("Show closed accounts"));
    expect(await screen.findByRole("button", { name: "Old Bank" })).toBeTruthy();
    expect(optionNames(await openPicker(user))).toContain("Assets:Old Bank");
    expect(
      within(screen.getByRole("group", { name: "Account filters" })).getByLabelText(
        "Show closed accounts",
      ),
    ).toBeTruthy();
  });

  it("filter bar groups Types, Subtypes and Options in labelled fieldsets", async () => {
    renderPage();
    await screen.findByRole("button", { name: "Checking X" });
    const group = screen.getByRole("group", { name: "Account filters" });
    const fieldsets = Array.from(group.querySelectorAll("fieldset"));
    expect(fieldsets.map((f) => f.querySelector("legend")?.textContent)).toEqual([
      "Types",
      "Subtypes",
      "Options",
    ]);
    expect(within(fieldsets[2] as HTMLElement).getByLabelText("Hide zero balances")).toBeTruthy();
    expect(within(fieldsets[2] as HTMLElement).getByLabelText("Show closed accounts")).toBeTruthy();
  });

  it("offers only accounts passing the subtype, search and archived filters", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("button", { name: "Checking X" });
    const group = screen.getByRole("group", { name: "Account filters" });
    await user.click(within(group).getByLabelText("Bank"));
    await user.click(within(group).getByLabelText("Savings"));
    let list = await openPicker(user);
    expect(optionNames(list).sort()).toEqual(["Assets:Bank Group:Checking X", "Assets:Savings X"]);
    await user.type(screen.getByLabelText("Search accounts"), "sav");
    list = await openPicker(user);
    expect(optionNames(list)).toEqual(["Assets:Savings X"]);
    await user.clear(screen.getByLabelText("Search accounts"));
    await user.click(within(group).getByLabelText("Show closed accounts"));
    list = await openPicker(user);
    expect(optionNames(list)).toContain("Assets:Old Bank");
  });

  it("narrows picker options by Type checkboxes and by Hide zero balances", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("button", { name: "Checking X" });
    const group = screen.getByRole("group", { name: "Account filters" });
    await user.click(within(group).getByLabelText("Expense"));
    let list = await openPicker(user);
    const expenseOptions = optionNames(list);
    expect(expenseOptions).toContain("Expenses:Food");
    expect(expenseOptions.every((n) => n.startsWith("Expenses:"))).toBe(true);
    await user.click(within(group).getByLabelText("Expense"));
    list = await openPicker(user);
    expect(optionNames(list)).toContain("Expenses:Food:Coffee");
    await user.click(within(group).getByLabelText("Hide zero balances"));
    list = await openPicker(user);
    expect(optionNames(list)).not.toContain("Expenses:Food:Coffee");
    expect(optionNames(list)).toContain("Assets:Bank Group:Checking X");
  });

  it("shows the empty text when no account passes the filters", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("button", { name: "Checking X" });
    await user.type(screen.getByLabelText("Search accounts"), "zzz-no-match");
    await openPicker(user);
    expect(screen.getByText("No accounts match the current filters")).toBeTruthy();
  });

  it("picking accounts filters the tree, saves into a view and restores; Clear filters empties the chips", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("button", { name: "Checking X" });
    await pickAccount(user, "Expenses:Food");
    await waitFor(() => expect(names()).not.toContain("Checking X"));
    expect(screen.getByRole("button", { name: "Remove Expenses:Food" })).toBeTruthy();
    expect(screen.getByLabelText("View modified")).toBeTruthy();
    await saveAs(user, "Food only");
    await waitFor(async () =>
      expect((await t.repos.accountViews.list())[0]?.criteria.accountIds).toEqual([food.id]),
    );
    await selectView(user, "preset:all");
    await waitFor(() => expect(names()).toContain("Checking X"));
    expect(screen.queryByRole("button", { name: "Remove Expenses:Food" })).toBeNull();
    await selectView(user, "saved:" + (await t.repos.accountViews.list())[0].id);
    await waitFor(() => expect(names()).not.toContain("Checking X"));
    expect(screen.getByRole("button", { name: "Remove Expenses:Food" })).toBeTruthy();
    expect(screen.queryByLabelText("View modified")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    await waitFor(() => expect(names()).toContain("Checking X"));
    expect(screen.queryByRole("button", { name: /^Remove / })).toBeNull();
  });

  it("keeps a selected account as a chip after a filter hides it from the picker", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("button", { name: "Checking X" });
    await pickAccount(user, "Expenses:Food");
    expect(optionNames(await openPicker(user))).toContain("Assets:Bank Group:Checking X");
    await user.type(screen.getByLabelText("Search accounts"), "zzz-no-match");
    expect(screen.getByRole("button", { name: "Remove Expenses:Food" })).toBeTruthy();
  });

  it("returning to Tree resets the direction so a preset is not shown as modified", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("button", { name: "Checking X" });
    await selectView(user, "preset:bank-cash");
    await user.selectOptions(screen.getByLabelText("Sort accounts"), "balance");
    await user.click(screen.getByLabelText("Sort direction"));
    await user.selectOptions(screen.getByLabelText("Sort accounts"), "tree");
    await waitFor(() => expect(names()).toContain("Checking X"));
    expect(screen.queryByLabelText("View modified")).toBeNull();
    expect((await t.repos.accountViews.getState()).sort).toEqual({ key: "tree", direction: "asc" });
  });

  it("sorts by balance desc keeping the hierarchy, and Tree restores the natural order", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("button", { name: "Checking X" });
    expect((screen.getByLabelText("Sort direction") as HTMLButtonElement).disabled).toBe(true);
    await selectView(user, "preset:bank-cash");
    await user.selectOptions(screen.getByLabelText("Sort accounts"), "balance");
    expect(await screen.findByLabelText("View modified")).toBeTruthy();
    await user.click(screen.getByLabelText("Sort direction"));
    await waitFor(() =>
      expect(names()).toEqual(["Assets", "Bank Group", "Checking X", "Savings X"]),
    );
    expect((await rowFor("Checking X")).getAttribute("aria-level")).toBe("3");
    expect(screen.getByRole("button", { name: "Collapse Bank Group" })).toBeTruthy();
    expect((await t.repos.accountViews.getState()).sort).toEqual({
      key: "balance",
      direction: "desc",
    });

    await user.selectOptions(screen.getByLabelText("Sort accounts"), "tree");
    await waitFor(() => expect(names()).toContain("Checking X"));
    expect((await rowFor("Checking X")).getAttribute("aria-level")).toBe("3");
    expect(screen.getByRole("button", { name: "Collapse Bank Group" })).toBeTruthy();
  });

  it("applies a view and sort without an error banner when persisting the state fails (read-only book)", async () => {
    const user = userEvent.setup();
    const spy = vi
      .spyOn(t.repos.accountViews, "setState")
      .mockRejectedValue(new Error("the book is open read-only"));
    renderPage();
    await screen.findByRole("button", { name: "Checking X" });
    await selectView(user, "preset:bank-cash");
    await user.selectOptions(screen.getByLabelText("Sort accounts"), "balance");
    await waitFor(() =>
      expect(names()).toEqual(["Assets", "Savings X", "Bank Group", "Checking X"]),
    );
    expect(spy).toHaveBeenCalled();
    expect(screen.queryByText(/read-only/)).toBeNull();
  });

  it("saves, rejects duplicates, renames and deletes a view through dialogs", async () => {
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(window, "confirm");
    const promptSpy = vi.spyOn(window, "prompt");
    renderPage();
    await selectView(user, "preset:bank-cash");
    await saveAs(user, "My banks");
    const select = (await screen.findByLabelText("Account view")) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toMatch(/^saved:/));
    const savedGroup = select.querySelector('optgroup[label="Saved views"]') as HTMLElement;
    expect(within(savedGroup).getByText("My banks")).toBeTruthy();
    expect(screen.queryByLabelText("View modified")).toBeNull();
    expect((screen.getByRole("button", { name: "Save view" }) as HTMLButtonElement).disabled).toBe(
      true,
    );

    await saveAs(user, "my BANKS");
    const dupForm = screen.getByRole("form", { name: "Save view form" });
    expect((await within(dupForm).findByRole("alert")).textContent).toContain("already exists");
    await user.click(within(dupForm).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("form", { name: "Save view form" })).toBeNull();

    // Modify then Save view updates the stored view.
    await user.click(screen.getByLabelText("Hide zero balances"));
    expect(await screen.findByLabelText("View modified")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Save view" }));
    await waitFor(() => expect(screen.queryByLabelText("View modified")).toBeNull());
    expect((await t.repos.accountViews.list())[0].criteria.hideZero).toBe(true);

    await user.click(screen.getByRole("button", { name: "Rename view" }));
    const rename = screen.getByRole("form", { name: "Rename view form" });
    await user.clear(within(rename).getByLabelText("View name"));
    await user.type(within(rename).getByLabelText("View name"), "Cash pile");
    await user.click(within(rename).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(within(select).getByText("Cash pile")).toBeTruthy());
    expect((await t.repos.accountViews.list()).map((v) => v.name)).toEqual(["Cash pile"]);

    await user.click(screen.getByRole("button", { name: "Delete view" }));
    expect(screen.getByText("Delete view Cash pile?")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Keep" }));
    expect(screen.queryByText("Delete view Cash pile?")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Delete view" }));
    await user.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(select.value).toBe("preset:all"));
    expect(await t.repos.accountViews.list()).toEqual([]);
    expect(select.querySelector('optgroup[label="Saved views"]')).toBeNull();
    expect((await t.repos.accountViews.getState()).ref).toEqual({ kind: "preset", id: "all" });
    await waitFor(() => expect(names()).toContain("Card X"));
    expect(screen.queryByLabelText("View modified")).toBeNull();
    await waitFor(async () =>
      expect(
        await t.db.select("SELECT view_ref FROM account_view_state WHERE scope = 'accounts_page'"),
      ).toEqual([{ view_ref: "preset:all" }]),
    );
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(promptSpy).not.toHaveBeenCalled();
  });

  it("remembers the sort per view and restores it when switching back", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("button", { name: "Checking X" });
    const sortSelect = () => screen.getByLabelText("Sort accounts") as HTMLSelectElement;
    await selectView(user, "preset:bank-cash");
    await user.selectOptions(sortSelect(), "balance");
    await selectView(user, "preset:all");
    expect(sortSelect().value).toBe("tree"); // no remembered sort: the view definition's
    await user.selectOptions(sortSelect(), "name");
    await selectView(user, "preset:bank-cash");
    expect(sortSelect().value).toBe("balance");
    await selectView(user, "preset:all");
    expect(sortSelect().value).toBe("name");
    await waitFor(async () =>
      expect((await t.repos.accountViews.getState()).viewSorts).toEqual({
        "preset:bank-cash": { key: "balance", direction: "asc" },
        "preset:all": { key: "name", direction: "asc" },
      }),
    );
  });

  it("restores the last view and sort after unmount and re-render", async () => {
    const user = userEvent.setup();
    const first = renderPage();
    await selectView(user, "preset:bank-cash");
    await saveAs(user, "My banks");
    await waitFor(() =>
      expect((screen.getByLabelText("Account view") as HTMLSelectElement).value).toMatch(/^saved:/),
    );
    await user.selectOptions(screen.getByLabelText("Sort accounts"), "name");
    await waitFor(async () =>
      expect((await t.repos.accountViews.getState()).sort.key).toBe("name"),
    );
    first.unmount();

    renderPage();
    const select = (await screen.findByLabelText("Account view")) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toMatch(/^saved:/));
    expect((screen.getByLabelText("Sort accounts") as HTMLSelectElement).value).toBe("name");
    await waitFor(() => expect(names()).not.toContain("Card X"));
    expect(names()).toContain("Checking X");
  });

  it("shows a Net item for a bank+card view but not when an expense is included", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("button", { name: "Checking X" });
    await user.click(screen.getByLabelText("Asset"));
    await user.click(screen.getByLabelText("Liability"));
    await user.click(screen.getByLabelText("Bank"));
    await user.click(screen.getByLabelText("Credit card"));
    await waitFor(() => expect(names()).not.toContain("Savings X"));
    const totals = screen.getByRole("group", { name: "View totals" });
    // Checking $500.00 (bank) minus card $120.50.
    expect(within(totals).getByText("Net").nextElementSibling?.textContent).toBe("$379.50");

    await user.click(screen.getByLabelText("Expense"));
    await user.click(screen.getByLabelText("No subtype"));
    await waitFor(() => expect(names()).toContain("Groceries"));
    expect(
      within(screen.getByRole("group", { name: "View totals" })).queryByText("Net"),
    ).toBeNull();
  });

  it("shows an empty state with a Clear filters action when nothing matches", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("button", { name: "Checking X" });
    await user.type(screen.getByLabelText("Search accounts"), "zzz-no-such");
    expect(await screen.findByText("No accounts match this view.")).toBeTruthy();
    expect(screen.queryByRole("treegrid")).toBeNull();
    const buttons = screen.getAllByRole("button", { name: "Clear filters" });
    await user.click(buttons[buttons.length - 1]);
    expect(await screen.findByRole("treegrid")).toBeTruthy();
    expect((screen.getByLabelText("Search accounts") as HTMLInputElement).value).toBe("");
  });

  it("still lists accounts with preset All when a saved view row is corrupt", async () => {
    await t.db.execute(
      "INSERT INTO account_views (name, criteria_json, sort_json) VALUES (?, ?, ?)",
      ["Broken", "{not json", "{}"],
    );
    renderPage();
    expect(await screen.findByRole("button", { name: "Checking X" })).toBeTruthy();
    expect((await screen.findByRole("alert")).textContent).toContain("Broken");
    const select = screen.getByLabelText("Account view") as HTMLSelectElement;
    expect(select.value).toBe("preset:all");
    expect(select.querySelector('optgroup[label="Saved views"]')).toBeNull();
    expect((screen.getByLabelText("Sort accounts") as HTMLSelectElement).value).toBe("tree");
  });
});

describe("AccountsPage tax lines", () => {
  let taxIds: Map<string, number>;

  beforeEach(async () => {
    const lines = await t.repos.taxLines.list();
    taxIds = new Map(lines.map((l) => [l.code, l.id]));
  });

  it("lists the 30 seeded tax lines grouped by form with the line — label text", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForTree();
    await openNew(user);
    const select = screen.getByLabelText("Tax line") as HTMLSelectElement;
    await waitFor(() => expect(select.disabled).toBe(false));
    expect(select.value).toBe("");
    expect(select.options[0].textContent).toBe("None");
    expect(select.querySelectorAll("option[value]:not([value=''])")).toHaveLength(30);
    const groups = Array.from(select.querySelectorAll("optgroup"), (g) => g.label);
    expect(groups).toEqual([
      "Schedule A",
      "Schedule C",
      "Form W-2",
      "Form 1099-INT",
      "Form 1099-DIV",
      "Form 1099-NEC/MISC",
      "Form 8889",
    ]);
    const schA = select.querySelector("optgroup[label='Schedule A']") as HTMLElement;
    expect(within(schA).getAllByRole("option")).toHaveLength(7);
    expect(
      within(schA).getByRole("option", { name: "8a — Home mortgage interest (Form 1098)" }),
    ).toBeTruthy();
    expect(within(select).getByRole("option", { name: "Wages and salaries" })).toBeTruthy();
  });

  it("sets a tax line when adding an account and shows the tag", async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForTree();
    await openNew(user);
    await user.type(screen.getByLabelText("Name"), "Mortgage Interest");
    await user.selectOptions(
      screen.getByLabelText("Parent"),
      String((await sys("root_expense")).id),
    );
    const taxSelect = screen.getByLabelText("Tax line") as HTMLSelectElement;
    await waitFor(() => expect(taxSelect.disabled).toBe(false));
    await user.selectOptions(taxSelect, String(taxIds.get("SCH_A_MORTGAGE_INTEREST")));
    await user.click(screen.getByRole("button", { name: "Create account" }));

    const created = (await t.repos.ledger.listAccounts()).find(
      (a) => a.name === "Mortgage Interest",
    )!;
    const tag = await screen.findByTestId(`tax-tag-${created.id}`);
    expect(tag.textContent).toBe("Sch A 8a");
    expect(await t.repos.taxLines.getAccountTaxLine(created.id)).toBe(
      taxIds.get("SCH_A_MORTGAGE_INTEREST"),
    );
  });

  it("preselects the own mapping on edit, changes it, then clears it", async () => {
    await t.repos.taxLines.setAccountTaxLine(groceries.id, taxIds.get("SCH_C_SUPPLIES")!);
    const user = userEvent.setup();
    renderPage();
    expect((await screen.findByTestId(`tax-tag-${groceries.id}`)).textContent).toBe("Sch C 22");

    let form = await openEdit(user, "Groceries");
    const select = within(form).getByLabelText("Tax line") as HTMLSelectElement;
    expect(select.value).toBe(String(taxIds.get("SCH_C_SUPPLIES")));
    await user.selectOptions(select, String(taxIds.get("F1099_INT")));
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(screen.getByTestId(`tax-tag-${groceries.id}`).textContent).toBe("Form 1099-INT"),
    );
    expect(await t.repos.taxLines.getAccountTaxLine(groceries.id)).toBe(taxIds.get("F1099_INT"));

    form = await openEdit(user, "Groceries");
    await user.selectOptions(within(form).getByLabelText("Tax line"), "");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(screen.queryByTestId(`tax-tag-${groceries.id}`)).toBeNull());
    expect(await t.repos.taxLines.getAccountTaxLine(groceries.id)).toBeNull();
  });

  it("does not call setAccountTaxLine when the tax line is unchanged", async () => {
    await t.repos.taxLines.setAccountTaxLine(groceries.id, taxIds.get("SCH_C_SUPPLIES")!);
    const spy = vi.spyOn(t.repos.taxLines, "setAccountTaxLine");
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId(`tax-tag-${groceries.id}`);
    const form = await openEdit(user, "Groceries");
    await user.clear(within(form).getByLabelText("Name"));
    await user.type(within(form).getByLabelText("Name"), "Food Stuff");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByRole("button", { name: "Food Stuff" })).toBeTruthy();
    expect(spy).not.toHaveBeenCalled();
  });

  it("shows an inherited tag with a tooltip on a child account, and an own tag overrides it", async () => {
    const rootExpense = await sys("root_expense");
    const parent = await t.repos.ledger.insertAccount({
      name: "Home Costs",
      type: "EXPENSE",
      parent_id: rootExpense.id,
    });
    const child = await t.repos.ledger.insertAccount({
      name: "Interest Child",
      type: "EXPENSE",
      parent_id: parent.id,
    });
    const own = await t.repos.ledger.insertAccount({
      name: "Own Child",
      type: "EXPENSE",
      parent_id: parent.id,
    });
    await t.repos.taxLines.setAccountTaxLine(parent.id, taxIds.get("SCH_A_MORTGAGE_INTEREST")!);
    await t.repos.taxLines.setAccountTaxLine(own.id, taxIds.get("W2_WAGES")!);
    renderPage();

    const inherited = await screen.findByTestId(`tax-tag-${child.id}`);
    expect(inherited.textContent).toBe("Sch A 8a");
    expect(inherited.getAttribute("title")).toBe("Inherited from Home Costs");
    expect(inherited.className).toContain("accounts-tax-tag--inherited");
    const parentTag = screen.getByTestId(`tax-tag-${parent.id}`);
    expect(parentTag.getAttribute("title")).not.toContain("Inherited");
    expect(parentTag.className).not.toContain("inherited");
    const ownTag = screen.getByTestId(`tax-tag-${own.id}`);
    expect(ownTag.textContent).toBe("Form W-2");
    expect(ownTag.getAttribute("title")).not.toContain("Inherited");
    expect(screen.queryByTestId(`tax-tag-${groceries.id}`)).toBeNull();
  });

  it("the Tax lines dialog lists mapped accounts and their source", async () => {
    const user = userEvent.setup();
    const kid = await t.repos.ledger.insertAccount({
      name: "Kid Expense",
      type: "EXPENSE",
      parent_id: groceries.id,
    });
    await t.repos.taxLines.setAccountTaxLine(groceries.id, taxIds.get("SCH_C_SUPPLIES")!);
    renderPage();
    await screen.findByTestId(`tax-tag-${kid.id}`);
    await user.click(toolbarButton("Tax lines"));
    const table = screen.getByRole("table", { name: "Accounts with tax lines" });
    expect(within(table).getByText("Own")).toBeTruthy();
    expect(within(table).getByText("Inherited from Groceries")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("table", { name: "Accounts with tax lines" })).toBeNull();
  });

  it("the Tax lines dialog still lists a closed account, marked (closed)", async () => {
    const user = userEvent.setup();
    await t.repos.taxLines.setAccountTaxLine(groceries.id, taxIds.get("SCH_C_SUPPLIES")!);
    await t.repos.ledger.updateAccount(groceries.id, { archived: true });
    renderPage();
    await user.click(await screen.findByRole("checkbox", { name: "Show closed accounts" }));
    await user.click(toolbarButton("Tax lines"));
    const table = screen.getByRole("table", { name: "Accounts with tax lines" });
    expect(within(table).getByText(/Groceries \(closed\)$/)).toBeTruthy();
  });

  it("the Tax lines dialog offers Export TXF and opens the export dialog", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("button", { name: "Groceries" });
    await user.click(toolbarButton("Tax lines"));
    await user.click(screen.getByRole("button", { name: "Export TXF…" }));
    expect(await screen.findByText("Export TXF")).toBeTruthy();
  });

  it("the export dialog previews the mapped account's year and closes (F42)", async () => {
    const user = userEvent.setup();
    await t.repos.taxLines.setAccountTaxLine(groceries.id, taxIds.get("SCH_C_SUPPLIES")!);
    renderPage();
    await screen.findByRole("button", { name: "Groceries" });
    await user.click(toolbarButton("Tax lines"));
    await user.click(screen.getByRole("button", { name: "Export TXF…" }));
    const dialog = await screen.findByRole("dialog", { name: "Export TXF" });
    // Only the one year with activity in a mapped account is offered, and it is selected.
    expect(await within(dialog).findByText("1 record")).toBeTruthy();
    const year = within(dialog).getByLabelText("Tax year") as HTMLSelectElement;
    expect(Array.from(year.options).map((o) => o.value)).toEqual(["2020"]);
    expect(year.value).toBe("2020");
    expect(
      (within(dialog).getByRole("radio", { name: /Summary/ }) as HTMLInputElement).checked,
    ).toBe(true);
    // The preview total is the groceries spending, as an expense (negative).
    const totals = within(dialog).getByRole("table", { name: "TXF totals" });
    expect(totals.textContent).toContain("120.50");
    expect(
      (within(dialog).getByRole("button", { name: "Export" }) as HTMLButtonElement).disabled,
    ).toBe(false);
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog", { name: "Export TXF" })).toBeNull();
  });

  it("shows a notice when tax lines fail to load and the rest of the page still works", async () => {
    await t.repos.taxLines.setAccountTaxLine(groceries.id, taxIds.get("SCH_C_SUPPLIES")!);
    vi.spyOn(t.repos.taxLines, "list").mockRejectedValue(new Error("tax boom"));
    const user = userEvent.setup();
    showAllColumns();
    renderPage();
    expect((await screen.findByRole("alert")).textContent).toContain("tax boom");
    expect(await ownTotal("Checking X")).toBe("$500.00");
    expect(screen.queryByTestId(`tax-tag-${groceries.id}`)).toBeNull();

    // Editing still works and does not clear the unseen mapping.
    const form = await openEdit(user, "Groceries");
    expect((within(form).getByLabelText("Tax line") as HTMLSelectElement).disabled).toBe(true);
    await user.clear(within(form).getByLabelText("Name"));
    await user.type(within(form).getByLabelText("Name"), "Food Stuff");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByRole("button", { name: "Food Stuff" })).toBeTruthy();
    expect(await t.repos.taxLines.getAccountTaxLine(groceries.id)).toBe(
      taxIds.get("SCH_C_SUPPLIES"),
    );
  });

  it("keeps the account change and shows an error when the tax-line save fails", async () => {
    vi.spyOn(t.repos.taxLines, "setAccountTaxLine").mockRejectedValue(new Error("tax save boom"));
    const user = userEvent.setup();
    renderPage();
    await waitForTree();
    const form = await openEdit(user, "Groceries");
    await waitFor(() =>
      expect((within(form).getByLabelText("Tax line") as HTMLSelectElement).disabled).toBe(false),
    );
    await user.clear(within(form).getByLabelText("Name"));
    await user.type(within(form).getByLabelText("Name"), "Food Stuff");
    await user.selectOptions(
      within(form).getByLabelText("Tax line"),
      String(taxIds.get("W2_WAGES")),
    );
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    expect(await screen.findByRole("button", { name: "Food Stuff" })).toBeTruthy();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Account saved, but the tax line was not saved");
    expect(alert.textContent).toContain("tax save boom");
    expect((await t.repos.ledger.listAccounts()).find((a) => a.id === groceries.id)?.name).toBe(
      "Food Stuff",
    );
    expect(await t.repos.taxLines.getAccountTaxLine(groceries.id)).toBeNull();
  });

  it("keeps a shown error through the reload another page caused, and only that one (F20)", async () => {
    await t.repos.ledger.updateAccount(groceries.id, { archived: true });
    vi.spyOn(t.repos.ledger, "updateAccount").mockRejectedValue(new Error("reopen boom"));
    const user = userEvent.setup();
    const ui = (version: number) => (
      <AccountChangesContext.Provider value={{ version, notify: () => {} }}>
        <AccountsPage repos={t.repos} onOpenRegister={onOpenRegister} />
      </AccountChangesContext.Provider>
    );
    const view = render(ui(0));
    await user.click(await screen.findByRole("checkbox", { name: "Show closed accounts" }));
    await selectRow(user, "Groceries");
    await user.click(toolbarButton("Reopen account"));
    expect((await screen.findByRole("alert")).textContent).toContain("reopen boom");

    // Another page announces an account change: the page reloads and keeps the shown error.
    const listSpy = vi.spyOn(t.repos.ledger, "listAccounts");
    view.rerender(ui(1));
    await waitFor(() => expect(listSpy).toHaveBeenCalled());
    // Let the reload finish (an in-memory book answers within a few ms).
    await act(async () => {
      await new Promise<void>((r) => setTimeout(r, 100));
    });
    expect(screen.queryByText("Loading accounts…")).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain("reopen boom");

    // The next reload is an ordinary one (As of changes): the keep flag was reset, so the error clears.
    const asOf = (await screen.findByLabelText("As of")) as HTMLInputElement;
    await user.clear(asOf);
    await user.type(asOf, "2020-01-02");
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });
});

describe("AccountsPage same-named siblings and renamed roots", () => {
  it("IMP-B28: an open account and its closed twin get distinct picker labels; the twin stays editable", async () => {
    const user = userEvent.setup();
    const parent = (await sys("root_expense")).id;
    const open = await t.repos.ledger.insertAccount({
      name: "Twin Fund",
      type: "EXPENSE",
      parent_id: parent,
    });
    const twin = await t.repos.ledger.insertAccount({
      name: "Twin Fund",
      type: "EXPENSE",
      parent_id: parent,
    });
    await t.repos.ledger.updateAccount(twin.id, { archived: true });
    renderPage();
    await waitForTree();
    await user.click(screen.getByLabelText("Show closed accounts"));
    const input = screen.getByRole("combobox", { name: "Pick accounts" });
    await user.click(input);
    const labels = within(screen.getByRole("listbox", { name: "Pick accounts options" }))
      .getAllByRole("option")
      .map((o) => o.textContent ?? "")
      .filter((text) => text.includes("Twin Fund"));
    expect(labels).toHaveLength(2);
    expect(new Set(labels).size).toBe(2);
    expect(labels.some((l) => l.includes(`#${open.id}`))).toBe(true);
    expect(labels.some((l) => l.includes("(closed)") && l.includes(`#${twin.id}`))).toBe(true);

    const closedRow = dataRows().find(
      (row) => nameOf(row) === "Twin Fund" && within(row).queryByText("Closed") !== null,
    ) as HTMLElement;
    await user.click(within(closedRow).getAllByRole("gridcell")[1]);
    expect(toolbarButton("Edit").disabled).toBe(false);
  });

  it("IMP-B27 (characterization): accounts directly under a renamed root are found by the new root name", async () => {
    const user = userEvent.setup();
    const root = await sys("root_expense");
    await t.repos.ledger.updateAccount(root.id, { name: "Spending" });
    renderPage();
    await waitForTree();
    const list = await (async () => {
      await user.click(screen.getByRole("combobox", { name: "Pick accounts" }));
      return screen.getByRole("listbox", { name: "Pick accounts options" });
    })();
    const labels = within(list)
      .getAllByRole("option")
      .map((o) => o.textContent ?? "");
    expect(labels).toContain("Spending:Groceries");
    expect(labels.some((l) => l.startsWith("Expenses:"))).toBe(false);
  });
});
