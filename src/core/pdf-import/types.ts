/**
 * Types and constants of the PDF import module (`src/core/pdf-import/`): the automatic
 * read pipeline, review readiness, AI setup diagnosis and vision assembly. Money is
 * integer cents. Pure types and constants only; no SQL and no I/O.
 */
import type { HardwareProfile, LlmModelInfo, LlmProvider } from "../llm-types";
import type { PdfParseOutcome, PdfProgress } from "../pdf-types";

/** Sign convention of a statement: bank account (ASSET) or credit card (LIABILITY). */
export type StatementKind = "bank" | "card";

/**
 * One vision request's answer, values exactly as the model returned them (unvalidated).
 * `first_page` and `last_page` are 1-based and inclusive.
 */
export interface VisionChunkRaw {
  first_page: number;
  last_page: number;
  statement_kind: StatementKind;
  period_start: unknown;
  period_end: unknown;
  opening_balance: unknown;
  closing_balance: unknown;
  /** Each line may carry `section`, the heading it is printed under (text or null). */
  lines: unknown[];
}

/** Everything one vision read of a PDF returned, before assembly into a statement. */
export interface VisionRawRead {
  page_count: number;
  chunks: VisionChunkRaw[];
  fingerprint: string;
  content_hash: string;
}

/**
 * One row per page of a vision result. `kind_label` is the label of the chunk holding the
 * page; `kind_mismatch` is true when it differs from the kind used to assemble.
 */
export interface PdfPageSummaryRow {
  page: number;
  lines: number;
  unread: number;
  kind_label: StatementKind;
  kind_mismatch: boolean;
}

/** Whether a read PDF may be reviewed and imported, and what the user is told. */
export type PdfReviewReadiness =
  | { level: "ready" }
  | { level: "warnings"; warnings: string[] }
  | { level: "needs_confirmation"; reasons: string[] }
  | { level: "blocked"; reason: string };

/**
 * Diagnosis of the user's AI setup for reading a PDF. Every non-ready variant carries
 * `ocr_hint`: true when the PDF has no text layer and the OCR models are not installed.
 */
export type PdfSetupState =
  | { kind: "ready"; model: string }
  | { kind: "ollama_unreachable"; detail: string | null; ocr_hint: boolean }
  | { kind: "no_models"; pull_command: string; ocr_hint: boolean }
  | {
      kind: "no_model_chosen";
      vision_installed: string | null;
      pull_command: string | null;
      ocr_hint: boolean;
    }
  | {
      kind: "model_missing";
      model: string;
      vision_installed: string | null;
      pull_command: string | null;
      ocr_hint: boolean;
    }
  | {
      kind: "no_vision";
      model: string;
      vision_installed: string | null;
      pull_command: string | null;
      ocr_hint: boolean;
    };

/** Facts the setup diagnosis works from; `models` is null when the list could not be read. */
export interface PdfSetupInput {
  reachable: boolean;
  reachable_detail: string | null;
  models: LlmModelInfo[] | null;
  chosen_model: string | null;
  hardware: HardwareProfile | null;
  has_text_layer: boolean;
  ocr_installed: boolean;
}

/** What one probe of the user's AI setup returns. */
export interface PdfSetupProbeResult {
  input: Omit<PdfSetupInput, "has_text_layer" | "ocr_installed">;
  ocr_installed: boolean;
  /**
   * Provider, chosen model and its capabilities whenever a model is chosen and a provider can
   * be built, else null. The UI uses it only when the diagnosis is `ready`.
   */
  vision: PdfVisionModel | null;
}

/** Plain-text setup guidance shown in the PDF panel. */
export interface PdfSetupMessage {
  title: string;
  body: string;
  /** An exact command to copy (e.g. `ollama pull <name>`), or null. */
  command: string | null;
  /** Show an "Open AI settings" button. */
  open_settings: boolean;
}

/**
 * How this copy of fin-app was started, which decides the PDF-reader setup message:
 * `dev` is a copy run with `npm run tauri dev`, `release` an installed build.
 */
export type PdfInstallKind = "dev" | "release";

/** The vision model a pipeline run may use. */
export interface PdfVisionModel {
  provider: LlmProvider;
  model: string;
  capabilities: string[] | null;
}

export type PdfImportStep = "text" | "vision" | "ocr";

/** The result of one automatic PDF read (or a re-assembly of one). */
export interface PdfImportRun {
  outcome: PdfParseOutcome;
  /** The raw vision read, kept so a kind change re-assembles without a new model call. */
  vision: VisionRawRead | null;
  /** The kind used to assemble a vision result; null for text and OCR results. */
  kind: StatementKind | null;
  /** One row per page for vision results; null otherwise. */
  page_summary: PdfPageSummaryRow[] | null;
  steps: {
    step: PdfImportStep;
    status: PdfParseOutcome["status"] | "error" | "cancelled";
    message: string | null;
  }[];
}

export interface PdfPipelineOptions {
  /** Kind used to assemble a vision result. Absent = majority of chunk labels (tie: first chunk). */
  kind?: StatementKind;
  /** Vision model to use. Absent or null = no vision step. */
  vision?: PdfVisionModel | null;
  /** Whether the OCR models are installed. Absent = false. */
  ocr_installed?: boolean;
  signal?: AbortSignal;
  onProgress?: (p: PdfProgress) => void;
  onStep?: (step: PdfImportStep) => void;
  requestId?: string;
}

/** Known vision-capable local models, in preference order. */
export const VISION_MODEL_CANDIDATES: readonly string[] = [
  "qwen3.6:35b",
  "gemma4:26b",
  "qwen3.5:9b",
];

/** Vision model named in the pull command when no hardware tier candidate qualifies. */
export const DEFAULT_VISION_PULL = "qwen3.5:9b";
