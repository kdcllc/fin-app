/** Public barrel of the PDF import module; re-exported from `src/core/index.ts`. */
export type {
  PdfImportRun,
  PdfImportStep,
  PdfPageSummaryRow,
  PdfInstallKind,
  PdfPipelineOptions,
  PdfReviewReadiness,
  PdfSetupInput,
  PdfSetupMessage,
  PdfSetupProbeResult,
  PdfSetupState,
  PdfVisionModel,
  StatementKind,
  VisionChunkRaw,
  VisionRawRead,
} from "./types";
export { DEFAULT_VISION_PULL, VISION_MODEL_CANDIDATES } from "./types";
export { assembleVisionStatement, majorityKind, recheckPdfBalance } from "./vision";
export {
  pdfBalanceGap,
  pdfBalanceState,
  pdfImportAllowed,
  pdfReviewReadiness,
  splitPdfUnparsed,
} from "./review";
export {
  PDF_ENGINE_MISSING,
  diagnosePdfSetup,
  isPdfEngineMissing,
  pdfEngineMessage,
  pdfSetupMessage,
  visionPullCandidate,
} from "./setup";
export { readPdfAgain, reassembleRun, runPdfImport } from "./pipeline";
