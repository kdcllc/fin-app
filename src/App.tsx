/**
 * App shell: first-run book-location flow, then sidebar navigation between
 * pages. Routing is a minimal hand-rolled page state — no router dependency.
 * Data access goes through the core public entry only (via `openBook`).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { Database, Repositories } from "./core";
import { openBook } from "./book";
import { runScheduledBackupIfDue } from "./backup";
import { checkForUpdate } from "./updater";
import { FirstRun } from "./FirstRun";
import { PlaceholderPage } from "./pages/PlaceholderPage";
import { ImportPage } from "./pages/ImportPage";
import { StatementsPage } from "./pages/StatementsPage";
import { SettingsPage } from "./pages/SettingsPage";
import { EntityManagementPage } from "./pages/EntityManagementPage";
import { PaymentsPage } from "./pages/PaymentsPage";
import { BillsGridPage } from "./pages/BillsGridPage";
import { DashboardPage } from "./pages/DashboardPage";
import { ReportsPage } from "./pages/ReportsPage";
import { ChatPage } from "./pages/ChatPage";
import { GnuCashPage } from "./pages/GnuCashPage";
import { AccountsPage } from "./pages/AccountsPage";
import { RegisterPage } from "./pages/RegisterPage";
import { ReconcilePage } from "./pages/ReconcilePage";
import { loadSettings, updateSettings, type AppSettings, type BookMode } from "./settings";
import { SharedBookGate } from "./SharedBookGate";
import { SharedStatusBar } from "./SharedStatusBar";
import {
  closeSharedBook,
  sharedBookStatus,
  type SharedBookStatus,
  type SharedOpenResult,
} from "./shared-book";
import "./App.css";

type PageId =
  | "dashboard"
  | "reconcile"
  | "accounts"
  | "register"
  | "bills"
  | "payments"
  | "reports"
  | "ask"
  | "import"
  | "statements"
  | "entities"
  | "gnucash"
  | "settings";

const PAGES: { id: PageId; label: string; blurb: string }[] = [
  { id: "dashboard", label: "Dashboard", blurb: "Month-at-a-glance overview of your bills." },
  { id: "accounts", label: "Accounts", blurb: "Your account tree and balances." },
  { id: "register", label: "Register", blurb: "Account register with running balance." },
  { id: "bills", label: "Bills Grid", blurb: "The yearly bills-by-month grid." },
  { id: "payments", label: "Payments", blurb: "Record and browse bill payments." },
  { id: "reports", label: "Reports", blurb: "Spending summaries and printable reports." },
  { id: "ask", label: "Ask", blurb: "Ask questions about your books with a local AI model." },
  { id: "import", label: "Import", blurb: "Import your bill-pay spreadsheet." },
  {
    id: "statements",
    label: "Statements",
    blurb: "Import bank and card statements (OFX, QFX, CSV).",
  },
  { id: "entities", label: "Manage Entities", blurb: "Manage payees, accounts, and categories." },
  { id: "gnucash", label: "GnuCash", blurb: "Import from your GnuCash book." },
  { id: "settings", label: "Settings", blurb: "" },
];

type Phase =
  | { kind: "loading" }
  | { kind: "first-run" }
  | { kind: "shared-gate"; sharedPath: string }
  | { kind: "error"; message: string }
  | {
      kind: "ready";
      settings: AppSettings;
      db: Database;
      repos: Repositories;
      sharedStatus: SharedBookStatus | null;
    };

type CloseState = { kind: "saving" } | { kind: "failed"; message: string };

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

let scheduledBackupSessionStarted = false;
let updateCheckSessionStarted = false;

function triggerScheduledBackupOnce(
  settings: AppSettings,
  callbacks: {
    onFailure: (message: string) => void;
    onSettingsRefresh: (settings: AppSettings) => void;
  },
): void {
  if (scheduledBackupSessionStarted) {
    return;
  }
  scheduledBackupSessionStarted = true;
  void runScheduledBackupIfDue(settings).then(async (outcome) => {
    if (outcome.status === "failed") {
      callbacks.onFailure(outcome.error);
      return;
    }
    if (outcome.status === "ran") {
      const fresh = await loadSettings();
      callbacks.onSettingsRefresh(fresh);
    }
  });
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
      console.warn(
        "Update check failed:",
        error instanceof Error ? error.message : String(error),
      );
    });
}

function App() {
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });
  const [page, setPage] = useState<PageId>("dashboard");
  const [registerAccountId, setRegisterAccountId] = useState<number | undefined>(undefined);
  const [reconcileAccountId, setReconcileAccountId] = useState<number | undefined>(undefined);
  const [backupNotice, setBackupNotice] = useState<string | null>(null);
  const [updateNotice, setUpdateNotice] = useState<string | null>(null);
  const [appBusy, setAppBusy] = useState(false);
  const [bookMode, setBookMode] = useState<BookMode>("local");
  const [closeState, setCloseState] = useState<CloseState | null>(null);
  const settingsRef = useRef<AppSettings | null>(null);
  const closingRef = useRef(false);

  const handleBusyChange = useCallback((busy: boolean) => {
    setAppBusy(busy);
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const settings = await loadSettings();
      settingsRef.current = settings;
      if (!cancelled) setBookMode(settings.bookMode);
      if (settings.bookPath === null) {
        if (!cancelled) setPhase({ kind: "first-run" });
        return;
      }
      if (settings.bookMode === "shared") {
        if (!cancelled) setPhase({ kind: "shared-gate", sharedPath: settings.bookPath });
        return;
      }
      const { db, repos } = await openBook(settings.bookPath);
      if (!cancelled) {
        setPhase({ kind: "ready", settings, db, repos, sharedStatus: null });
        triggerScheduledBackupOnce(settings, {
          onFailure: setBackupNotice,
          onSettingsRefresh: (fresh) => {
            setPhase((current) =>
              current.kind === "ready" ? { ...current, settings: fresh } : current,
            );
          },
        });
        triggerUpdateCheckOnce((version) => {
          setUpdateNotice(version);
        });
      }
    })().catch((e: unknown) => {
      if (!cancelled) {
        setPhase({ kind: "error", message: e instanceof Error ? e.message : String(e) });
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  async function handleFirstRunChoice(bookPath: string) {
    const settings = await updateSettings({ bookPath });
    settingsRef.current = settings;
    setBookMode(settings.bookMode);
    const { db, repos } = await openBook(bookPath);
    setPhase({ kind: "ready", settings, db, repos, sharedStatus: null });
    triggerScheduledBackupOnce(settings, {
      onFailure: setBackupNotice,
      onSettingsRefresh: (fresh) => {
        setPhase((current) =>
          current.kind === "ready" ? { ...current, settings: fresh } : current,
        );
      },
    });
    triggerUpdateCheckOnce((version) => {
      setUpdateNotice(version);
    });
  }

  async function handleChooseShared(sharedBookPath: string) {
    const settings = await updateSettings({ bookPath: sharedBookPath, bookMode: "shared" });
    settingsRef.current = settings;
    setBookMode("shared");
    setPhase({ kind: "shared-gate", sharedPath: sharedBookPath });
  }

  // Stable (no changing deps): the gate's mount effect captures the first render's handler.
  const handleSharedOpened = useCallback(async (result: SharedOpenResult) => {
    const { db, repos } = await openBook(result.localPath);
    const settings = settingsRef.current;
    if (settings === null) return;
    setPhase({ kind: "ready", settings, db, repos, sharedStatus: result.status });
    if (result.status.state !== "read_only") {
      triggerScheduledBackupOnce(settings, {
        onFailure: setBackupNotice,
        onSettingsRefresh: (fresh) => {
          setPhase((current) =>
            current.kind === "ready" ? { ...current, settings: fresh } : current,
          );
        },
      });
    }
    triggerUpdateCheckOnce((version) => {
      setUpdateNotice(version);
    });
  }, []);

  const handleChooseAnotherBook = useCallback(() => {
    void updateSettings({ bookPath: null, bookMode: "local" }).then((settings) => {
      settingsRef.current = settings;
      setBookMode("local");
      setPhase({ kind: "first-run" });
    });
  }, []);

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
    const settings = await updateSettings(patch);
    settingsRef.current = settings;
    setBookMode(settings.bookMode);
    setPhase((current) => (current.kind === "ready" ? { ...current, settings } : current));
  }

  function handleRetryClose() {
    if (closingRef.current) return;
    closingRef.current = true;
    void attemptClose(true);
  }

  const overlay =
    closeState === null ? null : (
      <div className="close-overlay" role="alertdialog" aria-modal="true">
        <div className="close-overlay-card">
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
                <button type="button" className="primary" onClick={handleRetryClose}>
                  Retry
                </button>
                <button type="button" onClick={() => void getCurrentWindow().destroy()}>
                  Quit anyway
                </button>
                <button type="button" onClick={() => setCloseState(null)}>
                  Cancel
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    );

  if (phase.kind === "loading") {
    return <div className="centered muted">Opening your book…</div>;
  }
  if (phase.kind === "first-run") {
    return <FirstRun onChoose={handleFirstRunChoice} onChooseShared={handleChooseShared} />;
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
  if (phase.kind === "error") {
    return (
      <div className="centered">
        <p className="error">Could not open the book: {phase.message}</p>
      </div>
    );
  }

  function handleOpenRegister(accountId: number) {
    setRegisterAccountId(accountId);
    setPage("register");
  }

  function handleReconcile(accountId: number) {
    setReconcileAccountId(accountId);
    setPage("reconcile");
  }

  const active = PAGES.find((p) => p.id === page) ?? PAGES[0];
  return (
    <>
      <div className="app">
        <aside className="sidebar">
          <div className="brand">fin-app</div>
          <nav>
            {PAGES.map((p) => (
              <button
                key={p.id}
                type="button"
                className={p.id === page ? "nav-item active" : "nav-item"}
                aria-current={p.id === page ? "page" : undefined}
                onClick={() => setPage(p.id)}
              >
                {p.label}
              </button>
            ))}
          </nav>
        </aside>
        <main className="content">
          {phase.sharedStatus?.mode === "shared" && (
            <SharedStatusBar initialStatus={phase.sharedStatus} />
          )}
          {backupNotice !== null && (
            <div role="status">
              <p className="error">Automatic backup failed: {backupNotice}</p>
              <button type="button" onClick={() => setBackupNotice(null)}>
                Dismiss
              </button>
            </div>
          )}
          {updateNotice !== null && (
            <div role="status">
              <p>
                Update <strong>{updateNotice}</strong> is available. Open Settings → Updates to
                download and install.
              </p>
              <button type="button" onClick={() => setPage("settings")}>
                Go to Settings
              </button>{" "}
              <button type="button" onClick={() => setUpdateNotice(null)}>
                Dismiss
              </button>
            </div>
          )}
          {page === "reconcile" && reconcileAccountId !== undefined ? (
            <ReconcilePage
              repos={phase.repos}
              accountId={reconcileAccountId}
              onClose={handleOpenRegister}
            />
          ) : active.id === "settings" ? (
            <SettingsPage
              settings={phase.settings}
              onUpdate={handleSettingsUpdate}
              appBusy={appBusy}
              onBusyChange={handleBusyChange}
            />
          ) : active.id === "dashboard" ? (
            <DashboardPage
              repos={phase.repos}
              initialYear={phase.settings.defaultYear ?? undefined}
            />
          ) : active.id === "accounts" ? (
            <AccountsPage
              repos={phase.repos}
              onOpenRegister={handleOpenRegister}
              onReconcile={handleReconcile}
            />
          ) : active.id === "register" ? (
            <RegisterPage
              repos={phase.repos}
              initialAccountId={registerAccountId}
              onReconcile={handleReconcile}
            />
          ) : active.id === "entities" ? (
            <EntityManagementPage repos={phase.repos} />
          ) : active.id === "payments" ? (
            <PaymentsPage repos={phase.repos} />
          ) : active.id === "bills" ? (
            <BillsGridPage repos={phase.repos} />
          ) : active.id === "import" ? (
            <ImportPage repos={phase.repos} onBusyChange={handleBusyChange} />
          ) : active.id === "statements" ? (
            <StatementsPage
              repos={phase.repos}
              onBusyChange={handleBusyChange}
              onReconcile={handleReconcile}
            />
          ) : active.id === "reports" ? (
            <ReportsPage repos={phase.repos} />
          ) : active.id === "ask" ? (
            <ChatPage repos={phase.repos} />
          ) : active.id === "gnucash" ? (
            <GnuCashPage db={phase.db} repos={phase.repos} />
          ) : (
            <PlaceholderPage title={active.label} blurb={active.blurb} />
          )}
        </main>
      </div>
      {overlay}
    </>
  );
}

export default App;
