/**
 * PDF statement panel: extraction method, gate checks, period and balances, and the explicit
 * retry actions (OCR, AI layout, vision). Pure presentation; every value from the PDF or a
 * model is rendered as plain text and money comes from integer cents.
 */
import { useEffect, useState } from "react";
import type { PdfGateCheck, PdfParseOutcome } from "../../core";
import { Button, Card, Checkbox, InlineAlert, Money } from "../../components";

const CHECK_LABELS: Record<PdfGateCheck["id"], string> = {
  balance_equation: "Balance equation",
  running_balance: "Running balance",
  coverage: "Coverage",
  period: "Statement period",
};

export interface PdfStatementPanelProps {
  outcome: PdfParseOutcome;
  /** Display name of the extraction method (Text / OCR / AI layout / Vision). */
  methodLabel: string;
  /** The PDF has an embedded text layer (enables "Learn layout with AI"). */
  hasTextLayer: boolean;
  ocrInstalled: boolean;
  /** A model is configured, so the LLM actions are offered. */
  llmAvailable: boolean;
  busy: boolean;
  error: string | null;
  onTryOcr: () => void;
  onLearnLayout: () => void;
  onTryVision: () => void;
  /** Names the running step ("Running OCR — page 2 of 5"); shown with the elapsed time while busy. */
  statusText?: string;
  /** Present only while an LLM call runs and the provider can cancel it. */
  onCancel?: () => void;
  /** Present only when the outcome has a layout worth saving. */
  saveLayout?: { checked: boolean; onChange: (checked: boolean) => void };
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

export function PdfStatementPanel({
  outcome,
  methodLabel,
  hasTextLayer,
  ocrInstalled,
  llmAvailable,
  busy,
  error,
  onTryOcr,
  onLearnLayout,
  onTryVision,
  onCancel,
  statusText,
  saveLayout,
}: PdfStatementPanelProps) {
  const elapsed = useElapsedSeconds(busy);
  const statement = outcome.statement;
  const opening = statement?.opening_balance ?? null;
  const closing = statement?.ledger_balance ?? null;
  const failed = outcome.status !== "ok";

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

      {outcome.status === "no_text_layer" ? (
        <p className="statements-pdf__notice">
          This PDF has no text layer (it is probably a scan).
        </p>
      ) : (
        failed && <p className="statements-pdf__notice">{outcome.message}</p>
      )}

      {busy && (
        <p className="statements-pdf__status">
          <span role="status">{statusText ?? "Working…"}</span>
          {` · ${formatElapsed(elapsed)}`}
        </p>
      )}

      {outcome.gate !== null && (
        <ul className="statements-pdf__checks" aria-label="Balance checks">
          {outcome.gate.checks.map((c) => (
            <li key={c.id} className={c.ok ? "statements-check--ok" : "statements-check--fail"}>
              <span aria-hidden="true">{c.ok ? "✓" : "✗"}</span>
              <span className="statements-pdf__sr">{c.ok ? "Passed" : "Failed"}</span>{" "}
              {CHECK_LABELS[c.id]}: {c.detail}
            </li>
          ))}
        </ul>
      )}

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

      {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}

      {failed && (
        <p className="statements-pdf__retry-hint">
          {!hasTextLayer
            ? "This looks like a scan: Try OCR is the recommended retry."
            : llmAvailable
              ? "The text layer was read but not understood. Learn layout with AI is the recommended retry; Try OCR is for scanned PDFs."
              : "The text layer was read but not understood. Set up a model in Settings → AI assistant to use Learn layout with AI; Try OCR is for scanned PDFs."}
        </p>
      )}

      {failed && (
        <div className="statements-pdf__actions">
          <Button
            disabled={busy || !ocrInstalled}
            onClick={onTryOcr}
            title={hasTextLayer ? "For scanned PDFs" : "Recommended for scanned PDFs"}
          >
            Try OCR
          </Button>
          {!ocrInstalled && (
            <span className="statements-pdf__hint">
              Download OCR models in Settings → AI assistant
            </span>
          )}
          {llmAvailable && hasTextLayer && (
            <Button disabled={busy} onClick={onLearnLayout}>
              Learn layout with AI
            </Button>
          )}
          {llmAvailable && (
            <Button disabled={busy} onClick={onTryVision}>
              Try vision model
            </Button>
          )}
          {busy && onCancel !== undefined && <Button onClick={onCancel}>Cancel</Button>}
        </div>
      )}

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
