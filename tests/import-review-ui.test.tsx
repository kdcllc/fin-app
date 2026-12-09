// @vitest-environment jsdom
import React from "react";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ImportPage } from "../src/pages/ImportPage";
import { DatabaseLockedError } from "../src/core";
import type { Repositories } from "../src/core";
import type { RawWorkbookPayload } from "../src/xlsx-reader";
import { openTestDb, type TestDb } from "./support/test-db";

const commitSpy = vi.hoisted(() => vi.fn());
vi.mock("../src/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core")>();
  commitSpy.mockImplementation(actual.commitReviewedImport);
  return { ...actual, commitReviewedImport: commitSpy };
});

const readWorkbookMock = vi.fn();
const pickWorkbookPathMock = vi.fn(async () => "/tmp/fixture.xlsx");
const FIXTURES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "./fixtures/excel");

function loadWorkbookFixture(fileName: string): RawWorkbookPayload {
  const path = resolve(FIXTURES_DIR, fileName);
  return JSON.parse(readFileSync(path, "utf8")) as RawWorkbookPayload;
}

function reposWithInjectedCommitFailure(baseRepos: Repositories): Repositories {
  return {
    ...baseRepos,
    // Poison the commit batch right after its first transaction INSERT: the
    // whole batch must roll back, leaving every table unchanged.
    batch(statements) {
      const firstPaymentInsert = statements.findIndex((statement) =>
        statement.sql.trimStart().startsWith("INSERT INTO transactions"),
      );
      const poisoned = [...statements];
      poisoned.splice(firstPaymentInsert + 1, 0, {
        sql: 'INSERT INTO "injected failure after payment insert" DEFAULT VALUES',
        params: [],
      });
      return baseRepos.batch(poisoned);
    },
  };
}

vi.mock("../src/import-archive", () => ({
  archiveImportFile: vi.fn(async () => ({
    archivedPath: "/archive/statements/file",
    sha256: "a".repeat(64),
    deduplicated: false,
  })),
}));

describe("import review UI", () => {
  let t: TestDb;

  beforeEach(async () => {
    t = openTestDb();
    const actualCore = await vi.importActual<typeof import("../src/core")>("../src/core");
    commitSpy.mockReset();
    commitSpy.mockImplementation(actualCore.commitReviewedImport);
    readWorkbookMock.mockReset();
    pickWorkbookPathMock.mockClear();

    const payee = await t.repos.payees.insert({ name: "Power Co" });
    const account = await t.repos.accounts.insert({ name: "Checking", kind: "checking" });
    const category = await t.repos.categories.insert({ name: "utilities" });

    await t.repos.payments.insert({
      payee_id: payee.id,
      account_id: account.id,
      category_id: category.id,
      date: "2026-01-08",
      amount_cents: 4858,
      source: "xlsx",
      source_sheet: "2026",
      source_row: 2,
      source_col: 9,
      occurrence_index: 1,
    });

    readWorkbookMock.mockResolvedValue({
      fileSha256: "file-hash-review-default",
      sheets: [
        {
          name: "2026",
          rows: [
            ["Payee", "Jan", "Feb"],
            ["Power Co", "01/08 $48.58", "not-parseable"],
          ],
          nonEmptyCells: [
            { row: 1, col: 1, value: "Payee" },
            { row: 1, col: 2, value: "Jan" },
            { row: 1, col: 3, value: "Feb" },
            { row: 2, col: 1, value: "Power Co" },
            { row: 2, col: 2, value: "01/08 $48.58" },
            { row: 2, col: 3, value: "not-parseable" },
          ],
        },
      ],
      warnings: [],
    });
  });

  afterEach(() => {
    cleanup();
    t.close();
  });

  async function tableCount(name: string): Promise<number> {
    const rows = await t.db.select<{ count: number }>(`SELECT COUNT(*) AS count FROM ${name}`);
    return rows[0].count;
  }

  it("disables commit until unparsed cells are resolved and potential duplicate decisions are made, without pre-commit writes", async () => {
    const user = userEvent.setup();
    render(
      <ImportPage
        repos={t.repos}
        pickWorkbookPath={pickWorkbookPathMock}
        readWorkbook={readWorkbookMock}
      />,
    );

    const countsBefore = {
      payees: await tableCount("payees"),
      accounts: await tableCount("accounts"),
      categories: await tableCount("accounts WHERE type = 'EXPENSE' AND system_role IS NULL"),
      payments: await tableCount("transactions"),
      importLog: await tableCount("import_log"),
    };

    await user.click(screen.getByRole("button", { name: "Choose workbook" }));

    await screen.findByText(/unparsed cell\(s\) must be fixed or skipped/i);
    await screen.findByText(/potential duplicate row\(s\) require keep\/skip decisions/i);

    const commitButton = screen.getByRole("button", { name: "Commit import" });
    expect((commitButton as HTMLButtonElement).disabled).toBe(true);

    await waitFor(async () => {
      expect(await tableCount("payees")).toBe(countsBefore.payees);
      expect(await tableCount("accounts")).toBe(countsBefore.accounts);
      expect(await tableCount("accounts WHERE type = 'EXPENSE' AND system_role IS NULL")).toBe(
        countsBefore.categories,
      );
      expect(await tableCount("transactions")).toBe(countsBefore.payments);
      expect(await tableCount("import_log")).toBe(countsBefore.importLog);
    });

    await user.click(screen.getByRole("button", { name: "Skip cell" }));
    expect((commitButton as HTMLButtonElement).disabled).toBe(true);

    const duplicateDecision = screen.getByRole("combobox");
    await user.selectOptions(duplicateDecision, "keep");

    await waitFor(() => {
      expect((commitButton as HTMLButtonElement).disabled).toBe(false);
    });

    await waitFor(async () => {
      expect(await tableCount("payees")).toBe(countsBefore.payees);
      expect(await tableCount("accounts")).toBe(countsBefore.accounts);
      expect(await tableCount("accounts WHERE type = 'EXPENSE' AND system_role IS NULL")).toBe(
        countsBefore.categories,
      );
      expect(await tableCount("transactions")).toBe(countsBefore.payments);
      expect(await tableCount("import_log")).toBe(countsBefore.importLog);
    });
  });

  it("surfaces non-empty cells with missing payee labels as unresolved review items with coordinates", async () => {
    readWorkbookMock.mockResolvedValue({
      fileSha256: "file-hash-missing-payee",
      sheets: [
        {
          name: "2026",
          rows: [
            ["Payee", "Jan", "Feb"],
            ["Water Co", "01/09 $10", ""],
            ["", "", "02/09 $11"],
          ],
          nonEmptyCells: [
            { row: 1, col: 1, value: "Payee" },
            { row: 1, col: 2, value: "Jan" },
            { row: 1, col: 3, value: "Feb" },
            { row: 2, col: 1, value: "Water Co" },
            { row: 2, col: 2, value: "01/09 $10" },
            { row: 3, col: 3, value: "02/09 $11" },
          ],
        },
      ],
      warnings: [],
    });

    const user = userEvent.setup();
    render(
      <ImportPage
        repos={t.repos}
        pickWorkbookPath={pickWorkbookPathMock}
        readWorkbook={readWorkbookMock}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Choose workbook" }));

    await screen.findByText("2026!R3C3");
    await screen.findByText(/Missing payee label for non-empty payment cell/i);

    const commitButton = screen.getByRole("button", { name: "Commit import" });
    expect((commitButton as HTMLButtonElement).disabled).toBe(true);

    await user.click(screen.getByRole("button", { name: "Skip cell" }));

    await waitFor(() => {
      expect((commitButton as HTMLButtonElement).disabled).toBe(false);
    });
  });

  it("runs fixture-based happy path: choose file, resolve gates, commit, and persist payments", async () => {
    readWorkbookMock.mockResolvedValue(loadWorkbookFixture("import-review-ui-happy-path.json"));

    const user = userEvent.setup();
    render(
      <ImportPage
        repos={t.repos}
        pickWorkbookPath={pickWorkbookPathMock}
        readWorkbook={readWorkbookMock}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Choose workbook" }));

    await screen.findByText(/unparsed cell\(s\) must be fixed or skipped/i);
    await screen.findByText(/potential duplicate row\(s\) require keep\/skip decisions/i);

    const commitButton = screen.getByRole("button", { name: "Commit import" });
    expect((commitButton as HTMLButtonElement).disabled).toBe(true);

    await user.click(screen.getByRole("button", { name: "Skip cell" }));
    await user.selectOptions(screen.getByRole("combobox"), "skip");

    await waitFor(() => {
      expect((commitButton as HTMLButtonElement).disabled).toBe(false);
    });

    await user.click(commitButton);

    await screen.findByText(
      /Imported 1 rows \(0 exact duplicates skipped, 1 potential duplicates skipped\)/i,
    );

    const payments = await t.repos.payments.list({ from: "2026-01-01", to: "2026-12-31" });
    expect(payments).toHaveLength(2);
    expect(
      payments.some(
        (payment) =>
          payment.date === "2026-02-09" &&
          payment.amount_cents === 4899 &&
          payment.source_sheet === "2026" &&
          payment.source_row === 2 &&
          payment.source_col === 3,
      ),
    ).toBe(true);

    const logs = await t.repos.importLog.list();
    expect(logs).toHaveLength(1);
    expect(logs[0].row_count).toBe(2);
  });

  it("rolls back atomically on injected commit failure (no payment or import_log writes)", async () => {
    readWorkbookMock.mockResolvedValue(loadWorkbookFixture("import-review-ui-happy-path.json"));

    const countsBefore = {
      payees: await tableCount("payees"),
      accounts: await tableCount("accounts"),
      categories: await tableCount("accounts WHERE type = 'EXPENSE' AND system_role IS NULL"),
      payments: await tableCount("transactions"),
      importLog: await tableCount("import_log"),
    };

    const user = userEvent.setup();
    render(
      <ImportPage
        repos={reposWithInjectedCommitFailure(t.repos)}
        pickWorkbookPath={pickWorkbookPathMock}
        readWorkbook={readWorkbookMock}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Choose workbook" }));
    await screen.findByText(/unparsed cell\(s\) must be fixed or skipped/i);
    await screen.findByText(/potential duplicate row\(s\) require keep\/skip decisions/i);

    await user.click(screen.getByRole("button", { name: "Skip cell" }));
    await user.selectOptions(screen.getByRole("combobox"), "keep");

    const commitButton = screen.getByRole("button", { name: "Commit import" });
    await waitFor(() => {
      expect((commitButton as HTMLButtonElement).disabled).toBe(false);
    });

    await user.click(commitButton);
    await screen.findByText(/injected failure after payment insert/i);

    await waitFor(async () => {
      expect(await tableCount("payees")).toBe(countsBefore.payees);
      expect(await tableCount("accounts")).toBe(countsBefore.accounts);
      expect(await tableCount("accounts WHERE type = 'EXPENSE' AND system_role IS NULL")).toBe(
        countsBefore.categories,
      );
      expect(await tableCount("transactions")).toBe(countsBefore.payments);
      expect(await tableCount("import_log")).toBe(countsBefore.importLog);
    });
  });

  it("renders an error state on commit failure: no success message, review rows editable for retry", async () => {
    readWorkbookMock.mockResolvedValue(loadWorkbookFixture("import-review-ui-happy-path.json"));

    const user = userEvent.setup();
    render(
      <ImportPage
        repos={reposWithInjectedCommitFailure(t.repos)}
        pickWorkbookPath={pickWorkbookPathMock}
        readWorkbook={readWorkbookMock}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Choose workbook" }));
    await screen.findByText(/unparsed cell\(s\) must be fixed or skipped/i);

    await user.click(screen.getByRole("button", { name: "Skip cell" }));
    await user.selectOptions(screen.getByRole("combobox"), "keep");

    const commitButton = screen.getByRole("button", { name: "Commit import" });
    await waitFor(() => {
      expect((commitButton as HTMLButtonElement).disabled).toBe(false);
    });

    await user.click(commitButton);
    await screen.findByText(/injected failure after payment insert/i);

    // No success message and the review state is not cleared.
    expect(screen.queryByText(/^Imported \d/)).toBeNull();
    const payeeInputs = screen.getAllByDisplayValue("Power Co") as HTMLInputElement[];
    expect(payeeInputs).toHaveLength(2);
    for (const input of payeeInputs) {
      expect(input.disabled).toBe(false);
    }

    // Rows remain editable: an edit sticks and commit can be retried.
    await user.clear(payeeInputs[0]);
    await user.type(payeeInputs[0], "Power Co LLC");
    expect(payeeInputs[0].value).toBe("Power Co LLC");
    await waitFor(() => {
      expect((commitButton as HTMLButtonElement).disabled).toBe(false);
    });
  });

  it("shows stage-based commit progress with an indeterminate bar during the atomic write", async () => {
    readWorkbookMock.mockResolvedValue(loadWorkbookFixture("import-review-ui-happy-path.json"));

    // Hold the atomic batch open so the "committing" stage is observable.
    let releaseBatch: () => void = () => {};
    const batchGate = new Promise<void>((resolve) => {
      releaseBatch = resolve;
    });
    const gatedRepos: Repositories = {
      ...t.repos,
      async batch(statements) {
        await batchGate;
        return t.repos.batch(statements);
      },
    };

    const user = userEvent.setup();
    render(
      <ImportPage
        repos={gatedRepos}
        pickWorkbookPath={pickWorkbookPathMock}
        readWorkbook={readWorkbookMock}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Choose workbook" }));
    await screen.findByText(/unparsed cell\(s\) must be fixed or skipped/i);

    await user.click(screen.getByRole("button", { name: "Skip cell" }));
    await user.selectOptions(screen.getByRole("combobox"), "keep");

    const commitButton = screen.getByRole("button", { name: "Commit import" });
    await waitFor(() => {
      expect((commitButton as HTMLButtonElement).disabled).toBe(false);
    });

    await user.click(commitButton);

    // Single atomic batch in flight: stage label plus an indeterminate
    // progress bar — no fabricated per-row progress.
    await screen.findByText("Writing to database…");
    const bar = screen.getByRole("progressbar", { name: "Commit progress" });
    expect(bar.hasAttribute("value")).toBe(false);

    releaseBatch();

    await screen.findByText(
      /Imported 2 rows \(0 exact duplicates skipped, 0 potential duplicates skipped\)/i,
    );
    expect(screen.queryByText("Writing to database…")).toBeNull();
  });

  it("shows warning when workbook content hash was previously imported", async () => {
    const workbookPayload: RawWorkbookPayload = {
      fileSha256: "file-hash-previously-imported",
      sheets: [
        {
          name: "2026",
          rows: [
            ["Payee", "Jan"],
            ["Power Co", "01/08 $48.58"],
          ],
          nonEmptyCells: [
            { row: 1, col: 1, value: "Payee" },
            { row: 1, col: 2, value: "Jan" },
            { row: 2, col: 1, value: "Power Co" },
            { row: 2, col: 2, value: "01/08 $48.58" },
          ],
        },
      ],
      warnings: [],
    };

    await t.repos.importLog.append({
      source_file: "/tmp/previous.xlsx",
      content_hash: workbookPayload.fileSha256,
      row_count: 1,
    });

    readWorkbookMock.mockResolvedValue(workbookPayload);
    const user = userEvent.setup();

    render(
      <ImportPage
        repos={t.repos}
        pickWorkbookPath={pickWorkbookPathMock}
        readWorkbook={readWorkbookMock}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Choose workbook" }));

    await screen.findByText(/exact workbook file hash was imported before/i);
    await screen.findByText(/previous\.xlsx/i);
  });

  it("does not warn when only semantic payload hash was previously imported", async () => {
    const workbookPayload: RawWorkbookPayload = {
      fileSha256: "bytes-hash-new-file",
      sheets: [
        {
          name: "2026",
          rows: [
            ["Payee", "Jan"],
            ["Power Co", "01/08 $48.58"],
          ],
          nonEmptyCells: [
            { row: 1, col: 1, value: "Payee" },
            { row: 1, col: 2, value: "Jan" },
            { row: 2, col: 1, value: "Power Co" },
            { row: 2, col: 2, value: "01/08 $48.58" },
          ],
        },
      ],
      warnings: [],
    };

    await t.repos.importLog.append({
      source_file: "/tmp/semantic-only.xlsx",
      content_hash: "semantic-payload-hash-only",
      row_count: 1,
    });

    readWorkbookMock.mockResolvedValue(workbookPayload);
    const user = userEvent.setup();

    render(
      <ImportPage
        repos={t.repos}
        pickWorkbookPath={pickWorkbookPathMock}
        readWorkbook={readWorkbookMock}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Choose workbook" }));
    await screen.findByText(/Editable payment rows/i);

    expect(screen.queryByText(/exact workbook file hash was imported before/i)).toBeNull();
  });

  it("surfaces workbook warnings from raw reader payload", async () => {
    readWorkbookMock.mockResolvedValue({
      fileSha256: "file-hash-reader-warning",
      sheets: [
        {
          name: "2026",
          rows: [
            ["Payee", "Jan"],
            ["Water Co", "01/09 $10"],
          ],
          nonEmptyCells: [
            { row: 1, col: 1, value: "Payee" },
            { row: 1, col: 2, value: "Jan" },
            { row: 2, col: 1, value: "Water Co" },
            { row: 2, col: 2, value: "01/09 $10" },
          ],
        },
      ],
      warnings: [
        {
          kind: "skipped_non_year_sheet",
          sheet_name: "Summary",
          reason: "sheet name is not a 4-digit year",
        },
      ],
    });

    const user = userEvent.setup();

    render(
      <ImportPage
        repos={t.repos}
        pickWorkbookPath={pickWorkbookPathMock}
        readWorkbook={readWorkbookMock}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Choose workbook" }));

    await screen.findByText(/Workbook warning:/i);
    await screen.findByText(/Skipped sheet "Summary": sheet name is not a 4-digit year\./i);
  });

  function currentStep(): string {
    return document.querySelector('.import-steps [aria-current="step"]')?.textContent ?? "";
  }

  it("shows a step indicator and the empty state before a workbook is chosen, then Review and Result", async () => {
    readWorkbookMock.mockResolvedValue(loadWorkbookFixture("import-review-ui-happy-path.json"));
    const user = userEvent.setup();
    render(
      <ImportPage
        repos={t.repos}
        pickWorkbookPath={pickWorkbookPathMock}
        readWorkbook={readWorkbookMock}
      />,
    );
    expect(screen.getByRole("heading", { level: 1, name: "Import" })).toBeTruthy();
    expect(currentStep()).toContain("Choose file");
    expect(screen.getByText("No parsed rows yet. Pick a workbook to begin.")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Choose workbook" }));
    await screen.findByText(/unparsed cell\(s\) must be fixed or skipped/i);
    expect(currentStep()).toContain("Review");
    expect(screen.queryByText("No parsed rows yet. Pick a workbook to begin.")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Skip cell" }));
    await user.selectOptions(screen.getByRole("combobox"), "keep");
    await user.click(screen.getByRole("button", { name: "Commit import" }));
    await screen.findByText(/^Imported 2 rows/);
    expect(currentStep()).toContain("Result");
  });

  it("flags unparsed cells with a visible text label and keeps them listed", async () => {
    const user = userEvent.setup();
    render(
      <ImportPage
        repos={t.repos}
        pickWorkbookPath={pickWorkbookPathMock}
        readWorkbook={readWorkbookMock}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Choose workbook" }));
    const table = await screen.findByRole("table", { name: "Unparsed cells" });
    expect(within(table).getByText("Unparsed")).toBeTruthy();
    expect(within(table).getByText("2026!R2C3")).toBeTruthy();
    expect(within(table).getByText("pending", { exact: false })).toBeTruthy();
  });

  it("shows a load error without the empty state and re-enables choosing", async () => {
    readWorkbookMock.mockRejectedValue(new Error("cannot read workbook"));
    const user = userEvent.setup();
    render(
      <ImportPage
        repos={t.repos}
        pickWorkbookPath={pickWorkbookPathMock}
        readWorkbook={readWorkbookMock}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Choose workbook" }));
    expect((await screen.findByRole("alert")).textContent).toBe("cannot read workbook");
    expect(screen.queryByText("No parsed rows yet. Pick a workbook to begin.")).toBeNull();
    expect(
      (screen.getByRole("button", { name: "Choose workbook" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("formats the edited amount and shows the row total as money", async () => {
    const user = userEvent.setup();
    render(
      <ImportPage
        repos={t.repos}
        pickWorkbookPath={pickWorkbookPathMock}
        readWorkbook={readWorkbookMock}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Choose workbook" }));
    const amount = (await screen.findByLabelText(/^Amount for 2026!R2C2/)) as HTMLInputElement;
    expect(amount.value).toBe("48.58");
    expect(screen.getByText("$48.58")).toBeTruthy();
    fireEvent.change(amount, { target: { value: "1234.5" } });
    await waitFor(() => expect(screen.getByText("$1,234.50")).toBeTruthy());
  });

  it("disables workbook actions while committing and reports busy to the app", async () => {
    readWorkbookMock.mockResolvedValue(loadWorkbookFixture("import-review-ui-happy-path.json"));
    let releaseBatch: () => void = () => {};
    const batchGate = new Promise<void>((resolve) => {
      releaseBatch = resolve;
    });
    const gatedRepos: Repositories = {
      ...t.repos,
      async batch(statements) {
        await batchGate;
        return t.repos.batch(statements);
      },
    };
    const onBusyChange = vi.fn();
    const user = userEvent.setup();
    render(
      <ImportPage
        repos={gatedRepos}
        pickWorkbookPath={pickWorkbookPathMock}
        readWorkbook={readWorkbookMock}
        onBusyChange={onBusyChange}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Choose workbook" }));
    await screen.findByText(/unparsed cell\(s\) must be fixed or skipped/i);
    await user.click(screen.getByRole("button", { name: "Skip cell" }));
    await user.selectOptions(screen.getByRole("combobox"), "keep");
    await user.click(screen.getByRole("button", { name: "Commit import" }));
    await screen.findByText("Writing to database…");
    expect(
      (screen.getByRole("button", { name: "Choose workbook" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.getByText("Committing import")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Committing…" })).toBeTruthy();
    expect(onBusyChange.mock.calls).toEqual([[true]]);
    releaseBatch();
    await screen.findByText(/^Imported 2 rows/);
    expect(onBusyChange.mock.calls).toEqual([[true], [false]]);
  });

  function renderImport() {
    return render(
      <ImportPage
        repos={t.repos}
        pickWorkbookPath={pickWorkbookPathMock}
        readWorkbook={readWorkbookMock}
      />,
    );
  }

  it("Reparse turns a corrected unparsed cell into a payment row and clears the gate", async () => {
    const user = userEvent.setup();
    renderImport();
    await user.click(screen.getByRole("button", { name: "Choose workbook" }));
    const fix = (await screen.findByLabelText("Fix for 2026!R2C3")) as HTMLInputElement;
    fireEvent.change(fix, { target: { value: "02/09 $12.34" } });
    await user.click(screen.getByRole("button", { name: "Reparse" }));
    await screen.findByLabelText(/^Payee for 2026!R2C3/);
    await waitFor(() =>
      expect(screen.queryByText(/unparsed cell\(s\) must be fixed or skipped/i)).toBeNull(),
    );
    const table = screen.getByRole("table", { name: "Unparsed cells" });
    expect(within(table).getByText("fixed", { exact: false })).toBeTruthy();
    expect((screen.getByLabelText(/^Amount for 2026!R2C3/) as HTMLInputElement).value).toBe(
      "12.34",
    );
  });

  it("Reparse keeps a still-unparseable cell pending with an explanatory message", async () => {
    const user = userEvent.setup();
    renderImport();
    await user.click(screen.getByRole("button", { name: "Choose workbook" }));
    await screen.findByLabelText("Fix for 2026!R2C3");
    await user.click(screen.getByRole("button", { name: "Reparse" }));
    expect(await screen.findByText("Still unparsed. Use MM/DD $amount or skip.")).toBeTruthy();
    expect(screen.getByText(/unparsed cell\(s\) must be fixed or skipped/i)).toBeTruthy();
  });

  it("Reparse on a cell with no payee label reports the missing payee", async () => {
    readWorkbookMock.mockResolvedValue({
      fileSha256: "file-hash-reparse-missing-payee",
      sheets: [
        {
          name: "2026",
          rows: [
            ["Payee", "Jan"],
            ["", "02/09 $11"],
          ],
          nonEmptyCells: [
            { row: 1, col: 1, value: "Payee" },
            { row: 1, col: 2, value: "Jan" },
            { row: 2, col: 2, value: "02/09 $11" },
          ],
        },
      ],
      warnings: [],
    });
    const user = userEvent.setup();
    renderImport();
    await user.click(screen.getByRole("button", { name: "Choose workbook" }));
    const fix = await screen.findByLabelText("Fix for 2026!R2C2");
    fireEvent.change(fix, { target: { value: "02/10 $11" } });
    expect(screen.queryByText(/Missing payee label/i)).toBeNull();
    await user.click(screen.getByRole("button", { name: "Reparse" }));
    expect(await screen.findByText(/Missing payee label for non-empty payment cell/i)).toBeTruthy();
  });

  it("reports rows with invalid required fields and blocks commit until fixed", async () => {
    const user = userEvent.setup();
    renderImport();
    await user.click(screen.getByRole("button", { name: "Choose workbook" }));
    await screen.findByLabelText(/^Payee for 2026!R2C2/);
    await user.click(screen.getByRole("button", { name: "Skip cell" }));
    await user.selectOptions(screen.getByRole("combobox"), "keep");
    const commit = screen.getByRole("button", { name: "Commit import" }) as HTMLButtonElement;
    await waitFor(() => expect(commit.disabled).toBe(false));

    const payee = screen.getByLabelText(/^Payee for 2026!R2C2/);
    fireEvent.change(payee, { target: { value: "" } });
    expect(await screen.findByText("1 row(s) have invalid required fields.")).toBeTruthy();
    expect(commit.disabled).toBe(true);

    fireEvent.change(payee, { target: { value: "Power Co" } });
    await waitFor(() => expect(screen.queryByText(/invalid required fields/i)).toBeNull());
    expect(commit.disabled).toBe(false);
  });

  it("Refresh duplicate check re-runs the check against the current book", async () => {
    const user = userEvent.setup();
    renderImport();
    await user.click(screen.getByRole("button", { name: "Choose workbook" }));
    await screen.findByRole("combobox");
    expect(
      screen.getByText(/potential duplicate row\(s\) require keep\/skip decisions/i),
    ).toBeTruthy();

    const existing = await t.repos.payments.list({ from: "2026-01-01", to: "2026-12-31" });
    expect(existing).toHaveLength(1);
    await t.repos.payments.delete(existing[0].id);

    await user.click(screen.getByRole("button", { name: "Refresh duplicate check" }));
    await waitFor(() => expect(screen.queryByRole("combobox")).toBeNull());
    expect(screen.queryByText(/potential duplicate row\(s\) require/i)).toBeNull();
  });

  it("accepts a leading plus sign when editing an amount", async () => {
    const user = userEvent.setup();
    renderImport();
    await user.click(screen.getByRole("button", { name: "Choose workbook" }));
    const amount = (await screen.findByLabelText(/^Amount for 2026!R2C2/)) as HTMLInputElement;
    fireEvent.change(amount, { target: { value: "+12.34" } });
    await waitFor(() => expect(amount.value).toBe("12.34"));
    expect(screen.getByText("$12.34")).toBeTruthy();
  });

  it("shows the chosen workbook path and the payee normalization preview after loading", async () => {
    const user = userEvent.setup();
    renderImport();
    await user.click(screen.getByRole("button", { name: "Choose workbook" }));
    expect(await screen.findByText("/tmp/fixture.xlsx")).toBeTruthy();
    expect(screen.getByText(/^Workbook:/)).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Payee normalization preview" })).toBeTruthy();
    expect(screen.getByText("Power Co", { selector: "strong" })).toBeTruthy();
    expect(screen.getByText(/\(1 label variant\(s\)\)/)).toBeTruthy();
  });

  it("explains a locked database when reading the workbook fails", async () => {
    readWorkbookMock.mockRejectedValue(new DatabaseLockedError("SQLITE_BUSY"));
    const user = userEvent.setup();
    renderImport();
    await user.click(screen.getByRole("button", { name: "Choose workbook" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Database is locked by another program");
    expect(alert.textContent).toContain("Close it, then try again.");
  });

  it("shows the Loading workbook busy label while the file is being read", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const payload = await readWorkbookMock("x");
    readWorkbookMock.mockImplementation(async () => {
      await gate;
      return payload;
    });
    const user = userEvent.setup();
    renderImport();
    await user.click(screen.getByRole("button", { name: "Choose workbook" }));
    const busy = await screen.findByRole("button", { name: "Loading workbook…" });
    expect((busy as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Loading workbook")).toBeTruthy();
    release();
    await screen.findByRole("button", { name: "Choose workbook" });
  });

  it("labels each pre-commit stage while committing", async () => {
    readWorkbookMock.mockResolvedValue(loadWorkbookFixture("import-review-ui-happy-path.json"));
    const gates = [0, 1, 2].map(() => {
      let release: () => void = () => {};
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { promise, release };
    });
    const actual = await vi.importActual<typeof import("../src/core")>("../src/core");
    commitSpy.mockImplementationOnce(async (repos, input) => {
      const total_rows = input.rows.length;
      input.on_progress?.({ stage: "reading", total_rows });
      await gates[0].promise;
      input.on_progress?.({ stage: "annotating", total_rows });
      await gates[1].promise;
      input.on_progress?.({ stage: "building", total_rows });
      await gates[2].promise;
      return actual.commitReviewedImport(repos, input);
    });
    const user = userEvent.setup();
    renderImport();
    await user.click(screen.getByRole("button", { name: "Choose workbook" }));
    await screen.findByText(/unparsed cell\(s\) must be fixed or skipped/i);
    await user.click(screen.getByRole("button", { name: "Skip cell" }));
    await user.selectOptions(screen.getByRole("combobox"), "keep");
    await user.click(screen.getByRole("button", { name: "Commit import" }));

    await screen.findByText("Reading existing records…");
    expect(screen.getByRole("progressbar", { name: "Commit progress" }).getAttribute("value")).toBe(
      "1",
    );
    gates[0].release();
    await screen.findByText("Checking 2 payments for duplicates…");
    gates[1].release();
    await screen.findByText("Preparing 2 payments…");
    gates[2].release();
    await screen.findByText(/^Imported 2 rows/);
  });

  it("keeps Commit import disabled before any workbook is loaded", () => {
    renderImport();
    expect(
      (screen.getByRole("button", { name: "Commit import" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("labels an exact duplicate as auto-skipped without asking for a decision", async () => {
    const payee = await t.repos.payees.list();
    const account = await t.repos.accounts.list();
    const category = await t.repos.categories.list();
    await t.repos.payments.insert({
      payee_id: payee[0].id,
      account_id: account[0].id,
      category_id: category[0].id,
      date: "2026-01-08",
      amount_cents: 4858,
      source: "xlsx",
      source_sheet: "2026",
      source_row: 2,
      source_col: 2,
      occurrence_index: 1,
    });
    const user = userEvent.setup();
    renderImport();
    await user.click(screen.getByRole("button", { name: "Choose workbook" }));
    expect(await screen.findByText("exact duplicate (auto-skip)")).toBeTruthy();
    expect(screen.queryByText(/potential duplicate row\(s\) require/i)).toBeNull();
  });
});
