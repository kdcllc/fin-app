// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ToastRegion } from "../src/components";
import { ImportPage } from "../src/pages/ImportPage";
import { DatabaseLockedError } from "../src/core";
import { clearRememberedSkips } from "../src/pages/import/duplicates";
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
    clearRememberedSkips();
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

    await user.click(screen.getByRole("button", { name: /^Skip cell/ }));
    expect((commitButton as HTMLButtonElement).disabled).toBe(true);

    const duplicateDecision = screen.getByRole("combobox", { name: /^Duplicate decision/ });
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

    await user.click(screen.getByRole("button", { name: /^Skip cell/ }));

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

    await user.click(screen.getByRole("button", { name: /^Skip cell/ }));
    await user.selectOptions(screen.getByRole("combobox", { name: /^Duplicate decision/ }), "skip");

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

    await user.click(screen.getByRole("button", { name: /^Skip cell/ }));
    await user.selectOptions(screen.getByRole("combobox", { name: /^Duplicate decision/ }), "keep");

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

    await user.click(screen.getByRole("button", { name: /^Skip cell/ }));
    await user.selectOptions(screen.getByRole("combobox", { name: /^Duplicate decision/ }), "keep");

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

    await user.click(screen.getByRole("button", { name: /^Skip cell/ }));
    await user.selectOptions(screen.getByRole("combobox", { name: /^Duplicate decision/ }), "keep");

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

    await user.click(screen.getByRole("button", { name: /^Skip cell/ }));
    await user.selectOptions(screen.getByRole("combobox", { name: /^Duplicate decision/ }), "keep");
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
    await user.click(screen.getByRole("button", { name: /^Skip cell/ }));
    await user.selectOptions(screen.getByRole("combobox", { name: /^Duplicate decision/ }), "keep");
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
      <ToastRegion>
        <ImportPage
          repos={t.repos}
          pickWorkbookPath={pickWorkbookPathMock}
          readWorkbook={readWorkbookMock}
        />
      </ToastRegion>,
    );
  }

  it("Reparse turns a corrected unparsed cell into a payment row and clears the gate", async () => {
    const user = userEvent.setup();
    renderImport();
    await user.click(screen.getByRole("button", { name: "Choose workbook" }));
    const fix = (await screen.findByLabelText("Fix for 2026!R2C3")) as HTMLInputElement;
    fireEvent.change(fix, { target: { value: "02/09 $12.34" } });
    await user.click(screen.getByRole("button", { name: /^Reparse/ }));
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
    await user.click(screen.getByRole("button", { name: /^Reparse/ }));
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
    await user.click(screen.getByRole("button", { name: /^Reparse/ }));
    expect(await screen.findByText(/Missing payee label for non-empty payment cell/i)).toBeTruthy();
  });

  it("reports rows with invalid required fields and blocks commit until fixed", async () => {
    const user = userEvent.setup();
    renderImport();
    await user.click(screen.getByRole("button", { name: "Choose workbook" }));
    await screen.findByLabelText(/^Payee for 2026!R2C2/);
    await user.click(screen.getByRole("button", { name: /^Skip cell/ }));
    await user.selectOptions(screen.getByRole("combobox", { name: /^Duplicate decision/ }), "keep");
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
    await screen.findByRole("combobox", { name: /^Duplicate decision/ });
    expect(
      screen.getByText(/potential duplicate row\(s\) require keep\/skip decisions/i),
    ).toBeTruthy();

    const existing = await t.repos.payments.list({ from: "2026-01-01", to: "2026-12-31" });
    expect(existing).toHaveLength(1);
    await t.repos.payments.delete(existing[0].id);

    await user.click(screen.getByRole("button", { name: "Refresh duplicate check" }));
    await waitFor(() =>
      expect(screen.queryByRole("combobox", { name: /^Duplicate decision/ })).toBeNull(),
    );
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
    await user.click(screen.getByRole("button", { name: /^Skip cell/ }));
    await user.selectOptions(screen.getByRole("combobox", { name: /^Duplicate decision/ }), "keep");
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

  describe("payee matching and category picker", () => {
    /** One sheet "2026"; each entry is a payee label followed by its cells. */
    function workbook(entries: string[][], hash = "file-hash-matching"): RawWorkbookPayload {
      const rows = [["Payee", "Jan", "Feb"], ...entries];
      return {
        fileSha256: hash,
        sheets: [
          {
            name: "2026",
            rows,
            nonEmptyCells: rows.flatMap((cells, r) =>
              cells.flatMap((value, c) =>
                value === "" ? [] : [{ row: r + 1, col: c + 1, value }],
              ),
            ),
          },
        ],
        warnings: [],
      };
    }

    async function load(entries: string[][]) {
      readWorkbookMock.mockResolvedValue(workbook(entries));
      const user = userEvent.setup();
      const view = renderImport();
      await user.click(screen.getByRole("button", { name: "Choose workbook" }));
      await screen.findByLabelText(/^Payee for 2026!R2C2/);
      return { user, view };
    }

    const field = (column: "Payee" | "Category" | "Account", coord: string) =>
      screen.getByLabelText(`${column} for 2026!${coord}#1`) as HTMLInputElement;
    const rowOf = (coord: string) => within(field("Payee", coord).closest("tr") as HTMLElement);

    async function commit(user: ReturnType<typeof userEvent.setup>) {
      await user.click(screen.getByRole("button", { name: "Commit import" }));
      return screen.findByText(/^Imported \d+ rows/);
    }

    async function addAccount(
      name: string,
      type: "INCOME" | "EXPENSE",
      parentId?: number,
    ): Promise<number> {
      const root = await t.repos.ledger.getSystemAccount(
        type === "INCOME" ? "root_income" : "root_expense",
      );
      if (root === null) throw new Error("missing root");
      const account = await t.repos.ledger.insertAccount({
        name,
        type,
        parent_id: parentId ?? root.id,
      });
      return account.id;
    }

    /** Payee, other-side account name and id of each imported transaction, by source cell. */
    async function posted(coord: string) {
      const [, row, col] = /^R(\d+)C(\d+)$/.exec(coord) ?? [];
      return t.db.select<{ payee: string; account_id: number; account: string; role: string }>(
        `SELECT p.name AS payee, a.id AS account_id, a.name AS account, a.system_role AS role
           FROM transactions x JOIN payees p ON p.id = x.payee_id
           JOIN splits s ON s.transaction_id = x.id AND s.account_id <> x.import_account_id
           JOIN accounts a ON a.id = s.account_id
          WHERE x.source_row = ? AND x.source_col = ?`,
        [Number(row), Number(col)],
      );
    }

    it("imports a near-match payee to the existing payee and creates no new one", async () => {
      await t.repos.payees.insert({ name: "Zorbly Mart" });
      const before = await tableCount("payees");
      const { user } = await load([["ZORBLY MART #41", "01/12 $7.31"]]);

      expect(field("Payee", "R2C2").value).toBe("Zorbly Mart");
      expect(rowOf("R2C2").getByText("Matched")).toBeTruthy();
      expect(rowOf("R2C2").getByText("From workbook: ZORBLY MART #41")).toBeTruthy();

      await commit(user);
      expect(await tableCount("payees")).toBe(before);
      expect((await posted("R2C2")).map((r) => r.payee)).toEqual(["Zorbly Mart"]);
      // A match the user did not choose is not remembered.
      expect(await tableCount("payee_aliases")).toBe(0);
    });

    it("matches the payee of a reparsed cell", async () => {
      await t.repos.payees.insert({ name: "Zorbly Mart" });
      const { user } = await load([
        ["Power Co", "01/12 $7.31"],
        ["ZORBLY MART #41", "gibberish"],
      ]);
      fireEvent.change(screen.getByLabelText("Fix for 2026!R3C2"), {
        target: { value: "01/13 $2.22" },
      });
      await user.click(screen.getByRole("button", { name: /^Reparse/ }));
      await screen.findByLabelText(/^Payee for 2026!R3C2/);
      expect(field("Payee", "R3C2").value).toBe("Zorbly Mart");
      expect(rowOf("R3C2").getByText("Matched")).toBeTruthy();
    });

    it("keeps both cells when two are reparsed at the same time", async () => {
      const { user } = await load([
        ["Power Co", "01/12 $7.31"],
        ["Quib Ltd", "bad one", "bad two"],
      ]);
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const list = t.repos.payees.list;
      const spy = vi.spyOn(t.repos.payees, "list").mockImplementation(async (options) => {
        await gate;
        return list(options);
      });
      for (const coord of ["R3C2", "R3C3"]) {
        fireEvent.change(screen.getByLabelText(`Fix for 2026!${coord}`), {
          target: { value: "01/13 $2.22" },
        });
      }
      for (const button of screen.getAllByRole("button", { name: /^Reparse/ })) {
        await user.click(button);
      }
      release();
      await screen.findByLabelText(/^Payee for 2026!R3C2/);
      await screen.findByLabelText(/^Payee for 2026!R3C3/);
      expect(field("Payee", "R2C2")).toBeTruthy();
      spy.mockRestore();
    });

    it("labels remembered and new payees, says nothing for an exact one, and lists candidates first", async () => {
      await t.repos.payees.insert({ name: "Aardling" });
      await t.repos.payees.insert({ name: "Brindle Garden Shop" });
      const bolt = await t.repos.payees.insert({ name: "Boltworks" });
      const { aliasUpsertStatement } = await import("../src/core/repositories/payee-aliases");
      await t.repos.batch([aliasUpsertStatement("xq hardware", { payee_id: bolt.id })]);

      const { user } = await load([
        ["XQ Hardware 12", "01/12 $7.31"],
        ["Power Co", "01/13 $2.22"],
        ["Brindle Gardn", "01/14 $3.33"],
      ]);
      expect(field("Payee", "R2C2").value).toBe("Boltworks");
      expect(rowOf("R2C2").getByText("Remembered")).toBeTruthy();
      expect(rowOf("R3C2").queryByText(/Matched|Remembered|New payee|From workbook/)).toBeNull();
      expect(field("Payee", "R4C2").value).toBe("Brindle Gardn");
      expect(rowOf("R4C2").getByText("New payee")).toBeTruthy();

      await user.click(field("Payee", "R4C2"));
      const suggested = await screen.findByRole("group", { name: "Suggested" });
      expect(within(suggested).getByText("Brindle Garden Shop")).toBeTruthy();
      const options = screen.getAllByRole("option").map((o) => o.textContent);
      expect(options[0]).toBe("Brindle Garden Shop");
      expect(options).toContain("Aardling");
      expect(options.filter((o) => o === "Brindle Garden Shop")).toHaveLength(1);

      await user.click(within(suggested).getByText("Brindle Garden Shop"));
      expect(field("Payee", "R4C2").value).toBe("Brindle Garden Shop");
      expect(rowOf("R4C2").queryByText("New payee")).toBeNull();
      expect(rowOf("R4C2").getByText("From workbook: Brindle Gardn")).toBeTruthy();
    });

    it("sends a typed name with irregular spacing to the existing payee, with or without leaving the field", async () => {
      const before = await tableCount("payees");
      const { user } = await load([
        ["Quib Ltd", "01/12 $7.31", "02/12 $8.31"],
        ["Vexo Hall", "01/13 $2.22", "02/13 $2.23"],
      ]);
      // Left the field: resolved at once.
      await user.clear(field("Payee", "R2C2"));
      await user.type(field("Payee", "R2C2"), "power   co");
      await user.tab();
      expect(field("Payee", "R2C2").value).toBe("Power Co");
      // The create row resolves too.
      await user.clear(field("Payee", "R2C3"));
      await user.type(field("Payee", "R2C3"), "POWER  Co");
      await user.click(await screen.findByRole("option", { name: /^Create/ }));
      expect(field("Payee", "R2C3").value).toBe("Power Co");
      // Never left the field: resolved before the commit. Two spellings of one new name are one payee.
      fireEvent.change(field("Payee", "R3C2"), { target: { value: "Nub  Cafe" } });
      fireEvent.change(field("Payee", "R3C3"), { target: { value: "nub cafe " } });
      fireEvent.click(screen.getByRole("button", { name: "Commit import" }));
      await screen.findByText(/^Imported 4 rows/);

      expect(await tableCount("payees")).toBe(before + 1);
      expect((await posted("R2C2"))[0].payee).toBe("Power Co");
      expect((await posted("R2C3"))[0].payee).toBe("Power Co");
      expect((await posted("R3C2"))[0].payee).toBe("Nub Cafe");
      expect((await posted("R3C3"))[0].payee).toBe("Nub Cafe");
    });

    it("posts an income category chosen in the review", async () => {
      const refunds = await addAccount("Refunds Q", "INCOME");
      const { user } = await load([["Quib Ltd", "01/12 $7.31"]]);
      await user.click(field("Category", "R2C2"));
      const income = await screen.findByRole("group", { name: "Income" });
      await user.click(within(income).getByText("Refunds Q"));
      expect(field("Category", "R2C2").value).toBe("Refunds Q");
      await commit(user);
      expect((await posted("R2C2")).map((r) => r.account_id)).toEqual([refunds]);
    });

    it("leaves the row's own account out of the category list and offers no create row", async () => {
      await t.repos.accounts.insert({ name: "Savings Q", kind: "savings" });
      const { user } = await load([["Quib Ltd", "01/12 $7.31"]]);
      const names = () => screen.queryAllByRole("option").map((o) => o.textContent);
      await user.click(field("Category", "R2C2"));
      await screen.findByRole("group", { name: "Assets" });
      expect(names()).toContain("Savings Q");
      expect(names()).not.toContain("Checking");
      await user.type(field("Category", "R2C2"), "Nonesuch");
      expect(names()).toEqual([]);
      await user.tab();
      expect(field("Category", "R2C2").value).toBe("");
    });

    it("blocks the commit when the account becomes the row's own category", async () => {
      await t.repos.accounts.insert({ name: "Savings Q", kind: "savings" });
      const { user } = await load([["Quib Ltd", "01/12 $7.31"]]);
      await user.click(field("Category", "R2C2"));
      await user.click(await screen.findByText("Savings Q"));
      const button = screen.getByRole("button", { name: "Commit import" }) as HTMLButtonElement;
      expect(button.disabled).toBe(false);
      fireEvent.change(field("Account", "R2C2"), { target: { value: "savings q" } });
      expect(button.disabled).toBe(true);
      expect(
        rowOf("R2C2").getByText("This is the row’s own account. Choose another."),
      ).toBeTruthy();
    });

    it("keeps a workbook category that does not exist as New category and creates it; clearing sets none", async () => {
      const { user } = await load([
        ["Lawn Gnomes", "01/12 $7.31"],
        ["Pest Pals", "01/13 $2.22"],
        ["Wireless Wren", "01/14 $3.33"],
        ["Water Works Q", "01/15 $4.44"],
      ]);
      expect(field("Category", "R2C2").value).toBe("services");
      expect(rowOf("R2C2").getByText("New category")).toBeTruthy();
      expect(field("Category", "R5C2").value).toBe("utilities");
      expect(rowOf("R5C2").queryByText("New category")).toBeNull();
      await user.click(screen.getByRole("button", { name: "Clear category for 2026!R3C2#1" }));
      expect(field("Category", "R3C2").value).toBe("");
      expect(rowOf("R3C2").queryByText("New category")).toBeNull();

      await commit(user);
      expect((await posted("R2C2"))[0].account).toBe("services");
      expect((await posted("R3C2"))[0].role).toBe("uncategorized");
      expect((await posted("R4C2"))[0].account).toBe("telecom");
    });

    it("asks which one when two categories share the workbook's name, and shows the parent path", async () => {
      const home = await addAccount("Home Q", "EXPENSE");
      const twin = await addAccount("utilities", "EXPENSE", home);
      const { user } = await load([["Water Works Q", "01/15 $4.44"]]);
      const button = screen.getByRole("button", { name: "Commit import" }) as HTMLButtonElement;
      expect(button.disabled).toBe(true);
      expect(
        rowOf("R2C2").getByText("Several categories have this name. Choose one."),
      ).toBeTruthy();
      expect(screen.getByText("1 row(s) need a category choice before commit.")).toBeTruthy();

      await user.click(field("Category", "R2C2"));
      // Neither twin is marked current until one is chosen.
      expect(document.querySelectorAll("[data-current='true']")).toHaveLength(0);
      const choices = screen
        .getAllByRole("option")
        .filter((o) => o.textContent?.startsWith("utilities"));
      expect(choices).toHaveLength(2);
      await user.click(choices.find((o) => o.textContent?.includes("Home Q")) as HTMLElement);
      expect(rowOf("R2C2").getByText(/Home Q/)).toBeTruthy();
      expect(button.disabled).toBe(false);
      await user.click(field("Category", "R2C2"));
      expect(document.querySelectorAll("[data-current='true']")).toHaveLength(1);

      await commit(user);
      expect((await posted("R2C2"))[0].account_id).toBe(twin);
    });

    it("applies payee and category to similar rows only on click, and never over a user's choice", async () => {
      const refunds = await addAccount("Refunds Q", "INCOME");
      const { user } = await load([
        ["Quib Ltd", "01/12 $7.31", "02/12 $7.32"],
        ["Quib Ltd", "01/13 $2.22", "02/13 $2.23"],
        ["Vexo Hall", "01/14 $3.33"],
      ]);
      expect(screen.queryByRole("button", { name: /^Apply to/ })).toBeNull();

      // The user's own choice on R3C3 stays.
      await user.clear(field("Payee", "R3C3"));
      await user.type(field("Payee", "R3C3"), "Own Pick");
      await user.tab();

      await user.clear(field("Payee", "R2C2"));
      await user.type(field("Payee", "R2C2"), "Power Co");
      await user.tab();
      expect(field("Payee", "R2C3").value).toBe("Quib Ltd");
      expect(
        rowOf("R2C2").getByRole("button", { name: "Apply to 2 similar rows for 2026!R2C2#1" }),
      ).toBeTruthy();

      await user.click(field("Category", "R2C2"));
      await user.click(await screen.findByText("Refunds Q"));
      await user.click(
        rowOf("R2C2").getByRole("button", { name: "Apply to 3 similar rows for 2026!R2C2#1" }),
      );

      expect(field("Payee", "R2C3").value).toBe("Power Co");
      expect(field("Payee", "R3C2").value).toBe("Power Co");
      expect(field("Payee", "R3C3").value).toBe("Own Pick");
      expect(field("Payee", "R4C2").value).toBe("Vexo Hall");
      expect(field("Category", "R3C3").value).toBe("Refunds Q");
      expect(field("Category", "R4C2").value).toBe("");
      expect(screen.queryByRole("button", { name: /^Apply to/ })).toBeNull();

      await commit(user);
      const input = commitSpy.mock.calls[0][1] as {
        rows: { source_row: number; payee_set_by_user?: boolean }[];
      };
      expect(input.rows.map((r) => [r.source_row, r.payee_set_by_user === true])).toEqual([
        [2, true],
        [2, true],
        [3, true],
        [3, true],
        [4, false],
      ]);
      expect((await posted("R3C3"))[0].account_id).toBe(refunds);
    });

    it("asks for a category only on rows that will be imported", async () => {
      await addAccount("utilities", "EXPENSE");
      const button = () =>
        screen.getByRole("button", { name: "Commit import" }) as HTMLButtonElement;
      const first = await load([["Water Works Q", "01/15 $4.44"]]);
      expect(button().disabled).toBe(true);
      await first.user.click(screen.getByRole("button", { name: /^Clear category/ }));
      await commit(first.user);
      first.view.unmount();

      // The same cell again: an exact duplicate, skipped whatever its category.
      const second = await load([["Water Works Q", "01/15 $4.44"]]);
      expect(screen.getByText("exact duplicate (auto-skip)")).toBeTruthy();
      expect(screen.queryByText(/need a category choice/)).toBeNull();
      expect(screen.queryByText(/Choose one/)).toBeNull();
      expect(field("Category", "R2C2").getAttribute("aria-invalid")).toBeNull();
      expect(button().disabled).toBe(false);
      second.view.unmount();

      // The same payment from another cell: only a kept row needs a category.
      const third = await load([
        ["Power Co", "01/12 $7.31"],
        ["Water Works Q", "01/15 $4.44"],
      ]);
      const decision = screen.getByRole("combobox", { name: /^Duplicate decision/ });
      expect(screen.getByText(/1 row\(s\) need a category choice/)).toBeTruthy();
      await third.user.selectOptions(decision, "keep");
      expect(screen.getByText(/1 row\(s\) need a category choice/)).toBeTruthy();
      expect(button().disabled).toBe(true);
      expect(screen.getByText(/Choose one/)).toBeTruthy();
      await third.user.selectOptions(decision, "skip");
      expect(screen.queryByText(/need a category choice/)).toBeNull();
      expect(screen.queryByText(/Choose one/)).toBeNull();
      expect(button().disabled).toBe(false);
    });

    it("never overwrites a category the user set when applying to similar rows", async () => {
      await addAccount("Refunds Q", "INCOME");
      await addAccount("Gifts Q", "INCOME");
      const { user } = await load([
        ["Quib Ltd", "01/12 $7.31", "02/12 $7.32"],
        ["Quib Ltd", "01/13 $2.22"],
      ]);
      for (const [coord, name] of [
        ["R3C2", "Refunds Q"],
        ["R2C2", "Gifts Q"],
      ]) {
        await user.click(field("Category", coord));
        await user.click(await screen.findByText(name));
      }
      await user.click(
        rowOf("R2C2").getByRole("button", { name: "Apply to 1 similar row for 2026!R2C2#1" }),
      );
      expect(field("Category", "R2C3").value).toBe("Gifts Q");
      expect(field("Category", "R3C2").value).toBe("Refunds Q");
    });

    it("says next to Commit import why it is disabled, once per reason", async () => {
      const button = () =>
        screen.getByRole("button", { name: "Commit import" }) as HTMLButtonElement;
      const reason = () => {
        const id = button().getAttribute("aria-describedby");
        const element = id === null ? null : document.getElementById(id);
        expect(element?.getAttribute("role")).toBe("status");
        expect(button().parentElement?.contains(element)).toBe(true);
        return element as HTMLElement;
      };
      await addAccount("utilities", "EXPENSE");
      readWorkbookMock.mockResolvedValue(
        workbook([
          ["Power Co", "01/08 $48.58"],
          ["Water Works Q", "01/15 $4.44", "gibberish"],
        ]),
      );
      const user = userEvent.setup();
      renderImport();
      const mounted = reason();
      expect(mounted.textContent).toBe("Choose a workbook first.");

      await user.click(screen.getByRole("button", { name: "Choose workbook" }));
      await screen.findByLabelText(/^Payee for 2026!R2C2/);
      fireEvent.change(field("Account", "R3C2"), { target: { value: "" } });
      const all = [
        "1 unparsed cell(s) must be fixed or skipped before commit.",
        "1 potential duplicate row(s) require keep/skip decisions.",
        "1 row(s) have invalid required fields.",
        "1 row(s) need a category choice before commit.",
      ];
      expect(reason()).toBe(mounted);
      expect(mounted.textContent).toBe(all.join(" "));
      for (const text of all) {
        expect(document.body.textContent?.split(text)).toHaveLength(2);
      }

      await user.click(screen.getByRole("button", { name: "Skip cell 2026!R3C3" }));
      expect(mounted.textContent).toBe(all.slice(1).join(" "));
      await user.selectOptions(
        screen.getByRole("combobox", { name: /^Duplicate decision/ }),
        "keep",
      );
      fireEvent.change(field("Account", "R3C2"), { target: { value: "Checking" } });
      await user.click(screen.getByRole("button", { name: "Clear category for 2026!R3C2#1" }));
      expect(button().disabled).toBe(false);
      expect(reason()).toBe(mounted);
      expect(mounted.textContent).toBe("");
    });

    it("says that a workbook without payment rows has nothing to import", async () => {
      readWorkbookMock.mockResolvedValue(workbook([["Quib Ltd", "gibberish"]]));
      const user = userEvent.setup();
      renderImport();
      await user.click(screen.getByRole("button", { name: "Choose workbook" }));
      expect(await screen.findByRole("button", { name: "Reparse 2026!R2C2" })).toBeTruthy();
      expect(screen.queryByText("There are no payment rows to import.")).toBeNull();
      await user.click(screen.getByRole("button", { name: "Skip cell 2026!R2C2" }));
      expect(screen.getByText("There are no payment rows to import.")).toBeTruthy();
    });

    it("reports exact duplicates on re-import after payees were matched and an alias was learned", async () => {
      await t.repos.payees.insert({ name: "Zorbly Mart" });
      const other = await t.repos.payees.insert({ name: "Other Shop Q" });
      const entries = [
        ["ZORBLY MART #41", "01/12 $7.31"],
        ["Quib Ltd", "01/13 $2.22"],
      ];
      const first = await load(entries);
      await commit(first.user);
      first.view.unmount();

      const second = await load(entries);
      expect(screen.getAllByText("exact duplicate (auto-skip)")).toHaveLength(2);
      second.view.unmount();

      // Both names now mean another payee than the one the first import posted to.
      const { aliasUpsertStatement } = await import("../src/core/repositories/payee-aliases");
      await t.repos.batch([
        aliasUpsertStatement("zorbly mart", { payee_id: other.id }),
        aliasUpsertStatement("quib ltd", { payee_id: other.id }),
      ]);
      const third = await load(entries);
      expect(field("Payee", "R2C2").value).toBe("Other Shop Q");
      expect(field("Payee", "R3C2").value).toBe("Other Shop Q");
      expect(screen.getAllByText("exact duplicate (auto-skip)")).toHaveLength(2);
      await third.user.click(screen.getByRole("button", { name: "Refresh duplicate check" }));
      expect(await screen.findAllByText("exact duplicate (auto-skip)")).toHaveLength(2);
      const before = await tableCount("transactions");
      expect((await commit(third.user)).textContent).toContain("Imported 0 rows (2 exact");
      expect(await tableCount("transactions")).toBe(before);
    });

    it("shows the result as 10-second toasts and lets the user dismiss a page error", async () => {
      const timers = vi.spyOn(globalThis, "setTimeout");
      const { user, view } = await load([["Quib Ltd", "01/12 $7.31"]]);
      const message = await commit(user);
      expect(message.closest(".ui-toast-region .ui-toast--success")).toBeTruthy();
      const archived = await screen.findByText(/^Archived to/);
      expect(archived.closest(".ui-toast-region .ui-toast--success")).toBeTruthy();
      expect(timers.mock.calls.filter(([, ms]) => ms === 10000).length).toBeGreaterThanOrEqual(2);
      timers.mockRestore();
      view.unmount();

      readWorkbookMock.mockRejectedValue(new Error("cannot read workbook"));
      renderImport();
      await user.click(screen.getByRole("button", { name: "Choose workbook" }));
      const alert = await screen.findByRole("alert");
      await user.click(within(alert).getByRole("button", { name: "Dismiss" }));
      expect(screen.queryByRole("alert")).toBeNull();
    });

    const optionNames = () =>
      screen
        .queryAllByRole("option")
        .map((o) => o.querySelector(".ui-combobox__label")?.textContent);
    const commitButton = () =>
      screen.getByRole("button", { name: "Commit import" }) as HTMLButtonElement;
    const decisions = () => screen.queryAllByRole("combobox", { name: /^Duplicate decision/ });

    it("searches payees by name only, and categories by group too", async () => {
      await t.repos.payees.insert({ name: "Paysley Florist" });
      await addAccount("Refunds Q", "INCOME");
      const { user } = await load([["Quib Ltd", "01/12 $7.31"]]);
      await user.clear(field("Payee", "R2C2"));
      await user.type(field("Payee", "R2C2"), "pay");
      expect(optionNames().filter((name) => name !== undefined)).toEqual(["Paysley Florist"]);
      await user.click(field("Category", "R2C2"));
      await user.type(field("Category", "R2C2"), "Income");
      expect(optionNames()).toContain("Refunds Q");
    });

    describe("automatic duplicate check", () => {
      const ENTRIES = [
        ["Quib Ltd", "01/12 $7.31"],
        ["Vexo Hall", "01/13 $2.22"],
      ];

      /** Holds the duplicate checks that start after this call, one release per check. */
      function holdChecks() {
        const annotate = t.repos.accounts.list;
        const waiting: Array<{ go: () => void; fail: () => void }> = [];
        const spy = vi.spyOn(t.repos.accounts, "list").mockImplementation(async (options) => {
          await new Promise<void>((resolve, reject) => {
            waiting.push({ go: resolve, fail: () => reject(new Error("check broke")) });
          });
          return annotate(options);
        });
        return { waiting, stop: () => spy.mockRestore() };
      }

      /** Import ENTRIES under "Card Q" with other payees, then read the same workbook again. */
      async function importedUnderCard() {
        const first = await load(ENTRIES);
        for (const coord of ["R2C2", "R3C2"]) {
          fireEvent.change(field("Payee", coord), { target: { value: `Split ${coord}` } });
          fireEvent.change(field("Account", coord), { target: { value: "Card Q" } });
        }
        await commit(first.user);
        first.view.unmount();
        await t.db.execute("DELETE FROM payee_aliases");
        const again = await load(ENTRIES);
        expect(decisions()).toHaveLength(0);
        return again;
      }

      /** ENTRIES loaded in a page whose busy reports are recorded. */
      async function loadBusy() {
        readWorkbookMock.mockResolvedValue(workbook(ENTRIES));
        const onBusyChange = vi.fn();
        const user = userEvent.setup();
        const view = render(
          <ImportPage
            repos={t.repos}
            pickWorkbookPath={pickWorkbookPathMock}
            readWorkbook={readWorkbookMock}
            onBusyChange={onBusyChange}
          />,
        );
        await user.click(screen.getByRole("button", { name: "Choose workbook" }));
        await screen.findByLabelText(/^Payee for 2026!R2C2/);
        return { user, view, onBusyChange };
      }

      it("flags rows imported earlier under another account once the account edit is finished", async () => {
        const { user } = await importedUnderCard();
        const checks = vi.spyOn(t.repos.accounts, "list");
        await user.clear(field("Account", "R2C2"));
        await user.type(field("Account", "R2C2"), "Card Q");
        expect(checks).not.toHaveBeenCalled();
        await user.tab();
        expect(await screen.findAllByText("Possible duplicate")).toHaveLength(1);
        expect(checks).toHaveBeenCalledTimes(1);
        checks.mockRestore();
        expect(rowOf("R2C2").getByText("Possible duplicate")).toBeTruthy();
        await user.selectOptions(decisions()[0], "keep");

        // The decision stays when another row is edited.
        await user.clear(field("Account", "R3C2"));
        await user.type(field("Account", "R3C2"), "Card Q");
        await user.tab();
        await waitFor(() => expect(decisions()).toHaveLength(2));
        expect((decisions()[0] as HTMLSelectElement).value).toBe("keep");
        expect((decisions()[1] as HTMLSelectElement).value).toBe("");
      });

      it("Commit clicked at once after typing checks first, waits for the decisions and posts nothing twice", async () => {
        const { user } = await importedUnderCard();
        const before = await tableCount("transactions");
        commitSpy.mockClear();
        for (const coord of ["R2C2", "R3C2"]) {
          fireEvent.change(field("Account", coord), { target: { value: "Card Q" } });
        }
        const held = holdChecks();
        fireEvent.click(commitButton());
        expect(await screen.findByText("Checking for duplicates…")).toBeTruthy();
        expect(commitButton().disabled).toBe(false);
        await user.click(commitButton());
        held.waiting[0].go();
        held.stop();
        expect(
          await screen.findByText("2 potential duplicate row(s) require keep/skip decisions."),
        ).toBeTruthy();
        expect(screen.queryByText("Checking for duplicates…")).toBeNull();
        expect(commitButton().disabled).toBe(true);
        expect(commitSpy).not.toHaveBeenCalled();

        for (const decision of decisions()) await user.selectOptions(decision, "skip");
        expect((await commit(user)).textContent).toContain("Imported 0 rows");
        expect(await tableCount("transactions")).toBe(before);
      });

      it("locks the row fields while Commit waits and writes, and posts what the page shows", async () => {
        await addAccount("Refunds Q", "INCOME");
        const { user } = await load(ENTRIES);
        await user.click(field("Category", "R2C2"));
        await user.click(await screen.findByText("Refunds Q"));
        const rowControls = () =>
          [
            ...screen
              .getByRole("table", { name: "Payment rows" })
              .querySelectorAll<HTMLInputElement>("tbody input, tbody select, tbody button"),
          ].filter((control) => !control.disabled);
        let release: () => void = () => {};
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const batch = t.repos.batch;
        const batchSpy = vi.spyOn(t.repos, "batch").mockImplementation(async (statements) => {
          await gate;
          return batch(statements);
        });
        const held = holdChecks();
        fireEvent.change(field("Payee", "R3C2"), { target: { value: "Newest Name" } });
        expect(rowControls().length).toBeGreaterThan(8);
        fireEvent.click(commitButton());
        await waitFor(() => expect(held.waiting).toHaveLength(1));
        expect(rowControls()).toEqual([]);
        fireEvent.change(field("Payee", "R3C2"), { target: { value: "Too Late" } });
        held.waiting[0].go();
        held.stop();
        await screen.findByText("Writing to database…");
        expect(rowControls()).toEqual([]);
        fireEvent.change(field("Account", "R3C2"), { target: { value: "Too Late" } });
        expect(field("Payee", "R3C2").value).toBe("Newest Name");
        expect(field("Account", "R3C2").value).toBe("Checking");
        release();
        await screen.findByText(/^Imported 2 rows/);
        await waitFor(() => expect(rowControls().length).toBeGreaterThan(8));
        expect((await posted("R3C2"))[0].payee).toBe("Newest Name");
        batchSpy.mockRestore();
      });

      it("keeps the Duplicate decision locked while Commit waits", async () => {
        const { user } = await importedUnderCard();
        fireEvent.change(field("Account", "R2C2"), { target: { value: "Card Q" } });
        fireEvent.blur(field("Account", "R2C2"));
        await waitFor(() => expect(decisions()).toHaveLength(1));
        await user.selectOptions(decisions()[0], "skip");
        const held = holdChecks();
        fireEvent.change(field("Payee", "R3C2"), { target: { value: "Newest Name" } });
        fireEvent.click(commitButton());
        await waitFor(() => expect(held.waiting).toHaveLength(1));
        expect((decisions()[0] as HTMLSelectElement).disabled).toBe(true);
        held.waiting[0].go();
        held.stop();
        await screen.findByText(/^Imported 1 rows/);
      });

      it("a second click on a waiting Commit posts every row once and keeps the app busy meanwhile", async () => {
        const before = await tableCount("transactions");
        const { onBusyChange } = await loadBusy();
        const held = holdChecks();
        fireEvent.change(field("Payee", "R2C2"), { target: { value: "Fresh Name Q" } });
        fireEvent.click(commitButton());
        await waitFor(() => expect(held.waiting).toHaveLength(1));
        expect(commitButton().disabled).toBe(false);
        expect(onBusyChange.mock.calls).toEqual([[true]]);
        fireEvent.click(commitButton());
        held.waiting[0].go();
        held.stop();
        await screen.findByText(/^Imported 2 rows/);
        await screen.findByText(/^Archived to/);
        expect(commitSpy).toHaveBeenCalledTimes(1);
        expect(await tableCount("transactions")).toBe(before + 2);
        expect(onBusyChange.mock.calls).toEqual([[true], [false]]);
      });

      it("a click between the check result and the next render does not commit again", async () => {
        const before = await tableCount("transactions");
        await loadBusy();
        const batch = t.repos.batch;
        const batchSpy = vi.spyOn(t.repos, "batch").mockImplementation(async (statements) => {
          await new Promise((resolve) => setTimeout(resolve, 30));
          return batch(statements);
        });
        const held = holdChecks();
        fireEvent.change(field("Payee", "R2C2"), { target: { value: "Fresh Name Q" } });
        fireEvent.click(commitButton());
        await waitFor(() => expect(held.waiting).toHaveLength(1));
        const button = commitButton();
        const scope = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
        const actEnvironment = scope.IS_REACT_ACT_ENVIRONMENT;
        scope.IS_REACT_ACT_ENVIRONMENT = false;
        let enabledAtClick = false;
        let commitStarted = false;
        try {
          held.stop();
          await new Promise<void>((resolve) => {
            setImmediate(() => {
              enabledAtClick = !button.disabled;
              commitStarted = commitSpy.mock.calls.length === 1;
              button.click();
              resolve();
            });
            held.waiting[0].go();
          });
          await new Promise((resolve) => setTimeout(resolve, 120));
        } finally {
          scope.IS_REACT_ACT_ENVIRONMENT = actEnvironment;
        }
        // The click did land in the window: the commit ran, the button still looked enabled.
        expect({ enabledAtClick, commitStarted }).toEqual({
          enabledAtClick: true,
          commitStarted: true,
        });
        await screen.findByText(/^Imported \d+ rows/);
        expect(commitSpy).toHaveBeenCalledTimes(1);
        expect(await tableCount("transactions")).toBe(before + 2);
        batchSpy.mockRestore();
      });

      it("a blocked Commit frees the app and can be clicked again", async () => {
        const first = await importedUnderCard();
        first.view.unmount();
        const { user, onBusyChange } = await loadBusy();
        commitSpy.mockClear();
        fireEvent.change(field("Account", "R2C2"), { target: { value: "Card Q" } });
        fireEvent.click(commitButton());
        await waitFor(() => expect(decisions()).toHaveLength(1));
        await waitFor(() => expect(onBusyChange.mock.calls).toEqual([[true], [false]]));
        expect(commitSpy).not.toHaveBeenCalled();
        await user.selectOptions(decisions()[0], "skip");
        await commit(user);
        expect(commitSpy).toHaveBeenCalledTimes(1);
      });

      it("leaving the page while Commit waits posts nothing", async () => {
        const before = await tableCount("transactions");
        const { view, onBusyChange } = await loadBusy();
        const held = holdChecks();
        fireEvent.change(field("Payee", "R2C2"), { target: { value: "Fresh Name Q" } });
        fireEvent.click(commitButton());
        await waitFor(() => expect(held.waiting).toHaveLength(1));
        view.unmount();
        held.waiting[0].go();
        held.stop();
        await waitFor(() => expect(onBusyChange.mock.calls).toEqual([[true], [false]]));
        expect(commitSpy).not.toHaveBeenCalled();
        expect(await tableCount("transactions")).toBe(before);
      });

      it("drops an old check error when the commit succeeds", async () => {
        const { user } = await load(ENTRIES);
        const held = holdChecks();
        fireEvent.change(field("Account", "R2C2"), { target: { value: "Card Q" } });
        fireEvent.blur(field("Account", "R2C2"));
        await waitFor(() => expect(held.waiting).toHaveLength(1));
        held.waiting[0].fail();
        held.stop();
        expect(await screen.findByText("check broke")).toBeTruthy();
        // Undone: nothing is left to check, so no later check clears the error.
        fireEvent.change(field("Account", "R2C2"), { target: { value: "Checking" } });
        await commit(user);
        expect(screen.queryByText("check broke")).toBeNull();
      });

      it("does not check on every keystroke in the payee field", async () => {
        const { user } = await load([["Quib Ltd", "01/08 $48.58"]]);
        const checks = vi.spyOn(t.repos.accounts, "list");
        await user.clear(field("Payee", "R2C2"));
        await user.type(field("Payee", "R2C2"), "Power Co");
        expect(checks).not.toHaveBeenCalled();
        await user.tab();
        await waitFor(() => expect(decisions()).toHaveLength(1));
        expect(checks.mock.calls.length).toBeGreaterThan(0);
        checks.mockRestore();
      });

      it("checks again after a date is picked in the calendar", async () => {
        const { user } = await load([["Power Co", "01/09 $48.58"]]);
        expect(decisions()).toHaveLength(0);
        const date = screen.getByLabelText("Date for 2026!R2C2#1") as HTMLInputElement;
        await user.click(
          within(date.closest("td") as HTMLElement).getByRole("button", { name: /calendar/i }),
        );
        await user.click(document.querySelector("button[data-iso='2026-01-08']") as HTMLElement);
        expect(date.value).toBe("2026-01-08");
        await waitFor(() => expect(decisions()).toHaveLength(1));
      });

      it("ignores a late result for a row edited meanwhile, and keeps category and decision edits", async () => {
        await addAccount("Refunds Q", "INCOME");
        const { user } = await importedUnderCard();
        // R3C2 is flagged first, so that a decision can change during the next check.
        fireEvent.change(field("Account", "R3C2"), { target: { value: "Card Q" } });
        fireEvent.blur(field("Account", "R3C2"));
        await waitFor(() => expect(decisions()).toHaveLength(1));

        const held = holdChecks();
        fireEvent.change(field("Account", "R2C2"), { target: { value: "Card Q" } });
        fireEvent.blur(field("Account", "R2C2"));
        await waitFor(() => expect(held.waiting).toHaveLength(1));
        await user.selectOptions(decisions()[0], "skip");
        await user.click(field("Category", "R3C2"));
        await user.click(await screen.findByText("Refunds Q"));
        fireEvent.change(field("Account", "R2C2"), { target: { value: "Other Q" } });
        fireEvent.blur(field("Account", "R2C2"));
        held.waiting[0].go();
        // The first result is in once the second check starts.
        await waitFor(() => expect(held.waiting).toHaveLength(2));
        expect(rowOf("R2C2").queryByText("Possible duplicate")).toBeNull();
        expect(rowOf("R2C2").getByText("new")).toBeTruthy();
        expect(field("Account", "R2C2").value).toBe("Other Q");
        held.waiting[1].go();
        held.stop();
        await waitFor(() => expect(screen.queryByText("Checking for duplicates…")).toBeNull());
        expect(decisions()).toHaveLength(1);
        expect((decisions()[0] as HTMLSelectElement).value).toBe("skip");
        expect(field("Category", "R3C2").value).toBe("Refunds Q");
      });

      it("a failed check shows its error and Commit writes nothing", async () => {
        const { user } = await load(ENTRIES);
        const before = await tableCount("transactions");
        const held = holdChecks();
        fireEvent.change(field("Account", "R2C2"), { target: { value: "Card Q" } });
        fireEvent.click(commitButton());
        await waitFor(() => expect(held.waiting).toHaveLength(1));
        held.waiting[0].fail();
        expect((await screen.findByRole("alert")).textContent).toContain("check broke");
        held.stop();
        expect(commitSpy).not.toHaveBeenCalled();
        expect(await tableCount("transactions")).toBe(before);
        // The next click checks again.
        await commit(user);
        expect(screen.queryByText("check broke")).toBeNull();
      });

      it.each(["Date", "Amount", "Payee"] as const)(
        "checks again after the %s changes",
        async (column) => {
          const { user } = await load([["Quib Ltd", "01/09 $48.59"]]);
          const set = async (name: string, value: string) => {
            fireEvent.change(screen.getByLabelText(`${name} for 2026!R2C2#1`), {
              target: { value },
            });
            fireEvent.blur(screen.getByLabelText(`${name} for 2026!R2C2#1`));
            await waitFor(() => expect(screen.queryByText("Checking for duplicates…")).toBeNull());
          };
          const values = { Date: "2026-01-08", Amount: "48.58", Payee: "Power Co" };
          for (const name of ["Date", "Amount", "Payee"] as const) {
            if (name !== column) await set(name, values[name]);
          }
          expect(decisions()).toHaveLength(0);
          if (column === "Payee") {
            // Picking from the list finishes the edit, also while the field keeps the focus.
            await user.clear(field("Payee", "R2C2"));
            await user.type(field("Payee", "R2C2"), "power");
            await user.click(await screen.findByText("Power Co", { selector: "span" }));
            expect(document.activeElement).toBe(field("Payee", "R2C2"));
          } else await set(column, values[column]);
          await waitFor(() => expect(decisions()).toHaveLength(1));
        },
      );
    });

    it("names the cell as the page does in an error from the commit check", async () => {
      const entry = ["Quib Ltd", ...Array.from({ length: 9 }, (_, i) => `01/1${i} $7.31`)];
      const { user } = await load([entry]);
      commitSpy.mockImplementationOnce(async (_repos, input) => {
        const ids = input.rows.map((row: { id: string }) => row.id);
        expect(ids).toEqual(expect.arrayContaining(["2026:2:2:1", "2026:2:10:1"]));
        throw new Error(`blocked: row 2026:2:2:1 and row 2026:2:10:1 need a decision`);
      });
      await user.click(commitButton());
      expect((await screen.findByRole("alert")).textContent).toContain(
        "blocked: row 2026!R2C2#1 and row 2026!R2C10#1 need a decision",
      );
    });

    it("names the right cell when one row id is the start of another", async () => {
      const entry = ["Quib Ltd", Array.from({ length: 10 }, () => "01/12 $7.31").join(" ")];
      readWorkbookMock.mockResolvedValue(workbook([entry]));
      const user = userEvent.setup();
      renderImport();
      await user.click(screen.getByRole("button", { name: "Choose workbook" }));
      await screen.findByLabelText("Payee for 2026!R2C2#10");
      commitSpy.mockImplementationOnce(async () => {
        throw new Error("row 2026:2:2:10 is wrong, row 2026:2:2:1 too");
      });
      await user.click(commitButton());
      expect((await screen.findByRole("alert")).textContent).toContain(
        "row 2026!R2C2#10 is wrong, row 2026!R2C2#1 too",
      );
    });

    it("shows the payee match's count when the cell also matches", async () => {
      const zorbly = await t.repos.payees.insert({ name: "Zorbly Mart" });
      const bolt = await t.repos.payees.insert({ name: "Boltworks" });
      const stray = await t.repos.payees.insert({ name: "Stray Shop Q" });
      const [account] = await t.repos.accounts.list();
      const [category] = await t.repos.categories.list();
      // Two other cells under the plain name, and this cell under a third payee.
      for (const [payee, row] of [
        [zorbly, 40],
        [zorbly, 41],
        [stray, 2],
      ] as const) {
        await t.repos.payments.insert({
          payee_id: payee.id,
          account_id: account.id,
          category_id: category.id,
          date: "2026-01-12",
          amount_cents: 731,
          source: "xlsx",
          source_sheet: "2026",
          source_row: row,
          source_col: 2,
          occurrence_index: 1,
        });
      }
      const { aliasUpsertStatement } = await import("../src/core/repositories/payee-aliases");
      await t.repos.batch([aliasUpsertStatement("zorbly mart", { payee_id: bolt.id })]);
      await load([["ZORBLY MART #41", "01/12 $7.31"]]);
      expect(field("Payee", "R2C2").value).toBe("Boltworks");
      expect(rowOf("R2C2").getByText("2 similar row(s)")).toBeTruthy();

      cleanup();

      // The other way round: the payee in the field has the two, the workbook name only the cell.
      const second = await load([["BOLTWORKS #41", "01/12 $7.31"]]);
      expect(field("Payee", "R2C2").value).toBe("Boltworks");
      expect(rowOf("R2C2").getByText("1 similar row(s)")).toBeTruthy();
      await second.user.clear(field("Payee", "R2C2"));
      await second.user.type(field("Payee", "R2C2"), "Zorbly Mart");
      await second.user.tab();
      expect(await rowOf("R2C2").findByText("2 similar row(s)")).toBeTruthy();
    });
  });
});

describe("import review UI: skip all, remembered skips, reasons, done (stable-0-58 task 07)", () => {
  let t: TestDb;

  /** Two possible duplicates (same date and amount as an earlier payment) and one unparsed cell. */
  function twoDuplicates(hash: string, withUnparsed: boolean): RawWorkbookPayload {
    const rows = [
      ["Payee", "Jan", "Feb", "Mar"],
      ["Power Co", "01/08 $48.58", "02/08 $52.00", ...(withUnparsed ? ["gibberish"] : [])],
    ];
    return {
      fileSha256: hash,
      sheets: [
        {
          name: "2026",
          rows,
          nonEmptyCells: rows.flatMap((cells, r) =>
            cells.map((value, c) => ({ row: r + 1, col: c + 1, value })),
          ),
        },
      ],
      warnings: [],
    };
  }

  beforeEach(async () => {
    t = openTestDb();
    const actualCore = await vi.importActual<typeof import("../src/core")>("../src/core");
    clearRememberedSkips();
    commitSpy.mockReset();
    commitSpy.mockImplementation(actualCore.commitReviewedImport);
    readWorkbookMock.mockReset();
    pickWorkbookPathMock.mockClear();
    const payee = await t.repos.payees.insert({ name: "Power Co" });
    const account = await t.repos.accounts.insert({ name: "Checking", kind: "checking" });
    const category = await t.repos.categories.insert({ name: "utilities" });
    for (const [date, amount_cents, source_col] of [
      ["2026-01-08", 4858, 9],
      ["2026-02-08", 5200, 10],
    ] as const) {
      await t.repos.payments.insert({
        payee_id: payee.id,
        account_id: account.id,
        category_id: category.id,
        date,
        amount_cents,
        source: "xlsx",
        source_sheet: "2026",
        source_row: 2,
        source_col,
        occurrence_index: 1,
      });
    }
  });
  afterEach(() => {
    cleanup();
    t.close();
  });

  async function openReview(payload: RawWorkbookPayload) {
    readWorkbookMock.mockResolvedValue(payload);
    const user = userEvent.setup();
    render(
      <ImportPage
        repos={t.repos}
        pickWorkbookPath={pickWorkbookPathMock}
        readWorkbook={readWorkbookMock}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Choose workbook" }));
    await screen.findByText("2 potential duplicate row(s) require keep/skip decisions.");
    return user;
  }

  const decisions = () =>
    screen
      .getAllByRole("combobox", { name: /^Duplicate decision/ })
      .map((s) => (s as HTMLSelectElement).value);
  const commitButton = () => screen.getByRole("button", { name: /^Commit import|Committing/ });

  it("IMP-B39: Skip all possible duplicates skips every undecided duplicate at once", async () => {
    const user = await openReview(twoDuplicates("hash-skip-all", false));
    expect(decisions()).toEqual(["", ""]);
    await user.click(screen.getByRole("button", { name: "Skip all possible duplicates" }));
    expect(decisions()).toEqual(["skip", "skip"]);
    expect(screen.queryByRole("button", { name: "Skip all possible duplicates" })).toBeNull();
    await waitFor(() => expect((commitButton() as HTMLButtonElement).disabled).toBe(false));
  });

  it("IMP-B39: a decision the user made stays when Skip all runs, and skips are remembered on a second read of the same file", async () => {
    const user = await openReview(twoDuplicates("hash-remember", false));
    const [first] = screen.getAllByRole("combobox", { name: /^Duplicate decision/ });
    await user.selectOptions(first, "keep");
    await user.click(screen.getByRole("button", { name: "Skip all possible duplicates" }));
    expect(decisions()).toEqual(["keep", "skip"]);

    // The same file is read again (Choose workbook): the skip comes back, the kept row asks again.
    await user.click(screen.getByRole("button", { name: "Choose workbook" }));
    await waitFor(() => expect(readWorkbookMock).toHaveBeenCalledTimes(2));
    await screen.findByLabelText(/^Payee for 2026!R2C3/);
    await waitFor(() => expect(decisions()).toEqual(["", "skip"]));
  });

  it("IMP-B40: each commit reason is its own line and the action bar is the sticky one", async () => {
    await openReview(twoDuplicates("hash-reasons", true));
    const id = commitButton().getAttribute("aria-describedby") as string;
    const reason = document.getElementById(id) as HTMLElement;
    const lines = [...reason.querySelectorAll(".import-reason__line")].map((l) => l.textContent);
    expect(lines).toEqual([
      "1 unparsed cell(s) must be fixed or skipped before commit.",
      "2 potential duplicate row(s) require keep/skip decisions.",
    ]);
    expect(commitButton().parentElement?.classList.contains("import-actions--bar")).toBe(true);
    expect(reason.parentElement).toBe(commitButton().parentElement);
  });

  it("IMP-B40: a row that will be skipped shows no category choice to make", async () => {
    const user = await openReview(twoDuplicates("hash-skipped-rows", false));
    await user.click(screen.getByRole("button", { name: "Skip all possible duplicates" }));
    expect(screen.queryByText(/Choose one/)).toBeNull();
  });

  it("IMP-B48: Commit import stays off once the import is done, and says why", async () => {
    const user = await openReview(twoDuplicates("hash-done", false));
    await user.click(screen.getByRole("button", { name: "Skip all possible duplicates" }));
    await waitFor(() => expect((commitButton() as HTMLButtonElement).disabled).toBe(false));
    await user.click(commitButton());
    await screen.findByText(/^Imported 0 rows/);
    await waitFor(() => expect((commitButton() as HTMLButtonElement).disabled).toBe(true));
    expect(
      screen.getByText("This import is done. Choose another workbook to import again."),
    ).toBeTruthy();
    expect(commitSpy).toHaveBeenCalledTimes(1);
  });
});
