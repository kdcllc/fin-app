// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AppSettings } from "../src/settings";

const invokeMock = vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>();
const openDialogMock = vi.fn<(opts: unknown) => Promise<string | null>>();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: (opts: unknown) => openDialogMock(opts),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: async () => {} }));
vi.mock("../src/backup", () => ({
  backupNow: async () => ({}),
  listBackups: async () => [],
  restoreBackup: async () => {},
}));
vi.mock("../src/updater", () => ({
  checkForUpdate: async () => ({ status: "up-to-date" }),
  downloadAndInstall: async () => {},
  getAppVersion: async () => "0.0.0",
  relaunch: async () => ({ status: "ok" }),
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

// In-memory stand-in for settings.json (never touches a real settings file).
const storeData = new Map<string, unknown>();
vi.mock("@tauri-apps/plugin-store", () => ({
  LazyStore: class {
    async get(key: string) {
      return storeData.get(key);
    }
    async set(key: string, value: unknown) {
      storeData.set(key, value);
    }
    async delete(key: string) {
      storeData.delete(key);
    }
    async save() {}
  },
}));

import { SettingsPage } from "../src/pages/SettingsPage";
import { loadSettings, updateSettings } from "../src/settings";

function makeSettings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    bookPath: "/tmp/fin-test/fin-app.db",
    bookMode: "local",
    lastSharedPath: null,
    defaultYear: null,
    backups: { enabled: true, retention: 20, intervalDays: 7, lastBackupAt: null },
    ...overrides,
  };
}

const SHARED_STATUS = {
  mode: "shared",
  sharedPath: "/mnt/invented/fin-app.db",
  localPath: "/tmp/cache/fin-app.db",
  state: "saved",
  lastWriteBackUnix: null,
  readOnlyReason: null,
  lockHolder: null,
  lastError: null,
  conflictCopyPath: null,
  conflictCopyReason: null,
};
const LOCAL_STATUS = { ...SHARED_STATUS, mode: "local", sharedPath: null, state: null };

let closeError: string | null = null;
let moveError: string | null = null;

function backend(status: unknown) {
  invokeMock.mockImplementation(async (cmd: string) => {
    if (cmd === "shared_book_status") return status;
    if (cmd === "shared_book_close") {
      if (closeError !== null) throw closeError;
      return LOCAL_STATUS;
    }
    if (cmd === "move_book_to_shared") {
      if (moveError !== null) throw moveError;
      return "/mnt/invented/fin-app.db";
    }
    return undefined;
  });
}

function renderPage(settings: AppSettings, onSwitchBook = vi.fn(async () => {})) {
  const onUpdate = vi.fn(async () => {});
  render(<SettingsPage settings={settings} onUpdate={onUpdate} onSwitchBook={onSwitchBook} />);
  return { onSwitchBook, onUpdate };
}

async function openSharedTab() {
  await userEvent.click(screen.getByRole("tab", { name: "Shared book" }));
}

describe("Settings → Shared book: switching books", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    openDialogMock.mockReset();
    openDialogMock.mockResolvedValue("/mnt/invented");
    closeError = null;
    moveError = null;
  });
  afterEach(cleanup);

  it("shows both buttons in local and in shared mode", async () => {
    backend(LOCAL_STATUS);
    renderPage(makeSettings());
    await openSharedTab();
    expect(screen.getByRole("button", { name: "Open a shared book…" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Switch to a local book…" })).toBeTruthy();
    cleanup();
    backend(SHARED_STATUS);
    renderPage(makeSettings({ bookMode: "shared", bookPath: "/mnt/invented/fin-app.db" }));
    await openSharedTab();
    expect(screen.getByRole("button", { name: "Open a shared book…" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Switch to a local book…" })).toBeTruthy();
  });

  it("local mode: confirms, closes the local book, then switches to the shared book", async () => {
    backend(LOCAL_STATUS);
    const { onSwitchBook } = renderPage(makeSettings());
    await openSharedTab();
    await userEvent.click(screen.getByRole("button", { name: "Open a shared book…" }));
    expect(openDialogMock).toHaveBeenCalledWith({
      directory: true,
      title: "Choose the shared folder",
    });
    expect(screen.getByText(/Open the shared book at/).textContent).toContain(
      "/mnt/invented/fin-app.db",
    );
    expect(onSwitchBook).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() =>
      expect(onSwitchBook).toHaveBeenCalledWith({
        path: "/mnt/invented/fin-app.db",
        mode: "shared",
      }),
    );
    const names = invokeMock.mock.calls.map((c) => c[0]);
    expect(names.indexOf("shared_book_close")).toBeGreaterThan(-1);
    expect(invokeMock.mock.invocationCallOrder[names.indexOf("shared_book_close")]).toBeLessThan(
      onSwitchBook.mock.invocationCallOrder[0],
    );
  });

  it("local mode: a failed close aborts the switch", async () => {
    backend(LOCAL_STATUS);
    closeError = "could not close the local book";
    const { onSwitchBook } = renderPage(makeSettings());
    await openSharedTab();
    await userEvent.click(screen.getByRole("button", { name: "Open a shared book…" }));
    await userEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await screen.findByText("could not close the local book");
    expect(onSwitchBook).not.toHaveBeenCalled();
  });

  it("cancel changes nothing", async () => {
    backend(LOCAL_STATUS);
    const { onSwitchBook } = renderPage(makeSettings());
    await openSharedTab();
    await userEvent.click(screen.getByRole("button", { name: "Switch to a local book…" }));
    expect(screen.getByText(/Switch to the local book at/).textContent).toContain(
      "/mnt/invented/fin-app.db",
    );
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onSwitchBook).not.toHaveBeenCalled();
    expect(invokeMock.mock.calls.some((c) => c[0] === "shared_book_close")).toBe(false);
  });

  it("shared mode: closes the shared book first, then switches to local", async () => {
    backend(SHARED_STATUS);
    const { onSwitchBook } = renderPage(
      makeSettings({ bookMode: "shared", bookPath: "/mnt/invented/fin-app.db" }),
    );
    await openSharedTab();
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("shared_book_status", undefined));
    await userEvent.click(screen.getByRole("button", { name: "Switch to a local book…" }));
    await userEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() =>
      expect(onSwitchBook).toHaveBeenCalledWith({
        path: "/mnt/invented/fin-app.db",
        mode: "local",
      }),
    );
    const names = invokeMock.mock.calls.map((c) => c[0]);
    expect(names.indexOf("shared_book_close")).toBeGreaterThan(-1);
    expect(invokeMock.mock.invocationCallOrder[names.indexOf("shared_book_close")]).toBeLessThan(
      onSwitchBook.mock.invocationCallOrder[0],
    );
  });

  it("a failed close aborts the switch and shows the error", async () => {
    backend(SHARED_STATUS);
    closeError = "could not write back: share offline";
    const { onSwitchBook } = renderPage(
      makeSettings({ bookMode: "shared", bookPath: "/mnt/invented/fin-app.db" }),
    );
    await openSharedTab();
    await userEvent.click(screen.getByRole("button", { name: "Open a shared book…" }));
    await userEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await screen.findByText("could not write back: share offline");
    expect(onSwitchBook).not.toHaveBeenCalled();
  });

  it("offers Reopen shared book in local mode when a last shared path is kept", async () => {
    backend(LOCAL_STATUS);
    const { onSwitchBook } = renderPage(makeSettings({ lastSharedPath: "/mnt/old/fin-app.db" }));
    await openSharedTab();
    await userEvent.click(
      screen.getByRole("button", { name: "Reopen shared book (/mnt/old/fin-app.db)" }),
    );
    expect(screen.getByText(/Open the shared book at/).textContent).toContain(
      "/mnt/old/fin-app.db",
    );
    await userEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() =>
      expect(onSwitchBook).toHaveBeenCalledWith({ path: "/mnt/old/fin-app.db", mode: "shared" }),
    );
  });

  it("no Reopen button without a last shared path", async () => {
    backend(LOCAL_STATUS);
    renderPage(makeSettings());
    await openSharedTab();
    expect(screen.queryByRole("button", { name: /Reopen shared book/ })).toBeNull();
  });

  it("move failing with SharedTargetExists offers Open that shared book instead", async () => {
    backend(LOCAL_STATUS);
    moveError = "a book already exists at /mnt/invented/fin-app.db; use Open a shared book instead";
    const { onSwitchBook } = renderPage(makeSettings());
    await openSharedTab();
    await userEvent.click(screen.getByRole("button", { name: "Move book to shared location…" }));
    await userEvent.click(screen.getByRole("button", { name: "Move" }));
    await userEvent.click(
      await screen.findByRole("button", { name: "Open that shared book instead" }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() =>
      expect(onSwitchBook).toHaveBeenCalledWith({
        path: "/mnt/invented/fin-app.db",
        mode: "shared",
      }),
    );
  });
});

describe("settings.ts lastSharedPath", () => {
  beforeEach(() => storeData.clear());

  it("is set when the mode becomes shared and kept when switching to local", async () => {
    let s = await updateSettings({ bookPath: "/mnt/a/fin-app.db", bookMode: "shared" });
    expect(s.lastSharedPath).toBe("/mnt/a/fin-app.db");
    s = await updateSettings({ bookPath: "/tmp/l/fin-app.db", bookMode: "local" });
    expect(s.bookMode).toBe("local");
    expect(s.lastSharedPath).toBe("/mnt/a/fin-app.db");
    s = await updateSettings({ bookPath: null, bookMode: "local" });
    expect(s.lastSharedPath).toBe("/mnt/a/fin-app.db");
  });

  it("legacy installs report bookPath as lastSharedPath and keep it after leaving", async () => {
    storeData.set("bookPath", "/mnt/legacy/fin-app.db");
    storeData.set("bookMode", "shared");
    expect((await loadSettings()).lastSharedPath).toBe("/mnt/legacy/fin-app.db");
    const s = await updateSettings({ bookPath: null, bookMode: "local" });
    expect(s.lastSharedPath).toBe("/mnt/legacy/fin-app.db");
  });

  it("is null for a local-only install", async () => {
    storeData.set("bookPath", "/tmp/l/fin-app.db");
    expect((await loadSettings()).lastSharedPath).toBeNull();
  });
});
