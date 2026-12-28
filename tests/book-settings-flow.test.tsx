// @vitest-environment jsdom
// Year, backups and appearance live in the book: App against a real migrated in-memory book and
// the real settings module over an in-memory stand-in for settings.json. All values are invented.
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Database, Repositories } from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";

const mem = vi.hoisted(() => ({ data: new Map<string, unknown>() }));
const invokeMock = vi.hoisted(() => vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>());
const bookRef = vi.hoisted(() => ({ db: null as unknown, repos: null as unknown }));
const sharedStatusRef = vi.hoisted(() => ({ value: null as unknown }));

vi.mock("@tauri-apps/plugin-store", () => ({
  LazyStore: vi.fn(function LazyStoreMock() {
    return {
      get: async (k: string) => {
        const v = mem.data.get(k);
        return v === undefined ? undefined : structuredClone(v);
      },
      set: async (k: string, v: unknown) => void mem.data.set(k, structuredClone(v)),
      delete: async (k: string) => void mem.data.delete(k),
      save: async () => undefined,
    };
  }),
}));
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onCloseRequested: async () => () => {}, destroy: async () => {} }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: async () => null }));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: async () => {} }));
vi.mock("../src/book", () => ({
  BOOK_FILE_NAME: "fin-app.db",
  openBook: async () => ({ db: bookRef.db as Database, repos: bookRef.repos as Repositories }),
}));
vi.mock("../src/statement-archive-renames", () => ({ startStatementArchiveRenames: vi.fn() }));
vi.mock("../src/llm-bridge", () => ({
  llmStatus: vi.fn(async () => {
    throw { kind: "unreachable", message: "connection refused" };
  }),
  llmListModels: vi.fn(async () => []),
  hardwareProfile: vi.fn(async () => {
    throw { kind: "protocol", message: "no hardware" };
  }),
  createOllamaProvider: vi.fn(),
  createReadonlySqlPort: vi.fn(),
}));
vi.mock("../src/ai-settings", () => ({
  DEFAULT_AI_SETTINGS: {
    baseUrl: "http://127.0.0.1:11434",
    primaryModel: null,
    numCtx: 16384,
    sqlToolEnabled: false,
  },
  loadAiSettings: vi.fn(async () => ({
    baseUrl: "http://127.0.0.1:11434",
    primaryModel: null,
    numCtx: 16384,
    sqlToolEnabled: false,
  })),
  saveAiSettings: vi.fn(async () => {}),
  validateAiSettings: vi.fn(() => ({ ok: true })),
}));
vi.mock("../src/pages/PaymentsPage", () => ({
  PaymentsPage: () => <h1>Payments</h1>,
}));
vi.mock("../src/pages/ReportsPage", () => ({
  ReportsPage: () => <h1>Reports</h1>,
}));

// A fresh App module per test: it remembers that this run's scheduled-backup check has happened.
let App: React.ComponentType;

const BOOK = "/tmp/invented/fin-app.db";
const BACKUP = {
  fileName: "fin-app-20310101.db",
  path: "/tmp/invented/backups/fin-app-20310101.db",
  createdAt: "2031-01-01T00:00:00.000Z",
  sizeBytes: 1024,
};
const HOUR = 3_600_000;

let t: TestDb;
let localStatus: Record<string, unknown>;

function backend() {
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (cmd: string) => {
    if (cmd === "shared_book_status") return sharedStatusRef.value ?? localStatus;
    if (cmd === "backup_now") return { ...BACKUP, createdAt: new Date().toISOString() };
    if (cmd === "list_backups") return [];
    return undefined;
  });
}

function openBookFromTestDb() {
  bookRef.db = t.db;
  bookRef.repos = t.repos;
}

beforeEach(async () => {
  vi.resetModules();
  App = (await import("../src/App")).default;
  mem.data.clear();
  mem.data.set("bookPath", BOOK);
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-density");
  sharedStatusRef.value = null;
  localStatus = {
    mode: "local",
    sharedPath: null,
    localPath: BOOK,
    state: null,
    readOnlyReason: null,
  };
  t = openTestDb();
  openBookFromTestDb();
  backend();
});

afterEach(() => {
  cleanup();
  t.close();
});

async function openSettings(user: ReturnType<typeof userEvent.setup>) {
  await screen.findByRole("heading", { level: 1, name: "Dashboard" });
  await user.click(screen.getByRole("button", { name: "Settings" }));
  await screen.findByRole("heading", { level: 1, name: "Settings" });
}

describe("settings stored in the book", () => {
  it("writes year, backup interval and theme to the book, not to settings.json, and shows them after reopening", async () => {
    const user = userEvent.setup();
    const first = render(<App />);
    await openSettings(user);

    await user.click(screen.getByRole("tab", { name: "Shared book" }));
    const year = screen.getByLabelText("Default year") as HTMLInputElement;
    // One change event, like the interval below: typing "2031" key by key drops a keystroke
    // ("231") when the book write re-renders the controlled input mid-typing on a loaded machine.
    fireEvent.change(year, { target: { value: "2031" } });

    await user.click(screen.getByRole("tab", { name: "Backups" }));
    const interval = screen.getByLabelText("Backup interval (days)") as HTMLInputElement;
    fireEvent.change(interval, { target: { value: "3" } });

    await user.click(screen.getByRole("tab", { name: "Appearance" }));
    await user.click(screen.getByRole("radio", { name: "Dark" }));

    await waitFor(async () => {
      const stored = await t.repos.bookSettings.getAll();
      expect(stored.defaultYear).toBe(2031);
      expect((stored.backups as { intervalDays: number }).intervalDays).toBe(3);
      expect(stored.ui).toEqual({ theme: "dark", density: "comfortable" });
    });
    // This computer's file keeps only the theme cache: the year and backups never reach it.
    expect(mem.data.get("defaultYear")).toBeUndefined();
    expect(mem.data.get("backups")).toBeUndefined();
    expect(mem.data.get("ui")).toEqual({ theme: "dark", density: "comfortable" });

    // Reopen as a different computer: no local values at all, the book answers.
    first.unmount();
    mem.data.clear();
    mem.data.set("bookPath", BOOK);
    document.documentElement.removeAttribute("data-theme");
    render(<App />);
    await openSettings(user);
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    await user.click(screen.getByRole("tab", { name: "Shared book" }));
    expect((screen.getByLabelText("Default year") as HTMLInputElement).value).toBe("2031");
    await user.click(screen.getByRole("tab", { name: "Backups" }));
    expect((screen.getByLabelText("Backup interval (days)") as HTMLInputElement).value).toBe("3");
  });

  it("imports this computer's values the first time and the book wins afterwards", async () => {
    mem.data.set("defaultYear", 2035);
    mem.data.set("backups", { enabled: false, retention: 11, intervalDays: 5, lastBackupAt: null });
    const user = userEvent.setup();
    const first = render(<App />);
    await openSettings(user);
    await waitFor(async () => {
      expect((await t.repos.bookSettings.getAll()).defaultYear).toBe(2035);
    });

    // Another computer, with different local values, opens the same book.
    first.unmount();
    mem.data.set("defaultYear", 2099);
    render(<App />);
    await openSettings(user);
    await user.click(screen.getByRole("tab", { name: "Shared book" }));
    expect((screen.getByLabelText("Default year") as HTMLInputElement).value).toBe("2035");
  });

  it("pre-open screens use the cached theme", async () => {
    mem.data.delete("bookPath");
    mem.data.set("ui", { theme: "dark", density: "compact" });
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Welcome to fin-app" });
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(document.documentElement.getAttribute("data-density")).toBe("compact");
    cleanup();

    document.documentElement.removeAttribute("data-theme");
    mem.data.set("bookPath", "/mnt/invented/fin-app.db");
    mem.data.set("bookMode", "shared");
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "shared_book_status") return localStatus;
      return new Promise(() => {}); // the shared open never finishes: the gate stays up
    });
    render(<App />);
    await waitFor(() => {
      expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    });
    expect(screen.queryByRole("heading", { level: 1, name: "Dashboard" })).toBeNull();
  });

  it("a read-only book shows its values and refuses changes without writing or importing", async () => {
    localStatus = { ...localStatus, readOnlyReason: "saved by a newer fin-app" };
    sharedStatusRef.value = localStatus;
    mem.data.set("defaultYear", 2035);
    const user = userEvent.setup();
    render(<App />);
    await openSettings(user);

    await user.click(screen.getByRole("tab", { name: "Shared book" }));
    expect((screen.getByLabelText("Default year") as HTMLInputElement).disabled).toBe(true);
    await user.click(screen.getByRole("tab", { name: "Appearance" }));
    expect((screen.getByRole("radio", { name: "Dark" }) as HTMLInputElement).disabled).toBe(true);
    expect(await t.repos.bookSettings.getAll()).toEqual({});
  });

  it("the start-up backup check uses the book's last backup time, so a restart does not back up again", async () => {
    const recent = new Date(Date.now() - HOUR).toISOString();
    await t.repos.bookSettings.setMany({
      backups: { enabled: true, retention: 20, intervalDays: 7, lastBackupAt: recent },
      importedFromComputer: "2031-01-01T00:00:00Z",
    });
    // This computer never backed up: its own copy would say "due".
    mem.data.set("backups", { enabled: true, retention: 20, intervalDays: 7, lastBackupAt: null });
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await new Promise((r) => setTimeout(r, 50));
    expect(invokeMock.mock.calls.some(([cmd]) => cmd === "backup_now")).toBe(false);
  });

  it("a due scheduled backup records its time in the book, not in settings.json", async () => {
    await t.repos.bookSettings.setMany({
      backups: { enabled: true, retention: 6, intervalDays: 1, lastBackupAt: null },
      importedFromComputer: "2031-01-01T00:00:00Z",
    });
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await waitFor(async () => {
      const stored = (await t.repos.bookSettings.get("backups")) as { lastBackupAt: string | null };
      expect(stored.lastBackupAt).not.toBeNull();
    });
    expect(invokeMock).toHaveBeenCalledWith("backup_now", { retention: 6 });
    expect(mem.data.get("backups")).toBeUndefined();
  });
});
