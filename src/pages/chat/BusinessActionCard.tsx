/**
 * Inline Confirm/Cancel card for a prepared AI business action (design-brief D5). Writes only
 * through `setToolCallAction` (claim first), `executeBusinessAction` and
 * `finalizeToolCallAction`. All text is plain React text (never HTML).
 */
import { useId, useRef, useState } from "react";
import {
  executeBusinessAction,
  type BusinessActionOutcome,
  type PreparedBusinessAction,
  type Repositories,
} from "../../core";
import { deleteInvoiceFiles } from "../../invoice-files";
import { Button, InlineAlert } from "../../components";
import type { BusinessPageProps } from "../../modules/business/page-props";

export type ActionStatus = "pending" | "confirmed" | "cancelled" | "failed";

export interface ActionCallState {
  /** Persisted tool-call id; null until the turn is stored (or never, for unsaved turns). */
  id: number | null;
  actionStatus: ActionStatus | null;
  actionResultJson: string | null;
}

const NOT_SAVED_MESSAGE =
  "This action can't be confirmed because the conversation wasn't saved — ask again.";
const NOT_RECORDED_MESSAGE = "Confirmed — outcome not recorded; check Invoices";

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The persisted outcome, or null when absent or malformed. */
function parseOutcome(json: string | null): BusinessActionOutcome | null {
  if (json === null) return null;
  try {
    const v: unknown = JSON.parse(json);
    if (isRecord(v) && typeof v.ok === "boolean" && typeof v.message === "string") {
      return v as unknown as BusinessActionOutcome;
    }
  } catch {
    // not JSON
  }
  return null;
}

function errorMessage(e: unknown): string {
  return e instanceof Error && e.message !== "" ? e.message : String(e);
}

export function BusinessActionCard({
  repos,
  prepared,
  call,
  streaming,
  today,
  onOpenPage,
  onChange,
  onReload,
}: {
  repos: Repositories;
  prepared: PreparedBusinessAction;
  call: ActionCallState;
  /** True while the turn that produced the card is still running. */
  streaming: boolean;
  today: string;
  onOpenPage?: BusinessPageProps["onOpenPage"];
  onChange: (id: number, status: ActionStatus, resultJson: string | null) => void;
  /** Reload the persisted state (a claim lost to an earlier decision). */
  onReload: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const busyRef = useRef(false);
  const { summary, action } = prepared;
  const id = call.id;
  const status = call.actionStatus;

  async function confirm(): Promise<void> {
    if (id === null || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setFailure(null);
    try {
      const claimed = await repos.chat.setToolCallAction(id, "confirmed", null);
      if (!claimed) {
        await onReload();
        return;
      }
      let outcome = await executeBusinessAction(repos, action, today);
      if (outcome.ok && action.kind === "delete_invoice" && outcome.deletedDocumentPaths?.length) {
        const problems: string[] = [];
        try {
          const results = await deleteInvoiceFiles(outcome.deletedDocumentPaths);
          for (const r of results) {
            if (r.status === "error") problems.push(`${r.path}: ${r.message ?? "error"}`);
          }
        } catch (e) {
          problems.push(errorMessage(e));
        }
        if (problems.length > 0) {
          outcome = {
            ...outcome,
            message: `${outcome.message} Some archived files could not be deleted: ${problems.join("; ")}`,
          };
        }
      }
      const json = JSON.stringify(outcome);
      const finalStatus = outcome.ok ? "confirmed" : "failed";
      const saved = await repos.chat.finalizeToolCallAction(id, finalStatus, json);
      if (saved) onChange(id, finalStatus, json);
      else await onReload();
    } catch (e) {
      setFailure(`Could not complete the action: ${errorMessage(e)}`);
      await onReload().catch(() => undefined);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  async function cancel(): Promise<void> {
    if (id === null || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setFailure(null);
    try {
      const done = await repos.chat.setToolCallAction(id, "cancelled", null);
      if (done) onChange(id, "cancelled", null);
      else await onReload();
    } catch (e) {
      setFailure(`Could not cancel the action: ${errorMessage(e)}`);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  const outcome = parseOutcome(call.actionResultJson);
  let state: "saving" | "unsaved" | "pending" | "unrecorded" | "confirmed" | "failed" | "cancelled";
  if (id === null || status === null) state = streaming ? "saving" : "unsaved";
  else if (status === "pending") state = "pending";
  else if (status === "cancelled") state = "cancelled";
  else if (status === "failed") state = "failed";
  else state = outcome === null ? "unrecorded" : "confirmed";

  const okOutcome = outcome?.ok === true ? outcome : null;
  const showOpen = state === "confirmed" && action.kind !== "delete_invoice" && onOpenPage;
  const headingId = useId();

  return (
    <section className="chat-action-card" aria-labelledby={headingId}>
      <h3 id={headingId} className="chat-action-title">
        {summary.title}
      </h3>
      <dl className="chat-action-rows">
        {summary.lines.map((line, i) => (
          <div key={i} className="chat-action-row">
            <dt>{line.label}</dt>
            <dd>{line.value}</dd>
          </div>
        ))}
      </dl>
      {summary.warnings.map((w, i) => (
        <InlineAlert key={i} tone="warning">
          {w}
        </InlineAlert>
      ))}
      {(state === "pending" || state === "saving") && (
        <div className="chat-action-buttons">
          <Button
            variant="primary"
            aria-label={state === "pending" && !busy ? `Confirm: ${summary.title}` : undefined}
            disabled={state === "saving" || busy}
            onClick={() => void confirm()}
          >
            {state === "saving" ? "Saving…" : busy ? "Working…" : "Confirm"}
          </Button>
          <Button
            aria-label={state === "pending" && !busy ? `Cancel: ${summary.title}` : undefined}
            disabled={state === "saving" || busy}
            onClick={() => void cancel()}
          >
            {state === "saving" ? "Saving…" : "Cancel"}
          </Button>
        </div>
      )}
      {failure !== null && <InlineAlert tone="error">{failure}</InlineAlert>}
      {state === "failed" && (
        <InlineAlert tone="error" title="Failed">
          {outcome?.message ?? "The action failed."}
        </InlineAlert>
      )}
      <div className="chat-action-status" aria-live="polite">
        {state === "unsaved" && <p className="chat-action-note">{NOT_SAVED_MESSAGE}</p>}
        {state === "unrecorded" && <p className="chat-action-note">{NOT_RECORDED_MESSAGE}</p>}
        {state === "confirmed" && (
          <p className="chat-action-note chat-action-confirmed">
            <strong>Confirmed.</strong> {okOutcome?.message}
          </p>
        )}
        {state === "cancelled" && (
          <p className="chat-action-note chat-action-cancelled">Cancelled — nothing was changed.</p>
        )}
      </div>
      {showOpen && okOutcome !== null && (
        <div className="chat-action-buttons">
          {okOutcome.invoiceId !== undefined && (
            <Button
              size="sm"
              onClick={() => onOpenPage("invoices", { invoiceId: okOutcome.invoiceId })}
            >
              Open invoice
            </Button>
          )}
          {okOutcome.invoiceId === undefined && okOutcome.customerId !== undefined && (
            <Button size="sm" onClick={() => onOpenPage("customers")}>
              Open customer
            </Button>
          )}
        </div>
      )}
    </section>
  );
}
