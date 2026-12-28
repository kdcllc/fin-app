// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AppSettings } from "../src/settings";
import type { BackupInfo } from "../src/backup";
import { openTestDb, type TestDb } from "./support/test-db";

const listBackupsMock = vi.fn<() => Promise<BackupInfo[]>>(async () => []);
const openDialogMock = vi.fn<(opts: unknown) => Promise<string | null>>();
const loadGnucashBookStateMock = vi.fn();
const updateGnucashBookStateMock = vi.fn();
const gnucashProbeBookMock = vi.fn();
const gnucashListAccountsMock = vi.fn();

vi.mock("../src/backup", () => ({
  backupNow: vi.fn(),
  listBackups: () => listBackupsMock(),
  restoreBackup: vi.fn(),
}));

vi.mock("../src/updater", () => ({
  checkForUpdate: vi.fn(),
  downloadAndInstall: vi.fn(),
  getAppVersion: async () => "0.1.1",
  relaunch: async () => ({ status: "ok" }),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => null),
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

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: (opts: unknown) => openDialogMock(opts),
}));

vi.mock("@tauri-apps/plugin-opener", () => ({
  revealItemInDir: vi.fn(async () => {}),
}));

vi.mock("../src/gnucash-book", () => ({
  loadGnucashBookState: () => loadGnucashBookStateMock(),
  updateGnucashBookState: (patch: unknown) => updateGnucashBookStateMock(patch),
  gnucashProbeBook: (path: string) => gnucashProbeBookMock(path),
  gnucashListAccounts: (path: string) => gnucashListAccountsMock(path),
  gnucashListTransactions: vi.fn(),
  gnucashReadBook: vi.fn(),
}));

import { SettingsPage } from "../src/pages/SettingsPage";
import { BOOK_CHANGE_WARNING, XML_LINKED_NOTE } from "../src/pages/gnucash/model";

const LINKED_PATH = "/tmp/linked-sample.gnucash";
const OTHER_PATH = "/tmp/other-sample.gnucash";

function makeSettings(): AppSettings {
  return {
    bookPath: "/tmp/fin-app/fin-app.db",
    bookMode: "local",
    defaultYear: null,
    backups: { enabled: true, retention: 20, intervalDays: 7, lastBackupAt: null },
  };
}

function linkedState(bookPath: string | null) {
  return { bookPath, importAccountGuids: [], lastImportAt: null };
}

const bookPathWrites = () =>
  updateGnucashBookStateMock.mock.calls.filter(
    ([patch]) => (patch as { bookPath?: string }).bookPath !== undefined,
  );

describe("Settings GnuCash tab", () => {
  let t: TestDb;

  beforeEach(() => {
    t = openTestDb();
    for (const m of [
      openDialogMock,
      loadGnucashBookStateMock,
      updateGnucashBookStateMock,
      gnucashProbeBookMock,
      gnucashListAccountsMock,
    ]) {
      m.mockReset();
    }
    loadGnucashBookStateMock.mockResolvedValue(linkedState(LINKED_PATH));
    updateGnucashBookStateMock.mockImplementation(async (patch) => ({
      ...linkedState(LINKED_PATH),
      ...patch,
    }));
    gnucashProbeBookMock.mockResolvedValue({ status: "ok", schemaVersion: 19920 });
    gnucashListAccountsMock.mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
    t.close();
  });

  function renderSettings(params: { settingsTab?: string } | null = { settingsTab: "gnucash" }) {
    return render(
      <SettingsPage
        settings={makeSettings()}
        onUpdate={async () => {}}
        repos={t.repos}
        params={params}
      />,
    );
  }

  async function chooseBook(user: ReturnType<typeof userEvent.setup>) {
    const button = await screen.findByRole("button", { name: "Choose / re-link book" });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    await user.click(button);
  }

  it("has a GnuCash tab that settingsTab: gnucash opens, with Link book and Account mapping", async () => {
    renderSettings();
    const list = screen.getByRole("tablist", { name: "Settings sections" });
    const tab = within(list).getByRole("tab", { name: "GnuCash" });
    expect(tab.getAttribute("aria-selected")).toBe("true");
    const setup = await screen.findByRole("tablist", { name: "GnuCash setup" });
    expect(
      within(setup)
        .getAllByRole("tab")
        .map((item) => item.textContent),
    ).toEqual(["Link book", "Account mapping", "Push"]);
    expect(await screen.findByRole("button", { name: "Choose / re-link book" })).toBeTruthy();
  });

  it("mounts the GnuCash section only while its tab is open", async () => {
    const user = userEvent.setup();
    renderSettings(null);
    expect(screen.getByRole("tab", { name: "Appearance" }).getAttribute("aria-selected")).toBe(
      "true",
    );
    expect(screen.queryByRole("tablist", { name: "GnuCash setup" })).toBeNull();
    expect(loadGnucashBookStateMock).not.toHaveBeenCalled();
    expect(gnucashProbeBookMock).not.toHaveBeenCalled();
    await user.click(screen.getByRole("tab", { name: "GnuCash" }));
    await screen.findByRole("tablist", { name: "GnuCash setup" });
    await waitFor(() => expect(loadGnucashBookStateMock).toHaveBeenCalled());
  });

  it("opens the import-gnucash help topic", async () => {
    const user = userEvent.setup();
    renderSettings();
    await user.click(await screen.findByRole("button", { name: "Help: Use a GnuCash book" }));
    const dialog = await screen.findByRole("dialog", { name: "Help" });
    expect(within(dialog).getAllByText("Use a GnuCash book").length).toBeGreaterThan(0);
  });

  it("offers XML books in the picker and shows the XML note after linking one", async () => {
    const user = userEvent.setup();
    loadGnucashBookStateMock.mockResolvedValue(linkedState(null));
    gnucashProbeBookMock.mockResolvedValue({ status: "xml" });
    openDialogMock.mockResolvedValue(OTHER_PATH);
    renderSettings();
    await chooseBook(user);
    expect(await screen.findByText(XML_LINKED_NOTE)).toBeTruthy();
    expect(bookPathWrites()).toEqual([[{ bookPath: OTHER_PATH }]]);
    const options = openDialogMock.mock.calls[0][0] as {
      filters: Array<{ extensions: string[] }>;
    };
    expect(options.filters[0].extensions).toContain("xml");
  });

  it("asks with the book-change warning before linking a different book; Cancel keeps the old link", async () => {
    const user = userEvent.setup();
    openDialogMock.mockResolvedValue(OTHER_PATH);
    renderSettings();
    await chooseBook(user);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(BOOK_CHANGE_WARNING)).toBeTruthy();
    expect(gnucashProbeBookMock).not.toHaveBeenCalledWith(OTHER_PATH);
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(bookPathWrites()).toEqual([]);
    expect(await screen.findByText(LINKED_PATH)).toBeTruthy();

    await chooseBook(user);
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Use this book" }),
    );
    await waitFor(() => expect(bookPathWrites()).toEqual([[{ bookPath: OTHER_PATH }]]));
    expect(await screen.findByText("GnuCash book linked successfully.")).toBeTruthy();
  });

  it("links the book that is already linked again without asking", async () => {
    const user = userEvent.setup();
    openDialogMock.mockResolvedValue(LINKED_PATH);
    renderSettings();
    await chooseBook(user);
    await waitFor(() => expect(bookPathWrites()).toEqual([[{ bookPath: LINKED_PATH }]]));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
