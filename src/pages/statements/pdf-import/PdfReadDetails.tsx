/**
 * Collapsed "Details" of a PDF read: how it was read, the balance checks, the per-page summary
 * of a vision read, the save-layout choice and "Read again". Pure presentation; values from the
 * PDF or a model render as plain text.
 */
import type { ReactNode } from "react";
import type { PdfGateCheck, PdfImportRun } from "../../../core";
import { Button, Checkbox } from "../../../components";
import { PdfPageSummary } from "./PdfPageSummary";

const CHECK_LABELS: Record<PdfGateCheck["id"], string> = {
  balance_equation: "Balance equation",
  running_balance: "Running balance",
  coverage: "Coverage",
  period: "Statement period",
};

export interface PdfReadDetailsProps {
  run: PdfImportRun | null;
  /** Display name of the extraction method (Text / OCR / Vision). */
  methodLabel: string;
  canReadAgain: boolean;
  onReadAgain: () => void;
  busy: boolean;
  /** Present only when the result has a layout worth saving. */
  saveLayout?: { checked: boolean; onChange: (checked: boolean) => void };
  /** The AI setup help; shown here, under a one-line introduction, when rows were read. */
  setupHelp?: ReactNode;
}

export function PdfReadDetails({
  run,
  methodLabel,
  canReadAgain,
  onReadAgain,
  busy,
  saveLayout,
  setupHelp,
}: PdfReadDetailsProps) {
  const outcome = run?.outcome ?? null;
  const pageSummary = run?.page_summary ?? null;

  return (
    <details className="statements-details">
      <summary>Details</summary>
      <div className="statements-details__body">
        <p className="statements-details__method">
          Read with: <span className="statements-flag">{methodLabel}</span>
        </p>

        {outcome !== null && outcome.gate !== null && (
          <ul className="statements-pdf__checks" aria-label="Balance checks">
            {outcome.gate.checks.map((c) => (
              <li key={c.id} className={c.ok ? "statements-check--ok" : "statements-check--fail"}>
                <span aria-hidden="true">{c.ok ? "✓" : "✗"}</span>
                <span className="ui-visually-hidden">{c.ok ? "Passed" : "Failed"}</span>{" "}
                {CHECK_LABELS[c.id]}: {c.detail}
              </li>
            ))}
          </ul>
        )}

        {run !== null && pageSummary !== null && (
          <PdfPageSummary
            rows={pageSummary}
            kind={run.kind ?? pageSummary[0]?.kind_label ?? "bank"}
          />
        )}

        {setupHelp != null && (
          <div className="statements-details__setup">
            <p>An AI model can try reading this file again.</p>
            {setupHelp}
          </div>
        )}

        {saveLayout !== undefined && (
          <Checkbox
            label="Save this layout for future statements"
            checked={saveLayout.checked}
            onChange={(e) => saveLayout.onChange(e.target.checked)}
          />
        )}

        {canReadAgain && (
          <div className="statements-pdf__actions">
            <Button disabled={busy} onClick={onReadAgain}>
              Read again
            </Button>
          </div>
        )}
      </div>
    </details>
  );
}
