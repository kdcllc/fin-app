// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTaking } from "./support/typed-mock";
import { cleanup, configure, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  createBusiness,
  createCustomer,
  createDraft,
  getInvoiceDetail,
  listInvoices,
  type LlmChatResult,
  type LlmProvider,
  type LlmToolCall,
  type Repositories,
} from "../src/core";
import type { AppSettings } from "../src/settings";
import { openTestDb, type TestDb } from "./support/test-db";

/**
 * Task 14: the business UX + AI features working together through the REAL App shell over an
 * in-memory test database: per-customer numbering in Business settings, a customer code, the
 * issue dialog preview, the typed-confirm delete from the list, and an Ask-page card whose
 * Confirm creates an invoice. Only Tauri bridges and the LLM provider are mocked.
 */

// findBy*/waitFor default to 1 s; under a parallel full run the shell renders slower than that.
configure({ asyncUtilTimeout: 4000 });

let t: TestDb;
let persistedSettings: AppSettings;
const llm = vi.hoisted(() => ({
  steps: [] as { toolCalls?: LlmToolCall[]; content?: string }[],
}));
const openBookMock = mockTaking<[string]>()(async () => ({ db: t.db, repos: t.repos }));
const bridge = vi.hoisted(() => ({
  archiveInvoiceDocuments: vi.fn(),
  attachInvoiceFile: vi.fn(),
  deleteInvoiceFiles: vi.fn(),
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
    reachable: true,
    version: "0.9.1",
    baseUrl: "http://127.0.0.1:11434",
    localOnly: "on",
    error: null,
  }),
  llmListModels: async () => [
    {
      name: "qwen3.5:9b",
      digest: "x",
      sizeBytes: 6e9,
      capabilities: ["completion", "tools"],
      contextLength: null,
      parameterSize: "9B",
      quantization: "Q4_K_M",
      family: null,
      license: null,
      remote: false,
    },
  ],
  llmLoadedModels: async () => [],
  hardwareProfile: async () => ({}),
  createOllamaProvider: (): LlmProvider => ({
    async chat(): Promise<LlmChatResult> {
      const step = llm.steps.shift();
      if (!step) throw new Error("fake provider script exhausted");
      return {
        message: { role: "assistant", content: step.content ?? "", toolCalls: step.toolCalls },
        cancelled: false,
      };
    },
    async cancel() {},
  }),
  createReadonlySqlPort: () => null,
}));
vi.mock("../src/ai-settings", async () => {
  const actual = await vi.importActual<typeof import("../src/ai-settings")>("../src/ai-settings");
  return {
    ...actual,
    loadAiSettings: async () => ({
      baseUrl: "http://127.0.0.1:11434",
      primaryModel: "qwen3.5:9b",
      numCtx: 16384,
      sqlToolEnabled: false,
    }),
  };
});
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

async function goTo(user: ReturnType<typeof userEvent.setup>, label: string) {
  const nav = screen.getByRole("navigation", { name: "Main" });
  await user.click(await within(nav).findByRole("button", { name: label }));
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
  bridge.deleteInvoiceFiles.mockReset();
  llm.steps.length = 0;
});

afterEach(() => {
  cleanup();
  t.close();
});

describe("business UX + AI through the real app shell", () => {
  it(
    "per-customer numbering -> customer code -> code-based issue preview -> typed-confirm delete -> Ask card Confirm",
    { timeout: 30_000 },
    async () => {
      const user = userEvent.setup({ delay: null });
      const biz = await createBusiness(repos, {
        name: "Acme Studio",
        number_pattern: "{CUST}-{SEQ:3}",
      });
      const customer = await createCustomer(repos, {
        business_id: biz.id,
        name: "Acme Co",
        default_rate_cents: 10000,
      });
      render(<App />);
      await screen.findByRole("heading", { level: 1, name: "Dashboard" });

      // --- [Business settings] switch to per-customer numbering (guarded by the {CUST} pattern)
      await goTo(user, "Business settings");
      await screen.findByRole("heading", { level: 1, name: "Business settings" });
      const save = await screen.findByRole("button", { name: "Save business" });
      await waitFor(() => expect((save as HTMLButtonElement).disabled).toBe(false));
      await user.click(screen.getByRole("tab", { name: "Invoices & estimates" }));
      const group = await screen.findByRole("group", { name: "Invoice numbering" });
      await user.click(within(group).getByLabelText("Separate sequence per customer"));
      await user.click(screen.getByRole("button", { name: "Save business" }));
      await screen.findByText("Business saved.");
      expect((await repos.businesses.getBusiness(biz.id))!.seq_scope).toBe("customer");

      // --- [Customers] set the customer code that {CUST} expands to
      await goTo(user, "Customers");
      const table = await screen.findByRole("table", { name: "Customers" });
      const row = (await within(table).findByText("Acme Co")).closest("tr") as HTMLElement;
      await user.click(within(row).getByRole("button", { name: "Edit" }));
      await user.type(await screen.findByLabelText("Customer code"), "ACME");
      await user.click(screen.getByRole("button", { name: "Save customer" }));
      await screen.findByText("Customer saved.");
      expect((await repos.businesses.getCustomer(customer.id))!.external_id).toBe("ACME");

      // --- [Issue] the dialog placeholder previews the code-based number, then issues it
      const draft = await createDraft(repos, {
        business_id: biz.id,
        customer_id: customer.id,
        lines: [
          {
            kind: "item",
            description: "Design",
            quantity_milli: 1000,
            unit_price_cents: 50000,
          },
        ],
      });
      await goTo(user, "Invoices");
      const listTable = await screen.findByRole("table", { name: "Invoices" });
      await waitFor(() => expect(within(listTable).getAllByRole("row").length).toBeGreaterThan(1));
      await user.click(screen.getByRole("button", { name: "Actions for draft" }));
      await user.click(await screen.findByRole("menuitem", { name: "Open" }));
      await screen.findByRole("region", { name: "Invoice detail" });
      await user.click(screen.getByRole("button", { name: "Issue" }));
      const dialog = await screen.findByRole("dialog", { name: "Issue invoice" });
      const numberInput = within(dialog).getByLabelText(
        "Invoice number (leave blank to use ACME-001)",
      ) as HTMLInputElement;
      expect(numberInput.placeholder).toBe("ACME-001");
      await user.click(within(dialog).getByRole("button", { name: "Confirm issue" }));
      await waitFor(async () =>
        expect((await getInvoiceDetail(repos, draft.id))!.number).toBe("ACME-001"),
      );
      expect((await repos.businesses.getCustomer(customer.id))!.next_seq).toBe(2);

      // --- [Delete] back on the list: typed confirmation gates the delete; the number is not reused
      await goTo(user, "Dashboard");
      await goTo(user, "Invoices");
      await user.click(await screen.findByRole("button", { name: "Actions for ACME-001" }));
      await user.click(await screen.findByRole("menuitem", { name: "Delete…" }));
      const del = await screen.findByRole("dialog", { name: "Delete invoice ACME-001?" });
      const confirmDelete = within(del).getByRole("button", { name: "Delete invoice" });
      expect(confirmDelete).toHaveProperty("disabled", true);
      await user.type(within(del).getByRole("textbox"), "ACME-001");
      await user.click(confirmDelete);
      await screen.findByText("Invoice ACME-001 deleted.");
      expect(await getInvoiceDetail(repos, draft.id)).toBeNull();
      expect(await listInvoices(repos, { business_id: biz.id })).toHaveLength(0);

      // --- [Ask] a prepared invoice card: nothing is written until Confirm
      llm.steps.push(
        {
          toolCalls: [
            {
              id: "c1",
              name: "prepare_create_invoice",
              arguments: {
                customer: "Acme",
                period_start: "2026-03-01",
                period_end: "2026-03-14",
                lines: [{ description: "Design", hours: 2 }],
                issue: true,
              },
            },
          ],
        },
        { content: "Prepared. Please review the card." },
      );
      await goTo(user, "Ask");
      const question = (await screen.findByRole("textbox", {
        name: "Your question",
      })) as HTMLTextAreaElement;
      await waitFor(() => expect(question.disabled).toBe(false));
      await user.type(question, "bill acme for two hours");
      await user.click(screen.getByRole("button", { name: "Send" }));
      const confirmCard = await screen.findByRole("button", { name: /^Confirm/ });
      expect(await listInvoices(repos, { business_id: biz.id })).toHaveLength(0);
      await user.click(confirmCard);
      await screen.findByText("Confirmed.");

      const created = await listInvoices(repos, { business_id: biz.id });
      expect(created).toHaveLength(1);
      expect(created[0]).toMatchObject({ number: "ACME-002", total_cents: 20000 });

      // --- the new invoice is visible on the Invoices page
      await goTo(user, "Invoices");
      const finalTable = await screen.findByRole("table", { name: "Invoices" });
      expect(await within(finalTable).findByText("ACME-002")).toBeTruthy();
    },
  );
});
