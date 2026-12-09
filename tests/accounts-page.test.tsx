// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  finish,
  getRegister,
  postTransaction,
  setCleared,
  startOrResume,
  type LedgerAccount,
} from "../src/core";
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
  t.close();
});

function renderPage(onReconcile?: (accountId: number) => void) {
  return render(
    <AccountsPage repos={t.repos} onOpenRegister={onOpenRegister} onReconcile={onReconcile} />,
  );
}

async function ownCell(id: number) {
  return (await screen.findByTestId(`own-${id}`)).textContent;
}

describe("AccountsPage", () => {
  it("shows natural-sign balances and parent roll-ups", async () => {
    renderPage();
    expect(await ownCell(card.id)).toBe("$120.50"); // owed, positive
    expect(await ownCell(groceries.id)).toBe("$120.50");
    expect(await ownCell(checking.id)).toBe("$500.00");
    // Parent has no own balance but rolls up its child.
    expect(screen.getByTestId(`own-${bank.id}`).textContent).toBe("$0.00");
    expect(screen.getByTestId(`rolled-${bank.id}`).textContent).toBe("$500.00");
    const liabilitiesRoot = (await sys("root_liability")).id;
    expect(screen.getByTestId(`rolled-${liabilitiesRoot}`).textContent).toBe("$120.50");
    // type, subtype and last4 are shown on the row
    const cardRow = screen.getByTestId(`own-${card.id}`).closest("tr") as HTMLElement;
    expect(within(cardRow).getByText("LIABILITY")).toBeTruthy();
    expect(within(cardRow).getByText("credit card")).toBeTruthy();
    expect(within(cardRow).getByText("4321")).toBeTruthy();
  });

  it("defaults As of to today and re-queries balances when it changes", async () => {
    const user = userEvent.setup();
    renderPage();
    const asOf = (await screen.findByLabelText("As of")) as HTMLInputElement;
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    expect(asOf.value).toBe(today);
    expect((screen.getByLabelText("Show archived") as HTMLInputElement).checked).toBe(false);

    await ownCell(checking.id);
    await user.clear(asOf);
    await user.type(asOf, "2020-01-02");
    await waitFor(() => expect(screen.getByTestId(`own-${card.id}`).textContent).toBe("$0.00"));
    expect(screen.getByTestId(`own-${checking.id}`).textContent).toBe("$500.00");
  });

  it("opens the register when an account name is clicked", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Checking X" }));
    expect(onOpenRegister).toHaveBeenCalledWith(checking.id);
  });

  it("adds an account under a chosen parent", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Add account" }));
    await user.type(screen.getByLabelText("Name"), "Rainy Day");
    await user.selectOptions(screen.getByLabelText("Parent"), String(bank.id));
    await user.selectOptions(screen.getByLabelText("Subtype"), "savings");
    await user.type(screen.getByLabelText("Last 4 digits"), "9876");
    await user.click(screen.getByRole("button", { name: "Create account" }));

    expect(await screen.findByRole("button", { name: "Rainy Day" })).toBeTruthy();
    const accounts = await t.repos.ledger.listAccounts();
    const created = accounts.find((a) => a.name === "Rainy Day");
    expect(created).toMatchObject({
      type: "ASSET",
      subtype: "savings",
      last4: "9876",
      parent_id: bank.id,
    });
  });

  it("offers only valid parents (no non-root placeholders)", async () => {
    const user = userEvent.setup();
    const ledger = t.repos.ledger;
    const placeholder = await ledger.insertAccount({
      name: "Placeholder Bucket",
      type: "EXPENSE",
      placeholder: true,
      parent_id: (await sys("root_expense")).id,
    });
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Add account" }));
    const parent = screen.getByLabelText("Parent") as HTMLSelectElement;
    const values = Array.from(parent.options).map((o) => o.value);
    expect(values).not.toContain(String(placeholder.id));
    expect(values).toContain(String((await sys("root_expense")).id));
    expect(values).toContain(String(groceries.id));
  });

  it("archives an account only after in-page confirmation", async () => {
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(window, "confirm");
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Archive Groceries" }));
    // Nothing is archived yet.
    expect((await t.repos.ledger.getAccount(groceries.id))!.archived).toBe(false);
    expect(screen.getByText("Archive Groceries?")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Confirm archive" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Groceries" })).toBeNull());
    expect((await t.repos.ledger.getAccount(groceries.id))!.archived).toBe(true);
    expect(confirmSpy).not.toHaveBeenCalled();

    await user.click(screen.getByLabelText("Show archived"));
    expect(await screen.findByRole("button", { name: "Groceries" })).toBeTruthy();
    confirmSpy.mockRestore();
  });

  it("cancelling the archive confirmation leaves the account active", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Archive Groceries" }));
    await user.click(screen.getByRole("button", { name: "Keep" }));
    expect((await t.repos.ledger.getAccount(groceries.id))!.archived).toBe(false);
    expect(screen.getByRole("button", { name: "Archive Groceries" })).toBeTruthy();
  });

  it("shows no edit or archive actions on roots or system accounts", async () => {
    renderPage();
    await screen.findByRole("button", { name: "Assets" });
    expect(screen.queryByRole("button", { name: "Edit Assets" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Archive Assets" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit Uncategorized" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Archive Opening Balances" })).toBeNull();
    expect(screen.getByRole("button", { name: "Edit Groceries" })).toBeTruthy();
  });

  it("edits an account name", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Edit Groceries" }));
    const name = screen.getByLabelText("Name");
    await user.clear(name);
    await user.type(name, "Food");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByRole("button", { name: "Food" })).toBeTruthy();
    expect((await t.repos.ledger.getAccount(groceries.id))!.name).toBe("Food");
  });

  it("sets an opening balance (date defaults to today) and updates the tree", async () => {
    const user = userEvent.setup();
    renderPage();
    await ownCell(card.id);
    const date = screen.getByLabelText("Opening balance date") as HTMLInputElement;
    const now = new Date();
    expect(date.value).toBe(
      `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`,
    );
    await user.selectOptions(
      screen.getByLabelText("Opening balance account"),
      String((await t.repos.ledger.getAccount(card.id))!.id),
    );
    await user.type(screen.getByLabelText("Opening balance amount"), "$1,000.05");
    await user.click(screen.getByRole("button", { name: "Set opening balance" }));
    // owed 120.50 + 1000.05 opening balance owed
    await waitFor(() => expect(screen.getByTestId(`own-${card.id}`).textContent).toBe("$1120.55"));
  });

  it("rejects invalid input inline and writes nothing", async () => {
    const user = userEvent.setup();
    renderPage();
    await ownCell(card.id);
    const before = (await t.repos.ledger.listAccounts()).length;
    const batchesBefore = t.calls.filter((c) => c.kind === "batch").length;

    // empty name
    await user.click(screen.getByRole("button", { name: "Add account" }));
    await user.selectOptions(screen.getByLabelText("Parent"), String(bank.id));
    await user.click(screen.getByRole("button", { name: "Create account" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/name is required/i);

    // bad last4
    await user.type(screen.getByLabelText("Name"), "Oops");
    await user.type(screen.getByLabelText("Last 4 digits"), "12a4");
    await user.click(screen.getByRole("button", { name: "Create account" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/four digits/i));

    // non-numeric opening amount
    await user.selectOptions(screen.getByLabelText("Opening balance account"), String(checking.id));
    await user.type(screen.getByLabelText("Opening balance amount"), "12.345x");
    await user.click(screen.getByRole("button", { name: "Set opening balance" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/dollar amount/i));

    expect((await t.repos.ledger.listAccounts()).length).toBe(before);
    expect(t.calls.filter((c) => c.kind === "batch").length).toBe(batchesBefore);
    expect(screen.getByTestId(`own-${checking.id}`).textContent).toBe("$500.00");
  });

  it("shows core validation errors inline without a stack trace", async () => {
    const user = userEvent.setup();
    renderPage();
    // Equity-less check: opening balance on a system-adjacent placeholder is not offered,
    // so provoke a core ValidationError with an unreal calendar date.
    await ownCell(card.id);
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

async function newAsset(name: string, parentId?: number, extra: object = {}) {
  return t.repos.ledger.insertAccount({
    name,
    type: "ASSET",
    parent_id: parentId ?? (await sys("root_asset")).id,
    ...extra,
  });
}

async function setOpening(
  user: ReturnType<typeof userEvent.setup>,
  accountId: number,
  amount: string,
) {
  await user.selectOptions(screen.getByLabelText("Opening balance account"), String(accountId));
  const field = screen.getByLabelText("Opening balance amount");
  await user.clear(field);
  await user.type(field, amount);
  await user.click(screen.getByRole("button", { name: "Set opening balance" }));
}

describe("AccountsPage opening-balance parse rules", () => {
  it("rejects three decimals inline and writes nothing", async () => {
    const user = userEvent.setup();
    const target = await newAsset("Blank One");
    renderPage();
    await ownCell(target.id);
    const batches = t.calls.filter((c) => c.kind === "batch").length;
    await setOpening(user, target.id, "12.345");
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/dollar amount/i));
    expect(t.calls.filter((c) => c.kind === "batch").length).toBe(batches);
    expect(screen.getByTestId(`own-${target.id}`).textContent).toBe("$0.00");
  });

  it("keeps the minus sign: -250.00 shows -$250.00", async () => {
    const user = userEvent.setup();
    const target = await newAsset("Blank Two");
    renderPage();
    await ownCell(target.id);
    await setOpening(user, target.id, "-250.00");
    await waitFor(() =>
      expect(screen.getByTestId(`own-${target.id}`).textContent).toBe("-$250.00"),
    );
  });

  it("clears an opening balance when 0 is entered", async () => {
    const user = userEvent.setup();
    const target = await newAsset("Blank Three");
    renderPage();
    await ownCell(target.id);
    await setOpening(user, target.id, "75.00");
    await waitFor(() => expect(screen.getByTestId(`own-${target.id}`).textContent).toBe("$75.00"));
    await setOpening(user, target.id, "0");
    await waitFor(() => expect(screen.getByTestId(`own-${target.id}`).textContent).toBe("$0.00"));
    expect(screen.getByRole("status").textContent).toBe("Opening balance cleared.");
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
    const now = new Date();
    expect(now.toISOString().slice(0, 10)).toBe("2026-03-15");
    expect(now.getDate()).toBe(14); // precondition: local and UTC dates differ
    renderPage();
    expect(((await screen.findByLabelText("As of")) as HTMLInputElement).value).toBe("2026-03-14");
    expect((screen.getByLabelText("Opening balance date") as HTMLInputElement).value).toBe(
      "2026-03-14",
    );
  });
});

describe("AccountsPage subtype and parent rules", () => {
  it("offers Subtype for an ASSET parent but not EXPENSE or INCOME parents", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Add account" }));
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
    const other = await newAsset("Other Bank");
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Edit Bank Group" }));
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
    expect(other.id).toBeGreaterThan(0);
  });

  it("keeps a placeholder or archived current parent selected in the edit form", async () => {
    const user = userEvent.setup();
    const hold = await newAsset("Hold", undefined, { placeholder: true });
    const kid = await newAsset("Kid", hold.id);
    const old = await newAsset("Old Parent");
    const kid2 = await newAsset("Kid Two", old.id);
    await t.repos.ledger.archiveAccount(old.id);
    renderPage();
    for (const [account, parent] of [
      [kid, hold],
      [kid2, old],
    ] as const) {
      await user.click(await screen.findByRole("button", { name: `Edit ${account.name}` }));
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
    await user.click(await screen.findByRole("button", { name: "Edit Checking X" }));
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

describe("AccountsPage reconcile info", () => {
  it("shows reconciled balance and last date (never when none), and the Reconcile button calls back", async () => {
    const user = userEvent.setup();
    const onReconcile = vi.fn();
    const rows = await getRegister(t.repos.ledger, checking.id, {});
    await setCleared(t.repos.ledger, checking.id, rows[0].transaction_id, true);
    await startOrResume(t.repos.ledger, checking.id, "2020-02-01", 50000);
    await finish(t.repos.ledger, checking.id);

    renderPage(onReconcile);
    expect((await screen.findByTestId(`reconciled-${checking.id}`)).textContent).toBe("$500.00");
    expect(screen.getByTestId(`last-reconciled-${checking.id}`).textContent).toBe("2020-02-01");
    expect(screen.getByTestId(`last-reconciled-${card.id}`).textContent).toBe("never");
    expect(screen.getByTestId(`reconciled-${groceries.id}`).textContent).toBe("");
    expect(screen.queryByRole("button", { name: "Reconcile Groceries" })).toBeNull();
    const rootAsset = await sys("root_asset");
    expect(rootAsset.placeholder).toBe(true);
    expect(screen.queryByRole("button", { name: `Reconcile ${rootAsset.name}` })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Reconcile Checking X" }));
    expect(onReconcile).toHaveBeenCalledWith(checking.id);
  });

  it("renders no Reconcile buttons without the prop", async () => {
    renderPage();
    await screen.findByTestId(`own-${checking.id}`);
    expect(screen.queryByRole("button", { name: /^Reconcile/ })).toBeNull();
  });
});

describe("AccountsPage views", () => {
  let savings: LedgerAccount;
  let loan: LedgerAccount;
  let food: LedgerAccount;
  let oldBank: LedgerAccount;

  beforeEach(async () => {
    const ledger = t.repos.ledger;
    const rootAsset = await sys("root_asset");
    savings = await ledger.insertAccount({
      name: "Savings X",
      type: "ASSET",
      subtype: "savings",
      parent_id: rootAsset.id,
    });
    oldBank = await ledger.insertAccount({
      name: "Old Bank",
      type: "ASSET",
      subtype: "bank",
      parent_id: rootAsset.id,
    });
    await ledger.archiveAccount(oldBank.id);
    loan = await ledger.insertAccount({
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
    await ledger.insertAccount({
      name: "Salary",
      type: "INCOME",
      parent_id: rootIncome!.id,
    });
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

  function names(): string[] {
    return Array.from(document.querySelectorAll("tbody tr")).map(
      (tr) => tr.querySelector("td button")?.textContent ?? "",
    );
  }

  async function selectView(user: ReturnType<typeof userEvent.setup>, value: string) {
    await user.selectOptions(await screen.findByLabelText("Account view"), value);
  }

  async function saveAs(user: ReturnType<typeof userEvent.setup>, name: string) {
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
    expect(screen.queryByRole("group", { name: "Confirm delete view" })).toBeNull();
  });

  it("Bank & cash shows only the active bank accounts with context ancestors and an Assets total", async () => {
    const user = userEvent.setup();
    renderPage();
    await selectView(user, "preset:bank-cash");
    await waitFor(() => expect(names()).not.toContain("Card X"));
    expect(names()).toContain("Checking X");
    expect(names()).toContain("Savings X");
    expect(names()).not.toContain("Old Bank");
    const bankRow = screen.getByRole("button", { name: "Bank Group" }).closest("tr");
    expect(bankRow?.className).toContain("account-row--context");
    const totals = screen.getByLabelText("View totals");
    expect(within(totals).getByText("Assets: $700.00")).toBeTruthy();
    expect(within(totals).queryByText(/Liabilities/)).toBeNull();
    expect(within(totals).getByText("Net: $700.00")).toBeTruthy();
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

    await user.selectOptions(screen.getByLabelText("Pick accounts"), String(food.id));
    await waitFor(() => expect(names()).not.toContain("Checking X"));
    expect(names()).toEqual(expect.arrayContaining(["Food", "Dining", "Coffee"]));
    await user.click(screen.getByRole("button", { name: "Clear filters" }));

    await user.click(screen.getByLabelText("Hide zero balances"));
    await waitFor(() => expect(names()).not.toContain("Coffee"));
    expect(names()).toContain("Checking X");
  });

  it("lists archived accounts in the picker only when Show archived is on", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("button", { name: "Checking X" });
    const picker = screen.getByLabelText("Pick accounts");
    expect(within(picker).queryByText("Assets:Old Bank")).toBeNull();
    await user.click(screen.getByLabelText("Show archived"));
    expect(await screen.findByRole("button", { name: "Old Bank" })).toBeTruthy();
    expect(within(picker).getByText("Assets:Old Bank")).toBeTruthy();
    expect(
      within(screen.getByRole("group", { name: "Account filters" })).getByLabelText(
        "Show archived",
      ),
    ).toBeTruthy();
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

  it("sorts flat by balance desc with full paths, and Tree restores indentation", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("button", { name: "Checking X" });
    expect((screen.getByLabelText("Sort direction") as HTMLButtonElement).disabled).toBe(true);
    await selectView(user, "preset:bank-cash");
    await user.selectOptions(screen.getByLabelText("Sort accounts"), "balance");
    expect(await screen.findByLabelText("View modified")).toBeTruthy();
    await user.click(screen.getByLabelText("Sort direction"));
    await waitFor(() =>
      expect(names()).toEqual(["Assets:Bank Group:Checking X", "Assets:Savings X"]),
    );
    const state = await t.repos.accountViews.getState();
    expect(state.sort).toEqual({ key: "balance", direction: "desc" });

    await user.selectOptions(screen.getByLabelText("Sort accounts"), "tree");
    await waitFor(() => expect(names()).toContain("Checking X"));
    const row = screen.getByRole("button", { name: "Checking X" }).closest("td") as HTMLElement;
    expect(row.style.paddingLeft).toBe("3rem");
  });

  it("applies a view and sort without an error banner when persisting the state fails (read-only book)", async () => {
    const user = userEvent.setup();
    const spy = vi
      .spyOn(t.repos.accountViews, "setState")
      .mockRejectedValue(new Error("the book is open read-only"));
    try {
      renderPage();
      await screen.findByRole("button", { name: "Checking X" });
      await selectView(user, "preset:bank-cash");
      await user.selectOptions(screen.getByLabelText("Sort accounts"), "balance");
      await waitFor(() =>
        expect(names()).toEqual(["Assets:Savings X", "Assets:Bank Group:Checking X"]),
      );
      expect(spy).toHaveBeenCalled();
      expect(screen.queryByText(/read-only/)).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it("saves, rejects duplicates, renames and deletes a view through inline forms", async () => {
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
    expect(
      (await within(screen.getByRole("form", { name: "Save view form" })).findByRole("alert"))
        .textContent,
    ).toContain("already exists");
    await user.click(screen.getByRole("button", { name: "Cancel" }));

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
    const confirm = screen.getByRole("group", { name: "Confirm delete view" });
    await user.click(within(confirm).getByRole("button", { name: "Keep" }));
    expect(screen.queryByRole("group", { name: "Confirm delete view" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Delete view" }));
    await user.click(
      within(screen.getByRole("group", { name: "Confirm delete view" })).getByRole("button", {
        name: "Delete",
      }),
    );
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
    confirmSpy.mockRestore();
    promptSpy.mockRestore();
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
    expect(names()).toContain("Assets:Bank Group:Checking X");
  });

  it("shows a Net line for a bank+card view but not when an expense is included", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("button", { name: "Checking X" });
    await user.click(screen.getByLabelText("Asset"));
    await user.click(screen.getByLabelText("Liability"));
    await user.click(screen.getByLabelText("Bank"));
    await user.click(screen.getByLabelText("Credit card"));
    await waitFor(() => expect(names()).not.toContain("Savings X"));
    const totals = screen.getByLabelText("View totals");
    // Checking $500.00 (bank) minus card $120.50.
    expect(within(totals).getByText("Net: $379.50")).toBeTruthy();

    await user.click(screen.getByLabelText("Expense"));
    await user.click(screen.getByLabelText("No subtype"));
    await waitFor(() => expect(names()).toContain("Groceries"));
    expect(within(screen.getByLabelText("View totals")).queryByText(/^Net:/)).toBeNull();
  });

  it("shows an empty-state message when nothing matches", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("button", { name: "Checking X" });
    await user.type(screen.getByLabelText("Search accounts"), "zzz-no-such");
    expect(await screen.findByText("No accounts match this view.")).toBeTruthy();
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

  async function openEdit(user: ReturnType<typeof userEvent.setup>, name: string) {
    await user.click(await screen.findByRole("button", { name: `Edit ${name}` }));
    return screen.getByRole("form", { name: "Account form" });
  }

  it("lists the 30 seeded tax lines grouped by form with the line — label text", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Add account" }));
    const select = screen.getByLabelText("Tax line") as HTMLSelectElement;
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
    // A form without a line number shows just the label.
    expect(within(select).getByRole("option", { name: "Wages and salaries" })).toBeTruthy();
  });

  it("sets a tax line when adding an account and shows the tag", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Add account" }));
    await user.type(screen.getByLabelText("Name"), "Mortgage Interest");
    await user.selectOptions(
      screen.getByLabelText("Parent"),
      String((await sys("root_expense")).id),
    );
    await user.selectOptions(
      screen.getByLabelText("Tax line"),
      String(taxIds.get("SCH_A_MORTGAGE_INTEREST")),
    );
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
    await user.click(within(form).getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(screen.getByTestId(`tax-tag-${groceries.id}`).textContent).toBe("Form 1099-INT"),
    );
    expect(await t.repos.taxLines.getAccountTaxLine(groceries.id)).toBe(taxIds.get("F1099_INT"));

    form = await openEdit(user, "Groceries");
    await user.selectOptions(within(form).getByLabelText("Tax line"), "");
    await user.click(within(form).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(screen.queryByTestId(`tax-tag-${groceries.id}`)).toBeNull());
    expect(await t.repos.taxLines.getAccountTaxLine(groceries.id)).toBeNull();
  });

  it("does not call setAccountTaxLine when the tax line is unchanged", async () => {
    await t.repos.taxLines.setAccountTaxLine(groceries.id, taxIds.get("SCH_C_SUPPLIES")!);
    const spy = vi.spyOn(t.repos.taxLines, "setAccountTaxLine");
    const user = userEvent.setup();
    renderPage();
    const form = await openEdit(user, "Groceries");
    await user.clear(within(form).getByLabelText("Name"));
    await user.type(within(form).getByLabelText("Name"), "Food Stuff");
    await user.click(within(form).getByRole("button", { name: "Save changes" }));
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
    expect(inherited.className).toBe("muted");
    const parentTag = screen.getByTestId(`tax-tag-${parent.id}`);
    expect(parentTag.getAttribute("title")).not.toContain("Inherited");
    expect(parentTag.className).toBe("");
    const ownTag = screen.getByTestId(`tax-tag-${own.id}`);
    expect(ownTag.textContent).toBe("Form W-2");
    expect(ownTag.getAttribute("title")).not.toContain("Inherited");
    expect(screen.queryByTestId(`tax-tag-${groceries.id}`)).toBeNull();
  });

  it("shows a notice when tax lines fail to load and the rest of the page still works", async () => {
    await t.repos.taxLines.setAccountTaxLine(groceries.id, taxIds.get("SCH_C_SUPPLIES")!);
    vi.spyOn(t.repos.taxLines, "list").mockRejectedValue(new Error("tax boom"));
    const user = userEvent.setup();
    renderPage();
    expect((await screen.findByRole("alert")).textContent).toContain("tax boom");
    expect(await ownCell(checking.id)).toBe("$500.00");
    expect(screen.queryByTestId(`tax-tag-${groceries.id}`)).toBeNull();

    // Editing still works and does not clear the unseen mapping.
    const form = await openEdit(user, "Groceries");
    expect((within(form).getByLabelText("Tax line") as HTMLSelectElement).disabled).toBe(true);
    await user.clear(within(form).getByLabelText("Name"));
    await user.type(within(form).getByLabelText("Name"), "Food Stuff");
    await user.click(within(form).getByRole("button", { name: "Save changes" }));
    expect(await screen.findByRole("button", { name: "Food Stuff" })).toBeTruthy();
    expect(await t.repos.taxLines.getAccountTaxLine(groceries.id)).toBe(
      taxIds.get("SCH_C_SUPPLIES"),
    );
  });

  it("keeps the account change and shows an error when the tax-line save fails", async () => {
    vi.spyOn(t.repos.taxLines, "setAccountTaxLine").mockRejectedValue(new Error("tax save boom"));
    const user = userEvent.setup();
    renderPage();
    const form = await openEdit(user, "Groceries");
    await user.clear(within(form).getByLabelText("Name"));
    await user.type(within(form).getByLabelText("Name"), "Food Stuff");
    await user.selectOptions(
      within(form).getByLabelText("Tax line"),
      String(taxIds.get("W2_WAGES")),
    );
    await user.click(within(form).getByRole("button", { name: "Save changes" }));

    expect(await screen.findByRole("button", { name: "Food Stuff" })).toBeTruthy();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Account saved, but the tax line was not saved");
    expect(alert.textContent).toContain("tax save boom");
    expect((await t.repos.ledger.listAccounts()).find((a) => a.id === groceries.id)?.name).toBe(
      "Food Stuff",
    );
    expect(await t.repos.taxLines.getAccountTaxLine(groceries.id)).toBeNull();
  });
});
