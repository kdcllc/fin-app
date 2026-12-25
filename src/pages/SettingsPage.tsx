/**
 * Settings page: tabs (Appearance, Backups, Updates, Shared book, AI assistant, one per module section) that stay
 * mounted while hidden. All values persist via the settings store and survive restart.
 */
import { useCallback, useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { backupNow, listBackups, restoreBackup, type BackupInfo } from "../backup";
import {
  checkForUpdate,
  downloadAndInstall,
  getAppVersion,
  relaunch,
  type CheckForUpdateResult,
  type DownloadProgress,
} from "../updater";
import type { AppSettings, BackupPreferences, BookMode } from "../settings";
import {
  Button,
  Card,
  Checkbox,
  EmptyState,
  Field,
  InlineAlert,
  PageHeader,
  Dialog,
  Spinner,
  TextInput,
  TabPanel,
  Tabs,
  Toast,
  TOAST_LONG_DURATION_MS,
  type TabItem,
} from "../components";
import { tabId } from "../components/tab-ids";
import { HelpLink } from "../help";
import { AiSettingsSection } from "./AiSettingsSection";
import type { Repositories } from "../core";
import { ModuleSlot } from "../modules/ModuleSlot";
import { BUILT_IN_MODULES } from "../modules/built-in";
import { installedOnly } from "../modules/registry";
import { useInstalledModules } from "../modules/use-installed-modules";
import { ModulesSection } from "./settings/ModulesSection";
import { settingsSections } from "../modules/registry";
import type { OpenPage, PageParams } from "../modules/types";
import { GnuCashSetupSection } from "./gnucash/GnuCashSetupSection";
import { SecuritySettingsSection } from "./security/SecuritySettingsSection";
import { AppearanceSection } from "./settings/AppearanceSection";
import {
  closeSharedBook,
  moveBookToShared,
  sharedBookStatus,
  statusLabel,
  type SharedBookStatus,
} from "../shared-book";

const BOOK_FILE_NAME = "fin-app.db";

const TABS_PREFIX = "settings";

const SETTINGS_TABS: TabItem[] = [
  { id: "appearance", label: "Appearance" },
  { id: "backups", label: "Backups" },
  { id: "updates", label: "Updates" },
  { id: "shared-book", label: "Shared book" },
  { id: "ai", label: "AI assistant" },
  { id: "gnucash", label: "GnuCash" },
  { id: "security", label: "Security" },
  { id: "settings-modules", label: "Modules" },
];

/** Reads the tab a page-open request names; null when it names none. */
function requestedTab(
  params: PageParams | null | undefined,
  moduleSectionIds: readonly string[],
): string | null {
  const value = params?.settingsTab;
  if (typeof value !== "string") return null;
  const known = SETTINGS_TABS.some((t) => t.id === value) || moduleSectionIds.includes(value);
  return known ? value : null;
}

function joinPath(dir: string, name: string): string {
  const sep = dir.includes("\\") && !dir.includes("/") ? "\\" : "/";
  return dir.endsWith("/") || dir.endsWith("\\") ? `${dir}${name}` : `${dir}${sep}${name}`;
}

/** Ids of every module settings section; shown only while its module is installed. */
const MODULE_SECTION_IDS: readonly string[] = settingsSections(BUILT_IN_MODULES).map((m) => m.id);

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

interface SettingsPageProps {
  settings: AppSettings;
  /** Persist a partial settings update. */
  onUpdate: (patch: Partial<AppSettings>) => Promise<void>;
  /**
   * Switch to another book in place (App-level handler). A shared book is closed by this page
   * first; the handler then reuses the first-run open paths.
   */
  onSwitchBook?: (target: { path: string; mode: BookMode }) => Promise<void>;
  /** Called once the book was copied to the shared folder: the open book is read-only until restart. */
  onBookMovedToShared?: () => void;
  /** True while import commit or backup restore is in progress. */
  appBusy?: boolean;
  /** Optional hook for app-level busy-guard during backup restore. */
  onBusyChange?: (busy: boolean) => void;
  /** Handed to module settings sections. */
  repos?: Repositories;
  /** The open book file (the working copy in shared mode); the Security tab needs it. */
  bookOpenPath?: string | null;
  /** Opens another page (module sections link to their pages). */
  onOpenPage?: OpenPage;
  /** Re-checks which modules are installed, after a settings section changed one. */
  onModuleChanged?: () => void;
  /**
   * Params the page was opened with. A new object with `settingsTab` selects that tab and moves
   * focus to it; without one the current tab stays (Appearance on first open).
   */
  params?: PageParams | null;
}

function backupsFolderPath(bookPath: string | null): string | null {
  if (bookPath === null) {
    return null;
  }
  const lastSlash = Math.max(bookPath.lastIndexOf("/"), bookPath.lastIndexOf("\\"));
  if (lastSlash === -1) {
    return null;
  }
  const sep = bookPath.includes("\\") ? "\\" : "/";
  return `${bookPath.slice(0, lastSlash)}${sep}backups`;
}

function formatBytes(sizeBytes: number): string {
  if (sizeBytes < 1024) {
    return `${sizeBytes} B`;
  }
  if (sizeBytes < 1024 * 1024) {
    return `${(sizeBytes / 1024).toFixed(1)} KB`;
  }
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatBackupTime(iso: string | null): string {
  if (iso === null) {
    return "Never";
  }
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) {
    return iso;
  }
  return new Date(parsed).toLocaleString();
}

function mergeBackups(
  current: BackupPreferences,
  patch: Partial<BackupPreferences>,
): BackupPreferences {
  return { ...current, ...patch };
}

function formatUpdateDate(iso: string): string {
  if (iso.trim().length === 0) {
    return "Unknown date";
  }
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) {
    return iso;
  }
  return new Date(parsed).toLocaleString();
}

export function SettingsPage({
  settings,
  onUpdate,
  onSwitchBook,
  onBookMovedToShared,
  appBusy = false,
  onBusyChange,
  repos,
  bookOpenPath = null,
  onOpenPage,
  onModuleChanged,
  params = null,
}: SettingsPageProps) {
  const { installedIds, refresh: refreshInstalled } = useInstalledModules(repos);
  const [requestedTabId, setTab] = useState<string>(
    () => requestedTab(params, MODULE_SECTION_IDS) ?? "appearance",
  );
  const [error, setError] = useState<string | null>(null);
  const [bookError, setBookError] = useState<string | null>(null);
  const [backupMessage, setBackupMessage] = useState<string | null>(null);
  const [backupBusy, setBackupBusy] = useState(false);
  const [backups, setBackups] = useState<BackupInfo[]>([]);
  const [backupsLoading, setBackupsLoading] = useState(false);
  const [restoreTarget, setRestoreTarget] = useState<BackupInfo | null>(null);
  const [restoreBusy, setRestoreBusy] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [currentVersion, setCurrentVersion] = useState<string>("…");
  const [updateCheckBusy, setUpdateCheckBusy] = useState(false);
  const [updateCheckResult, setUpdateCheckResult] = useState<CheckForUpdateResult | null>(null);
  const [updateDownloadBusy, setUpdateDownloadBusy] = useState(false);
  const [updateDownloadProgress, setUpdateDownloadProgress] = useState<DownloadProgress | null>(
    null,
  );
  const [updateInstalled, setUpdateInstalled] = useState(false);
  const [updateActionError, setUpdateActionError] = useState<string | null>(null);
  const [relaunchBusy, setRelaunchBusy] = useState(false);
  const [sharedStatus, setSharedStatus] = useState<SharedBookStatus | null>(null);
  const [sharedStatusAt, setSharedStatusAt] = useState(0);
  const [moveTargetDir, setMoveTargetDir] = useState<string | null>(null);
  const [moveBusy, setMoveBusy] = useState(false);
  const [moveError, setMoveError] = useState<string | null>(null);
  const [moveDone, setMoveDone] = useState(false);
  const [moveRelaunchError, setMoveRelaunchError] = useState<string | null>(null);
  const [switchTarget, setSwitchTarget] = useState<{ path: string; mode: BookMode } | null>(null);
  const [switchBusy, setSwitchBusy] = useState(false);
  const [existsDir, setExistsDir] = useState<string | null>(null);

  const isShared = settings.bookMode === "shared";
  // A local book (or a just-moved one before restart) reports state null with a readOnlyReason.
  const readOnly =
    sharedStatus?.state === "read_only" ||
    sharedStatus?.state === "lock_lost" ||
    (sharedStatus?.mode === "local" && sharedStatus.readOnlyReason != null);
  // Moved but not restarted: the setting says shared while the open book is still the local one.
  const waitingForRestart = isShared && sharedStatus?.mode === "local";
  const folderPath = backupsFolderPath(settings.bookPath);

  // Each new params object that names a tab selects it (set while rendering, so there is no
  // extra frame on the old tab) and then moves focus to its tab button. A second "Go to
  // Settings" works even after the user moved to another tab, because it is a new object.
  const [seenParams, setSeenParams] = useState(params);
  if (params !== seenParams) {
    setSeenParams(params);
    const wanted = requestedTab(params, MODULE_SECTION_IDS);
    if (wanted !== null) setTab(wanted);
  }
  useEffect(() => {
    const wanted = requestedTab(params, MODULE_SECTION_IDS);
    if (wanted !== null) document.getElementById(tabId(TABS_PREFIX, wanted))?.focus();
  }, [params]);

  const refreshSharedStatus = useCallback(async () => {
    try {
      const status = await sharedBookStatus();
      // A failed or empty status means writable; Rust still enforces read-only.
      setSharedStatus(status ?? null);
      setSharedStatusAt(Date.now());
    } catch (e) {
      console.warn("Could not read book status:", errorMessage(e));
    }
  }, []);

  useEffect(() => {
    const timeoutId = setTimeout(() => {
      void refreshSharedStatus();
    }, 0);
    return () => {
      clearTimeout(timeoutId);
    };
  }, [refreshSharedStatus]);

  async function handlePickSharedFolder() {
    setMoveError(null);
    try {
      const dir = await open({ directory: true, title: "Choose the shared folder" });
      if (typeof dir === "string") {
        setMoveTargetDir(dir);
      }
    } catch (e) {
      setMoveError(errorMessage(e));
    }
  }

  async function handlePickBookFolder(mode: BookMode) {
    setMoveError(null);
    try {
      const dir = await open({
        directory: true,
        title: mode === "shared" ? "Choose the shared folder" : "Choose a folder for your book",
      });
      if (typeof dir === "string") {
        setSwitchTarget({ path: joinPath(dir, BOOK_FILE_NAME), mode });
      }
    } catch (e) {
      setMoveError(errorMessage(e));
    }
  }

  async function handleSwitchConfirm() {
    if (switchTarget === null || onSwitchBook === undefined) {
      return;
    }
    const target = switchTarget;
    setMoveError(null);
    setSwitchBusy(true);
    try {
      // The open book (shared: written back and unlocked; local: closed) goes first, so the
      // backend slot is free for the next one; a failure aborts the switch.
      await closeSharedBook();
      setSwitchTarget(null);
      setExistsDir(null);
      await onSwitchBook(target);
    } catch (e) {
      setSwitchTarget(null);
      setMoveError(errorMessage(e));
    } finally {
      setSwitchBusy(false);
    }
  }

  async function handleMoveConfirm() {
    if (moveTargetDir === null) {
      return;
    }
    setMoveError(null);
    setMoveBusy(true);
    let moved = false;
    try {
      const newPath = await moveBookToShared(moveTargetDir);
      moved = true;
      onBookMovedToShared?.();
      await onUpdate({ bookPath: newPath, bookMode: "shared" });
      setMoveTargetDir(null);
      setMoveDone(true);
      await refreshSharedStatus();
    } catch (e) {
      setMoveError(errorMessage(e));
      if (!moved && errorMessage(e).includes("use Open a shared book instead")) {
        setExistsDir(moveTargetDir);
      }
      if (moved) {
        // The copy exists and this book is now read-only even though saving the setting failed.
        await refreshSharedStatus();
      }
    } finally {
      setMoveBusy(false);
    }
  }

  async function handleMoveRestart() {
    setMoveRelaunchError(null);
    setRelaunchBusy(true);
    try {
      const result = await relaunch();
      if (result.status === "error") {
        setMoveRelaunchError(result.message);
      }
    } finally {
      setRelaunchBusy(false);
    }
  }

  async function run(action: () => Promise<void>, report = setError) {
    report(null);
    try {
      await action();
    } catch (e) {
      report(errorMessage(e));
    }
  }

  const refreshBackupList = useCallback(async () => {
    if (settings.bookPath === null) {
      setBackups([]);
      return;
    }
    setBackupsLoading(true);
    try {
      const listed = await listBackups();
      setBackups(listed);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBackupsLoading(false);
    }
  }, [settings.bookPath]);

  useEffect(() => {
    const timeoutId = setTimeout(() => {
      void refreshBackupList();
    }, 0);
    return () => {
      clearTimeout(timeoutId);
    };
  }, [refreshBackupList]);

  useEffect(() => {
    let cancelled = false;
    void getAppVersion()
      .then((version) => {
        if (!cancelled) {
          setCurrentVersion(version);
        }
      })
      .catch((e: unknown) => {
        if (!cancelled) {
          setCurrentVersion("Unknown");
          console.warn("Could not read app version:", e instanceof Error ? e.message : String(e));
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function handleCheckForUpdates() {
    setUpdateActionError(null);
    setUpdateCheckResult(null);
    setUpdateInstalled(false);
    setUpdateDownloadProgress(null);
    setUpdateCheckBusy(true);
    try {
      const result = await checkForUpdate();
      setUpdateCheckResult(result);
      if (result.status === "error") {
        setUpdateActionError(result.message);
      }
    } finally {
      setUpdateCheckBusy(false);
    }
  }

  async function handleDownloadAndInstall() {
    setUpdateActionError(null);
    setUpdateDownloadBusy(true);
    setUpdateDownloadProgress({ downloaded: 0, total: null });
    try {
      if (isShared) {
        try {
          await closeSharedBook();
        } catch (e) {
          setUpdateActionError(errorMessage(e));
          return;
        }
      }
      const result = await downloadAndInstall((progress) => {
        setUpdateDownloadProgress(progress);
      });
      if (result.status === "installed") {
        if (isShared) {
          const relaunched = await relaunch();
          if (relaunched.status === "error") {
            setUpdateActionError(relaunched.message);
            window.location.reload();
          }
          return;
        }
        setUpdateInstalled(true);
        return;
      }
      setUpdateActionError(result.message);
      if (isShared) {
        window.location.reload();
      }
    } finally {
      setUpdateDownloadBusy(false);
    }
  }

  async function handleRelaunch() {
    setUpdateActionError(null);
    setRelaunchBusy(true);
    try {
      if (isShared) {
        try {
          await closeSharedBook();
        } catch (e) {
          setUpdateActionError(errorMessage(e));
          return;
        }
      }
      const result = await relaunch();
      if (result.status === "error") {
        setUpdateActionError(result.message);
        if (isShared) {
          window.location.reload();
        }
      }
    } finally {
      setRelaunchBusy(false);
    }
  }

  async function handleBackupNow() {
    setBackupMessage(null);
    setError(null);
    setBackupBusy(true);
    try {
      const info = await backupNow(settings.backups.retention);
      await onUpdate({
        backups: mergeBackups(settings.backups, { lastBackupAt: info.createdAt }),
      });
      setBackupMessage(`Backed up ${info.fileName}`);
      await refreshBackupList();
      await refreshSharedStatus();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBackupBusy(false);
    }
  }

  async function handleRestoreConfirm() {
    if (restoreTarget === null) {
      return;
    }
    setRestoreError(null);
    setRestoreBusy(true);
    onBusyChange?.(true);
    try {
      await restoreBackup(restoreTarget.path);
      window.location.reload();
    } catch (e) {
      setRestoreError(e instanceof Error ? e.message : String(e));
      setRestoreBusy(false);
      onBusyChange?.(false);
    }
  }

  function handleRestoreCancel() {
    if (restoreBusy) {
      return;
    }
    setRestoreTarget(null);
    setRestoreError(null);
  }

  const moduleSections = settingsSections(installedOnly(BUILT_IN_MODULES, installedIds));
  // A requested module tab shows once its module is installed; until then Appearance.
  const tab =
    SETTINGS_TABS.some((t) => t.id === requestedTabId) ||
    moduleSections.some((m) => m.id === requestedTabId)
      ? requestedTabId
      : "appearance";
  const tabItems: TabItem[] = [
    ...SETTINGS_TABS,
    ...moduleSections.map((m) => ({ id: m.id, label: m.label })),
  ];

  return (
    <section className="page settings-page">
      <PageHeader title="Settings" />
      <p className="ui-visually-hidden" role="status">
        {backupBusy
          ? "Backing up…"
          : restoreBusy
            ? "Restoring backup…"
            : moveBusy
              ? "Moving book…"
              : relaunchBusy
                ? "Restarting…"
                : updateCheckBusy
                  ? "Checking for updates…"
                  : updateDownloadBusy
                    ? "Downloading update…"
                    : ""}
      </p>
      <div className="settings-layout">
        <Tabs
          aria-label="Settings sections"
          idPrefix={TABS_PREFIX}
          tabs={tabItems}
          selectedId={tab}
          onSelect={setTab}
          orientation="vertical"
          className="settings-tabs"
        />
        <div className="settings-sections">
          <TabPanel
            idPrefix={TABS_PREFIX}
            id="appearance"
            selected={tab === "appearance"}
            keepMounted
          >
            <section
              id="settings-appearance"
              className="settings-section"
              tabIndex={-1}
              aria-label="Appearance"
            >
              <AppearanceSection settings={settings} onUpdate={onUpdate} readOnly={readOnly} />
            </section>
          </TabPanel>

          <TabPanel idPrefix={TABS_PREFIX} id="backups" selected={tab === "backups"} keepMounted>
            <section
              id="settings-backups"
              className="settings-section"
              tabIndex={-1}
              aria-label="Backups"
            >
              <Card title="Backups">
                <div className="settings-stack">
                  {!waitingForRestart && (
                    <p>
                      Folder:{" "}
                      {folderPath !== null ? (
                        <code>{folderPath}</code>
                      ) : (
                        <span className="settings-note">(set a book location first)</span>
                      )}
                    </p>
                  )}

                  <Checkbox
                    label="Enable automatic backups"
                    checked={settings.backups.enabled}
                    disabled={readOnly}
                    onChange={(e) => {
                      const enabled = e.currentTarget.checked;
                      void run(() =>
                        onUpdate({ backups: mergeBackups(settings.backups, { enabled }) }),
                      );
                    }}
                  />

                  <Field label="Retention (max backups)">
                    <TextInput
                      type="number"
                      inputMode="numeric"
                      min={1}
                      value={settings.backups.retention}
                      disabled={readOnly}
                      onChange={(e) => {
                        const parsed = Number.parseInt(e.currentTarget.value, 10);
                        if (!Number.isInteger(parsed) || parsed < 1) {
                          return;
                        }
                        void run(() =>
                          onUpdate({
                            backups: mergeBackups(settings.backups, { retention: parsed }),
                          }),
                        );
                      }}
                    />
                  </Field>

                  <Field label="Backup interval (days)">
                    <TextInput
                      type="number"
                      inputMode="numeric"
                      min={1}
                      value={settings.backups.intervalDays}
                      disabled={readOnly}
                      onChange={(e) => {
                        const parsed = Number.parseInt(e.currentTarget.value, 10);
                        if (!Number.isInteger(parsed) || parsed < 1) {
                          return;
                        }
                        void run(() =>
                          onUpdate({
                            backups: mergeBackups(settings.backups, { intervalDays: parsed }),
                          }),
                        );
                      }}
                    />
                  </Field>

                  <p>
                    Last backup: <span>{formatBackupTime(settings.backups.lastBackupAt)}</span>
                  </p>

                  <div className="settings-actions">
                    <Button
                      disabled={backupBusy || settings.bookPath === null || readOnly}
                      onClick={() => void handleBackupNow()}
                    >
                      {backupBusy ? "Backing up…" : "Back up now"}
                    </Button>
                  </div>
                  {readOnly && (
                    <p className="settings-note">
                      Backups are unavailable while the book is read-only.
                    </p>
                  )}
                  <Toast
                    message={backupMessage}
                    durationMs={TOAST_LONG_DURATION_MS}
                    onDismiss={() => setBackupMessage(null)}
                  />

                  <h3 className="settings-subheading">Available backups</h3>
                  {waitingForRestart ? (
                    <p className="settings-note">
                      Restart fin-app to see the shared book&apos;s backups.
                    </p>
                  ) : backupsLoading ? (
                    <Spinner label="Loading backups…" />
                  ) : backups.length === 0 ? (
                    <EmptyState
                      title="No backups yet."
                      description={
                        readOnly ? undefined : "Use Back up now to create the first one."
                      }
                    />
                  ) : (
                    <ul className="settings-backup-list">
                      {backups.map((backup) => (
                        <li key={backup.path}>
                          <span className="settings-backup-info">
                            <code>{backup.fileName}</code> — {formatBackupTime(backup.createdAt)} —{" "}
                            {formatBytes(backup.sizeBytes)}
                          </span>
                          <Button
                            size="sm"
                            disabled={restoreBusy || restoreTarget !== null || readOnly}
                            aria-label={`Restore ${backup.fileName}`}
                            onClick={() => {
                              setRestoreError(null);
                              setRestoreTarget(backup);
                            }}
                          >
                            Restore
                          </Button>
                        </li>
                      ))}
                    </ul>
                  )}

                  {error !== null && (
                    <InlineAlert tone="error" onDismiss={() => setError(null)}>
                      {error}
                    </InlineAlert>
                  )}
                </div>
              </Card>
            </section>
          </TabPanel>

          <TabPanel idPrefix={TABS_PREFIX} id="updates" selected={tab === "updates"} keepMounted>
            <section
              id="settings-updates"
              className="settings-section"
              tabIndex={-1}
              aria-label="Updates"
            >
              <Card title="Updates">
                <div className="settings-stack">
                  <p>
                    Current version: <code>{currentVersion}</code>
                  </p>

                  <div className="settings-actions">
                    <Button
                      disabled={updateCheckBusy || updateDownloadBusy}
                      onClick={() => void handleCheckForUpdates()}
                    >
                      {updateCheckBusy ? "Checking…" : "Check for updates"}
                    </Button>
                  </div>

                  {/* Stays inline: it describes the current state, not a finished action. */}
                  {updateCheckResult?.status === "up-to-date" && (
                    <InlineAlert tone="success">You&apos;re up to date.</InlineAlert>
                  )}

                  {updateCheckResult?.status === "store-managed" && (
                    <InlineAlert tone="info">
                      This copy came from the Ubuntu store, which updates it for you.{" "}
                      <HelpLink topic="ubuntu-store" label="How to update now" />
                    </InlineAlert>
                  )}

                  {updateCheckResult?.status === "available" && !updateInstalled && (
                    <div className="settings-stack">
                      <p>
                        Version <strong>{updateCheckResult.version}</strong> is available (
                        {formatUpdateDate(updateCheckResult.date)}).
                      </p>
                      {updateCheckResult.notes.trim().length > 0 && (
                        <pre className="settings-notes">{updateCheckResult.notes}</pre>
                      )}
                      <div className="settings-actions">
                        <Button
                          variant="primary"
                          disabled={updateDownloadBusy || updateCheckBusy}
                          onClick={() => void handleDownloadAndInstall()}
                        >
                          {updateDownloadBusy ? "Downloading…" : "Download and install"}
                        </Button>
                      </div>
                    </div>
                  )}

                  {updateDownloadBusy && updateDownloadProgress !== null && (
                    <div className="settings-progress">
                      <label htmlFor="update-download-progress">Download progress</label>
                      {updateDownloadProgress.total !== null && updateDownloadProgress.total > 0 ? (
                        <progress
                          id="update-download-progress"
                          value={updateDownloadProgress.downloaded}
                          max={updateDownloadProgress.total}
                        />
                      ) : (
                        <progress id="update-download-progress" />
                      )}
                    </div>
                  )}

                  {updateInstalled && (
                    <div className="settings-stack">
                      {/* Stays inline: it stays true until the app restarts. */}
                      <InlineAlert tone="success">
                        Update installed. Restart the app to finish.
                      </InlineAlert>
                      {appBusy ? (
                        <InlineAlert tone="warning">
                          Finish current work first, then restart to apply the update.
                        </InlineAlert>
                      ) : (
                        <div className="settings-actions">
                          <Button disabled={relaunchBusy} onClick={() => void handleRelaunch()}>
                            {relaunchBusy ? "Restarting…" : "Restart now"}
                          </Button>
                        </div>
                      )}
                    </div>
                  )}

                  {updateActionError !== null && (
                    <InlineAlert tone="error" onDismiss={() => setUpdateActionError(null)}>
                      {updateActionError}
                    </InlineAlert>
                  )}
                </div>
              </Card>
            </section>
          </TabPanel>

          <TabPanel
            idPrefix={TABS_PREFIX}
            id="shared-book"
            selected={tab === "shared-book"}
            keepMounted
          >
            <section
              id="settings-shared-book"
              className="settings-section"
              tabIndex={-1}
              aria-label="Shared book"
            >
              <Card title="Shared book">
                <div className="settings-stack">
                  {isShared ? (
                    <div className="settings-stack">
                      <p>
                        Location: <code>{settings.bookPath ?? "(not set)"}</code>
                      </p>
                      {sharedStatus !== null &&
                        statusLabel(sharedStatus, sharedStatusAt) !== "" && (
                          <p className="settings-note">
                            {statusLabel(sharedStatus, sharedStatusAt)}
                          </p>
                        )}
                      {readOnly && !moveDone && sharedStatus?.readOnlyReason != null && (
                        <p className="settings-note">{sharedStatus.readOnlyReason}</p>
                      )}
                    </div>
                  ) : (
                    <p>
                      Location: <code>{settings.bookPath ?? "(not set)"}</code>
                    </p>
                  )}
                  <div className="settings-actions">
                    <Button
                      disabled={settings.bookPath === null}
                      onClick={() =>
                        run(async () => {
                          if (settings.bookPath !== null) {
                            await revealItemInDir(settings.bookPath);
                          }
                        }, setBookError)
                      }
                    >
                      Open book folder
                    </Button>
                  </div>

                  {onSwitchBook !== undefined && (
                    <div className="settings-stack">
                      <div className="settings-actions">
                        <Button
                          disabled={moveBusy || appBusy || switchBusy || relaunchBusy}
                          onClick={() => void handlePickBookFolder("shared")}
                        >
                          Open a shared book…
                        </Button>
                        <Button
                          disabled={moveBusy || appBusy || switchBusy || relaunchBusy}
                          onClick={() => void handlePickBookFolder("local")}
                        >
                          Switch to a local book…
                        </Button>
                        {!isShared && settings.lastSharedPath != null && (
                          <Button
                            disabled={moveBusy || appBusy || switchBusy || relaunchBusy}
                            onClick={() =>
                              setSwitchTarget({
                                path: settings.lastSharedPath ?? "",
                                mode: "shared",
                              })
                            }
                          >
                            Reopen shared book ({settings.lastSharedPath})
                          </Button>
                        )}
                      </div>
                    </div>
                  )}

                  {!isShared && moveTargetDir === null && !moveDone && (
                    <div className="settings-stack">
                      <p className="settings-note">
                        Keep one book on a network folder and use it from several computers, one at
                        a time.
                      </p>
                      <div className="settings-actions">
                        <Button
                          disabled={settings.bookPath === null || moveBusy || appBusy || readOnly}
                          onClick={() => void handlePickSharedFolder()}
                        >
                          Move book to shared location…
                        </Button>
                      </div>
                      {readOnly && (
                        <p className="settings-note">
                          You can&apos;t move the book while it is read-only.
                        </p>
                      )}
                    </div>
                  )}

                  {moveTargetDir !== null && (
                    <div className="settings-stack">
                      <p>
                        Move your book to <code>{joinPath(moveTargetDir, BOOK_FILE_NAME)}</code>?
                        Your current book stays where it is as a fallback. After the move, restart
                        fin-app to open the shared book.
                      </p>
                      <div className="settings-actions">
                        <Button
                          variant="primary"
                          disabled={moveBusy || appBusy || readOnly}
                          onClick={() => void handleMoveConfirm()}
                        >
                          {moveBusy ? "Moving…" : "Move"}
                        </Button>
                        <Button
                          disabled={moveBusy}
                          onClick={() => {
                            setMoveTargetDir(null);
                            setMoveError(null);
                          }}
                        >
                          Cancel
                        </Button>
                      </div>
                      {readOnly && (
                        <p className="settings-note">
                          You can&apos;t move the book while it is read-only.
                        </p>
                      )}
                    </div>
                  )}
                  {moveError !== null && (
                    <InlineAlert tone="error" onDismiss={() => setMoveError(null)}>
                      {moveError}
                    </InlineAlert>
                  )}
                  {existsDir !== null && onSwitchBook !== undefined && moveError !== null && (
                    <div className="settings-actions">
                      <Button
                        disabled={switchBusy || appBusy}
                        onClick={() =>
                          setSwitchTarget({
                            path: joinPath(existsDir, BOOK_FILE_NAME),
                            mode: "shared",
                          })
                        }
                      >
                        Open that shared book instead
                      </Button>
                    </div>
                  )}
                  {moveDone && (
                    <div className="settings-stack">
                      <p className="settings-note">
                        The book was copied to the shared folder. Restart fin-app to open it; until
                        then this book is read-only.
                      </p>
                      <div className="settings-actions">
                        <Button
                          disabled={relaunchBusy || appBusy}
                          onClick={() => void handleMoveRestart()}
                        >
                          {relaunchBusy ? "Restarting…" : "Restart now"}
                        </Button>
                      </div>
                      {moveRelaunchError !== null && (
                        <InlineAlert tone="error" onDismiss={() => setMoveRelaunchError(null)}>
                          {moveRelaunchError}
                        </InlineAlert>
                      )}
                    </div>
                  )}

                  <h3 className="settings-subheading">Defaults</h3>
                  <Field label="Default year">
                    <TextInput
                      type="number"
                      inputMode="numeric"
                      placeholder="current year"
                      value={settings.defaultYear ?? ""}
                      disabled={readOnly}
                      onChange={(e) => {
                        const raw = e.currentTarget.value;
                        const year = raw === "" ? null : Number.parseInt(raw, 10);
                        if (year === null || Number.isInteger(year)) {
                          void run(() => onUpdate({ defaultYear: year }), setBookError);
                        }
                      }}
                    />
                  </Field>
                  {readOnly && (
                    <p className="settings-note">
                      The default year is saved in the book, so it can&apos;t change while the book
                      is read-only.
                    </p>
                  )}
                  {bookError !== null && (
                    <InlineAlert tone="error" onDismiss={() => setBookError(null)}>
                      {bookError}
                    </InlineAlert>
                  )}
                </div>
              </Card>
            </section>
          </TabPanel>

          <TabPanel idPrefix={TABS_PREFIX} id="ai" selected={tab === "ai"} keepMounted>
            <section
              id="settings-ai"
              className="settings-section"
              tabIndex={-1}
              aria-label="AI assistant"
            >
              <AiSettingsSection />
            </section>
          </TabPanel>

          <TabPanel idPrefix={TABS_PREFIX} id="gnucash" selected={tab === "gnucash"}>
            <section
              id="settings-gnucash"
              className="settings-section"
              tabIndex={-1}
              aria-label="GnuCash"
            >
              {repos !== undefined ? (
                <GnuCashSetupSection repos={repos} />
              ) : (
                <InlineAlert tone="info">GnuCash setup needs an open book.</InlineAlert>
              )}
            </section>
          </TabPanel>

          <TabPanel
            idPrefix={TABS_PREFIX}
            id="settings-modules"
            selected={tab === "settings-modules"}
            keepMounted
          >
            <section
              id="settings-modules"
              className="settings-section"
              tabIndex={-1}
              aria-label="Modules"
            >
              <ModulesSection
                repos={repos}
                readOnly={readOnly}
                onModuleChanged={() => {
                  refreshInstalled();
                  onModuleChanged?.();
                }}
              />
            </section>
          </TabPanel>

          <TabPanel idPrefix={TABS_PREFIX} id="security" selected={tab === "security"}>
            <section
              id="settings-security"
              className="settings-section"
              tabIndex={-1}
              aria-label="Security"
            >
              {bookOpenPath !== null ? (
                <SecuritySettingsSection
                  path={bookOpenPath}
                  shared={isShared}
                  readOnly={readOnly}
                  idleMinutes={settings.idleLockMinutes ?? 15}
                  onIdleMinutesChange={(minutes) => onUpdate({ idleLockMinutes: minutes })}
                />
              ) : (
                <InlineAlert tone="info">Security needs an open book.</InlineAlert>
              )}
            </section>
          </TabPanel>

          {moduleSections.map((section) => (
            <TabPanel
              key={section.id}
              idPrefix={TABS_PREFIX}
              id={section.id}
              selected={tab === section.id}
              keepMounted
            >
              <section
                id={section.id}
                className="settings-section"
                tabIndex={-1}
                aria-label={section.label}
              >
                <ModuleSlot modules={BUILT_IN_MODULES} slot={section}>
                  <section.component
                    repos={repos}
                    onOpenPage={onOpenPage}
                    onModuleChanged={onModuleChanged}
                  />
                </ModuleSlot>
              </section>
            </TabPanel>
          ))}
        </div>
      </div>

      <Dialog
        open={switchTarget !== null}
        title={switchTarget?.mode === "shared" ? "Open a shared book" : "Switch to a local book"}
        onClose={() => {
          if (!switchBusy) setSwitchTarget(null);
        }}
        footer={
          <>
            <Button disabled={switchBusy} onClick={() => setSwitchTarget(null)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={switchBusy || appBusy}
              onClick={() => void handleSwitchConfirm()}
            >
              {switchBusy ? "Switching…" : "Confirm"}
            </Button>
          </>
        }
      >
        {switchTarget !== null && (
          <p>
            {switchTarget.mode === "shared"
              ? "Open the shared book at "
              : "Switch to the local book at "}
            <code>{switchTarget.path}</code>? The current book will be closed.
          </p>
        )}
      </Dialog>

      <Dialog
        open={restoreTarget !== null}
        title="Restore backup"
        onClose={handleRestoreCancel}
        footer={
          <>
            <Button disabled={restoreBusy} onClick={handleRestoreCancel}>
              Cancel
            </Button>
            <Button
              variant="danger"
              disabled={restoreBusy || readOnly}
              onClick={() => void handleRestoreConfirm()}
            >
              {restoreBusy ? "Restoring…" : "Confirm restore"}
            </Button>
          </>
        }
      >
        {restoreTarget !== null && (
          <div className="settings-stack">
            <p>
              Restore <code>{restoreTarget.fileName}</code>? The current book will be replaced after
              a safety backup is taken first.
            </p>
            {readOnly && (
              <p className="settings-note">
                You can&apos;t restore a backup while the book is read-only.
              </p>
            )}
            {restoreError !== null && (
              <InlineAlert tone="error" onDismiss={() => setRestoreError(null)}>
                {restoreError}
              </InlineAlert>
            )}
          </div>
        )}
      </Dialog>
    </section>
  );
}
