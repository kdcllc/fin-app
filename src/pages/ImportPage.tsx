import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useAccountChanges } from "../account-changes";
import { open } from "@tauri-apps/plugin-dialog";
import {
  archiveYear,
  buildPayeeProposals,
  commitReviewedImport,
  type ImportCommitProgress,
  type ImportLogEntry,
  type ImportStage,
  type Repositories,
} from "../core";
import { archiveFeedback, archiveSource } from "./import/archive-source";
import { categoryStatesOf, openReasons } from "./import/categories";
import { rowColumnsOf, unparsedColumnsOf } from "./import/columns";
import {
  annotateMatchedRows,
  applyRememberedSkips,
  rememberSkips,
  resolvePayeeName,
  skipUndecided,
} from "./import/duplicates";
import { ImportReviewView } from "./import/ImportReviewView";
import {
  hashWorkbookSemanticPayload,
  toUiErrorMessage,
  withCellNames,
  type WizardStep,
} from "./import/model";
import { parseWorkbookPayload, workbookWarningTexts } from "./import/parse-workbook";
import { useImportRows } from "./import/use-import-rows";
import { useRowEdits } from "./import/use-row-edits";
import { useReviewOptions } from "./import/use-review-options";
import { useUnparsedCells } from "./import/use-unparsed-cells";
import type { EmbeddedImporterProps } from "./import-hub/embedded";
import { readXlsxWorkbookRaw, type RawWorkbookPayload } from "../xlsx-reader";

interface ImportPageProps {
  repos: Repositories;
  pickWorkbookPath?: () => Promise<string | null>;
  readWorkbook?: (path: string) => Promise<RawWorkbookPayload>;
  /** Optional hook for app-level busy-guard during import commit. */
  onBusyChange?: (busy: boolean) => void;
  /**
   * Runs the page inside the Import page: reads `paths[0]` at once, shows no page header, step
   * indicator or workbook picker, and reports its stage. Its `onBusyChange` wins over the page's.
   */
  embedded?: EmbeddedImporterProps;
}

/** Shown next to Commit import once the import is written. */
const DONE_REASON = "This import is done. Choose another workbook to import again.";

export function ImportPage({
  repos,
  pickWorkbookPath,
  readWorkbook = readXlsxWorkbookRaw,
  onBusyChange: onBusyChangeProp,
  embedded,
}: ImportPageProps) {
  const isEmbedded = embedded !== undefined;
  const onBusyChange = embedded?.onBusyChange ?? onBusyChangeProp;
  const { notify: notifyTransactionChange, version: accountVersion } = useAccountChanges();
  const [step, setStep] = useState<WizardStep>("pick");
  const [filePath, setFilePath] = useState<string | null>(null);
  const [contentHash, setContentHash] = useState<string>("");
  const data = useImportRows(repos);
  const { rows, rowsRef, payees, accounts, matching, updateRows } = data;
  /** True from the click on Commit until that commit is written or blocked. */
  const commitWaits = useRef(false);
  /** A clicked commit that waits for the duplicate check. */
  const [commitWaiting, setCommitWaiting] = useState(false);
  const [loading, setLoading] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [commitProgress, setCommitProgress] = useState<ImportCommitProgress | null>(null);
  const [workbookWarnings, setWorkbookWarnings] = useState<string[]>([]);
  const [previousImportByHash, setPreviousImportByHash] = useState<ImportLogEntry | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [archiveNote, setArchiveNote] = useState<{
    tone: "success" | "warning";
    text: string;
  } | null>(null);
  const { unparsedCells, setUnparsedCells, ...unparsed } = useUnparsedCells(repos, data, setError);
  const edits = useRowEdits(data, commitWaits);
  const { categorySetIds, setCategorySetIds, setCategoryDraft } = edits;
  /** Bumped by every workbook read, so a slower earlier read never replaces a newer one. */
  const loadSeq = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const hintId = useId();
  const commitReasonId = useId();

  const options = useReviewOptions(rows, payees, data.payeeMatches, accounts, categorySetIds);
  const { categoryStates } = options;

  const commitReasons = useMemo(
    () =>
      step === "done" ? [DONE_REASON] : openReasons(rows, categoryStates, unparsedCells, filePath),
    [step, rows, categoryStates, unparsedCells, filePath],
  );
  const commitDisabled = loading || committing || commitReasons.length > 0;
  const payeeProposals = useMemo(
    () => buildPayeeProposals(rows.map((row) => row.payee_name)),
    [rows],
  );
  const totalCents = useMemo(() => rows.reduce((sum, row) => sum + row.amount_cents, 0), [rows]);
  const undecidedDuplicates = rows.filter(
    (row) => row.dedup.kind === "potential_duplicate" && row.dedup.decision === null,
  ).length;

  // The skip choices of this workbook are kept, so reading the same file again starts from them.
  useEffect(() => {
    rememberSkips(contentHash, rows);
  }, [contentHash, rows]);

  function clearMessages() {
    setError(null);
    data.setCheckError(null);
    setStatusMessage(null);
    setArchiveNote(null);
    setWorkbookWarnings([]);
    setPreviousImportByHash(null);
  }

  async function chooseWorkbook() {
    clearMessages();
    setLoading(true);
    const seq = (loadSeq.current += 1);

    try {
      const chosenPath =
        pickWorkbookPath !== undefined
          ? await pickWorkbookPath()
          : ((await open({
              multiple: false,
              directory: false,
              title: "Choose workbook to import",
              filters: [{ name: "Excel Workbook", extensions: ["xlsx"] }],
            })) as string | null);

      if (!chosenPath) {
        setLoading(false);
        return;
      }

      await readChosenWorkbook(chosenPath, seq);
    } catch (e) {
      if (seq === loadSeq.current) setError(toUiErrorMessage(e));
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }

  /** Reads and checks a workbook, then shows its rows for review. Throws when it cannot be read. */
  async function readChosenWorkbook(path: string, seq: number) {
    const payload = await readWorkbook(path);
    const semanticPayloadHash = await hashWorkbookSemanticPayload(payload);
    const nextContentHash = payload.fileSha256 || semanticPayloadHash;
    const priorImport = await repos.importLog.findLatestByContentHash(nextContentHash);
    const parsed = parseWorkbookPayload(payload);

    const matched = await data.matchParsedRows(parsed.rows);
    const checkedRows = await annotateMatchedRows(
      repos,
      matched.rows,
      matched.payees,
      matched.matches,
    );
    const dedupedRows = applyRememberedSkips(nextContentHash, checkedRows);

    // A newer read (another file chosen meanwhile) wins.
    if (seq !== loadSeq.current || !mounted.current) return;
    data.setMatching(matched.payees, matched.matches);
    data.setAccounts(matched.accounts);
    setCategorySetIds(new Set());
    setCategoryDraft(null);
    data.checkedKeys.current = new Map();
    data.markChecked(dedupedRows);
    updateRows(() => dedupedRows);
    setUnparsedCells(parsed.unparsed);
    setFilePath(path);
    setContentHash(nextContentHash);
    setWorkbookWarnings(workbookWarningTexts(payload));
    setPreviousImportByHash(priorImport);
    setStep("review");
  }

  /** Embedded: forgets the earlier workbook at once and reads the newly chosen one. */
  function readEmbeddedWorkbook(path: string | null) {
    clearMessages();
    setStep("pick");
    setFilePath(null);
    setContentHash("");
    setUnparsedCells([]);
    setCategorySetIds(new Set());
    setCategoryDraft(null);
    data.checkedKeys.current = new Map();
    updateRows(() => []);
    const seq = (loadSeq.current += 1);
    if (path === null) {
      setLoading(false);
      return;
    }
    setLoading(true);
    void readChosenWorkbook(path, seq)
      .catch((e: unknown) => {
        if (seq === loadSeq.current && mounted.current) setError(toUiErrorMessage(e));
      })
      .finally(() => {
        if (seq === loadSeq.current && mounted.current) setLoading(false);
      });
  }

  // The newest read function, for the effect below that runs only when the chosen paths change.
  const readEmbeddedRef = useRef<(path: string | null) => void>(() => {});
  useEffect(() => {
    readEmbeddedRef.current = readEmbeddedWorkbook;
  });
  const embeddedKey = embedded === undefined ? null : embedded.paths.join("\n");
  const embeddedPath = embedded?.paths[0] ?? null;
  useEffect(() => {
    if (embeddedKey === null) return;
    readEmbeddedRef.current(embeddedPath);
  }, [embeddedKey, embeddedPath]);

  async function commitImport() {
    if (!filePath || commitWaits.current || step === "done") return;

    setError(null);
    setStatusMessage(null);
    setArchiveNote(null);
    commitWaits.current = true;
    setCommitWaiting(true);
    onBusyChange?.(true);
    const checked = await data.settleDuplicates();
    setCommitWaiting(false);
    // The check can have opened a reason; the page shows it next to the button. Nobody sees a
    // result after the page was left, so nothing is written then.
    const current = rowsRef.current;
    const states = categoryStatesOf(current, accounts);
    if (
      !mounted.current ||
      !checked ||
      openReasons(current, states, unparsedCells, filePath).length > 0
    ) {
      commitWaits.current = false;
      onBusyChange?.(false);
      return;
    }

    setCommitting(true);
    setCommitProgress(null);
    try {
      // Typed names go to the payee they mean, also when the field was never left.
      const currentPayees = await repos.payees.list({ includeArchived: true });
      const result = await commitReviewedImport(repos, {
        source_file: filePath,
        content_hash: contentHash,
        rows: current.map((row) => ({
          ...row,
          payee_name: resolvePayeeName(row.payee_name, currentPayees),
        })),
        on_progress: setCommitProgress,
      });
      notifyTransactionChange();

      setStatusMessage(
        `Imported ${result.inserted_count} rows (${result.skipped_exact_duplicates} exact duplicates skipped, ${result.skipped_potential_duplicates} potential duplicates skipped).`,
      );
      data.setCheckError(null);
      setStep("done");
      // The "New" labels follow the book. The import is done, so a failed reload changes nothing.
      const lists = await data.loadLists().catch(() => null);
      if (lists !== null) {
        data.setMatching(lists.payees, matching.current.matches);
        data.setAccounts(lists.accounts);
      }

      const accountNames = Array.from(new Set(current.map((row) => row.account_name.trim())));
      const outcome = await archiveSource({
        sourcePath: filePath,
        accountLabel: accountNames.length === 1 ? accountNames[0] : "Spreadsheet imports",
        year: archiveYear(null, null, new Date()),
        record: (archive) => repos.importLog.setArchive(result.import_log_id, archive),
      });
      setArchiveNote(archiveFeedback(outcome));
    } catch (e) {
      setError(withCellNames(toUiErrorMessage(e), current));
    } finally {
      commitWaits.current = false;
      onBusyChange?.(false);
      setCommitting(false);
      setCommitProgress(null);
    }
  }

  // An account or payee changed on another page (this page stays mounted while hidden): load the
  // lists again. The page's own commit reloads them itself.
  const seenAccountVersion = useRef(accountVersion);
  useEffect(() => {
    if (seenAccountVersion.current === accountVersion) return;
    seenAccountVersion.current = accountVersion;
    if (committing) return;
    void data
      .loadLists()
      .then((lists) => {
        if (!mounted.current) return;
        data.setMatching(lists.payees, matching.current.matches);
        data.setAccounts(lists.accounts);
      })
      .catch(() => undefined);
    // Runs on a version change only; `committing` is read at that moment.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountVersion]);

  const rowsLocked = committing || commitWaiting;

  // Embedded: the Import page's step bar follows the read, the review and the commit.
  const stage: ImportStage =
    step === "done" ? "done" : step === "review" && !loading ? "review" : "check";
  const onStageChange = embedded?.onStageChange;
  const onStageChangeRef = useRef(onStageChange);
  useEffect(() => {
    onStageChangeRef.current = onStageChange;
  });
  const reportedStage = useRef<ImportStage | null>(null);
  useEffect(() => {
    if (!isEmbedded || reportedStage.current === stage) return;
    reportedStage.current = stage;
    onStageChangeRef.current?.(stage);
  }, [isEmbedded, stage]);

  return (
    <ImportReviewView
      embedded={isEmbedded}
      step={step}
      error={error}
      onDismissError={() => setError(null)}
      checkError={data.checkError}
      onDismissCheckError={() => data.setCheckError(null)}
      statusMessage={statusMessage}
      onDismissStatus={() => setStatusMessage(null)}
      archiveNote={archiveNote}
      onDismissArchiveNote={() => setArchiveNote(null)}
      loading={loading}
      committing={committing}
      busyOrWaiting={loading || committing || commitWaiting}
      checking={data.checking}
      commitProgress={commitProgress}
      filePath={filePath}
      previousImport={previousImportByHash}
      workbookWarnings={workbookWarnings}
      unparsedCells={unparsedCells}
      unparsedColumns={unparsedColumnsOf(unparsed)}
      rows={rows}
      rowColumns={rowColumnsOf({
        hintId,
        rowsLocked,
        options,
        payees,
        payeeMatches: data.payeeMatches,
        ...edits,
        finishEdit: data.finishEdit,
      })}
      totalCents={totalCents}
      payeeProposals={payeeProposals}
      commitDisabled={commitDisabled}
      commitReasons={commitReasons}
      commitReasonId={commitReasonId}
      undecidedDuplicates={undecidedDuplicates}
      onChooseWorkbook={() => void chooseWorkbook()}
      onCheckDuplicates={() => void data.checkDuplicates()}
      onSkipAllDuplicates={() => updateRows(skipUndecided)}
      onCommit={() => void commitImport()}
    />
  );
}
