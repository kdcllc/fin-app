/* eslint-disable @typescript-eslint/no-unused-vars -- stub with final signatures; task 02 replaces the bodies and removes this line. */
/**
 * Vision assembly: turns a raw vision read into a statement for a chosen kind, locally and
 * without a model call. Money is integer cents; no SQL, no I/O.
 */
import type { PdfParseOutcome } from "../pdf-types";
import type { PdfPageSummaryRow, StatementKind, VisionRawRead } from "./types";

/** Majority of the chunk labels; a tie goes to the first chunk's label. */
export function majorityKind(_raw: VisionRawRead): StatementKind {
  throw new Error("not implemented");
}

/** Assembles a vision read into an outcome and a per-page summary for `kind`. */
export function assembleVisionStatement(
  _raw: VisionRawRead,
  _kind: StatementKind,
): { outcome: PdfParseOutcome; page_summary: PdfPageSummaryRow[] } {
  throw new Error("not implemented");
}
