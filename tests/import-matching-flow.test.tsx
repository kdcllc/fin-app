// @vitest-environment jsdom
/**
 * Import matching flows over a real temp book (better-sqlite3 + production migrations).
 * One test per user story: the Statements page (CSV and PDF) and the spreadsheet import
 * share payee matching and the learned alias; the register shows what was posted.
 * Every name, amount and date is invented.
 */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { LedgerAccount, PdfPort, PdfTextDocument, PdfTextPage, PdfTextRun } from "../src/core";
import type { RawWorkbookPayload } from "../src/xlsx-reader";
import { ImportPage } from "../src/pages/ImportPage";
import { RegisterPage } from "../src/pages/RegisterPage";
import { StatementsPage } from "../src/pages/StatementsPage";
import { openTestDb, type TestDb } from "./support/test-db";

vi.mock("../src/import-archive", () => ({
  archiveImportFile: vi.fn(async () => ({
    archivedPath: "/archive/statements/file",
    sha256: "a".repeat(64),
    deduplicated: false,
  })),
}));

let t: TestDb;
let checking: LedgerAccount;
let savings: LedgerAccount;

type Root = "root_asset" | "root_expense" | "root_income";
async function sys(role: Root) {
  const account = await t.repos.ledger.getSystemAccount(role);
  if (account === null) throw new Error(`missing ${role}`);
  return account;
}
async function addAccount(name: string, type: "EXPENSE" | "INCOME") {
  return t.repos.ledger.insertAccount({
    name,
    type,
    parent_id: (await sys(type === "INCOME" ? "root_income" : "root_expense")).id,
  });
}
const payeeNames = async () =>
  (await t.repos.payees.list({ includeArchived: true })).map((p) => p.name).sort();
const aliasKeys = async () =>
  (await t.db.select<{ alias_key: string }>("SELECT alias_key FROM payee_aliases", [])).map(
    (a) => a.alias_key,
  );

/**
 * A register opens on the current month. These tests use older dates, so this clicks "Show all
 * dates" as soon as that button is enabled, once per open register (`count` of them).
 */
let showAllEpoch = 0;
afterEach(() => {
  showAllEpoch += 1; // a waiter left over from one test must not click in the next
});

function showAllDatesSoon(count = 1) {
  const epoch = showAllEpoch;
  void waitFor(
    () => {
      if (epoch !== showAllEpoch) return;
      const enabled = screen
        .getAllByRole("button", { name: "Show all dates", hidden: true })
        .filter((b) => !(b as HTMLButtonElement).disabled);
      if (enabled.length < count) throw new Error("Show all dates is not ready");
      enabled.forEach((b) => fireEvent.click(b));
    },
    { timeout: 4000 },
  ).catch(() => {});
}

beforeEach(async () => {
  t = openTestDb();
  checking = await t.repos.ledger.insertAccount({
    name: "Checking Q",
    type: "ASSET",
    subtype: "bank",
    parent_id: (await sys("root_asset")).id,
  });
  savings = await t.repos.ledger.insertAccount({
    name: "Savings Q",
    type: "ASSET",
    subtype: "savings",
    parent_id: (await sys("root_asset")).id,
  });
});

afterEach(() => {
  cleanup();
  t.close();
});

// ---------------------------------------------------------------------------
// Statements page driven by an invented CSV

function renderCsv(csv: string) {
  return render(
    <StatementsPage
      repos={t.repos}
      pickStatementPath={async () => "/invented/may.csv"}
      readFile={async () => new TextEncoder().encode(csv)}
    />,
  );
}

/** Opens the file, maps the three columns when asked, and picks the account. */
async function openCsv(user: ReturnType<typeof userEvent.setup>, account: string) {
  await user.click(screen.getByRole("button", { name: "Choose statement file…" }));
  const dateColumn = await screen.findByLabelText("Date column");
  await user.selectOptions(dateColumn, "Date");
  await user.selectOptions(screen.getByLabelText("Date format"), "MM/DD/YYYY");
  await user.selectOptions(screen.getByLabelText("Description column"), "Description");
  await user.selectOptions(screen.getByLabelText("Amount column"), "Amount");
  await user.click(screen.getByRole("button", { name: "Apply mapping" }));
  await user.selectOptions(await screen.findByLabelText("Import into"), account);
  await screen.findByLabelText("Action for line 1");
}

const payeeOf = (n: number) => screen.getByLabelText(`Payee for line ${n}`) as HTMLInputElement;
const accountSelect = () => screen.getByLabelText("Import into") as HTMLSelectElement;
const lineRows = () =>
  within(document.querySelector(".statements-lines") as HTMLElement)
    .getAllByRole("row")
    .slice(1);

describe("statement import: near match, account change and a remembered alias", () => {
  const FIRST =
    "Date,Description,Amount\n05/01/2031,SQ *LARKSPUR NURSERY 4417,-31.10\n05/02/2031,BRINDLE 88,-12.00\n";
  const SECOND = "Date,Description,Amount\n06/03/2031,BRINDLE 91,-8.25\n";

  beforeEach(async () => {
    await t.repos.payees.insert({ name: "Larkspur Nursery" });
    await t.repos.payees.insert({ name: "Brindle Books" });
  });

  it("posts a near match to the existing payee, remembers only the payee the user set, and shows Remembered next time", async () => {
    const user = userEvent.setup();
    const before = await payeeNames();
    renderCsv(FIRST);
    await openCsv(user, "Checking Q");
    // The near match is filled in; the unknown name stays as written.
    expect(payeeOf(1).value).toBe("Larkspur Nursery");
    expect(within(lineRows()[0]).getByText("Matched")).toBeTruthy();
    expect(payeeOf(2).value).toBe("BRINDLE 88");
    expect(within(lineRows()[1]).getByText("New payee")).toBeTruthy();

    // The user edits line 2, then changes the account: the edit stays.
    await user.clear(payeeOf(2));
    await user.type(payeeOf(2), "Brindle Books");
    await user.selectOptions(accountSelect(), "Savings Q");
    await screen.findByLabelText("Action for line 1");
    expect(accountSelect().selectedOptions[0]!.textContent).toBe("Savings Q");
    expect(payeeOf(1).value).toBe("Larkspur Nursery");
    expect(payeeOf(2).value).toBe("Brindle Books");

    await user.click(screen.getByRole("button", { name: "Import 2 transactions" }));
    await screen.findByText(/^Imported 2, linked 0/);

    // Ledger: both lines went to Savings Q, each to its existing payee.
    const posted = await t.db.select<{ payee: string; amount_cents: number }>(
      `SELECT p.name AS payee, s.amount_cents AS amount_cents FROM splits s
         JOIN transactions x ON x.id = s.transaction_id JOIN payees p ON p.id = x.payee_id
        WHERE s.account_id = ? ORDER BY x.date`,
      [savings.id],
    );
    expect(posted).toEqual([
      { payee: "Larkspur Nursery", amount_cents: -3110 },
      { payee: "Brindle Books", amount_cents: -1200 },
    ]);
    const onChecking = await t.db.select("SELECT id FROM splits WHERE account_id = ?", [
      checking.id,
    ]);
    expect(onChecking).toHaveLength(0);
    // No payee was added; only the name the user chose is remembered.
    expect(await payeeNames()).toEqual(before);
    expect(await aliasKeys()).toEqual(["brindle"]);

    // A second statement with the same name is planned with the alias.
    cleanup();
    renderCsv(SECOND);
    await openCsv(user, "Savings Q");
    expect(payeeOf(1).value).toBe("Brindle Books");
    expect(within(lineRows()[0]).getByText("Remembered")).toBeTruthy();
  });

  it("uses the learned alias in the spreadsheet import and posts to the same payee", async () => {
    const user = userEvent.setup();
    renderCsv(FIRST);
    await openCsv(user, "Checking Q");
    await user.clear(payeeOf(2));
    await user.type(payeeOf(2), "Brindle Books");
    await user.click(screen.getByRole("button", { name: "Import 2 transactions" }));
    await screen.findByText(/^Imported 2, linked 0/);
    cleanup();

    const before = await payeeNames();
    await renderSheet([["BRINDLE 55", "01/12 $7.31"]]);
    expect(field("Payee", "R2C2").value).toBe("Brindle Books");
    expect(
      within(field("Payee", "R2C2").closest("tr") as HTMLElement).getByText("Remembered"),
    ).toBeTruthy();
    await commitSheet();
    expect(await payeeNames()).toEqual(before);
    expect((await sheetPosted("R2C2")).map((r) => r.payee)).toEqual(["Brindle Books"]);
  });
});

describe("statement import: income category", () => {
  it("posts an income category chosen for a line and shows it as the transfer in the register", async () => {
    const refunds = await addAccount("Refunds Q", "INCOME");
    const user = userEvent.setup();
    renderCsv("Date,Description,Amount\n05/01/2031,QUIB LTD,31.10\n");
    await openCsv(user, "Checking Q");
    await user.click(screen.getByLabelText("Category for line 1"));
    const income = await screen.findByRole("group", { name: "Income" });
    await user.click(within(income).getByText("Refunds Q"));
    await user.click(screen.getByRole("button", { name: "Import 1 transaction" }));
    await screen.findByText(/^Imported 1, linked 0/);
    expect(
      await t.db.select("SELECT amount_cents FROM splits WHERE account_id = ?", [refunds.id]),
    ).toEqual([{ amount_cents: -3110 }]);
    cleanup();
    render(<RegisterPage repos={t.repos} initialAccountId={checking.id} />);
    showAllDatesSoon();
    const row = (await screen.findByText("QUIB LTD")).closest("tr") as HTMLElement;
    expect(within(row).getByText("Refunds Q")).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// Spreadsheet import

const readWorkbookMock = vi.fn();

function workbook(entries: string[][]): RawWorkbookPayload {
  const rows = [["Payee", "Jan", "Feb"], ...entries];
  return {
    fileSha256: "file-hash-flow",
    sheets: [
      {
        name: "2026",
        rows,
        nonEmptyCells: rows.flatMap((cells, r) =>
          cells.flatMap((value, c) => (value === "" ? [] : [{ row: r + 1, col: c + 1, value }])),
        ),
      },
    ],
    warnings: [],
  };
}

async function renderSheet(entries: string[][]) {
  readWorkbookMock.mockResolvedValue(workbook(entries));
  const user = userEvent.setup();
  render(
    <ImportPage
      repos={t.repos}
      pickWorkbookPath={async () => "/invented/sheet.xlsx"}
      readWorkbook={readWorkbookMock}
    />,
  );
  await user.click(screen.getByRole("button", { name: "Choose workbook" }));
  await screen.findByLabelText(/^Payee for 2026!R2C2/);
  return user;
}

const field = (column: "Payee" | "Category" | "Account", coord: string) =>
  screen.getByLabelText(`${column} for 2026!${coord}#1`) as HTMLInputElement;

async function commitSheet() {
  await userEvent.setup().click(screen.getByRole("button", { name: "Commit import" }));
  return screen.findByText(/^Imported \d+ rows/);
}

async function sheetPosted(coord: string) {
  const [, row, col] = /^R(\d+)C(\d+)$/.exec(coord) ?? [];
  return t.db.select<{ payee: string; account_id: number }>(
    `SELECT p.name AS payee, a.id AS account_id
       FROM transactions x JOIN payees p ON p.id = x.payee_id
       JOIN splits s ON s.transaction_id = x.id AND s.account_id <> x.import_account_id
       JOIN accounts a ON a.id = s.account_id
      WHERE x.source_row = ? AND x.source_col = ?`,
    [Number(row), Number(col)],
  );
}

describe("spreadsheet import", () => {
  beforeEach(() => {
    readWorkbookMock.mockReset();
  });

  it("posts an income category chosen in the import and shows it as the transfer in the register", async () => {
    const refunds = await addAccount("Refunds Q", "INCOME");
    const user = await renderSheet([["Quib Ltd", "01/12 $7.31"]]);
    await user.click(field("Category", "R2C2"));
    const income = await screen.findByRole("group", { name: "Income" });
    await user.click(within(income).getByText("Refunds Q"));
    await commitSheet();
    expect((await sheetPosted("R2C2")).map((r) => r.account_id)).toEqual([refunds.id]);

    const importedInto = await t.db.select<{ account_id: number }>(
      "SELECT DISTINCT s.account_id AS account_id FROM splits s WHERE s.account_id <> ?",
      [refunds.id],
    );
    expect(importedInto).toHaveLength(1);
    cleanup();
    render(<RegisterPage repos={t.repos} initialAccountId={importedInto[0].account_id} />);
    showAllDatesSoon();
    const row = (await screen.findByText("Quib Ltd")).closest("tr") as HTMLElement;
    expect(within(row).getByText("Refunds Q")).toBeTruthy();
    expect(within(row).getByTestId("decrease-1").textContent).toBe("$7.31");
  });

  it("posts a row named acme to the live payee when an archived ACME and a live Acme exist", async () => {
    const old = await t.repos.payees.insert({ name: "ACME" });
    await t.repos.payees.archive(old.id);
    const live = await t.repos.payees.insert({ name: "Acme" });
    const before = await payeeNames();
    await renderSheet([["acme", "01/12 $7.31"]]);
    expect(field("Payee", "R2C2").value).toBe("Acme");
    await commitSheet();
    const rows = await t.db.select<{ payee_id: number }>(
      "SELECT payee_id FROM transactions WHERE source_row = 2 AND source_col = 2",
      [],
    );
    expect(rows).toEqual([{ payee_id: live.id }]);
    expect(await payeeNames()).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// PDF direction: an unsigned amount under a withdrawals heading is money out

function run(text: string, x: number, y: number): PdfTextRun {
  return { text, x, y, width: text.length * 6, height: 10, font_size: 10 };
}
const X = { date: 40, desc: 120, amt: 400 };

/** Invented text PDF: Deposits (unsigned 90.00) then ATM and Cash Withdrawals (unsigned 40.00). */
function sectionedPdf(): PdfTextDocument {
  const header = (y: number) => [
    run("Date", X.date, y),
    run("Description", X.desc, y),
    run("Amount", X.amt, y),
  ];
  const runs: PdfTextRun[] = [
    run("Invented Harbor Bank", 40, 20),
    run("Statement Period 03/01/2031 - 03/31/2031", 40, 50),
    run("Beginning Balance", X.desc, 90),
    run("100.00", 480, 90),
    run("Deposits and Additions", X.desc, 130),
    ...header(170),
    run("03/04/2031", X.date, 210),
    run("ALPHA PAY", X.desc, 210),
    run("90.00", X.amt, 210),
    run("ATM and Cash Withdrawals", X.desc, 280),
    ...header(320),
    run("03/06/2031", X.date, 360),
    run("CORNER MACHINE", X.desc, 360),
    run("40.00", X.amt, 360),
    run("Ending Balance", X.desc, 430),
    run("150.00", 480, 430),
  ];
  const page: PdfTextPage = { index: 0, width: 612, height: 792, runs };
  return { page_count: 1, pages: [page], has_text_layer: true, sha256: "cd".repeat(32) };
}

describe("PDF direction", () => {
  it("imports an unsigned amount under ATM and Cash Withdrawals as money out and lowers the balance", async () => {
    const port: PdfPort = {
      extractText: async () => sectionedPdf(),
      renderPage: async () => new Uint8Array(),
      ocrPage: async () => {
        throw new Error("no OCR here");
      },
      ocrStatus: async () => ({ installed: false, dir: "/models", models: [] }),
    };
    const user = userEvent.setup();
    render(
      <StatementsPage
        repos={t.repos}
        pickStatementPath={async () => "/invented/march.pdf"}
        pdfPort={port}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Choose statement file…" }));
    await user.selectOptions(await screen.findByLabelText("Import into"), "Checking Q");
    await screen.findByLabelText("Action for line 1");
    const rows = lineRows();
    expect(rows[0].textContent).toContain("$90.00");
    expect(rows[0].textContent).not.toContain("-$90.00");
    expect(rows[1].textContent).toContain("-$40.00");
    expect(rows[1].textContent).toContain("Money out");

    await user.click(screen.getByRole("button", { name: "Import 2 transactions" }));
    await screen.findByText(/^Imported 2, linked 0/);
    const amounts = await t.db.select<{ amount_cents: number }>(
      "SELECT s.amount_cents AS amount_cents FROM splits s JOIN transactions x ON x.id = s.transaction_id WHERE s.account_id = ? ORDER BY x.date",
      [checking.id],
    );
    expect(amounts).toEqual([{ amount_cents: 9000 }, { amount_cents: -4000 }]);
    // The withdrawal alone takes the balance down by 40.00.
    const balance = await t.db.select<{ total: number }>(
      "SELECT SUM(amount_cents) AS total FROM splits WHERE account_id = ?",
      [checking.id],
    );
    expect(balance[0].total).toBe(5000);
  });
});
