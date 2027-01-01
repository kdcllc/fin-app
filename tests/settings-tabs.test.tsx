// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTaking } from "./support/typed-mock";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AppSettings } from "../src/settings";
import type { BackupInfo } from "../src/backup";
import type { RelaunchResult } from "../src/updater";

const backupNowMock = vi.fn<(retention: number) => Promise<BackupInfo>>();
const listBackupsMock = vi.fn<() => Promise<BackupInfo[]>>();
const restoreBackupMock = vi.fn<(backupPath: string) => Promise<void>>();
const checkForUpdateMock = vi.fn();
const downloadAndInstallMock = vi.fn();
const getAppVersionMock = vi.fn(async () => "0.1.1");
const relaunchMock = vi.fn<() => Promise<RelaunchResult>>(async () => ({ status: "ok" }));
const revealItemInDirMock = mockTaking<[string]>()(async () => {});

vi.mock("../src/backup", () => ({
  backupNow: (retention: number) => backupNowMock(retention),
  listBackups: () => listBackupsMock(),
  restoreBackup: (backupPath: string) => restoreBackupMock(backupPath),
}));

vi.mock("../src/updater", () => ({
  checkForUpdate: () => checkForUpdateMock(),
  downloadAndInstall: (
    onProgress: (progress: { downloaded: number; total: number | null }) => void,
  ) => downloadAndInstallMock(onProgress),
  getAppVersion: () => getAppVersionMock(),
  relaunch: () => relaunchMock(),
}));

const invokeMock = vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>();
const openDialogMock = vi.fn<(opts: unknown) => Promise<string | null>>();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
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
  revealItemInDir: (path: string) => revealItemInDirMock(path),
}));

import { SettingsPage } from "../src/pages/SettingsPage";

function makeSettings(): AppSettings {
  return {
    bookPath: "/tmp/fin-app/fin-app.db",
    bookMode: "local",
    lastSharedPath: null,
    defaultYear: null,
    backups: { enabled: true, retention: 20, intervalDays: 7, lastBackupAt: null },
  };
}

const NAMES = [
  "Appearance",
  "Backups",
  "Updates",
  "Shared book",
  "AI assistant",
  "GnuCash",
  "Security",
  "Modules",
];

function selectedTabs(): string[] {
  return screen
    .getAllByRole("tab")
    .filter((t) => t.getAttribute("aria-selected") === "true")
    .map((t) => t.textContent ?? "");
}

describe("Settings tabs", () => {
  beforeEach(() => {
    listBackupsMock.mockReset();
    listBackupsMock.mockResolvedValue([]);
    getAppVersionMock.mockResolvedValue("0.1.1");
  });
  afterEach(cleanup);

  it("lists the tabs in order, shows one panel and moves with the arrow keys", async () => {
    const user = userEvent.setup();
    render(<SettingsPage settings={makeSettings()} onUpdate={async () => {}} />);
    const list = screen.getByRole("tablist", { name: "Settings sections" });
    // A vertical list beside the panel, so every section (module ones too) stays in view.
    expect(list.getAttribute("aria-orientation")).toBe("vertical");
    expect(
      within(list)
        .getAllByRole("tab")
        .map((t) => t.textContent)
        // Installed modules add their own tabs after these eight.
        .slice(0, NAMES.length),
    ).toEqual(NAMES);
    expect(selectedTabs()).toEqual(["Appearance"]);
    expect(screen.getAllByRole("tabpanel")).toHaveLength(1);
    expect(screen.getByRole("tabpanel").getAttribute("aria-labelledby")).toBe(
      screen.getByRole("tab", { name: "Appearance" }).id,
    );

    screen.getByRole("tab", { name: "Appearance" }).focus();
    await user.keyboard("{ArrowDown}");
    expect(selectedTabs()).toEqual(["Backups"]);
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Backups" }));
    expect(screen.getAllByRole("tabpanel")).toHaveLength(1);
    await user.keyboard("{Home}");
    expect(selectedTabs()).toEqual(["Appearance"]);
    await user.keyboard("{ArrowUp}");
    expect(selectedTabs()).toEqual([screen.getAllByRole("tab").at(-1)?.textContent]);
  });

  it("keeps a value typed in the AI assistant tab after switching away and back", async () => {
    const user = userEvent.setup();
    render(<SettingsPage settings={makeSettings()} onUpdate={async () => {}} />);
    await user.click(screen.getByRole("tab", { name: "AI assistant" }));
    const endpoint = await screen.findByLabelText("Ollama endpoint");
    await user.clear(endpoint);
    await user.type(endpoint, "http://127.0.0.1:9999");
    await user.click(screen.getByRole("tab", { name: "Backups" }));
    expect(screen.queryByRole("textbox", { name: "Ollama endpoint" })).toBeNull();
    await user.click(screen.getByRole("tab", { name: "AI assistant" }));
    expect((screen.getByLabelText("Ollama endpoint") as HTMLInputElement).value).toBe(
      "http://127.0.0.1:9999",
    );
  });

  it("shows Shared book errors in the Shared book tab", async () => {
    const user = userEvent.setup();
    revealItemInDirMock.mockRejectedValueOnce(new Error("folder missing"));
    const onUpdate = vi.fn(async () => {
      throw new Error("save failed");
    });
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);
    await user.click(screen.getByRole("tab", { name: "Shared book" }));
    await user.click(screen.getByRole("button", { name: "Open book folder" }));
    expect((await screen.findByRole("alert")).textContent).toContain("folder missing");
    await user.type(screen.getByLabelText("Default year"), "2");
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("save failed"));
  });

  it("opens the tab a request names, focuses it, and again on a new request", () => {
    const first = { settingsTab: "updates" };
    const { rerender } = render(
      <SettingsPage settings={makeSettings()} onUpdate={async () => {}} params={first} />,
    );
    expect(selectedTabs()).toEqual(["Updates"]);
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Updates" }));

    screen.getByRole("tab", { name: "Backups" }).click();
    rerender(<SettingsPage settings={makeSettings()} onUpdate={async () => {}} params={first} />);
    expect(selectedTabs()).toEqual(["Backups"]);

    rerender(
      <SettingsPage
        settings={makeSettings()}
        onUpdate={async () => {}}
        params={{ settingsTab: "updates" }}
      />,
    );
    expect(selectedTabs()).toEqual(["Updates"]);
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Updates" }));
  });

  it("starts on Appearance without a request, and ignores an unknown tab", () => {
    render(
      <SettingsPage
        settings={makeSettings()}
        onUpdate={async () => {}}
        params={{ settingsTab: "nope" }}
      />,
    );
    expect(selectedTabs()).toEqual(["Appearance"]);
  });

  it("keeps the current tab when opened again without a tab", () => {
    const { rerender } = render(
      <SettingsPage settings={makeSettings()} onUpdate={async () => {}} />,
    );
    screen.getByRole("tab", { name: "Backups" }).click();
    rerender(<SettingsPage settings={makeSettings()} onUpdate={async () => {}} params={{}} />);
    expect(selectedTabs()).toEqual(["Backups"]);
  });
});
