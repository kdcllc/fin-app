/**
 * Statements page: choose an OFX / QFX / CSV bank statement, map CSV columns, confirm the
 * target account, review every line, commit, and browse import history with undo.
 * Data access goes through `repos` and the core public entry only; money is integer cents.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import {
  applyCsvMapping,
  archiveAccountLabel,
  archiveYear,
  commitStatementImport,
  decodeStatementBytes,
  extractPdfStatement,
  extractPdfWithVision,
  learnPdfLayout,
  listStatementImports,
  parseCsvTable,
  parsePdfWithLearnedLayout,
  parseStatementFile,
  planStatementImport,
  savePdfLayout,
  statementArchiveFileName,
  suggestAccountForPdf,
  suggestAccountForStatement,
  suggestCsvProfile,
  undoStatementImport,
  type AccountStatement,
  type CsvDateFormat,
  type CsvMapping,
  type CsvTable,
  type LedgerAccount,
  type LineDecision,
  type LlmProvider,
  type ParsedStatementFile,
  type PdfExtractionMethod,
  type PdfParseOutcome,
  type PdfPort,
  type PdfProgress,
  type PdfTextDocument,
  type PlanLineStatus,
  type Repositories,
  type StatementImportPlan,
  type StatementImportSummary,
  type UnparsedLine,
} from "../core";
import {
  Button,
  Card,
  Checkbox,
  ConfirmDialog,
  DataTable,
  EmptyState,
  Field,
  InlineAlert,
  Money,
  PageHeader,
  Select,
  Spinner,
  TextInput,
  type DataTableColumn,
} from "../components";
import { readStatementFile } from "../statement-file";
import { tauriPdfPort } from "../pdf-file";
import { loadAiSettings, resolveStatementsModel } from "../ai-settings";
import { createOllamaProvider, llmListModels } from "../llm-bridge";
import { WizardSteps } from "./statements/WizardSteps";
import { PdfStatementPanel } from "./statements/PdfStatementPanel";
import { archiveFeedback, archiveSource } from "./import/archive-source";

export interface StatementsPageProps {
  repos: Repositories;
  onBusyChange?: (busy: boolean) => void;
  /** Offers a Reconcile shortcut after importing a statement that carries a balance. */
  onReconcile?: (accountId: number) => void;
  pickStatementPath?: () => Promise<string | null>;
  readFile?: (path: string) => Promise<Uint8Array>;
  /** PDF access (defaults to the Tauri `pdf_*` / `ocr_*` commands). */
  pdfPort?: PdfPort;
  /**
   * The configured model for the AI retries. `undefined` builds it from the AI settings;
   * `null` means no model is configured. `capabilities` is the model's capability list when
   * known (null/absent: unknown, no vision pre-check).
   */
  llm?: LlmConfig | null;
  /**
   * False while the page is kept mounted but hidden. On false -> true the accounts, import
   * history and AI settings are re-loaded (deferred while a PDF action runs).
   */
  active?: boolean;
}

export interface LlmConfig {
  provider: LlmProvider;
  model: string;
  capabilities?: string[] | null;
}

const PDF_METHOD_LABELS: Record<PdfExtractionMethod, string> = {
  text: "Text",
  ocr: "OCR",
  layout_ai: "AI layout",
  vision: "Vision",
};

type Delimiter = "," | ";" | "\t";

interface CsvForm {
  delimiter: Delimiter;
  hasHeader: boolean;
  dateColumn: string;
  dateFormat: string;
  descriptionColumn: string;
  memoColumn: string;
  amountMode: "signed" | "debit_credit";
  signedColumn: string;
  debitColumn: string;
  creditColumn: string;
  invertSign: boolean;
}

interface LineChoice {
  action: "import" | "link" | "ignore";
  counterpart: string;
  payee: string;
}

const DATE_FORMATS: CsvDateFormat[] = [
  "YYYY-MM-DD",
  "MM/DD/YYYY",
  "DD/MM/YYYY",
  "M/D/YY",
  "D/M/YY",
];

const STATUS_LABELS: Record<PlanLineStatus, string> = {
  new: "New",
  match: "Matches existing",
  already_imported: "Already imported",
  ignored_before: "Skipped before",
};

const HINTS = {
  payee_default: "(payee default)",
  payee_history: "(last used)",
  uncategorized: "(uncategorized)",
} as const;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function basename(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

function emptyForm(delimiter: Delimiter): CsvForm {
  return {
    delimiter,
    hasHeader: true,
    dateColumn: "",
    dateFormat: "",
    descriptionColumn: "",
    memoColumn: "",
    amountMode: "signed",
    signedColumn: "",
    debitColumn: "",
    creditColumn: "",
    invertSign: false,
  };
}

function formFromMapping(m: CsvMapping): CsvForm {
  return {
    delimiter: m.delimiter,
    hasHeader: m.has_header,
    dateColumn: String(m.date_column),
    dateFormat: m.date_format,
    descriptionColumn: String(m.description_column),
    memoColumn: m.memo_column === null ? "" : String(m.memo_column),
    amountMode: m.amount.kind,
    signedColumn: m.amount.kind === "signed" ? String(m.amount.column) : "",
    debitColumn: m.amount.kind === "debit_credit" ? String(m.amount.debit_column) : "",
    creditColumn: m.amount.kind === "debit_credit" ? String(m.amount.credit_column) : "",
    invertSign: m.invert_sign,
  };
}

function mappingFromForm(f: CsvForm): CsvMapping | null {
  if (f.dateColumn === "" || f.dateFormat === "" || f.descriptionColumn === "") return null;
  let amount: CsvMapping["amount"];
  if (f.amountMode === "signed") {
    if (f.signedColumn === "") return null;
    amount = { kind: "signed", column: Number(f.signedColumn) };
  } else {
    if (f.debitColumn === "" || f.creditColumn === "") return null;
    amount = {
      kind: "debit_credit",
      debit_column: Number(f.debitColumn),
      credit_column: Number(f.creditColumn),
    };
  }
  return {
    delimiter: f.delimiter,
    has_header: f.hasHeader,
    date_column: Number(f.dateColumn),
    date_format: f.dateFormat as CsvDateFormat,
    description_column: Number(f.descriptionColumn),
    memo_column: f.memoColumn === "" ? null : Number(f.memoColumn),
    amount,
    invert_sign: f.invertSign,
  };
}

function statementLabel(s: AccountStatement): string {
  const key = s.key;
  const tail = key === null ? "" : key.acct_id.slice(-4);
  return `${key?.acct_type ?? "STATEMENT"} …${tail} (${s.lines.length} lines)`;
}

type UnparsedRow = UnparsedLine & { id: string };
type PlannedLine = StatementImportPlan["lines"][number];

type StatementsPhase = "choose" | "account" | "review" | "result";

function lineNumber(plan: StatementImportPlan, line: PlannedLine): number {
  return plan.lines.indexOf(line) + 1;
}

export function StatementsPage({
  repos,
  onBusyChange,
  onReconcile,
  pickStatementPath,
  readFile,
  pdfPort = tauriPdfPort,
  llm: llmProp,
  active = true,
}: StatementsPageProps) {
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
  const [pdfPath, setPdfPath] = useState<string | null>(null);
  const [pdfDoc, setPdfDoc] = useState<PdfTextDocument | null>(null);
  const [outcome, setOutcome] = useState<PdfParseOutcome | null>(null);
  const [pdfBusy, setPdfBusy] = useState(false);
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [ocrInstalled, setOcrInstalled] = useState(false);
  const [saveLayout, setSaveLayout] = useState(false);
  const [activeRequest, setActiveRequest] = useState<string | null>(null);
  const [defaultLlm, setDefaultLlm] = useState<LlmConfig | null>(null);
  const [noModelError, setNoModelError] = useState<string | null>(null);
  const [pdfStep, setPdfStep] = useState<"ocr" | "layout" | "vision" | null>(null);
  const [pdfProgress, setPdfProgress] = useState<PdfProgress | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const pdfSeq = useRef(0);

  function showArchiveNote(note: typeof archiveNote): number {
    archiveNoteSeq.current += 1;
    setArchiveNote(note);
    return archiveNoteSeq.current;
  }
  const mounted = useRef(true);
  const currentRun = useRef<{
    controller: AbortController;
    cancelled: boolean;
    requestId: string | null;
    provider: LlmProvider | null;
  } | null>(null);
  const wasInactive = useRef(false);
  const refreshPending = useRef(false);
  const requestCounter = useRef(0);
  const llm = llmProp !== undefined ? llmProp : defaultLlm;
  const [parsed, setParsed] = useState<ParsedStatementFile | null>(null);
  const [statementIndex, setStatementIndex] = useState(0);
  const [table, setTable] = useState<CsvTable | null>(null);
  const [form, setForm] = useState<CsvForm>(emptyForm(","));
  const [applied, setApplied] = useState<{ file: ParsedStatementFile; mapping: CsvMapping } | null>(
    null,
  );
  const [accountId, setAccountId] = useState("");
  const [plan, setPlan] = useState<StatementImportPlan | null>(null);
  const [choices, setChoices] = useState<Record<string, LineChoice>>({});
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [history, setHistory] = useState<StatementImportSummary[]>([]);
  const [historyLoaded, setHistoryLoaded] = useState(false);
  const [committed, setCommitted] = useState(false);
  const [confirmUndo, setConfirmUndo] = useState<number | null>(null);
  const [reconcileOffer, setReconcileOffer] = useState<{ id: number; name: string } | null>(null);

  const reloadHistory = useCallback(async () => {
    try {
      setHistory(await listStatementImports(repos));
      setHistoryLoaded(true);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [repos]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [all, hist] = await Promise.all([
          repos.ledger.listAccounts(),
          listStatementImports(repos),
        ]);
        if (cancelled) return;
        setAccounts(all);
        setHistory(hist);
        setHistoryLoaded(true);
      } catch (e) {
        if (!cancelled) setError(errorMessage(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, refreshKey]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const run = currentRun.current;
      if (run === null) return;
      run.cancelled = true;
      run.controller.abort();
      const provider = run.provider;
      if (run.requestId !== null && provider !== null && typeof provider.cancel === "function") {
        void Promise.resolve(provider.cancel(run.requestId)).catch(() => undefined);
      }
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
    if (refreshPending.current && !pdfBusy) {
      refreshPending.current = false;
      setRefreshKey((k) => k + 1);
    }
  }, [active, pdfBusy]);

  useEffect(() => {
    if (llmProp !== undefined) return;
    let cancelled = false;
    void (async () => {
      try {
        const settings = await loadAiSettings();
        if (cancelled) return;
        const model = resolveStatementsModel(settings);
        if (model === null) {
          setDefaultLlm(null);
          setNoModelError("Choose a Statements model in Settings → AI.");
          return;
        }
        setNoModelError(null);
        let capabilities: string[] | null = null;
        try {
          const models = await llmListModels(settings.baseUrl);
          const found = Array.isArray(models) ? models.find((m) => m.name === model) : undefined;
          capabilities = found !== undefined ? found.capabilities : null;
        } catch {
          capabilities = null;
        }
        if (cancelled) return;
        setDefaultLlm({ provider: createOllamaProvider(settings.baseUrl), model, capabilities });
      } catch {
        // no model configured: the AI retries stay hidden
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [llmProp, refreshKey]);

  const openAccounts = accounts.filter((a) => !a.placeholder && !a.archived);
  const targetAccounts = openAccounts.filter((a) => a.type === "ASSET" || a.type === "LIABILITY");
  const targetId = accountId === "" ? null : Number(accountId);

  const statement: AccountStatement | null =
    format === "ofx"
      ? (parsed?.statements[statementIndex] ?? null)
      : format === "csv"
        ? (applied?.file.statements[0] ?? null)
        : format === "pdf"
          ? outcome?.status === "ok"
            ? outcome.statement
            : null
          : null;

  function clearReview() {
    setPlan(null);
    setChoices({});
  }

  function resetPdf() {
    pdfSeq.current += 1;
    setPdfPath(null);
    setPdfDoc(null);
    setOutcome(null);
    setPdfBusy(false);
    setPdfError(null);
    setActiveRequest(null);
    setSaveLayout(false);
  }

  function adoptOutcome(next: PdfParseOutcome, suggestAccount: boolean) {
    setOutcome(next);
    setSaveLayout(next.method === "layout_ai");
    clearReview();
    if (suggestAccount && next.status === "ok") {
      void suggestAccountForPdf(repos, next.fingerprint)
        .then((id) => {
          if (id !== null) setAccountId(String(id));
        })
        .catch((e: unknown) => setError(errorMessage(e)));
    }
  }

  async function handleChoosePdf(path: string, name: string) {
    resetPdf();
    const seq = pdfSeq.current;
    // One text extraction serves the document view and the retry calls.
    const docPromise = pdfPort.extractText(path);
    const doc = await docPromise;
    const first = await extractPdfStatement(
      repos,
      { ...pdfPort, extractText: () => docPromise },
      path,
    );
    if (seq !== pdfSeq.current) return;
    let installed: boolean;
    try {
      installed = (await pdfPort.ocrStatus()).installed === true;
    } catch {
      installed = false;
    }
    if (seq !== pdfSeq.current) return;
    clearReview();
    setApplied(null);
    setParsed(null);
    setTable(null);
    setBytes(null);
    setFormat("pdf");
    setFileName(name);
    setSourcePath(path);
    setContentHash(first.content_hash);
    setStatementIndex(0);
    setPdfPath(path);
    setPdfDoc(doc);
    setOcrInstalled(installed);
    setAccountId("");
    adoptOutcome(first, true);
  }

  async function runPdfAction(
    step: "ocr" | "layout" | "vision",
    work: (run: {
      signal: AbortSignal;
      onProgress: (p: PdfProgress) => void;
    }) => Promise<PdfParseOutcome>,
    requestId: string | null,
  ) {
    const seq = pdfSeq.current;
    const run = {
      controller: new AbortController(),
      cancelled: false,
      requestId,
      provider: llm?.provider ?? null,
    };
    currentRun.current = run;
    const live = () => mounted.current && seq === pdfSeq.current;
    setPdfBusy(true);
    setPdfError(null);
    setPdfStep(step);
    setPdfProgress(null);
    try {
      const next = await work({
        signal: run.controller.signal,
        onProgress: (p) => {
          if (live()) setPdfProgress(p);
        },
      });
      if (!live()) return;
      // A result that arrives after Cancel (the last page / reply was already in flight) is dropped.
      if (run.cancelled) setPdfError("Cancelled");
      else adoptOutcome(next, true);
    } catch (e) {
      if (live()) setPdfError(run.cancelled ? "Cancelled" : errorMessage(e));
    } finally {
      if (currentRun.current === run) currentRun.current = null;
      if (live()) {
        setPdfBusy(false);
        setActiveRequest(null);
        setPdfStep(null);
        setPdfProgress(null);
      }
    }
  }

  function newRequestId(): string {
    requestCounter.current += 1;
    return `statements-pdf-${requestCounter.current}`;
  }

  function handleTryOcr() {
    if (pdfPath === null) return;
    const path = pdfPath;
    setActiveRequest(null);
    void runPdfAction(
      "ocr",
      ({ signal, onProgress }) =>
        extractPdfStatement(repos, pdfPort, path, { method: "ocr", signal, onProgress }),
      null,
    );
  }

  function handleLearnLayout() {
    if (pdfDoc === null || llm === null) return;
    const doc = pdfDoc;
    const requestId = newRequestId();
    setActiveRequest(requestId);
    void runPdfAction(
      "layout",
      async () => {
        const layout = await learnPdfLayout(llm.provider, llm.model, doc, {
          requestId,
          capabilities: llm.capabilities ?? null,
        });
        return parsePdfWithLearnedLayout(doc, layout);
      },
      requestId,
    );
  }

  function handleTryVision() {
    if (pdfDoc === null || pdfPath === null || llm === null) return;
    const doc = pdfDoc;
    const path = pdfPath;
    const requestId = newRequestId();
    setActiveRequest(requestId);
    void runPdfAction(
      "vision",
      ({ onProgress }) =>
        extractPdfWithVision(llm.provider, llm.model, pdfPort, doc, path, {
          requestId,
          capabilities: llm.capabilities ?? null,
          onProgress,
        }),
      requestId,
    );
  }

  function handleCancelPdf() {
    const run = currentRun.current;
    if (run === null) return;
    run.cancelled = true;
    run.controller.abort();
    if (llm === null || activeRequest === null) return;
    void Promise.resolve(llm.provider.cancel(activeRequest)).catch(() => undefined);
  }

  function pdfStatusText(): string {
    const part = (done: number, total: number) => Math.min(done + 1, total);
    if (pdfStep === "ocr") {
      return pdfProgress === null
        ? "Running OCR…"
        : `Running OCR — page ${part(pdfProgress.done, pdfProgress.total)} of ${pdfProgress.total}`;
    }
    if (pdfStep === "vision") {
      return pdfProgress === null
        ? "Reading pages with the vision model…"
        : `Reading pages with the vision model — part ${part(pdfProgress.done, pdfProgress.total)} of ${pdfProgress.total}`;
    }
    return "Learning layout with AI…";
  }

  async function handleChoose() {
    try {
      const path = await (pickStatementPath
        ? pickStatementPath()
        : open({
            multiple: false,
            directory: false,
            title: "Choose a bank statement",
            filters: [{ name: "Bank statement", extensions: ["ofx", "qfx", "csv", "pdf"] }],
          }));
      if (path === null || path === undefined) return;
      setError(null);
      setStatus(null);
      showArchiveNote(null);
      setReconcileOffer(null);
      setCommitted(false);
      const name = basename(path);
      if (name.toLowerCase().endsWith(".pdf")) {
        await handleChoosePdf(path, name);
        return;
      }
      const data = await (readFile ?? readStatementFile)(path);
      const result = await parseStatementFile(name, data);
      clearReview();
      resetPdf();
      setApplied(null);
      setFileName(name);
      setSourcePath(path);
      setBytes(data);
      setContentHash(result.content_hash);
      setStatementIndex(0);
      if (result.kind === "ofx") {
        setFormat("ofx");
        setParsed(result.parsed);
        setTable(null);
        const first = result.parsed.statements[0];
        if (first === undefined) {
          setAccountId("");
          setError("This file contains no statements.");
          return;
        }
        const suggested = await suggestAccountForStatement(repos, first);
        setAccountId(suggested === null ? "" : String(suggested));
      } else {
        setFormat("csv");
        setParsed(null);
        let next = result.table;
        let nextForm = emptyForm(result.table.delimiter);
        let nextAccount = "";
        const profile = await suggestCsvProfile(repos, result.table);
        if (profile !== null) {
          nextForm = formFromMapping(profile.mapping);
          nextAccount = String(profile.account_id);
          if (profile.mapping.delimiter !== next.delimiter) {
            next = parseCsvTable(decodeStatementBytes(data), profile.mapping.delimiter);
          }
        }
        setTable(next);
        setForm(nextForm);
        setAccountId(nextAccount);
      }
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  function handleStatementChange(index: number) {
    setStatementIndex(index);
    clearReview();
    const s = parsed?.statements[index];
    if (s === undefined) return;
    void suggestAccountForStatement(repos, s)
      .then((id) => setAccountId(id === null ? "" : String(id)))
      .catch((e: unknown) => setError(errorMessage(e)));
  }

  async function handleAccountChange(value: string) {
    setAccountId(value);
    clearReview();
    if (format !== "csv" || value === "" || bytes === null || table === null) return;
    try {
      const saved = await repos.statements.getCsvProfile(Number(value));
      if (saved === null) return;
      if (saved.mapping.delimiter !== table.delimiter) {
        setTable(parseCsvTable(decodeStatementBytes(bytes), saved.mapping.delimiter));
      }
      setForm(formFromMapping(saved.mapping));
      setApplied(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  function editForm(patch: Partial<CsvForm>) {
    setForm((f) => ({ ...f, ...patch }));
    setApplied(null);
    clearReview();
  }

  function handleDelimiterChange(delimiter: Delimiter) {
    editForm({ delimiter });
    if (bytes !== null && table !== null && delimiter !== table.delimiter) {
      try {
        setTable(parseCsvTable(decodeStatementBytes(bytes), delimiter));
      } catch (e) {
        setError(errorMessage(e));
      }
    }
  }

  function handleApplyMapping() {
    setError(null);
    const mapping = mappingFromForm(form);
    if (mapping === null || table === null) {
      setError("Choose the date, date format, description and amount columns.");
      return;
    }
    try {
      setApplied({ file: applyCsvMapping(table, mapping), mapping });
      clearReview();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  async function handleReview() {
    if (statement === null || targetId === null || fileName === null) return;
    setError(null);
    setStatus(null);
    setReconcileOffer(null);
    showArchiveNote(null);
    try {
      let pdf: StatementImportPlan["pdf"];
      if (format === "pdf") {
        if (outcome?.status !== "ok") return;
        const opening = outcome.statement.opening_balance;
        if (opening === null || opening === undefined) {
          setError("This PDF statement has no opening balance, so it cannot be imported.");
          return;
        }
        pdf = {
          method: outcome.method,
          opening_balance_cents: opening.amount_cents,
          opening_balance_date: opening.date,
          checks: outcome.gate,
        };
      }
      const next = await planStatementImport(repos, {
        account_id: targetId,
        format: format ?? "ofx",
        source_file: fileName,
        content_hash: contentHash,
        statement,
        ...(pdf !== undefined ? { pdf } : {}),
        csv_profile:
          format === "csv" && applied !== null && table !== null
            ? {
                header_signature: applied.mapping.has_header ? table.header_signature : "",
                mapping: applied.mapping,
              }
            : null,
      });
      const initial: Record<string, LineChoice> = {};
      for (const line of next.lines) {
        initial[line.line_key] = {
          action: line.status === "match" ? "link" : "import",
          counterpart: String(line.suggestion.account_id),
          payee: line.payee ?? "",
        };
      }
      setChoices(initial);
      setPlan(next);
    } catch (e) {
      clearReview();
      setError(errorMessage(e));
    }
  }

  function setChoice(key: string, patch: Partial<LineChoice>) {
    setChoices((c) => ({ ...c, [key]: { ...c[key], ...patch } }));
  }

  const reviewable = plan?.lines.filter((l) => l.status === "new" || l.status === "match") ?? [];
  const importCount = reviewable.filter((l) => choices[l.line_key]?.action !== "ignore").length;

  async function handleCommit() {
    if (plan === null) return;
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
        };
      }
    }
    setBusy(true);
    onBusyChange?.(true);
    setError(null);
    setStatus(null);
    try {
      const result = await commitStatementImport(repos, plan, { lines });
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
        outcome?.status === "ok" &&
        outcome.method !== "vision"
      ) {
        try {
          await savePdfLayout(repos, {
            fingerprint: outcome.fingerprint,
            account_id: plan.account_id,
            name: fileName ?? "PDF statement",
            layout: outcome.layout,
            source: outcome.method === "layout_ai" ? "layout_ai" : "heuristic",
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
        void archiveSource({
          sourcePath,
          accountLabel: archiveAccountLabel(accountName),
          year: archiveYear(plan.period_end, null, new Date()),
          ...(targetName !== originalName ? { targetName } : {}),
          record: (archive) => repos.statements.setArchive(result.import_id, archive),
        }).then(async (outcome) => {
          if (!mounted.current) return;
          if (archiveNoteSeq.current === seq) setArchiveNote(archiveFeedback(outcome));
          if (outcome.kind === "archived") await reloadHistory();
        });
      }
      clearReview();
      setCommitted(true);
      await reloadHistory();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
      onBusyChange?.(false);
    }
  }

  async function handleUndo(id: number) {
    setConfirmUndo(null);
    setError(null);
    setStatus(null);
    showArchiveNote(null);
    try {
      await undoStatementImport(repos, id);
      setStatus("Import undone.");
      await reloadHistory();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  async function handleReveal(path: string) {
    setRevealError(null);
    try {
      await revealItemInDir(path);
    } catch (e) {
      setRevealError(`Could not show the archived file: ${errorMessage(e)}`);
    }
  }

  const columnCount = table === null ? 0 : Math.max(0, ...table.rows.map((r) => r.length));
  const columnLabel = (i: number): string =>
    form.hasHeader && table !== null && (table.rows[0]?.[i] ?? "").trim() !== ""
      ? table.rows[0][i]
      : `Column ${i + 1}`;
  const columnOptions = (optionalLabel?: string) => (
    <>
      <option value="">{optionalLabel ?? "Choose…"}</option>
      {Array.from({ length: columnCount }, (_, i) => (
        <option key={i} value={String(i)}>
          {columnLabel(i)}
        </option>
      ))}
    </>
  );

  const unparsedRows: UnparsedLine[] =
    format === "pdf"
      ? plan !== null
        ? plan.unparsed
        : (outcome?.unparsed ?? [])
      : plan !== null
        ? [...(parsed?.file_unparsed ?? []), ...plan.unparsed]
        : [...(parsed?.file_unparsed ?? []), ...(statement?.unparsed ?? [])];

  const counts = { new: 0, match: 0, already_imported: 0, ignored_before: 0 };
  for (const l of plan?.lines ?? []) counts[l.status] += 1;

  const phase: StatementsPhase =
    plan !== null ? "review" : committed ? "result" : format !== null ? "account" : "choose";

  const unparsedTableRows: UnparsedRow[] = unparsedRows.map((u, i) => ({ ...u, id: String(i) }));

  const previewColumns: Array<DataTableColumn<string[]>> = Array.from(
    { length: columnCount },
    (_, c) => ({
      id: String(c),
      header: `Column ${c + 1}`,
      cell: (row: string[]) => row[c] ?? "",
    }),
  );
  const previewRows = table?.rows.slice(0, 5) ?? [];

  const unparsedColumns: Array<DataTableColumn<UnparsedRow>> = [
    { id: "location", header: "Location", cell: (u) => u.location, width: "md" },
    {
      id: "reason",
      header: "Reason",
      width: "lg",
      cell: (u) => (
        <>
          <span className="statements-flag">Not read</span> {u.reason}
        </>
      ),
    },
    { id: "raw", header: "Raw", cell: (u) => u.raw, width: "lg" },
  ];

  const lineColumns: Array<DataTableColumn<PlannedLine>> = plan
    ? [
        { id: "date", header: "Date", width: "sm", cell: (line) => line.date },
        { id: "check", header: "Check", width: "xs", cell: (line) => line.check_number ?? "" },
        {
          id: "payee",
          header: "Payee",
          width: "lg",
          cell: (line) => {
            const choice = choices[line.line_key];
            const readOnly = line.status === "already_imported" || line.status === "ignored_before";
            if (!readOnly && choice?.action === "import") {
              return (
                <TextInput
                  aria-label={`Payee for line ${lineNumber(plan, line)}`}
                  value={choice.payee}
                  onChange={(e) => setChoice(line.line_key, { payee: e.target.value })}
                />
              );
            }
            return line.payee ?? "";
          },
        },
        { id: "memo", header: "Memo", width: "md", cell: (line) => line.memo ?? "" },
        {
          id: "amount",
          header: "Amount",
          width: "sm",
          align: "end",
          cell: (line) => <Money cents={line.amount_cents} />,
        },
        {
          id: "status",
          header: "Status",
          width: "md",
          cell: (line) => (
            <>
              {STATUS_LABELS[line.status]}
              {line.status === "match" && line.match !== null && (
                <span className="statements-match">
                  {` ${line.match.date} ${line.match.payee_name ?? ""}`}
                </span>
              )}
            </>
          ),
        },
        {
          id: "action",
          header: "Action",
          width: "md",
          cell: (line) => {
            const choice = choices[line.line_key];
            const readOnly = line.status === "already_imported" || line.status === "ignored_before";
            if (readOnly || choice === undefined) return null;
            return (
              <Select
                aria-label={`Action for line ${lineNumber(plan, line)}`}
                value={choice.action}
                onChange={(e) =>
                  setChoice(line.line_key, { action: e.target.value as LineChoice["action"] })
                }
              >
                <option value="import">Import</option>
                {line.status === "match" && <option value="link">Link to existing</option>}
                <option value="ignore">Skip</option>
              </Select>
            );
          },
        },
        {
          id: "account",
          header: "Account",
          width: "lg",
          cell: (line) => {
            const choice = choices[line.line_key];
            const readOnly = line.status === "already_imported" || line.status === "ignored_before";
            if (readOnly || choice?.action !== "import") return null;
            return (
              <>
                <Select
                  aria-label={`Counterpart for line ${lineNumber(plan, line)}`}
                  value={choice.counterpart}
                  onChange={(e) => setChoice(line.line_key, { counterpart: e.target.value })}
                >
                  {openAccounts
                    .filter((a) => a.id !== plan.account_id)
                    .map((a) => (
                      <option key={a.id} value={String(a.id)}>
                        {a.name}
                      </option>
                    ))}
                </Select>
                {choice.counterpart === String(line.suggestion.account_id) && (
                  <span className="statements-hint">{` ${HINTS[line.suggestion.source]}`}</span>
                )}
              </>
            );
          },
        },
      ]
    : [];

  const historyColumns: Array<DataTableColumn<StatementImportSummary>> = [
    { id: "imported", header: "Imported", width: "sm", cell: (h) => h.imported_at.slice(0, 10) },
    { id: "account", header: "Account", width: "md", cell: (h) => h.account_name },
    { id: "file", header: "File", width: "lg", cell: (h) => h.source_file },
    {
      id: "period",
      header: "Period",
      width: "md",
      cell: (h) =>
        h.period_start !== null && h.period_end !== null
          ? `${h.period_start} – ${h.period_end}`
          : "",
    },
    { id: "created", header: "Created", width: "xs", align: "end", cell: (h) => h.created_count },
    { id: "linked", header: "Linked", width: "xs", align: "end", cell: (h) => h.linked_count },
    {
      id: "skipped",
      header: "Skipped",
      width: "xs",
      align: "end",
      cell: (h) => h.ignored_count + h.skipped_count,
    },
    {
      id: "unparsed",
      header: "Not read",
      width: "xs",
      align: "end",
      cell: (h) => h.unparsed_count,
    },
    {
      id: "status",
      header: "Status",
      width: "md",
      cell: (h) => (h.undone_at !== null ? `Undone ${h.undone_at.slice(0, 10)}` : ""),
    },
    {
      id: "format",
      header: "Format",
      width: "sm",
      cell: (h) =>
        h.format === "pdf"
          ? `PDF (${h.extraction_method !== null ? PDF_METHOD_LABELS[h.extraction_method] : "unknown"})`
          : h.format.toUpperCase(),
    },
    {
      id: "archived",
      header: "Archived file",
      width: "md",
      cell: (h) =>
        h.archived_path !== null ? (
          <Button
            size="sm"
            aria-label={`Show archived file ${basename(h.archived_path)}`}
            onClick={() => void handleReveal(h.archived_path as string)}
          >
            Show archived file
          </Button>
        ) : (
          <span title="Not archived">—</span>
        ),
    },
    {
      id: "actions",
      header: "Actions",
      width: "sm",
      cell: (h) =>
        h.undoable ? (
          <Button size="sm" onClick={() => setConfirmUndo(h.id)}>
            Undo
          </Button>
        ) : null,
    },
  ];

  const undoTarget = history.find((h) => h.id === confirmUndo) ?? null;

  return (
    <section className="page statements-page">
      <PageHeader
        title="Statements"
        subtitle="Choose a bank statement, pick the account, review every line, then import."
      />

      <WizardSteps
        current={phase}
        steps={[
          { id: "choose", label: "Choose file" },
          { id: "account", label: "Account" },
          { id: "review", label: "Review and match" },
          { id: "result", label: "Result" },
        ]}
      />

      {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
      {status !== null && <InlineAlert tone="success">{status}</InlineAlert>}
      {archiveNote !== null && (
        <InlineAlert tone={archiveNote.tone}>{archiveNote.text}</InlineAlert>
      )}
      {revealError !== null && <InlineAlert tone="error">{revealError}</InlineAlert>}
      {reconcileOffer !== null && onReconcile && (
        <div>
          <Button variant="primary" onClick={() => onReconcile(reconcileOffer.id)}>
            {`Reconcile ${reconcileOffer.name}`}
          </Button>
        </div>
      )}

      <Card title="Statement file">
        <div className="statements-file">
          <Button variant="primary" disabled={busy} onClick={() => void handleChoose()}>
            Choose statement file…
          </Button>
          {fileName !== null && <span className="statements-file-name"> {fileName}</span>}
          {busy && <Spinner label="Importing statement" />}
        </div>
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
      </Card>

      {format === "csv" && table !== null && (
        <Card title="Map CSV columns" className="statements-csv">
          <DataTable
            aria-label="CSV preview"
            className="statements-preview"
            columns={previewColumns}
            rows={previewRows}
            getRowId={(row) => String(previewRows.indexOf(row))}
          />
          <div className="statements-mapping">
            <Field label="Delimiter">
              {(props) => (
                <Select
                  {...props}
                  value={form.delimiter}
                  onChange={(e) => handleDelimiterChange(e.target.value as Delimiter)}
                >
                  <option value=",">Comma</option>
                  <option value=";">Semicolon</option>
                  <option value={"\t"}>Tab</option>
                </Select>
              )}
            </Field>
            <Checkbox
              label="First row is a header"
              checked={form.hasHeader}
              onChange={(e) => editForm({ hasHeader: e.target.checked })}
            />
            <Field label="Date column">
              {(props) => (
                <Select
                  {...props}
                  value={form.dateColumn}
                  onChange={(e) => editForm({ dateColumn: e.target.value })}
                >
                  {columnOptions()}
                </Select>
              )}
            </Field>
            <Field label="Date format">
              {(props) => (
                <Select
                  {...props}
                  value={form.dateFormat}
                  onChange={(e) => editForm({ dateFormat: e.target.value })}
                >
                  <option value="">Choose…</option>
                  {DATE_FORMATS.map((f) => (
                    <option key={f} value={f}>
                      {f}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <Field label="Description column">
              {(props) => (
                <Select
                  {...props}
                  value={form.descriptionColumn}
                  onChange={(e) => editForm({ descriptionColumn: e.target.value })}
                >
                  {columnOptions()}
                </Select>
              )}
            </Field>
            <Field label="Memo column">
              {(props) => (
                <Select
                  {...props}
                  value={form.memoColumn}
                  onChange={(e) => editForm({ memoColumn: e.target.value })}
                >
                  {columnOptions("(none)")}
                </Select>
              )}
            </Field>
            <div role="radiogroup" aria-label="Amount layout" className="statements-radio-group">
              <label className="statements-radio">
                <input
                  type="radio"
                  name="statements-amount-mode"
                  checked={form.amountMode === "signed"}
                  onChange={() => editForm({ amountMode: "signed" })}
                />
                One signed amount column
              </label>
              <label className="statements-radio">
                <input
                  type="radio"
                  name="statements-amount-mode"
                  checked={form.amountMode === "debit_credit"}
                  onChange={() => editForm({ amountMode: "debit_credit" })}
                />
                Separate debit and credit columns
              </label>
            </div>
            {form.amountMode === "signed" ? (
              <Field label="Amount column">
                {(props) => (
                  <Select
                    {...props}
                    value={form.signedColumn}
                    onChange={(e) => editForm({ signedColumn: e.target.value })}
                  >
                    {columnOptions()}
                  </Select>
                )}
              </Field>
            ) : (
              <>
                <Field label="Debit column">
                  {(props) => (
                    <Select
                      {...props}
                      value={form.debitColumn}
                      onChange={(e) => editForm({ debitColumn: e.target.value })}
                    >
                      {columnOptions()}
                    </Select>
                  )}
                </Field>
                <Field label="Credit column">
                  {(props) => (
                    <Select
                      {...props}
                      value={form.creditColumn}
                      onChange={(e) => editForm({ creditColumn: e.target.value })}
                    >
                      {columnOptions()}
                    </Select>
                  )}
                </Field>
              </>
            )}
            <Checkbox
              label="Invert sign"
              checked={form.invertSign}
              onChange={(e) => editForm({ invertSign: e.target.checked })}
            />
            <Button onClick={handleApplyMapping}>Apply mapping</Button>
          </div>
        </Card>
      )}

      {format === "pdf" && outcome !== null && llm === null && noModelError !== null && (
        <InlineAlert tone="error">{noModelError}</InlineAlert>
      )}
      {format === "pdf" && outcome !== null && (
        <PdfStatementPanel
          outcome={outcome}
          methodLabel={PDF_METHOD_LABELS[outcome.method]}
          hasTextLayer={pdfDoc?.has_text_layer === true}
          ocrInstalled={ocrInstalled}
          llmAvailable={llm !== null}
          busy={pdfBusy}
          error={pdfError}
          onTryOcr={handleTryOcr}
          onLearnLayout={handleLearnLayout}
          onTryVision={handleTryVision}
          statusText={pdfStatusText()}
          onCancel={
            pdfStep === "ocr" ||
            (activeRequest !== null && llm !== null && typeof llm.provider.cancel === "function")
              ? handleCancelPdf
              : undefined
          }
          saveLayout={
            outcome.status === "ok" && outcome.method !== "vision"
              ? { checked: saveLayout, onChange: setSaveLayout }
              : undefined
          }
        />
      )}

      {format !== null && (
        <Card title="Target account">
          <div className="statements-target">
            <Field label="Account">
              {(props) => (
                <Select
                  {...props}
                  value={accountId}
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
            <Button
              variant="primary"
              disabled={statement === null || targetId === null || busy}
              onClick={() => void handleReview()}
            >
              Review
            </Button>
          </div>
        </Card>
      )}

      {unparsedTableRows.length > 0 && (
        <Card title="Lines that could not be read" className="statements-unparsed">
          <DataTable
            aria-label="Lines that could not be read"
            columns={unparsedColumns}
            rows={unparsedTableRows}
            getRowId={(u) => u.id}
          />
        </Card>
      )}

      {plan !== null && (
        <Card title="Review lines" className="statements-review">
          <p className="statements-summary">
            {`${counts.new} new, ${counts.match} matching, ${counts.already_imported} already imported, ${counts.ignored_before} skipped before, ${plan.unparsed.length} not read`}
          </p>
          <DataTable
            aria-label="Statement lines"
            className="statements-lines"
            columns={lineColumns}
            rows={plan.lines}
            getRowId={(line) => line.line_key}
            zebra
          />
          <div className="statements-commit">
            <Button variant="primary" disabled={busy} onClick={() => void handleCommit()}>
              {`Import ${importCount} lines`}
            </Button>
          </div>
        </Card>
      )}

      <Card title="Import history">
        {!historyLoaded && error === null ? (
          <Spinner label="Loading import history" />
        ) : (
          <DataTable
            aria-label="Import history"
            className="statements-history"
            columns={historyColumns}
            rows={history}
            getRowId={(h) => String(h.id)}
            emptyState={
              error === null && historyLoaded ? (
                <EmptyState
                  title="No statements imported yet."
                  description="Choose a statement file above to import your first one."
                />
              ) : undefined
            }
          />
        )}
      </Card>

      <ConfirmDialog
        open={undoTarget !== null}
        title="Undo import?"
        tone="danger"
        message={
          undoTarget === null
            ? ""
            : `Undo this import? ${undoTarget.created_count} created transaction(s) will be deleted and ${undoTarget.linked_count} linked transaction(s) restored.`
        }
        confirmLabel="Undo import"
        onConfirm={() => void handleUndo(undoTarget?.id ?? 0)}
        onCancel={() => setConfirmUndo(null)}
      />
    </section>
  );
}
