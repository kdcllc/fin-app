/** Review rules for a read PDF: when Review opens and when Import is allowed. No SQL, no I/O. */
import { isPossibleMissedLine } from "../pdf-statement";
import type { PdfExtractionMethod, PdfGateCheck, PdfParseOutcome } from "../pdf-types";
import type { UnparsedLine } from "../statement-types";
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

/**
 * Splits unparsed lines into those that need attention (may be missed transactions; every line of
 * a vision read) and the rest. Order is kept; nothing is dropped.
 */
export function splitPdfUnparsed(
  method: PdfExtractionMethod,
  unparsed: readonly UnparsedLine[],
): { attention: UnparsedLine[]; other: UnparsedLine[] } {
  const attention: UnparsedLine[] = [];
  const other: UnparsedLine[] = [];
  for (const u of unparsed) {
    if (method === "vision" || isPossibleMissedLine(u)) attention.push(u);
    else other.push(u);
  }
  return { attention, other };
}

/** Whether the opening plus transactions equals the closing balance: match, mismatch or unknown. */
export function pdfBalanceState(outcome: PdfParseOutcome | null): "match" | "mismatch" | "unknown" {
  if (outcome === null || outcome.statement === null || outcome.gate === null) return "unknown";
  const check = outcome.gate.checks.find((c) => c.id === "balance_equation");
  if (check === undefined) return "mismatch";
  if (check.ok) return "match";
  return check.detail.endsWith("balance not found") ? "unknown" : "mismatch";
}

/**
 * Opening plus the lines against the closing balance, as stored on the statement. Null unless the
 * balances do not match and both are on the statement.
 */
export function pdfBalanceGap(
  outcome: PdfParseOutcome | null,
): { expected_cents: number; stated_cents: number } | null {
  if (pdfBalanceState(outcome) !== "mismatch") return null;
  const statement = outcome?.statement;
  if (statement == null) return null;
  const opening = statement.opening_balance?.amount_cents ?? null;
  const closing = statement.ledger_balance?.amount_cents ?? null;
  if (opening === null || closing === null) return null;
  const sum = statement.lines.reduce((total, l) => total + l.amount_cents, 0);
  return { expected_cents: opening + sum, stated_cents: closing };
}
