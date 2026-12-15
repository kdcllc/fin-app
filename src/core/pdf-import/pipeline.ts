/**
 * The automatic PDF read: text parser first, then vision when a model is ready, OCR for scans
 * when no vision model is ready. Money is integer cents; SQL stays in the repositories.
 */
import type { Repositories } from "../index";
import { PdfAiError, readPdfVisionRaw } from "../pdf-ai";
import { PdfCancelledError, extractPdfStatement } from "../pdf-statement";
import type { PdfParseOutcome, PdfPort, PdfTextDocument } from "../pdf-types";
import type {
  PdfImportRun,
  PdfImportStep,
  PdfPageSummaryRow,
  PdfPipelineOptions,
  PdfVisionModel,
  StatementKind,
  VisionRawRead,
} from "./types";
import { assembleVisionStatement, majorityKind } from "./vision";

/** Shown for a scan when neither a vision model nor the OCR models are available. */
const NO_TEXT_LAYER_MESSAGE = "This PDF has no text layer (it looks scanned).";

type RunSteps = PdfImportRun["steps"];

/** One step's result: the outcome and, for vision only, what a kind change needs. */
interface Candidate {
  outcome: PdfParseOutcome;
  vision: VisionRawRead | null;
  kind: StatementKind | null;
  page_summary: PdfPageSummaryRow[] | null;
}

const errMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Best-result rank: ok (3) > a statement whose balance_equation check passed (2) > any
 * statement (1) > none (0).
 */
function rank(outcome: PdfParseOutcome): number {
  if (outcome.status === "ok") return 3;
  if (outcome.statement === null) return 0;
  const balanced = (outcome.gate?.checks ?? []).some((c) => c.id === "balance_equation" && c.ok);
  return balanced ? 2 : 1;
}

/** The better of two candidates; a tie goes to `later`. */
function better(earlier: Candidate | null, later: Candidate): Candidate {
  if (earlier === null) return later;
  return rank(later.outcome) >= rank(earlier.outcome) ? later : earlier;
}

/**
 * A text outcome that can stand without vision: `ok`, or a statement whose balance equation and
 * running balance both pass and that has at least one line (only coverage or period failed).
 */
function textIsTrustworthy(outcome: PdfParseOutcome): boolean {
  if (outcome.status === "ok") return true;
  if (outcome.statement === null || outcome.statement.lines.length === 0) return false;
  const checks = outcome.gate?.checks ?? [];
  const passes = (id: string) => checks.some((c) => c.id === id && c.ok);
  return passes("balance_equation") && passes("running_balance");
}

/** A cancel: any error while the signal is aborted, a PdfCancelledError, or a "Cancelled" reply. */
function isCancel(e: unknown, signal: AbortSignal | undefined): boolean {
  return (
    signal?.aborted === true ||
    e instanceof PdfCancelledError ||
    (e instanceof PdfAiError && e.message === "Cancelled")
  );
}

/** A port whose `extractText` returns the one shared extraction. */
function sharedPort(port: PdfPort, doc: Promise<PdfTextDocument>): PdfPort {
  return {
    extractText: () => doc,
    renderPage: (path, pageIndex, dpi) => port.renderPage(path, pageIndex, dpi),
    ocrPage: (path, pageIndex, dpi) => port.ocrPage(path, pageIndex, dpi),
    ocrStatus: () => port.ocrStatus(),
  };
}

const plain = (outcome: PdfParseOutcome): Candidate => ({
  outcome,
  vision: null,
  kind: null,
  page_summary: null,
});

/**
 * Runs one step. A cancel throws `PdfCancelledError`; another error of the vision or OCR step
 * is recorded in `steps` and returned as `null`; another error of the text step propagates.
 */
async function attempt(
  step: PdfImportStep,
  steps: RunSteps,
  options: PdfPipelineOptions | undefined,
  work: () => Promise<Candidate>,
): Promise<{ candidate: Candidate } | { error: unknown }> {
  try {
    options?.onStep?.(step);
  } catch {
    // a broken step callback must not corrupt the read
  }
  const signal = options?.signal;
  let candidate: Candidate;
  try {
    candidate = await work();
  } catch (e) {
    if (isCancel(e, signal)) throw e instanceof PdfCancelledError ? e : new PdfCancelledError();
    if (step === "text") throw e;
    steps.push({ step, status: "error", message: errMessage(e) });
    return { error: e };
  }
  // A result that arrives after Cancel is dropped.
  if (signal?.aborted === true) throw new PdfCancelledError();
  const { outcome } = candidate;
  steps.push({
    step,
    status: outcome.status,
    message: outcome.status === "ok" ? null : outcome.message,
  });
  return { candidate };
}

/** The vision step: one raw read, assembled for `options.kind` or the chunk majority. */
async function visionCandidate(
  vision: PdfVisionModel,
  port: PdfPort,
  doc: PdfTextDocument,
  path: string,
  options: PdfPipelineOptions | undefined,
): Promise<Candidate> {
  const raw = await readPdfVisionRaw(vision.provider, vision.model, port, doc, path, {
    capabilities: vision.capabilities ?? undefined,
    signal: options?.signal,
    onProgress: options?.onProgress,
    requestId: options?.requestId,
  });
  const kind = options?.kind ?? majorityKind(raw);
  const { outcome, page_summary } = assembleVisionStatement(raw, kind);
  return { outcome, vision: raw, kind, page_summary };
}

/** Runs the automatic read of the PDF at `path`. */
export async function runPdfImport(
  repos: Repositories,
  port: PdfPort,
  path: string,
  options?: PdfPipelineOptions,
): Promise<PdfImportRun> {
  const docPromise = port.extractText(path);
  const shared = sharedPort(port, docPromise);
  const doc = await docPromise;
  const steps: RunSteps = [];
  const state: { best: Candidate | null; error: { error: unknown } | null } = {
    best: null,
    error: null,
  };
  const take = (r: { candidate: Candidate } | { error: unknown }) => {
    if ("candidate" in r) state.best = better(state.best, r.candidate);
    else state.error = r;
  };

  if (doc.has_text_layer) {
    const text = await attempt("text", steps, options, async () =>
      plain(await extractPdfStatement(repos, shared, path)),
    );
    if ("candidate" in text && textIsTrustworthy(text.candidate.outcome)) {
      return { ...text.candidate, steps };
    }
    take(text);
  }

  const vision = options?.vision ?? null;
  let visionRan = false;
  if (vision !== null) {
    visionRan = true;
    take(
      await attempt("vision", steps, options, () =>
        visionCandidate(vision, shared, doc, path, options),
      ),
    );
  }

  if (!doc.has_text_layer && !visionRan && options?.ocr_installed === true) {
    take(
      await attempt("ocr", steps, options, async () =>
        plain(
          await extractPdfStatement(repos, shared, path, {
            method: "ocr",
            signal: options?.signal,
            onProgress: options?.onProgress,
          }),
        ),
      ),
    );
  }

  if (state.best !== null) return { ...state.best, steps };
  if (state.error !== null) throw state.error.error;

  // A scan with no vision model and no OCR models: the text parser's no_text_layer outcome.
  const outcome = await extractPdfStatement(repos, shared, path);
  return {
    ...plain(outcome.status === "ok" ? outcome : { ...outcome, message: NO_TEXT_LAYER_MESSAGE }),
    steps,
  };
}

/** "Read again": re-runs the vision step when a model is ready, otherwise the whole run. */
export async function readPdfAgain(
  repos: Repositories,
  port: PdfPort,
  path: string,
  previous: PdfImportRun,
  options?: PdfPipelineOptions,
): Promise<PdfImportRun> {
  const vision = options?.vision ?? null;
  if (vision === null) return runPdfImport(repos, port, path, options);

  const docPromise = port.extractText(path);
  const shared = sharedPort(port, docPromise);
  const doc = await docPromise;
  const steps: RunSteps = [];
  const prior: Candidate = {
    outcome: previous.outcome,
    vision: previous.vision,
    kind: previous.kind,
    page_summary: previous.page_summary,
  };
  const r = await attempt("vision", steps, options, () =>
    visionCandidate(vision, shared, doc, path, options),
  );
  const chosen = "candidate" in r ? better(prior, r.candidate) : prior;
  return { ...chosen, steps };
}

/** Re-assembles a vision run for another kind, with no new model call. */
export function reassembleRun(run: PdfImportRun, kind: StatementKind): PdfImportRun {
  if (run.vision === null) return run;
  const { outcome, page_summary } = assembleVisionStatement(run.vision, kind);
  return { ...run, outcome, kind, page_summary };
}
