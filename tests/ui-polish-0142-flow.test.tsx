// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTaking } from "./support/typed-mock";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  createBusiness,
  createCustomer,
  createDraft,
  issueInvoice,
  receivablesSummary,
} from "../src/core";
import type { AppSettings } from "../src/settings";
import { openTestDb, type TestDb } from "./support/test-db";

/**
 * Flow tests for the ui-polish-0142 fixes (archived-business receivables, read-only local book,
 * Ask composer) through the REAL App shell and pages over an in-memory test database. Only the
 * Tauri bridges, updater, backups, settings persistence and the model server are mocked.
 */

let t: TestDb;
let persistedSettings: AppSettings;
let bookStatus: unknown = null;
const openBookMock = mockTaking<[string]>()(async () => ({ db: t.db, repos: t.repos }));
const invokeMock = vi.hoisted(() =>
  vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>(async () => undefined),
);

vi.mock("../src/core", async (importOriginal) => {
  const core = await importOriginal<typeof import("../src/core")>();
  return { ...core, receivablesSummary: vi.fn(core.receivablesSummary) };
});
vi.mock("../src/book", () => ({
  BOOK_FILE_NAME: "fin-app.db",
  openBook: (path: string) => openBookMock(path),
}));
vi.mock("../src/modules/business/invoice-files", () => ({
  archiveInvoiceDocuments: vi.fn(),
  archiveStatementPdf: vi.fn(),
  attachInvoiceFile: vi.fn(),
  readLogoPng: vi.fn(),
  readTrackerWorkbook: vi.fn(),
}));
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
      digest: "qwen3.5:9b",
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
  hardwareProfile: async () => ({
    os: "linux",
    arch: "x86_64",
    cpuModel: "Test CPU",
    physicalCores: 8,
    logicalCores: 16,
    totalRamBytes: 62 * 2 ** 30,
    cpuFeatures: [],
    gpus: [],
    primaryGpu: null,
  }),
  createOllamaProvider: () => ({ chat: vi.fn(), cancel: vi.fn() }),
  createReadonlySqlPort: () => ({}),
}));
vi.mock("../src/ai-settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ai-settings")>()),
  DEFAULT_AI_SETTINGS: {
    baseUrl: "http://127.0.0.1:11434",
    primaryModel: "qwen3.5:9b",
    numCtx: 16384,
    sqlToolEnabled: false,
  },
  loadAiSettings: async () => ({
    baseUrl: "http://127.0.0.1:11434",
    primaryModel: "qwen3.5:9b",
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
  invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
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
vi.mock("@tauri-apps/plugin-opener", () => ({
  revealItemInDir: vi.fn(async () => {}),
  openUrl: vi.fn(async () => {}),
}));

import App from "../src/App";
import { ReceivablesPage } from "../src/modules/business/pages/ReceivablesPage";
import { ChatPage } from "../src/pages/ChatPage";

const READ_ONLY_REASON =
  "this book was saved by a newer version of fin-app; update fin-app to make changes";

function isoDaysAgo(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() - days);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function localStatus(readOnlyReason: string | null) {
  return {
    mode: "local",
    sharedPath: null,
    localPath: null,
    state: null,
    lastWriteBackUnix: null,
    readOnlyReason,
    lockHolder: null,
    lastError: null,
    conflictCopyPath: null,
  };
}

beforeEach(() => {
  t = openTestDb();
  persistedSettings = {
    bookPath: "/tmp/fin-app/fin-app.db",
    bookMode: "local",
    lastSharedPath: null,
    defaultYear: null,
    backups: { enabled: true, retention: 20, intervalDays: 7, lastBackupAt: null },
  };
  bookStatus = null;
  openBookMock.mockClear();
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (cmd) =>
    cmd === "shared_book_status" ? bookStatus : undefined,
  );
});

afterEach(() => {
  cleanup();
  t.close();
});

async function goTo(user: ReturnType<typeof userEvent.setup>, label: string) {
  const nav = screen.getByRole("navigation", { name: "Main" });
  await user.click(within(nav).getByRole("button", { name: label }));
}

describe("archived business through the real app", () => {
  it("hides the A/R card and Receivables on archive and restores both with the same cents on unarchive", async () => {
    const biz = await createBusiness(t.repos, { name: "Acme Studio", payment_terms_days: 30 });
    const cust = await createCustomer(t.repos, { business_id: biz.id, name: "Globex" });
    const draft = await createDraft(t.repos, {
      business_id: biz.id,
      customer_id: cust.id,
      lines: [
        { kind: "item", description: "Service", quantity_milli: 1000, unit_price_cents: 150050 },
      ],
    });
    await issueInvoice(t.repos, draft.id, { issueDate: isoDaysAgo(60) });

    const user = userEvent.setup();
    render(<App />);

    // --- active: the dashboard card shows the overdue invoice
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    const summary = await screen.findByRole("region", { name: "Accounts receivable summary" });
    expect(summary.textContent).toContain("1 overdue invoice");
    expect(summary.textContent).toContain("$1,500.50");

    // --- archive through Business settings
    await goTo(user, "Business settings");
    await screen.findByRole("heading", { level: 1, name: "Business settings" });
    await user.click(await screen.findByRole("button", { name: /^Acme Studio/ }));
    await user.click(await screen.findByRole("button", { name: "Archive" }));
    expect(await screen.findByText("Acme Studio was archived.")).toBeTruthy();
    // loading finished: the list reloaded and now offers Unarchive
    await screen.findByRole("button", { name: "Unarchive" });

    // --- the dashboard card is gone (dashboard and the card's own summary loaded first)
    const summarySpy = vi.mocked(receivablesSummary);
    summarySpy.mockClear();
    await goTo(user, "Dashboard");
    await screen.findByRole("heading", { name: /^Recurring bills in / });
    await waitFor(() => expect(summarySpy).toHaveBeenCalled());
    await act(async () => {
      await Promise.all(summarySpy.mock.results.map((r) => r.value));
    });
    await waitFor(() => expect(screen.queryByText("Accounts receivable")).toBeNull());
    expect(screen.queryByRole("region", { name: "Accounts receivable summary" })).toBeNull();
    cleanup();

    // --- Receivables rendered directly: empty state, button opens Business settings
    const onOpenPage = vi.fn();
    render(<ReceivablesPage repos={t.repos} onOpenPage={onOpenPage} />);
    expect(await screen.findByText("No active business")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Receivables summary" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Open Business settings" }));
    expect(onOpenPage).toHaveBeenCalledWith("business-settings");
    cleanup();

    // --- unarchive in Business settings (reachable again through the app)
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await screen.findByRole("heading", { name: /^Recurring bills in / });
    await goTo(user, "Settings");
    await user.click(await screen.findByRole("tab", { name: "Modules" }));
    const row = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-module="business"]');
      if (el === null) throw new Error("Business card not shown yet");
      return el;
    });
    await user.click(within(row).getByRole("button", { name: "Business settings" }));
    await screen.findByRole("heading", { level: 1, name: "Business settings" });
    await user.click(await screen.findByRole("button", { name: /^Acme Studio/ }));
    await user.click(await screen.findByRole("button", { name: "Unarchive" }));
    expect(await screen.findByText("Acme Studio was restored.")).toBeTruthy();

    // --- the card and the Receivables figures are back with the same cents
    await goTo(user, "Dashboard");
    const back = await screen.findByRole("region", { name: "Accounts receivable summary" });
    expect(back.textContent).toContain("1 overdue invoice");
    expect(back.textContent).toContain("$1,500.50");
    cleanup();

    render(<ReceivablesPage repos={t.repos} onOpenPage={onOpenPage} />);
    const kpis = await screen.findByRole("region", { name: "Receivables summary" });
    expect(kpis.textContent).toContain("$1,500.50");
    expect(screen.queryByText("No active business")).toBeNull();
  });
});

describe("read-only local book through the real app", () => {
  it("shows the banner and opens Settings with writes disabled and updates enabled", async () => {
    bookStatus = localStatus(READ_ONLY_REASON);
    const user = userEvent.setup();
    render(<App />);

    await screen.findByText(/This book is read-only/);
    await user.click(screen.getByRole("button", { name: "Go to Settings" }));
    await screen.findByRole("heading", { level: 1, name: "Settings" });

    // The notice opens the Updates tab.
    expect(screen.getByRole("tab", { name: "Updates" }).getAttribute("aria-selected")).toBe("true");
    const update = screen.getByRole("button", { name: "Check for updates" });
    expect((update as HTMLButtonElement).disabled).toBe(false);
    await user.click(screen.getByRole("tab", { name: "Backups" }));
    const backUp = await screen.findByRole("button", { name: "Back up now" });
    await waitFor(() => expect((backUp as HTMLButtonElement).disabled).toBe(true));
    await user.click(screen.getByRole("tab", { name: "Shared book" }));
    const move = screen.getByRole("button", { name: "Move book to shared location…" });
    expect((move as HTMLButtonElement).disabled).toBe(true);
  });

  it("keeps Settings actions enabled for a writable local book", async () => {
    bookStatus = localStatus(null);
    const user = userEvent.setup();
    render(<App />);

    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    expect(screen.queryByText(/This book is read-only/)).toBeNull();
    await goTo(user, "Settings");
    await user.click(await screen.findByRole("tab", { name: "Backups" }));
    const backUp = await screen.findByRole("button", { name: "Back up now" });
    await user.click(screen.getByRole("tab", { name: "Shared book" }));
    const move = screen.getByRole("button", { name: "Move book to shared location…" });
    await waitFor(() => expect((move as HTMLButtonElement).disabled).toBe(false));
    expect((backUp as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("Ask composer markup", () => {
  it("renders the textarea and its hint in the same chat-form, linked by aria-describedby", async () => {
    render(<ChatPage repos={t.repos} />);
    const input = (await screen.findByRole("textbox", {
      name: "Your question",
    })) as HTMLTextAreaElement;
    await waitFor(() => expect(input.disabled).toBe(false));

    const form = input.closest("form.chat-form") as HTMLElement;
    expect(form).not.toBeNull();
    const hintId = input.getAttribute("aria-describedby");
    expect(hintId).toBeTruthy();
    const hint = form.querySelector(`#${hintId}`) as HTMLElement;
    expect(hint).not.toBeNull();
    expect(hint.classList.contains("chat-hint")).toBe(true);
    expect(hint.textContent).toBe("Enter sends, Shift+Enter adds a line.");
  });
});
