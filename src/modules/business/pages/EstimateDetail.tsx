/**
 * Estimate detail: header, lines, totals, documents and the lifecycle actions (send by mailto,
 * mark accepted/declined, convert to invoice, generate documents, delete). All persistence goes
 * through `src/core`; file work goes through the `src/modules/business/invoice-files.ts` bridge.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft } from "lucide-react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import {
  Button,
  ConfirmDialog,
  InlineAlert,
  Money,
  Toast,
  TOAST_LONG_DURATION_MS,
} from "../../../components";
import {
  acceptEstimate,
  buildEstimateEmail,
  convertEstimateToInvoice,
  declineEstimate,
  deleteEstimate,
  formatLocalIsoDate,
  getEstimateDetail,
  markEstimateSent,
  type EstimateDetail as EstimateDetailData,
  type EstimateDisplayStatus,
  type Repositories,
  deleteEstimateDocument,
  documentDeletable,
  type EstimateDocument,
} from "../../../core";
import { useBookReadOnly } from "../../../book-access";
import type { BusinessPageId } from "../page-props";
import {
  documentDeleteErrorText,
  documentDeletedNotice,
  documentFileIo,
  INVALID_LOGO_MESSAGE,
} from "../invoice-files";
import { DELETE_READ_ONLY_REASON, DeleteDocumentDialog } from "./DeleteDocumentDialog";
import { milliToText } from "./invoice-format";
import { generateEstimateDocuments, PartialArchiveError, useEmailReview } from "./use-email-review";

function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "object" && e !== null) {
    const obj = e as { kind?: unknown; message?: unknown };
    if (obj.kind === "no_book_open") return "Open a book before archiving estimate documents.";
    if (obj.kind === "invalid_logo") return INVALID_LOGO_MESSAGE;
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
  onOpenPage: (
    id: BusinessPageId,
    opts?: { invoiceId?: number; businessId?: number; businessTab?: string },
  ) => void;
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
  const readOnly = useBookReadOnly();
  const [detail, setDetail] = useState<EstimateDetailData | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [tick, setTick] = useState(0);
  const [docToDelete, setDocToDelete] = useState<EstimateDocument | null>(null);

  // Success message waits for the reload so message and data are always consistent.
  const pendingNotice = useRef<string | null>(initialNotice);

  const reload = useCallback(() => setTick((n) => n + 1), []);

  const emailReview = useEmailReview({
    repos,
    documentPage: "estimate",
    onDone: (message) => {
      pendingNotice.current = message;
      setError(null);
      setNotice(null);
      reload();
      onChanged?.();
    },
    onChanged: () => {
      reload();
      onChanged?.();
    },
    onError: (message) => {
      setNotice(null);
      setError(message);
    },
    onOpenSettings: () =>
      onOpenPage("business-settings", { businessId: d.business_id, businessTab: "email" }),
  });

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

  /** Deletes one unsent generated file: the file and its row, then the list reloads. */
  async function confirmDeleteDocument() {
    const doc = docToDelete;
    if (readOnly) return; // never remove a file the book cannot record
    if (!doc) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    pendingNotice.current = null;
    try {
      const result = await deleteEstimateDocument(repos, d.id, doc.id, await documentFileIo());
      setDocToDelete(null);
      pendingNotice.current = documentDeletedNotice(doc, result);
      reload();
      onChanged?.();
    } catch (e) {
      setDocToDelete(null);
      setError(documentDeleteErrorText(e));
    } finally {
      setBusy(false);
    }
  }

  function send() {
    void emailReview.start({
      businessId: d.business_id,
      title: "Send estimate by email",
      load: () => buildEstimateEmail(repos, d.id, today),
      prepare: async () => {
        const { pdf } = await generateEstimateDocuments(repos, d.id, today);
        if (!pdf) throw new Error("The PDF could not be made, so nothing was sent.");
        return [pdf];
      },
      record: async () => {
        if (d.status === "draft") await markEstimateSent(repos, d.id, today);
      },
      notices: {
        sent: (to) => `Estimate sent with Outlook to ${to}.`,
        mail: () => "Email opened. Attach the generated PDF manually in your mail app.",
      },
    });
  }

  async function generate() {
    await run(async () => {
      try {
        return (await generateEstimateDocuments(repos, d.id, today)).message;
      } catch (e) {
        if (e instanceof PartialArchiveError && e.recorded > 0) reload();
        throw e;
      }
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
          <Button variant="primary" disabled={busy || emailReview.starting} onClick={() => send()}>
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
              </Button>{" "}
              {documentDeletable(doc) ? (
                <>
                  <Button
                    size="sm"
                    variant="danger"
                    data-testid="document-delete"
                    aria-label={`Delete ${basename(doc.archived_path)}`}
                    disabled={busy}
                    aria-disabled={readOnly || undefined}
                    aria-describedby={readOnly ? `doc-delete-reason-${doc.id}` : undefined}
                    title={readOnly ? DELETE_READ_ONLY_REASON : undefined}
                    onClick={() => {
                      if (!readOnly) setDocToDelete(doc);
                    }}
                  >
                    Delete
                  </Button>
                  {readOnly && (
                    <span id={`doc-delete-reason-${doc.id}`} className="ui-visually-hidden">
                      {DELETE_READ_ONLY_REASON}
                    </span>
                  )}
                </>
              ) : (
                doc.emailed_at !== null && (
                  <span className="invoice-detail__emailed" data-testid="document-emailed">
                    Emailed
                  </span>
                )
              )}
            </li>
          ))}
        </ul>
      )}

      <DeleteDocumentDialog
        open={docToDelete !== null}
        fileName={docToDelete ? basename(docToDelete.archived_path) : ""}
        kind={docToDelete ? docToDelete.kind.toUpperCase() : ""}
        version={docToDelete?.version ?? 0}
        busy={busy}
        onConfirm={() => void confirmDeleteDocument()}
        onCancel={() => setDocToDelete(null)}
      />
      <ConfirmDialog
        open={confirmDelete}
        title="Delete estimate"
        message="Delete this draft estimate? This cannot be undone."
        confirmLabel="Delete"
        tone="danger"
        onConfirm={doDelete}
        onCancel={() => setConfirmDelete(false)}
      />
      {emailReview.dialog}
    </section>
  );
}
