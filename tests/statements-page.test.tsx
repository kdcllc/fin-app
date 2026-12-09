// @vitest-environment jsdom
import React from "react";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { postTransaction, type LedgerAccount } from "../src/core";
import { StatementsPage } from "../src/pages/StatementsPage";
import { openTestDb, type TestDb } from "./support/test-db";

const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/statements");

let t: TestDb;
let checking: LedgerAccount;
let card: LedgerAccount;
let onBusyChange: ReturnType<typeof vi.fn>;
let onReconcile: ReturnType<typeof vi.fn>;
let nextPath: string | null;

async function sys(role: "root_asset" | "root_liability" | "root_expense") {
  const account = await t.repos.ledger.getSystemAccount(role);
  if (account === null) throw new Error(`missing ${role}`);
  return account;
}

const readFile = async (path: string): Promise<Uint8Array> => {
  if (path.endsWith("unreadable.ofx")) throw new Error("disk exploded");
  return new Uint8Array(readFileSync(path));
};

function renderPage(withReconcile = true) {
  return render(
    <StatementsPage
      repos={t.repos}
      onBusyChange={onBusyChange}
      onReconcile={withReconcile ? onReconcile : undefined}
      pickStatementPath={async () => nextPath}
      readFile={readFile}
    />,
  );
}

async function choose(user: ReturnType<typeof userEvent.setup>, relative: string | null) {
  nextPath = relative === null ? null : join(FIXTURES, relative);
  await user.click(screen.getByRole("button", { name: "Choose statement file…" }));
}

function accountSelect(): HTMLSelectElement {
  return screen.getByLabelText("Account") as HTMLSelectElement;
}

async function findAccountSelect(): Promise<HTMLSelectElement> {
  return (await screen.findByLabelText("Account")) as HTMLSelectElement;
}

function lineRows(): HTMLElement[] {
  const table = document.querySelector(".statements-lines") as HTMLElement;
  return within(table).getAllByRole("row").slice(1);
}

function rowWith(text: string): HTMLElement {
  const row = lineRows().find((r) => (r.textContent ?? "").includes(text));
  if (row === undefined) throw new Error(`no review row containing ${text}`);
  return row;
}

async function ledgerRows(accountId: number) {
  return t.db.select<{ date: string; amount_cents: number; memo: string | null }>(
    "SELECT t.date AS date, s.amount_cents AS amount_cents, t.memo AS memo FROM splits s JOIN transactions t ON t.id = s.transaction_id WHERE s.account_id = ? ORDER BY t.date, s.id",
    [accountId],
  );
}

async function importChecking(user: ReturnType<typeof userEvent.setup>) {
  await choose(user, "ofx/checking-v1.ofx");
  await user.selectOptions(await findAccountSelect(), "Checking Q");
  await user.click(screen.getByRole("button", { name: "Review" }));
  await user.click(await screen.findByRole("button", { name: "Import 5 lines" }));
  await screen.findByText("Imported 5, linked 0, skipped 0, not read 2.");
}

beforeEach(async () => {
  t = openTestDb();
  onBusyChange = vi.fn();
  onReconcile = vi.fn();
  nextPath = null;
  const ledger = t.repos.ledger;
  checking = await ledger.insertAccount({
    name: "Checking Q",
    type: "ASSET",
    subtype: "bank",
    parent_id: (await sys("root_asset")).id,
  });
  card = await ledger.insertAccount({
    name: "Card Q",
    type: "LIABILITY",
    subtype: "credit_card",
    parent_id: (await sys("root_liability")).id,
  });
  await ledger.insertAccount({
    name: "Groceries Q",
    type: "EXPENSE",
    parent_id: (await sys("root_expense")).id,
  });
});

afterEach(() => {
  cleanup();
  t.close();
});

describe("StatementsPage", () => {
  it("renders the heading and an empty history", async () => {
    renderPage();
    expect(screen.getByRole("heading", { level: 1, name: "Statements" })).toBeTruthy();
    expect(await screen.findByText("No statements imported yet.")).toBeTruthy();
  });

  it("lists only open asset and liability accounts as targets and omits the target as counterpart", async () => {
    const user = userEvent.setup();
    renderPage();
    await choose(user, "ofx/checking-v1.ofx");
    await screen.findByText("checking-v1.ofx");
    const names = Array.from(accountSelect().options).map((o) => o.text);
    expect(names).toEqual(["Choose an account…", "Checking Q", "Card Q"]);
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await user.click(screen.getByRole("button", { name: "Review" }));
    const counterpart = (await screen.findByLabelText(
      "Counterpart for line 1",
    )) as HTMLSelectElement;
    const options = Array.from(counterpart.options).map((o) => o.text);
    expect(options).toContain("Groceries Q");
    expect(options).toContain("Card Q");
    expect(options).not.toContain("Checking Q");
  });

  it("ignores a cancelled file dialog", async () => {
    const user = userEvent.setup();
    renderPage();
    await choose(user, null);
    expect(document.querySelector(".statements-file-name")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("imports an OFX statement end to end and writes the rows", async () => {
    const user = userEvent.setup();
    renderPage();
    await choose(user, "ofx/checking-v1.ofx");
    expect(await screen.findByText("checking-v1.ofx")).toBeTruthy();

    // Unreadable lines are listed before review.
    const unread = screen.getByRole("table", { name: "Lines that could not be read" });
    expect(within(unread).getAllByRole("row")).toHaveLength(3);

    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await user.click(screen.getByRole("button", { name: "Review" }));
    await screen.findByRole("button", { name: "Import 5 lines" });

    expect(
      screen.getByText("5 new, 0 matching, 0 already imported, 0 skipped before, 2 not read"),
    ).toBeTruthy();
    const rent = rowWith("-$80.00");
    expect(within(rent).getByText("1001")).toBeTruthy();
    expect(rowWith("$2,500.00").textContent).toContain("New");
    expect(rowWith("-$45.67")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Import 5 lines" }));
    await screen.findByText("Imported 5, linked 0, skipped 0, not read 2.");

    expect(await ledgerRows(checking.id)).toEqual([
      { date: "2024-01-05", amount_cents: -4567, memo: "Lunch" },
      { date: "2024-01-08", amount_cents: 250000, memo: "Salary" },
      { date: "2024-01-10", amount_cents: -1250, memo: null },
      { date: "2024-01-10", amount_cents: -1250, memo: null },
      { date: "2024-01-20", amount_cents: -8000, memo: "Check 1001" },
    ]);
    // Review cleared; history reloaded.
    expect(screen.queryByRole("button", { name: /^Import \d+ lines$/ })).toBeNull();
    expect(screen.getByText("checking-v1.ofx", { selector: "td" })).toBeTruthy();
    expect(onBusyChange.mock.calls).toEqual([[true], [false]]);
  });

  it("shows the unreadable-lines table after review too", async () => {
    const user = userEvent.setup();
    renderPage();
    await choose(user, "ofx/checking-v1.ofx");
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await user.click(screen.getByRole("button", { name: "Review" }));
    await screen.findByRole("button", { name: "Import 5 lines" });
    const unread = screen.getByRole("table", { name: "Lines that could not be read" });
    expect(within(unread).getAllByRole("row")).toHaveLength(3);
  });

  it("offers a Reconcile button for a statement with a balance", async () => {
    const user = userEvent.setup();
    renderPage();
    await importChecking(user);
    await user.click(screen.getByRole("button", { name: "Reconcile Checking Q" }));
    expect(onReconcile).toHaveBeenCalledWith(checking.id);
  });

  it("omits the Reconcile button when no handler is given", async () => {
    const user = userEvent.setup();
    renderPage(false);
    await importChecking(user);
    expect(screen.queryByRole("button", { name: /^Reconcile/ })).toBeNull();
  });

  it("lists each statement of a multi-statement file and refuses a foreign currency", async () => {
    const user = userEvent.setup();
    renderPage();
    await choose(user, "ofx/two-accounts.ofx");
    const select = (await screen.findByLabelText("Statement")) as HTMLSelectElement;
    expect(Array.from(select.options).map((o) => o.text)).toEqual([
      "CHECKING …AAA (1 lines)",
      "MONEYMRKT …BBB (1 lines)",
    ]);
    await user.selectOptions(select, "MONEYMRKT …BBB (1 lines)");
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await user.click(screen.getByRole("button", { name: "Review" }));
    expect((await screen.findByRole("alert")).textContent).toContain("EUR");
  });

  it("preselects the account of an already imported statement", async () => {
    const user = userEvent.setup();
    renderPage();
    await importChecking(user);
    await choose(user, "ofx/checking-v1.ofx");
    await waitFor(() => expect(accountSelect().value).toBe(String(checking.id)));
  });

  it("shows a parse error and a read error in the alert", async () => {
    const user = userEvent.setup();
    renderPage();
    await choose(user, "ofx/not-ofx.txt");
    expect((await screen.findByRole("alert")).textContent).toContain("Unsupported file");
    nextPath = join(FIXTURES, "unreadable.ofx");
    await user.click(screen.getByRole("button", { name: "Choose statement file…" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("disk exploded"));
  });

  it("defaults a matching line to Link and links it on commit", async () => {
    await postTransaction(t.repos.ledger, {
      date: "2024-01-11",
      memo: "Existing corner store",
      splits: [
        { account_id: checking.id, amount_cents: -1250 },
        {
          account_id: (await t.repos.ledger.getSystemAccount("uncategorized"))!.id,
          amount_cents: 1250,
        },
      ],
    });
    const user = userEvent.setup();
    renderPage();
    await choose(user, "ofx/checking-v1.ofx");
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await user.click(screen.getByRole("button", { name: "Review" }));
    await screen.findByRole("button", { name: "Import 5 lines" });
    const row = lineRows().find((r) => (r.textContent ?? "").includes("Matches existing"))!;
    expect(row.textContent).toContain("2024-01-11");
    const action = within(row).getByLabelText(/^Action for line/) as HTMLSelectElement;
    expect(action.value).toBe("link");
    expect(Array.from(action.options).map((o) => o.text)).toEqual([
      "Import",
      "Link to existing",
      "Skip",
    ]);
    await user.click(screen.getByRole("button", { name: "Import 5 lines" }));
    await screen.findByText("Imported 4, linked 1, skipped 0, not read 2.");
  });

  it("creates a transaction when a matching line is switched to Import", async () => {
    await postTransaction(t.repos.ledger, {
      date: "2024-01-11",
      memo: "Existing corner store",
      splits: [
        { account_id: checking.id, amount_cents: -1250 },
        {
          account_id: (await t.repos.ledger.getSystemAccount("uncategorized"))!.id,
          amount_cents: 1250,
        },
      ],
    });
    const user = userEvent.setup();
    renderPage();
    await choose(user, "ofx/checking-v1.ofx");
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await user.click(screen.getByRole("button", { name: "Review" }));
    await screen.findByRole("button", { name: "Import 5 lines" });
    const row = lineRows().find((r) => (r.textContent ?? "").includes("Matches existing"))!;
    await user.selectOptions(within(row).getByLabelText(/^Action for line/), "Import");
    await user.click(screen.getByRole("button", { name: "Import 5 lines" }));
    await screen.findByText("Imported 5, linked 0, skipped 0, not read 2.");
  });

  it("remembers skipped lines and recognises a re-import", async () => {
    const user = userEvent.setup();
    renderPage();
    await choose(user, "ofx/checking-v1.ofx");
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await user.click(screen.getByRole("button", { name: "Review" }));
    await screen.findByRole("button", { name: "Import 5 lines" });
    await user.selectOptions(within(rowWith("-$80.00")).getByLabelText(/^Action for line/), "Skip");
    await user.click(screen.getByRole("button", { name: "Import 4 lines" }));
    await screen.findByText("Imported 4, linked 0, skipped 1, not read 2.");

    await choose(user, "ofx/checking-v1.ofx");
    await user.click(screen.getByRole("button", { name: "Review" }));
    const zero = await screen.findByRole("button", { name: "Import 0 lines" });
    expect((zero as HTMLButtonElement).disabled).toBe(false);
    expect(rowWith("-$80.00").textContent).toContain("Skipped before");
    expect(rowWith("-$45.67").textContent).toContain("Already imported");
    // Read-only rows have no controls.
    expect(within(rowWith("-$45.67")).queryByRole("combobox")).toBeNull();
    await user.click(zero);
    await screen.findByText("Imported 0, linked 0, skipped 5, not read 2.");
    expect((await ledgerRows(checking.id)).length).toBe(4);
  });

  it("undoes an import after an inline confirmation", async () => {
    const user = userEvent.setup();
    renderPage();
    await importChecking(user);
    await user.click(await screen.findByRole("button", { name: "Undo" }));
    expect(
      screen.getByText(
        "Undo this import? 5 created transaction(s) will be deleted and 0 linked transaction(s) restored.",
        { exact: false },
      ),
    ).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy();
    expect((await ledgerRows(checking.id)).length).toBe(5);

    await user.click(screen.getByRole("button", { name: "Undo" }));
    await user.click(screen.getByRole("button", { name: "Undo import" }));
    await screen.findByText("Import undone.");
    expect(await ledgerRows(checking.id)).toEqual([]);
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    expect(screen.getByText(/^Undone \d{4}-\d{2}-\d{2}$/)).toBeTruthy();
  });

  async function mapBankSigned(user: ReturnType<typeof userEvent.setup>) {
    await choose(user, "csv/bank-signed.csv");
    await screen.findByLabelText("Date column");
    await user.selectOptions(screen.getByLabelText("Date column"), "Date");
    await user.selectOptions(screen.getByLabelText("Date format"), "MM/DD/YYYY");
    await user.selectOptions(screen.getByLabelText("Description column"), "Description");
    await user.selectOptions(screen.getByLabelText("Memo column"), "Memo");
    await user.selectOptions(screen.getByLabelText("Amount column"), "Amount");
  }

  it("maps CSV columns, reviews and commits", async () => {
    const user = userEvent.setup();
    renderPage();
    await mapBankSigned(user);
    expect(
      within(screen.getByRole("table", { name: "CSV preview" })).getAllByRole("row"),
    ).toHaveLength(5);
    await user.click(screen.getByRole("button", { name: "Apply mapping" }));
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await user.click(screen.getByRole("button", { name: "Review" }));
    await user.click(await screen.findByRole("button", { name: "Import 4 lines" }));
    await screen.findByText("Imported 4, linked 0, skipped 0, not read 0.");
    expect(await ledgerRows(checking.id)).toEqual([
      { date: "2024-01-05", amount_cents: -4510, memo: "weekly" },
      { date: "2024-01-06", amount_cents: -450, memo: null },
      { date: "2024-01-06", amount_cents: -450, memo: null },
      { date: "2024-01-31", amount_cents: 123456, memo: null },
    ]);
  });

  it("reports a mapping error in the alert", async () => {
    const user = userEvent.setup();
    renderPage();
    await choose(user, "csv/bank-signed.csv");
    await screen.findByLabelText("Date column");
    await user.click(screen.getByRole("button", { name: "Apply mapping" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Choose the date");
  });

  it("re-parses the preview when the delimiter changes", async () => {
    const user = userEvent.setup();
    renderPage();
    await choose(user, "csv/card-debit-credit.csv");
    const preview = await screen.findByRole("table", { name: "CSV preview" });
    expect(within(preview).getByText("Details")).toBeTruthy();
    expect((screen.getByLabelText("Delimiter") as HTMLSelectElement).value).toBe(";");
    await user.selectOptions(screen.getByLabelText("Delimiter"), "Comma");
    const refreshed = screen.getByRole("table", { name: "CSV preview" });
    expect(within(refreshed).getByText("Date;Details;Debit;Credit")).toBeTruthy();
    expect(within(refreshed).queryByText("Details")).toBeNull();
  });

  it("loads a saved mapping when the account changes and re-parses with its delimiter", async () => {
    const user = userEvent.setup();
    renderPage();
    await mapBankSigned(user);
    await user.click(screen.getByRole("button", { name: "Apply mapping" }));
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await user.click(screen.getByRole("button", { name: "Review" }));
    await user.click(await screen.findByRole("button", { name: "Import 4 lines" }));
    await screen.findByText("Imported 4, linked 0, skipped 0, not read 0.");
    cleanup();

    renderPage();
    await choose(user, "csv/card-debit-credit.csv");
    const preview = await screen.findByRole("table", { name: "CSV preview" });
    expect(within(preview).getByText("Details")).toBeTruthy();
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await waitFor(() =>
      expect((screen.getByLabelText("Delimiter") as HTMLSelectElement).value).toBe(","),
    );
    expect((screen.getByLabelText("Date format") as HTMLSelectElement).value).toBe("MM/DD/YYYY");
    expect(
      within(screen.getByRole("table", { name: "CSV preview" })).getByText(
        "Date;Details;Debit;Credit",
      ),
    ).toBeTruthy();
    void card;
  });

  it("keeps the status and Reconcile button when the dialog is cancelled", async () => {
    const user = userEvent.setup();
    renderPage();
    await importChecking(user);
    await choose(user, null);
    expect(screen.getByText("Imported 5, linked 0, skipped 0, not read 2.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reconcile Checking Q" })).toBeTruthy();
  });

  it("previews at most 5 rows of a longer CSV", async () => {
    const user = userEvent.setup();
    renderPage();
    await choose(user, "csv/bad-rows.csv");
    const preview = await screen.findByRole("table", { name: "CSV preview" });
    expect(within(preview).getAllByRole("row")).toHaveLength(5);
  });

  it("shows a commit failure in the alert and still clears busy", async () => {
    const spy = vi.spyOn(t.repos.statements, "commitImport").mockRejectedValue(new Error("boom"));
    const user = userEvent.setup();
    renderPage();
    await choose(user, "ofx/checking-v1.ofx");
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await user.click(screen.getByRole("button", { name: "Review" }));
    await user.click(await screen.findByRole("button", { name: "Import 5 lines" }));
    expect((await screen.findByRole("alert")).textContent).toBe("boom");
    expect(onBusyChange.mock.calls).toEqual([[true], [false]]);
    spy.mockRestore();
  });

  it("omits archived accounts from the Account and Counterpart selects", async () => {
    const ledger = t.repos.ledger;
    const oldSavings = await ledger.insertAccount({
      name: "Old Savings",
      type: "ASSET",
      subtype: "bank",
      parent_id: (await sys("root_asset")).id,
    });
    const oldExpense = await ledger.insertAccount({
      name: "Old Expense",
      type: "EXPENSE",
      parent_id: (await sys("root_expense")).id,
    });
    await ledger.archiveAccount(oldSavings.id);
    await ledger.archiveAccount(oldExpense.id);
    const user = userEvent.setup();
    renderPage();
    await choose(user, "ofx/checking-v1.ofx");
    await screen.findByText("checking-v1.ofx");
    await waitFor(() => expect(accountSelect().options.length).toBeGreaterThan(1));
    expect(Array.from(accountSelect().options).map((o) => o.text)).not.toContain("Old Savings");
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await user.click(screen.getByRole("button", { name: "Review" }));
    const counterpart = (await screen.findByLabelText(
      "Counterpart for line 1",
    )) as HTMLSelectElement;
    expect(Array.from(counterpart.options).map((o) => o.text)).not.toContain("Old Expense");
  });

  it("shows no Reconcile button after a CSV import", async () => {
    const user = userEvent.setup();
    renderPage();
    await mapBankSigned(user);
    await user.click(screen.getByRole("button", { name: "Apply mapping" }));
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await user.click(screen.getByRole("button", { name: "Review" }));
    await user.click(await screen.findByRole("button", { name: "Import 4 lines" }));
    await screen.findByText("Imported 4, linked 0, skipped 0, not read 0.");
    expect(screen.queryByRole("button", { name: /^Reconcile/ })).toBeNull();
  });

  it("preselects the account and fills the form when a CSV is chosen again", async () => {
    const user = userEvent.setup();
    renderPage();
    await mapBankSigned(user);
    await user.click(screen.getByRole("button", { name: "Apply mapping" }));
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await user.click(screen.getByRole("button", { name: "Review" }));
    await user.click(await screen.findByRole("button", { name: "Import 4 lines" }));
    await screen.findByText("Imported 4, linked 0, skipped 0, not read 0.");
    await choose(user, "csv/bank-signed.csv");
    await waitFor(() => expect(accountSelect().value).toBe(String(checking.id)));
    expect((screen.getByLabelText("Date format") as HTMLSelectElement).value).toBe("MM/DD/YYYY");
  });

  it("writes an edited payee and counterpart", async () => {
    const user = userEvent.setup();
    renderPage();
    await choose(user, "ofx/checking-v1.ofx");
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await user.click(screen.getByRole("button", { name: "Review" }));
    await screen.findByRole("button", { name: "Import 5 lines" });
    const row = rowWith("-$45.67");
    const payee = within(row).getByLabelText(/^Payee for line/);
    await user.clear(payee);
    await user.type(payee, "Edited Cafe");
    await user.selectOptions(within(row).getByLabelText(/^Counterpart for line/), "Groceries Q");
    await user.click(screen.getByRole("button", { name: "Import 5 lines" }));
    await screen.findByText("Imported 5, linked 0, skipped 0, not read 2.");
    const payees = await t.db.select<{ name: string }>("SELECT name FROM payees WHERE name = ?", [
      "Edited Cafe",
    ]);
    expect(payees).toEqual([{ name: "Edited Cafe" }]);
    const groceries = (await t.repos.ledger.listAccounts()).find((a) => a.name === "Groceries Q")!;
    expect((await ledgerRows(groceries.id)).map((r) => r.amount_cents)).toEqual([4567]);
  });

  it("shows the uncategorized hint", async () => {
    const user = userEvent.setup();
    renderPage();
    await choose(user, "ofx/checking-v1.ofx");
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await user.click(screen.getByRole("button", { name: "Review" }));
    await screen.findByRole("button", { name: "Import 5 lines" });
    expect(screen.getAllByText("(uncategorized)").length).toBeGreaterThan(0);
  });

  it("shows literal history counts after skipping one line", async () => {
    const user = userEvent.setup();
    renderPage();
    await choose(user, "ofx/checking-v1.ofx");
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await user.click(screen.getByRole("button", { name: "Review" }));
    await screen.findByRole("button", { name: "Import 5 lines" });
    await user.selectOptions(within(rowWith("-$80.00")).getByLabelText(/^Action for line/), "Skip");
    await user.click(screen.getByRole("button", { name: "Import 4 lines" }));
    await screen.findByText("Imported 4, linked 0, skipped 1, not read 2.");
    const history = document.querySelector(".statements-history") as HTMLElement;
    const row = within(history)
      .getAllByRole("row")
      .find((r) => (r.textContent ?? "").includes("checking-v1.ofx"))!;
    const cells = within(row)
      .getAllByRole("cell")
      .map((c) => c.textContent);
    expect(cells.slice(4, 8)).toEqual(["4", "0", "1", "2"]);

    // A re-import skips the 4 imported and 1 skipped lines: Skipped = ignored + skipped.
    await choose(user, "ofx/checking-v1.ofx");
    await user.click(screen.getByRole("button", { name: "Review" }));
    await user.click(await screen.findByRole("button", { name: "Import 0 lines" }));
    await screen.findByText("Imported 0, linked 0, skipped 5, not read 2.");
    const rows = within(history)
      .getAllByRole("row")
      .filter((r) => (r.textContent ?? "").includes("checking-v1.ofx"))
      .map((r) =>
        within(r)
          .getAllByRole("cell")
          .slice(4, 8)
          .map((c) => c.textContent)
          .join(","),
      )
      .sort();
    expect(rows).toEqual(["0,0,5,2", "4,0,1,2"]);
  });
});
