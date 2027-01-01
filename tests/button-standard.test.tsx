// @vitest-environment jsdom
/**
 * Button standard: the fixed buttons keep their variant, icon and order, the Reconcile bar keeps a
 * single primary action, and the stylesheet keeps the danger hover and a neutral toolbar button.
 * All data is invented; databases are temp better-sqlite3 books.
 */
import { useState } from "react";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  createBusiness,
  createCustomer,
  createDraft,
  createEstimate,
  issueInvoice,
  postTransaction,
  setDepositAccounts,
  type Business,
  type Customer,
  type LedgerAccount,
  type Repositories,
  type TrackerCell,
  type TrackerWorkbook,
} from "../src/core";
import type { GnucashBook } from "../src/core/gnucash-types";
import type { LlmProvider } from "../src/core";
import type { AiSettings } from "../src/ai-settings";
import { InvoiceDetail } from "../src/modules/business/pages/InvoiceDetail";
import { EstimateDetail } from "../src/modules/business/pages/EstimateDetail";
import { PaymentsPage } from "../src/pages/PaymentsPage";
import { DepositMatchingPage } from "../src/modules/business/pages/DepositMatchingPage";
import { DashboardPage } from "../src/pages/DashboardPage";
import { TaxLinesDialog } from "../src/pages/accounts/TaxLinesDialog";
import { ImportPage } from "../src/pages/ImportPage";
import { StatementsPage } from "../src/pages/StatementsPage";
import { GnuCashImportPanel } from "../src/pages/gnucash/GnuCashImportPanel";
import { QuickBooksPage } from "../src/pages/QuickBooksPage";
import { ChatPage } from "../src/pages/ChatPage";
import { forgetChat } from "../src/pages/chat-session";
import { InvoiceXlsxImportWizard } from "../src/modules/business/pages/InvoiceXlsxImportWizard";
import { TrackerImportWizard } from "../src/modules/business/pages/TrackerImportWizard";
import { AccountsPage } from "../src/pages/AccountsPage";
import { RegisterPage } from "../src/pages/RegisterPage";
import { ReconcilePage } from "../src/pages/ReconcilePage";
import { openTestDb, type TestDb } from "./support/test-db";

// ---------------------------------------------------------------- boundary mocks
const bridge = vi.hoisted(() => ({
  archiveInvoiceDocuments: vi.fn(),
  archiveEstimateDocuments: vi.fn(),
  attachInvoiceFile: vi.fn(),
  deleteInvoiceFiles: vi.fn(),
  readTrackerWorkbook: vi.fn(),
}));
const dialog = vi.hoisted(() => ({ open: vi.fn() }));
const llm = vi.hoisted(() => ({
  llmStatus: vi.fn(),
  llmListModels: vi.fn(),
  hardwareProfile: vi.fn(),
  createOllamaProvider: vi.fn(),
  createReadonlySqlPort: vi.fn(),
}));
const gnu = vi.hoisted(() => ({
  gnucashReadBook: vi.fn(),
  loadGnucashBookState: vi.fn(),
  updateGnucashBookState: vi.fn(),
  gnucashProbeBook: vi.fn(),
  gnucashListAccounts: vi.fn(),
  gnucashListTransactions: vi.fn(),
  backupNow: vi.fn(),
  loadSettings: vi.fn(),
}));
const qbRead = vi.hoisted(() => ({ readStatementFile: vi.fn(), readWorkbook: vi.fn() }));

vi.mock("../src/modules/business/invoice-files", () => bridge);
vi.mock("@tauri-apps/plugin-dialog", () => dialog);
vi.mock("@tauri-apps/plugin-opener", () => ({
  revealItemInDir: vi.fn(async () => {}),
  openUrl: vi.fn(async () => {}),
}));
vi.mock("../src/import-archive", () => ({
  archiveImportFile: vi.fn(async () => ({
    archivedPath: "/archive/statements/file",
    sha256: "a".repeat(64),
    deduplicated: false,
  })),
}));
vi.mock("../src/llm-bridge", () => llm);
vi.mock("../src/ai-settings", async () => {
  const actual = await vi.importActual<typeof import("../src/ai-settings")>("../src/ai-settings");
  return { ...actual, loadAiSettings: vi.fn(async () => AI_SETTINGS) };
});
vi.mock("../src/backup", () => ({ backupNow: gnu.backupNow }));
vi.mock("../src/settings", () => ({ loadSettings: gnu.loadSettings }));
vi.mock("../src/gnucash-book", () => ({
  gnucashReadBook: gnu.gnucashReadBook,
  loadGnucashBookState: gnu.loadGnucashBookState,
  updateGnucashBookState: gnu.updateGnucashBookState,
  gnucashProbeBook: gnu.gnucashProbeBook,
  gnucashListAccounts: gnu.gnucashListAccounts,
  gnucashListTransactions: gnu.gnucashListTransactions,
}));
vi.mock("../src/statement-file", () => ({ readStatementFile: qbRead.readStatementFile }));
vi.mock("../src/workbook-reader", () => ({ readWorkbook: qbRead.readWorkbook }));

const AI_SETTINGS: AiSettings = {
  baseUrl: "http://127.0.0.1:11434",
  primaryModel: "qwen3.5:9b",
  numCtx: 16384,
  sqlToolEnabled: false,
};

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(HERE, "fixtures");

// ---------------------------------------------------------------- helpers
type User = ReturnType<typeof userEvent.setup>;

const variantOf = (el: HTMLElement): string | null =>
  /ui-button--(primary|secondary|ghost|danger)\b/.exec(el.className)?.[1] ?? null;
const hasIcon = (el: HTMLElement): boolean => el.querySelector("svg") !== null;
const btn = (name: string | RegExp, scope: HTMLElement | typeof screen = screen): HTMLElement =>
  (scope instanceof HTMLElement ? within(scope) : scope).getByRole("button", { name });

let t: TestDb;
let repos: Repositories;

async function root(role: string): Promise<number> {
  const rows = await t.db.select<{ id: number }>("SELECT id FROM accounts WHERE system_role = ?", [
    role,
  ]);
  return rows[0].id;
}
async function account(name: string, type: string, role: string): Promise<number> {
  return (
    await t.db.execute("INSERT INTO accounts (name, type, parent_id) VALUES (?, ?, ?)", [
      name,
      type,
      await root(role),
    ])
  ).lastInsertId;
}

beforeEach(() => {
  t = openTestDb();
  repos = t.repos;
});
afterEach(() => {
  cleanup();
  t.close();
  vi.useRealTimers();
});

// ---------------------------------------------------------------- business pages
describe("business page buttons", () => {
  let biz: Business;
  let cust: Customer;

  beforeEach(async () => {
    biz = await createBusiness(repos, { name: "Acme Studio", payment_terms_days: 30 });
    cust = await createCustomer(repos, {
      business_id: biz.id,
      name: "Alpha Co",
      payer_match: "ALPHA",
    });
  });

  async function issued(cents: number, issueDate: string) {
    const d = await createDraft(repos, {
      business_id: biz.id,
      customer_id: cust.id,
      lines: [
        { kind: "item", description: "Service", quantity_milli: 1000, unit_price_cents: cents },
      ],
    });
    return issueInvoice(repos, d.id, { issueDate });
  }

  it("Back to invoices (loaded) is secondary with an icon", async () => {
    const inv = await issued(10000, "2026-12-01");
    render(
      <InvoiceDetail repos={repos} invoiceId={inv.id} onBack={vi.fn()} onEditDraft={vi.fn()} />,
    );
    await screen.findByRole("region", { name: "Invoice detail" });
    const back = btn("Back to invoices");
    expect(variantOf(back)).toBe("secondary");
    expect(hasIcon(back)).toBe(true);
  });

  it("Back to estimates carries an icon and is not primary", async () => {
    const est = await createEstimate(repos, {
      business_id: biz.id,
      customer_id: cust.id,
      issue_date: "2026-12-01",
      lines: [
        {
          kind: "item",
          description: "Design",
          quantity_milli: 1000,
          unit_price_cents: 5000,
          taxable: false,
        },
      ],
    });
    render(
      <EstimateDetail
        repos={repos}
        estimateId={est.id}
        onBack={vi.fn()}
        onEdit={vi.fn()}
        onOpenPage={vi.fn()}
        onDeleted={vi.fn()}
      />,
    );
    await screen.findByRole("region", { name: "Estimate detail" });
    const back = btn("Back to estimates");
    expect(hasIcon(back)).toBe(true);
    expect(variantOf(back)).toBe("secondary");
  });

  it("deposit-matching Confirm is secondary and row Link to invoices is secondary", async () => {
    const checking = await account("Business Checking", "ASSET", "root_asset");
    const income = await account("Sales", "INCOME", "root_income");
    await setDepositAccounts(repos, biz.id, [checking]);
    await issued(40000, "2026-01-05");
    const addDeposit = async (cents: number, payee: string) => {
      const p = (await t.db.execute("INSERT INTO payees (name) VALUES (?)", [payee])).lastInsertId;
      const txn = await t.db.execute("INSERT INTO transactions (date, payee_id) VALUES (?, ?)", [
        "2026-01-20",
        p,
      ]);
      await t.db.execute(
        "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (?, ?, ?), (?, ?, ?)",
        [txn.lastInsertId, checking, cents, txn.lastInsertId, income, -cents],
      );
    };
    await addDeposit(40000, "ALPHA CO PAYMENT");
    await addDeposit(1234, "mystery");
    render(<DepositMatchingPage repos={repos} onOpenPage={vi.fn()} />);
    const suggested = within(await screen.findByRole("table", { name: "Suggested matches" }));
    expect(variantOf(suggested.getByRole("button", { name: "Confirm" }))).toBe("secondary");
    const unmatched = within(await screen.findByRole("table", { name: "Unmatched deposits" }));
    const links = unmatched.getAllByRole("button", { name: "Link to invoices" });
    expect(links.length).toBeGreaterThan(0);
    for (const l of links) expect(variantOf(l)).toBe("secondary");
  });
});

// ---------------------------------------------------------------- small pages
describe("page button variants", () => {
  it("Back to months (custom range) carries an icon", async () => {
    const user = userEvent.setup();
    render(<PaymentsPage repos={repos} />);
    await user.click(await screen.findByRole("button", { name: "Custom range" }));
    const back = await screen.findByRole("button", { name: "Back to months" });
    expect(hasIcon(back)).toBe(true);
  });

  it("dashboard suggestion Accept is secondary", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-05-15T12:00:00"));
    const checking = await repos.accounts.insert({ name: "Checking", kind: "checking" });
    const power = await repos.payees.insert({ name: "Power Co", default_account_id: checking.id });
    for (const date of ["2026-01-03", "2026-02-03", "2026-03-03", "2026-04-03"]) {
      await repos.payments.insert({
        payee_id: power.id,
        account_id: checking.id,
        date,
        amount_cents: 5000,
        source: "manual",
      });
    }
    render(<DashboardPage repos={repos} initialYear={2026} initialMonth={4} />);
    const strong = await screen.findByText("Power Co", { selector: "strong" });
    const li = strong.closest("li") as HTMLElement;
    expect(variantOf(within(li).getByRole("button", { name: "Accept" }))).toBe("secondary");
  });

  it("Tax lines footer lists Close before Export TXF…", async () => {
    render(
      <TaxLinesDialog
        rows={[]}
        accountsById={new Map()}
        unavailable={null}
        onClose={() => {}}
        repos={repos}
      />,
    );
    const dlg = within(await screen.findByRole("dialog"));
    const close = dlg.getByRole("button", { name: "Close" });
    const exp = dlg.getByRole("button", { name: "Export TXF…" });
    expect(close.compareDocumentPosition(exp) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("chat row Delete is danger", async () => {
    forgetChat();
    llm.llmStatus.mockResolvedValue({
      reachable: true,
      version: "0.9.1",
      baseUrl: AI_SETTINGS.baseUrl,
      localOnly: "on",
      error: null,
    });
    llm.llmListModels.mockResolvedValue([
      {
        name: "qwen3.5:9b",
        digest: "d",
        sizeBytes: 6e9,
        capabilities: ["completion", "tools"],
        contextLength: null,
        parameterSize: "9B",
        quantization: "Q4_K_M",
        family: null,
        license: null,
        remote: false,
      },
    ]);
    llm.hardwareProfile.mockResolvedValue({
      os: "linux",
      arch: "x86_64",
      cpuModel: "Test CPU",
      physicalCores: 8,
      logicalCores: 16,
      totalRamBytes: 62 * 2 ** 30,
      cpuFeatures: [],
      gpus: [],
      primaryGpu: null,
    });
    llm.createOllamaProvider.mockImplementation(() => ({}) as LlmProvider);
    await repos.chat.createConversation("Invented chat", null);
    render(<ChatPage repos={repos} />);
    await userEvent
      .setup()
      .click(await screen.findByRole("button", { name: "Actions for Invented chat" }));
    const del = screen.getByRole("menuitem", { name: "Delete" });
    expect(del.className).toContain("ui-overflow__item--danger");
  });
});

// ---------------------------------------------------------------- import pages
describe("import entry buttons", () => {
  it("Choose workbook is primary, then secondary at review", async () => {
    const user = userEvent.setup();
    const payload = JSON.parse(
      readFileSync(resolve(FIXTURES, "excel/import-review-ui-happy-path.json"), "utf8"),
    );
    render(
      <ImportPage
        repos={repos}
        pickWorkbookPath={async () => "/tmp/fixture.xlsx"}
        readWorkbook={async () => payload}
      />,
    );
    expect(variantOf(btn("Choose workbook"))).toBe("primary");
    await user.click(btn("Choose workbook"));
    await screen.findByRole("button", { name: "Commit import" });
    expect(variantOf(btn("Choose workbook"))).toBe("secondary");
  });

  it("Choose statement file… is primary, then secondary while the reconcile offer shows", async () => {
    const user = userEvent.setup();
    const asset = await root("root_asset");
    await repos.ledger.insertAccount({
      name: "Checking Q",
      type: "ASSET",
      subtype: "bank",
      parent_id: asset,
    });
    const path = join(FIXTURES, "statements/ofx/checking-v1.ofx");
    render(
      <StatementsPage
        repos={repos}
        pickStatementPath={async () => path}
        readFile={async (p) => new Uint8Array(readFileSync(p))}
        llm={null}
        onReconcile={vi.fn()}
      />,
    );
    expect(variantOf(btn("Choose statement file…"))).toBe("primary");
    await user.click(btn("Choose statement file…"));
    await user.selectOptions(await screen.findByLabelText("Import into"), "Checking Q");
    await user.click(await screen.findByRole("button", { name: /^Import \d+ transactions?$/ }));
    await screen.findByRole("button", { name: "Reconcile Checking Q" });
    expect(variantOf(btn("Choose statement file…"))).toBe("secondary");
  });

  it("Load book is primary, then secondary once a plan is loaded", async () => {
    const user = userEvent.setup();
    gnu.loadGnucashBookState.mockResolvedValue({
      bookPath: "/tmp/fixture-book.gnucash",
      importAccountGuids: [],
      lastImportAt: null,
    });
    gnu.updateGnucashBookState.mockImplementation(async (p) => p);
    gnu.gnucashProbeBook.mockResolvedValue({ status: "ok", schemaVersion: 19920 });
    gnu.gnucashListAccounts.mockResolvedValue([]);
    gnu.backupNow.mockResolvedValue({ fileName: "b", path: "/b", createdAt: "x", sizeBytes: 1 });
    gnu.loadSettings.mockResolvedValue({
      bookPath: null,
      defaultYear: null,
      backups: { enabled: true, retention: 7, intervalDays: 7, lastBackupAt: null },
    });
    const acct = (name: string, type: string, parent: string | null, placeholder = false) => ({
      guid: `g-${name}`,
      name,
      account_type: type,
      parent_guid: parent,
      placeholder,
      hidden: false,
      description: "",
      commodity_namespace: "CURRENCY",
      commodity_mnemonic: "USD",
      commodity_fraction: 100,
      full_path: name,
    });
    const rootAcct = {
      ...acct("Root Account", "ROOT", null),
      guid: "g-root",
      commodity_namespace: "",
      commodity_mnemonic: "",
      commodity_fraction: 0,
      full_path: "",
    };
    const book = {
      format: "sqlite",
      root_guid: "g-root",
      accounts: [rootAcct, acct("Cash Box", "BANK", "g-root")],
      transactions: [],
      skipped: [],
      counts: { accounts: 2, transactions: 0, prices: 0, scheduled_transactions: 0, budgets: 0 },
    } as unknown as GnucashBook;
    gnu.gnucashReadBook.mockResolvedValue(book);
    render(
      <GnuCashImportPanel
        db={t.db}
        repos={repos}
        paths={["/tmp/fixture-book.gnucash"]}
        onStageChange={() => {}}
      />,
    );
    await user.click(await screen.findByRole("button", { name: "Full import" }));
    expect(variantOf(await screen.findByRole("button", { name: "Load book" }))).toBe("primary");
    await user.click(btn("Load book"));
    await screen.findByRole("heading", { name: "Preview" });
    expect(variantOf(btn("Load book"))).toBe("secondary");
  });

  it("QuickBooks Back to files carries an icon", async () => {
    const user = userEvent.setup();
    render(
      <QuickBooksPage
        repos={repos}
        pickFiles={async () => ["/qb/qbd-lists.iif"]}
        readFile={async (p) => ({
          name: p.split("/").pop() as string,
          kind: "text" as const,
          text: readFileSync(resolve(FIXTURES, "quickbooks", p.split("/").pop() as string), "utf8"),
        })}
        backup={async () => {}}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Choose files" }));
    await user.click(screen.getByRole("button", { name: "Review import" }));
    await screen.findByRole("heading", { level: 2, name: "Review import" });
    expect(hasIcon(btn("Back to files"))).toBe(true);
  });
});

// ---------------------------------------------------------------- wizards
describe("import wizards final button", () => {
  let biz: Business;
  let cust: Customer;

  beforeEach(async () => {
    bridge.readTrackerWorkbook.mockReset();
    dialog.open.mockReset();
    biz = await createBusiness(repos, { name: "Acme Studio", payment_terms_days: 30 });
    cust = await createCustomer(repos, { business_id: biz.id, name: "Globex", external_id: "GLX" });
  });

  function invoiceWorkbook(): TrackerWorkbook {
    const cells: TrackerCell[] = [];
    const str = (row: number, col: number, text: string) =>
      cells.push({ row, col, kind: "string", text, isoDate: null, formula: null });
    const num = (row: number, col: number, text: string) =>
      cells.push({ row, col, kind: "number", text, isoDate: null, formula: null });
    const date = (row: number, col: number, iso: string) =>
      cells.push({ row, col, kind: "date", text: "46000", isoDate: iso, formula: null });
    str(2, 3, "Date");
    date(2, 4, "2026-01-15");
    str(3, 3, "Invoice #");
    num(3, 4, "7001");
    str(4, 3, "Customer ID");
    str(4, 4, "GLX");
    str(8, 3, "Rate");
    num(8, 4, "100");
    str(11, 1, "Date");
    str(11, 2, "Description");
    str(11, 3, "Hours");
    str(11, 4, "Amount");
    date(12, 1, "2026-01-10");
    str(12, 2, "Consulting");
    num(12, 3, "2");
    num(12, 4, "200");
    str(14, 3, "Total");
    num(14, 4, "200");
    return { fileSha256: "0".repeat(64), sheets: [{ name: "Invoice", cells }] };
  }

  it("invoice xlsx wizard: final Close is secondary", async () => {
    const user = userEvent.setup();
    bridge.readTrackerWorkbook.mockResolvedValue(invoiceWorkbook());
    bridge.attachInvoiceFile.mockResolvedValue({
      kind: "attachment",
      archivedPath: "/archive/a.xlsx",
      sha256: "a".repeat(64),
      version: 1,
      deduplicated: false,
      specSha256: null,
    });
    dialog.open.mockResolvedValue(["/in/a.xlsx"]);
    render(<InvoiceXlsxImportWizard open onClose={vi.fn()} businessId={biz.id} repos={repos} />);
    await user.click(await screen.findByRole("button", { name: /Choose invoice files/ }));
    await screen.findByRole("list", { name: "Chosen files" });
    await user.click(btn("Next"));
    await user.click(await screen.findByRole("button", { name: "Import" }));
    await screen.findByRole("list", { name: "Results by file" });
    expect(variantOf(btn("Close"))).toBe("secondary");
  });

  it("tracker wizard: the Back step button has an arrow icon", async () => {
    const user = userEvent.setup();
    const str = (row: number, col: number, text: string): TrackerCell => ({
      row,
      col,
      formula: null,
      kind: "string",
      text,
      isoDate: null,
    });
    bridge.readTrackerWorkbook.mockResolvedValue({
      fileSha256: "0".repeat(64),
      sheets: [
        {
          name: "Billing",
          cells: [str(0, 0, "Invoice Date"), str(0, 1, "Amount"), str(0, 2, "Invoice #")],
        },
      ],
    });
    dialog.open.mockResolvedValue("/fixtures/synthetic-tracker.xlsx");
    render(<TrackerImportWizard open onClose={vi.fn()} businessId={biz.id} repos={repos} />);
    await user.click(await screen.findByRole("button", { name: /Choose \.xlsx file/ }));
    await screen.findByRole("table", { name: "Workbook sheets" });
    await screen.findByRole("option", { name: "Globex" });
    await user.selectOptions(screen.getByLabelText(/^Customer/), String(cust.id));
    await user.click(btn("Next"));
    expect(hasIcon(await screen.findByRole("button", { name: "Back" }))).toBe(true);
  });

  it("tracker wizard: final Done is secondary", async () => {
    const user = userEvent.setup();
    const cell = (row: number, col: number, v: string | number | { date: string }): TrackerCell => {
      const base = { row, col, formula: null };
      if (typeof v === "string") return { ...base, kind: "string", text: v, isoDate: null };
      if (typeof v === "number") return { ...base, kind: "number", text: String(v), isoDate: null };
      return { ...base, kind: "date", text: "46000", isoDate: v.date };
    };
    bridge.readTrackerWorkbook.mockResolvedValue({
      fileSha256: "0".repeat(64),
      sheets: [
        {
          name: "Billing",
          cells: [
            cell(0, 0, "Invoice Date"),
            cell(0, 1, "Amount"),
            cell(0, 2, "Invoice #"),
            cell(1, 0, { date: String(new Date().getFullYear()) + "-03-01" }),
            cell(1, 1, 1000),
            cell(1, 2, "INV-101"),
          ],
        },
      ],
    });
    dialog.open.mockResolvedValue("/fixtures/synthetic-tracker.xlsx");
    render(<TrackerImportWizard open onClose={vi.fn()} businessId={biz.id} repos={repos} />);
    await user.click(await screen.findByRole("button", { name: /Choose \.xlsx file/ }));
    await screen.findByRole("table", { name: "Workbook sheets" });
    await screen.findByRole("option", { name: "Globex" });
    await user.selectOptions(screen.getByLabelText(/^Customer/), String(cust.id));
    await user.click(btn("Next"));
    await user.click(btn("Next"));
    await user.click(await screen.findByRole("button", { name: "Commit import" }));
    await screen.findByRole("status", { name: "Import results" });
    expect(variantOf(btn("Done"))).toBe("secondary");
  });
});

// ---------------------------------------------------------------- reconcile flow
describe("Reconcile bar through the real ledger", () => {
  let checking: LedgerAccount;

  beforeEach(async () => {
    const ledger = repos.ledger;
    const sys = async (role: "root_asset" | "opening_balances") => {
      const a = await ledger.getSystemAccount(role);
      if (a === null) throw new Error(`missing ${role}`);
      return a;
    };
    checking = await ledger.insertAccount({
      name: "Checking P",
      type: "ASSET",
      subtype: "bank",
      parent_id: (await sys("root_asset")).id,
    });
    await postTransaction(ledger, {
      date: "2020-01-02",
      memo: "Opening",
      splits: [
        { account_id: checking.id, amount_cents: 100000 },
        { account_id: (await sys("opening_balances")).id, amount_cents: -100000 },
      ],
    });
  });

  function Host() {
    const [page, setPage] = useState<"accounts" | "register" | "reconcile">("register");
    return (
      <div>
        {page === "accounts" && <AccountsPage repos={repos} onOpenRegister={() => {}} />}
        {page === "register" && (
          <RegisterPage
            repos={repos}
            initialAccountId={checking.id}
            onReconcile={() => setPage("reconcile")}
          />
        )}
        {page === "reconcile" && (
          <ReconcilePage
            repos={repos}
            accountId={checking.id}
            onClose={() => setPage("register")}
          />
        )}
      </div>
    );
  }

  const bar = () => within(screen.getByRole("toolbar", { name: "Reconcile actions" }));
  const primaries = () =>
    bar()
      .queryAllByRole("button")
      .filter((b) => variantOf(b) === "primary");
  const expectBarRules = () => {
    expect(primaries().length).toBeLessThanOrEqual(1);
    const hasBack = bar().queryByRole("button", { name: "Back" }) !== null;
    const hasSave = bar().queryByRole("button", { name: "Save and close" }) !== null;
    expect(hasBack && hasSave).toBe(false);
  };
  async function setBalance(user: User, value: string) {
    const input = screen.getByLabelText("Ending balance");
    await user.clear(input);
    await user.type(input, value);
  }

  it("saves an edited balance on Save and close, reopens with it, then finishes at zero", async () => {
    const user = userEvent.setup();
    render(<Host />);
    await user.click(await screen.findByRole("button", { name: "Reconcile" }));
    await screen.findByRole("heading", { level: 1, name: "Reconcile" });

    // no session yet: Back, no Save and close, no primary in the bar
    await screen.findByRole("button", { name: "Back" });
    expectBarRules();
    expect(primaries()).toHaveLength(0);

    fireEvent.change(await screen.findByLabelText("Statement date"), {
      target: { value: "2020-03-15" },
    });
    await setBalance(user, "900.00");
    await user.click(screen.getByRole("button", { name: "Start" }));
    await screen.findByRole("button", { name: "Save and close" });
    expect(bar().queryByRole("button", { name: "Back" })).toBeNull();
    expectBarRules();
    expect(primaries()).toHaveLength(1);
    expect(variantOf(bar().getByRole("button", { name: "Finish" }))).toBe("primary");

    // change the balance without Update, then Save and close
    await setBalance(user, "1000.00");
    expectBarRules();
    await user.click(screen.getByRole("button", { name: "Save and close" }));
    await screen.findByRole("button", { name: "Reconcile" });

    // reopen: the saved balance is back
    await user.click(screen.getByRole("button", { name: "Reconcile" }));
    await screen.findByRole("heading", { level: 1, name: "Reconcile" });
    await waitFor(() =>
      expect((screen.getByLabelText("Ending balance") as HTMLInputElement).value).toMatch(
        /^\$?1,?000\.00$/,
      ),
    );
    await screen.findByRole("button", { name: "Save and close" });
    expectBarRules();

    // tick to zero difference and Finish
    await user.click(await screen.findByLabelText(/Clear 2020-01-02/));
    await waitFor(() =>
      expect(screen.getByTestId("reconcile-difference").textContent).toBe("$0.00"),
    );
    expectBarRules();
    const finish = bar().getByRole("button", { name: "Finish" }) as HTMLButtonElement;
    await waitFor(() => expect(finish.disabled).toBe(false));
    await user.click(finish);
    await screen.findByText("Reconciled 1 transaction");
    expectBarRules();
  });
});

// ---------------------------------------------------------------- stylesheet contract
describe("components.css contract", () => {
  const css = readFileSync(resolve(HERE, "../src/styles/components.css"), "utf8").replace(
    /\/\*[\s\S]*?\*\//g,
    "",
  );
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
    selectors: m[1].split(",").map((s) => s.trim()),
    body: m[2],
  }));

  it("has a danger hover rule setting border, background and text colour", () => {
    const rule = rules.find((r) =>
      r.selectors.includes('.ui-button--danger:hover:not(:disabled):not([aria-disabled="true"])'),
    );
    expect(rule).toBeDefined();
    expect(rule?.body).toMatch(/(^|[;\s])background(-color)?\s*:/);
    expect(rule?.body).toMatch(/(^|[;\s])border(-color)?\s*:/);
    expect(rule?.body).toMatch(/(^|[;\s])color\s*:/);
  });

  it("no .ui-toolbar-button rule sets border, background or color", () => {
    const toolbarRules = rules.filter((r) =>
      r.selectors.some((s) => s.includes(".ui-toolbar-button") && !s.includes("__")),
    );
    for (const r of toolbarRules) {
      expect(r.body).not.toMatch(/(^|[;\s])(border[\w-]*|background[\w-]*|color)\s*:/);
    }
  });
});
