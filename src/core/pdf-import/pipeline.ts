/* eslint-disable @typescript-eslint/no-unused-vars -- stub with final signatures; task 05 replaces the bodies and removes this line. */
/**
 * The automatic PDF read: text parser first, then vision when a model is ready, OCR for scans
 * when no vision model is ready. Money is integer cents; SQL stays in the repositories.
 */
import type { Repositories } from "../index";
import type { PdfPort } from "../pdf-types";
import type { PdfImportRun, PdfPipelineOptions, StatementKind } from "./types";

/** Runs the automatic read of the PDF at `path`. */
export async function runPdfImport(
  _repos: Repositories,
  _port: PdfPort,
  _path: string,
  _options?: PdfPipelineOptions,
): Promise<PdfImportRun> {
  throw new Error("not implemented");
}

/** "Read again": re-runs the vision step when a model is ready, otherwise the whole run. */
export async function readPdfAgain(
  _repos: Repositories,
  _port: PdfPort,
  _path: string,
  _previous: PdfImportRun,
  _options?: PdfPipelineOptions,
): Promise<PdfImportRun> {
  throw new Error("not implemented");
}

/** Re-assembles a vision run for another kind, with no new model call. */
export function reassembleRun(_run: PdfImportRun, _kind: StatementKind): PdfImportRun {
  throw new Error("not implemented");
}
