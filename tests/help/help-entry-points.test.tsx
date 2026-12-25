// @vitest-environment jsdom
// Every import screen opens its help topic, and a half-done import survives opening help.
import React from "react";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  createBusiness,
  type Business,
  type PdfPort,
  type PdfSetupProbeResult,
  type PdfTextDocument,
} from "../../src/core";
import { helpTopic, type HelpTopicId } from "../../src/help";
import { GnuCashSetupSection } from "../../src/pages/gnucash/GnuCashSetupSection";
import { ImportHubPage } from "../../src/pages/import-hub/ImportHubPage";
import { ImportPage } from "../../src/pages/ImportPage";
import { QuickBooksPage } from "../../src/pages/QuickBooksPage";
import { StatementsPage } from "../../src/pages/StatementsPage";
import { InvoiceXlsxImportWizard } from "../../src/modules/business/pages/InvoiceXlsxImportWizard";
import { TrackerImportWizard } from "../../src/modules/business/pages/TrackerImportWizard";
import { openTestDb, type TestDb } from "../support/test-db";

const bridge = vi.hoisted(() => ({
  readTrackerWorkbook: vi.fn(),
  attachInvoiceFile: vi.fn(),
}));
const dialog = vi.hoisted(() => ({ open: vi.fn() }));
const gnucash = vi.hoisted(() => ({
  loadGnucashBookState: vi.fn(),
  updateGnucashBookState: vi.fn(),
  gnucashProbeBook: vi.fn(),
  gnucashReadBook: vi.fn(),
  gnucashListAccounts: vi.fn(),
  gnucashListTransactions: vi.fn(),
}));

vi.mock("../../src/modules/business/invoice-files", () => bridge);
vi.mock("@tauri-apps/plugin-dialog", () => dialog);
vi.mock("../../src/gnucash-book", () => gnucash);
vi.mock("../../src/backup", () => ({ backupNow: vi.fn() }));
vi.mock("../../src/settings", () => ({
  loadSettings: vi.fn(async () => ({ backupRetention: 3 })),
}));
vi.mock("../../src/import-archive", () => ({
  archiveImportFile: vi.fn(async () => ({
    archivedPath: "/archive/statements/file",
    sha256: "a".repeat(64),
    deduplicated: false,
  })),
}));

const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), "../fixtures/statements");

let t: TestDb;

beforeEach(() => {
  t = openTestDb();
  bridge.readTrackerWorkbook.mockReset();
  dialog.open.mockReset();
  gnucash.loadGnucashBookState.mockResolvedValue({
    bookPath: null,
    importAccountGuids: [],
    lastImportAt: null,
  });
  gnucash.updateGnucashBookState.mockResolvedValue({});
});

afterEach(() => {
  cleanup();
  t.close();
});

/** The help dialog for a topic is open and shows its title. */
function expectTopicOpen(topic: HelpTopicId) {
  const dialogs = screen.getAllByRole("dialog");
  const help = dialogs[dialogs.length - 1];
  expect(within(help).getByRole("heading", { name: helpTopic(topic).title })).toBeTruthy();
  return help;
}

async function openHelp(
  user: ReturnType<typeof userEvent.setup>,
  topic: HelpTopicId,
  /** The button's name when the page gives it a label of its own. */
  name = `Help: ${helpTopic(topic).title}`,
) {
  await user.click(screen.getByRole("button", { name }));
  return expectTopicOpen(topic);
}

describe("help on the import pages", () => {
  it("Import opens the spreadsheet topic", async () => {
    const user = userEvent.setup();
    render(<ImportPage repos={t.repos} />);
    await openHelp(user, "import-spreadsheet");
  });

  it("the Import page opens the overview topic", async () => {
    const user = userEvent.setup();
    render(<ImportHubPage db={t.db} repos={t.repos} pickPaths={async () => null} />);
    await screen.findByRole("heading", { level: 1, name: "Import" });
    await openHelp(user, "import-overview");
  });

  it("GnuCash setup opens its topic", async () => {
    const user = userEvent.setup();
    render(<GnuCashSetupSection repos={t.repos} />);
    await screen.findByRole("heading", { name: "GnuCash book" });
    await openHelp(user, "import-gnucash");
  });

  it("QuickBooks opens its topic", async () => {
    const user = userEvent.setup();
    render(<QuickBooksPage repos={t.repos} />);
    await openHelp(user, "import-quickbooks");
  });

  it("help on an import page never leaves the page", async () => {
    const user = userEvent.setup();
    const onOpenPage = vi.fn();
    render(<StatementsPage repos={t.repos} onOpenPage={onOpenPage} />);
    const help = await openHelp(user, "import-statement");
    expect(within(help).queryByRole("button", { name: /^Open / })).toBeNull();
    expect(onOpenPage).not.toHaveBeenCalled();
  });
});

describe("a half-done import survives help", () => {
  async function openAndClose(user: ReturnType<typeof userEvent.setup>, topic: HelpTopicId) {
    await openHelp(user, topic);
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  }

  it("Import keeps the chosen workbook", async () => {
    const user = userEvent.setup();
    const workbook = {
      fileSha256: "file-hash-help",
      sheets: [
        {
          name: "2026",
          rows: [
            ["Payee", "Jan"],
            ["Power Co", "not-parseable"],
          ],
          nonEmptyCells: [
            { row: 1, col: 1, value: "Payee" },
            { row: 2, col: 1, value: "Power Co" },
            { row: 2, col: 2, value: "not-parseable" },
          ],
        },
      ],
      warnings: [],
    };
    render(
      <ImportPage
        repos={t.repos}
        pickWorkbookPath={async () => "/in/budget.xlsx"}
        readWorkbook={async () => workbook}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Choose workbook" }));
    await screen.findByText(/unparsed cell\(s\) must be fixed or skipped/i);
    await openAndClose(user, "import-spreadsheet");
    expect(screen.getByText(/unparsed cell\(s\) must be fixed or skipped/i)).toBeTruthy();
  });

  it("QuickBooks keeps the chosen files", async () => {
    const user = userEvent.setup();
    render(
      <QuickBooksPage
        repos={t.repos}
        pickFiles={async () => ["/in/lists.iif"]}
        readFile={async () => ({ name: "lists.iif", kind: "text", text: "!ACCNT\n" })}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Choose files" }));
    expect(screen.getByRole("list", { name: "Chosen files" })).toBeTruthy();
    await openAndClose(user, "import-quickbooks");
    expect(screen.getByRole("list", { name: "Chosen files" })).toBeTruthy();
  });

  it("GnuCash setup keeps the linked book note", async () => {
    const user = userEvent.setup();
    gnucash.gnucashProbeBook.mockResolvedValue({ status: "xml" });
    gnucash.updateGnucashBookState.mockResolvedValue({
      bookPath: "/tmp/book.gnucash",
      importAccountGuids: [],
      lastImportAt: null,
    });
    render(<GnuCashSetupSection repos={t.repos} pickBookPath={async () => "/tmp/book.gnucash"} />);
    await user.click(await screen.findByRole("button", { name: "Choose / re-link book" }));
    const note =
      "XML book linked — use Full import. Account mapping and Import need a sqlite3 book.";
    await screen.findByText(note);
    await openAndClose(user, "import-gnucash");
    expect(screen.getByText(note)).toBeTruthy();
  });

  it("the tracker wizard keeps its chosen file", async () => {
    const user = userEvent.setup();
    const biz = await createBusiness(t.repos, { name: "Acme Studio", payment_terms_days: 30 });
    bridge.readTrackerWorkbook.mockResolvedValue({ sheets: [] });
    dialog.open.mockResolvedValue("/in/tracker.xlsx");
    render(<TrackerImportWizard open onClose={vi.fn()} businessId={biz.id} repos={t.repos} />);
    await user.click(await screen.findByRole("button", { name: /Choose .xlsx file/ }));
    await screen.findByText("tracker.xlsx");
    await openHelp(user, "import-invoices");
    await user.click(screen.getAllByRole("button", { name: "Close" })[0]);
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(screen.getByText("tracker.xlsx")).toBeTruthy();
  });
});

describe("help on the Statements page", () => {
  function renderStatements(extra: Partial<React.ComponentProps<typeof StatementsPage>> = {}) {
    const next = { path: null as string | null };
    const view = render(
      <StatementsPage
        repos={t.repos}
        pickStatementPath={async () => next.path}
        readFile={async (p) => new Uint8Array(readFileSync(p))}
        {...extra}
      />,
    );
    return { next, view };
  }

  it("the CSV mapping has its own topic and keeps the chosen file", async () => {
    const user = userEvent.setup();
    const { next } = renderStatements();
    next.path = join(FIXTURES, "csv/bank-signed.csv");
    await user.click(screen.getByRole("button", { name: "Choose statement file…" }));
    await screen.findByText("Column mapping");
    expect(screen.getByText("bank-signed.csv")).toBeTruthy();

    await openHelp(user, "import-statement-csv", "Help with CSV columns");
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(
      screen.queryByRole("heading", { name: helpTopic("import-statement-csv").title }),
    ).toBeNull();
    expect(screen.getByText("bank-signed.csv")).toBeTruthy();
    expect(screen.getByText("Column mapping")).toBeTruthy();
  });

  it("the PDF setup has its own topic", async () => {
    const user = userEvent.setup();
    const doc = JSON.parse(
      readFileSync(join(FIXTURES, "pdf/bank-columns-scan.runs.json"), "utf8"),
    ) as PdfTextDocument;
    const port: PdfPort = {
      extractText: async () => doc,
      renderPage: async () => new Uint8Array([1]),
      ocrPage: async () => doc.pages[0],
      ocrStatus: async () => ({ installed: false, dir: "/models", models: [] }),
    } as PdfPort;
    const probe = async (): Promise<PdfSetupProbeResult> => ({
      input: {
        reachable: true,
        reachable_detail: null,
        models: [],
        chosen_model: null,
        hardware: null,
      },
      ocr_installed: false,
      vision: null,
    });
    const { next } = renderStatements({ pdfPort: port, pdfSetupProbe: probe, llm: null });
    next.path = "/fx/scan.pdf";
    await user.click(screen.getByRole("button", { name: "Choose statement file…" }));
    await screen.findByText("No AI model installed");
    await openHelp(user, "import-statement-pdf", "Help with PDF statements");
  });
});

describe("help inside the invoice wizards", () => {
  let biz: Business;

  beforeEach(async () => {
    biz = await createBusiness(t.repos, { name: "Acme Studio", payment_terms_days: 30 });
  });

  it("opening help keeps the wizard and its file list, and Escape closes only the help", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    bridge.readTrackerWorkbook.mockResolvedValue({ sheets: [] });
    dialog.open.mockResolvedValue(["/in/one.xlsx"]);
    render(<InvoiceXlsxImportWizard open onClose={onClose} businessId={biz.id} repos={t.repos} />);
    await user.click(await screen.findByRole("button", { name: /Choose invoice files/ }));
    await screen.findByRole("list", { name: "Chosen files" });

    await openHelp(user, "import-invoices");
    expect(screen.getAllByRole("dialog")).toHaveLength(2);
    fireEvent.keyDown(screen.getAllByRole("dialog")[1], { key: "Escape" });

    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Import past invoices" })).toBeTruthy();
    expect(screen.getByRole("list", { name: "Chosen files" })).toBeTruthy();
    await waitFor(() => expect(screen.getAllByRole("dialog")).toHaveLength(1));
  });

  it("the tracker wizard opens the same topic without closing", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<TrackerImportWizard open onClose={onClose} businessId={biz.id} repos={t.repos} />);
    await openHelp(user, "import-invoices");
    fireEvent.keyDown(screen.getAllByRole("dialog")[1], { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Import invoices from tracker" })).toBeTruthy();
  });
});
