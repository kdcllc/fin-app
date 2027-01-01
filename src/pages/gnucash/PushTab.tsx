import type { CSSProperties } from "react";
import {
  Button,
  Card,
  Checkbox,
  ConfirmDialog,
  DataTable,
  DateInput,
  InlineAlert,
  Spinner,
} from "../../components";
import type { DataTableColumn } from "../../components";
import type { GnucashBookProbe, PushCandidate, PushCandidateStatus } from "../../core";
import { formatCents } from "../../ui-format";
import { probeBlockingMessage } from "./model";
import { isTickable, type PushState } from "./use-push";

const STATUS_LABEL: Record<PushCandidateStatus, string> = {
  ready: "Ready",
  possible_duplicate: "May already be in GnuCash",
  changed_since_push: "Changed since push",
  skipped: "Skipped",
};

/** Chip colors per status, from the shared status tokens (the stylesheet has one shared chip rule). */
const CHIP_STYLE: Record<PushCandidateStatus, CSSProperties> = {
  ready: { color: "var(--color-positive)", background: "var(--color-positive-bg)" },
  possible_duplicate: { color: "var(--color-warning)", background: "var(--color-warning-bg)" },
  changed_since_push: { color: "var(--color-info)", background: "var(--color-info-bg)" },
  skipped: { color: "var(--color-status-draft)", background: "var(--color-status-draft-bg)" },
};

export const XML_PUSH_MESSAGE =
  "Push needs a SQLite book, and this one is a GnuCash XML file. Open it in GnuCash, choose File, Save As, pick the sqlite3 data format, then link the new file on the Link book tab.";

interface PushTabProps {
  push: PushState;
  /** True when the linked book is a probed SQLite book. */
  bookOk: boolean;
  isXml: boolean;
  /** The probe result, so an unusable book shows why instead of a waiting message. */
  probe?: GnucashBookProbe | null;
  bookLinked: boolean;
}

export function PushTab({ push, bookOk, isXml, probe, bookLinked }: PushTabProps) {
  if (!bookLinked) {
    return (
      <InlineAlert tone="warning">Link a GnuCash book before pushing transactions.</InlineAlert>
    );
  }
  if (isXml) {
    return <InlineAlert tone="warning">{XML_PUSH_MESSAGE}</InlineAlert>;
  }
  if (!bookOk) {
    if (
      probe &&
      (probe.status === "unknown-schema" ||
        probe.status === "unreadable" ||
        probe.status === "missing")
    ) {
      return <InlineAlert tone="warning">{probeBlockingMessage(probe)}</InlineAlert>;
    }
    return <InlineAlert tone="warning">Checking linked GnuCash book…</InlineAlert>;
  }
  const busy = push.checking || push.pushing;
  const columns: Array<DataTableColumn<PushCandidate>> = [
    { id: "date", header: "Date", cell: (c) => c.date },
    { id: "description", header: "Description", cell: (c) => c.description },
    { id: "amount", header: "Amount", align: "end", cell: (c) => formatCents(c.amountCents) },
    { id: "accounts", header: "Accounts", cell: (c) => c.accounts.join(", ") },
    {
      id: "status",
      header: "Status",
      cell: (c) => (
        <span
          className={`gnucash-push-chip gnucash-push-chip--${c.status}`}
          style={CHIP_STYLE[c.status]}
        >
          {STATUS_LABEL[c.status]}
        </span>
      ),
    },
    { id: "reason", header: "Reason", cell: (c) => c.reason ?? "" },
    {
      id: "tick",
      header: "Push",
      cell: (c) => (
        <Checkbox
          label=""
          aria-label={`Push ${c.description}`}
          checked={push.ticked.has(c.transactionId)}
          disabled={busy || !isTickable(c)}
          onChange={(e) => push.toggle(c.transactionId, e.target.checked)}
        />
      ),
    },
  ];
  const count = push.ticked.size;
  // Never "Push 0 transactions": with nothing ticked the button names the action only.
  const pushLabel = count === 0 ? "Push" : `Push ${count} transaction${count === 1 ? "" : "s"}`;
  const pushReasonId = "gnucash-push-reason";

  return (
    <div className="gnucash-stack">
      <Card title="Push to GnuCash">
        <div className="gnucash-stack">
          <label className="gnucash-push-from">
            <span>Push from</span>
            <DateInput
              aria-label="Push from"
              value={push.pushFrom}
              onChange={push.setPushFrom}
              disabled={busy}
            />
          </label>
          <p className="gnucash-note">
            Older unpushed transactions appear when the date is moved back. Check only reads the
            book, so GnuCash can stay open; close it before you push.
          </p>
          <div className="gnucash-actions">
            <Button
              variant="primary"
              disabled={busy || push.pushFrom === ""}
              onClick={() => void push.check()}
            >
              {push.checking ? "Checking…" : "Check"}
            </Button>
          </div>
          {push.checking && <Spinner label="Reading the book…" />}
          {push.error !== null && <InlineAlert tone="error">{push.error}</InlineAlert>}
          {push.backupNote !== null && (
            <InlineAlert tone="warning">Backup: {push.backupNote}</InlineAlert>
          )}
        </div>
      </Card>

      {push.outcome !== null && (
        <Card title="Pushed">
          <div className="gnucash-stack">
            <p>
              Wrote {push.outcome.result.written.length} transaction
              {push.outcome.result.written.length === 1 ? "" : "s"}
              {push.outcome.result.verified ? ", verified" : ""}.
            </p>
            <p className="gnucash-note">Backup: {push.outcome.result.backupPath}</p>
            <div className="gnucash-actions">
              <Button disabled={busy} onClick={() => void push.check()}>
                Check again
              </Button>
            </div>
          </div>
        </Card>
      )}

      {push.candidates !== null && (
        <Card title="Transactions">
          <div className="gnucash-stack">
            <p className="gnucash-note">
              {push.counts.total} found: {push.counts.ready} ready, {push.counts.duplicates} may
              already be in GnuCash, {push.counts.changed} changed since push, {push.counts.skipped}{" "}
              skipped.
            </p>
            <DataTable
              aria-label="Push candidates"
              columns={columns}
              rows={push.candidates}
              getRowId={(c) => String(c.transactionId)}
              emptyState="No transactions to push from this date."
            />
            <div className="gnucash-actions">
              <Button
                variant="primary"
                disabled={busy || push.pushDisabledReason !== ""}
                aria-describedby={push.pushDisabledReason !== "" ? pushReasonId : undefined}
                onClick={() => push.setConfirmOpen(true)}
              >
                {pushLabel}
              </Button>
              {push.pushDisabledReason !== "" && (
                <span id={pushReasonId} className="gnucash-note">
                  {push.pushDisabledReason}
                </span>
              )}
            </div>
          </div>
        </Card>
      )}

      <ConfirmDialog
        open={push.confirmOpen}
        title="Push to GnuCash?"
        message={`Close GnuCash first. fin-app backs up the book, then writes ${count} transaction${count === 1 ? "" : "s"}.`}
        confirmLabel="Push"
        cancelLabel="Cancel"
        onConfirm={() => void push.push()}
        onCancel={() => push.setConfirmOpen(false)}
      />
    </div>
  );
}
