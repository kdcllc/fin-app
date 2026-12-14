/**
 * PDF statement panel of the PDF import module: extraction method, progress, gate checks,
 * review readiness, period and balances, the per-page summary of a vision read, and the one
 * "Read again" action. Pure presentation (props only, no core calls); every value from the PDF
 * or a model is rendered as plain text and money comes from integer cents.
 */
import { useEffect, useState, type ReactNode } from "react";
import type { PdfGateCheck, PdfImportRun, PdfReviewReadiness } from "../../../core";
import { Button, Card, Checkbox, InlineAlert, Money } from "../../../components";
import { PdfPageSummary } from "./PdfPageSummary";

const CHECK_LABELS: Record<PdfGateCheck["id"], string> = {
  balance_equation: "Balance equation",
  running_balance: "Running balance",
  coverage: "Coverage",
  period: "Statement period",
};

export interface PdfImportPanelProps {
  /** The latest read of the PDF; null before anything was read. */
  run: PdfImportRun | null;
  /** Display name of the extraction method (Text / OCR / Vision). */
  methodLabel: string;
  readiness: PdfReviewReadiness;
  busy: boolean;
  /** Names the running step ("Reading with the vision model — page 2 of 5"); shown while busy. */
  statusText?: string;
  error: string | null;
  canReadAgain: boolean;
  onReadAgain: () => void;
  /** Present only while a step runs that can be cancelled. */
  onCancel?: () => void;
  /** Present only when the result has a layout worth saving. */
  saveLayout?: { checked: boolean; onChange: (checked: boolean) => void };
  /** Setup guidance (a `PdfSetupHelp`), rendered inside the panel when given. */
  setupHelp?: ReactNode;
}

function formatElapsed(seconds: number): string {
  const m = Math.floor(seconds / 60);
  return `${m}:${String(seconds % 60).padStart(2, "0")}`;
}

/** Whole seconds since `busy` became true, ticking once per second; cleared on idle/unmount. */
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

function ReadinessLine({ readiness }: { readiness: PdfReviewReadiness }) {
  switch (readiness.level) {
    case "ready":
      return (
        <div className="statements-pdf__readiness statements-pdf__readiness--ready">
          <p>All checks passed.</p>
        </div>
      );
    case "warnings":
      return (
        <div className="statements-pdf__readiness statements-pdf__readiness--warnings">
          <p>You can review and import. Check these first:</p>
          <ul>
            {readiness.warnings.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        </div>
      );
    case "needs_confirmation":
      return (
        <div className="statements-pdf__readiness statements-pdf__readiness--confirm">
          <p>
            Some checks failed or a balance is missing, so check each line against your statement
            before importing.
          </p>
          <ul>
            {readiness.reasons.map((r, i) => (
              <li key={i}>{r}</li>
            ))}
          </ul>
        </div>
      );
    case "blocked":
      return (
        <div className="statements-pdf__readiness statements-pdf__readiness--blocked">
          <p>{readiness.reason}</p>
        </div>
      );
  }
}

export function PdfImportPanel({
  run,
  methodLabel,
  readiness,
  busy,
  statusText,
  error,
  canReadAgain,
  onReadAgain,
  onCancel,
  saveLayout,
  setupHelp,
}: PdfImportPanelProps) {
  const elapsed = useElapsedSeconds(busy);
  const outcome = run?.outcome ?? null;
  const statement = outcome?.statement ?? null;
  const opening = statement?.opening_balance ?? null;
  const closing = statement?.ledger_balance ?? null;
  const pageSummary = run?.page_summary ?? null;

  return (
    <Card title="PDF statement" className="statements-pdf">
      <div className="statements-pdf__head">
        <span className="statements-pdf__method">
          Extraction: <span className="statements-flag">{methodLabel}</span>
        </span>
        {busy && (
          <span className="ui-spinner" aria-hidden="true">
            <span className="ui-spinner__dot" />
          </span>
        )}
      </div>

      {busy && (
        <p className="statements-pdf__status">
          <span role="status">{statusText ?? "Working…"}</span>
          {` · ${formatElapsed(elapsed)}`}
        </p>
      )}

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

      <ReadinessLine readiness={readiness} />

      {statement !== null && (
        <dl className="statements-pdf__facts">
          <dt>Period</dt>
          <dd>
            {statement.period_start !== null && statement.period_end !== null
              ? `${statement.period_start} – ${statement.period_end}`
              : "unknown"}
          </dd>
          <dt>Opening balance</dt>
          <dd>{opening === null ? "unknown" : <Money cents={opening.amount_cents} />}</dd>
          <dt>Closing balance</dt>
          <dd>{closing === null ? "unknown" : <Money cents={closing.amount_cents} />}</dd>
          <dt>Parsed lines</dt>
          <dd>{statement.lines.length}</dd>
        </dl>
      )}

      {run !== null && pageSummary !== null && (
        <PdfPageSummary
          rows={pageSummary}
          kind={run.kind ?? pageSummary[0]?.kind_label ?? "bank"}
        />
      )}

      {setupHelp}

      {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}

      <div className="statements-pdf__actions">
        <Button disabled={busy || !canReadAgain} onClick={onReadAgain}>
          Read again
        </Button>
        {busy && onCancel !== undefined && <Button onClick={onCancel}>Cancel</Button>}
      </div>

      {saveLayout !== undefined && (
        <Checkbox
          label="Save this layout for future statements"
          checked={saveLayout.checked}
          onChange={(e) => saveLayout.onChange(e.target.checked)}
        />
      )}
    </Card>
  );
}
