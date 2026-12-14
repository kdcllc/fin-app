import { describe, expect, it } from "vitest";
import {
  DEFAULT_VISION_PULL,
  PDF_ENGINE_MISSING,
  VISION_MODEL_CANDIDATES,
  assembleVisionStatement,
  diagnosePdfSetup,
  isPdfEngineMissing,
  majorityKind,
  pdfEngineMessage,
  pdfImportAllowed,
  pdfReviewReadiness,
  pdfSetupMessage,
  readPdfAgain,
  reassembleRun,
  runPdfImport,
  visionPullCandidate,
  type PdfImportRun,
  type PdfImportStep,
  type PdfInstallKind,
  type PdfPageSummaryRow,
  type PdfPipelineOptions,
  type PdfReviewReadiness,
  type PdfSetupInput,
  type PdfSetupMessage,
  type PdfSetupProbeResult,
  type PdfSetupState,
  type PdfVisionModel,
  type StatementKind,
  type VisionChunkRaw,
  type VisionRawRead,
} from "../../src/core";

describe("pdf-import contract (reachable from src/core)", () => {
  it("exports every function", () => {
    const fns: Record<string, unknown> = {
      majorityKind,
      assembleVisionStatement,
      pdfReviewReadiness,
      pdfImportAllowed,
      diagnosePdfSetup,
      pdfSetupMessage,
      visionPullCandidate,
      runPdfImport,
      readPdfAgain,
      reassembleRun,
    };
    for (const [name, fn] of Object.entries(fns)) {
      expect(typeof fn, name).toBe("function");
    }
  });

  it("exports the PDF engine setup contract", () => {
    expect(typeof isPdfEngineMissing).toBe("function");
    expect(typeof pdfEngineMessage).toBe("function");
    expect(PDF_ENGINE_MISSING).toBe("PDFium library not found");
    const installs: PdfInstallKind[] = ["dev", "release"];
    expect(installs).toHaveLength(2);
  });

  it("exports the vision model constants", () => {
    expect(VISION_MODEL_CANDIDATES).toEqual(["qwen3.6:35b", "gemma4:26b", "qwen3.5:9b"]);
    expect(DEFAULT_VISION_PULL).toBe("qwen3.5:9b");
  });

  it("resolves every exported type name", () => {
    const kind: StatementKind = "bank";
    const step: PdfImportStep = "vision";
    const chunk: VisionChunkRaw = {
      first_page: 1,
      last_page: 3,
      statement_kind: "card",
      period_start: null,
      period_end: null,
      opening_balance: null,
      closing_balance: null,
      lines: [],
    };
    const raw: VisionRawRead = {
      page_count: 3,
      chunks: [chunk],
      fingerprint: "f",
      content_hash: "h",
    };
    const row: PdfPageSummaryRow = {
      page: 1,
      lines: 0,
      unread: 0,
      kind_label: "card",
      kind_mismatch: true,
    };
    const readiness: PdfReviewReadiness = { level: "needs_confirmation", reasons: ["r"] };
    const state: PdfSetupState = {
      kind: "no_models",
      pull_command: "ollama pull x",
      ocr_hint: false,
    };
    const input: PdfSetupInput = {
      reachable: false,
      reachable_detail: null,
      models: null,
      chosen_model: null,
      hardware: null,
      has_text_layer: true,
      ocr_installed: false,
    };
    const probe: PdfSetupProbeResult = {
      input: {
        reachable: false,
        reachable_detail: null,
        models: null,
        chosen_model: null,
        hardware: null,
      },
      ocr_installed: false,
      vision: null,
    };
    const message: PdfSetupMessage = { title: "t", body: "b", command: null, open_settings: true };
    const vision: PdfVisionModel | null = null;
    const options: PdfPipelineOptions = { kind, vision, ocr_installed: false };
    const run: PdfImportRun | null = null;
    expect([
      kind,
      step,
      raw,
      row,
      readiness,
      state,
      input,
      probe,
      message,
      options,
      run,
    ]).toHaveLength(11);
  });
});
