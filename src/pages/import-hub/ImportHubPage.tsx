/**
 * The one Import page (goal one-import-screen): **Choose file**, what fin-app found with
 * **Not right?**, one step bar, the matching importer running embedded, and the statement import
 * history with Undo at the bottom. The importers keep their own review and checks.
 */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
} from "react";
import { type Database, type ImportKind, type Repositories } from "../../core";
import {
  ActionReason,
  Button,
  Card,
  InlineAlert,
  OverflowMenu,
  PageHeader,
  Spinner,
} from "../../components";
import { HelpLink } from "../../help";
import { BUILT_IN_MODULES } from "../../modules/built-in";
import { importers as moduleImportersOf, installedOnly } from "../../modules/registry";
import type { ModuleImporter, OpenPage, PageParams } from "../../modules/types";
import { useInstalledModules } from "../../modules/use-installed-modules";
import { ImportPage } from "../ImportPage";
import { AccountStatementsPanel } from "../statement-library/AccountStatementsPanel";
import { QuickBooksPage } from "../QuickBooksPage";
import { StatementsPage } from "../StatementsPage";
import { GnuCashImportPanel } from "../gnucash/GnuCashImportPanel";
import { WizardSteps } from "../import/WizardSteps";
import { StatementImportHistory } from "../statements/StatementImportHistory";
import { IMPORT_HUB_STEPS, type EmbeddedImporterProps } from "./embedded";
import { StatementEntryCard, type StatementAccountChoice } from "./StatementEntryCard";
import { detectionLine, otherKinds, useImportHub, type ImportHubDeps } from "./use-import-hub";

type PassThrough<P> = Partial<Omit<P, "repos" | "embedded">>;

export interface ImportHubPageProps extends ImportHubDeps {
  repos: Repositories;
  db: Database;
  onBusyChange?: (busy: boolean) => void;
  /** Offers a Reconcile shortcut after a statement with a balance is imported. */
  onReconcile?: (accountId: number) => void;
  onOpenPage?: OpenPage;
  /** Page params; `statementAccountId` preselects the account of the bank statement card. */
  params?: PageParams | null;
  /** False while the page is kept mounted but hidden. */
  active?: boolean;
  /** Importers of the installed modules; default: the built-in modules installed in this book. */
  moduleImporters?: readonly ModuleImporter[];
  /** Extra props for the embedded statement importer (tests). */
  statementsProps?: PassThrough<ComponentProps<typeof StatementsPage>>;
  /** Extra props for the embedded Excel workbook importer (tests). */
  workbookProps?: PassThrough<ComponentProps<typeof ImportPage>>;
  /** Extra props for the embedded QuickBooks importer (tests). */
  quickbooksProps?: PassThrough<ComponentProps<typeof QuickBooksPage>>;
}

const SUBTITLE =
  "Choose a file. fin-app works out what it is and shows you everything before it's saved.";
const BUSY_REASON = "Wait until the import that is running finishes.";
const READING_REASON = "Reading the file…";

export function ImportHubPage({
  repos,
  db,
  onBusyChange,
  onReconcile,
  onOpenPage,
  active = true,
  params = null,
  pickPaths,
  sniff,
  moduleImporters,
  statementsProps,
  workbookProps,
  quickbooksProps,
}: ImportHubPageProps) {
  const { installedIds, loaded: modulesLoaded } = useInstalledModules(repos);
  const importers = useMemo(
    () => moduleImporters ?? moduleImportersOf(installedOnly(BUILT_IN_MODULES, installedIds)),
    [moduleImporters, installedIds],
  );
  const hub = useImportHub({
    pickPaths,
    sniff,
    detectors: importers,
    detectorsReady: moduleImporters !== undefined || modulesLoaded,
  });
  const { setImporterBusy, refreshHistory } = hub;
  const reasonId = useId();
  const [statementAccountId, setStatementAccountId] = useState<number | null>(null);
  const [panelFor, setPanelFor] = useState<StatementAccountChoice | null>(null);
  /** True when the file was chosen from the statement card: only then its account goes along. */
  const [fromStatementCard, setFromStatementCard] = useState(false);
  const paramAccountId =
    typeof params?.statementAccountId === "number" ? params.statementAccountId : null;
  const [seenParams, setSeenParams] = useState<PageParams | null>(null);
  if (params !== seenParams) {
    // Opened from Accounts or Register: preselect that account (adjusted during render).
    setSeenParams(params);
    if (paramAccountId !== null) {
      setStatementAccountId(paramAccountId);
      setPanelFor(null);
    }
  }
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historyStatus, setHistoryStatus] = useState<string | null>(null);

  const onBusyChangeRef = useRef(onBusyChange);
  useEffect(() => {
    onBusyChangeRef.current = onBusyChange;
  });
  const handleBusy = useCallback(
    (busy: boolean) => {
      setImporterBusy(busy);
      onBusyChangeRef.current?.(busy);
    },
    [setImporterBusy],
  );

  // Shown again after being hidden: the history may have changed meanwhile.
  const wasActive = useRef(active);
  useEffect(() => {
    if (active && !wasActive.current) refreshHistory();
    wasActive.current = active;
  }, [active, refreshHistory]);

  const locked = hub.importerBusy || hub.reading;
  const lockReason = hub.importerBusy ? BUSY_REASON : hub.reading ? READING_REASON : null;
  const describedBy = lockReason !== null ? reasonId : undefined;
  const detection = hub.detection;
  const problem = detection?.problem ?? null;
  const moduleLabel = importers.find((m) => m.id === hub.moduleId)?.label ?? null;
  const alternatives = detection === null ? [] : otherKinds(detection, hub.kind, hub.moduleId);

  const embedded: EmbeddedImporterProps = {
    paths: hub.paths,
    onStageChange: hub.handleStage,
    onBusyChange: handleBusy,
    ...(onOpenPage !== undefined ? { onOpenPage } : {}),
  };

  function renderImporter(kind: ImportKind) {
    switch (kind) {
      case "module": {
        const importer = importers.find((m) => m.id === hub.moduleId);
        if (importer === undefined) return null;
        const Review = importer.Review;
        return (
          <Review
            repos={repos}
            paths={hub.paths}
            onStage={hub.handleStage}
            onDone={() => hub.handleStage("done")}
            onOpenPage={(id) => onOpenPage?.(id)}
            busy={hub.importerBusy}
            onBusyChange={handleBusy}
          />
        );
      }
      case "statement":
        return (
          <StatementsPage
            {...(fromStatementCard && statementAccountId !== null
              ? { initialAccountId: statementAccountId }
              : {})}
            {...statementsProps}
            repos={repos}
            onReconcile={onReconcile}
            active={active}
            embedded={embedded}
          />
        );
      case "bills_workbook":
        return <ImportPage {...workbookProps} repos={repos} embedded={embedded} />;
      case "quickbooks":
        return <QuickBooksPage {...quickbooksProps} repos={repos} embedded={embedded} />;
      case "gnucash_book":
        return <GnuCashImportPanel {...embedded} db={db} repos={repos} />;
    }
  }

  const chooseButton = (label: string, variant: "primary" | "secondary") => (
    <Button
      variant={variant}
      disabled={locked}
      aria-describedby={describedBy}
      onClick={() => {
        setFromStatementCard(false);
        void hub.choose();
      }}
    >
      {label}
    </Button>
  );

  const notRight =
    alternatives.length === 0 ? null : locked ? (
      <Button disabled aria-describedby={describedBy}>
        Not right?
      </Button>
    ) : (
      <OverflowMenu
        label="Not right?"
        className="import-hub__not-right"
        items={alternatives.map((choice) => ({
          label: choice.label,
          onSelect: () => hub.chooseKind(choice.kind, choice.moduleId),
        }))}
      />
    );

  return (
    <section className="import-hub">
      <PageHeader
        title="Import"
        subtitle={SUBTITLE}
        actions={<HelpLink topic="import-overview" />}
      />
      <WizardSteps steps={IMPORT_HUB_STEPS} current={hub.stage} />

      {hub.paths.length === 0 && (
        <StatementEntryCard
          repos={repos}
          accountId={statementAccountId}
          onAccountChange={(a) => {
            setStatementAccountId(a?.id ?? null);
            setPanelFor(null);
          }}
          onImportTransactions={() => {
            setFromStatementCard(true);
            void hub.choose({ preferStatement: true });
          }}
          onStoreOnly={(a) => setPanelFor(a)}
          disabledReason={lockReason}
        />
      )}
      {panelFor !== null && (
        <AccountStatementsPanel
          repos={repos}
          account={panelFor}
          onClose={() => setPanelFor(null)}
          onImportStatement={(id) => {
            setStatementAccountId(id);
            setPanelFor(null);
            setFromStatementCard(true);
            void hub.choose({ preferStatement: true });
          }}
        />
      )}

      <Card className="import-hub__file">
        {hub.paths.length === 0 ? (
          <div className="import-hub__choose">
            <h2 className="import-hub__card-title">
              Other imports (spreadsheets, QuickBooks, GnuCash)
            </h2>
            {chooseButton("Choose file", "secondary")}
            <span className="muted">
              An Excel workbook, QuickBooks exports, a GnuCash book or any other file. fin-app works
              out what it is. Files are read on this computer.
            </span>
          </div>
        ) : (
          <div className="import-hub__found">
            {hub.kind !== null && detection !== null && problem === null && (
              <p className="import-hub__line">
                {detectionLine(hub.kind, hub.paths, detection, moduleLabel)}
              </p>
            )}
            <div className="import-hub__actions">
              {notRight}
              {chooseButton("Choose another file", "secondary")}
            </div>
          </div>
        )}
        {lockReason !== null && (
          <ActionReason id={reasonId} className="import-hub__reason">
            {lockReason}
          </ActionReason>
        )}
        {hub.reading && <Spinner label={READING_REASON} />}
      </Card>

      {hub.pickError !== null && (
        <InlineAlert tone="error" onDismiss={hub.clearPickError}>
          {hub.pickError}
        </InlineAlert>
      )}
      {problem !== null && <InlineAlert tone="warning">{problem}</InlineAlert>}

      {hub.kind !== null && problem === null && (
        <div key={`${hub.round}:${hub.kind}`} className="import-hub__importer">
          {renderImporter(hub.kind)}
        </div>
      )}

      {historyError !== null && (
        <InlineAlert tone="error" onDismiss={() => setHistoryError(null)}>
          {historyError}
        </InlineAlert>
      )}
      {historyStatus !== null && (
        <InlineAlert tone="success" onDismiss={() => setHistoryStatus(null)}>
          {historyStatus}
        </InlineAlert>
      )}
      <StatementImportHistory
        repos={repos}
        refreshKey={hub.historyKey}
        hostError={historyError !== null}
        onError={setHistoryError}
        onStatus={setHistoryStatus}
        onUndoStart={() => {
          setHistoryError(null);
          setHistoryStatus(null);
        }}
        onRevealError={setHistoryError}
      />
    </section>
  );
}
