/**
 * Inline Confirm/Cancel card for a prepared module action (bill payment, receipt, …). Writes
 * only through `setToolCallAction` (claim first), the given `execute` and
 * `finalizeToolCallAction`. All text is plain React text (never HTML).
 */
import { useId, useRef, useState } from "react";
import type { Repositories } from "../../core";
import { Button, InlineAlert } from "../../components";
import type { ModuleActionCall } from "../../modules/types";
import {
  parseActionOutcome,
  type ActionOutcomeBase,
  type PreparedSummary,
} from "./prepared-action";

type Status = "pending" | "confirmed" | "cancelled" | "failed";

export interface PreparedActionCardProps {
  repos: Repositories;
  summary: PreparedSummary;
  call: ModuleActionCall;
  /** True while the turn that produced the card is still running. */
  streaming: boolean;
  /** Runs the confirmed action; validation problems come back as `{ ok: false }`. */
  execute: () => Promise<ActionOutcomeBase>;
  /** Shown after a successful confirm, e.g. "Open Register". */
  openLabel?: string;
  onOpen?: (outcome: ActionOutcomeBase & Record<string, unknown>) => void;
  /** Where to look when the outcome was not stored. */
  checkPlace: string;
  onChange: (id: number, status: Status, resultJson: string | null) => void;
  onReload: () => Promise<void>;
}

function errorMessage(e: unknown): string {
  return e instanceof Error && e.message !== "" ? e.message : String(e);
}

export function PreparedActionCard({
  repos,
  summary,
  call,
  streaming,
  execute,
  openLabel,
  onOpen,
  checkPlace,
  onChange,
  onReload,
}: PreparedActionCardProps) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const busyRef = useRef(false);
  const headingId = useId();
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
      const outcome = await execute();
      const json = JSON.stringify(outcome);
      const finalStatus = outcome.ok ? "confirmed" : "failed";
      const saved = await repos.chat.finalizeToolCallAction(id, finalStatus, json);
      if (saved) onChange(id, finalStatus, json);
      else await onReload();
    } catch (e) {
      setFailure(`Could not complete it: ${errorMessage(e)}`);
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
      setFailure(`Could not cancel: ${errorMessage(e)}`);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  const outcome = parseActionOutcome(call.actionResultJson);
  let state: "saving" | "unsaved" | "pending" | "unrecorded" | "confirmed" | "failed" | "cancelled";
  if (id === null || status === null) state = streaming ? "saving" : "unsaved";
  else if (status === "pending") state = "pending";
  else if (status === "cancelled") state = "cancelled";
  else if (status === "failed") state = "failed";
  else state = outcome === null ? "unrecorded" : "confirmed";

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
          {outcome?.message ?? "Nothing was saved."}
        </InlineAlert>
      )}
      <div className="chat-action-status" aria-live="polite">
        {state === "unsaved" && (
          <p className="chat-action-note">
            This can&apos;t be confirmed because the conversation wasn&apos;t saved — ask again.
          </p>
        )}
        {state === "unrecorded" && (
          <p className="chat-action-note">Confirmed — outcome not recorded; check {checkPlace}</p>
        )}
        {state === "confirmed" && (
          <p className="chat-action-note chat-action-confirmed">
            <strong>Confirmed.</strong> {outcome?.message}
          </p>
        )}
        {state === "cancelled" && (
          <p className="chat-action-note chat-action-cancelled">Cancelled — nothing was changed.</p>
        )}
      </div>
      {state === "confirmed" && outcome?.ok === true && openLabel && onOpen && (
        <div className="chat-action-buttons">
          <Button
            size="sm"
            onClick={() => onOpen(outcome as ActionOutcomeBase & Record<string, unknown>)}
          >
            {openLabel}
          </Button>
        </div>
      )}
    </section>
  );
}
