/** Review rules for a read PDF: when Review opens and when Import is allowed. No SQL, no I/O. */
import type { PdfGateCheck, PdfParseOutcome } from "../pdf-types";
import type { PdfReviewReadiness } from "./types";

const NO_STATEMENT = "No statement could be read from this PDF.";
const NO_OPENING = "The opening balance was not found.";
const NO_CLOSING = "The closing balance was not found.";

const CHECK_LABELS: Record<PdfGateCheck["id"], string> = {
  balance_equation: "Balance equation",
  running_balance: "Running balance",
  coverage: "Coverage",
  period: "Statement period",
};

function failedCheckMessages(checks: readonly PdfGateCheck[]): string[] {
  return checks.filter((c) => !c.ok).map((c) => `${CHECK_LABELS[c.id]}: ${c.detail}`);
}

/**
 * How ready a PDF outcome is for review and import.
 *
 * - no outcome or no statement → `blocked`
 * - every check passes → `ready`
 * - the balance equation passes but another check fails → `warnings`
 * - the balance equation fails or is missing (including no gate) → `needs_confirmation`
 *
 * Accepted risk: balances read but period dates missing gives `warnings` (the balance
 * equation passed), so the PDF imports without the tick.
 */
export function pdfReviewReadiness(outcome: PdfParseOutcome | null): PdfReviewReadiness {
  if (outcome === null || outcome.statement === null) {
    const message = outcome !== null && "message" in outcome ? outcome.message : "";
    return { level: "blocked", reason: message !== "" ? message : NO_STATEMENT };
  }
  const gate = outcome.gate;
  if (gate?.ok === true) return { level: "ready" };
  const checks = gate?.checks ?? [];
  const failed = failedCheckMessages(checks);
  const balanceOk = checks.some((c) => c.id === "balance_equation" && c.ok);
  if (balanceOk) return { level: "warnings", warnings: failed };

  const reasons = [...failed];
  const { statement } = outcome;
  if (statement.opening_balance == null && !reasons.includes(NO_OPENING)) reasons.push(NO_OPENING);
  if (statement.ledger_balance === null && !reasons.includes(NO_CLOSING)) reasons.push(NO_CLOSING);
  return { level: "needs_confirmation", reasons };
}

/** Whether Import is allowed for `readiness`, given the user's "I checked these lines" tick. */
export function pdfImportAllowed(readiness: PdfReviewReadiness, confirmed: boolean): boolean {
  switch (readiness.level) {
    case "ready":
    case "warnings":
      return true;
    case "needs_confirmation":
      return confirmed;
    case "blocked":
      return false;
  }
}
