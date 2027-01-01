// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTaking } from "./support/typed-mock";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AppSettings } from "../src/settings";
import type { Database, Repositories } from "../src/core";

// App-level behavior when a local book opens read-only because a newer fin-app saved it.
// App keeps module-level once-per-session flags, so each test loads a fresh App module.

const reposStub = {
  chat: { listConversations: vi.fn(async () => []) },
  ledger: { listAccounts: vi.fn(async () => []) },
} as unknown as Repositories;
const dbStub = {} as Database;
const openBookMock = vi.fn(async (path: string) => ({ db: dbStub, repos: reposStub, path }));
const invokeMock = vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>(async () => undefined);
const dialogOpenMock = mockTaking<[unknown]>()(async () => null as string | null);
const scheduledBackupMock = vi.fn(async () => ({ status: "skipped", reason: "disabled" }));
const checkForUpdateMock = vi.fn(async () => ({ status: "up-to-date" }));
const archiveRenamesMock = vi.fn((repos: unknown, opts: { readOnly: boolean }) => ({
  repos,
  opts,
}));

let persistedSettings: AppSettings;

vi.mock("../src/book", () => ({
  BOOK_FILE_NAME: "fin-app.db",
  openBook: (path: string) => openBookMock(path),
}));
vi.mock("../src/backup", () => ({
  runScheduledBackupIfDue: () => scheduledBackupMock(),
}));
vi.mock("../src/updater", () => ({
  checkForUpdate: () => checkForUpdateMock(),
}));
vi.mock("../src/statement-archive-renames", () => ({
  startStatementArchiveRenames: (repos: unknown, opts: { readOnly: boolean }) =>
    archiveRenamesMock(repos, opts),
}));
vi.mock("../src/settings", () => ({
  loadSettings: async () => ({ ...persistedSettings }),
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
vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: (options: unknown) => dialogOpenMock(options),
}));
vi.mock("@tauri-apps/api/path", () => ({
  appConfigDir: async () => "/home/test/.config/fin-app/",
  join: async (a: string, b: string) => `${a}/${b}`,
}));
vi.mock("../src/pages/DashboardPage", () => ({
  DashboardPage: () => (
    <section className="page">
      <h1>Dashboard</h1>
    </section>
  ),
}));
vi.mock("../src/pages/SettingsPage", () => ({
  SettingsPage: ({ params }: { params?: { settingsTab?: string } | null }) => (
    <section className="page">
      <h1>Settings</h1>
      <p>{`settingsTab:${params?.settingsTab ?? "none"}`}</p>
    </section>
  ),
}));

const REASON = "this book was saved by a newer version of fin-app; update fin-app to make changes";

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

function statusCalls(): number {
  return invokeMock.mock.calls.filter(([cmd]) => cmd === "shared_book_status").length;
}

async function loadApp() {
  vi.resetModules();
  return (await import("../src/App")).default;
}

// Each test loads the whole app with a cold dynamic import (vi.resetModules); under full-suite
// load that alone can pass the 5 s default, so this file gets 30 s (the global timeout is unchanged).
describe("newer local book banner", { timeout: 30_000 }, () => {
  beforeEach(() => {
    persistedSettings = {
      bookPath: "/tmp/fin-app/fin-app.db",
      bookMode: "local",
      lastSharedPath: null,
      defaultYear: null,
      backups: { enabled: true, retention: 20, intervalDays: 7, lastBackupAt: null },
    };
    openBookMock.mockClear();
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(undefined);
    dialogOpenMock.mockReset();
    scheduledBackupMock.mockClear();
    checkForUpdateMock.mockClear();
    archiveRenamesMock.mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it("explains a newer book at startup and starts no background writes", async () => {
    invokeMock.mockImplementation(async (cmd) =>
      cmd === "shared_book_status" ? localStatus(REASON) : undefined,
    );
    const App = await loadApp();
    render(<App />);

    await screen.findByText(/This book is read-only/);
    expect(screen.getByText(/update fin-app to make changes\. Install the update/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
    expect(statusCalls()).toBe(1);
    expect(scheduledBackupMock).not.toHaveBeenCalled();
    expect(archiveRenamesMock).toHaveBeenCalledTimes(1);
    expect(archiveRenamesMock.mock.calls[0][1].readOnly).toBe(true);
    await waitFor(() => expect(checkForUpdateMock).toHaveBeenCalledTimes(1));

    await userEvent.setup().click(screen.getByRole("button", { name: "Go to Settings" }));
    await screen.findByRole("heading", { level: 1, name: "Settings" });
    expect(screen.getByText("settingsTab:updates")).toBeTruthy();
  });

  it("explains a newer book chosen from first run", async () => {
    persistedSettings = { ...persistedSettings, bookPath: null };
    dialogOpenMock.mockResolvedValue("/tmp/chosen");
    invokeMock.mockImplementation(async (cmd) =>
      cmd === "shared_book_status" ? localStatus(REASON) : undefined,
    );
    const App = await loadApp();
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole("button", { name: /Choose a folder/i }));
    await screen.findByText(/This book is read-only/);
    expect(statusCalls()).toBe(1);
    expect(scheduledBackupMock).not.toHaveBeenCalled();
    expect(archiveRenamesMock.mock.calls[0][1].readOnly).toBe(true);
    expect(checkForUpdateMock).toHaveBeenCalledTimes(1);
  });

  it("treats a writable book as today", async () => {
    invokeMock.mockImplementation(async (cmd) =>
      cmd === "shared_book_status" ? localStatus(null) : undefined,
    );
    const App = await loadApp();
    render(<App />);

    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    expect(screen.queryByText(/This book is read-only/)).toBeNull();
    expect(scheduledBackupMock).toHaveBeenCalledTimes(1);
    expect(archiveRenamesMock.mock.calls[0][1].readOnly).toBe(false);
  });

  it("treats a failed status call as writable", async () => {
    invokeMock.mockImplementation(async (cmd) => {
      if (cmd === "shared_book_status") throw new Error("status unavailable");
      return undefined;
    });
    const App = await loadApp();
    render(<App />);

    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    expect(screen.queryByText(/This book is read-only/)).toBeNull();
    expect(scheduledBackupMock).toHaveBeenCalledTimes(1);
    expect(archiveRenamesMock.mock.calls[0][1].readOnly).toBe(false);
  });

  it("shows no local banner for a shared book", async () => {
    persistedSettings = { ...persistedSettings, bookMode: "shared", bookPath: "/share/fin-app.db" };
    const App = await loadApp();
    render(<App />);

    await screen.findByRole("heading", { name: /shared/i });
    expect(screen.queryByText(/This book is read-only/)).toBeNull();
    expect(statusCalls()).toBe(0);
  });
});
