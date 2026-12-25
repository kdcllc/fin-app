// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AppSettings } from "../src/settings";
import type { BackupInfo } from "../src/backup";
import type { RelaunchResult } from "../src/updater";
import type { Repositories } from "../src/core";

const backupNowMock = vi.fn<(retention: number) => Promise<BackupInfo>>();
const listBackupsMock = vi.fn<() => Promise<BackupInfo[]>>();
const restoreBackupMock = vi.fn<(backupPath: string) => Promise<void>>();
const checkForUpdateMock = vi.fn();
const downloadAndInstallMock = vi.fn();
const getAppVersionMock = vi.fn(async () => "0.1.1");
const relaunchMock = vi.fn<() => Promise<RelaunchResult>>(async () => ({ status: "ok" }));
const revealItemInDirMock = vi.fn(async () => {});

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

import { SettingsPage as TabbedSettingsPage } from "../src/pages/SettingsPage";

/**
 * These tests cover what each setting does, not which tab shows it, so every panel is made
 * visible for them. Tab behavior is tested in tests/settings-tabs.test.tsx.
 */
function SettingsPage(props: React.ComponentProps<typeof TabbedSettingsPage>) {
  const ref = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    const root = ref.current;
    if (root === null) return;
    const reveal = () =>
      root.querySelectorAll<HTMLElement>('[role="tabpanel"]').forEach((p) => (p.hidden = false));
    reveal();
    const observer = new MutationObserver(reveal);
    observer.observe(root, { attributes: true, attributeFilter: ["hidden"], subtree: true });
    return () => observer.disconnect();
  }, []);
  return (
    <div ref={ref}>
      <TabbedSettingsPage {...props} />
    </div>
  );
}

const SAMPLE_BACKUP: BackupInfo = {
  fileName: "fin-app-20260101.db",
  path: "/tmp/fin-app/backups/fin-app-20260101.db",
  createdAt: "2026-01-01T00:00:00.000Z",
  sizeBytes: 4096,
};

function makeSettings(overrides: Partial<AppSettings> = {}): AppSettings {
  const baseBackups = {
    enabled: true,
    retention: 20,
    intervalDays: 7,
    lastBackupAt: null as string | null,
  };
  return {
    bookPath: "/tmp/fin-app/fin-app.db",
    bookMode: "local",
    lastSharedPath: null,
    defaultYear: null,
    ...overrides,
    backups: { ...baseBackups, ...overrides.backups },
  };
}

describe("SettingsPage backups section", () => {
  let onUpdate: ReturnType<typeof vi.fn<(patch: Partial<AppSettings>) => Promise<void>>>;

  beforeEach(() => {
    onUpdate = vi.fn(async () => {});
    backupNowMock.mockReset();
    listBackupsMock.mockReset();
    restoreBackupMock.mockReset();
    checkForUpdateMock.mockReset();
    downloadAndInstallMock.mockReset();
    getAppVersionMock.mockReset();
    relaunchMock.mockReset();
    revealItemInDirMock.mockReset();

    backupNowMock.mockResolvedValue(SAMPLE_BACKUP);
    listBackupsMock.mockResolvedValue([]);
    getAppVersionMock.mockResolvedValue("0.1.1");
    checkForUpdateMock.mockResolvedValue({ status: "up-to-date" });
  });

  afterEach(() => {
    cleanup();
  });

  it("renders the AI assistant section heading", async () => {
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);
    expect(await screen.findByRole("heading", { name: "AI assistant", level: 2 })).toBeTruthy();
  });

  it("renders backup folder, retention, and Never for last backup", async () => {
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);

    await screen.findByText("/tmp/fin-app/backups");
    expect((screen.getByLabelText("Retention (max backups)") as HTMLInputElement).value).toBe("20");
    expect(screen.getByText("Never")).toBeTruthy();
  });

  it("shows muted placeholder when book path is unset", async () => {
    render(<SettingsPage settings={makeSettings({ bookPath: null })} onUpdate={onUpdate} />);

    expect(screen.getByText("(set a book location first)")).toBeTruthy();
    expect(screen.queryByText("/tmp/fin-app/backups")).toBeNull();
  });

  it("backs up now, persists lastBackupAt, and shows success message", async () => {
    const user = userEvent.setup();
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);

    await user.click(screen.getByRole("button", { name: "Back up now" }));

    await waitFor(() => {
      expect(backupNowMock).toHaveBeenCalledWith(20);
      expect(onUpdate).toHaveBeenCalledWith({
        backups: expect.objectContaining({
          lastBackupAt: SAMPLE_BACKUP.createdAt,
        }),
      });
      expect(screen.getByText(`Backed up ${SAMPLE_BACKUP.fileName}`)).toBeTruthy();
    });
  });

  it("shows backup error and does not persist lastBackupAt on failure", async () => {
    backupNowMock.mockRejectedValueOnce(new Error("disk full"));
    const user = userEvent.setup();
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);

    await user.click(screen.getByRole("button", { name: "Back up now" }));

    await waitFor(() => {
      expect(screen.getByText("disk full").closest('[role="alert"]')).not.toBeNull();
    });
    expect(onUpdate).not.toHaveBeenCalled();
  });
});

describe("SettingsPage restore flow", () => {
  let onUpdate: ReturnType<typeof vi.fn<(patch: Partial<AppSettings>) => Promise<void>>>;
  let onBusyChange: ReturnType<typeof vi.fn<(busy: boolean) => void>>;
  let reloadMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    onUpdate = vi.fn(async () => {});
    onBusyChange = vi.fn();
    reloadMock = vi.fn();
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...window.location, reload: reloadMock },
    });

    backupNowMock.mockReset();
    listBackupsMock.mockReset();
    restoreBackupMock.mockReset();
    getAppVersionMock.mockReset();
    checkForUpdateMock.mockReset();

    backupNowMock.mockResolvedValue(SAMPLE_BACKUP);
    listBackupsMock.mockResolvedValue([SAMPLE_BACKUP]);
    getAppVersionMock.mockResolvedValue("0.1.1");
    checkForUpdateMock.mockResolvedValue({ status: "up-to-date" });
    restoreBackupMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
  });

  it("opens confirmation naming the selected backup file", async () => {
    const user = userEvent.setup();
    render(
      <SettingsPage settings={makeSettings()} onUpdate={onUpdate} onBusyChange={onBusyChange} />,
    );

    await screen.findByText(SAMPLE_BACKUP.fileName);
    await user.click(screen.getByRole("button", { name: /^Restore / }));

    const dialog = screen.getByRole("dialog", { name: "Restore backup" });
    expect(within(dialog).getByText(SAMPLE_BACKUP.fileName)).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Confirm restore" })).toBeTruthy();
  });

  it("confirms restore with the selected backup path", async () => {
    const user = userEvent.setup();
    render(
      <SettingsPage settings={makeSettings()} onUpdate={onUpdate} onBusyChange={onBusyChange} />,
    );

    await screen.findByText(SAMPLE_BACKUP.fileName);
    await user.click(screen.getByRole("button", { name: /^Restore / }));
    await user.click(screen.getByRole("button", { name: "Confirm restore" }));

    await waitFor(() => {
      expect(restoreBackupMock).toHaveBeenCalledWith(SAMPLE_BACKUP.path);
      expect(onBusyChange).toHaveBeenCalledWith(true);
    });
  });

  it("announces a running restore through the status region", async () => {
    restoreBackupMock.mockReturnValueOnce(new Promise(() => {}));
    const user = userEvent.setup();
    render(
      <SettingsPage settings={makeSettings()} onUpdate={onUpdate} onBusyChange={onBusyChange} />,
    );
    await screen.findByText(SAMPLE_BACKUP.fileName);
    await user.click(screen.getByRole("button", { name: /^Restore / }));
    await user.click(screen.getByRole("button", { name: "Confirm restore" }));
    await waitFor(() =>
      expect(
        screen.getAllByRole("status").some((el) => el.textContent === "Restoring backup…"),
      ).toBe(true),
    );
  });

  it("shows restore error, clears busy, and does not reload on failure", async () => {
    restoreBackupMock.mockRejectedValueOnce(new Error("restore failed"));
    const user = userEvent.setup();
    render(
      <SettingsPage settings={makeSettings()} onUpdate={onUpdate} onBusyChange={onBusyChange} />,
    );

    await screen.findByText(SAMPLE_BACKUP.fileName);
    await user.click(screen.getByRole("button", { name: /^Restore / }));
    await user.click(screen.getByRole("button", { name: "Confirm restore" }));

    await waitFor(() => {
      expect(screen.getByText("restore failed").closest('[role="alert"]')).not.toBeNull();
      expect(onBusyChange).toHaveBeenCalledWith(false);
    });
    expect(reloadMock).not.toHaveBeenCalled();
  });

  it("cancel dismisses confirmation without restoring", async () => {
    const user = userEvent.setup();
    render(
      <SettingsPage settings={makeSettings()} onUpdate={onUpdate} onBusyChange={onBusyChange} />,
    );

    await screen.findByText(SAMPLE_BACKUP.fileName);
    await user.click(screen.getByRole("button", { name: /^Restore / }));
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    expect(restoreBackupMock).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Confirm restore" })).toBeNull();
  });
});

describe("SettingsPage updates section", () => {
  let onUpdate: ReturnType<typeof vi.fn<(patch: Partial<AppSettings>) => Promise<void>>>;

  beforeEach(() => {
    onUpdate = vi.fn(async () => {});
    backupNowMock.mockReset();
    listBackupsMock.mockReset();
    checkForUpdateMock.mockReset();
    downloadAndInstallMock.mockReset();
    getAppVersionMock.mockReset();
    relaunchMock.mockReset();

    listBackupsMock.mockResolvedValue([]);
    getAppVersionMock.mockResolvedValue("0.1.1");
    checkForUpdateMock.mockResolvedValue({ status: "up-to-date" });
    downloadAndInstallMock.mockResolvedValue({ status: "installed" });
    relaunchMock.mockResolvedValue({ status: "ok" });
  });

  afterEach(() => {
    cleanup();
  });

  it("shows current version and check button in idle state", async () => {
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);

    await screen.findByText("0.1.1");
    expect(screen.getByRole("button", { name: "Check for updates" })).toBeTruthy();
  });

  it("shows checking state while update check is pending", async () => {
    let resolveCheck!: (value: unknown) => void;
    checkForUpdateMock.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveCheck = resolve;
      }),
    );

    const user = userEvent.setup();
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);

    await user.click(screen.getByRole("button", { name: "Check for updates" }));

    expect(screen.getByRole("button", { name: "Checking…" })).toBeTruthy();

    resolveCheck({ status: "up-to-date" });
    await waitFor(() => {
      expect(screen.getByText("You're up to date.")).toBeTruthy();
    });
  });

  it("announces update checks through a status region", async () => {
    let resolveCheck!: (value: unknown) => void;
    checkForUpdateMock.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveCheck = resolve;
      }),
    );
    const user = userEvent.setup();
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);
    await user.click(screen.getByRole("button", { name: "Check for updates" }));
    expect(
      screen.getAllByRole("status").some((el) => el.textContent === "Checking for updates…"),
    ).toBe(true);
    resolveCheck({ status: "up-to-date" });
    await screen.findByText("You're up to date.");
  });

  it("announces a pending backup through a status region", async () => {
    let resolveBackup!: (value: BackupInfo) => void;
    backupNowMock.mockReturnValueOnce(
      new Promise<BackupInfo>((resolve) => {
        resolveBackup = resolve;
      }),
    );
    const user = userEvent.setup();
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);
    await user.click(screen.getByRole("button", { name: "Back up now" }));
    expect(screen.getAllByRole("status").some((el) => el.textContent === "Backing up…")).toBe(true);
    resolveBackup(SAMPLE_BACKUP);
    await screen.findByText(`Backed up ${SAMPLE_BACKUP.fileName}`);
  });

  it("says the store updates the app when it came from the store", async () => {
    checkForUpdateMock.mockResolvedValueOnce({ status: "store-managed" });
    const user = userEvent.setup();
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);

    await user.click(screen.getByRole("button", { name: "Check for updates" }));

    expect(await screen.findByText(/came from the Ubuntu store/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Download and install" })).toBeNull();
  });

  it("shows up-to-date message after check", async () => {
    const user = userEvent.setup();
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);

    await user.click(screen.getByRole("button", { name: "Check for updates" }));

    await waitFor(() => {
      expect(screen.getByText("You're up to date.")).toBeTruthy();
    });
  });

  it("shows available update with notes and download button", async () => {
    checkForUpdateMock.mockResolvedValueOnce({
      status: "available",
      version: "0.2.0",
      notes: "Important fixes",
      date: "2026-01-15T00:00:00.000Z",
    });

    const user = userEvent.setup();
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);

    await user.click(screen.getByRole("button", { name: "Check for updates" }));

    await waitFor(() => {
      expect(screen.getByText("0.2.0")).toBeTruthy();
      expect(screen.getByText("Important fixes")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Download and install" })).toBeTruthy();
    });
  });

  it("shows download progress while installing", async () => {
    checkForUpdateMock.mockResolvedValueOnce({
      status: "available",
      version: "0.2.0",
      notes: "Notes",
      date: "2026-01-15T00:00:00.000Z",
    });
    downloadAndInstallMock.mockImplementationOnce(async (onProgress) => {
      onProgress({ downloaded: 50, total: 100 });
      await new Promise(() => {});
      return { status: "installed" };
    });

    const user = userEvent.setup();
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);

    await user.click(screen.getByRole("button", { name: "Check for updates" }));
    await screen.findByRole("button", { name: "Download and install" });
    await user.click(screen.getByRole("button", { name: "Download and install" }));

    await waitFor(() => {
      const progress = screen.getByLabelText("Download progress") as HTMLProgressElement;
      expect(progress.value).toBe(50);
      expect(progress.max).toBe(100);
    });
  });

  it("shows restart prompt after install when not busy", async () => {
    checkForUpdateMock.mockResolvedValueOnce({
      status: "available",
      version: "0.2.0",
      notes: "",
      date: "",
    });

    const user = userEvent.setup();
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} appBusy={false} />);

    await user.click(screen.getByRole("button", { name: "Check for updates" }));
    await screen.findByRole("button", { name: "Download and install" });
    await user.click(screen.getByRole("button", { name: "Download and install" }));

    await waitFor(() => {
      expect(screen.getByText("Update installed. Restart the app to finish.")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Restart now" })).toBeTruthy();
    });
  });

  it("shows check error inline", async () => {
    checkForUpdateMock.mockResolvedValueOnce({
      status: "error",
      kind: "offline",
      message: "offline now",
    });

    const user = userEvent.setup();
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);

    await user.click(screen.getByRole("button", { name: "Check for updates" }));

    await waitFor(() => {
      expect(screen.getByText("offline now").closest('[role="alert"]')).not.toBeNull();
    });
  });

  it("shows download error inline", async () => {
    checkForUpdateMock.mockResolvedValueOnce({
      status: "available",
      version: "0.2.0",
      notes: "",
      date: "",
    });
    downloadAndInstallMock.mockResolvedValueOnce({
      status: "error",
      kind: "unknown",
      message: "download failed",
    });

    const user = userEvent.setup();
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);

    await user.click(screen.getByRole("button", { name: "Check for updates" }));
    await screen.findByRole("button", { name: "Download and install" });
    await user.click(screen.getByRole("button", { name: "Download and install" }));

    await waitFor(() => {
      expect(screen.getByText("download failed").closest('[role="alert"]')).not.toBeNull();
    });
  });
});

describe("SettingsPage retention and busy-guard", () => {
  let onUpdate: ReturnType<typeof vi.fn<(patch: Partial<AppSettings>) => Promise<void>>>;

  beforeEach(() => {
    onUpdate = vi.fn(async () => {});
    listBackupsMock.mockResolvedValue([]);
    getAppVersionMock.mockResolvedValue("0.1.1");
    checkForUpdateMock.mockResolvedValue({ status: "up-to-date" });
    downloadAndInstallMock.mockResolvedValue({ status: "installed" });
    relaunchMock.mockResolvedValue({ status: "ok" });
  });

  afterEach(() => {
    cleanup();
  });

  it("persists retention edits through onUpdate", async () => {
    const { rerender } = render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);

    const retentionField = screen.getByLabelText("Retention (max backups)") as HTMLInputElement;
    fireEvent.change(retentionField, { target: { value: "8" } });

    await waitFor(() => {
      expect(onUpdate).toHaveBeenCalledWith({
        backups: expect.objectContaining({ retention: 8 }),
      });
    });

    rerender(
      <SettingsPage
        settings={makeSettings({
          backups: { enabled: true, retention: 8, intervalDays: 7, lastBackupAt: null },
        })}
        onUpdate={onUpdate}
      />,
    );

    expect((screen.getByLabelText("Retention (max backups)") as HTMLInputElement).value).toBe("8");
  });

  async function reachPostInstallState(user: ReturnType<typeof userEvent.setup>) {
    checkForUpdateMock.mockResolvedValueOnce({
      status: "available",
      version: "0.2.0",
      notes: "",
      date: "",
    });

    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} appBusy={false} />);

    await user.click(screen.getByRole("button", { name: "Check for updates" }));
    await screen.findByRole("button", { name: "Download and install" });
    await user.click(screen.getByRole("button", { name: "Download and install" }));

    await waitFor(() => {
      expect(screen.getByText("Update installed. Restart the app to finish.")).toBeTruthy();
    });
  }

  it("shows busy-guard instead of restart when appBusy is true", async () => {
    const user = userEvent.setup();
    const settings = makeSettings();

    checkForUpdateMock.mockResolvedValueOnce({
      status: "available",
      version: "0.2.0",
      notes: "",
      date: "",
    });

    const { rerender } = render(
      <SettingsPage settings={settings} onUpdate={onUpdate} appBusy={false} />,
    );

    await user.click(screen.getByRole("button", { name: "Check for updates" }));
    await screen.findByRole("button", { name: "Download and install" });
    await user.click(screen.getByRole("button", { name: "Download and install" }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Restart now" })).toBeTruthy();
    });

    rerender(<SettingsPage settings={settings} onUpdate={onUpdate} appBusy={true} />);

    expect(screen.queryByRole("button", { name: "Restart now" })).toBeNull();
    expect(
      screen.getByText("Finish current work first, then restart to apply the update."),
    ).toBeTruthy();
  });

  it("calls relaunch when restart is clicked and app is not busy", async () => {
    const user = userEvent.setup();
    await reachPostInstallState(user);

    await user.click(screen.getByRole("button", { name: "Restart now" }));

    await waitFor(() => {
      expect(relaunchMock).toHaveBeenCalled();
    });
  });
});

function sharedStatus(overrides: Record<string, unknown> = {}) {
  return {
    mode: "shared",
    sharedPath: "/mnt/share/fin-app.db",
    localPath: "/tmp/cache/fin-app.db",
    state: "saved",
    lastWriteBackUnix: null,
    readOnlyReason: null,
    lockHolder: null,
    lastError: null,
    conflictCopyPath: null,
    ...overrides,
  };
}

describe("SettingsPage shared book", () => {
  let onUpdate: ReturnType<typeof vi.fn<(patch: Partial<AppSettings>) => Promise<void>>>;
  let reloadMock: ReturnType<typeof vi.fn>;
  const sharedSettings = () =>
    makeSettings({ bookPath: "/mnt/share/fin-app.db", bookMode: "shared" });

  function mockInvoke(status: unknown, extra: Record<string, () => Promise<unknown>> = {}) {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (extra[cmd]) {
        return extra[cmd]();
      }
      if (cmd === "shared_book_status") {
        return status;
      }
      if (cmd === "shared_book_close") {
        return status;
      }
      throw new Error(`unexpected ${cmd}`);
    });
  }

  beforeEach(() => {
    onUpdate = vi.fn(async () => {});
    reloadMock = vi.fn();
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...window.location, reload: reloadMock },
    });
    invokeMock.mockReset();
    openDialogMock.mockReset();
    backupNowMock.mockReset();
    listBackupsMock.mockReset();
    checkForUpdateMock.mockReset();
    downloadAndInstallMock.mockReset();
    relaunchMock.mockReset();
    listBackupsMock.mockResolvedValue([]);
    getAppVersionMock.mockResolvedValue("0.1.1");
    relaunchMock.mockResolvedValue({ status: "ok" });
    downloadAndInstallMock.mockResolvedValue({ status: "installed" });
    checkForUpdateMock.mockResolvedValue({
      status: "available",
      version: "0.2.0",
      notes: "",
      date: "",
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("moves the book: picker, confirm, invoke, onUpdate, restart", async () => {
    mockInvoke(null, { move_book_to_shared: async () => "/mnt/share/fin-app.db" });
    openDialogMock.mockResolvedValue("/mnt/share");
    const user = userEvent.setup();
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);

    await user.click(screen.getByRole("button", { name: "Move book to shared location…" }));
    expect(openDialogMock).toHaveBeenCalledWith(
      expect.objectContaining({ directory: true, title: "Choose the shared folder" }),
    );
    expect(await screen.findByText("/mnt/share/fin-app.db")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Move" }));

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("move_book_to_shared", { targetDir: "/mnt/share" });
      expect(onUpdate).toHaveBeenCalledWith({
        bookPath: "/mnt/share/fin-app.db",
        bookMode: "shared",
      });
    });
    expect(
      await screen.findByText(/The book was copied to the shared folder\. Restart fin-app/),
    ).toBeTruthy();
    relaunchMock.mockReturnValueOnce(new Promise(() => {}));
    await user.click(screen.getByRole("button", { name: "Restart now" }));
    await waitFor(() => expect(relaunchMock).toHaveBeenCalled());
    expect(screen.getAllByRole("status").some((el) => el.textContent === "Restarting…")).toBe(true);
  });

  it("cancel does nothing", async () => {
    mockInvoke(null);
    openDialogMock.mockResolvedValue("/mnt/share");
    const user = userEvent.setup();
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);

    await user.click(screen.getByRole("button", { name: "Move book to shared location…" }));
    await user.click(await screen.findByRole("button", { name: "Cancel" }));

    expect(invokeMock).not.toHaveBeenCalledWith("move_book_to_shared", expect.anything());
    expect(onUpdate).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Move" })).toBeNull();
  });

  it("shows move error inline", async () => {
    mockInvoke(null, {
      move_book_to_shared: async () => {
        throw new Error("a book already exists at /mnt/share/fin-app.db");
      },
    });
    openDialogMock.mockResolvedValue("/mnt/share");
    const user = userEvent.setup();
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);

    await user.click(screen.getByRole("button", { name: "Move book to shared location…" }));
    await user.click(await screen.findByRole("button", { name: "Move" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("a book already exists at");
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("shared mode shows path and status label and no move button", async () => {
    mockInvoke(sharedStatus({ state: "unsaved" }));
    render(<SettingsPage settings={sharedSettings()} onUpdate={onUpdate} />);

    expect(screen.getByRole("heading", { name: "Shared book" })).toBeTruthy();
    expect((await screen.findAllByText("/mnt/share/fin-app.db")).length).toBeGreaterThan(0);
    expect(await screen.findByText("Shared · unsaved changes")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Move book to shared location/ })).toBeNull();
    expect(screen.getByText("/mnt/share/backups")).toBeTruthy();
  });

  it("read-only status disables backup and restore", async () => {
    mockInvoke(sharedStatus({ state: "read_only", readOnlyReason: "opened by PC-1" }));
    listBackupsMock.mockResolvedValue([SAMPLE_BACKUP]);
    render(<SettingsPage settings={sharedSettings()} onUpdate={onUpdate} />);

    await screen.findByText("Backups are unavailable while the book is read-only.");
    expect(
      (screen.getByRole("button", { name: "Back up now" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await screen.findByText(SAMPLE_BACKUP.fileName);
    expect((screen.getByRole("button", { name: /^Restore / }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  const LOCAL_RO_REASON = "This book was moved to the shared location. Restart to open it.";
  const NOTE_BACKUP = "Backups are unavailable while the book is read-only.";
  const NOTE_MOVE = "You can't move the book while it is read-only.";

  function localStatus(readOnlyReason: string | null) {
    return sharedStatus({
      mode: "local",
      sharedPath: null,
      state: null,
      readOnlyReason,
    });
  }

  function button(name: string | RegExp) {
    return screen.getByRole("button", { name }) as HTMLButtonElement;
  }

  it("read-only local book disables writes, shows both notes, keeps update and folder enabled", async () => {
    mockInvoke(localStatus(LOCAL_RO_REASON));
    listBackupsMock.mockResolvedValue([SAMPLE_BACKUP]);
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);

    await screen.findByText(NOTE_BACKUP);
    await screen.findByText(SAMPLE_BACKUP.fileName);
    expect(button("Back up now").disabled).toBe(true);
    expect(button(/^Restore /).disabled).toBe(true);
    expect(button("Move book to shared location…").disabled).toBe(true);
    expect(screen.getByText(NOTE_MOVE)).toBeTruthy();
    expect(button("Check for updates").disabled).toBe(false);
    expect(button("Open book folder").disabled).toBe(false);
    // Backup preferences, the default year and appearance live in the book: shown, not editable.
    expect((screen.getByLabelText("Retention (max backups)") as HTMLInputElement).disabled).toBe(
      true,
    );
    expect((screen.getByLabelText("Backup interval (days)") as HTMLInputElement).disabled).toBe(
      true,
    );
    expect((screen.getByLabelText("Default year") as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText("Dark") as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("read-only local book still offers Download and install", async () => {
    mockInvoke(localStatus(LOCAL_RO_REASON));
    const user = userEvent.setup();
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);
    await screen.findByText(NOTE_BACKUP);

    await user.click(button("Check for updates"));
    expect(
      (await screen.findByRole("button", { name: "Download and install" })).hasAttribute(
        "disabled",
      ),
    ).toBe(false);
  });

  it("writable local book has nothing disabled and no notes", async () => {
    mockInvoke(localStatus(null));
    listBackupsMock.mockResolvedValue([SAMPLE_BACKUP]);
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);

    await screen.findByText(SAMPLE_BACKUP.fileName);
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("shared_book_status", undefined));
    await waitFor(() => expect(button("Back up now").disabled).toBe(false));
    expect(button(/^Restore /).disabled).toBe(false);
    expect(button("Move book to shared location…").disabled).toBe(false);
    expect(screen.queryByText(NOTE_BACKUP)).toBeNull();
    expect(screen.queryByText(NOTE_MOVE)).toBeNull();
  });

  it("a rejected status call leaves the book writable without an error", async () => {
    mockInvoke(null, {
      shared_book_status: async () => {
        throw new Error("status unavailable");
      },
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);

    await waitFor(() => expect(warn).toHaveBeenCalled());
    expect(button("Back up now").disabled).toBe(false);
    expect(button("Move book to shared location…").disabled).toBe(false);
    expect(screen.queryByText(NOTE_BACKUP)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    warn.mockRestore();
  });

  it("an undefined status leaves the book writable without an error", async () => {
    mockInvoke(undefined);
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);

    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("shared_book_status", undefined));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(button("Back up now").disabled).toBe(false);
    expect(button("Move book to shared location…").disabled).toBe(false);
    expect(screen.queryByText(NOTE_BACKUP)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("after a move, backup and restore are disabled and the moved message appears once", async () => {
    let moved = false;
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "move_book_to_shared") {
        moved = true;
        return "/mnt/share/fin-app.db";
      }
      if (cmd === "shared_book_status") {
        return moved ? localStatus(LOCAL_RO_REASON) : localStatus(null);
      }
      throw new Error(`unexpected ${cmd}`);
    });
    listBackupsMock.mockResolvedValue([SAMPLE_BACKUP]);
    openDialogMock.mockResolvedValue("/mnt/share");
    const user = userEvent.setup();
    const { rerender } = render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);
    await screen.findByText(SAMPLE_BACKUP.fileName);

    await user.click(button("Move book to shared location…"));
    await user.click(await screen.findByRole("button", { name: "Move" }));

    await screen.findByText(/The book was copied to the shared folder\. Restart fin-app/);
    rerender(<SettingsPage settings={sharedSettings()} onUpdate={onUpdate} />);
    await screen.findByText(NOTE_BACKUP);
    expect(button("Back up now").disabled).toBe(true);
    expect(screen.queryByRole("button", { name: /^Restore / })).toBeNull();
    expect(button("Restart now")).toBeTruthy();
    expect(screen.queryByText(LOCAL_RO_REASON)).toBeNull();
    expect(screen.queryByText(NOTE_MOVE)).toBeNull();
  });

  it("a read-only status arriving while the move and restore panels are open disables their buttons", async () => {
    let resolveStatus: (value: unknown) => void = () => {};
    const pending = new Promise((resolve) => {
      resolveStatus = resolve;
    });
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "shared_book_status") {
        return pending;
      }
      throw new Error(`unexpected ${cmd}`);
    });
    listBackupsMock.mockResolvedValue([SAMPLE_BACKUP]);
    openDialogMock.mockResolvedValue("/mnt/share");
    const user = userEvent.setup();
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);
    await screen.findByText(SAMPLE_BACKUP.fileName);

    await user.click(button("Move book to shared location…"));
    await screen.findByRole("button", { name: "Move" });
    await user.click(screen.getByRole("button", { name: /^Restore / }));
    await screen.findByRole("button", { name: "Confirm restore", hidden: true });

    resolveStatus(localStatus(LOCAL_RO_REASON));

    await waitFor(() => expect(screen.getByText(NOTE_MOVE)).toBeTruthy());
    const confirmMove = screen.getByRole("button", { name: "Move", hidden: true });
    const confirmRestore = screen.getByRole("button", { name: "Confirm restore", hidden: true });
    expect((confirmMove as HTMLButtonElement).disabled).toBe(true);
    expect((confirmRestore as HTMLButtonElement).disabled).toBe(true);
  });

  it("returning to Settings after a move shows the reason line instead of the moved message", async () => {
    mockInvoke(localStatus(LOCAL_RO_REASON));
    render(<SettingsPage settings={sharedSettings()} onUpdate={onUpdate} />);

    expect(await screen.findByText(LOCAL_RO_REASON)).toBeTruthy();
    expect(screen.queryByText(/The book was copied to the shared folder/)).toBeNull();
    await waitFor(() => expect(button("Back up now").disabled).toBe(true));
  });

  const NOTE_WAITING = "Restart fin-app to see the shared book's backups.";
  const NOTE_DIALOG = "You can't restore a backup while the book is read-only.";

  it("B8: a read-only book with no backups shows the empty title without the Back up now hint", async () => {
    mockInvoke(localStatus(LOCAL_RO_REASON));
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);

    await screen.findByText(NOTE_BACKUP);
    expect(screen.getByText("No backups yet.")).toBeTruthy();
    expect(screen.queryByText("Use Back up now to create the first one.")).toBeNull();
  });

  it("B8: a writable book with no backups keeps the description", async () => {
    mockInvoke(localStatus(null));
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);

    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("shared_book_status", undefined));
    expect(await screen.findByText("Use Back up now to create the first one.")).toBeTruthy();
  });

  it("B4: the restore dialog says restore is unavailable once the book turns read-only", async () => {
    let resolveStatus: (value: unknown) => void = () => {};
    const pending = new Promise((resolve) => {
      resolveStatus = resolve;
    });
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "shared_book_status") {
        return pending;
      }
      throw new Error(`unexpected ${cmd}`);
    });
    listBackupsMock.mockResolvedValue([SAMPLE_BACKUP]);
    const user = userEvent.setup();
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);
    await screen.findByText(SAMPLE_BACKUP.fileName);
    await user.click(screen.getByRole("button", { name: /^Restore / }));
    const dialog = await screen.findByRole("dialog", { name: "Restore backup" });
    expect(within(dialog).queryByText(NOTE_DIALOG)).toBeNull();

    resolveStatus(localStatus(LOCAL_RO_REASON));

    expect(await within(dialog).findByText(NOTE_DIALOG)).toBeTruthy();
  });

  it("B4: the restore dialog on a writable book has no read-only line", async () => {
    mockInvoke(localStatus(null));
    listBackupsMock.mockResolvedValue([SAMPLE_BACKUP]);
    const user = userEvent.setup();
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("shared_book_status", undefined));
    await user.click(await screen.findByRole("button", { name: /^Restore / }));
    const dialog = screen.getByRole("dialog", { name: "Restore backup" });
    expect(within(dialog).queryByText(NOTE_DIALOG)).toBeNull();
  });

  it("B10: the move prompt tells the user to restart rather than promising a restart", async () => {
    mockInvoke(localStatus(null));
    openDialogMock.mockResolvedValue("/mnt/share");
    const user = userEvent.setup();
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);

    await user.click(button("Move book to shared location…"));
    await screen.findByRole("button", { name: "Move" });
    expect(
      screen.getByText(/After the move, restart fin-app to open the shared book\./),
    ).toBeTruthy();
    expect(screen.queryByText(/fin-app restarts to open the shared book/)).toBeNull();
  });

  it("B9: waiting for restart hides the folder and list and shows the restart note", async () => {
    mockInvoke(localStatus(LOCAL_RO_REASON));
    listBackupsMock.mockResolvedValue([SAMPLE_BACKUP]);
    render(<SettingsPage settings={sharedSettings()} onUpdate={onUpdate} />);

    expect(await screen.findByText(NOTE_WAITING)).toBeTruthy();
    expect(screen.queryByText(/^Folder:/)).toBeNull();
    expect(screen.queryByText("/mnt/share/backups")).toBeNull();
    expect(screen.queryByText(SAMPLE_BACKUP.fileName)).toBeNull();
    expect(screen.queryByText("No backups yet.")).toBeNull();
    expect(button("Back up now").disabled).toBe(true);
    expect(screen.getByText(NOTE_BACKUP)).toBeTruthy();
  });

  it("B9: with no status loaded yet the Backups card shows the folder as usual", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "shared_book_status") {
        return new Promise(() => {});
      }
      throw new Error(`unexpected ${cmd}`);
    });
    listBackupsMock.mockResolvedValue([SAMPLE_BACKUP]);
    render(<SettingsPage settings={sharedSettings()} onUpdate={onUpdate} />);

    expect(await screen.findByText("/mnt/share/backups")).toBeTruthy();
    expect(await screen.findByText(SAMPLE_BACKUP.fileName)).toBeTruthy();
    expect(screen.queryByText(NOTE_WAITING)).toBeNull();
  });

  it("B2: a failed settings save after a successful move shows the error and locks writes", async () => {
    let moved = false;
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "move_book_to_shared") {
        moved = true;
        return "/mnt/share/fin-app.db";
      }
      if (cmd === "shared_book_status") {
        return moved ? localStatus(LOCAL_RO_REASON) : localStatus(null);
      }
      throw new Error(`unexpected ${cmd}`);
    });
    onUpdate.mockRejectedValueOnce(new Error("settings not saved"));
    listBackupsMock.mockResolvedValue([SAMPLE_BACKUP]);
    openDialogMock.mockResolvedValue("/mnt/share");
    const user = userEvent.setup();
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);
    await screen.findByText(SAMPLE_BACKUP.fileName);

    await user.click(button("Move book to shared location…"));
    await user.click(await screen.findByRole("button", { name: "Move" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("settings not saved");
    await waitFor(() => expect(button("Back up now").disabled).toBe(true));
    expect(button(/^Restore /).disabled).toBe(true);
    expect(button("Move").disabled).toBe(true);
    expect(screen.queryByText(/The book was copied to the shared folder/)).toBeNull();
  });

  it("a failed move does not claim success or lock the book", async () => {
    mockInvoke(localStatus(null), {
      move_book_to_shared: async () => {
        throw new Error("copy failed");
      },
    });
    openDialogMock.mockResolvedValue("/mnt/share");
    const user = userEvent.setup();
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);

    await user.click(button("Move book to shared location…"));
    await user.click(await screen.findByRole("button", { name: "Move" }));

    expect((await screen.findByRole("alert")).textContent).toContain("copy failed");
    expect(screen.queryByText(/The book was copied to the shared folder/)).toBeNull();
    expect(button("Back up now").disabled).toBe(false);
  });

  async function reachInstalledShared(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole("button", { name: "Check for updates" }));
    await user.click(await screen.findByRole("button", { name: "Download and install" }));
  }

  it("shared download calls close before the updater; installed relaunches", async () => {
    mockInvoke(sharedStatus());
    const user = userEvent.setup();
    render(<SettingsPage settings={sharedSettings()} onUpdate={onUpdate} />);
    await reachInstalledShared(user);

    await waitFor(() => expect(relaunchMock).toHaveBeenCalled());
    const closeOrder = invokeMock.mock.calls.findIndex((c) => c[0] === "shared_book_close");
    expect(closeOrder).toBeGreaterThanOrEqual(0);
    expect(invokeMock.mock.invocationCallOrder[closeOrder]).toBeLessThan(
      downloadAndInstallMock.mock.invocationCallOrder[0],
    );
    expect(reloadMock).not.toHaveBeenCalled();
  });

  it("shared download close failure shows error and does not download", async () => {
    mockInvoke(sharedStatus(), {
      shared_book_close: async () => {
        throw new Error("cannot release lock");
      },
    });
    const user = userEvent.setup();
    render(<SettingsPage settings={sharedSettings()} onUpdate={onUpdate} />);
    await reachInstalledShared(user);

    expect((await screen.findByRole("alert")).textContent).toContain("cannot release lock");
    expect(downloadAndInstallMock).not.toHaveBeenCalled();
  });

  it("shared download error reloads the page", async () => {
    mockInvoke(sharedStatus());
    downloadAndInstallMock.mockResolvedValue({ status: "error", kind: "unknown", message: "boom" });
    const user = userEvent.setup();
    render(<SettingsPage settings={sharedSettings()} onUpdate={onUpdate} />);
    await reachInstalledShared(user);

    await waitFor(() => expect(reloadMock).toHaveBeenCalled());
    expect(relaunchMock).not.toHaveBeenCalled();
  });

  it("shared install: relaunch failure after close shows error and reloads", async () => {
    mockInvoke(sharedStatus());
    const user = userEvent.setup();
    render(<SettingsPage settings={sharedSettings()} onUpdate={onUpdate} />);
    // Reach the restart button via local-mode style install: relaunch fails once so restart is not auto.
    relaunchMock.mockResolvedValueOnce({ status: "error", message: "nope" });
    await reachInstalledShared(user);
    await waitFor(() => expect(reloadMock).toHaveBeenCalled());
    expect(screen.getByRole("alert").textContent).toContain("nope");
  });

  it("restart in shared mode: close failure blocks relaunch; relaunch failure reloads", async () => {
    // updateInstalled is only reachable in local mode; rerender to shared to exercise handleRelaunch.
    mockInvoke(sharedStatus(), {
      shared_book_close: async () => {
        throw new Error("close failed");
      },
    });
    const user = userEvent.setup();
    const { rerender } = render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);
    await reachInstalledShared(user);
    await screen.findByRole("button", { name: "Restart now" });
    rerender(<SettingsPage settings={sharedSettings()} onUpdate={onUpdate} />);

    await user.click(screen.getByRole("button", { name: "Restart now" }));
    expect((await screen.findByRole("alert")).textContent).toContain("close failed");
    expect(relaunchMock).not.toHaveBeenCalled();

    mockInvoke(sharedStatus());
    relaunchMock.mockResolvedValueOnce({
      status: "error",
      message: "relaunch bad",
    });
    await user.click(screen.getByRole("button", { name: "Restart now" }));
    await waitFor(() => expect(reloadMock).toHaveBeenCalled());
    expect(screen.getByRole("alert").textContent).toContain("relaunch bad");
  });

  it("after a move the read-only message and Restart stay once bookMode is shared", async () => {
    mockInvoke(null, { move_book_to_shared: async () => "/mnt/share/fin-app.db" });
    openDialogMock.mockResolvedValue("/mnt/share");
    const user = userEvent.setup();
    const { rerender } = render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);

    await user.click(screen.getByRole("button", { name: "Move book to shared location…" }));
    await user.click(await screen.findByRole("button", { name: "Move" }));
    await waitFor(() => expect(onUpdate).toHaveBeenCalled());
    rerender(<SettingsPage settings={sharedSettings()} onUpdate={onUpdate} />);

    expect(
      await screen.findByText(
        "The book was copied to the shared folder. Restart fin-app to open it; until then this book is read-only.",
      ),
    ).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Shared book" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Restart now" }));
    await waitFor(() => expect(relaunchMock).toHaveBeenCalled());
  });

  it("lock-lost status disables backup and restore", async () => {
    mockInvoke(sharedStatus({ state: "lock_lost" }));
    listBackupsMock.mockResolvedValue([SAMPLE_BACKUP]);
    render(<SettingsPage settings={sharedSettings()} onUpdate={onUpdate} />);

    await screen.findByText("Backups are unavailable while the book is read-only.");
    expect(
      (screen.getByRole("button", { name: "Back up now" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await screen.findByText(SAMPLE_BACKUP.fileName);
    expect((screen.getByRole("button", { name: /^Restore / }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("read-only status shows the status label and the read-only reason", async () => {
    mockInvoke(sharedStatus({ state: "read_only", readOnlyReason: "opened by PC-1" }));
    render(<SettingsPage settings={sharedSettings()} onUpdate={onUpdate} />);

    expect(await screen.findByText("Read-only — opened by PC-1")).toBeTruthy();
    expect(screen.getByText("opened by PC-1")).toBeTruthy();
  });

  it("move buttons are disabled while appBusy and while the move runs", async () => {
    mockInvoke(null, { move_book_to_shared: () => new Promise(() => {}) });
    openDialogMock.mockResolvedValue("/mnt/share");
    const user = userEvent.setup();
    const { rerender } = render(
      <SettingsPage settings={makeSettings()} onUpdate={onUpdate} appBusy={true} />,
    );
    const disabled = (name: string) =>
      (screen.getByRole("button", { name }) as HTMLButtonElement).disabled;

    expect(disabled("Move book to shared location…")).toBe(true);
    rerender(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} appBusy={false} />);
    await user.click(screen.getByRole("button", { name: "Move book to shared location…" }));
    await screen.findByRole("button", { name: "Move" });
    rerender(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} appBusy={true} />);
    expect(disabled("Move")).toBe(true);
    rerender(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} appBusy={false} />);
    await user.click(screen.getByRole("button", { name: "Move" }));
    await waitFor(() => expect(disabled("Moving…")).toBe(true));
    expect(disabled("Cancel")).toBe(true);
    expect(screen.getAllByRole("status").some((el) => el.textContent === "Moving book…")).toBe(
      true,
    );
  });

  it("refreshes the shared status after a backup", async () => {
    let status = sharedStatus({ state: "unsaved" });
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "shared_book_status") {
        return status;
      }
      throw new Error(`unexpected ${cmd}`);
    });
    backupNowMock.mockResolvedValue(SAMPLE_BACKUP);
    const user = userEvent.setup();
    render(<SettingsPage settings={sharedSettings()} onUpdate={onUpdate} />);

    await screen.findByText("Shared · unsaved changes");
    status = sharedStatus({ state: "saved" });
    await user.click(screen.getByRole("button", { name: "Back up now" }));
    expect(await screen.findByText("Shared · not saved yet")).toBeTruthy();
  });
});

describe("SettingsPage Appearance section", () => {
  let onUpdate: ReturnType<typeof vi.fn<(patch: Partial<AppSettings>) => Promise<void>>>;

  beforeEach(() => {
    onUpdate = vi.fn(async () => {});
    listBackupsMock.mockReset();
    listBackupsMock.mockResolvedValue([]);
    getAppVersionMock.mockResolvedValue("0.1.1");
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("data-density");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    cleanup();
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("data-density");
  });

  function radio(group: string, name: string): HTMLInputElement {
    return within(screen.getByRole("group", { name: group })).getByRole("radio", {
      name,
    }) as HTMLInputElement;
  }

  it("Appearance defaults to System and Comfortable when settings.ui is absent", async () => {
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);
    await screen.findByText("No backups yet.");
    expect(radio("Theme", "System").checked).toBe(true);
    expect(radio("Density", "Comfortable").checked).toBe(true);
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("Appearance shows the persisted settings.ui values", async () => {
    render(
      <SettingsPage
        settings={makeSettings({ ui: { theme: "dark", density: "compact" } })}
        onUpdate={onUpdate}
      />,
    );
    await screen.findByText("No backups yet.");
    expect(radio("Theme", "Dark").checked).toBe(true);
    expect(radio("Density", "Compact").checked).toBe(true);
  });

  it("Appearance applies the theme at once and persists a ui patch", async () => {
    const user = userEvent.setup();
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);
    await screen.findByText("No backups yet.");

    await user.click(radio("Theme", "Dark"));

    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(onUpdate).toHaveBeenCalledWith({ ui: { theme: "dark", density: "comfortable" } });
    expect(radio("Theme", "Dark").checked).toBe(true);
  });

  it("Appearance applies density and keeps the chosen theme in the persisted patch", async () => {
    const user = userEvent.setup();
    render(
      <SettingsPage
        settings={makeSettings({ ui: { theme: "light", density: "comfortable" } })}
        onUpdate={onUpdate}
      />,
    );
    await screen.findByText("No backups yet.");

    await user.click(radio("Density", "Compact"));

    expect(document.documentElement.getAttribute("data-density")).toBe("compact");
    expect(onUpdate).toHaveBeenCalledWith({ ui: { theme: "light", density: "compact" } });
  });

  it("Appearance reverts the control and applied preferences and alerts when persisting fails", async () => {
    onUpdate.mockRejectedValueOnce(new Error("could not save"));
    const user = userEvent.setup();
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);
    await screen.findByText("No backups yet.");

    await user.click(radio("Theme", "Dark"));

    await waitFor(() => {
      expect(screen.getByText("could not save").closest('[role="alert"]')).not.toBeNull();
    });
    expect(radio("Theme", "System").checked).toBe(true);
    expect(radio("Theme", "Dark").checked).toBe(false);
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
  });

  it("Appearance radio groups are keyboard operable with arrow keys", async () => {
    // jsdom has no CSS.escape, which user-event needs to walk a radio group.
    vi.stubGlobal("CSS", { escape: (value: string) => value });
    const user = userEvent.setup();
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);
    await screen.findByText("No backups yet.");

    radio("Theme", "System").focus();
    await user.keyboard("{ArrowRight}");

    expect(radio("Theme", "Light").checked).toBe(true);
    expect(onUpdate).toHaveBeenCalledWith({ ui: { theme: "light", density: "comfortable" } });
  });
});

describe("SettingsPage layout", () => {
  beforeEach(() => {
    listBackupsMock.mockReset();
    listBackupsMock.mockResolvedValue([]);
    getAppVersionMock.mockResolvedValue("0.1.1");
  });

  afterEach(() => {
    cleanup();
  });

  it("has one h1, a tab per section and a card per section", async () => {
    render(<SettingsPage settings={makeSettings()} onUpdate={async () => {}} />);
    await screen.findByText("No backups yet.");

    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    const tabs = screen.getByRole("tablist", { name: "Settings sections" });
    for (const label of ["Appearance", "Backups", "Updates", "Shared book", "AI assistant"]) {
      expect(within(tabs).getByRole("tab", { name: label })).toBeTruthy();
      expect(screen.getByRole("heading", { level: 2, name: label })).toBeTruthy();
    }
  });

  it("Escape closes the restore dialog without restoring", async () => {
    listBackupsMock.mockResolvedValue([SAMPLE_BACKUP]);
    const user = userEvent.setup();
    render(<SettingsPage settings={makeSettings()} onUpdate={async () => {}} />);
    await user.click(await screen.findByRole("button", { name: /^Restore / }));
    expect(screen.getByRole("dialog", { name: "Restore backup" })).toBeTruthy();

    await user.keyboard("{Escape}");

    expect(screen.queryByRole("dialog", { name: "Restore backup" })).toBeNull();
    expect(restoreBackupMock).not.toHaveBeenCalled();
  });
});

describe("SettingsPage Appearance density revert", () => {
  afterEach(() => {
    cleanup();
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("data-density");
  });

  it("Appearance reverts Density and data-density when persisting fails", async () => {
    listBackupsMock.mockResolvedValue([]);
    const onUpdate = vi.fn<(patch: Partial<AppSettings>) => Promise<void>>(async () => {
      throw new Error("density not saved");
    });
    const user = userEvent.setup();
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);
    await screen.findByText("No backups yet.");

    const group = screen.getByRole("group", { name: "Density" });
    await user.click(within(group).getByRole("radio", { name: "Compact" }));

    await waitFor(() => {
      expect(screen.getByText("density not saved").closest('[role="alert"]')).not.toBeNull();
    });
    expect(
      (within(group).getByRole("radio", { name: "Comfortable" }) as HTMLInputElement).checked,
    ).toBe(true);
    expect(document.documentElement.hasAttribute("data-density")).toBe(false);
  });
});

describe("SettingsPage general controls", () => {
  beforeEach(() => {
    listBackupsMock.mockReset();
    listBackupsMock.mockResolvedValue([]);
    getAppVersionMock.mockResolvedValue("0.1.1");
    revealItemInDirMock.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it("toggling Enable automatic backups persists enabled false", async () => {
    const onUpdate = vi.fn(async () => {});
    const user = userEvent.setup();
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);
    await user.click(screen.getByRole("checkbox", { name: "Enable automatic backups" }));
    expect(onUpdate).toHaveBeenCalledWith({
      backups: { enabled: false, retention: 20, intervalDays: 7, lastBackupAt: null },
    });
  });

  it("changing Backup interval (days) persists intervalDays", async () => {
    const onUpdate = vi.fn(async () => {});
    render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);
    fireEvent.change(screen.getByLabelText("Backup interval (days)"), { target: { value: "14" } });
    expect(onUpdate).toHaveBeenCalledWith({
      backups: { enabled: true, retention: 20, intervalDays: 14, lastBackupAt: null },
    });
  });

  it("changing Default year persists the year and clearing it persists null", async () => {
    const onUpdate = vi.fn(async () => {});
    const { rerender } = render(<SettingsPage settings={makeSettings()} onUpdate={onUpdate} />);
    fireEvent.change(screen.getByLabelText("Default year"), { target: { value: "2025" } });
    expect(onUpdate).toHaveBeenCalledWith({ defaultYear: 2025 });

    rerender(<SettingsPage settings={makeSettings({ defaultYear: 2025 })} onUpdate={onUpdate} />);
    fireEvent.change(screen.getByLabelText("Default year"), { target: { value: "" } });
    expect(onUpdate).toHaveBeenLastCalledWith({ defaultYear: null });
  });

  it("Open book folder reveals the book path and is disabled without one", async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <SettingsPage settings={makeSettings()} onUpdate={async () => {}} />,
    );
    await user.click(screen.getByRole("button", { name: "Open book folder" }));
    expect(revealItemInDirMock).toHaveBeenCalledWith("/tmp/fin-app/fin-app.db");

    rerender(
      <SettingsPage settings={makeSettings({ bookPath: null })} onUpdate={async () => {}} />,
    );
    expect(
      (screen.getByRole("button", { name: "Open book folder" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});

describe("SettingsPage Business card", () => {
  afterEach(cleanup);

  function reposWith(count: number): Repositories {
    return {
      // The user installed Business, so even a book with no business shows its section.
      bookSettings: {
        get: vi.fn(async (key: string) =>
          key === "modules.business.installed" ? true : undefined,
        ),
      },
      businesses: {
        listBusinesses: vi.fn(async () =>
          Array.from({ length: count }, (_, i) => ({ id: i + 1, name: `B${i + 1}` })),
        ),
      },
    } as unknown as Repositories;
  }

  beforeEach(() => {
    listBackupsMock.mockReset();
    listBackupsMock.mockResolvedValue([]);
    getAppVersionMock.mockResolvedValue("0.1.1");
  });

  it("never renders the business profile form and lists Business as a tab", async () => {
    render(
      <SettingsPage settings={makeSettings()} onUpdate={async () => {}} repos={reposWith(1)} />,
    );
    expect(await screen.findByRole("heading", { name: "Business", level: 2 })).toBeTruthy();
    expect(screen.queryByRole("form", { name: "Business profile" })).toBeNull();
    const tabs = screen.getByRole("tablist", { name: "Settings sections" });
    expect(within(tabs).getByRole("tab", { name: "Business" })).toBeTruthy();
  });

  it("with a business: the moved copy and Open Business settings call onOpenPage", async () => {
    const onOpenPage = vi.fn();
    const user = userEvent.setup();
    render(
      <SettingsPage
        settings={makeSettings()}
        onUpdate={async () => {}}
        repos={reposWith(2)}
        onOpenPage={onOpenPage}
      />,
    );
    expect(
      await screen.findByText(
        "Business profile, invoice numbering and templates moved to Business settings.",
      ),
    ).toBeTruthy();
    await user.click(screen.getByRole("tab", { name: "Business" }));
    await user.click(screen.getByRole("button", { name: "Open Business settings" }));
    expect(onOpenPage).toHaveBeenCalledWith("business-settings");
  });

  it("with zero businesses: invoicing-off copy and Set up your business", async () => {
    const onOpenPage = vi.fn();
    const user = userEvent.setup();
    render(
      <SettingsPage
        settings={makeSettings()}
        onUpdate={async () => {}}
        repos={reposWith(0)}
        onOpenPage={onOpenPage}
      />,
    );
    expect(await screen.findByText("Invoicing is off until you add a business.")).toBeTruthy();
    await user.click(screen.getByRole("tab", { name: "Business" }));
    await user.click(screen.getByRole("button", { name: "Set up your business" }));
    expect(onOpenPage).toHaveBeenCalledWith("business-settings");
  });

  it("without repos the Business section is not shown, so no Business button either", async () => {
    render(
      <SettingsPage settings={makeSettings()} onUpdate={async () => {}} onOpenPage={() => {}} />,
    );
    expect(screen.queryByRole("tab", { name: "Business" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Open Business settings" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Set up your business" })).toBeNull();
  });
});
