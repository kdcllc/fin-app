/**
 * App shell: first-run book-location flow, then sidebar navigation between
 * pages. Routing is a minimal hand-rolled page state — no router dependency.
 * Data access goes through the core public entry only (via `openBook`).
 */
import {
  Component,
  useCallback,
  useEffect,
  useLayoutEffect,
  useReducer,
  useMemo,
  useRef,
  useState,
  type ErrorInfo,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { type Database, type LedgerAccount, type Repositories } from "./core";
import { openBook } from "./book";
import { isBookLockedError, onLocked, setIdleMinutes } from "./book-security";
import { runScheduledBackupIfDue } from "./backup";
import { checkForUpdate } from "./updater";
import { FirstRun } from "./FirstRun";
import { StatementHostContext } from "./pages/import-hub/statement-host-context";
import { ImportHubPage } from "./pages/import-hub/ImportHubPage";
import { ExportPage } from "./pages/ExportPage";
import { HelpPage } from "./pages/HelpPage";
import { SettingsPage } from "./pages/SettingsPage";
import { EntityManagementPage } from "./pages/EntityManagementPage";
import { PaymentsPage } from "./pages/PaymentsPage";
import { BillsGridPage } from "./pages/BillsGridPage";
import { DashboardPage } from "./pages/DashboardPage";
import { ReportsPage } from "./pages/ReportsPage";
import { ChatPage } from "./pages/ChatPage";
import { ProposalsPage } from "./pages/ProposalsPage";
import { AccountsPage } from "./pages/AccountsPage";
import { RegisterPage } from "./pages/RegisterPage";
import { SearchPage } from "./pages/SearchPage";
import { ReconcilePage } from "./pages/ReconcilePage";
import { startStatementArchiveRenames } from "./statement-archive-renames";
import {
  BookReadOnlyError,
  hasBookKeys,
  mergeBookSettings,
  saveBookSettings,
  splitSettingsPatch,
} from "./book-settings";
import { loadSettings, updateSettings, type AppSettings, type BookMode } from "./settings";
import { UnlockScreen } from "./pages/security/UnlockScreen";
import { ensureUnlocked, lockReasonText } from "./pages/security/security-flow";
import { useIdleActivity } from "./pages/security/use-idle-activity";
import { SharedBookGate } from "./SharedBookGate";
import { SharedStatusAlerts, SharedStatusPanel } from "./SharedStatusBar";
import { hasSharedAlerts, useSharedBookStatus } from "./shared-book-status";
import { BookReadOnlyContext } from "./book-access";
import { AccountChangesContext } from "./account-changes";
import {
  closeSharedBook,
  sharedBookStatus,
  type SharedBookStatus,
  type SharedOpenResult,
} from "./shared-book";
import {
  Button,
  ConfirmDialog,
  InlineAlert,
  Spinner,
  ToastRegion,
  tabId,
  tabPanelId,
} from "./components";
import { DEFAULT_UI_PREFERENCES, applyUiPreferences } from "./ui-preferences";
import { Sidebar } from "./shell/Sidebar";
import { TabStrip } from "./shell/TabStrip";
import { CommandPalette } from "./shell/CommandPalette";
import { useShortcuts } from "./shell/use-shortcuts";
import { isCorePageId, resolvePageId, type CorePageId, type PageId } from "./shell/pages";
import { BUILT_IN_MODULES } from "./modules/built-in";
import { findModulePage } from "./modules/registry";
import { notifyModulesChanged, useInstalledModules } from "./modules/use-installed-modules";
import type { OpenPage, PageParams } from "./modules/types";
import type { TabAction } from "./shell/tab-model";
import {
  PINNED_TAB_ID,
  TAB_ID_PREFIX,
  accountLabel,
  initialTabState,
  reconcileTabId,
  tabReducer,
} from "./shell/tab-model";
import "./App.css";

type Phase =
  | { kind: "loading" }
  | { kind: "first-run"; lastSharedPath: string | null }
  | { kind: "shared-gate"; sharedPath: string }
  | { kind: "error"; message: string }
  | {
      /** An encrypted book needs unlocking; `resume` continues the open sequence afterwards. */
      kind: "unlock";
      path: string;
      reason: string | null;
      resume: () => Promise<void>;
      /** After a shared-book open: offer to give the book up and choose another. */
      offerChoose: boolean;
    }
  | {
      kind: "ready";
      /** The book file that is open (the working copy in shared mode). */
      openPath: string;
      /** Page to return to after an unlock; undefined opens the Dashboard. */
      resumePageId?: PageId;
      settings: AppSettings;
      db: Database;
      repos: Repositories;
      sharedStatus: SharedBookStatus | null;
      /** Why a local book opened read-only (a newer fin-app saved it); null when writable. */
      localReadOnlyReason: string | null;
    };

type CloseState = { kind: "saving" } | { kind: "failed"; message: string };

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** The part of the settings that lives in the book. */
function bookPart(settings: AppSettings) {
  return {
    defaultYear: settings.defaultYear,
    backups: settings.backups,
    ui: settings.ui ?? DEFAULT_UI_PREFERENCES,
  };
}

/**
 * This computer's settings with the open book's year, backups and appearance laid over them (and
 * the theme remembered locally for screens shown before a book is open). Never throws.
 */
function openedSettings(
  local: AppSettings,
  repos: Repositories,
  readOnly: boolean,
): Promise<AppSettings> {
  return mergeBookSettings(local, repos, {
    readOnly,
    cacheUi: (ui) => updateSettings({ ui }),
  });
}

let scheduledBackupSessionStarted = false;
let updateCheckSessionStarted = false;

function triggerScheduledBackupOnce(
  settings: AppSettings,
  repos: Repositories,
  callbacks: {
    onFailure: (message: string) => void;
    onSettingsRefresh: (settings: AppSettings) => void;
  },
): void {
  if (scheduledBackupSessionStarted) {
    return;
  }
  scheduledBackupSessionStarted = true;
  // The last backup time goes to the book, so every computer sharing it sees one value.
  const recordBackup = async (backups: AppSettings["backups"]) => {
    if (!(await saveBookSettings(repos, { backups }, { readOnly: false }))) {
      await updateSettings({ backups });
    }
  };
  void runScheduledBackupIfDue(settings, { recordBackup }).then(async (outcome) => {
    if (outcome.status === "failed") {
      callbacks.onFailure(outcome.error);
      return;
    }
    if (outcome.status === "ran") {
      callbacks.onSettingsRefresh(await openedSettings(await loadSettings(), repos, false));
    }
  });
}

/** A book switch gives the next book its own scheduled-backup check, as on a cold start. */
function resetSessionTriggers(): void {
  scheduledBackupSessionStarted = false;
}

function triggerUpdateCheckOnce(onAvailable: (version: string) => void): void {
  if (updateCheckSessionStarted) {
    return;
  }
  updateCheckSessionStarted = true;
  void checkForUpdate()
    .then((result) => {
      if (result.status === "available") {
        onAvailable(result.version);
        return;
      }
      if (result.status === "error") {
        console.warn("Update check failed:", result.message);
      }
    })
    .catch((error: unknown) => {
      console.warn("Update check failed:", error instanceof Error ? error.message : String(error));
    });
}

/** Checked once right after a local book opens; a failed or empty status means writable (Rust still enforces read-only). */
async function readLocalReadOnlyReason(): Promise<string | null> {
  try {
    const status = await sharedBookStatus();
    if (status?.mode !== "local") return null;
    return status.readOnlyReason ?? null;
  } catch {
    return null;
  }
}

/** Fire-and-forget statement-archive rename pass; a notice appears only when files were renamed. */
function startArchiveRenames(
  repos: Repositories,
  readOnly: boolean,
  isLive: () => boolean,
  onNotice: (message: string) => void,
): void {
  startStatementArchiveRenames(repos, {
    readOnly,
    isLive,
    onSummary: (summary) => {
      if (summary.renamed > 0) {
        onNotice(
          `Renamed ${summary.renamed} statement ${summary.renamed === 1 ? "file" : "files"}`,
        );
      }
    },
  });
}

function App() {
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });
  const [backupNotice, setBackupNotice] = useState<string | null>(null);
  const [updateNotice, setUpdateNotice] = useState<string | null>(null);
  const [archiveNotice, setArchiveNotice] = useState<string | null>(null);
  const [appBusy, setAppBusy] = useState(false);
  const [bookMode, setBookMode] = useState<BookMode>("local");
  const [closeState, setCloseState] = useState<CloseState | null>(null);
  const settingsRef = useRef<AppSettings | null>(null);
  const closingRef = useRef(false);
  const closeCardRef = useRef<HTMLDivElement | null>(null);
  const sessionGen = useRef(0);
  /** The open book, for routing settings changes into it. */
  const bookRef = useRef<{ repos: Repositories; readOnly: boolean } | null>(null);
  const phaseRef = useRef<Phase>(phase);
  /** Pinned page currently shown, kept so a lock returns to it. */
  const lastPageRef = useRef<PageId | undefined>(undefined);
  const resumePageRef = useRef<PageId | undefined>(undefined);
  const openPathRef = useRef<string | null>(null);

  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);
  useIdleActivity(phase.kind === "ready");

  const handlePageChange = useCallback((pageId: PageId) => {
    lastPageRef.current = pageId;
  }, []);

  /** The page to return to once, after an unlock. */
  const takeResumePage = useCallback((): PageId | undefined => {
    const page = resumePageRef.current;
    resumePageRef.current = undefined;
    return page;
  }, []);

  /**
   * Opens a book through the unlock check. `proceed` is the existing open sequence; a book that
   * needs unlocking (or that still reports "locked" when opened) shows the unlock screen, and
   * a successful unlock continues the same sequence.
   */
  const runOpen = useCallback(
    async (path: string, proceed: () => Promise<void>, offerChoose: boolean) => {
      const attempt = async (): Promise<void> => {
        try {
          await proceed();
        } catch (e) {
          if (!isBookLockedError(e)) throw e;
          setPhase({ kind: "unlock", path, reason: null, resume: attempt, offerChoose });
        }
      };
      if ((await ensureUnlocked(path)) === "needs-unlock") {
        setPhase({ kind: "unlock", path, reason: null, resume: attempt, offerChoose });
        return;
      }
      await attempt();
    },
    [],
  );

  /**
   * Background work for a freshly opened book. Everything it starts is bound to that book's
   * `repos`, and its callbacks are ignored once a later book switch bumps `sessionGen`.
   */
  const startSession = useCallback(
    (settings: AppSettings, repos: Repositories, readOnly: boolean) => {
      const gen = sessionGen.current;
      const live = () => gen === sessionGen.current;
      bookRef.current = { repos, readOnly };
      if (!readOnly) {
        triggerScheduledBackupOnce(settings, repos, {
          onFailure: (message) => {
            if (live()) setBackupNotice(message);
          },
          onSettingsRefresh: (fresh) => {
            if (!live()) return;
            setPhase((current) =>
              current.kind === "ready" ? { ...current, settings: fresh } : current,
            );
          },
        });
      }
      triggerUpdateCheckOnce((version) => {
        setUpdateNotice(version);
      });
      startArchiveRenames(repos, readOnly, live, (message) => {
        if (live()) setArchiveNotice(message);
      });
    },
    [],
  );

  const handleBusyChange = useCallback((busy: boolean) => {
    setAppBusy(busy);
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const settings = await loadSettings();
      settingsRef.current = settings;
      if (!cancelled) {
        applyUiPreferences(settings.ui ?? DEFAULT_UI_PREFERENCES);
        setBookMode(settings.bookMode);
      }
      if (settings.bookPath === null) {
        if (!cancelled) setPhase({ kind: "first-run", lastSharedPath: settings.lastSharedPath });
        return;
      }
      void setIdleMinutes(settings.idleLockMinutes ?? 15).catch(() => {});
      if (settings.bookMode === "shared") {
        if (!cancelled) setPhase({ kind: "shared-gate", sharedPath: settings.bookPath });
        return;
      }
      const bookPath = settings.bookPath;
      await runOpen(
        bookPath,
        async () => {
          const { db, repos } = await openBook(bookPath);
          const localReadOnlyReason = await readLocalReadOnlyReason();
          const merged = await openedSettings(settings, repos, localReadOnlyReason !== null);
          settingsRef.current = merged;
          if (!cancelled) {
            applyUiPreferences(merged.ui ?? DEFAULT_UI_PREFERENCES);
            openPathRef.current = bookPath;
            setPhase({
              kind: "ready",
              openPath: bookPath,
              resumePageId: takeResumePage(),
              settings: merged,
              db,
              repos,
              sharedStatus: null,
              localReadOnlyReason,
            });
            startSession(merged, repos, localReadOnlyReason !== null);
          }
        },
        false,
      );
    })().catch((e: unknown) => {
      if (!cancelled) {
        setPhase({ kind: "error", message: e instanceof Error ? e.message : String(e) });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [startSession, runOpen, takeResumePage]);

  // The backend locks the book (idle, screen lock, sleep or Lock now): drop the open book, keep
  // the page, and show the unlock screen; unlocking reopens the same book.
  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    onLocked((event) => {
      const current = phaseRef.current;
      const path = openPathRef.current;
      if (current.kind !== "ready" || path === null) return;
      sessionGen.current += 1;
      bookRef.current = null;
      resumePageRef.current = lastPageRef.current;
      const minutes = settingsRef.current?.idleLockMinutes ?? 15;
      const reopen = async () => {
        const { db, repos } = await openBook(path);
        let sharedStatus = current.sharedStatus;
        let localReadOnlyReason: string | null = null;
        if (sharedStatus?.mode === "shared") {
          try {
            const fresh = await sharedBookStatus();
            if (fresh?.mode === "shared") sharedStatus = fresh;
          } catch {
            // Keep the status from before the lock.
          }
        } else {
          localReadOnlyReason = await readLocalReadOnlyReason();
        }
        const readOnly =
          sharedStatus?.mode === "shared"
            ? sharedStatus.state === "read_only"
            : localReadOnlyReason !== null;
        const merged = await openedSettings(
          settingsRef.current ?? current.settings,
          repos,
          readOnly,
        );
        settingsRef.current = merged;
        setPhase({
          kind: "ready",
          openPath: path,
          resumePageId: takeResumePage(),
          settings: merged,
          db,
          repos,
          sharedStatus,
          localReadOnlyReason,
        });
        startSession(merged, repos, readOnly);
      };
      setPhase({
        kind: "unlock",
        path,
        reason: lockReasonText(event.reason, minutes),
        resume: () => runOpen(path, reopen, false),
        offerChoose: false,
      });
    })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [runOpen, startSession, takeResumePage]);

  async function handleFirstRunChoice(bookPath: string) {
    const settings = await updateSettings({ bookPath, bookMode: "local" });
    settingsRef.current = settings;
    setBookMode(settings.bookMode);
    await runOpen(
      bookPath,
      async () => {
        const { db, repos } = await openBook(bookPath);
        const localReadOnlyReason = await readLocalReadOnlyReason();
        const merged = await openedSettings(settings, repos, localReadOnlyReason !== null);
        settingsRef.current = merged;
        applyUiPreferences(merged.ui ?? DEFAULT_UI_PREFERENCES);
        openPathRef.current = bookPath;
        setPhase({
          kind: "ready",
          openPath: bookPath,
          settings: merged,
          db,
          repos,
          sharedStatus: null,
          localReadOnlyReason,
        });
        startSession(merged, repos, localReadOnlyReason !== null);
      },
      false,
    );
  }

  async function handleChooseShared(sharedBookPath: string) {
    const settings = await updateSettings({ bookPath: sharedBookPath, bookMode: "shared" });
    settingsRef.current = settings;
    setBookMode("shared");
    setPhase({ kind: "shared-gate", sharedPath: sharedBookPath });
  }

  // Stable (no changing deps): the gate's mount effect captures the first render's handler.
  const handleSharedOpened = useCallback(
    async (result: SharedOpenResult) => {
      await runOpen(
        result.localPath,
        async () => {
          const { db, repos } = await openBook(result.localPath);
          const settings = settingsRef.current;
          if (settings === null) return;
          // A keyed open may have deferred the read-only check: use the status as it is now.
          let status = result.status;
          try {
            const fresh = await sharedBookStatus();
            if (fresh?.mode === "shared") status = fresh;
          } catch {
            // Keep the status the gate returned.
          }
          const readOnly = status.state === "read_only";
          const merged = await openedSettings(settings, repos, readOnly);
          settingsRef.current = merged;
          applyUiPreferences(merged.ui ?? DEFAULT_UI_PREFERENCES);
          openPathRef.current = result.localPath;
          setPhase({
            kind: "ready",
            openPath: result.localPath,
            settings: merged,
            db,
            repos,
            sharedStatus: status,
            localReadOnlyReason: null,
          });
          // A read-only shared session must not back up or move files.
          startSession(merged, repos, readOnly);
        },
        true,
      );
    },
    [startSession, runOpen],
  );

  const handleChooseAnotherBook = useCallback(() => {
    void updateSettings({ bookPath: null, bookMode: "local" }).then((settings) => {
      settingsRef.current = settings;
      setBookMode("local");
      setPhase({ kind: "first-run", lastSharedPath: settings.lastSharedPath });
    });
  }, []);

  /** From the unlock screen of a shared book: release the share lock and go back to choosing. */
  const handleLeaveSharedBook = useCallback(async () => {
    try {
      await closeSharedBook();
    } catch {
      // The lock expires on its own; the chooser still opens.
    }
    handleChooseAnotherBook();
  }, [handleChooseAnotherBook]);

  function handleUnlocked(resume: () => Promise<void>) {
    setPhase({ kind: "loading" });
    resume().catch((e: unknown) => {
      setPhase({ kind: "error", message: e instanceof Error ? e.message : String(e) });
    });
  }

  /**
   * Switch books in place (Settings). The caller has already closed a shared book. Stops
   * everything bound to the old book (page effects unmount via the loading phase, background
   * callbacks are ignored through `sessionGen`) and reuses the first-run open paths.
   */
  async function handleSwitchBook(target: { path: string; mode: BookMode }) {
    sessionGen.current += 1;
    lastPageRef.current = undefined;
    resumePageRef.current = undefined;
    resetSessionTriggers();
    setBackupNotice(null);
    setArchiveNotice(null);
    setPhase({ kind: "loading" });
    try {
      if (target.mode === "shared") {
        await handleChooseShared(target.path);
      } else {
        await handleFirstRunChoice(target.path);
      }
    } catch (e) {
      setPhase({ kind: "error", message: e instanceof Error ? e.message : String(e) });
    }
  }

  const attemptClose = useCallback(async (showOverlay: boolean) => {
    if (showOverlay) setCloseState({ kind: "saving" });
    try {
      await closeSharedBook();
      await getCurrentWindow().destroy();
    } catch (e) {
      closingRef.current = false;
      setCloseState({ kind: "failed", message: errorText(e) });
    }
  }, []);

  // Registered once per shared-mode lifetime, from startup (gate phase included).
  useEffect(() => {
    if (bookMode !== "shared") return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void getCurrentWindow()
      .onCloseRequested(async (event) => {
        // A second request while a close is running is ignored (but must not close the window).
        if (closingRef.current) {
          event.preventDefault();
          return;
        }
        closingRef.current = true;
        let status: SharedBookStatus | null = null;
        try {
          status = await sharedBookStatus();
        } catch {
          // Unknown session state: treat as shared so the failure overlay offers Quit anyway.
        }
        if (status?.mode === "local") {
          closingRef.current = false;
          await getCurrentWindow().destroy();
          return;
        }
        event.preventDefault();
        await attemptClose(status?.state !== "read_only");
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [bookMode, attemptClose]);

  async function handleSettingsUpdate(patch: Partial<AppSettings>) {
    const current = settingsRef.current;
    const previousUi = current?.ui ?? DEFAULT_UI_PREFERENCES;
    let settings: AppSettings;
    const book = bookRef.current;
    if (!hasBookKeys(patch) || current === null) {
      const local = await updateSettings(patch);
      settings = current === null ? local : { ...local, ...bookPart(current) };
    } else {
      // Year, backups and appearance live in the book; the rest stays on this computer.
      const { book: bookPatch, local: localPatch } = splitSettingsPatch(patch);
      const stored =
        book !== null &&
        (await saveBookSettings(book.repos, bookPatch, { readOnly: book.readOnly }));
      if (stored) {
        // Only the theme is remembered locally (for screens shown before a book is open).
        const local = await updateSettings(
          bookPatch.ui !== undefined ? { ...localPatch, ui: bookPatch.ui } : localPatch,
        );
        settings = { ...local, ...bookPart(current), ...bookPatch };
      } else {
        const local = await updateSettings(patch);
        settings = { ...local, ...bookPart(current), ...bookPatch };
      }
    }
    settingsRef.current = settings;
    const nextUi = settings.ui ?? DEFAULT_UI_PREFERENCES;
    if (nextUi.theme !== previousUi.theme || nextUi.density !== previousUi.density) {
      applyUiPreferences(nextUi);
    }
    setBookMode(settings.bookMode);
    setPhase((current) => (current.kind === "ready" ? { ...current, settings } : current));
  }

  function handleRetryClose() {
    if (closingRef.current) return;
    closingRef.current = true;
    void attemptClose(true);
  }

  // Move focus into the close alertdialog when it opens or changes state: the card while saving,
  // the Retry button once it failed. Remember where focus was so Cancel can hand it back.
  const closeKind = closeState?.kind ?? null;
  const closeReturnFocusRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (closeKind === null) {
      const back = closeReturnFocusRef.current;
      closeReturnFocusRef.current = null;
      if (back === null) return;
      const target = back.isConnected ? back : document.getElementById("main-content");
      target?.focus();
      return;
    }
    const card = closeCardRef.current;
    if (card === null) return;
    const active = document.activeElement;
    if (
      closeReturnFocusRef.current === null &&
      active instanceof HTMLElement &&
      active !== document.body &&
      !card.contains(active)
    ) {
      closeReturnFocusRef.current = active;
    } else if (closeReturnFocusRef.current === null) {
      closeReturnFocusRef.current = document.getElementById("main-content");
    }
    if (closeKind === "failed") card.querySelector("button")?.focus();
    else card.focus();
  }, [closeKind]);

  /** Keep Tab / Shift+Tab inside the modal close dialog. */
  function trapCloseFocus(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Tab") return;
    const card = closeCardRef.current;
    if (card === null) return;
    const focusable = Array.from(card.querySelectorAll<HTMLElement>("button:not(:disabled)"));
    event.preventDefault();
    if (focusable.length === 0) {
      card.focus();
      return;
    }
    const index = focusable.indexOf(document.activeElement as HTMLElement);
    const next = event.shiftKey
      ? index <= 0
        ? focusable.length - 1
        : index - 1
      : index === -1 || index === focusable.length - 1
        ? 0
        : index + 1;
    focusable[next].focus();
  }

  const overlay =
    closeState === null ? null : (
      <div
        className="close-overlay"
        role="alertdialog"
        aria-modal="true"
        aria-label="Closing the shared book"
        onKeyDown={trapCloseFocus}
      >
        <div className="close-overlay-card" ref={closeCardRef} tabIndex={-1}>
          {closeState.kind === "saving" ? (
            <p>Saving to the shared folder…</p>
          ) : (
            <>
              <p className="error">{closeState.message}</p>
              <p>
                Your changes stay on this computer and will be offered next time. The shared book
                stays locked until then or for 10 minutes.
              </p>
              <div className="first-run-actions">
                <Button variant="primary" onClick={handleRetryClose}>
                  Retry
                </Button>
                <Button onClick={() => void getCurrentWindow().destroy()}>Quit anyway</Button>
                <Button onClick={() => setCloseState(null)}>Cancel</Button>
              </div>
            </>
          )}
        </div>
      </div>
    );

  if (phase.kind === "loading") {
    return (
      <main className="centered muted shell-loading">
        <Spinner label="Opening your book…" />
        <span aria-hidden="true">Opening your book…</span>
      </main>
    );
  }
  if (phase.kind === "first-run") {
    return (
      <FirstRun
        onChoose={handleFirstRunChoice}
        onChooseShared={handleChooseShared}
        lastSharedPath={phase.lastSharedPath}
      />
    );
  }
  if (phase.kind === "shared-gate") {
    return (
      <>
        <SharedBookGate
          sharedPath={phase.sharedPath}
          onOpened={handleSharedOpened}
          onChooseAnotherBook={handleChooseAnotherBook}
        />
        {overlay}
      </>
    );
  }
  if (phase.kind === "unlock") {
    return (
      <UnlockScreen
        key={`${phase.path}:${phase.reason ?? ""}`}
        path={phase.path}
        reason={phase.reason}
        onUnlocked={() => handleUnlocked(phase.resume)}
        onChooseAnotherBook={phase.offerChoose ? () => void handleLeaveSharedBook() : undefined}
      />
    );
  }
  if (phase.kind === "error") {
    return (
      <main className="centered">
        <InlineAlert tone="error">Could not open the book: {phase.message}</InlineAlert>
      </main>
    );
  }

  return (
    <>
      <ReadyShell
        repos={phase.repos}
        db={phase.db}
        openPath={phase.openPath}
        initialPageId={phase.resumePageId}
        onPageChange={handlePageChange}
        settings={phase.settings}
        sharedStatus={phase.sharedStatus}
        localReadOnlyReason={phase.localReadOnlyReason}
        bookMode={bookMode}
        appBusy={appBusy}
        onBusyChange={handleBusyChange}
        onSettingsUpdate={handleSettingsUpdate}
        onSwitchBook={handleSwitchBook}
        backupNotice={backupNotice}
        onDismissBackupNotice={() => setBackupNotice(null)}
        updateNotice={updateNotice}
        onDismissUpdateNotice={() => setUpdateNotice(null)}
        archiveNotice={archiveNotice}
        onDismissArchiveNotice={() => setArchiveNotice(null)}
      />
      {overlay}
    </>
  );
}

interface PinnedPageProps {
  pageId: PageId;
  repos: Repositories;
  db: Database;
  settings: AppSettings;
  /** The open book file (Settings → Security). */
  openPath?: string;
  appBusy: boolean;
  onBusyChange: (busy: boolean) => void;
  onSettingsUpdate: (patch: Partial<AppSettings>) => Promise<void>;
  onSwitchBook?: (target: { path: string; mode: BookMode }) => Promise<void>;
  /** The book was copied to the shared folder: it is read-only until the restart. */
  onBookMovedToShared?: () => void;
  onOpenRegister: (accountId: number) => void;
  /** Opens an account's register at one transaction (Search results). */
  onOpenRegisterAt?: (accountId: number, transactionId: number) => void;
  /** Each new value focuses the Search page's search box. */
  searchFocusRequest?: number;
  onReconcile: (accountId: number) => void;
  onOpenProposals: (changeSetId: number) => void;
  focusChangeSetId: number | null;
  /** Navigate to another page (module pages and the Dashboard). */
  onOpenPage?: OpenPage;
  /** Params the page was opened with; null when none. */
  params?: PageParams | null;
  /** Re-check which modules are installed (module settings pages). */
  onModuleChanged?: () => void;
  /** True when this page is the one visible in the pinned tab (keep-alive pages stay mounted hidden). */
  active?: boolean;
}

/** Pages that stay mounted (hidden) in the pinned tab once visited, so wizard state survives navigation. */
const KEEP_ALIVE_PAGES: ReadonlySet<string> = new Set<string>(["import", "ask"]);

function CorePinnedPage({
  pageId,
  repos,
  db,
  settings,
  openPath,
  appBusy,
  onBusyChange,
  onSettingsUpdate,
  onSwitchBook,
  onBookMovedToShared,
  onOpenRegister,
  onOpenRegisterAt = () => {},
  searchFocusRequest,
  onReconcile,
  onOpenProposals,
  focusChangeSetId,
  onOpenPage = () => {},
  params = null,
  onModuleChanged,
  active = true,
}: PinnedPageProps & { pageId: CorePageId }) {
  switch (pageId) {
    case "settings":
      return (
        <SettingsPage
          settings={settings}
          onUpdate={onSettingsUpdate}
          onSwitchBook={onSwitchBook}
          onBookMovedToShared={onBookMovedToShared}
          appBusy={appBusy}
          onBusyChange={onBusyChange}
          repos={repos}
          bookOpenPath={openPath ?? null}
          onOpenPage={onOpenPage}
          onModuleChanged={onModuleChanged}
          params={params}
        />
      );
    case "help":
      return <HelpPage repos={repos} params={params} onOpenPage={onOpenPage} />;
    case "dashboard":
      return (
        <DashboardPage
          repos={repos}
          initialYear={settings.defaultYear ?? undefined}
          onOpenPage={onOpenPage}
        />
      );
    case "accounts":
      return (
        <AccountsPage
          repos={repos}
          onOpenRegister={onOpenRegister}
          onReconcile={onReconcile}
          onImportStatement={(accountId) => onOpenPage("import", { statementAccountId: accountId })}
        />
      );
    case "entities":
      return <EntityManagementPage repos={repos} onOpenPage={onOpenPage} />;
    case "payments":
      return <PaymentsPage repos={repos} onOpenPage={onOpenPage} params={params} />;
    case "search":
      return (
        <SearchPage
          repos={repos}
          onOpenRegister={onOpenRegisterAt}
          focusRequest={searchFocusRequest}
        />
      );
    case "bills":
      return <BillsGridPage repos={repos} params={params} />;
    case "import":
      return (
        <ImportHubPage
          db={db}
          repos={repos}
          onBusyChange={onBusyChange}
          onReconcile={onReconcile}
          onOpenPage={onOpenPage}
          active={active}
          params={params}
        />
      );
    case "export":
      return <ExportPage repos={repos} />;
    case "reports":
      return <ReportsPage repos={repos} />;
    case "ask":
      return (
        <ChatPage
          repos={repos}
          onOpenProposals={onOpenProposals}
          active={active}
          onOpenPage={onOpenPage}
        />
      );
    case "proposals":
      return <ProposalsPage repos={repos} focusChangeSetId={focusChangeSetId} />;
  }
}

/** Keeps a module page that throws from taking down the app shell; "Try again" re-renders it. */
class ModulePageBoundary extends Component<
  { pageId: string; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(
      `Module page "${this.props.pageId}" failed to render`,
      error,
      info.componentStack,
    );
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <InlineAlert tone="error">
        <p>This page failed to display. The rest of the app still works.</p>
        <Button onClick={() => this.setState({ failed: false })}>Try again</Button>
      </InlineAlert>
    );
  }
}

function PinnedPage(props: PinnedPageProps) {
  const { pageId, repos, onOpenPage = () => {}, params = null, onModuleChanged = () => {} } = props;
  if (isCorePageId(pageId)) return <CorePinnedPage {...props} pageId={pageId} />;
  const modulePage = findModulePage(BUILT_IN_MODULES, pageId);
  if (modulePage === null) return <CorePinnedPage {...props} pageId="dashboard" />;
  const Page = modulePage.component;
  return (
    <ModulePageBoundary key={pageId} pageId={pageId}>
      <Page
        repos={repos}
        onOpenPage={onOpenPage}
        params={params}
        onModuleChanged={onModuleChanged}
      />
    </ModulePageBoundary>
  );
}

/** A core page, a page of a module without an install block, or a page of an installed module. */
function pageUsable(pageId: string, installedIds: ReadonlySet<string>): boolean {
  const owner = BUILT_IN_MODULES.find((m) => m.pages.some((p) => p.id === pageId));
  return owner === undefined || owner.install === undefined || installedIds.has(owner.id);
}

interface ModuleTabPageProps {
  pageId: PageId;
  repos: Repositories;
  params: PageParams | null;
  onOpenPage: OpenPage;
  onModuleChanged: () => void;
  onCloseTab: () => void;
}

/** A module page in its own closable tab; nothing when the page's module is gone. */
function ModuleTabPage({
  pageId,
  repos,
  params,
  onOpenPage,
  onModuleChanged,
  onCloseTab,
}: ModuleTabPageProps) {
  const modulePage = findModulePage(BUILT_IN_MODULES, pageId);
  if (modulePage === null) return null;
  const Page = modulePage.component;
  return (
    <ModulePageBoundary pageId={pageId}>
      <Page
        repos={repos}
        onOpenPage={onOpenPage}
        params={params}
        onModuleChanged={onModuleChanged}
        onCloseTab={onCloseTab}
      />
    </ModulePageBoundary>
  );
}

const bookEpochs = new WeakMap<object, number>();
let nextBookEpoch = 1;
/** A number that is the same for one book's repositories and differs for another's. */
function bookEpoch(repos: object): number {
  let epoch = bookEpochs.get(repos);
  if (epoch === undefined) {
    epoch = nextBookEpoch;
    nextBookEpoch += 1;
    bookEpochs.set(repos, epoch);
  }
  return epoch;
}

/** Renders the pinned page; keep-alive pages stay mounted (hidden) after first visit. Visited set resets when the book (repos) changes. */
export function KeepAlivePinnedPages(props: PinnedPageProps) {
  const { pageId, repos } = props;
  const [state, setState] = useState<{ repos: Repositories; visited: PageId[] }>({
    repos,
    visited: [],
  });
  let visited = state.repos === repos ? state.visited : [];
  if (KEEP_ALIVE_PAGES.has(pageId) && !visited.includes(pageId)) {
    visited = [...visited, pageId];
  }
  if (visited !== state.visited || state.repos !== repos) {
    setState({ repos, visited });
  }
  return (
    <>
      {visited.map((id) => (
        <div key={`keep-alive:${bookEpoch(repos)}:${id}`} data-keep-alive="" hidden={id !== pageId}>
          <PinnedPage {...props} pageId={id} active={id === pageId} />
        </div>
      ))}
      {KEEP_ALIVE_PAGES.has(pageId) ? null : <PinnedPage key={pageId} {...props} />}
    </>
  );
}

interface ReadyShellProps {
  repos: Repositories;
  db: Database;
  openPath: string;
  /** Page to start on (after an unlock); the Dashboard when absent. */
  initialPageId?: PageId;
  /** Called with the pinned page each time it changes. */
  onPageChange: (pageId: PageId) => void;
  settings: AppSettings;
  sharedStatus: SharedBookStatus | null;
  localReadOnlyReason: string | null;
  bookMode: BookMode;
  appBusy: boolean;
  onBusyChange: (busy: boolean) => void;
  onSettingsUpdate: (patch: Partial<AppSettings>) => Promise<void>;
  onSwitchBook: (target: { path: string; mode: BookMode }) => Promise<void>;
  backupNotice: string | null;
  onDismissBackupNotice: () => void;
  updateNotice: string | null;
  onDismissUpdateNotice: () => void;
  archiveNotice: string | null;
  onDismissArchiveNotice: () => void;
}

/** The ready-phase shell: sidebar, banners, tab strip and the tab panels. Tab state is session-only. */
function ReadyShell({
  repos,
  db,
  openPath,
  initialPageId,
  onPageChange,
  settings,
  sharedStatus,
  localReadOnlyReason,
  bookMode,
  appBusy,
  onBusyChange,
  onSettingsUpdate,
  onSwitchBook,
  backupNotice,
  onDismissBackupNotice,
  updateNotice,
  onDismissUpdateNotice,
  archiveNotice,
  onDismissArchiveNotice,
}: ReadyShellProps) {
  const [tabState, dispatch] = useReducer(tabReducer, undefined, () =>
    initialTabState(initialPageId),
  );
  const [collapsed, setCollapsed] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [accounts, setAccounts] = useState<Map<number, LedgerAccount>>(new Map());

  const [accountVersion, setAccountVersion] = useState(0);
  const accountChanges = useMemo(
    () => ({ version: accountVersion, notify: () => setAccountVersion((n) => n + 1) }),
    [accountVersion],
  );
  const labelsVersion = useRef(0);

  const missingAccount = tabState.tabs.some(
    (t) => t.accountId !== undefined && !accounts.has(t.accountId),
  );
  useEffect(() => {
    if (!missingAccount && labelsVersion.current === accountVersion) return;
    let cancelled = false;
    void (async () => {
      try {
        const list = await repos.ledger.listAccounts();
        if (!cancelled) setAccounts(new Map(list.map((a) => [a.id, a])));
      } catch {
        // Tab labels keep what they show (or fall back to "Account <id>").
      } finally {
        if (!cancelled) labelsVersion.current = accountVersion;
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [missingAccount, repos, tabState.tabs, accountVersion]);

  const openPalette = useCallback(() => setPaletteOpen(true), []);
  const closePalette = useCallback(() => setPaletteOpen(false), []);

  // Register and Reconcile tabs with unsaved entry, by tab id; every close path goes through requestClose.
  const activeId = tabState.activeId;
  const dirtyTabsRef = useRef(new Set<string>());
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const [pendingClose, setPendingClose] = useState<string | null>(null);

  const requestClose = useCallback((id: string) => {
    if (dirtyTabsRef.current.has(id)) {
      returnFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setPendingClose(id);
      return;
    }
    dispatch({ type: "close", id });
  }, []);
  const guardedDispatch = useCallback(
    (action: TabAction) => {
      if (action.type === "closeActive") requestClose(activeId);
      else dispatch(action);
    },
    [requestClose, activeId],
  );
  const handleDirtyChange = useCallback((id: string, dirty: boolean) => {
    if (dirty) dirtyTabsRef.current.add(id);
    else dirtyTabsRef.current.delete(id);
  }, []);
  const confirmDiscard = useCallback(() => {
    if (pendingClose !== null) {
      dirtyTabsRef.current.delete(pendingClose);
      dispatch({ type: "close", id: pendingClose });
    }
    setPendingClose(null);
  }, [pendingClose]);
  const cancelDiscard = useCallback(() => {
    setPendingClose(null);
    const target = returnFocusRef.current;
    returnFocusRef.current = null;
    if (target?.isConnected) target.focus();
  }, []);
  const pendingTab = tabState.tabs.find((t) => t.id === pendingClose);

  const handleOpenRegister = useCallback((accountId: number) => {
    dispatch({ type: "openRegister", accountId });
  }, []);
  const handleOpenRegisterAt = useCallback((accountId: number, transactionId: number) => {
    dispatch({ type: "openRegister", accountId, transactionId });
  }, []);
  const handleReconcile = useCallback((accountId: number) => {
    dispatch({ type: "openReconcile", accountId });
  }, []);
  const [focusChangeSetId, setFocusChangeSetId] = useState<number | null>(null);
  const [pageParams, setPageParams] = useState<PageParams | null>(null);
  const [liveSharedState, setLiveSharedState] = useState<SharedBookStatus["state"] | undefined>(
    undefined,
  );
  const handleSharedStatusChange = useCallback(
    (next: SharedBookStatus) => setLiveSharedState(next.state),
    [],
  );
  const shared = useSharedBookStatus(
    sharedStatus?.mode === "shared" ? sharedStatus : null,
    handleSharedStatusChange,
  );
  const sharedState = liveSharedState !== undefined ? liveSharedState : sharedStatus?.state;
  const bookReadOnly =
    localReadOnlyReason !== null || sharedState === "read_only" || sharedState === "lock_lost";
  // A read-only book (also one that became read-only after the open) refuses book-setting changes.
  const handleSettingsUpdate = useCallback(
    (patch: Partial<AppSettings>) =>
      bookReadOnly && hasBookKeys(patch)
        ? Promise.reject(new BookReadOnlyError())
        : onSettingsUpdate(patch),
    [bookReadOnly, onSettingsUpdate],
  );
  const { installedIds: installedModuleIds } = useInstalledModules(repos, undefined, bookReadOnly);
  // Every page that shows module contributions re-checks, not only the shell.
  const refreshModules = notifyModulesChanged;
  const installedRef = useRef(installedModuleIds);
  useLayoutEffect(() => {
    installedRef.current = installedModuleIds;
  }, [installedModuleIds]);
  const openPage = useCallback((requested: PageId, params?: PageParams) => {
    // A page of a module that is not installed opens the Dashboard instead.
    const pageId = pageUsable(requested, installedRef.current) ? requested : "dashboard";
    // "register" is a tab, not a page: open the account's register, at a transaction if given.
    if ((pageId as string) === "register" && typeof params?.accountId === "number") {
      const transactionId = params.transactionId;
      dispatch(
        typeof transactionId === "number"
          ? { type: "openRegister", accountId: params.accountId, transactionId }
          : { type: "openRegister", accountId: params.accountId },
      );
      return;
    }
    // A module page asked for its own tab (for example one invoice): one tab per key.
    const inTab = params?.openInTab as { key?: unknown; label?: unknown } | undefined;
    if (inTab !== undefined && typeof inTab.key === "string" && typeof inTab.label === "string") {
      const rest = Object.fromEntries(
        Object.entries(params ?? {}).filter(([name]) => name !== "openInTab"),
      );
      dispatch({
        type: "openPageTab",
        pageId: resolvePageId(pageId),
        key: inTab.key,
        label: inTab.label,
        params: rest,
      });
      return;
    }
    setPageParams(params ?? null);
    dispatch({ type: "selectPage", pageId: resolvePageId(pageId) });
  }, []);
  // A module that stops being installed takes its open pages with it: its tabs close and the
  // pinned page falls back to the Dashboard. The Bills and Receipts ids are always present once
  // the check has run, so an empty set means it has not run yet.
  useEffect(() => {
    if (installedModuleIds.size === 0) return;
    for (const tab of tabState.tabs) {
      if (tab.kind === "pageTab" && !pageUsable(tab.pageId ?? "dashboard", installedModuleIds)) {
        dispatch({ type: "close", id: tab.id });
      } else if (
        tab.kind === "page" &&
        !pageUsable(tab.pageId ?? "dashboard", installedModuleIds)
      ) {
        dispatch({ type: "selectPage", pageId: "dashboard" });
      }
    }
  }, [installedModuleIds, tabState.tabs]);
  const handleOpenProposals = useCallback((changeSetId: number) => {
    setFocusChangeSetId(changeSetId);
    dispatch({ type: "selectPage", pageId: "proposals" });
  }, []);
  const handleReconcileClose = useCallback((accountId: number) => {
    dispatch({ type: "close", id: reconcileTabId(accountId) });
    dispatch({ type: "openRegister", accountId });
  }, []);

  // Ctrl/Cmd+F: a register tab focuses its find box; anywhere else opens Search.
  // A register tab's counter stays undefined until its first Ctrl+F, because the register
  // also answers a number it receives on mount; a closed tab's counter is dropped.
  const [findRequests, setFindRequests] = useState<Readonly<Record<string, number>>>({});
  const [searchFocusRequest, setSearchFocusRequest] = useState(0);
  const staleFindIds = Object.keys(findRequests).filter(
    (id) => !tabState.tabs.some((t) => t.id === id),
  );
  if (staleFindIds.length > 0) {
    setFindRequests((prev) =>
      Object.fromEntries(Object.entries(prev).filter(([id]) => !staleFindIds.includes(id))),
    );
  }
  const handleFind = useCallback(() => {
    const active = tabState.tabs.find((t) => t.id === tabState.activeId);
    if (active?.kind === "register") {
      setFindRequests((prev) => ({ ...prev, [active.id]: (prev[active.id] ?? 0) + 1 }));
      return;
    }
    setSearchFocusRequest((n) => n + 1);
    openPage("search");
  }, [tabState, openPage]);

  useShortcuts({
    activeTabId: tabState.activeId,
    dispatch: guardedDispatch,
    onOpenPalette: openPalette,
    onFind: handleFind,
  });

  const focusMain = useCallback((event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    document.getElementById("main-content")?.focus();
  }, []);

  const pinned = tabState.tabs[0];
  const activePageId = tabState.activeId === PINNED_TAB_ID ? (pinned.pageId ?? "dashboard") : null;
  // The focus request belongs to one visit: once the pinned page is no longer Proposals it is
  // dropped, so opening Proposals from the menu later does not highlight the old set.
  if (focusChangeSetId !== null && pinned.pageId !== "proposals") setFocusChangeSetId(null);
  const pinnedPageId = pinned.pageId ?? "dashboard";
  useEffect(() => {
    onPageChange(pinnedPageId);
  }, [onPageChange, pinnedPageId]);

  return (
    <ToastRegion>
      <div className="app">
        <a className="skip-link" href="#main-content" onClick={focusMain}>
          Skip to main content
        </a>
        <Sidebar
          activePageId={activePageId}
          collapsed={collapsed}
          bookMode={bookMode}
          onSelectPage={(pageId) => openPage(pageId)}
          onToggleCollapsed={() => setCollapsed((c) => !c)}
          onOpenSearch={openPalette}
          installedModuleIds={installedModuleIds}
          footer={
            shared !== null ? <SharedStatusPanel shared={shared} collapsed={collapsed} /> : null
          }
        />
        <main className="shell-main" id="main-content" tabIndex={-1}>
          {((shared !== null && hasSharedAlerts(shared)) ||
            localReadOnlyReason !== null ||
            backupNotice !== null ||
            updateNotice !== null ||
            archiveNotice !== null) && (
            <div className="shell-banners">
              {shared !== null && <SharedStatusAlerts shared={shared} />}
              {localReadOnlyReason !== null && (
                <InlineAlert tone="warning">
                  <p>
                    This book is read-only: {localReadOnlyReason}. Install the update in Settings →
                    Updates to edit it.
                  </p>
                  <div className="shell-banner__actions">
                    <Button
                      size="sm"
                      onClick={() => openPage("settings", { settingsTab: "updates" })}
                    >
                      Go to Settings
                    </Button>
                  </div>
                </InlineAlert>
              )}
              {backupNotice !== null && (
                <InlineAlert tone="error">
                  <p>Automatic backup failed: {backupNotice}</p>
                  <div className="shell-banner__actions">
                    <Button size="sm" onClick={onDismissBackupNotice}>
                      Dismiss
                    </Button>
                  </div>
                </InlineAlert>
              )}
              {archiveNotice !== null && (
                <InlineAlert tone="info">
                  <p>{archiveNotice}</p>
                  <div className="shell-banner__actions">
                    <Button size="sm" onClick={onDismissArchiveNotice}>
                      Dismiss
                    </Button>
                  </div>
                </InlineAlert>
              )}
              {updateNotice !== null && (
                <InlineAlert tone="info">
                  <p>
                    Update <strong>{updateNotice}</strong> is available. Open Settings → Updates to
                    download and install.
                  </p>
                  <div className="shell-banner__actions">
                    <Button
                      size="sm"
                      onClick={() => openPage("settings", { settingsTab: "updates" })}
                    >
                      Go to Settings
                    </Button>
                    <Button size="sm" onClick={onDismissUpdateNotice}>
                      Dismiss
                    </Button>
                  </div>
                </InlineAlert>
              )}
            </div>
          )}
          <TabStrip
            state={tabState}
            accounts={accounts}
            onSelect={(id) => dispatch({ type: "select", id })}
            onClose={requestClose}
          />
          <BookReadOnlyContext.Provider value={bookReadOnly}>
            <AccountChangesContext.Provider value={accountChanges}>
              <StatementHostContext.Provider value={repos}>
                {tabState.tabs.map((tab) => (
                  <div
                    key={tab.id}
                    role="tabpanel"
                    id={tabPanelId(TAB_ID_PREFIX, tab.id)}
                    aria-labelledby={tabId(TAB_ID_PREFIX, tab.id)}
                    hidden={tab.id !== tabState.activeId}
                    className="content shell-panel"
                  >
                    {tab.kind === "page" ? (
                      <KeepAlivePinnedPages
                        pageId={tab.pageId ?? "dashboard"}
                        repos={repos}
                        db={db}
                        settings={settings}
                        openPath={openPath}
                        appBusy={appBusy}
                        onBusyChange={onBusyChange}
                        onSettingsUpdate={handleSettingsUpdate}
                        onSwitchBook={onSwitchBook}
                        onBookMovedToShared={() => setLiveSharedState("read_only")}
                        onOpenRegister={handleOpenRegister}
                        onOpenRegisterAt={handleOpenRegisterAt}
                        searchFocusRequest={searchFocusRequest}
                        onReconcile={handleReconcile}
                        onOpenProposals={handleOpenProposals}
                        focusChangeSetId={focusChangeSetId}
                        onOpenPage={openPage}
                        params={pageParams}
                        onModuleChanged={refreshModules}
                      />
                    ) : tab.kind === "pageTab" ? (
                      <ModuleTabPage
                        pageId={tab.pageId ?? "dashboard"}
                        repos={repos}
                        params={tab.params ?? null}
                        onOpenPage={openPage}
                        onModuleChanged={refreshModules}
                        onCloseTab={() => requestClose(tab.id)}
                      />
                    ) : tab.kind === "register" ? (
                      <RegisterPage
                        repos={repos}
                        initialAccountId={tab.accountId}
                        onReconcile={handleReconcile}
                        onImportStatement={(accountId) =>
                          openPage("import", { statementAccountId: accountId })
                        }
                        onOpenRegister={handleOpenRegister}
                        onDirtyChange={(dirty) => handleDirtyChange(tab.id, dirty)}
                        findRequest={findRequests[tab.id]}
                        focusRequest={tab.focus}
                      />
                    ) : (
                      <ReconcilePage
                        repos={repos}
                        accountId={tab.accountId ?? 0}
                        onClose={handleReconcileClose}
                        onDirtyChange={(dirty) => handleDirtyChange(tab.id, dirty)}
                      />
                    )}
                  </div>
                ))}
              </StatementHostContext.Provider>
            </AccountChangesContext.Provider>
          </BookReadOnlyContext.Provider>
        </main>
        <ConfirmDialog
          open={pendingTab !== undefined}
          title="Discard unsaved changes?"
          message={`The ${pendingTab === undefined ? "" : accountLabel(accounts, pendingTab.accountId ?? 0)} ${pendingTab?.kind === "reconcile" ? "reconciliation" : "register"} has unsaved changes. Close it and discard them?`}
          confirmLabel="Discard"
          tone="danger"
          onConfirm={confirmDiscard}
          onCancel={cancelDiscard}
        />
        <CommandPalette
          open={paletteOpen}
          repos={repos}
          onClose={closePalette}
          onSelectPage={(pageId) => openPage(pageId)}
          onOpenRegister={handleOpenRegister}
          installedModuleIds={installedModuleIds}
        />
      </div>
    </ToastRegion>
  );
}

export default App;
