/**
 * Estimate detail: header, lines, totals, documents and the lifecycle actions (send by mailto,
 * mark accepted/declined, convert to invoice, generate documents, delete). All persistence goes
 * through `src/core`; file work goes through the `src/invoice-files.ts` bridge.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft } from "lucide-react";
import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import {
  Button,
  ConfirmDialog,
  InlineAlert,
  Money,
  Toast,
  TOAST_LONG_DURATION_MS,
} from "../../components";
import {
  acceptEstimate,
  buildEstimateEmail,
  buildEstimateRenderSpec,
  convertEstimateToInvoice,
  declineEstimate,
  deleteEstimate,
  formatLocalIsoDate,
  getEstimateDetail,
  markEstimateSent,
  recordEstimateDocument,
  type EstimateDetail as EstimateDetailData,
  type EstimateDisplayStatus,
  type ExistingInvoiceDocument,
  type Repositories,
} from "../../core";
import { archiveEstimateDocuments } from "../../invoice-files";
import type { BusinessPageId } from "../../modules/business/page-props";
import { milliToText } from "./invoice-format";

function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "object" && e !== null) {
    const obj = e as { kind?: unknown; message?: unknown };
    if (obj.kind === "no_book_open") return "Open a book before archiving estimate documents.";
    if (typeof obj.message === "string") return obj.message;
    if (typeof obj.kind === "string") return obj.kind;
  }
  return String(e);
}

function basename(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] ?? path;
}

const ESTIMATE_STATUS_LABEL: Record<EstimateDisplayStatus, string> = {
  draft: "Draft",
  sent: "Sent",
  accepted: "Accepted",
  declined: "Declined",
  expired: "Expired",
};

export function EstimateStatusBadge({ status }: { status: EstimateDisplayStatus }) {
  return (
    <span className={`estimate-status estimate-status--${status}`} data-status={status}>
      {ESTIMATE_STATUS_LABEL[status]}
    </span>
  );
}

export interface EstimateDetailProps {
  repos: Repositories;
  estimateId: number;
  onBack: () => void;
  onEdit: (id: number) => void;
  /** Called after the estimate was deleted; the message is shown by the list after it reloads. */
  onDeleted: (message: string) => void;
  /** Called after any action changed the estimate (so a parent list can refresh). */
  onChanged?: () => void;
  onOpenPage: (id: BusinessPageId, opts?: { invoiceId?: number }) => void;
  /** Shown once the first load commits (e.g. "Estimate created."). */
  initialNotice?: string | null;
}

export function EstimateDetail({
  repos,
  estimateId,
  onBack,
  onEdit,
  onDeleted,
  onChanged,
  onOpenPage,
  initialNotice = null,
}: EstimateDetailProps) {
  const [detail, setDetail] = useState<EstimateDetailData | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [tick, setTick] = useState(0);

  // Success message waits for the reload so message and data are always consistent.
  const pendingNotice = useRef<string | null>(initialNotice);

  const reload = useCallback(() => setTick((n) => n + 1), []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const d = await getEstimateDetail(repos, estimateId, formatLocalIsoDate(new Date()));
        if (cancelled) return;
        if (!d) {
          pendingNotice.current = null;
          setNotice(null);
          setError(`Estimate ${estimateId} does not exist.`);
          return;
        }
        setDetail(d);
        if (pendingNotice.current !== null) {
          setNotice(pendingNotice.current);
          pendingNotice.current = null;
        }
      } catch (e) {
        if (cancelled) return;
        pendingNotice.current = null;
        setNotice(null);
        setError(errorMessage(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, estimateId, tick]);

  if (detail === null) {
    return error !== null ? <InlineAlert tone="error">{error}</InlineAlert> : <p>Loading…</p>;
  }

  const d = detail;
  const today = formatLocalIsoDate(new Date());
  const isDraft = d.status === "draft";
  const isSent = d.status === "sent";
  const converted = d.converted_invoice_id !== null;
  const canConvert = d.status === "sent" || d.status === "accepted";

  /** Runs an action; success reloads (the notice follows the reload), failure shows the message. */
  async function run(action: () => Promise<string | void>) {
    setBusy(true);
    setError(null);
    setNotice(null);
    pendingNotice.current = null;
    try {
      const message = await action();
      pendingNotice.current = message || null;
      reload();
      onChanged?.();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function send() {
    await run(async () => {
      const draft = await buildEstimateEmail(repos, d.id, today);
      await openUrl(draft.mailto);
      if (d.status === "draft") await markEstimateSent(repos, d.id, today);
      return "Email opened. Attach the generated PDF manually in your mail app.";
    });
  }

  async function generate() {
    await run(async () => {
      const spec = await buildEstimateRenderSpec(repos, d.id);
      const existing: ExistingInvoiceDocument[] = [];
      for (const kind of ["pdf", "xlsx"] as const) {
        const newest = d.documents.find((doc) => doc.kind === kind);
        if (newest) {
          existing.push({
            kind,
            specSha256: newest.spec_sha256,
            archivedPath: newest.archived_path,
          });
        }
      }
      const year = Number((d.issue_date ?? today).slice(0, 4));
      const files = await archiveEstimateDocuments({
        spec,
        formats: ["pdf", "xlsx"],
        customerLabel: d.customer_name,
        year,
        existing,
      });
      const known = new Set(d.documents.map((doc) => doc.archived_path));
      let recorded = 0;
      try {
        for (const file of files) {
          if (file.kind === "attachment" || known.has(file.archivedPath)) continue;
          await recordEstimateDocument(repos, d.id, {
            kind: file.kind,
            archived_path: file.archivedPath,
            sha256: file.sha256,
            version: file.version,
            spec_sha256: file.specSha256,
          });
          recorded += 1;
        }
      } catch (e) {
        if (recorded > 0) reload();
        const failure = new Error(
          `Recorded ${recorded} of ${files.length} documents: ${errorMessage(e)}`,
        );
        (failure as { cause?: unknown }).cause = e;
        throw failure;
      }
      if (recorded === 0 && files.every((f) => f.deduplicated)) return "Already archived.";
      return recorded === 1 ? "Archived 1 document." : `Archived ${recorded} documents.`;
    });
  }

  async function reveal(path: string) {
    try {
      await revealItemInDir(path);
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  function doDelete() {
    setConfirmDelete(false);
    setBusy(true);
    setError(null);
    void deleteEstimate(repos, d.id)
      .then(() => {
        onChanged?.();
        onDeleted("Estimate deleted.");
      })
      .catch((e: unknown) => setError(errorMessage(e)))
      .finally(() => setBusy(false));
  }

  return (
    <section aria-label="Estimate detail">
      <div className="toolbar-row">
        <Button icon={<ArrowLeft size={16} />} onClick={onBack}>
          Back to estimates
        </Button>
        <h2>
          {d.number ?? "Draft"} <EstimateStatusBadge status={d.display_status} />
        </h2>
      </div>
      <Toast
        message={notice}
        durationMs={/\d/.test(notice ?? "") ? TOAST_LONG_DURATION_MS : undefined}
        onDismiss={() => setNotice(null)}
      />
      {error !== null && (
        <InlineAlert tone="error" onDismiss={() => setError(null)}>
          {error}
        </InlineAlert>
      )}

      <div className="toolbar-row" role="group" aria-label="Estimate actions">
        {isDraft && (
          <>
            <Button disabled={busy} onClick={() => onEdit(d.id)}>
              Edit
            </Button>
            <Button variant="danger" disabled={busy} onClick={() => setConfirmDelete(true)}>
              Delete
            </Button>
          </>
        )}
        {(isDraft || isSent) && (
          <Button variant="primary" disabled={busy} onClick={() => void send()}>
            {isDraft ? "Send" : "Re-send"}
          </Button>
        )}
        {isSent && (
          <>
            <Button
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await acceptEstimate(repos, d.id, today);
                  return "Estimate marked accepted.";
                })
              }
            >
              Mark accepted
            </Button>
            <Button
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await declineEstimate(repos, d.id, today);
                  return "Estimate marked declined.";
                })
              }
            >
              Mark declined
            </Button>
          </>
        )}
        {canConvert && (
          <Button
            disabled={converted || busy}
            onClick={() =>
              void run(async () => {
                await convertEstimateToInvoice(repos, d.id, today);
                return "Estimate converted; invoice draft created.";
              })
            }
          >
            Convert to invoice
          </Button>
        )}
        <Button disabled={busy} onClick={() => void generate()}>
          Generate documents
        </Button>
      </div>

      {d.converted_invoice_id !== null && (
        <p className="estimate-converted">
          <span>Converted to invoice.</span>
          <Button
            size="sm"
            onClick={() => onOpenPage("invoices", { invoiceId: d.converted_invoice_id ?? 0 })}
          >
            Open invoice
          </Button>
        </p>
      )}

      <dl aria-label="Estimate summary">
        <dt>Customer</dt>
        <dd>{d.customer_name}</dd>
        <dt>Issue date</dt>
        <dd>{d.issue_date ?? "—"}</dd>
        <dt>Valid until</dt>
        <dd>{d.valid_until ?? "—"}</dd>
        <dt>Total</dt>
        <dd data-testid="detail-total">
          <Money cents={d.total_cents} tone="none" />
        </dd>
      </dl>

      <h3>Lines</h3>
      <table className="ui-table" aria-label="Estimate lines">
        <thead>
          <tr>
            <th scope="col">Description</th>
            <th scope="col">Qty</th>
            <th scope="col">Unit price</th>
            <th scope="col">Amount</th>
          </tr>
        </thead>
        <tbody>
          {d.lines.map((line) => (
            <tr key={line.id}>
              <td>{line.description}</td>
              <td>{milliToText(line.quantity_milli)}</td>
              <td>
                <Money cents={line.unit_price_cents} tone="none" />
              </td>
              <td>
                <Money cents={line.amount_cents} tone="none" />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="estimate-totals">
        <span>
          Subtotal <Money cents={d.subtotal_cents} tone="none" />
        </span>
        {d.discount_cents > 0 && (
          <span>
            Discount <Money cents={d.discount_cents} tone="none" />
          </span>
        )}
        <span>
          Tax <Money cents={d.tax_cents} tone="none" />
        </span>
      </p>

      {d.custom_fields.length > 0 && (
        <>
          <h3>Custom fields</h3>
          <ul aria-label="Custom fields">
            {d.custom_fields.map((f) => (
              <li key={f.id}>
                {f.label}: {f.value}
              </li>
            ))}
          </ul>
        </>
      )}

      <h3>Documents</h3>
      {d.documents.length === 0 ? (
        <p>No documents.</p>
      ) : (
        <ul aria-label="Documents">
          {d.documents.map((doc) => (
            <li key={doc.id}>
              {doc.kind.toUpperCase()} v{doc.version} — {basename(doc.archived_path)}{" "}
              <Button
                size="sm"
                aria-label={`Reveal ${basename(doc.archived_path)} in folder`}
                onClick={() => void reveal(doc.archived_path)}
              >
                Reveal in folder
              </Button>
            </li>
          ))}
        </ul>
      )}

      <ConfirmDialog
        open={confirmDelete}
        title="Delete estimate"
        message="Delete this draft estimate? This cannot be undone."
        confirmLabel="Delete"
        tone="danger"
        onConfirm={doDelete}
        onCancel={() => setConfirmDelete(false)}
      />
    </section>
  );
}
