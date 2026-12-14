/* eslint-disable @typescript-eslint/no-unused-vars -- stub with final signatures; task 03 replaces the bodies and removes this line. */
/** Review rules for a read PDF: when Review opens and when Import is allowed. No SQL, no I/O. */
import type { PdfParseOutcome } from "../pdf-types";
import type { PdfReviewReadiness } from "./types";

/** How ready a PDF outcome is for review and import. */
export function pdfReviewReadiness(_outcome: PdfParseOutcome | null): PdfReviewReadiness {
  throw new Error("not implemented");
}

/** Whether Import is allowed for `readiness`, given the user's "I checked these lines" tick. */
export function pdfImportAllowed(_readiness: PdfReviewReadiness, _confirmed: boolean): boolean {
  throw new Error("not implemented");
}
