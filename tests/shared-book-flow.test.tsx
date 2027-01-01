// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AppSettings } from "../src/settings";
import type { Database, Repositories } from "../src/core";
import { DEFAULT_ACCOUNT_VIEW_STATE } from "../src/core/account-view-types";

// Flow test: <App /> from a real-shaped shared state with nothing pre-selected.
// The invoke mock returns the exact JSON shapes the Rust commands serialize
// (camelCase fields, snake_case enum spellings, `local` tagged by `kind`).

const SHARED_PATH = "/share/fin-app.db";
const LOCAL_PATH = "/home/test/.local/share/fin-app/shared/abc/fin-app.db";
const NOW_S = Math.floor(Date.now() / 1000);

const reposStub: Repositories = {
  accounts: {} as Repositories["accounts"],
  agentQueries: {} as Repositories["agentQueries"],
  chat: { listConversations: vi.fn(async () => []) } as unknown as Repositories["chat"],
  changeSets: {} as Repositories["changeSets"],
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
const openBookMock = vi.fn<(path: string) => Promise<{ db: Database; repos: typeof reposStub }>>(
  async () => ({ db: dbStub, repos: reposStub }),
);
const invokeMock = vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>(async () => undefined);

let persistedSettings: AppSettings;

vi.mock("../src/book", () => ({
  BOOK_FILE_NAME: "fin-app.db",
  openBook: (path: string) => openBookMock(path),
}));

vi.mock("../src/backup", () => ({
  backupNow: vi.fn(async () => ({})),
  listBackups: vi.fn(async () => []),
  restoreBackup: vi.fn(async () => {}),
  runScheduledBackupIfDue: vi.fn(async () => ({ status: "skipped", reason: "disabled" })),
}));

vi.mock("../src/settings", () => ({
  DEFAULT_BACKUPS: { enabled: true, retention: 20, intervalDays: 7, lastBackupAt: null },
  loadSettings: async () => ({ ...persistedSettings, backups: { ...persistedSettings.backups } }),
  updateSettings: async (patch: Partial<AppSettings>) => {
    persistedSettings = { ...persistedSettings, ...patch };
    return { ...persistedSettings };
  },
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
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn(async () => {}) }));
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

const OFFICE_LOCK = {
  version: 1,
  lockId: "0123456789abcdef0123456789abcdef",
  computer: "OFFICE-PC",
  user: "sam",
  appVersion: "0.4.0",
  pid: 4242,
  openedAtUnix: NOW_S - 3600,
  heartbeatAtUnix: NOW_S - 30,
};

function probeJson(overrides: Record<string, unknown> = {}) {
  return {
    sharedPath: SHARED_PATH,
    reachable: true,
    exists: true,
    lock: null,
    lockStale: false,
    lockIsOwnComputer: false,
    local: { kind: "none" },
    hasLocalCopy: false,
    openHere: false,
    ...overrides,
  };
}

function statusJson(overrides: Record<string, unknown> = {}) {
  return {
    mode: "shared",
    sharedPath: SHARED_PATH,
    localPath: LOCAL_PATH,
    state: "saved",
    lastWriteBackUnix: null,
    readOnlyReason: null,
    lockHolder: null,
    lastError: null,
    conflictCopyPath: null,
    ...overrides,
  };
}

function calls(cmd: string) {
  return invokeMock.mock.calls.filter((c) => c[0] === cmd).map((c) => c[1]);
}

describe("shared book flow from a real-shaped state", () => {
  beforeEach(() => {
    persistedSettings = {
      bookPath: SHARED_PATH,
      bookMode: "shared",
      lastSharedPath: null,
      defaultYear: null,
      backups: { enabled: false, retention: 20, intervalDays: 7, lastBackupAt: null },
    };
    openBookMock.mockClear();
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
  });

  it("lock held by another computer: lock screen, open read-only, banner, Save disabled", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "shared_book_probe") return probeJson({ lock: OFFICE_LOCK });
      if (cmd === "shared_book_open") {
        return {
          localPath: LOCAL_PATH,
          status: statusJson({
            state: "read_only",
            readOnlyReason: "in use on OFFICE-PC (sam)",
            lockHolder: OFFICE_LOCK,
          }),
        };
      }
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    await screen.findByRole("heading", { name: "The shared book is in use" });
    expect(screen.getByText(/OFFICE-PC \(sam\)/)).toBeTruthy();
    // A fresh foreign lock cannot be taken over.
    expect((screen.getByRole("button", { name: "Take over" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(calls("shared_book_open")).toHaveLength(0);

    await user.click(screen.getByRole("button", { name: "Open read-only" }));

    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    expect(calls("shared_book_open")).toEqual([
      { path: SHARED_PATH, intent: "read_only", recovery: null },
    ]);
    expect(openBookMock).toHaveBeenCalledWith(LOCAL_PATH);
    const banner = await screen.findByText(/Read-only: in use on OFFICE-PC \(sam\)/);
    expect(banner.textContent).toContain("Changes can't be saved");
    expect(
      (screen.getByRole("button", { name: "Save to share" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(calls("shared_book_save")).toHaveLength(0);
  });

  it("no lock: opens directly for write and Save to share calls shared_book_save", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "shared_book_probe") return probeJson();
      if (cmd === "shared_book_open") {
        return { localPath: LOCAL_PATH, status: statusJson({ lockHolder: { ...OFFICE_LOCK } }) };
      }
      if (cmd === "shared_book_save") {
        return statusJson({ lastWriteBackUnix: NOW_S });
      }
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    expect(screen.queryByRole("heading", { name: "The shared book is in use" })).toBeNull();
    expect(calls("shared_book_open")).toEqual([
      { path: SHARED_PATH, intent: "write", recovery: null },
    ]);
    expect(screen.getByText("Shared · not saved yet")).toBeTruthy();
    const save = screen.getByRole("button", { name: "Save to share" }) as HTMLButtonElement;
    expect(save.disabled).toBe(false);

    await user.click(save);

    await waitFor(() => expect(calls("shared_book_save")).toHaveLength(1));
    await screen.findByText("Shared · saved just now");
    expect(screen.queryByText(/Read-only:/)).toBeNull();
  });

  it("unsaved local changes with the share unchanged: Save my changes opens with write_back_local", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "shared_book_probe") {
        return probeJson({
          local: { kind: "unsaved", sharedUnchanged: true, localModifiedUnix: NOW_S - 7200 },
          hasLocalCopy: true,
        });
      }
      if (cmd === "shared_book_open") {
        return { localPath: LOCAL_PATH, status: statusJson({ lastWriteBackUnix: NOW_S }) };
      }
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    await screen.findByRole("heading", { name: "Unsaved changes" });
    expect(calls("shared_book_open")).toHaveLength(0);

    await user.click(screen.getByRole("button", { name: "Save my changes to the share" }));

    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    expect(calls("shared_book_open")).toEqual([
      { path: SHARED_PATH, intent: "write", recovery: "write_back_local" },
    ]);
    expect(screen.getByText("Shared · saved just now")).toBeTruthy();
  });
});
