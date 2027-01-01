// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTaking } from "./support/typed-mock";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  getInvoiceDetail,
  listBusinesses,
  listCustomers,
  listInvoices,
  type Repositories,
} from "../src/core";
import type { AppSettings } from "../src/settings";
import { openTestDb, type TestDb } from "./support/test-db";

/**
 * End-to-end UI flow through the REAL App shell, SettingsPage, Business pages and Dashboard over
 * an in-memory test database. Only the Tauri bridges (invoke, dialog, opener, window, settings
 * persistence, backups, updater, LLM) and the document-archive bridge are mocked.
 */

let t: TestDb;
let persistedSettings: AppSettings;
const openBookMock = mockTaking<[string]>()(async () => ({ db: t.db, repos: t.repos }));
const bridge = vi.hoisted(() => ({
  archiveInvoiceDocuments: vi.fn(),
  attachInvoiceFile: vi.fn(),
  readLogoPng: vi.fn(),
  readTrackerWorkbook: vi.fn(),
}));

vi.mock("../src/book", () => ({
  BOOK_FILE_NAME: "fin-app.db",
  openBook: (path: string) => openBookMock(path),
}));
vi.mock("../src/modules/business/invoice-files", () => bridge);
vi.mock("../src/backup", () => ({
  backupNow: vi.fn(),
  listBackups: vi.fn(async () => []),
  restoreBackup: vi.fn(async () => {}),
  runScheduledBackupIfDue: vi.fn(async () => ({ status: "skipped", reason: "disabled" })),
}));
vi.mock("../src/updater", () => ({
  checkForUpdate: vi.fn(async () => ({ status: "none" })),
  downloadAndInstall: vi.fn(),
  getAppVersion: vi.fn(async () => "0.0.0"),
  relaunch: vi.fn(async () => ({ status: "ok" })),
}));
vi.mock("../src/settings", () => ({
  DEFAULT_BACKUPS: { enabled: true, retention: 20, intervalDays: 7, lastBackupAt: null },
  loadSettings: async () => ({ ...persistedSettings, backups: { ...persistedSettings.backups } }),
  updateSettings: async (patch: Partial<AppSettings>) => ({ ...persistedSettings, ...patch }),
}));
vi.mock("../src/llm-bridge", () => ({
  llmStatus: async () => ({
    reachable: false,
    version: null,
    baseUrl: "http://127.0.0.1:11434",
    localOnly: "unknown",
    error: null,
  }),
  llmListModels: async () => [],
  llmLoadedModels: async () => [],
  hardwareProfile: async () => null,
}));
vi.mock("../src/ai-settings", () => ({
  DEFAULT_AI_SETTINGS: {
    baseUrl: "http://127.0.0.1:11434",
    primaryModel: null,
    numCtx: 16384,
    sqlToolEnabled: false,
  },
  loadAiSettings: async () => ({
    baseUrl: "http://127.0.0.1:11434",
    primaryModel: null,
    numCtx: 16384,
    sqlToolEnabled: false,
  }),
  saveAiSettings: async () => {},
  validateAiSettings: () => ({ ok: true }),
}));
vi.mock("echarts", () => ({
  init: vi.fn(() => ({
    setOption: vi.fn(),
    dispose: vi.fn(),
    resize: vi.fn(),
    getDataURL: vi.fn(() => "data:image/png;base64,AA=="),
  })),
}));
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  invoke: vi.fn(async () => undefined),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    onCloseRequested: async () => () => {},
    destroy: async () => {},
  }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/path", () => ({
  appConfigDir: async () => "/home/test/.config/fin-app/",
  join: async (a: string, b: string) => `${a}/${b}`,
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn(async () => {}) }));

import App from "../src/App";

const BUSINESS_LABELS = [
  "Invoices",
  "Customers",
  "Deposits & Matching",
  "Receivables",
  "Business settings",
];

function businessButtons(): string[] {
  const nav = screen.getByRole("navigation", { name: "Main" });
  return BUSINESS_LABELS.filter((l) => within(nav).queryByRole("button", { name: l }) !== null);
}

async function goTo(user: ReturnType<typeof userEvent.setup>, label: string) {
  const nav = screen.getByRole("navigation", { name: "Main" });
  await user.click(within(nav).getByRole("button", { name: label }));
}

let repos: Repositories;

beforeEach(() => {
  t = openTestDb();
  repos = t.repos;
  persistedSettings = {
    bookPath: "/tmp/fin-app/fin-app.db",
    bookMode: "local",
    lastSharedPath: null,
    defaultYear: null,
    backups: { enabled: false, retention: 20, intervalDays: 7, lastBackupAt: null },
  };
  openBookMock.mockClear();
  bridge.archiveInvoiceDocuments.mockReset();
});

afterEach(() => {
  cleanup();
  t.close();
});

/** The Business card on the Modules screen. */
async function businessModuleCard(): Promise<HTMLElement> {
  return waitFor(() => {
    const el = document.querySelector<HTMLElement>('[data-module="business"]');
    if (el === null) throw new Error("Business card not shown yet");
    return el;
  });
}

describe("business invoicing through the real app shell", () => {
  it("creates a business in Business settings, then a customer, an overdue invoice, its documents and the dashboard A/R card", async () => {
    const user = userEvent.setup();
    render(<App />);

    // --- no business yet: sidebar group hidden, no A/R card
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    expect(businessButtons()).toEqual([]);
    expect(screen.queryByText("Accounts receivable")).toBeNull();

    // --- the Modules tab Settings button opens the Business settings page, which creates the business
    await goTo(user, "Settings");
    await user.click(await screen.findByRole("tab", { name: "Modules" }));
    await user.click(
      await within(await businessModuleCard()).findByRole("button", { name: "Install" }),
    );
    await screen.findByText("Business installed.");
    await user.click(
      within(await businessModuleCard()).getByRole("button", { name: "Business settings" }),
    );
    await screen.findByRole("heading", { level: 1, name: "Business settings" });
    expect(await screen.findByText("No business yet")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Create business" }));
    await user.type(await screen.findByLabelText(/Business name/), "Acme Studio");
    await user.click(screen.getByRole("button", { name: "Create business" }));

    await waitFor(() => expect(businessButtons()).toEqual(BUSINESS_LABELS));
    const businesses = await listBusinesses(repos);
    expect(businesses).toHaveLength(1);
    expect(businesses[0]).toMatchObject({ name: "Acme Studio", is_default: true });

    // --- create a customer
    await goTo(user, "Customers");
    await user.click(await screen.findByRole("button", { name: "Add customer" }));
    await user.type(screen.getByLabelText(/^Name/), "Globex");
    await user.type(screen.getByLabelText(/Default hourly rate/), "200");
    await user.click(screen.getByRole("button", { name: "Save customer" }));
    const customersTable = await screen.findByRole("table", { name: "Customers" });
    await within(customersTable).findByText("Globex");
    const [customer] = await listCustomers(repos, businesses[0].id);
    expect(customer).toMatchObject({ name: "Globex", default_rate_cents: 20000 });

    // --- create a draft invoice with one item line
    await goTo(user, "Invoices");
    await user.click(await screen.findByRole("button", { name: "New invoice" }));
    const editor = await screen.findByRole("form", { name: "Invoice editor" });
    await user.selectOptions(within(editor).getByLabelText(/^Customer/), String(customer.id));
    await user.click(screen.getByRole("button", { name: "Add item line" }));
    await user.type(screen.getByLabelText("Line 1 description"), "Consulting");
    await user.type(screen.getByLabelText("Line 1 unit price"), "1500.50");
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    await screen.findByRole("region", { name: "Invoice detail" });
    const [draft] = await listInvoices(repos, { business_id: businesses[0].id });
    expect(draft).toMatchObject({ status: "draft", total_cents: 150050 });

    // --- issue it with a past issue date so it is overdue
    await user.click(screen.getByRole("button", { name: "Issue" }));
    const dialog = await screen.findByRole("dialog");
    const issueDate = within(dialog).getByRole("textbox", { name: "Issue date" });
    await user.clear(issueDate);
    await user.type(issueDate, "2025-01-05");
    await user.click(within(dialog).getByRole("button", { name: "Confirm issue" }));
    await waitFor(async () =>
      expect((await getInvoiceDetail(repos, draft.id))!.status).toBe("sent"),
    );
    const issued = (await getInvoiceDetail(repos, draft.id))!;
    expect(issued).toMatchObject({
      issue_date: "2025-01-05",
      due_date: "2025-02-04",
      display_status: "overdue",
    });
    expect(await screen.findByText(`Issued as ${issued.number}.`)).toBeTruthy();

    // --- generate documents (archive bridge mocked) -> document rows listed and recorded
    const pdf = {
      kind: "pdf",
      archivedPath: "/book/invoices/Globex/inv.pdf",
      sha256: "a".repeat(64),
      version: 1,
      deduplicated: false,
      specSha256: "s".repeat(64),
    };
    const xlsx = { ...pdf, kind: "xlsx", archivedPath: "/book/invoices/Globex/inv.xlsx" };
    bridge.archiveInvoiceDocuments.mockResolvedValueOnce([pdf, xlsx]);
    await user.click(screen.getByRole("button", { name: "Generate PDF + XLSX" }));
    expect(await screen.findByText("Archived 2 documents.")).toBeTruthy();
    expect(await screen.findByText(/PDF v1/)).toBeTruthy();
    const call = bridge.archiveInvoiceDocuments.mock.calls[0][0];
    expect(call.spec.number).toBe(issued.number);
    expect(call.spec.totalCents).toBe(150050);
    expect(call.customerLabel).toBe("Globex");
    const docs = (await getInvoiceDetail(repos, draft.id))!.documents;
    expect(docs.map((d) => d.kind).sort()).toEqual(["pdf", "xlsx"]);

    // --- dashboard now shows the A/R card with the overdue invoice
    await goTo(user, "Dashboard");
    const card = (await screen.findByText("Accounts receivable")).closest("section, div")!;
    expect(card).toBeTruthy();
    const summary = await screen.findByRole("region", { name: "Accounts receivable summary" });
    expect(summary.textContent).toContain("1 overdue invoice");
    expect(summary.textContent).toContain("$1,500.50");
    expect(within(summary).getByText("Unmatched deposits")).toBeTruthy();
  }, 20_000);
});
