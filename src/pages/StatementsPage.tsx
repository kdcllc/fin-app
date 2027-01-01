/**
 * Statements page: choose an OFX / QFX / CSV / PDF bank statement, see its transactions at once,
 * pick the account to turn the same table into the editable import list, commit, and browse
 * import history with undo. Data access goes through `repos` and the core public entry only;
 * money is integer cents.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import {
  applyCsvMapping,
  archiveAccountLabel,
  archiveYear,
  commitStatementImport,
  csvMappingFitsTable,
  decodeStatementBytes,
  formatMoney,
  parseCsvTable,
  parseStatementFile,
  pdfBalanceGap,
  pdfBalanceState,
  pdfImportAllowed,
  pdfReviewReadiness,
  planStatementImport,
  recheckPdfBalance,
  savePdfLayout,
  splitPdfUnparsed,
  statementArchiveFileName,
  statementNameKey,
  suggestAccountForPdf,
  suggestAccountForStatement,
  suggestCounterpart,
  suggestCsvProfile,
  type AccountStatement,
  type CsvMapping,
  type CsvTable,
  type LedgerAccount,
  type LineDecision,
  type ParsedStatementFile,
  type Payee,
  type PdfImportRun,
  type PdfInstallKind,
  type PdfPort,
  type PdfSetupProbeResult,
  type PlanSuggestion,
  type ImportStage,
  type Repositories,
  type StatementKind,
  type StatementImportPlan,
  type UnparsedLine,
  statementPayeeName,
} from "../core";
import {
  ActionReason,
  Button,
  Card,
  Checkbox,
  Field,
  InlineAlert,
  PageHeader,
  Select,
  Spinner,
  Toast,
  TOAST_DURATION_MS,
  TOAST_LONG_DURATION_MS,
} from "../components";
import { HelpLink } from "../help";
import { readStatementFile } from "../statement-file";
import { downloadOcrModels, tauriPdfPort } from "../pdf-file";
import { useAccountChanges } from "../account-changes";
import { CsvMappingCard } from "./statements/CsvMappingCard";
import { StatementLinesTable } from "./statements/StatementLinesTable";
import { StatementImportHistory } from "./statements/StatementImportHistory";
import { StatementOverview } from "./statements/StatementOverview";
import { UnreadLines } from "./statements/UnreadLines";
import {
  emptyForm,
  formFromMapping,
  mappingFromForm,
  preselectCheckColumn,
  type CsvForm,
  type Delimiter,
} from "./statements/csv-form";
import {
  applyDirections,
  applyToSimilar,
  carryOver,
  directionsFor,
  isImportable,
  payeeNameKey,
  setByUser,
  similarLines,
  type LineAction,
  type LineChoice,
  type LineDirection,
  type NamedLine,
  type UserDirections,
} from "./statements/line-choices";
import { PdfReadDetails } from "./statements/pdf-import/PdfReadDetails";
import { PdfSetupHelp } from "./statements/pdf-import/PdfSetupHelp";
import {
  PDF_CHECK_LABELS,
  usePdfImport,
  type LlmConfig,
  type OcrModelsDownloader,
} from "./statements/pdf-import/usePdfImport";
import { archiveFeedback, archiveSource, type ArchiveOutcome } from "./import/archive-source";
import { archiveLabelFor, registerImportedStatement } from "../statement-library";
import { libraryErrorText } from "./statement-library/use-statement-library";
import type { EmbeddedImporterProps } from "./import-hub/embedded";

export interface StatementsPageProps {
  repos: Repositories;
  /** Preselects this account as the import target (absent: no preselection). */
  initialAccountId?: number;
  onBusyChange?: (busy: boolean) => void;
  /** Offers a Reconcile shortcut after importing a statement that carries a balance. */
  onReconcile?: (accountId: number) => void;
  pickStatementPath?: () => Promise<string | null>;
  readFile?: (path: string) => Promise<Uint8Array>;
  /** PDF access (defaults to the Tauri `pdf_*` / `ocr_*` commands). */
  pdfPort?: PdfPort;
  /**
   * Downloads the OCR models when a scan needs them. Defaults to the Tauri download only when
   * `pdfPort` is not given (a caller with its own port gets no automatic download).
   */
  downloadOcrModels?: OcrModelsDownloader;
  /** Which PDF-reader setup message to show when PDFium is missing (default from the build). */
  pdfInstall?: PdfInstallKind;
  /**
   * The configured model for reading PDFs. `undefined` probes the AI settings and Ollama;
   * `null` means no model is configured. `capabilities` is the model's capability list when
   * known (null/absent: assumed to read images).
   */
  llm?: LlmConfig | null;
  /** Probes the AI setup for a PDF; replaces the `llm` prop and the default probe. */
  pdfSetupProbe?: () => Promise<PdfSetupProbeResult>;
  /** Opens another page (e.g. `"settings"`); absent hides "Open AI settings". */
  onOpenPage?: (pageId: string, params?: { settingsTab?: string }) => void;
  /**
   * False while the page is kept mounted but hidden. On false -> true the accounts, import
   * history and, while a PDF is open, the AI setup are re-loaded (deferred while a PDF runs).
   */
  active?: boolean;
  /**
   * Runs the page inside the Import page: reads `paths[0]` at once, shows no page header, file
   * picker or import history, and reports its stage. Its `onBusyChange` and `onOpenPage` win
   * over the page's own.
   */
  embedded?: EmbeddedImporterProps;
}

export type { LlmConfig };

/** Bank or card sign for a target account: ASSET = bank, LIABILITY = card. */
function kindForAccount(account: LedgerAccount | undefined): StatementKind | null {
  if (account === undefined) return null;
  if (account.type === "ASSET") return "bank";
  if (account.type === "LIABILITY") return "card";
  return null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function basename(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

function statementLabel(s: AccountStatement): string {
  const key = s.key;
  const tail = key === null ? "" : key.acct_id.slice(-4);
  return `${key?.acct_type ?? "STATEMENT"} …${tail} (${s.lines.length} lines)`;
}

/**
 * A plan with the user's choices. It stays after the account or the statement changes, so the
 * next plan can carry the choices over.
 */
interface Review {
  /** The statement as read, before the user's directions. */
  base: AccountStatement;
  /** The statement the plan was made for. */
  statement: AccountStatement;
  accountId: number;
  /** The planning round the plan belongs to (see `planRound`). */
  round: number;
  plan: StatementImportPlan;
  choices: Record<string, LineChoice>;
  /** User-set categories cleared because they are the statement account now. */
  clearedCategories: number;
}

interface PlanFailure {
  statement: AccountStatement;
  accountId: number;
  message: string;
  dismissed: boolean;
}

/** The choices a plan suggests before the user sets anything. */
function suggestedChoices(plan: StatementImportPlan): Record<string, LineChoice> {
  const choices: Record<string, LineChoice> = {};
  for (const line of plan.lines) {
    choices[line.line_key] = {
      action: line.status === "match" ? "link" : "import",
      counterpart: String(line.suggestion.account_id),
      payee: line.payee_match.name ?? (line.payee === null ? "" : statementPayeeName(line.payee)),
    };
  }
  return choices;
}

/** The review for a new plan, keeping what the user set on the earlier one. */
function nextReview(
  prev: Review | null,
  next: Pick<Review, "base" | "statement" | "accountId" | "round" | "plan">,
  suggestFor: (payee: string) => PlanSuggestion | null,
): Review {
  const fresh = suggestedChoices(next.plan);
  if (prev === null) return { ...next, choices: fresh, clearedCategories: 0 };
  const sameAccount = prev.accountId === next.accountId;
  const carried = carryOver({
    oldLines: prev.plan.lines,
    oldChoices: prev.choices,
    newLines: next.plan.lines,
    fresh,
    newAccountId: next.accountId,
    suggestFor: sameAccount && prev.base === next.base ? "keep" : suggestFor,
  });
  return {
    ...next,
    choices: carried.choices,
    clearedCategories: (sameAccount ? prev.clearedCategories : 0) + carried.clearedCategories,
  };
}

function namedLines(plan: StatementImportPlan): NamedLine[] {
  return plan.lines.map((l) => ({
    line_key: l.line_key,
    status: l.status,
    nameKey: statementNameKey(l.payee),
  }));
}

/** Applies a mapping to a table; a throwing mapping comes back as a message, not an exception. */
function tryApplyMapping(
  table: CsvTable,
  form: CsvForm,
): { applied: { file: ParsedStatementFile; mapping: CsvMapping } | null; error: string | null } {
  const mapping = mappingFromForm(form);
  if (mapping === null) return { applied: null, error: null };
  try {
    return { applied: { file: applyCsvMapping(table, mapping), mapping }, error: null };
  } catch (e) {
    return { applied: null, error: errorMessage(e) };
  }
}

/** Every column index a mapping reads. */
function mappingColumns(m: CsvMapping): number[] {
  const cols = [m.date_column, m.description_column];
  if (m.memo_column !== null) cols.push(m.memo_column);
  if (m.amount.kind === "signed") cols.push(m.amount.column);
  else cols.push(m.amount.debit_column, m.amount.credit_column);
  return cols;
}

/**
 * The table split with a saved mapping's delimiter, and whether the mapping fits it. A mapping
 * that does not fit is still usable to prefill the form when the first row has every column it
 * reads; otherwise the table keeps its detected delimiter. One that fits is always usable: a
 * header row may be shorter than the rows below it.
 */
function savedLayoutTable(
  table: CsvTable,
  mapping: CsvMapping,
  headerSignature: string,
  bytes: Uint8Array,
): { table: CsvTable; fits: boolean; usable: boolean } {
  const resplit =
    mapping.delimiter !== table.delimiter
      ? parseCsvTable(decodeStatementBytes(bytes), mapping.delimiter)
      : table;
  const fits = csvMappingFitsTable(resplit, mapping, headerSignature);
  const first = resplit.rows[0];
  const usable =
    fits || (first !== undefined && mappingColumns(mapping).every((c) => c < first.length));
  return { table: usable ? resplit : table, fits, usable };
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

export function StatementsPage({
  repos,
  initialAccountId,
  onBusyChange: onBusyChangeProp,
  onReconcile,
  pickStatementPath,
  readFile,
  pdfPort: pdfPortProp,
  downloadOcrModels: downloadOcrModelsProp,
  pdfInstall,
  llm,
  pdfSetupProbe,
  onOpenPage: onOpenPageProp,
  active = true,
  embedded,
}: StatementsPageProps) {
  const isEmbedded = embedded !== undefined;
  const onBusyChange = embedded?.onBusyChange ?? onBusyChangeProp;
  const onOpenPage = embedded?.onOpenPage ?? onOpenPageProp;
  const [accounts, setAccounts] = useState<LedgerAccount[]>([]);
  const [fileName, setFileName] = useState<string | null>(null);
  const [sourcePath, setSourcePath] = useState<string | null>(null);
  const [archiveNote, setArchiveNote] = useState<{
    tone: "info" | "success" | "warning";
    text: string;
  } | null>(null);
  // Bumped whenever the archive note is replaced, so a late background archive result
  // never overwrites the note of a newer action.
  const archiveNoteSeq = useRef(0);
  const [revealError, setRevealError] = useState<string | null>(null);
  const [bytes, setBytes] = useState<Uint8Array | null>(null);
  const [contentHash, setContentHash] = useState("");
  const [format, setFormat] = useState<"ofx" | "csv" | "pdf" | null>(null);
  const [saveLayout, setSaveLayout] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const accountsRef = useRef<LedgerAccount[]>([]);

  function showArchiveNote(note: typeof archiveNote): number {
    archiveNoteSeq.current += 1;
    setArchiveNote(note);
    return archiveNoteSeq.current;
  }
  const mounted = useRef(true);
  const wasInactive = useRef(false);
  const refreshPending = useRef(false);
  // Bumped when another file is opened or another OFX statement is chosen, so a slow
  // suggestion or mapping reply for the earlier file is dropped.
  const fileSeq = useRef(0);
  // The chosen account as a ref too, so a late reply can tell it was replaced.
  const accountIdRef = useRef(initialAccountId === undefined ? "" : String(initialAccountId));
  // True once the user picked an account since the file or OFX statement last changed: a late
  // suggestion then never replaces the pick.
  const accountPickedRef = useRef(false);
  const [parsed, setParsed] = useState<ParsedStatementFile | null>(null);
  const [statementIndex, setStatementIndex] = useState(0);
  const [table, setTable] = useState<CsvTable | null>(null);
  const [form, setForm] = useState<CsvForm>(emptyForm(","));
  const [applied, setApplied] = useState<{ file: ParsedStatementFile; mapping: CsvMapping } | null>(
    null,
  );
  // The applied mapping as a ref too, so a late account reply sees the current one.
  const appliedRef = useRef<typeof applied>(null);
  // True once the user edited the mapping form since the file was opened.
  const formEditedRef = useRef(false);
  // A saved mapping was prefilled but does not fit this file.
  const [mappingMismatch, setMappingMismatch] = useState(false);
  const [accountId, setAccountId] = useState(
    initialAccountId === undefined ? "" : String(initialAccountId),
  );
  const [review, setReview] = useState<Review | null>(null);
  const [userDirections, setUserDirections] = useState<UserDirections | null>(null);
  const [planFailure, setPlanFailure] = useState<PlanFailure | null>(null);
  const [payees, setPayees] = useState<Payee[] | null>(null);
  // The newest category lookup per line; a reply for an older payee choice is dropped.
  const categoryLookups = useRef(new Map<string, number>());
  const categoryLookupSeq = useRef(0);
  // Lines waiting for a category lookup, with the account it was asked for.
  const [openLookups, setOpenLookups] = useState<ReadonlyMap<string, number>>(new Map());
  // Bumped when the book's imports changed (an undo), so an open file is planned again.
  const [planRound, setPlanRound] = useState(0);
  const importReasonId = useId();
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Bumped after an import or an archive, so the import history loads again.
  const [historyRound, setHistoryRound] = useState(0);
  const { notify: notifyTransactionChange, version: changes } = useAccountChanges();
  const [committed, setCommitted] = useState(false);
  const [reconcileOffer, setReconcileOffer] = useState<{ id: number; name: string } | null>(null);
  const pdfPort = pdfPortProp ?? tauriPdfPort;
  // The real app (no port given) downloads the OCR models itself; a fake port never reaches Tauri.
  const downloadOcr =
    downloadOcrModelsProp ?? (pdfPortProp === undefined ? downloadOcrModels : undefined);
  const pdf = usePdfImport({
    repos,
    pdfPort,
    llm,
    ...(pdfSetupProbe !== undefined ? { probe: pdfSetupProbe } : {}),
    ...(downloadOcr !== undefined ? { downloadOcr } : {}),
    ...(pdfInstall !== undefined ? { install: pdfInstall } : {}),
    onRunAdopted: adoptRun,
  });
  useEffect(() => {
    appliedRef.current = applied;
  }, [applied]);
  const pdfBusy = pdf.busy;
  const { setConfirmed } = pdf;
  const readOutcome = pdf.run?.outcome ?? null;

  const reloadHistory = () => setHistoryRound((n) => n + 1);

  // The import history loads itself (see `StatementImportHistory`).
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const all = await repos.ledger.listAccounts();
        if (cancelled) return;
        accountsRef.current = all;
        setAccounts(all);
      } catch (e) {
        if (!cancelled) setError(errorMessage(e));
      }
    })();
    return () => {
      cancelled = true;
    };
    // `changes`: an account renamed, closed or added on another page.
  }, [repos, refreshKey, changes]);

  // Loaded on its own: the page works without the payee list.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const rows = await repos.payees.list();
        if (!cancelled) setPayees(rows);
      } catch (e) {
        if (!cancelled) setError(errorMessage(e));
      }
    })();
    return () => {
      cancelled = true;
    };
    // `changes`: payees added, renamed, archived or deleted on another page.
  }, [repos, refreshKey, changes]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!active) {
      wasInactive.current = true;
      return;
    }
    if (wasInactive.current) {
      wasInactive.current = false;
      refreshPending.current = true;
    }
    // Returning during a PDF action or an import commit waits until it ends.
    if (refreshPending.current && !pdfBusy && !busy) {
      refreshPending.current = false;
      setRefreshKey((k) => k + 1);
    }
  }, [active, pdfBusy, busy]);

  // The refresh-on-reactivate path re-probes the AI setup, only while a PDF is open.
  const { refreshSetup } = pdf;
  useEffect(() => {
    if (refreshKey === 0) return;
    void refreshSetup();
  }, [refreshKey, refreshSetup]);

  const targetAccounts = accounts.filter(
    (a) => !a.placeholder && !a.archived && (a.type === "ASSET" || a.type === "LIABILITY"),
  );
  const targetId = accountId === "" ? null : Number(accountId);
  const payeeIds = useMemo(() => {
    const ids = new Map<string, number>();
    for (const p of payees ?? []) {
      const key = payeeNameKey(p.name);
      if (!ids.has(key)) ids.set(key, p.id);
    }
    return ids;
  }, [payees]);

  /** The statement as read. */
  const base: AccountStatement | null =
    format === "ofx"
      ? (parsed?.statements[statementIndex] ?? null)
      : format === "csv"
        ? (applied?.file.statements[0] ?? null)
        : format === "pdf"
          ? (readOutcome?.statement ?? null)
          : null;
  // The directions the user set are applied again whenever the statement is rebuilt.
  const directions = useMemo(
    () => (base === null ? {} : directionsFor(base, userDirections)),
    [base, userDirections],
  );
  const statement = useMemo(
    () => (base === null ? null : applyDirections(base, directions)),
    [base, directions],
  );
  const outcome = useMemo(
    () =>
      readOutcome !== null && statement !== null && statement !== base
        ? recheckPdfBalance(readOutcome, statement)
        : readOutcome,
    [readOutcome, base, statement],
  );

  // A review counts for its account and the statement as read. It stays on screen while the plan
  // is made again for a switched line, but only a current plan can be imported.
  const activeReview =
    review !== null && review.base === base && review.accountId === targetId ? review : null;
  const plan = activeReview?.plan ?? null;
  // Whether the plan's statement balance is already the newest one on record for the account
  // (looked up per plan, so a plan never shows the answer of an older one).
  const [balanceCheck, setBalanceCheck] = useState<{
    plan: StatementImportPlan;
    recorded: boolean;
  } | null>(null);
  useEffect(() => {
    const balance = plan?.ledger_balance ?? null;
    if (plan === null || balance === null) return;
    let live = true;
    repos.statements
      .latestStatementBalance(plan.account_id)
      .then((last) => {
        if (!live) return;
        const recorded =
          last !== null && last.amount_cents === balance.amount_cents && last.date === balance.date;
        setBalanceCheck({ plan, recorded });
      })
      .catch(() => {
        if (live) setBalanceCheck({ plan, recorded: false });
      });
    return () => {
      live = false;
    };
  }, [plan, repos]);
  const planCurrent =
    activeReview !== null &&
    activeReview.statement === statement &&
    activeReview.round === planRound;
  const activeFailure =
    planFailure !== null &&
    planFailure.statement === statement &&
    planFailure.accountId === targetId
      ? planFailure
      : null;

  // The latest values for the planning effect and the line handlers. Planning must run only when
  // the statement or the account changes (reloading accounts or history never re-plans).
  const current = {
    repos,
    format,
    fileName,
    contentHash,
    base,
    directions,
    outcome,
    applied,
    table,
    committed,
    review,
    payeeIds,
  };
  const latest = useRef(current);
  useEffect(() => {
    latest.current = current;
  });

  useEffect(() => {
    if (statement === null || targetId === null) return;
    const cur = latest.current;
    const planBase = cur.base;
    if (cur.committed || cur.fileName === null || planBase === null) return;
    if (
      cur.review !== null &&
      cur.review.statement === statement &&
      cur.review.accountId === targetId &&
      cur.review.round === planRound
    ) {
      return;
    }
    let pdfMeta: StatementImportPlan["pdf"];
    if (cur.format === "pdf") {
      if (cur.outcome === null) return;
      const opening = cur.outcome.statement?.opening_balance ?? null;
      pdfMeta = {
        method: cur.outcome.method,
        opening_balance_cents: opening === null ? null : opening.amount_cents,
        opening_balance_date: opening === null ? null : opening.date,
        checks: cur.outcome.gate ?? { ok: false, checks: [] },
      };
    }
    let cancelled = false;
    void (async () => {
      try {
        const next = await planStatementImport(cur.repos, {
          account_id: targetId,
          format: cur.format ?? "ofx",
          source_file: cur.fileName as string,
          content_hash:
            cur.format === "pdf" && cur.outcome !== null
              ? cur.outcome.content_hash
              : cur.contentHash,
          statement,
          ...(pdfMeta !== undefined ? { pdf: pdfMeta } : {}),
          csv_profile:
            cur.format === "csv" && cur.applied !== null && cur.table !== null
              ? {
                  header_signature: cur.applied.mapping.has_header
                    ? cur.table.header_signature
                    : "",
                  mapping: cur.applied.mapping,
                }
              : null,
        });
        // A payee the user set keeps its own category suggestion on the new account.
        const before = latest.current.review;
        const suggestions = new Map<number | null, PlanSuggestion>();
        if (before !== null && (before.accountId !== targetId || before.base !== planBase)) {
          const ids = new Set<number | null>();
          for (const choice of Object.values(before.choices)) {
            if (choice.set?.payee !== true) continue;
            ids.add(latest.current.payeeIds.get(payeeNameKey(choice.payee)) ?? null);
          }
          await Promise.all(
            [...ids].map(async (id) => {
              suggestions.set(id, await suggestCounterpart(cur.repos, id, targetId));
            }),
          );
        }
        if (cancelled || !mounted.current) return;
        const ids = latest.current.payeeIds;
        const suggestFor = (payee: string) =>
          suggestions.get(ids.get(payeeNameKey(payee)) ?? null) ?? null;
        setPlanFailure(null);
        setReview((prev) =>
          nextReview(
            prev,
            { base: planBase, statement, accountId: targetId, round: planRound, plan: next },
            suggestFor,
          ),
        );
      } catch (e) {
        if (cancelled || !mounted.current) return;
        setPlanFailure({
          statement,
          accountId: targetId,
          message: errorMessage(e),
          dismissed: false,
        });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [statement, targetId, repos, planRound]);

  function clearPlan() {
    setReview(null);
    setPlanFailure(null);
    setUserDirections(null);
    categoryLookups.current.clear();
    setOpenLookups(new Map());
  }

  function resetPdf() {
    pdf.reset();
    setSaveLayout(false);
  }

  /** The account a newly opened file starts with: the preselected one, or none. */
  const presetAccountId = initialAccountId === undefined ? "" : String(initialAccountId);

  /** Sets the account (state and ref together). */
  function applyAccountId(value: string) {
    accountIdRef.current = value;
    setAccountId(value);
  }

  /** Sets the target account; for a PDF the account's kind re-assembles a vision result. */
  function selectAccount(value: string, kindSource: LedgerAccount[] = accountsRef.current) {
    applyAccountId(value);
    pdf.setKind(
      value === "" ? null : kindForAccount(kindSource.find((a) => a.id === Number(value))),
    );
  }

  // A kept earlier result keeps the plan and the edits: nothing is cleared here, and the
  // planning effect plans again only when the statement object really changed.
  function adoptRun(next: PdfImportRun) {
    if (!mounted.current) return;
    setSaveLayout(next.outcome.method === "layout_ai");
    // A pick the user made stays through a retry; only an empty choice is suggested for.
    if (
      next.outcome.statement === null ||
      accountIdRef.current !== "" ||
      accountPickedRef.current
    ) {
      return;
    }
    const seq = fileSeq.current;
    void suggestAccountForPdf(repos, next.outcome.fingerprint)
      .then((id) => {
        if (id === null || !mounted.current) return;
        if (seq !== fileSeq.current || accountIdRef.current !== "") return;
        selectAccount(String(id));
      })
      .catch((e: unknown) => {
        if (mounted.current) setError(errorMessage(e));
      });
  }

  async function handleChoosePdf(path: string, name: string) {
    clearPlan();
    setApplied(null);
    setParsed(null);
    setTable(null);
    setBytes(null);
    setFormat("pdf");
    setMappingMismatch(false);
    setFileName(name);
    setSourcePath(path);
    setContentHash("");
    setStatementIndex(0);
    setSaveLayout(false);
    setCommitted(false);
    applyAccountId(presetAccountId);
    accountPickedRef.current = presetAccountId !== "";
    await pdf.open(path);
  }

  async function handleChoose() {
    let path: string | null | undefined;
    try {
      path = await (pickStatementPath
        ? pickStatementPath()
        : open({
            multiple: false,
            directory: false,
            title: "Choose a bank statement",
            filters: [{ name: "Bank statement", extensions: ["ofx", "qfx", "csv", "pdf"] }],
          }));
    } catch (e) {
      if (mounted.current) setError(errorMessage(e));
      return;
    }
    if (path === null || path === undefined) return;
    await openStatementPath(path);
  }

  /** Reads a chosen statement file: PDF through the PDF import, OFX / QFX / CSV here. */
  async function openStatementPath(path: string) {
    let seq: number | null = null;
    try {
      setError(null);
      setStatus(null);
      showArchiveNote(null);
      setReconcileOffer(null);
      fileSeq.current += 1;
      seq = fileSeq.current;
      const name = basename(path);
      if (name.toLowerCase().endsWith(".pdf")) {
        await handleChoosePdf(path, name);
        return;
      }
      const data = await (readFile ?? readStatementFile)(path);
      const result = await parseStatementFile(name, data);
      if (!mounted.current || seq !== fileSeq.current) return;
      if (result.kind === "ofx") {
        fileSeq.current += 1;
        seq = fileSeq.current;
        clearPlan();
        resetPdf();
        setApplied(null);
        setFileName(name);
        setSourcePath(path);
        setBytes(data);
        setContentHash(result.content_hash);
        setStatementIndex(0);
        setCommitted(false);
        applyAccountId(presetAccountId);
        setMappingMismatch(false);
        accountPickedRef.current = presetAccountId !== "";
        setFormat("ofx");
        setParsed(result.parsed);
        setTable(null);
        const first = result.parsed.statements[0];
        if (first === undefined) {
          setError("This file contains no statements.");
          return;
        }
        const suggested = await suggestAccountForStatement(repos, first);
        if (!mounted.current || seq !== fileSeq.current) return;
        if (accountPickedRef.current) return;
        applyAccountId(suggested === null ? "" : String(suggested));
      } else {
        let next = result.table;
        let nextForm = emptyForm(result.table.delimiter);
        let nextAccount = "";
        let nextApplied: { file: ParsedStatementFile; mapping: CsvMapping } | null = null;
        let applyError: string | null = null;
        const profile = await suggestCsvProfile(repos, result.table);
        if (!mounted.current || seq !== fileSeq.current) return;
        let nextMismatch = false;
        if (profile !== null) {
          const saved = savedLayoutTable(
            result.table,
            profile.mapping,
            result.table.header_signature,
            data,
          );
          next = saved.table;
          if (saved.usable) nextForm = formFromMapping(profile.mapping);
          // A saved mapping that fits is applied at once; one that throws leaves the card open.
          // One that does not fit only prefills the form: nothing applied, no account chosen.
          if (saved.fits) {
            nextAccount = String(profile.account_id);
            ({ applied: nextApplied, error: applyError } = tryApplyMapping(next, nextForm));
          } else {
            nextMismatch = true;
          }
        }
        // A check number column is preselected before a saved mapping is applied.
        nextForm = preselectCheckColumn(nextForm, next.rows[0]);
        if (nextApplied !== null) {
          ({ applied: nextApplied, error: applyError } = tryApplyMapping(next, nextForm));
        }
        // The new file is about to be shown: replies that belong to the earlier one are dropped.
        fileSeq.current += 1;
        seq = fileSeq.current;
        clearPlan();
        resetPdf();
        setFileName(name);
        setSourcePath(path);
        setBytes(data);
        setContentHash(result.content_hash);
        setStatementIndex(0);
        setCommitted(false);
        setFormat("csv");
        setParsed(null);
        setTable(next);
        setForm(nextForm);
        setApplied(nextApplied);
        setMappingMismatch(nextMismatch);
        formEditedRef.current = false;
        applyAccountId(nextAccount);
        if (applyError !== null) setError(applyError);
      }
    } catch (e) {
      if (mounted.current && (seq === null || seq === fileSeq.current)) setError(errorMessage(e));
    }
  }

  /** Embedded: forgets the earlier file at once, so a new one never shows the old one's lines. */
  function resetForEmbeddedFile() {
    fileSeq.current += 1;
    clearPlan();
    resetPdf();
    setError(null);
    setStatus(null);
    showArchiveNote(null);
    setRevealError(null);
    setReconcileOffer(null);
    setFileName(null);
    setSourcePath(null);
    setBytes(null);
    setContentHash("");
    setFormat(null);
    setParsed(null);
    setTable(null);
    setApplied(null);
    setMappingMismatch(false);
    setStatementIndex(0);
    setCommitted(false);
    applyAccountId(presetAccountId);
    accountPickedRef.current = presetAccountId !== "";
  }

  // The newest open function, for the effect below that runs only when the chosen paths change.
  const openEmbeddedRef = useRef<(path: string | null) => void>(() => {});
  useEffect(() => {
    openEmbeddedRef.current = (path: string | null) => {
      resetForEmbeddedFile();
      if (path !== null) void openStatementPath(path);
    };
  });
  const embeddedKey = embedded === undefined ? null : embedded.paths.join("\n");
  const embeddedPath = embedded?.paths[0] ?? null;
  useEffect(() => {
    if (embeddedKey === null) return;
    openEmbeddedRef.current(embeddedPath);
  }, [embeddedKey, embeddedPath]);

  function handleStatementChange(index: number) {
    clearPlan();
    setStatementIndex(index);
    accountPickedRef.current = false;
    fileSeq.current += 1;
    const seq = fileSeq.current;
    const s = parsed?.statements[index];
    if (s === undefined) return;
    void suggestAccountForStatement(repos, s)
      .then((id) => {
        if (!mounted.current || seq !== fileSeq.current || accountPickedRef.current) return;
        applyAccountId(id === null ? "" : String(id));
      })
      .catch((e: unknown) => {
        if (mounted.current) setError(errorMessage(e));
      });
  }

  async function handleAccountChange(value: string) {
    accountPickedRef.current = true;
    selectAccount(value, accounts);
    if (format !== "csv" || value === "" || bytes === null || table === null) return;
    const seq = fileSeq.current;
    let saved: Awaited<ReturnType<Repositories["statements"]["getCsvProfile"]>>;
    try {
      saved = await repos.statements.getCsvProfile(Number(value));
    } catch (e) {
      if (mounted.current && seq === fileSeq.current && accountIdRef.current === value) {
        setError(errorMessage(e));
      }
      return;
    }
    // No saved mapping keeps an applied one; a reply for another account or file is dropped.
    if (saved === null || !mounted.current) return;
    if (seq !== fileSeq.current || accountIdRef.current !== value) return;
    try {
      const layout = savedLayoutTable(table, saved.mapping, saved.header_signature, bytes);
      const nextTable = layout.table;
      const nextForm = preselectCheckColumn(formFromMapping(saved.mapping), nextTable.rows[0]);
      if (layout.fits) {
        const result = tryApplyMapping(nextTable, nextForm);
        setTable(nextTable);
        setForm(nextForm);
        setApplied(result.applied);
        setMappingMismatch(false);
        setError(result.error);
      } else if (appliedRef.current === null && !formEditedRef.current) {
        // Nothing applied and the form untouched: only prefill it and say it may not fit.
        // A mapping whose columns the file lacks leaves the table and the form as they are.
        if (layout.usable) {
          setTable(nextTable);
          setForm(nextForm);
        }
        setMappingMismatch(true);
      }
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  function editForm(patch: Partial<CsvForm>, rows: string[][] | undefined = table?.rows) {
    formEditedRef.current = true;
    setForm((f) =>
      preselectCheckColumn(
        { ...f, ...patch, ...("checkColumn" in patch ? { checkChosen: true } : {}) },
        rows?.[0],
      ),
    );
    setApplied(null);
  }

  function handleDelimiterChange(delimiter: Delimiter) {
    editForm({ delimiter });
    if (bytes !== null && table !== null && delimiter !== table.delimiter) {
      try {
        const resplit = parseCsvTable(decodeStatementBytes(bytes), delimiter);
        setTable(resplit);
        setForm((f) => preselectCheckColumn(f, resplit.rows[0]));
      } catch (e) {
        setError(errorMessage(e));
      }
    }
  }

  function handleApplyMapping() {
    setError(null);
    setMappingMismatch(false);
    const mapping = mappingFromForm(form);
    if (mapping === null || table === null) {
      setError("Choose the date, date format, description and amount columns.");
      return;
    }
    try {
      setApplied({ file: applyCsvMapping(table, mapping), mapping });
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  /** Changes the choice of one line of the review on screen. */
  const editChoice = useCallback((key: string, edit: (choice: LineChoice) => LineChoice) => {
    setReview((r) => {
      const choice = r?.choices[key];
      if (r === null || choice === undefined) return r;
      return { ...r, choices: { ...r.choices, [key]: edit(choice) } };
    });
  }, []);

  /**
   * Suggests the category of a chosen payee on lines whose category the user did not set. Text
   * that names no existing payee gets Uncategorized, never the category of another payee.
   */
  const refreshCategories = useCallback(async (keys: string[], payee: string) => {
    const { repos: r, payeeIds: ids, review: shown } = latest.current;
    const id = ids.get(payeeNameKey(payee)) ?? null;
    const token = (categoryLookupSeq.current += 1);
    const lookups = categoryLookups.current;
    for (const key of keys) lookups.set(key, token);
    const closeLookups = (done: string[]) =>
      setOpenLookups((open) => {
        if (!done.some((key) => open.has(key))) return open;
        const next = new Map(open);
        for (const key of done) next.delete(key);
        return next;
      });
    if (shown === null) return;
    const account = shown.accountId;
    setOpenLookups((open) => new Map([...open, ...keys.map((key) => [key, account] as const)]));
    try {
      const suggestion = await suggestCounterpart(r, id, account);
      const live = keys.filter((key) => lookups.get(key) === token);
      if (!mounted.current || live.length === 0) return;
      setReview((prev) => {
        if (prev === null || prev.accountId !== account) return prev;
        const choices = { ...prev.choices };
        for (const key of live) {
          const choice = choices[key];
          if (choice === undefined || choice.set?.category === true) continue;
          choices[key] = { ...choice, counterpart: String(suggestion.account_id), suggestion };
        }
        return { ...prev, choices };
      });
    } catch (e) {
      if (mounted.current && keys.some((key) => lookups.get(key) === token)) {
        setError(errorMessage(e));
      }
    } finally {
      // A newer lookup of the line stays open.
      if (mounted.current) closeLookups(keys.filter((key) => lookups.get(key) === token));
    }
  }, []);

  const handlePayee = useCallback(
    (key: string, text: string) => {
      editChoice(key, (c) => setByUser(c, "payee", { payee: text }));
      void refreshCategories([key], text);
    },
    [editChoice, refreshCategories],
  );
  const handleCategory = useCallback(
    (key: string, id: number) =>
      editChoice(key, (c) => setByUser(c, "category", { counterpart: String(id) })),
    [editChoice],
  );
  const handleAction = useCallback(
    (key: string, action: LineAction) => {
      const line = latest.current.review?.plan.lines.find((l) => l.line_key === key);
      const importedOver = line?.match?.transaction_id ?? null;
      editChoice(key, (c) => setByUser(c, "action", { action, importedOver }));
    },
    [editChoice],
  );
  const handleDirection = useCallback(
    (key: string, direction: LineDirection) => {
      const { base: lines, directions: set } = latest.current;
      if (lines === null) return;
      setUserDirections({ lines: lines.lines, byKey: { ...set, [key]: direction } });
      // The lines changed, so the user has to check them again.
      setConfirmed(false);
    },
    [setConfirmed],
  );
  const handleApplySimilar = useCallback(
    (key: string) => {
      const shown = latest.current.review;
      if (shown === null) return;
      const lines = namedLines(shown.plan);
      const source = shown.choices[key];
      const withNewPayee =
        source?.set?.payee === true
          ? similarLines(lines, shown.choices, key).filter(
              (k) => shown.choices[k]?.set?.payee !== true,
            )
          : [];
      setReview((r) => (r === null ? r : { ...r, choices: applyToSimilar(lines, r.choices, key) }));
      if (withNewPayee.length > 0) void refreshCategories(withNewPayee, source.payee);
    },
    [refreshCategories],
  );

  const choices = activeReview?.choices ?? {};
  const reviewable = plan?.lines.filter(isImportable) ?? [];
  const importCount = reviewable.filter((l) => choices[l.line_key]?.action !== "ignore").length;
  const lookingUpCategory = [...openLookups.values()].some((id) => id === targetId);
  // A statement balance alone is worth recording: it starts a reconcile.
  const balanceRecorded = plan !== null && balanceCheck?.plan === plan && balanceCheck.recorded;
  // Until the lookup answers, the balance-only button stays off rather than offering a repeat.
  const balanceUnknown =
    plan !== null &&
    plan.ledger_balance !== null &&
    reviewable.length === 0 &&
    balanceCheck?.plan !== plan;
  const nothingToImport =
    plan === null ||
    !planCurrent ||
    reviewable.length > 0 ||
    (plan.ledger_balance !== null && !balanceRecorded)
      ? null
      : plan.lines.length === 0
        ? `This statement has no transactions to import${balanceRecorded ? ", and its balance is already recorded" : ""}.`
        : `Every line was imported or skipped before${balanceRecorded ? ", and the statement balance is already recorded" : ""}.`;
  const commitLabel =
    plan === null
      ? "Import"
      : importCount > 0 ||
          (reviewable.length === 0 && (plan.ledger_balance === null || balanceRecorded))
        ? `Import ${importCount} ${plural(importCount, "transaction", "transactions")}`
        : reviewable.length > 0
          ? `Save ${reviewable.length} skipped ${plural(reviewable.length, "line", "lines")}`
          : "Record statement balance";

  async function handleCommit() {
    if (
      plan === null ||
      !planCurrent ||
      lookingUpCategory ||
      nothingToImport !== null ||
      balanceUnknown
    )
      return;
    const lines: Record<string, LineDecision> = {};
    for (const line of reviewable) {
      const c = choices[line.line_key];
      if (c === undefined) continue;
      if (c.action === "ignore") lines[line.line_key] = { action: "ignore" };
      else if (c.action === "link") lines[line.line_key] = { action: "link" };
      else {
        lines[line.line_key] = {
          action: "import",
          counterpart_account_id: Number(c.counterpart),
          payee_name: c.payee.trim() === "" ? null : c.payee,
          ...(c.set?.payee === true ? { payee_set_by_user: true } : {}),
        };
      }
    }
    setBusy(true);
    onBusyChange?.(true);
    setError(null);
    setStatus(null);
    try {
      const committedPlan: StatementImportPlan =
        plan.pdf !== undefined
          ? { ...plan, pdf: { ...plan.pdf, confirmed_by_user: pdf.confirmed } }
          : plan;
      const result = await commitStatementImport(repos, committedPlan, { lines });
      notifyTransactionChange();
      setStatus(
        `Imported ${result.created_count}, linked ${result.linked_count}, skipped ${
          result.ignored_count + result.skipped_count
        }, not read ${result.unparsed_count}.`,
      );
      if (plan.ledger_balance !== null && onReconcile) {
        const name = accounts.find((a) => a.id === plan.account_id)?.name ?? "account";
        setReconcileOffer({ id: plan.account_id, name });
      }
      if (
        format === "pdf" &&
        saveLayout &&
        readOutcome?.status === "ok" &&
        readOutcome.method !== "vision"
      ) {
        try {
          await savePdfLayout(repos, {
            fingerprint: readOutcome.fingerprint,
            account_id: plan.account_id,
            name: fileName ?? "PDF statement",
            layout: readOutcome.layout,
            source: readOutcome.method === "layout_ai" ? "layout_ai" : "heuristic",
          });
        } catch (e) {
          setError(`Imported, but the layout could not be saved: ${errorMessage(e)}`);
        }
      }
      if (sourcePath !== null) {
        // The import is already committed: copy the source file in the background so a large
        // file never holds the post-commit UI; the note and history update when it finishes.
        const accountName = accounts.find((a) => a.id === plan.account_id)?.name ?? null;
        const seq = showArchiveNote({ tone: "info", text: "Archiving the source file…" });
        const originalName = sourcePath.slice(
          Math.max(sourcePath.lastIndexOf("/"), sourcePath.lastIndexOf("\\")) + 1,
        );
        const targetName = statementArchiveFileName(
          archiveAccountLabel(accountName),
          plan.period_end,
          originalName,
        );
        let registerWarning: string | null = null;
        // The folder label is collision-safe: two accounts whose names sanitize alike never share one.
        void archiveLabelFor(repos, plan.account_id, accountName ?? "")
          .then((folderLabel) =>
            archiveSource({
              sourcePath,
              accountLabel: folderLabel,
              year: archiveYear(plan.period_end, null, new Date()),
              ...(targetName !== originalName ? { targetName } : {}),
              record: async (archive) => {
                await repos.statements.setArchive(result.import_id, archive);
                // Registered here so it never depends on the page still being mounted. An error is
                // caught: it must not escape, or the archive would be reported as failed.
                try {
                  await registerImportedStatement({
                    repos,
                    importId: result.import_id,
                    accountId: plan.account_id,
                    archivedPath: archive.archived_path,
                    sha256: archive.archived_sha256,
                    periodEnd: plan.period_end,
                  });
                } catch (e) {
                  registerWarning = `Imported and archived, but the statement could not be added to the library: ${libraryErrorText(e)}`;
                }
              },
            }),
          )
          .catch((e: unknown): ArchiveOutcome => ({
            kind: "failed",
            reason: e instanceof Error ? e.message : String(e),
          }))
          .then((outcome) => {
            if (!mounted.current) return;
            const feedback =
              outcome.kind === "archived" && registerWarning !== null
                ? { tone: "warning" as const, text: registerWarning }
                : archiveFeedback(outcome);
            if (archiveNoteSeq.current === seq) setArchiveNote(feedback);
            if (outcome.kind === "archived") reloadHistory();
          });
      }
      // Committed first, so the cleared plan is never planned again.
      setCommitted(true);
      clearPlan();
      reloadHistory();
      // The import may have created payees.
      setPayees(await repos.payees.list());
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
      onBusyChange?.(false);
    }
  }

  // Unread text: the plan's rows once it exists (planning moves zero-amount and duplicate lines
  // there), the parsed statement's rows before that, plus the file-level rows of OFX and QFX.
  const unparsedRows: UnparsedLine[] =
    format === "pdf"
      ? plan !== null
        ? plan.unparsed
        : (outcome?.unparsed ?? [])
      : [
          ...(parsed?.file_unparsed ?? []),
          ...(plan !== null ? plan.unparsed : (statement?.unparsed ?? [])),
        ];
  const unreadSplit =
    format === "pdf" && outcome !== null
      ? splitPdfUnparsed(outcome.method, unparsedRows)
      : format === "pdf"
        ? { attention: [] as UnparsedLine[], other: unparsedRows }
        : { attention: unparsedRows, other: [] as UnparsedLine[] };
  const attentionTitle =
    format === "pdf" ? "These lines may be missed transactions" : "These rows could not be read";

  const counts = { new: 0, match: 0, already_imported: 0, ignored_before: 0 };
  for (const l of plan?.lines ?? []) counts[l.status] += 1;
  const countParts = [
    counts.new > 0 ? `${counts.new} new` : null,
    counts.match > 0 ? `${counts.match} matching` : null,
    counts.already_imported > 0 ? `${counts.already_imported} already imported` : null,
    counts.ignored_before > 0 ? `${counts.ignored_before} skipped before` : null,
  ].filter((part): part is string => part !== null);

  const oppositeCount = plan?.opposite_direction_count ?? 0;
  // Lines that can still be switched; before planning that is every line.
  const uncertainCount = (plan !== null ? reviewable : (statement?.lines ?? [])).filter(
    (l) => l.direction_uncertain === true && directions[l.line_key] === undefined,
  ).length;

  /** `<check label>: <detail>` for every failed check the headline and attention block do not show. */
  const overviewWarnings =
    format === "pdf" && outcome?.gate != null
      ? outcome.gate.checks
          .filter((c) => !c.ok && c.id !== "balance_equation" && c.id !== "coverage")
          .map((c) => `${PDF_CHECK_LABELS[c.id]}: ${c.detail}`)
      : [];

  const readiness = pdfReviewReadiness(outcome);
  const pdfBalance = format === "pdf" ? pdfBalanceState(outcome) : null;
  const pdfBlocked = format === "pdf" && readiness.level === "blocked";
  const balanceGap = format === "pdf" ? pdfBalanceGap(outcome) : null;
  const checkNote =
    format === "pdf" && statement !== null && pdfBalance !== null && pdfBalance !== "match"
      ? pdfBalance === "unknown"
        ? "The opening or closing balance was not found. Check the rows, then tick the box above Import."
        : balanceGap !== null
          ? `With the opening balance, the transactions add up to ${formatMoney(balanceGap.expected_cents).display}, but the statement says ${formatMoney(balanceGap.stated_cents).display}. Check the rows, then tick the box above Import.`
          : "Check the rows against your statement, then tick the box above Import."
      : null;
  const pdfCancelled = pdf.error === "Cancelled";
  const showPicker =
    !committed &&
    !pdfBusy &&
    ((format === "csv" && table !== null) ||
      ((format === "ofx" || format === "pdf") && statement !== null));
  const showOverview = fileName !== null && !committed;

  // Embedded: the Import page's step bar follows the account choice, the review and the commit.
  const stage: ImportStage = committed
    ? "done"
    : statement !== null && targetId !== null && !pdfBusy
      ? "review"
      : "check";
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

  /** The AI setup help; with rows read it sits inside Details, otherwise on the page. */
  const aiSetupHelp =
    pdf.setupMessage !== null && (pdfBlocked || pdfBalance !== "match") ? (
      <PdfSetupHelp
        message={pdf.setupMessage}
        onCheckAgain={() => void pdf.checkAgain()}
        {...(onOpenPage !== undefined
          ? { onOpenSettings: () => onOpenPage("settings", { settingsTab: "ai" }) }
          : {})}
        checking={pdf.checking}
      />
    ) : null;
  const pdfSetupWithHelp =
    aiSetupHelp !== null ? (
      <>
        {aiSetupHelp}
        <div>
          <HelpLink topic="import-statement-pdf" label="Help with PDF statements" />
        </div>
      </>
    ) : null;

  /** What the PDF read left behind: a failure, a cancel, setup help, Read again. */
  function pdfNotice() {
    if (format !== "pdf" || pdfBusy) return null;
    const keptMethod = outcome?.method ?? "text";
    const setupHelp = pdfSetupWithHelp;
    if (pdfBlocked) {
      return (
        <>
          {pdfCancelled ? (
            <InlineAlert tone="warning">Reading was cancelled.</InlineAlert>
          ) : (
            <InlineAlert tone="error">{pdf.error ?? readiness.reason}</InlineAlert>
          )}
          {setupHelp}
          {pdf.canReadAgain && (
            <div className="statements-pdf__actions">
              <Button onClick={() => void pdf.readAgain()}>Read again</Button>
            </div>
          )}
        </>
      );
    }
    return (
      <>
        {pdf.error !== null && (
          <InlineAlert tone="warning">
            {pdfCancelled
              ? "Reading was cancelled. The earlier result was kept."
              : `${
                  keptMethod === "text"
                    ? "The AI model could not read this PDF, so the text in the file was used."
                    : "Reading again did not work, so the earlier result was kept."
                } ${pdf.error}`}
          </InlineAlert>
        )}
      </>
    );
  }
  const chooseButton = (
    <Button
      variant={reconcileOffer !== null && onReconcile ? "secondary" : "primary"}
      disabled={busy}
      onClick={() => void handleChoose()}
    >
      Choose statement file…
    </Button>
  );

  return (
    <section className={isEmbedded ? "statements-page" : "page statements-page"}>
      {!isEmbedded && (
        <PageHeader
          title="Statements"
          subtitle="Choose a bank statement, pick the account, then import."
          actions={<HelpLink topic="import-statement" />}
        />
      )}

      {error !== null && (
        <InlineAlert tone="error" onDismiss={() => setError(null)}>
          {error}
        </InlineAlert>
      )}
      {activeFailure !== null && !activeFailure.dismissed && !committed && (
        <InlineAlert
          tone="error"
          onDismiss={() => setPlanFailure({ ...activeFailure, dismissed: true })}
        >
          {activeFailure.message}
        </InlineAlert>
      )}
      <Toast
        message={status}
        durationMs={/\d/.test(status ?? "") ? TOAST_LONG_DURATION_MS : TOAST_DURATION_MS}
        onDismiss={() => setStatus(null)}
      />
      <Toast
        message={archiveNote?.tone === "success" ? archiveNote.text : null}
        durationMs={TOAST_LONG_DURATION_MS}
        onDismiss={() => showArchiveNote(null)}
      />
      {archiveNote !== null && archiveNote.tone !== "success" && (
        <InlineAlert
          tone={archiveNote.tone}
          {...(archiveNote.tone === "warning" ? { onDismiss: () => showArchiveNote(null) } : {})}
        >
          {archiveNote.text}
        </InlineAlert>
      )}
      {revealError !== null && (
        <InlineAlert tone="error" onDismiss={() => setRevealError(null)}>
          {revealError}
        </InlineAlert>
      )}
      {reconcileOffer !== null && onReconcile && (
        <div>
          <Button variant="primary" onClick={() => onReconcile(reconcileOffer.id)}>
            {`Reconcile ${reconcileOffer.name}`}
          </Button>
        </div>
      )}

      {isEmbedded && fileName === null && !committed && error === null && (
        <Spinner label="Reading the statement" />
      )}

      {!showOverview && !isEmbedded && (
        <Card title="Statement file">
          <div className="statements-file">
            {chooseButton}
            <span>PDF, OFX, QFX or CSV. Files are read on this computer.</span>
          </div>
        </Card>
      )}

      {showOverview && (
        <StatementOverview
          fileName={fileName}
          onChangeFile={isEmbedded ? undefined : () => void handleChoose()}
          changeDisabled={busy || isEmbedded}
          lineCount={statement === null ? null : statement.lines.length}
          period={
            statement !== null && statement.period_start !== null && statement.period_end !== null
              ? { start: statement.period_start, end: statement.period_end }
              : null
          }
          openingCents={statement?.opening_balance?.amount_cents ?? null}
          closingCents={statement?.ledger_balance?.amount_cents ?? null}
          balance={pdfBalance}
          checkNote={checkNote}
          attentionCount={unreadSplit.attention.length}
          warnings={overviewWarnings}
          busy={
            format === "pdf" && pdfBusy
              ? {
                  text: pdf.statusText,
                  elapsedSeconds: pdf.elapsedSeconds,
                  ...(pdf.canCancel ? { onCancel: pdf.cancel } : {}),
                }
              : null
          }
        >
          {format === "ofx" && parsed !== null && parsed.statements.length > 1 && (
            <Field label="Statement" className="statements-field">
              {(props) => (
                <Select
                  {...props}
                  value={String(statementIndex)}
                  onChange={(e) => handleStatementChange(Number(e.target.value))}
                >
                  {parsed.statements.map((s, i) => (
                    <option key={i} value={String(i)}>
                      {statementLabel(s)}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          )}
          {pdfNotice()}
        </StatementOverview>
      )}

      {!committed && format === "csv" && table !== null && (
        <div>
          <HelpLink topic="import-statement-csv" label="Help with CSV columns" />
        </div>
      )}
      {!committed && format === "csv" && table !== null && (
        <CsvMappingCard
          key={contentHash}
          table={table}
          form={form}
          onEdit={editForm}
          onDelimiterChange={handleDelimiterChange}
          onApply={handleApplyMapping}
          applied={applied !== null}
          mismatch={mappingMismatch}
        />
      )}

      {showPicker && (
        <div className="statements-target">
          <Field label="Import into">
            {(props) => (
              <Select
                {...props}
                value={accountId}
                disabled={busy}
                onChange={(e) => void handleAccountChange(e.target.value)}
              >
                <option value="">Choose an account…</option>
                {targetAccounts.map((a) => (
                  <option key={a.id} value={String(a.id)}>
                    {a.name}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          {targetId === null && statement !== null && (
            <p className="statements-hint">Choose an account to pick categories and import.</p>
          )}
        </div>
      )}

      {!committed && !pdfBusy && (
        <UnreadLines
          attention={unreadSplit.attention}
          other={[]}
          attentionTitle={attentionTitle}
          showReason={format !== "pdf"}
        />
      )}

      {!committed && !pdfBusy && statement !== null && (
        <Card title="Transactions" className="statements-review">
          {plan !== null && countParts.length > 0 && (
            <p className="statements-summary">{countParts.join(", ")}</p>
          )}
          <div className="statements-notices">
            {oppositeCount > 0 && (
              <InlineAlert tone="warning">
                {`${oppositeCount} ${plural(oppositeCount, "line was", "lines were")} imported earlier with the opposite direction. Undo that import in the import history below, then import this file again.`}
              </InlineAlert>
            )}
            {uncertainCount > 0 && (
              <InlineAlert tone="warning">
                {`The file does not say clearly whether money came in or went out on ${uncertainCount} ${plural(uncertainCount, "line", "lines")}. Check the direction of the marked ${plural(uncertainCount, "line", "lines")}.`}
              </InlineAlert>
            )}
            {activeReview !== null && activeReview.clearedCategories > 0 && (
              <InlineAlert
                tone="info"
                onDismiss={() => setReview({ ...activeReview, clearedCategories: 0 })}
              >
                {`${activeReview.clearedCategories} ${plural(activeReview.clearedCategories, "category was", "categories were")} cleared, because a line cannot use the statement's own account.`}
              </InlineAlert>
            )}
          </div>
          <StatementLinesTable
            statementLines={statement.lines}
            plan={plan}
            choices={choices}
            directions={directions}
            accounts={accounts}
            payees={payees}
            disabled={busy}
            onPayee={handlePayee}
            onCategory={handleCategory}
            onAction={handleAction}
            onDirection={handleDirection}
            onApplySimilar={handleApplySimilar}
          />
          {targetId !== null && (
            <>
              {format === "pdf" && plan !== null && readiness.level === "needs_confirmation" && (
                <Checkbox
                  label="I checked these lines against my statement"
                  checked={pdf.confirmed}
                  onChange={(e) => pdf.setConfirmed(e.target.checked)}
                />
              )}
              <div className="statements-commit">
                <Button
                  variant="primary"
                  disabled={
                    busy ||
                    !planCurrent ||
                    lookingUpCategory ||
                    nothingToImport !== null ||
                    balanceUnknown ||
                    (format === "pdf" && !pdfImportAllowed(readiness, pdf.confirmed))
                  }
                  aria-describedby={nothingToImport !== null ? importReasonId : undefined}
                  onClick={() => void handleCommit()}
                >
                  {commitLabel}
                </Button>
                <ActionReason id={importReasonId}>{nothingToImport}</ActionReason>
                {busy && <Spinner label="Importing statement" />}
              </div>
            </>
          )}
        </Card>
      )}

      {!committed && !pdfBusy && (
        <UnreadLines
          attention={[]}
          other={unreadSplit.other}
          attentionTitle={attentionTitle}
          showReason={format !== "pdf"}
        />
      )}

      {!committed && !pdfBusy && format === "pdf" && pdf.run !== null && (
        <PdfReadDetails
          run={outcome === null ? pdf.run : { ...pdf.run, outcome }}
          methodLabel={pdf.methodLabel}
          canReadAgain={pdf.canReadAgain}
          onReadAgain={() => void pdf.readAgain()}
          busy={pdfBusy}
          {...(pdfSetupWithHelp !== null && !pdfBlocked ? { setupHelp: pdfSetupWithHelp } : {})}
          {...(readOutcome?.status === "ok" && readOutcome.method !== "vision"
            ? { saveLayout: { checked: saveLayout, onChange: setSaveLayout } }
            : {})}
        />
      )}

      {!isEmbedded && (
        <StatementImportHistory
          repos={repos}
          refreshKey={refreshKey + historyRound}
          hostError={error !== null}
          onError={setError}
          onStatus={setStatus}
          onUndoStart={() => {
            setError(null);
            setStatus(null);
            showArchiveNote(null);
          }}
          onUndone={() => setPlanRound((n) => n + 1)}
          onRevealError={setRevealError}
        />
      )}
    </section>
  );
}
