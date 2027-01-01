// @vitest-environment jsdom
/**
 * No-Ollama regression: with the LLM bridge unreachable, the app renders every existing page as
 * before, Ask and Settings show setup notices, and nothing rejects unhandled.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTaking } from "./support/typed-mock";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AppSettings } from "../src/settings";
import type { Database, Repositories } from "../src/core";
import { DEFAULT_ACCOUNT_VIEW_STATE } from "../src/core/account-view-types";

const reposStub: Repositories = {
  accounts: {} as Repositories["accounts"],
  agentQueries: {
    accountTree: vi.fn(async () => []),
  } as unknown as Repositories["agentQueries"],
  chat: { listConversations: vi.fn(async () => []) } as unknown as Repositories["chat"],
  changeSets: {
    list: vi.fn(async () => []),
  } as unknown as Repositories["changeSets"],
  pdfLayouts: {} as Repositories["pdfLayouts"],
  taxLines: {
    list: vi.fn(async () => []),
    listMappings: vi.fn(async () => []),
  } as unknown as Repositories["taxLines"],
  accountViews: {
    list: vi.fn(async () => []),
    getState: vi.fn(async () => DEFAULT_ACCOUNT_VIEW_STATE),
    setState: vi.fn(async () => {}),
  } as unknown as Repositories["accountViews"],
  categories: {} as Repositories["categories"],
  importLog: {} as Repositories["importLog"],
  ledger: {
    listAccounts: vi.fn(async () => []),
    sumSplitsByAccount: vi.fn(async () => []),
    listReconcileSummaries: vi.fn(async () => []),
  } as unknown as Repositories["ledger"],
  payees: { list: vi.fn(async () => []) } as unknown as Repositories["payees"],
  payments: { list: vi.fn(async () => []) } as unknown as Repositories["payments"],
  recurringBills: {
    list: vi.fn(async () => []),
    listSuggestionDismissals: vi.fn(async () => []),
  } as unknown as Repositories["recurringBills"],
  statements: {
    latestStatementBalance: vi.fn(async () => null),
    listImports: vi.fn(async () => []),
  } as unknown as Repositories["statements"],
  batch: vi.fn(async () => []),
  withTransaction: async <T,>(work: (repos: Repositories) => Promise<T>) => work(reposStub),
} as unknown as Repositories;
const dbStub = {} as Database;
const openBookMock = mockTaking<[string]>()(async () => ({ db: dbStub, repos: reposStub }));
const invokeMock = vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>(async () => undefined);

const bridgeDown = (what: string) => async (): Promise<never> => {
  throw { kind: "unreachable", message: `${what}: connection refused` };
};
const llmStatusMock = vi.fn(bridgeDown("status"));
const llmListModelsMock = vi.fn(bridgeDown("models"));
const hardwareProfileMock = vi.fn(bridgeDown("hardware"));
const createOllamaProviderMock = vi.fn();

let persistedSettings: AppSettings;

vi.mock("../src/book", () => ({
  BOOK_FILE_NAME: "fin-app.db",
  openBook: (path: string) => openBookMock(path),
}));

vi.mock("../src/backup", () => ({
  backupNow: vi.fn(),
  listBackups: vi.fn(async () => []),
  restoreBackup: vi.fn(async () => {}),
  runScheduledBackupIfDue: vi.fn(async () => ({ status: "skipped", reason: "disabled" })),
}));

vi.mock("../src/settings", () => ({
  DEFAULT_BACKUPS: { enabled: true, retention: 20, intervalDays: 7, lastBackupAt: null },
  loadSettings: async () => ({ ...persistedSettings, backups: { ...persistedSettings.backups } }),
  updateSettings: async (patch: Partial<AppSettings>) => {
    persistedSettings = { ...persistedSettings, ...patch };
    return persistedSettings;
  },
}));

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onCloseRequested: async () => () => {}, destroy: async () => {} }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: async () => null }));
vi.mock("@tauri-apps/api/path", () => ({
  appConfigDir: async () => "/home/test/.config/fin-app/",
  join: async (a: string, b: string) => `${a}/${b}`,
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: async () => {} }));

vi.mock("../src/llm-bridge", () => ({
  llmStatus: (...args: unknown[]) => llmStatusMock(...(args as [])),
  llmListModels: (...args: unknown[]) => llmListModelsMock(...(args as [])),
  llmLoadedModels: vi.fn(async () => {
    throw { kind: "unreachable", message: "connection refused" };
  }),
  hardwareProfile: (...args: unknown[]) => hardwareProfileMock(...(args as [])),
  readonlySqlQuery: vi.fn(async () => {
    throw { kind: "noBook", message: "no book" };
  }),
  createOllamaProvider: (...args: unknown[]) => createOllamaProviderMock(...args),
  createReadonlySqlPort: vi.fn(),
}));

vi.mock("../src/ai-settings", () => {
  const defaults = {
    baseUrl: "http://127.0.0.1:11434",
    primaryModel: null,
    numCtx: 16384,
    sqlToolEnabled: false,
  };
  return {
    DEFAULT_AI_SETTINGS: defaults,
    loadAiSettings: vi.fn(async () => defaults),
    saveAiSettings: vi.fn(async () => {}),
    validateAiSettings: vi.fn(() => ({ ok: true })),
  };
});

vi.mock("../src/pages/PaymentsPage", () => ({
  PaymentsPage: () => (
    <section className="page">
      <h1>Payments</h1>
    </section>
  ),
}));
vi.mock("../src/pages/ReportsPage", () => ({
  ReportsPage: () => (
    <section className="page">
      <h1>Reports</h1>
    </section>
  ),
}));

import App from "../src/App";

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown): void => {
  unhandled.push(reason);
};

/** Sidebar order of the page registry (no Register entry, D6) and each page's `<h1>`. */
const PAGE_HEADINGS: [nav: string, heading: string][] = [
  ["Dashboard", "Dashboard"],
  ["Accounts", "Accounts"],
  ["Payments", "Payments"],
  ["Search", "Search"],
  ["Bills Grid", "Bills Grid"],
  ["Reports", "Reports"],
  ["Ask", "Ask"],
  ["Proposals", "Proposals"],
  ["Import", "Import"],
  ["Export", "Export"],
  ["Manage Entities", "Manage Entities"],
  ["Help", "Help"],
  ["Settings", "Settings"],
];

beforeAll(() => {
  process.on("unhandledRejection", onUnhandled);
});
afterAll(() => {
  process.off("unhandledRejection", onUnhandled);
});

beforeEach(() => {
  persistedSettings = {
    bookPath: "/tmp/fin-app/fin-app.db",
    bookMode: "local",
    lastSharedPath: null,
    defaultYear: null,
    backups: { enabled: false, retention: 20, intervalDays: 7, lastBackupAt: null },
  };
  unhandled.length = 0;
  openBookMock.mockClear();
  invokeMock.mockReset();
  invokeMock.mockResolvedValue(undefined);
  llmStatusMock.mockClear();
  llmListModelsMock.mockClear();
  hardwareProfileMock.mockClear();
  createOllamaProviderMock.mockReset();
});

afterEach(async () => {
  cleanup();
  // Give any dangling rejection a macrotask to surface before asserting.
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(unhandled).toEqual([]);
});

describe("app without Ollama", () => {
  it("renders every page with its heading and keeps the sidebar intact", async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });

    const nav = screen.getAllByRole("navigation")[0];
    const labels = Array.from(
      nav.querySelectorAll(".sidebar__nav .nav-item, .sidebar__footer .nav-item"),
    ).map((b) => b.textContent);
    expect(labels).toEqual(PAGE_HEADINGS.map(([label]) => label));

    for (const [label, heading] of PAGE_HEADINGS) {
      await user.click(within(nav).getByRole("button", { name: label }));
      await screen.findByRole("heading", { level: 1, name: heading });
      if (label === "Proposals") {
        // Wait for the async load to settle (real empty state), then assert no load error.
        await screen.findByText("Nothing to review");
        expect(screen.queryByText(/Could not load proposals/)).toBeNull();
        expect(screen.queryByRole("alert")).toBeNull();
      }
    }
    expect(openBookMock).toHaveBeenCalledWith("/tmp/fin-app/fin-app.db");
  });

  it("Ask shows the setup notice, disables the question box and never builds a provider", async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });

    await user.click(screen.getByRole("button", { name: "Ask" }));
    await screen.findByRole("heading", { level: 1, name: "Ask" });
    expect(await screen.findByText(/The assistant needs a local Ollama model/)).toBeTruthy();
    expect(
      (screen.getByRole("textbox", { name: "Your question" }) as HTMLTextAreaElement).disabled,
    ).toBe(true);
    await waitFor(() => expect(llmStatusMock).toHaveBeenCalled());
    expect(createOllamaProviderMock).not.toHaveBeenCalled();
  });

  it("Settings shows the Ollama setup notice and the rest of Settings still works", async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });

    await user.click(screen.getByRole("button", { name: "Settings" }));
    await screen.findByRole("heading", { level: 1, name: "Settings" });
    await user.click(screen.getByRole("tab", { name: "AI assistant" }));
    expect(await screen.findByText(/Ollama not detected at/)).toBeTruthy();
    expect(screen.getByText(/Install Ollama from ollama\.com\/download/)).toBeTruthy();
    await user.click(screen.getByRole("tab", { name: "Shared book" }));
    expect(screen.getByLabelText("Default year")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open book folder" })).toBeTruthy();
    await waitFor(() => expect(llmStatusMock).toHaveBeenCalled());
  });

  it("other pages never touch the LLM bridge", async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    for (const label of ["Accounts", "Bills Grid", "Import"]) {
      await user.click(screen.getByRole("button", { name: label }));
      await screen.findByRole("heading", { level: 1, name: label });
    }
    expect(llmStatusMock).not.toHaveBeenCalled();
    expect(llmListModelsMock).not.toHaveBeenCalled();
    expect(hardwareProfileMock).not.toHaveBeenCalled();
    expect(createOllamaProviderMock).not.toHaveBeenCalled();
  });

  it("a bridge that throws a non-LlmError value still degrades quietly", async () => {
    llmStatusMock.mockImplementation(async () => {
      throw new Error("tauri not available");
    });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await user.click(screen.getByRole("button", { name: "Ask" }));
    expect(await screen.findByText(/The assistant needs a local Ollama model/)).toBeTruthy();
  });

  it("an Ollama that answers but is not reachable (reachable: false) also shows the setup notice", async () => {
    llmStatusMock.mockImplementation((async () => ({
      reachable: false,
      version: null,
      baseUrl: "http://127.0.0.1:11434",
      localOnly: "unknown",
      error: "connection refused",
    })) as never);
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await user.click(screen.getByRole("button", { name: "Ask" }));
    expect(await screen.findByText(/The assistant needs a local Ollama model/)).toBeTruthy();
    expect(
      (screen.getByRole("textbox", { name: "Your question" }) as HTMLTextAreaElement).disabled,
    ).toBe(true);
  });
});
