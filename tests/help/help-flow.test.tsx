// @vitest-environment jsdom
/**
 * Help through the REAL App shell over a temp book: sidebar Help, search, a topic and its page, and
 * the start card on an empty book. Only Tauri bridges and external services are mocked. Topic
 * titles are read from HELP_TOPICS, never typed here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTaking } from "../support/typed-mock";
import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HELP_TOPICS, helpTopic } from "../../src/help";
import type { AppSettings } from "../../src/settings";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let persistedSettings: AppSettings;
const update = vi.hoisted(() => ({ result: { status: "none" } as { status: string } }));
const openBookMock = mockTaking<[string]>()(async () => ({ db: t.db, repos: t.repos }));

vi.mock("../../src/book", () => ({
  BOOK_FILE_NAME: "fin-app.db",
  openBook: (path: string) => openBookMock(path),
}));
vi.mock("../../src/backup", () => ({
  backupNow: vi.fn(),
  listBackups: vi.fn(async () => []),
  restoreBackup: vi.fn(async () => {}),
  runScheduledBackupIfDue: vi.fn(async () => ({ status: "skipped", reason: "disabled" })),
}));
vi.mock("../../src/updater", () => ({
  checkForUpdate: vi.fn(async () => update.result),
  downloadAndInstall: vi.fn(),
  getAppVersion: vi.fn(async () => "0.0.0"),
  relaunch: vi.fn(async () => ({ status: "ok" })),
}));
vi.mock("../../src/settings", () => ({
  DEFAULT_BACKUPS: { enabled: true, retention: 20, intervalDays: 7, lastBackupAt: null },
  loadSettings: async () => ({ ...persistedSettings, backups: { ...persistedSettings.backups } }),
  updateSettings: async (patch: Partial<AppSettings>) => ({ ...persistedSettings, ...patch }),
}));
vi.mock("../../src/llm-bridge", () => ({
  llmStatus: async () => {
    throw { kind: "unreachable", message: "connection refused" };
  },
  llmListModels: async () => [],
  llmLoadedModels: async () => [],
  hardwareProfile: async () => {
    throw { kind: "protocol", message: "no hardware" };
  },
  createOllamaProvider: vi.fn(),
  createReadonlySqlPort: () => null,
}));
vi.mock("../../src/ai-settings", async () => {
  const actual =
    await vi.importActual<typeof import("../../src/ai-settings")>("../../src/ai-settings");
  return {
    ...actual,
    loadAiSettings: async () => ({
      baseUrl: "http://127.0.0.1:11434",
      primaryModel: null,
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
  getCurrentWindow: () => ({ onCloseRequested: async () => () => {}, destroy: async () => {} }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/path", () => ({
  appConfigDir: async () => "/home/test/.config/fin-app/",
  join: async (a: string, b: string) => `${a}/${b}`,
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn(async () => {}) }));

/** The app loads its update check once per module instance, so every test gets fresh modules. */
let rtl: typeof import("@testing-library/react");
async function freshApp() {
  vi.resetModules();
  rtl = await import("@testing-library/react");
  const App = (await import("../../src/App")).default;
  return { App, ...rtl };
}

type User = ReturnType<typeof userEvent.setup>;

async function goTo(user: User, label: string) {
  const nav = screen.getByRole("navigation", { name: "Main" });
  await user.click(await within(nav).findByRole("button", { name: label }));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 5, 15, 12, 0, 0));
  t = openTestDb();
  update.result = { status: "none" };
  persistedSettings = {
    bookPath: "/tmp/fin-app/fin-app.db",
    bookMode: "local",
    lastSharedPath: null,
    defaultYear: null,
    backups: { enabled: false, retention: 20, intervalDays: 7, lastBackupAt: null },
  };
  openBookMock.mockClear();
});

afterEach(() => {
  cleanup();
  rtl?.cleanup();
  vi.useRealTimers();
  t.close();
});

const REGISTER = () => helpTopic("register");

describe("help through the app shell", () => {
  it("opens Help from the sidebar, searches, opens a topic and then its page", async () => {
    const user = userEvent.setup();
    const topic = REGISTER();
    expect(topic?.page).toBeTruthy();
    const { App, render, waitFor } = await freshApp();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });

    await goTo(user, "Help");
    await screen.findByRole("heading", { level: 1, name: "Help" });
    const all = screen.getByRole("status").textContent;
    expect(all).toBe(`${HELP_TOPICS.length} topics`);

    // Search narrows the list to the topic and leaves out others.
    await user.type(screen.getByRole("searchbox", { name: "Search help" }), topic!.title);
    const list = screen.getByRole("navigation", { name: "Help topics" });
    await waitFor(() => expect(screen.getByRole("status").textContent).not.toBe(all));
    expect(within(list).getByRole("button", { name: topic!.title })).toBeTruthy();
    expect(within(list).getAllByRole("button").length).toBeLessThan(HELP_TOPICS.length);

    // The topic opens in the detail region.
    await user.click(within(list).getByRole("button", { name: topic!.title }));
    const detail = screen.getByRole("region", { name: "Help topic" });
    expect(within(detail).getByRole("heading", { name: topic!.title })).toBeTruthy();

    // Its page opens through the shell.
    await user.click(within(detail).getByRole("button", { name: `Open ${topic!.page!.label}` }));
    await screen.findByRole("heading", { level: 1, name: topic!.page!.label });
    expect(screen.queryByRole("region", { name: "Help topic" })).toBeNull();
  });

  it("shows the start card on an empty book and leads to Import", async () => {
    const user = userEvent.setup();
    const { App, render } = await freshApp();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await screen.findByRole("heading", { name: "Start here" });
    await user.click(screen.getByRole("button", { name: "Import a file" }));
    await screen.findByRole("heading", { level: 1, name: "Import" });
  });

  it("opens the getting started topic from the start card", async () => {
    const user = userEvent.setup();
    const { App, render } = await freshApp();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Read the getting started guide" }));
    await screen.findByRole("heading", { level: 1, name: "Help" });
    const detail = screen.getByRole("region", { name: "Help topic" });
    expect(
      within(detail).getByRole("heading", { name: helpTopic("getting-started")!.title }),
    ).toBeTruthy();
  });
});
