/**
 * State of one PDF statement on the Statements page: the automatic read (`runPdfImport`),
 * Read again, Cancel, the AI setup probe and diagnosis, and bank/card re-assembly when the
 * target account changes. Core calls go through the `src/core` entry only; no SQL here.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  diagnosePdfSetup,
  isPdfEngineMissing,
  majorityKind,
  pdfEngineMessage,
  pdfReviewReadiness,
  pdfSetupMessage,
  readPdfAgain,
  reassembleRun,
  runPdfImport,
  type LlmModelInfo,
  type LlmProvider,
  type OcrModelStatus,
  type PdfExtractionMethod,
  type PdfGateCheck,
  type PdfImportRun,
  type PdfImportStep,
  type PdfInstallKind,
  type PdfPipelineOptions,
  type PdfPort,
  type PdfProgress,
  type PdfReviewReadiness,
  type PdfSetupInput,
  type PdfSetupMessage,
  type PdfSetupProbeResult,
  type PdfSetupState,
  type PdfTextDocument,
  type Repositories,
  type StatementKind,
} from "../../../core";
import { loadAiSettings, resolveStatementsModel } from "../../../ai-settings";
import {
  createOllamaProvider,
  hardwareProfile,
  llmListModels,
  llmStatus,
} from "../../../llm-bridge";

/** A configured model passed to the Statements page (tests and callers that skip the probe). */
export interface LlmConfig {
  provider: LlmProvider;
  model: string;
  capabilities?: string[] | null;
}

/** Pages per vision request; `readPdfVisionRaw` suffixes chunk ids `-1..-N` on multi-chunk reads. */
const VISION_PAGES_PER_REQUEST = 3;

export const PDF_METHOD_LABELS: Record<PdfExtractionMethod, string> = {
  text: "Text",
  ocr: "OCR",
  layout_ai: "AI layout",
  vision: "Vision",
};

/** Display names of the balance checks (`<label>: <detail>` is how a failed check is listed). */
export const PDF_CHECK_LABELS: Record<PdfGateCheck["id"], string> = {
  balance_equation: "Balance equation",
  running_balance: "Running balance",
  coverage: "Coverage",
  period: "Statement period",
};

/** Whole seconds since `busy` became true, ticking twice per second; reset on idle/unmount. */
function useElapsedSeconds(busy: boolean): number {
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (!busy) return;
    const started = Date.now();
    const id = setInterval(() => {
      setElapsed(Math.floor((Date.now() - started) / 1000));
    }, 500);
    return () => {
      clearInterval(id);
      setElapsed(0);
    };
  }, [busy]);
  return elapsed;
}

/** One progress event of the OCR model download (bytes of the named file). */
export interface OcrDownloadProgress {
  name: string;
  received: number;
  total: number;
}

/** Downloads the OCR models (the shape of `downloadOcrModels` in `src/pdf-file.ts`). */
export type OcrModelsDownloader = (
  onProgress: (p: OcrDownloadProgress) => void,
) => Promise<OcrModelStatus>;

/** How this copy was started, when the caller does not say: `npm run tauri dev` or a build. */
const DEFAULT_INSTALL: PdfInstallKind = import.meta.env.DEV ? "dev" : "release";

const OCR_DOWNLOAD_TEXT = "Downloading the OCR models (about 12 MB)";

export interface PdfSetupStatus {
  result: PdfSetupProbeResult;
  state: PdfSetupState;
}

export interface UsePdfImportOptions {
  repos: Repositories;
  pdfPort: PdfPort;
  /** `undefined`: probe the AI settings; null: no model; a config: use it (no I/O). */
  llm: LlmConfig | null | undefined;
  /** Replaces every other way of probing the AI setup. */
  probe?: () => Promise<PdfSetupProbeResult>;
  /** Called with every run the hook adopts (not with re-assemblies). */
  onRunAdopted?: (run: PdfImportRun) => void;
  /**
   * Downloads the OCR models when a scan needs them and no vision model is ready; absent:
   * no automatic download (the setup message points to Settings instead).
   */
  downloadOcr?: OcrModelsDownloader;
  /** Which PDF-reader setup message to show when PDFium is missing (default from the build). */
  install?: PdfInstallKind;
}

export interface PdfImportState {
  path: string | null;
  doc: PdfTextDocument | null;
  hasTextLayer: boolean;
  run: PdfImportRun | null;
  busy: boolean;
  step: PdfImportStep | null;
  progress: PdfProgress | null;
  error: string | null;
  setup: PdfSetupStatus | null;
  /** A setup probe is running (Check again is disabled). */
  checking: boolean;
  /** The user ticked "I checked these lines against my statement". */
  confirmed: boolean;
  setConfirmed: (confirmed: boolean) => void;
  /** Request id of the running vision step, for provider cancel; null otherwise. */
  activeRequest: string | null;
  /** The OCR models are downloading before the read (busy, no Cancel, no Read again). */
  downloadingOcr: boolean;
  readiness: PdfReviewReadiness;
  setupMessage: PdfSetupMessage | null;
  methodLabel: string;
  statusText: string;
  /** Whole seconds the current read has been running (0 while idle). */
  elapsedSeconds: number;
  canReadAgain: boolean;
  /** A step is running that Cancel can stop. */
  canCancel: boolean;
  open: (path: string) => Promise<void>;
  readAgain: () => Promise<void>;
  cancel: () => void;
  checkAgain: () => Promise<void>;
  /** Re-probes the AI setup without reading (refresh on re-activation). */
  refreshSetup: () => Promise<void>;
  setKind: (kind: StatementKind | null) => void;
  reset: () => void;
}

interface ActiveRun {
  controller: AbortController;
  cancelled: boolean;
  requestId: string;
  provider: LlmProvider | null;
  /** Page count from the document, for the chunk ids of a cancel. */
  pageCount: number;
  progress: PdfProgress | null;
}

function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "object" && e !== null) {
    const m = (e as { message?: unknown }).message;
    if (typeof m === "string") return m;
  }
  return String(e);
}

async function ocrInstalledOf(port: PdfPort): Promise<boolean> {
  try {
    return (await port.ocrStatus()).installed === true;
  } catch {
    return false;
  }
}

/** A model entry for a configured model whose details are unknown (neutral values). */
function syntheticModel(name: string, capabilities: string[]): LlmModelInfo {
  return {
    name,
    digest: "",
    sizeBytes: 0,
    capabilities,
    contextLength: null,
    parameterSize: null,
    quantization: null,
    family: null,
    license: null,
    remote: false,
  };
}

/** The probe for a model given by the caller: no I/O except the OCR status. */
export async function configuredPdfSetupProbe(
  llm: LlmConfig | null,
  port: PdfPort,
): Promise<PdfSetupProbeResult> {
  const ocr_installed = await ocrInstalledOf(port);
  if (llm === null) {
    return {
      input: {
        reachable: true,
        reachable_detail: null,
        models: [],
        chosen_model: null,
        hardware: null,
      },
      ocr_installed,
      vision: null,
    };
  }
  return {
    input: {
      reachable: true,
      reachable_detail: null,
      models: [syntheticModel(llm.model, llm.capabilities ?? ["vision"])],
      chosen_model: llm.model,
      hardware: null,
    },
    ocr_installed,
    vision: { ...llm, capabilities: llm.capabilities ?? null },
  };
}

/** The probe from the AI settings and the local Ollama; never throws. */
export async function defaultPdfSetupProbe(port: PdfPort): Promise<PdfSetupProbeResult> {
  try {
    const settings = await loadAiSettings();
    const model = resolveStatementsModel(settings);
    const baseUrl = settings.baseUrl;
    const [status, models, hardware, ocr_installed] = await Promise.all([
      (async (): Promise<{ reachable: boolean; detail: string | null }> => {
        try {
          const s = await llmStatus(baseUrl);
          return { reachable: s.reachable === true, detail: s.error ?? null };
        } catch (e) {
          return { reachable: false, detail: errorMessage(e) };
        }
      })(),
      (async (): Promise<LlmModelInfo[] | null> => {
        try {
          const list = await llmListModels(baseUrl);
          return Array.isArray(list) ? list : null;
        } catch {
          return null;
        }
      })(),
      (async () => {
        try {
          return await hardwareProfile();
        } catch {
          return null;
        }
      })(),
      ocrInstalledOf(port),
    ]);
    const info = model === null ? undefined : models?.find((m) => m.name === model);
    return {
      input: {
        reachable: status.reachable,
        reachable_detail: status.detail,
        models,
        chosen_model: model,
        hardware,
      },
      ocr_installed,
      vision:
        model === null
          ? null
          : {
              provider: createOllamaProvider(baseUrl),
              model,
              capabilities: info !== undefined ? info.capabilities : null,
            },
    };
  } catch (e) {
    return {
      input: {
        reachable: false,
        reachable_detail: errorMessage(e),
        models: null,
        chosen_model: null,
        hardware: null,
      },
      ocr_installed: false,
      vision: null,
    };
  }
}

/** Diagnosis; a hardware profile the model policy cannot classify falls back to none. */
function diagnose(input: PdfSetupInput): PdfSetupState {
  try {
    return diagnosePdfSetup(input);
  } catch {
    return diagnosePdfSetup({ ...input, hardware: null });
  }
}

function downloadStatusText(progress: OcrDownloadProgress | null): string {
  if (progress === null) return `${OCR_DOWNLOAD_TEXT}…`;
  const percent = progress.total === 0 ? 0 : Math.floor((progress.received * 100) / progress.total);
  return `${OCR_DOWNLOAD_TEXT} — ${progress.name} ${percent}%`;
}

function statusTextFor(step: PdfImportStep | null, progress: PdfProgress | null): string {
  const part = (done: number, total: number) => Math.min(done + 1, total);
  if (step === "text") return "Reading the text layer…";
  if (step === "ocr") {
    return progress === null || progress.stage !== "ocr"
      ? "Running OCR…"
      : `Running OCR — page ${part(progress.done, progress.total)} of ${progress.total}`;
  }
  if (step === "vision") {
    return progress === null || progress.stage !== "vision"
      ? "Reading pages with the vision model…"
      : `Reading pages with the vision model — part ${part(progress.done, progress.total)} of ${progress.total}`;
  }
  return "Opening the PDF…";
}

/** Chunk count of a vision read for cancel ids: from the latest progress, else the page count. */
function chunkCount(run: ActiveRun): number {
  const p = run.progress;
  if (p !== null && p.stage === "vision") return p.total;
  const pages = p !== null && p.stage === "ocr" ? p.total : run.pageCount;
  return Math.ceil(pages / VISION_PAGES_PER_REQUEST);
}

function cancelProvider(run: ActiveRun) {
  const provider = run.provider;
  if (provider === null || typeof provider.cancel !== "function") return;
  const ids = [run.requestId];
  const n = chunkCount(run);
  for (let i = 1; i <= n; i++) ids.push(`${run.requestId}-${i}`);
  for (const id of ids) {
    try {
      void Promise.resolve(provider.cancel(id)).catch(() => undefined);
    } catch {
      // errors from cancel are ignored
    }
  }
}

export function usePdfImport({
  repos,
  pdfPort,
  llm,
  probe,
  onRunAdopted,
  downloadOcr,
  install,
}: UsePdfImportOptions): PdfImportState {
  const [path, setPath] = useState<string | null>(null);
  const [doc, setDoc] = useState<PdfTextDocument | null>(null);
  const [run, setRunState] = useState<PdfImportRun | null>(null);
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState<PdfImportStep | null>(null);
  const [progress, setProgress] = useState<PdfProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [setup, setSetupState] = useState<PdfSetupStatus | null>(null);
  const [checking, setChecking] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [activeRequest, setActiveRequest] = useState<string | null>(null);
  const [activeProvider, setActiveProvider] = useState<LlmProvider | null>(null);
  const [engineMissing, setEngineMissing] = useState(false);
  const [downloadingOcr, setDownloadingOcr] = useState(false);
  const [downloadProgress, setDownloadProgress] = useState<OcrDownloadProgress | null>(null);

  const elapsedSeconds = useElapsedSeconds(busy);
  const seq = useRef(0);
  const mounted = useRef(true);
  const current = useRef<ActiveRun | null>(null);
  const requestCounter = useRef(0);
  const runRef = useRef<PdfImportRun | null>(null);
  const docRef = useRef<PdfTextDocument | null>(null);
  const pathRef = useRef<string | null>(null);
  const setupRef = useRef<PdfSetupStatus | null>(null);
  const kindRef = useRef<StatementKind | null>(null);
  const busyRef = useRef(false);
  /** The OCR model download in flight (at most one) and the open whose panel shows it. */
  const download = useRef<Promise<OcrModelStatus> | null>(null);
  const downloadSeq = useRef(0);
  const deps = useRef({ repos, pdfPort, llm, probe, onRunAdopted, downloadOcr });
  useEffect(() => {
    deps.current = { repos, pdfPort, llm, probe, onRunAdopted, downloadOcr };
  });

  const setRun = useCallback((next: PdfImportRun | null) => {
    runRef.current = next;
    setRunState(next);
    setConfirmed(false);
  }, []);

  const setSetup = useCallback((next: PdfSetupStatus | null) => {
    setupRef.current = next;
    setSetupState(next);
  }, []);

  const setBusyBoth = useCallback((next: boolean) => {
    busyRef.current = next;
    setBusy(next);
  }, []);

  /** Aborts the running step (if any) without reporting "Cancelled". */
  const abortCurrent = useCallback(() => {
    const active = current.current;
    if (active === null) return;
    current.current = null;
    active.cancelled = true;
    active.controller.abort();
    cancelProvider(active);
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      abortCurrent();
    };
  }, [abortCurrent]);

  /** Probes the AI setup for the current document; null when a newer open or reset won. */
  const probeSetup = useCallback(
    async (mySeq: number): Promise<PdfSetupStatus | null> => {
      const d = docRef.current;
      if (d === null) return null;
      const { probe: given, llm: configured, pdfPort: port } = deps.current;
      setChecking(true);
      try {
        const result =
          given !== undefined
            ? await given()
            : configured !== undefined
              ? await configuredPdfSetupProbe(configured, port)
              : await defaultPdfSetupProbe(port);
        if (!mounted.current || mySeq !== seq.current) return null;
        const state = diagnose({
          ...result.input,
          has_text_layer: d.has_text_layer,
          ocr_installed: result.ocr_installed,
        });
        const status = { result, state };
        setSetup(status);
        return status;
      } catch (e) {
        if (mounted.current && mySeq === seq.current) setError(errorMessage(e));
        return null;
      } finally {
        if (mounted.current && mySeq === seq.current) setChecking(false);
      }
    },
    [setSetup],
  );

  /** Runs the automatic read (`fresh`) or Read again, adopting the result unless stale. */
  const execute = useCallback(
    async (mode: "fresh" | "again") => {
      const p = pathRef.current;
      const d = docRef.current;
      if (p === null || d === null || busyRef.current) return;
      const mySeq = seq.current;
      const status = setupRef.current;
      const vision = status !== null && status.state.kind === "ready" ? status.result.vision : null;
      requestCounter.current += 1;
      const requestId = `statements-pdf-${requestCounter.current}`;
      const active: ActiveRun = {
        controller: new AbortController(),
        cancelled: false,
        requestId,
        provider: vision?.provider ?? null,
        pageCount: d.page_count,
        progress: null,
      };
      current.current = active;
      const live = () => mounted.current && mySeq === seq.current;
      setBusyBoth(true);
      setError(null);
      setStep(null);
      setProgress(null);
      setActiveRequest(null);
      setActiveProvider(vision?.provider ?? null);
      const sharedDoc = Promise.resolve(d);
      const { repos: r, pdfPort: port } = deps.current;
      const shared: PdfPort = {
        extractText: () => sharedDoc,
        renderPage: (path2, pageIndex, dpi) => port.renderPage(path2, pageIndex, dpi),
        ocrPage: (path2, pageIndex, dpi) => port.ocrPage(path2, pageIndex, dpi),
        ocrStatus: () => port.ocrStatus(),
      };
      const kind = kindRef.current;
      const options: PdfPipelineOptions = {
        vision,
        ocr_installed: status?.result.ocr_installed === true,
        ...(kind !== null ? { kind } : {}),
        signal: active.controller.signal,
        requestId,
        onProgress: (pr) => {
          active.progress = pr;
          if (live() && !active.cancelled) setProgress(pr);
        },
        onStep: (s) => {
          if (!live() || active.cancelled) return;
          setStep(s);
          setProgress(null);
          setActiveRequest(s === "vision" ? requestId : null);
        },
      };
      try {
        const previous = runRef.current;
        const next =
          mode === "again" && previous !== null
            ? await readPdfAgain(r, shared, p, previous, options)
            : await runPdfImport(r, shared, p, options);
        if (!live()) return;
        // A result that arrives after Cancel is dropped; the previous result stays.
        if (active.cancelled) {
          setError("Cancelled");
          return;
        }
        // The target account may have changed while the run was going.
        const wanted = kindRef.current;
        const adopted =
          next.vision !== null && wanted !== null && next.kind !== wanted
            ? reassembleRun(next, wanted)
            : next;
        setRun(adopted);
        const failed = adopted.steps.filter((s) => s.status === "error" && s.message !== null);
        setError(failed.length > 0 ? (failed[failed.length - 1].message as string) : null);
        deps.current.onRunAdopted?.(adopted);
      } catch (e) {
        if (live()) setError(active.cancelled ? "Cancelled" : errorMessage(e));
      } finally {
        if (current.current === active) current.current = null;
        if (live()) {
          setBusyBoth(false);
          setStep(null);
          setProgress(null);
          setActiveRequest(null);
          setActiveProvider(null);
        }
      }
    },
    [setBusyBoth, setRun],
  );

  /**
   * Downloads the OCR models first when a scan needs them: no text layer, no vision model
   * ready, the models missing, and a downloader given. `skip`: nothing to download; `done`:
   * downloaded and the setup probed again (still busy, so the caller reads next); `stop`: the
   * download failed (error shown, not busy) or a newer open, reset or unmount won.
   */
  const ensureOcrModels = useCallback(
    async (mySeq: number, status: PdfSetupStatus): Promise<"skip" | "done" | "stop"> => {
      const d = docRef.current;
      const downloader = deps.current.downloadOcr;
      if (
        d === null ||
        d.has_text_layer ||
        status.state.kind === "ready" ||
        status.result.ocr_installed ||
        downloader === undefined
      ) {
        return "skip";
      }
      const live = () => mounted.current && mySeq === seq.current;
      setBusyBoth(true);
      setError(null);
      setDownloadProgress(null);
      setDownloadingOcr(true);
      // At most one download: a newer open joins the one in flight instead of starting another.
      downloadSeq.current = mySeq;
      let running = download.current;
      if (running === null) {
        const onProgress = (p: OcrDownloadProgress) => {
          if (mounted.current && downloadSeq.current === seq.current) setDownloadProgress(p);
        };
        let started: Promise<OcrModelStatus>;
        try {
          started = downloader(onProgress);
        } catch (e) {
          started = Promise.reject(e);
        }
        const clear = () => {
          if (download.current === started) download.current = null;
        };
        void started.then(clear, clear);
        download.current = started;
        running = started;
      }
      try {
        await running;
      } catch (e) {
        if (live()) {
          setError(
            `The OCR models couldn't be downloaded: ${errorMessage(e)}. Check your internet connection and press Check again.`,
          );
          setBusyBoth(false);
        }
        return "stop";
      } finally {
        if (live()) {
          setDownloadingOcr(false);
          setDownloadProgress(null);
        }
      }
      if (!live()) return "stop";
      await probeSetup(mySeq);
      return live() ? "done" : "stop";
    },
    [probeSetup, setBusyBoth],
  );

  const reset = useCallback(() => {
    seq.current += 1;
    abortCurrent();
    pathRef.current = null;
    docRef.current = null;
    kindRef.current = null;
    setPath(null);
    setDoc(null);
    setRun(null);
    setSetup(null);
    setBusyBoth(false);
    setStep(null);
    setProgress(null);
    setError(null);
    setChecking(false);
    setActiveRequest(null);
    setActiveProvider(null);
    setEngineMissing(false);
    setDownloadingOcr(false);
    setDownloadProgress(null);
  }, [abortCurrent, setBusyBoth, setRun, setSetup]);

  const open = useCallback(
    async (nextPath: string) => {
      reset();
      const mySeq = seq.current;
      pathRef.current = nextPath;
      setPath(nextPath);
      setBusyBoth(true);
      let d: PdfTextDocument;
      try {
        d = await deps.current.pdfPort.extractText(nextPath);
      } catch (e) {
        if (mounted.current && mySeq === seq.current) {
          const message = errorMessage(e);
          // A missing PDF reader gets setup guidance (with Check again), not the raw error.
          if (isPdfEngineMissing(message)) setEngineMissing(true);
          else setError(message);
          setBusyBoth(false);
        }
        return;
      }
      if (!mounted.current || mySeq !== seq.current) return;
      docRef.current = d;
      setDoc(d);
      const status = await probeSetup(mySeq);
      if (!mounted.current || mySeq !== seq.current) return;
      if (status !== null && (await ensureOcrModels(mySeq, status)) === "stop") return;
      if (!mounted.current || mySeq !== seq.current) return;
      busyRef.current = false;
      await execute("fresh");
    },
    [ensureOcrModels, execute, probeSetup, reset, setBusyBoth],
  );

  const readAgain = useCallback(async () => {
    await execute("again");
  }, [execute]);

  const cancel = useCallback(() => {
    const active = current.current;
    if (active === null) return;
    active.cancelled = true;
    active.controller.abort();
    cancelProvider(active);
  }, []);

  const refreshSetup = useCallback(async () => {
    if (pathRef.current === null || docRef.current === null) return;
    await probeSetup(seq.current);
  }, [probeSetup]);

  const checkAgain = useCallback(async () => {
    const p = pathRef.current;
    if (p === null || download.current !== null) return;
    if (docRef.current === null) {
      // The PDF could not be opened (the PDF reader was missing): open it again.
      if (!busyRef.current) await open(p);
      return;
    }
    const mySeq = seq.current;
    const live = () => mounted.current && mySeq === seq.current;
    const status = await probeSetup(mySeq);
    if (status === null || !live()) return;
    const previous = runRef.current;
    const notRead = previous === null || previous.outcome.status !== "ok";
    if (status.state.kind === "ready") {
      if (notRead) await execute("again");
      return;
    }
    const d = docRef.current;
    if (d === null || d.has_text_layer || busyRef.current) return;
    if (status.result.ocr_installed) {
      // The OCR models were installed some other way (e.g. Settings): read the scan with OCR.
      if (notRead) await execute("fresh");
      return;
    }
    const downloaded = await ensureOcrModels(mySeq, status);
    if (downloaded !== "done" || !live()) return;
    busyRef.current = false;
    if (notRead) await execute("fresh");
    else setBusyBoth(false);
  }, [ensureOcrModels, execute, open, probeSetup, setBusyBoth]);

  const setKind = useCallback(
    (kind: StatementKind | null) => {
      kindRef.current = kind;
      const r = runRef.current;
      if (r === null || r.vision === null) return;
      const target = kind ?? majorityKind(r.vision);
      if (r.kind === target) return;
      setRun(reassembleRun(r, target));
    },
    [setRun],
  );

  const hasTextLayer = doc?.has_text_layer === true;
  const ocrInstalled = setup?.result.ocr_installed === true;
  const visionReady =
    setup !== null && setup.state.kind === "ready" && setup.result.vision !== null;
  const canReadAgain =
    !busy &&
    !downloadingOcr &&
    doc !== null &&
    (visionReady || (!hasTextLayer && ocrInstalled) || hasTextLayer);
  const canCancel =
    busy &&
    !downloadingOcr &&
    (step === "ocr" ||
      (step === "vision" &&
        activeRequest !== null &&
        activeProvider !== null &&
        typeof activeProvider.cancel === "function"));

  return {
    path,
    doc,
    hasTextLayer,
    run,
    busy,
    step,
    progress,
    error,
    setup,
    checking,
    confirmed,
    setConfirmed,
    activeRequest,
    downloadingOcr,
    readiness: pdfReviewReadiness(run?.outcome ?? null),
    setupMessage: engineMissing
      ? pdfEngineMessage(install ?? DEFAULT_INSTALL)
      : setup !== null
        ? pdfSetupMessage(setup.state)
        : null,
    methodLabel: downloadingOcr
      ? PDF_METHOD_LABELS.ocr
      : run !== null
        ? PDF_METHOD_LABELS[run.outcome.method]
        : step === "vision"
          ? PDF_METHOD_LABELS.vision
          : step === "ocr"
            ? PDF_METHOD_LABELS.ocr
            : PDF_METHOD_LABELS.text,
    statusText: downloadingOcr
      ? downloadStatusText(downloadProgress)
      : statusTextFor(step, progress),
    elapsedSeconds,
    canReadAgain,
    canCancel,
    open,
    readAgain,
    cancel,
    checkAgain,
    refreshSetup,
    setKind,
    reset,
  };
}
