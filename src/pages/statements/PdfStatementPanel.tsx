/**
 * PDF statement panel: extraction method, gate checks, period and balances, and the explicit
 * retry actions (OCR, AI layout, vision). Pure presentation; every value from the PDF or a
 * model is rendered as plain text and money comes from integer cents.
 */
import type { PdfGateCheck, PdfParseOutcome } from "../../core";
import { Button, Card, Checkbox, InlineAlert, Money, Spinner } from "../../components";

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
  /** Present only while an LLM call runs and the provider can cancel it. */
  onCancel?: () => void;
  /** Present only when the outcome has a layout worth saving. */
  saveLayout?: { checked: boolean; onChange: (checked: boolean) => void };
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
  saveLayout,
}: PdfStatementPanelProps) {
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
        {busy && <Spinner label="Reading PDF" />}
      </div>

      {outcome.status === "no_text_layer" ? (
        <p className="statements-pdf__notice">
          This PDF has no text layer (it is probably a scan).
        </p>
      ) : (
        failed && <p className="statements-pdf__notice">{outcome.message}</p>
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
        <div className="statements-pdf__actions">
          <Button disabled={busy || !ocrInstalled} onClick={onTryOcr}>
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
