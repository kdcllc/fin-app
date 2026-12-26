// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DatabaseLockedError, type QuickbooksFileInput } from "../src/core";
import { QuickBooksPage } from "../src/pages/QuickBooksPage";
import { readQuickbooksFile } from "../src/quickbooks-files";
import { Sidebar } from "../src/shell/Sidebar";
import { openTestDb, type TestDb } from "./support/test-db";

const readStatementFileMock = vi.fn<(path: string) => Promise<Uint8Array>>();
const readWorkbookMock = vi.fn<(path: string) => Promise<unknown>>();

vi.mock("../src/statement-file", () => ({
  readStatementFile: (path: string) => readStatementFileMock(path),
}));

vi.mock("../src/workbook-reader", () => ({
  readWorkbook: (path: string) => readWorkbookMock(path),
}));

const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), "./fixtures/quickbooks");

const DESKTOP_FILES = ["qbd-lists.iif", "qbd-account-listing.csv", "qbd-journal.csv"];

/** A small Journal export naming an account absent from the lists, plus a line after TOTAL. */
const EXTRA_JOURNAL = [
  ",Cedar Lane Bakery",
  ",Journal",
  ',"March 2026"',
  "",
  ",Trans #,Type,Date,Num,Adj,Name,Memo,Account,Debit,Credit",
  ",7,Check,03/01/2026,1003,,Corner Shop,Display case,Mystery Fixtures,80.00,",
  ",,,,,,Corner Shop,Display case,10100 · Checking,,80.00",
  ",,,,,,,,,80.00,80.00",
  "",
  "TOTAL,,,,,,,,,80.00,80.00",
  ",,,,,,Corner Shop,Stray line after the total,Rent,12.00,",
  "",
].join("\n");

const INLINE: Record<string, string> = { "/in/extra-journal.csv": EXTRA_JOURNAL };

function fixturePath(name: string): string {
  return `/qb/${name}`;
}

async function readFixture(path: string): Promise<QuickbooksFileInput> {
  const name = path.split("/").pop() as string;
  if (path in INLINE) return { name, kind: "text", text: INLINE[path] };
  if (name === "too-big.csv") throw new Error("file is larger than the 10 MB read limit");
  return { name, kind: "text", text: readFileSync(resolve(FIXTURES, name), "utf8") };
}

describe("QuickBooksPage", () => {
  let t: TestDb;
  let backup: ReturnType<typeof vi.fn<() => Promise<void>>>;
  let linksAtBackup: number[];

  beforeEach(() => {
    t = openTestDb();
    linksAtBackup = [];
    backup = vi.fn(async () => {
      linksAtBackup.push((await t.repos.quickbooks.listAccountLinks()).length);
    });
  });

  afterEach(() => {
    cleanup();
    t.close();
  });

  function renderPage(paths: string[]) {
    const pickFiles = vi.fn(async () => paths);
    render(
      <QuickBooksPage
        repos={t.repos}
        pickFiles={pickFiles}
        readFile={readFixture}
        backup={backup}
      />,
    );
    return { pickFiles };
  }

  async function pickAndReview(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole("button", { name: "Choose files" }));
    await user.click(screen.getByRole("button", { name: "Review import" }));
    return screen.findByRole("heading", { level: 2, name: "Review import" });
  }

  function importButton(): HTMLButtonElement {
    return screen.getByRole("button", { name: /^Back up and import/ }) as HTMLButtonElement;
  }

  it("has no QuickBooks entry in the sidebar; QuickBooks files go through Import", () => {
    render(
      <Sidebar
        activePageId="dashboard"
        collapsed={false}
        bookMode="local"
        onSelectPage={() => undefined}
        onToggleCollapsed={() => undefined}
        onOpenSearch={() => undefined}
      />,
    );
    const data = screen.getByRole("group", { name: "Data" });
    const labels = within(data)
      .getAllByRole("button")
      .filter((b) => !b.classList.contains("nav-group__toggle"))
      .map((b) => b.textContent);
    expect(labels).toEqual(["Import", "Export", "Manage Entities"]);
  });

  it("picks files, reviews the plan and imports after a backup", async () => {
    const user = userEvent.setup();
    renderPage(DESKTOP_FILES.map(fixturePath));
    expect(screen.getByRole("heading", { level: 1, name: "QuickBooks" })).toBeTruthy();
    expect(screen.getByText("Import one QuickBooks company per fin-app book.")).toBeTruthy();
    expect(screen.getByText(/Lists to IIF Files/)).toBeTruthy();
    expect(screen.getByText(/Reports › Account List/)).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Review import" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect((screen.getByRole("radio", { name: "Full history" }) as HTMLInputElement).checked).toBe(
      true,
    );

    await user.click(screen.getByRole("button", { name: "Choose files" }));
    const chosen = screen.getByRole("list", { name: "Chosen files" });
    expect(
      within(chosen)
        .getAllByRole("listitem")
        .map((li) => li.firstChild?.textContent),
    ).toEqual(DESKTOP_FILES);
    await user.click(screen.getByRole("button", { name: "Review import" }));
    const heading = await screen.findByRole("heading", { level: 2, name: "Review import" });
    await waitFor(() => expect(document.activeElement).toBe(heading));

    expect(
      screen.getByText(/^Accounts: 19 to create, 0 to match, 0 already imported, 1 skipped\.$/),
    ).toBeTruthy();
    expect(
      screen.getByText(/^Transactions: 4 new, 0 already imported, 0 possible duplicates/),
    ).toBeTruthy();
    const filesRead = screen.getByRole("list", { name: "Files read" });
    expect(within(filesRead).getByText("qbd-journal.csv — Journal")).toBeTruthy();
    expect(within(filesRead).getByText("qbd-account-listing.csv — Account list")).toBeTruthy();

    // Sub-accounts are indented by depth through a data attribute.
    const savings = screen.getByText("Checking:Savings");
    expect(savings.getAttribute("data-depth")).toBe("1");
    // A non-posting account is read-only with its reason.
    expect(screen.getByText("non-posting accounts hold no balance")).toBeTruthy();
    // A hidden QuickBooks account is created closed.
    expect(screen.getByText("Will be created closed (inactive in QuickBooks).")).toBeTruthy();

    const button = importButton();
    expect(button.textContent).toBe("Back up and import 4 transactions");
    expect(button.disabled).toBe(false);
    await user.click(button);

    await screen.findByRole("heading", { level: 2, name: "Import complete" });
    const summary = screen.getByRole("list", { name: "Import summary" });
    expect(within(summary).getByText("Accounts: 19 created, 0 matched.")).toBeTruthy();
    expect(
      within(summary).getByText("Transactions: 4 imported, 0 linked, 0 already imported."),
    ).toBeTruthy();
    expect(backup).toHaveBeenCalledTimes(1);
    // Backup ran before the commit wrote anything.
    expect(linksAtBackup).toEqual([0]);
    expect((await t.repos.quickbooks.listAccountLinks()).length).toBe(19);

    await user.click(screen.getByRole("button", { name: "Import more files" }));
    await screen.findByRole("heading", { level: 2, name: "Choose files" });
    expect(screen.queryByRole("list", { name: "Chosen files" })).toBeNull();
  });

  it("blocks the import until an account with no QuickBooks type gets one", async () => {
    const user = userEvent.setup();
    renderPage([...DESKTOP_FILES.map(fixturePath), "/in/extra-journal.csv"]);
    await pickAndReview(user);

    expect(screen.getByText(/Choose a type — QuickBooks did not give a usable type/)).toBeTruthy();
    expect(importButton().disabled).toBe(true);
    expect(
      screen.getByText(/Choose a type for 1 account before importing: Mystery Fixtures/),
    ).toBeTruthy();

    await user.selectOptions(screen.getByRole("combobox", { name: "Type for Mystery Fixtures" }), [
      "EXPENSE",
    ]);
    expect(importButton().disabled).toBe(false);
    expect(screen.queryByText(/Choose a type for 1 account/)).toBeNull();

    await user.click(importButton());
    await screen.findByRole("heading", { level: 2, name: "Import complete" });
    const created = (await t.repos.ledger.listAccounts()).find(
      (a) => a.name === "Mystery Fixtures",
    );
    expect(created?.type).toBe("EXPENSE");
  });

  it("lists a record found after the report total as a line not imported", async () => {
    const user = userEvent.setup();
    renderPage([...DESKTOP_FILES.map(fixturePath), "/in/extra-journal.csv"]);
    await pickAndReview(user);

    const table = screen.getByRole("table", { name: "Lines not imported" });
    const stray = within(table).getByText(/Stray line after the total/);
    const row = stray.closest("tr") as HTMLTableRowElement;
    expect(within(row).getByText("extra-journal.csv")).toBeTruthy();
    expect(within(row).getByText("Not imported")).toBeTruthy();
    // Column notes are information, not errors.
    expect(within(table).getAllByText("Information").length).toBeGreaterThan(0);
  });

  it("shows the check number of each new transaction in the review", async () => {
    const user = userEvent.setup();
    renderPage([...DESKTOP_FILES.map(fixturePath), "/in/extra-journal.csv"]);
    await pickAndReview(user);

    const table = screen.getByRole("table", { name: "New transactions" });
    const headers = within(table)
      .getAllByRole("columnheader")
      .map((h) => h.textContent);
    expect(headers).toContain("Check #");
    const row = within(table)
      .getAllByRole("row")
      .find((r) => within(r).queryByText("2026-03-01") !== null);
    expect(row).toBeTruthy();
    expect(within(row as HTMLElement).getByText("1003")).toBeTruthy();
  });

  it("shows the stored check number of the fin-app side of a possible duplicate", async () => {
    const user = userEvent.setup();
    const rootAsset = await t.repos.ledger.getSystemAccount("root_asset");
    const rootIncome = await t.repos.ledger.getSystemAccount("root_income");
    const checking = await t.repos.ledger.insertAccount({
      name: "Checking",
      type: "ASSET",
      subtype: "bank",
      parent_id: rootAsset!.id,
    });
    const sales = await t.repos.ledger.insertAccount({
      name: "Old Sales",
      type: "INCOME",
      parent_id: rootIncome!.id,
    });
    await t.repos.ledger.insertTransaction({
      date: "2026-01-16",
      memo: "Cafe deposit",
      check_number: "9001",
      splits: [
        { account_id: checking.id, amount_cents: 123456 },
        { account_id: sales.id, amount_cents: -123456 },
      ],
    });
    await t.repos.ledger.insertTransaction({
      date: "2026-03-01",
      memo: "Shop",
      splits: [
        { account_id: checking.id, amount_cents: -8000 },
        { account_id: sales.id, amount_cents: 8000 },
      ],
    });
    renderPage([...DESKTOP_FILES.map(fixturePath), "/in/extra-journal.csv"]);
    await pickAndReview(user);
    const dupTable = screen.getByRole("table", { name: "Possible duplicates" });
    expect(within(dupTable).getByText(/\(check 9001\)/)).toBeTruthy();
    expect(within(dupTable).getByText(/\(check 1003\)/)).toBeTruthy();
  });

  it("renders the New transactions rows only while the list is open", async () => {
    const user = userEvent.setup();
    renderPage([...DESKTOP_FILES.map(fixturePath), "/in/extra-journal.csv"]);
    await pickAndReview(user);
    expect(screen.getByRole("table", { name: "New transactions" })).toBeTruthy();
    await user.click(screen.getByText(/^New transactions \(/));
    expect(screen.queryByRole("table", { name: "New transactions" })).toBeNull();
    await user.click(screen.getByText(/^New transactions \(/));
    expect(screen.getByRole("table", { name: "New transactions" })).toBeTruthy();
  });

  it("sends the duplicate Import/Link choice to the commit", async () => {
    const user = userEvent.setup();
    const rootAsset = await t.repos.ledger.getSystemAccount("root_asset");
    const rootIncome = await t.repos.ledger.getSystemAccount("root_income");
    const checking = await t.repos.ledger.insertAccount({
      name: "Checking",
      type: "ASSET",
      subtype: "bank",
      parent_id: rootAsset!.id,
    });
    const sales = await t.repos.ledger.insertAccount({
      name: "Old Sales",
      type: "INCOME",
      parent_id: rootIncome!.id,
    });
    await t.repos.ledger.insertTransaction({
      date: "2026-01-16",
      memo: "Cafe deposit",
      splits: [
        { account_id: checking.id, amount_cents: 123456 },
        { account_id: sales.id, amount_cents: -123456 },
      ],
    });

    renderPage(DESKTOP_FILES.map(fixturePath));
    await pickAndReview(user);

    const dupTable = screen.getByRole("table", { name: "Possible duplicates" });
    const rows = within(dupTable).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(1);
    expect(within(rows[0]).getByText("2026-01-15")).toBeTruthy();
    expect(within(rows[0]).getByText("2026-01-16")).toBeTruthy();
    expect(within(rows[0]).getAllByText(/1,234\.56/).length).toBeGreaterThanOrEqual(2);
    const action = within(rows[0]).getByRole("combobox") as HTMLSelectElement;
    expect(action.value).toBe("link");
    expect(importButton().textContent).toBe("Back up and import 3 transactions");

    await user.selectOptions(action, ["import"]);
    expect(importButton().textContent).toBe("Back up and import 4 transactions");
    await user.click(importButton());

    await screen.findByRole("heading", { level: 2, name: "Import complete" });
    expect(screen.getByText("Accounts: 18 created, 1 matched.")).toBeTruthy();
    expect(
      screen.getByText("Transactions: 4 imported, 0 linked, 0 already imported."),
    ).toBeTruthy();
  });

  it("offers only Import for a duplicate whose matched account is switched to Create new", async () => {
    const user = userEvent.setup();
    const rootAsset = await t.repos.ledger.getSystemAccount("root_asset");
    const rootIncome = await t.repos.ledger.getSystemAccount("root_income");
    const checking = await t.repos.ledger.insertAccount({
      name: "Checking",
      type: "ASSET",
      subtype: "bank",
      parent_id: rootAsset!.id,
    });
    const sales = await t.repos.ledger.insertAccount({
      name: "Old Sales",
      type: "INCOME",
      parent_id: rootIncome!.id,
    });
    await t.repos.ledger.insertTransaction({
      date: "2026-01-16",
      memo: "Cafe deposit",
      splits: [
        { account_id: checking.id, amount_cents: 123456 },
        { account_id: sales.id, amount_cents: -123456 },
      ],
    });

    renderPage(DESKTOP_FILES.map(fixturePath));
    await pickAndReview(user);

    const dupTable = screen.getByRole("table", { name: "Possible duplicates" });
    const row = within(dupTable).getAllByRole("row")[1];
    const action = within(row).getByRole("combobox") as HTMLSelectElement;
    // Precondition: while Checking is matched, the duplicate links by default.
    expect(action.value).toBe("link");
    expect(importButton().textContent).toBe("Back up and import 3 transactions");

    await user.selectOptions(
      screen.getByRole("combobox", { name: "fin-app account for Checking" }),
      ["create"],
    );
    const options = within(action)
      .getAllByRole("option")
      .map((option) => option.textContent);
    expect(options).toEqual(["Import as new"]);
    expect(action.value).toBe("import");
    expect(
      within(row).getByText(/not on the accounts you chose, so it can only be imported/),
    ).toBeTruthy();
    expect(importButton().textContent).toBe("Back up and import 4 transactions");

    await user.click(importButton());
    await screen.findByRole("heading", { level: 2, name: "Import complete" });
    expect(screen.getByText("Accounts: 19 created, 0 matched.")).toBeTruthy();
    expect(
      screen.getByText("Transactions: 4 imported, 0 linked, 0 already imported."),
    ).toBeTruthy();
  });

  it("notes a closed fin-app account with the same name and type", async () => {
    const user = userEvent.setup();
    const rootExpense = await t.repos.ledger.getSystemAccount("root_expense");
    const rent = await t.repos.ledger.insertAccount({
      name: "Rent",
      type: "EXPENSE",
      parent_id: rootExpense!.id,
    });
    await t.repos.ledger.archiveAccount(rent.id);

    renderPage(DESKTOP_FILES.map(fixturePath));
    await pickAndReview(user);

    const select = screen.getByRole("combobox", { name: "fin-app account for Rent" });
    expect((select as HTMLSelectElement).value).toBe("create");
    expect(within(select).getByRole("option", { name: "Rent (closed)" })).toBeTruthy();
    const row = select.closest("tr") as HTMLTableRowElement;
    expect(within(row).getByText(/A closed fin-app account “Rent” has the same name/)).toBeTruthy();

    await user.selectOptions(select, [String(rent.id)]);
    expect(within(row).queryByText(/A closed fin-app account/)).toBeNull();
  });

  it("needs an opening balance date in Accounts + opening balances mode", async () => {
    const user = userEvent.setup();
    renderPage(DESKTOP_FILES.map(fixturePath));
    await user.click(screen.getByRole("button", { name: "Choose files" }));
    await user.click(screen.getByRole("radio", { name: "Accounts + opening balances" }));

    expect(screen.getByText(/would count balances twice/)).toBeTruthy();
    const date = screen.getByRole("textbox", { name: /Opening balance date/ }) as HTMLInputElement;
    expect(date.value).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const review = screen.getByRole("button", { name: "Review import" }) as HTMLButtonElement;
    expect(review.disabled).toBe(false);

    await user.clear(date);
    await user.tab();
    expect(review.disabled).toBe(true);
    expect(screen.getByText("Choose an opening balance date.")).toBeTruthy();

    await user.type(date, "2026-01-01");
    await user.tab();
    expect(review.disabled).toBe(false);
    await user.click(review);
    await screen.findByRole("heading", { level: 2, name: "Review import" });
    expect(screen.getByText(/^Accounts \+ opening balances on 2026-01-01\./)).toBeTruthy();
  });

  it("shows a read error naming the file and stays on the pick step", async () => {
    const user = userEvent.setup();
    renderPage([fixturePath("qbd-lists.iif"), "/qb/too-big.csv"]);
    await user.click(screen.getByRole("button", { name: "Choose files" }));
    await user.click(screen.getByRole("button", { name: "Review import" }));

    expect(
      await screen.findByText(
        "Could not read too-big.csv: file is larger than the 10 MB read limit",
      ),
    ).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: "Choose files" })).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Remove too-big.csv" }));
    await user.click(screen.getByRole("button", { name: "Review import" }));
    await screen.findByRole("heading", { level: 2, name: "Review import" });
  });

  it("keeps the review when the commit fails", async () => {
    const user = userEvent.setup();
    const commit = vi
      .spyOn(t.repos.quickbooks, "commitImport")
      .mockRejectedValueOnce(new DatabaseLockedError("database is locked"));
    renderPage(DESKTOP_FILES.map(fixturePath));
    await pickAndReview(user);

    await user.click(importButton());
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/Database is locked by another program/);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(backup).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("heading", { level: 2, name: "Review import" })).toBeTruthy();
    expect(importButton().disabled).toBe(false);
  });

  it("stops before the commit when the backup fails", async () => {
    const user = userEvent.setup();
    backup.mockRejectedValueOnce(new Error("disk full"));
    renderPage(DESKTOP_FILES.map(fixturePath));
    await pickAndReview(user);

    await user.click(importButton());
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Backup failed — nothing was imported: disk full",
    );
    expect((await t.repos.quickbooks.listAccountLinks()).length).toBe(0);
    expect(screen.getByRole("heading", { level: 2, name: "Review import" })).toBeTruthy();
  });
});

describe("readQuickbooksFile", () => {
  beforeEach(() => {
    readStatementFileMock.mockReset();
    readWorkbookMock.mockReset();
  });

  it("reads .xlsx (any case) through the workbook reader", async () => {
    const workbook = { sheets: [] };
    readWorkbookMock.mockResolvedValue(workbook);
    await expect(readQuickbooksFile("C:\\exports\\Journal.XLSX")).resolves.toEqual({
      name: "Journal.XLSX",
      kind: "workbook",
      workbook,
    });
    expect(readWorkbookMock).toHaveBeenCalledWith("C:\\exports\\Journal.XLSX");
    expect(readStatementFileMock).not.toHaveBeenCalled();
  });

  it("reads IIF and CSV files as decoded text", async () => {
    readStatementFileMock.mockResolvedValue(new TextEncoder().encode("!ACCNT\tNAME\n"));
    await expect(readQuickbooksFile("/exports/lists.iif")).resolves.toEqual({
      name: "lists.iif",
      kind: "text",
      text: "!ACCNT\tNAME\n",
    });
    expect(readWorkbookMock).not.toHaveBeenCalled();
  });

  it("rethrows a read error with the file name", async () => {
    readStatementFileMock.mockRejectedValue("file exceeds the 10 MB limit");
    await expect(readQuickbooksFile("/exports/journal.csv")).rejects.toThrow(
      "Could not read journal.csv: file exceeds the 10 MB limit",
    );
  });
});
