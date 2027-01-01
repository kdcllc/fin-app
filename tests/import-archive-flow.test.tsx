// @vitest-environment jsdom
/**
 * Archive-on-import flows over a real temp book: statement (OFX + PDF) and spreadsheet imports
 * copy the source file to the archive and record path + sha256; failures never undo the import;
 * history offers "Show archived file". `archiveImportFile` and the opener are mocked.
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { PdfPort, PdfTextDocument } from "../src/core";
import { StatementsPage } from "../src/pages/StatementsPage";
import { ToastRegion } from "../src/components";
import { ImportPage } from "../src/pages/ImportPage";
import { openTestDb, type TestDb } from "./support/test-db";

const archiveMock = vi.hoisted(() =>
  vi.fn<
    (input: { sourcePath: string; accountLabel: string; year: number }) => Promise<{
      archivedPath: string;
      sha256: string;
      deduplicated: boolean;
    }>
  >(),
);
const revealMock = vi.hoisted(() => vi.fn<(path: string) => Promise<void>>());
vi.mock("../src/import-archive", () => ({ archiveImportFile: archiveMock }));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: revealMock }));
const registerMock = vi.hoisted(() => vi.fn<(args: Record<string, unknown>) => Promise<void>>());
vi.mock("../src/statement-library", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/statement-library")>()),
  registerImportedStatement: registerMock,
}));

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(HERE, "fixtures/statements");
const SHA = "ab".repeat(32);
const ARCHIVED = "/book/statements/Checking Q/2024/checking-v1.ofx";

let t: TestDb;
let nextPath: string | null;

async function sys(role: "root_asset" | "root_expense") {
  const account = await t.repos.ledger.getSystemAccount(role);
  if (account === null) throw new Error(`missing ${role}`);
  return account;
}

function renderStatements(pdfPort?: PdfPort) {
  return render(
    <StatementsPage
      repos={t.repos}
      pickStatementPath={async () => nextPath}
      readFile={async (path) => new Uint8Array(readFileSync(path))}
      pdfPort={pdfPort}
      llm={null}
    />,
  );
}

async function importOfx(user: ReturnType<typeof userEvent.setup>) {
  nextPath = join(FIXTURES, "ofx/checking-v1.ofx");
  await user.click(screen.getByRole("button", { name: "Choose statement file…" }));
  await user.selectOptions(await screen.findByLabelText("Import into"), "Checking Q");
  await user.click(await screen.findByRole("button", { name: "Import 5 transactions" }));
}

beforeEach(async () => {
  archiveMock.mockReset();
  archiveMock.mockResolvedValue({ archivedPath: ARCHIVED, sha256: SHA, deduplicated: false });
  revealMock.mockReset();
  revealMock.mockResolvedValue(undefined);
  registerMock.mockReset();
  registerMock.mockResolvedValue(undefined);
  t = openTestDb();
  nextPath = null;
  await t.repos.ledger.insertAccount({
    name: "Checking Q",
    type: "ASSET",
    subtype: "bank",
    parent_id: (await sys("root_asset")).id,
  });
  await t.repos.ledger.insertAccount({
    name: "Groceries Q",
    type: "EXPENSE",
    parent_id: (await sys("root_expense")).id,
  });
});

afterEach(() => {
  cleanup();
  t.close();
});

describe("statement import archiving", () => {
  it("registers the archived statement in the library after the archive", async () => {
    const user = userEvent.setup();
    renderStatements();
    await importOfx(user);
    await screen.findByText(`Archived to ${ARCHIVED}`);
    expect(registerMock).toHaveBeenCalledTimes(1);
    const args = registerMock.mock.calls[0][0];
    expect(args.archivedPath).toBe(ARCHIVED);
    expect(args.sha256).toBe(SHA);
    const imports = await t.repos.statements.listImports();
    expect(args.importId).toBe(imports[0].id);
    expect(args.periodEnd).toBe("2024-01-31");
  });

  it("shows only a warning when registering in the library fails", async () => {
    registerMock.mockRejectedValue(new Error("library down"));
    const user = userEvent.setup();
    renderStatements();
    await importOfx(user);
    expect(await screen.findByText(/could not be added to the library/)).toBeTruthy();
    // The import itself stays committed.
    expect(await t.repos.statements.listImports()).toHaveLength(1);
  });

  it("archives an OFX import with account label and period year, and records it", async () => {
    const user = userEvent.setup();
    renderStatements();
    await importOfx(user);

    await screen.findByText(`Archived to ${ARCHIVED}`);
    expect(archiveMock).toHaveBeenCalledTimes(1);
    const call = archiveMock.mock.calls[0][0];
    expect(call.sourcePath).toBe(join(FIXTURES, "ofx/checking-v1.ofx"));
    expect(call.accountLabel).toBe("Checking Q");
    expect(call.year).toBe(2024); // the fixture's statement period (DTEND 2024-01-31)

    const imports = await t.repos.statements.listImports();
    expect(imports).toHaveLength(1);
    expect(imports[0].archived_path).toBe(ARCHIVED);
    expect(imports[0].archived_sha256).toBe(SHA);
  });

  it("shows the committed import before a slow archive copy finishes", async () => {
    let finishArchive!: () => void;
    archiveMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishArchive = () =>
            resolve({ archivedPath: ARCHIVED, sha256: SHA, deduplicated: false });
        }),
    );
    const user = userEvent.setup();
    renderStatements();
    await importOfx(user);

    await screen.findByText(/^Imported 5, linked 0/);
    expect(screen.getByText("Archiving the source file…")).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Choose statement file…" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
    const history = within(await screen.findByRole("table", { name: "Import history" }));
    expect(history.getByTitle("Not archived")).toBeTruthy();

    finishArchive();
    await screen.findByText(`Archived to ${ARCHIVED}`);
    expect(screen.queryByText("Archiving the source file…")).toBeNull();
    expect(
      await history.findByRole("button", { name: "Show archived file checking-v1.ofx" }),
    ).toBeTruthy();
  });

  it("archives a PDF import using the PDF path and the statement period year", async () => {
    const doc = JSON.parse(
      readFileSync(resolve(FIXTURES, "pdf/bank-columns.runs.json"), "utf8"),
    ) as PdfTextDocument;
    const port: PdfPort = {
      extractText: async () => doc,
      renderPage: async () => new Uint8Array(),
      ocrPage: async () => [],
      ocrStatus: async () => ({ installed: false, dir: "/models", models: [] }),
    } as unknown as PdfPort;
    nextPath = "/fx/bank-columns.pdf";
    const user = userEvent.setup();
    renderStatements(port);
    await user.click(screen.getByRole("button", { name: "Choose statement file…" }));
    await user.selectOptions(await screen.findByLabelText("Import into"), "Checking Q");
    await user.click(await screen.findByRole("button", { name: "Import 14 transactions" }));

    await screen.findByText(`Archived to ${ARCHIVED}`);
    expect(archiveMock).toHaveBeenCalledWith({
      sourcePath: "/fx/bank-columns.pdf",
      accountLabel: "Checking Q",
      year: 2025,
      targetName: expect.stringMatching(/^Checking Q 2025-\d{2}\.pdf$/),
    });
    const imports = await t.repos.statements.listImports();
    expect(imports[0].format).toBe("pdf");
    expect(imports[0].archived_sha256).toBe(SHA);
  });

  it("keeps the import committed and warns when archiving fails", async () => {
    archiveMock.mockRejectedValue(new Error("disk full"));
    const user = userEvent.setup();
    renderStatements();
    await importOfx(user);

    await screen.findByText("Imported, but the source file could not be archived: disk full");
    expect(screen.getByText(/^Imported 5, linked 0/)).toBeTruthy();
    const imports = await t.repos.statements.listImports();
    expect(imports).toHaveLength(1);
    expect(imports[0].archived_path).toBeNull();
    // history shows the placeholder, not an action
    const history = within(await screen.findByRole("table", { name: "Import history" }));
    expect(history.queryByRole("button", { name: /Show archived file/ })).toBeNull();
    expect(history.getByTitle("Not archived").textContent).toBe("—");
  });

  it("says 'Already archived' when the archive was deduplicated", async () => {
    archiveMock.mockResolvedValue({ archivedPath: ARCHIVED, sha256: SHA, deduplicated: true });
    const user = userEvent.setup();
    renderStatements();
    await importOfx(user);
    await screen.findByText("Already archived");
    expect(screen.queryByText(/^Archived to/)).toBeNull();
  });

  it("reveals the archived file from history and shows reveal errors inline", async () => {
    const user = userEvent.setup();
    renderStatements();
    await importOfx(user);
    await screen.findByText(`Archived to ${ARCHIVED}`);

    const button = await screen.findByRole("button", {
      name: "Show archived file checking-v1.ofx",
    });
    await user.click(button);
    expect(revealMock).toHaveBeenCalledWith(ARCHIVED);

    revealMock.mockRejectedValueOnce(new Error("no file manager"));
    await user.click(button);
    await screen.findByText("Could not show the archived file: no file manager");
  });
});

describe("spreadsheet import archiving", () => {
  const payload = {
    fileSha256: "file-hash-archive-flow",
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

  async function runImport() {
    const user = userEvent.setup();
    render(
      <ToastRegion>
        <ImportPage
          repos={t.repos}
          pickWorkbookPath={async () => "/tmp/fixture.xlsx"}
          readWorkbook={async () => payload}
        />
      </ToastRegion>,
    );
    await user.click(screen.getByRole("button", { name: "Choose workbook" }));
    await screen.findByLabelText(/^Payee for /);
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Commit import" }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );
    await user.click(screen.getByRole("button", { name: "Commit import" }));
  }

  it("archives the workbook with the single target account and records it in import_log", async () => {
    await runImport();
    const note = await screen.findByText(`Archived to ${ARCHIVED}`);
    expect(note.closest(".ui-toast-region .ui-toast")).toBeTruthy();
    expect(archiveMock).toHaveBeenCalledWith({
      sourcePath: "/tmp/fixture.xlsx",
      accountLabel: "Checking",
      year: new Date().getFullYear(),
    });
    const log = await t.repos.importLog.list();
    expect(log).toHaveLength(1);
    expect(log[0].archived_path).toBe(ARCHIVED);
    expect(log[0].archived_sha256).toBe(SHA);
  });

  it("labels the archive 'Spreadsheet imports' when rows target several accounts", async () => {
    const user = userEvent.setup();
    render(
      <ImportPage
        repos={t.repos}
        pickWorkbookPath={async () => "/tmp/fixture.xlsx"}
        readWorkbook={async () => ({
          ...payload,
          fileSha256: "file-hash-archive-multi",
          sheets: [
            {
              name: "2026",
              rows: [
                ["Payee", "Jan"],
                ["Power Co", "01/08 $48.58"],
                ["Water Co", "01/09 $20.00"],
              ],
              nonEmptyCells: [
                { row: 1, col: 1, value: "Payee" },
                { row: 1, col: 2, value: "Jan" },
                { row: 2, col: 1, value: "Power Co" },
                { row: 2, col: 2, value: "01/08 $48.58" },
                { row: 3, col: 1, value: "Water Co" },
                { row: 3, col: 2, value: "01/09 $20.00" },
              ],
            },
          ],
        })}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Choose workbook" }));
    const accountInputs = await screen.findAllByLabelText(/^Account for /);
    expect(accountInputs).toHaveLength(2);
    await user.clear(accountInputs[1]);
    await user.type(accountInputs[1], "Savings");
    await user.click(screen.getByRole("button", { name: "Commit import" }));
    await screen.findByText(`Archived to ${ARCHIVED}`);
    expect(archiveMock).toHaveBeenCalledWith({
      sourcePath: "/tmp/fixture.xlsx",
      accountLabel: "Spreadsheet imports",
      year: new Date().getFullYear(),
    });
  });

  it("keeps the import and warns when archiving the workbook fails", async () => {
    archiveMock.mockRejectedValue(new Error("read-only volume"));
    await runImport();
    const note = await screen.findByText(
      "Imported, but the source file could not be archived: read-only volume",
    );
    expect(note.closest(".ui-alert--warning")).toBeTruthy();
    expect(note.closest(".ui-toast")).toBeNull();
    expect(screen.getByText(/^Imported 1 rows/)).toBeTruthy();
    const log = await t.repos.importLog.list();
    expect(log).toHaveLength(1);
    expect(log[0].archived_path).toBeNull();
  });
});
