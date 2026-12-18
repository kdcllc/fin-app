import { useEffect, useRef, useState } from "react";
import type { Database, ImportStage, Repositories } from "../../core";
import { Button, Card, ConfirmDialog, InlineAlert, Spinner, Toast } from "../../components";
import { HelpLink } from "../../help";
import type { EmbeddedImporterProps } from "../import-hub/embedded";
import { FullImportTab } from "./FullImportTab";
import { ImportTab } from "./ImportTab";
import {
  BOOK_CHANGE_WARNING,
  NO_ACCOUNT_MAPPING_REASON,
  XML_LINKED_NOTE,
  isTabBlocked,
  tabBlockingReason,
  toUiErrorMessage,
} from "./model";
import { useFullImport } from "./use-full-import";
import { useGnuCashImport } from "./use-import";
import { useLinkBook } from "./use-link-book";

export interface GnuCashImportPanelProps extends EmbeddedImporterProps {
  db: Database;
  repos: Repositories;
}

/**
 * Where the panel stands with the picked book: waiting for the linked-book state, asking before
 * a different book replaces the linked one, linking, ready to import, or stopped.
 */
type Phase = "loading" | "confirm" | "link" | "ready" | "failed" | "cancelled";
type Mode = "full" | "range";

interface Decision {
  path: string | null;
  phase: Phase;
}

const CANCELLED_NOTE = "The linked book was not changed. Choose another file to import.";

function SettingsBlock({ reason, onOpen }: { reason: string; onOpen: () => void }) {
  return (
    <div className="gnucash-stack">
      <InlineAlert tone="warning">{reason}</InlineAlert>
      <div className="gnucash-actions">
        <Button variant="primary" onClick={onOpen}>
          Open GnuCash settings
        </Button>
      </div>
    </div>
  );
}

/**
 * Imports a GnuCash book picked on the Import page: links it (asking first when another book
 * is linked), then offers Full import or Import a date range.
 */
export function GnuCashImportPanel({
  paths,
  onStageChange,
  onBusyChange,
  onOpenPage,
  db,
  repos,
}: GnuCashImportPanelProps) {
  const link = useLinkBook();
  const { bookPath, bookState, probe, probing } = link;
  const imp = useGnuCashImport({
    db,
    repos,
    bookPath,
    bookState,
    setBookState: link.setBookState,
  });
  const full = useFullImport(repos, bookPath);

  const [decision, setDecision] = useState<Decision>({ path: null, phase: "loading" });
  const [mode, setMode] = useState<Mode | null>(null);
  const [fullDone, setFullDone] = useState(false);
  const [mappingSaved, setMappingSaved] = useState<boolean | null>(null);
  const [mappingError, setMappingError] = useState<string | null>(null);

  const pickedPath = paths[0] ?? null;
  const stateLoaded = !link.linkLoading && (bookState !== null || link.linkError !== null);

  // Decide once per picked book, as soon as the linked-book state has loaded.
  if (pickedPath !== null && stateLoaded && decision.path !== pickedPath) {
    const linkedPath = bookState?.bookPath ?? null;
    let phase: Phase;
    if (bookState === null) phase = "failed";
    else if (linkedPath === pickedPath) phase = "ready";
    else if (linkedPath !== null) phase = "confirm";
    else phase = "link";
    if (decision.path !== null) {
      full.resetFullImport();
      imp.setImportStep("setup");
    }
    setDecision({ path: pickedPath, phase });
    setMode(null);
    setFullDone(false);
    setMappingSaved(null);
    setMappingError(null);
  }
  // A successful full import stays done until the book is loaded again.
  if (full.fullResult !== null && !fullDone) setFullDone(true);

  const linkBookRef = useRef(link.linkBook);
  useEffect(() => {
    linkBookRef.current = link.linkBook;
  });
  const linkingPath = useRef<string | null>(null);
  useEffect(() => {
    const path = decision.path;
    if (decision.phase !== "link" || path === null || linkingPath.current === path) return;
    linkingPath.current = path;
    void (async () => {
      const linked = await linkBookRef.current(path);
      linkingPath.current = null;
      setDecision((current) =>
        current.path === path ? { path, phase: linked ? "ready" : "failed" } : current,
      );
    })();
  }, [decision]);

  function openSettings() {
    onOpenPage?.("settings", { settingsTab: "gnucash" });
  }

  /** Changing the choice clears the message the other choice showed. */
  function switchMode(next: Mode) {
    if (next === mode) return;
    if (mode === "range") imp.clearImportStatus();
    else if (mode === "full") full.clearFullResult();
    setMode(next);
  }

  async function chooseRange() {
    switchMode("range");
    setMappingError(null);
    try {
      const accounts = await repos.accounts.list({ includeArchived: true });
      setMappingSaved(accounts.some((account) => account.gnucash_guid !== null));
    } catch (error) {
      setMappingError(toUiErrorMessage(error));
    }
  }

  const fullForTab = {
    ...full,
    loadFullBook: async () => {
      setFullDone(false);
      await full.loadFullBook();
    },
  };

  const { phase } = decision;
  let stage: ImportStage;
  if (pickedPath === null || phase === "failed" || phase === "cancelled") stage = "choose";
  else if (phase !== "ready" || mode === null) stage = "check";
  else if (mode === "range") {
    stage = imp.importStep === "review" ? "review" : imp.importStep === "done" ? "done" : "check";
  } else stage = fullDone ? "done" : full.fullPlan !== null ? "review" : "check";

  const busy =
    link.linkLoading ||
    probing ||
    imp.importLoading ||
    imp.importCommitting ||
    full.fullLoading ||
    full.fullCommitting;

  // Report each stage and busy change to the Import page once.
  const callbacks = useRef({ onStageChange, onBusyChange });
  useEffect(() => {
    callbacks.current = { onStageChange, onBusyChange };
  });
  const reportedStage = useRef<ImportStage | null>(null);
  useEffect(() => {
    if (reportedStage.current === stage) return;
    reportedStage.current = stage;
    callbacks.current.onStageChange(stage);
  }, [stage]);
  const reportedBusy = useRef(false);
  useEffect(() => {
    if (reportedBusy.current === busy) return;
    reportedBusy.current = busy;
    callbacks.current.onBusyChange?.(busy);
  }, [busy]);

  const rangeBlocked = isTabBlocked("import", bookPath, probe, probing);

  function renderRange() {
    if (rangeBlocked) {
      return (
        <SettingsBlock reason={tabBlockingReason(bookPath, probe, probing)} onOpen={openSettings} />
      );
    }
    if (mappingError !== null) return <InlineAlert tone="error">{mappingError}</InlineAlert>;
    if (mappingSaved === null) return <Spinner label="Checking account mapping…" />;
    if (!mappingSaved) {
      return <SettingsBlock reason={NO_ACCOUNT_MAPPING_REASON} onOpen={openSettings} />;
    }
    return (
      <ImportTab
        imp={imp}
        gnucashAccounts={link.gnucashAccounts}
        blocked={false}
        blockingReason=""
        onRelink={openSettings}
      />
    );
  }

  return (
    <div className="gnucash-import-panel">
      <Card title="GnuCash book" actions={<HelpLink topic="import-gnucash" />}>
        <div className="gnucash-stack">
          {(phase === "loading" || phase === "link" || probing) && (
            <Spinner label="Checking GnuCash book…" />
          )}
          {link.linkError !== null && (
            <InlineAlert tone="error" onDismiss={link.clearLinkError}>
              {link.linkError}
            </InlineAlert>
          )}
          <Toast message={link.linkNotice} onDismiss={link.clearLinkNotice} />
          {phase === "cancelled" && <InlineAlert tone="info">{CANCELLED_NOTE}</InlineAlert>}
          {phase === "ready" && probe?.status === "xml" && (
            <InlineAlert tone="info">{XML_LINKED_NOTE}</InlineAlert>
          )}
          {phase === "ready" && (
            <div className="gnucash-actions" role="group" aria-label="GnuCash import choice">
              <Button
                variant={mode === "full" ? "primary" : "secondary"}
                aria-pressed={mode === "full"}
                onClick={() => switchMode("full")}
              >
                Full import
              </Button>
              <Button
                variant={mode === "range" ? "primary" : "secondary"}
                aria-pressed={mode === "range"}
                onClick={() => void chooseRange()}
              >
                Import a date range
              </Button>
            </div>
          )}
        </div>
      </Card>
      {phase === "ready" && mode === "full" && (
        <FullImportTab full={fullForTab} bookPath={bookPath} onOpenLink={openSettings} />
      )}
      {phase === "ready" && mode === "range" && renderRange()}
      <ConfirmDialog
        open={phase === "confirm"}
        title="Use a different GnuCash book?"
        message={BOOK_CHANGE_WARNING}
        confirmLabel="Use this book"
        cancelLabel="Cancel"
        onConfirm={() => setDecision({ path: decision.path, phase: "link" })}
        onCancel={() => setDecision({ path: decision.path, phase: "cancelled" })}
      />
    </div>
  );
}
