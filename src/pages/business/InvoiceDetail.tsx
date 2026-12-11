/**
 * Invoice detail: header, lines, payments, credit notes and documents, plus the lifecycle
 * actions (issue, mark sent, generate/attach documents, record payment, void, credit note,
 * write off, duplicate). All persistence goes through `src/core`; file work goes through the
 * `src/invoice-files.ts` bridge.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import {
  Button,
  ConfirmDialog,
  DateInput,
  Dialog,
  Field,
  InlineAlert,
  Money,
  Select,
  TextInput,
} from "../../components";
import {
  buildInvoiceEmail,
  buildReminderEmail,
  buildRenderSpec,
  createCreditNote,
  createLateFeeInvoice,
  createRecurringSchedule,
  daysPastDue,
  deleteInvoicePayment,
  deleteRecurringSchedule,
  duplicateInvoice,
  formatLocalIsoDate,
  getBusiness,
  getInvoiceDetail,
  getRecurringScheduleForInvoice,
  isOpenInvoice,
  issueInvoice,
  listInvoicePaymentsWithDeposits,
  listInvoices,
  listReminders,
  markSent,
  nextNumberPreview,
  nextRunDate,
  parseMoneyToCents,
  recordInvoiceDocument,
  recordManualPayment,
  recordReminder,
  suggestLateFees,
  unlinkPayment,
  updateRecurringSchedule,
  voidInvoice,
  writeOffInvoice,
  type Business,
  type ExistingInvoiceDocument,
  type InvoiceDetail as InvoiceDetailData,
  type InvoicePaymentWithDeposit,
  type InvoiceReminder,
  type LateFeeSuggestion,
  type RecurringFrequency,
  type RecurringSchedule,
  type Repositories,
} from "../../core";
import { archiveInvoiceDocuments, attachInvoiceFile } from "../../invoice-files";
import { centsToDollarText, milliToText } from "./invoice-format";

function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "object" && e !== null) {
    const obj = e as { kind?: unknown; message?: unknown };
    if (obj.kind === "no_book_open") return "Open a book before archiving invoice documents.";
    if (typeof obj.message === "string") return obj.message;
    if (typeof obj.kind === "string") return obj.kind;
  }
  return String(e);
}

/** An issued invoice is "#<number>"; an unnumbered draft is "draft #<id>". */
function invoiceLabel(inv: { id: number; number: string | null }): string {
  return inv.number !== null ? `#${inv.number}` : `draft #${inv.id}`;
}

const FREQUENCY_LABEL: Record<RecurringFrequency, string> = {
  weekly: "Weekly",
  biweekly: "Biweekly",
  monthly: "Monthly",
};

/** A recording failure part-way through archiving; earlier documents stay recorded. */
class PartialArchiveError extends Error {
  constructor(
    readonly recorded: number,
    total: number,
    cause: unknown,
  ) {
    super(`Archived ${recorded} of ${total} documents: ${errorMessage(cause)}`);
  }
}

const STATUS_LABEL: Record<string, string> = {
  draft: "Draft",
  sent: "Sent",
  partial: "Partial",
  paid: "Paid",
  overdue: "Overdue",
  void: "Void",
};

export function StatusBadge({ status }: { status: string }) {
  return (
    <span className={`invoice-status invoice-status--${status}`} data-status={status}>
      {STATUS_LABEL[status] ?? status}
    </span>
  );
}

async function loadLateFeeState(
  repos: Repositories,
  inv: InvoiceDetailData,
  today: string,
): Promise<LateFeeState> {
  const [suggestions, all] = await Promise.all([
    suggestLateFees(repos, inv.business_id, today),
    listInvoices(repos, { business_id: inv.business_id, customer_id: inv.customer_id }),
  ]);
  const existing = all.find((i) => i.late_fee_for_invoice_id === inv.id && i.status !== "void");
  return {
    suggestion: suggestions.find((s) => s.invoice_id === inv.id) ?? null,
    existingFee: existing ? { id: existing.id, number: existing.number } : null,
  };
}

function basename(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] ?? path;
}

type Modal =
  | "issue"
  | "payment"
  | "void"
  | "credit"
  | "writeoff"
  | "recurring"
  | "latefee"
  | "deleteSchedule"
  | null;

/** Why the late fee button is disabled, or `null` when it can be used. */
interface LateFeeState {
  suggestion: LateFeeSuggestion | null;
  existingFee: { id: number; number: string | null } | null;
}

export interface InvoiceDetailProps {
  repos: Repositories;
  invoiceId: number;
  onBack: () => void;
  onEditDraft: (id: number) => void;
  /** Called after any action changed the invoice (so a parent list can refresh). */
  onChanged?: () => void;
  /** Opens another invoice (late-fee links); the parent swaps the detail view. */
  onOpenInvoice?: (id: number) => void;
}

export function InvoiceDetail({
  repos,
  invoiceId,
  onBack,
  onEditDraft,
  onChanged,
  onOpenInvoice,
}: InvoiceDetailProps) {
  const [detail, setDetail] = useState<InvoiceDetailData | null>(null);
  const [business, setBusiness] = useState<Business | null>(null);
  const [payments, setPayments] = useState<InvoicePaymentWithDeposit[]>([]);
  const [schedule, setSchedule] = useState<RecurringSchedule | null>(null);
  const [reminders, setReminders] = useState<InvoiceReminder[]>([]);
  const [lateFee, setLateFee] = useState<LateFeeState>({ suggestion: null, existingFee: null });
  const [feeParent, setFeeParent] = useState<{ id: number; number: string | null } | null>(null);
  const [frequency, setFrequency] = useState<RecurringFrequency>("monthly");
  const [firstRun, setFirstRun] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [modal, setModal] = useState<Modal>(null);
  const [tick, setTick] = useState(0);

  // modal form state
  const [issueDate, setIssueDate] = useState("");
  const [numberOverride, setNumberOverride] = useState("");
  const [payAmount, setPayAmount] = useState("");
  const [payDate, setPayDate] = useState("");
  const [payNote, setPayNote] = useState("");
  const [reason, setReason] = useState("");
  const [creditAmount, setCreditAmount] = useState("");
  const [deletePaymentId, setDeletePaymentId] = useState<number | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);

  // Success message waits for the reload so message and data are always consistent.
  const pendingNotice = useRef<string | null>(null);

  const reload = useCallback(() => setTick((n) => n + 1), []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const d = await getInvoiceDetail(repos, invoiceId);
        if (cancelled) return;
        if (!d) {
          pendingNotice.current = null;
          setError(`Invoice ${invoiceId} does not exist.`);
          return;
        }
        const todayIso = formatLocalIsoDate(new Date());
        const overdue = isOpenInvoice(d) && daysPastDue(d, todayIso) > 0;
        const [biz, pays, sched, rems, parent, fee] = await Promise.all([
          getBusiness(repos, d.business_id),
          listInvoicePaymentsWithDeposits(repos, invoiceId),
          getRecurringScheduleForInvoice(repos, invoiceId),
          listReminders(repos, invoiceId),
          d.late_fee_for_invoice_id === null
            ? Promise.resolve(null)
            : getInvoiceDetail(repos, d.late_fee_for_invoice_id),
          overdue && d.late_fee_for_invoice_id === null
            ? loadLateFeeState(repos, d, todayIso)
            : Promise.resolve<LateFeeState>({ suggestion: null, existingFee: null }),
        ]);
        if (cancelled) return;
        setDetail(d);
        setBusiness(biz);
        setPayments(pays);
        setSchedule(sched);
        setReminders(rems);
        setFeeParent(parent === null ? null : { id: parent.id, number: parent.number });
        setLateFee(fee);
        if (pendingNotice.current !== null) {
          setNotice(pendingNotice.current);
          pendingNotice.current = null;
        }
      } catch (e) {
        if (!cancelled) {
          pendingNotice.current = null;
          setError(errorMessage(e));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, invoiceId, tick]);

  if (detail === null) {
    return error !== null ? <InlineAlert tone="error">{error}</InlineAlert> : <p>Loading…</p>;
  }

  const isDraft = detail.status === "draft";
  const isIssued = detail.status === "sent";
  const isInvoice = detail.kind === "invoice";
  const today = formatLocalIsoDate(new Date());

  function closeModal() {
    setModal(null);
    setModalError(null);
  }

  function openModal(which: Exclude<Modal, null>) {
    if (!detail) return;
    setModalError(null);
    setReason("");
    if (which === "issue") {
      setIssueDate(detail.issue_date ?? today);
      setNumberOverride("");
    } else if (which === "payment") {
      setPayAmount(centsToDollarText(Math.max(detail.balance_cents, 0)));
      setPayDate(today);
      setPayNote("");
    } else if (which === "credit") {
      setCreditAmount("");
    }
    setModal(which);
  }

  /** Runs an action; success closes the modal and reloads, failure surfaces the message. */
  async function run(action: () => Promise<string | void>, inModal = false) {
    setBusy(true);
    setError(null);
    setNotice(null);
    pendingNotice.current = null;
    try {
      const message = await action();
      pendingNotice.current = message || null;
      closeModal();
      reload();
      onChanged?.();
    } catch (e) {
      if (e instanceof PartialArchiveError && e.recorded > 0) {
        // Documents recorded before the failure are real: show them.
        reload();
        onChanged?.();
      }
      if (inModal) setModalError(errorMessage(e));
      else setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const issuePreview =
    business && /^\d{4}-\d{2}-\d{2}$/.test(issueDate) ? safePreview(business, issueDate) : null;

  function safePreview(biz: Business, date: string): string | null {
    try {
      return nextNumberPreview(biz, date);
    } catch {
      return null;
    }
  }

  async function generate() {
    if (!detail) return;
    const d = detail;
    await run(async () => {
      const spec = await buildRenderSpec(repos, d.id);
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
      const files = await archiveInvoiceDocuments({
        spec,
        formats: ["pdf", "xlsx"],
        customerLabel: d.customer_name,
        year,
        existing,
      });
      const known = new Set(d.documents.map((doc) => doc.archived_path));
      const fresh = files.filter((file) => !known.has(file.archivedPath));
      let recorded = 0;
      for (const file of fresh) {
        try {
          await recordInvoiceDocument(repos, d.id, {
            kind: file.kind,
            archived_path: file.archivedPath,
            sha256: file.sha256,
            version: file.version,
            original_name: null,
            spec_sha256: file.specSha256,
          });
        } catch (e) {
          throw new PartialArchiveError(recorded, fresh.length, e);
        }
        recorded += 1;
      }
      if (recorded === 0 && files.every((f) => f.deduplicated)) return "Already archived.";
      return recorded === 1 ? "Archived 1 document." : `Archived ${recorded} documents.`;
    });
  }

  async function attach() {
    if (!detail || detail.number === null) return;
    const d = detail;
    const number = detail.number;
    await run(async () => {
      const picked = await open({
        multiple: false,
        directory: false,
        title: "Attach an invoice file",
        filters: [{ name: "Invoice file", extensions: ["pdf", "xlsx", "xls"] }],
      });
      if (picked === null || picked === undefined) return;
      const sourcePath = Array.isArray(picked) ? picked[0] : picked;
      const file = await attachInvoiceFile({
        sourcePath,
        invoiceNumber: number,
        customerLabel: d.customer_name,
        year: Number((d.issue_date ?? today).slice(0, 4)),
      });
      if (d.documents.some((doc) => doc.archived_path === file.archivedPath)) {
        return "Already attached.";
      }
      await recordInvoiceDocument(repos, d.id, {
        kind: "attachment",
        archived_path: file.archivedPath,
        sha256: file.sha256,
        version: file.version,
        original_name: basename(sourcePath),
        spec_sha256: null,
      });
      return "File attached.";
    });
  }

  async function reveal(path: string) {
    try {
      await revealItemInDir(path);
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  function submitIssue() {
    if (!detail) return;
    const id = detail.id;
    void run(async () => {
      const issued = await issueInvoice(repos, id, {
        issueDate: issueDate === "" ? undefined : issueDate,
        numberOverride: numberOverride.trim() === "" ? undefined : numberOverride.trim(),
      });
      return `Issued as ${issued.number}.`;
    }, true);
  }

  function submitPayment() {
    if (!detail) return;
    const cents = parseMoneyToCents(payAmount);
    if (cents === null || cents <= 0) {
      setModalError("Enter a payment amount such as 250.00.");
      return;
    }
    if (payDate === "") {
      setModalError("Enter the payment date.");
      return;
    }
    const id = detail.id;
    void run(async () => {
      await recordManualPayment(repos, id, {
        amount_cents: cents,
        paid_date: payDate,
        note: payNote.trim() === "" ? undefined : payNote.trim(),
      });
      return "Payment recorded.";
    }, true);
  }

  function submitVoid() {
    if (!detail) return;
    if (payments.length > 0) {
      setModalError("This invoice has payments. Delete its payments first.");
      return;
    }
    if (reason.trim() === "") {
      setModalError("A void reason is required.");
      return;
    }
    const id = detail.id;
    void run(async () => {
      await voidInvoice(repos, id, reason);
      return "Invoice voided.";
    }, true);
  }

  function submitCredit() {
    if (!detail) return;
    const cents = parseMoneyToCents(creditAmount);
    if (cents === null || cents <= 0) {
      setModalError("Enter a credit amount such as 50.00.");
      return;
    }
    if (cents > detail.balance_cents) {
      setModalError("The credit cannot exceed the invoice balance.");
      return;
    }
    if (reason.trim() === "") {
      setModalError("A reason is required.");
      return;
    }
    const id = detail.id;
    void run(async () => {
      const note = await createCreditNote(repos, id, { amount_cents: cents, description: reason });
      return `Credit note ${note.number} created.`;
    }, true);
  }

  function submitWriteOff() {
    if (!detail) return;
    const id = detail.id;
    void run(async () => {
      const note = await writeOffInvoice(repos, id, "Written off");
      return `Written off with credit note ${note.number}.`;
    });
  }

  async function sendEmail() {
    if (!detail) return;
    const d = detail;
    await run(async () => {
      const draft = await buildInvoiceEmail(repos, d.id, today);
      await openUrl(draft.mailto);
      if (d.sent_at === null) await markSent(repos, d.id);
      return "Email opened. Attach the generated PDF manually in your mail app.";
    });
  }

  async function remind() {
    if (!detail) return;
    const d = detail;
    await run(async () => {
      const draft = await buildReminderEmail(repos, d.id, today);
      await openUrl(draft.mailto);
      await recordReminder(repos, d.id, today);
      return "Reminder email opened and recorded.";
    });
  }

  function openRecurring() {
    setFrequency("monthly");
    setFirstRun(nextRunDate(today, "monthly"));
    setModalError(null);
    setModal("recurring");
  }

  function submitRecurring() {
    if (!detail) return;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(firstRun) || firstRun < today) {
      setModalError("Enter a first run date on or after today.");
      return;
    }
    const d = detail;
    void run(async () => {
      await createRecurringSchedule(repos, {
        source_invoice_id: d.id,
        frequency,
        next_run_date: firstRun,
      });
      return `Recurring schedule created for ${invoiceLabel(d)}.`;
    }, true);
  }

  function submitLateFee() {
    if (!detail) return;
    const id = detail.id;
    void run(async () => {
      const fee = await createLateFeeInvoice(repos, id, today);
      return `Late fee invoice ${fee.number} created.`;
    });
  }

  function doDuplicate() {
    if (!detail) return;
    const id = detail.id;
    setBusy(true);
    setError(null);
    void duplicateInvoice(repos, id)
      .then((copy) => {
        onChanged?.();
        onEditDraft(copy.id);
      })
      .catch((e: unknown) => setError(errorMessage(e)))
      .finally(() => setBusy(false));
  }

  const hasPayments = payments.length > 0;
  const isOpen = isOpenInvoice(detail);
  const isOverdue = isOpen && daysPastDue(detail, today) > 0;
  let lateFeeReason: string | null = null;
  if (isOverdue && detail.late_fee_for_invoice_id === null) {
    if (lateFee.existingFee !== null) lateFeeReason = "A late fee already exists for this invoice.";
    else if (lateFee.suggestion === null) {
      lateFeeReason =
        "No late fee applies (no rule, not yet past the grace days, or the fee rounds to zero).";
    }
  }

  return (
    <section aria-label="Invoice detail">
      <div className="toolbar-row">
        <Button onClick={onBack}>Back to invoices</Button>
        <h2>
          {detail.number ?? "Draft"} <StatusBadge status={detail.display_status} />
          {detail.recurring_schedule_id !== null && (
            <span className="invoice-badge">Recurring</span>
          )}
        </h2>
      </div>
      {notice !== null && <InlineAlert tone="success">{notice}</InlineAlert>}
      {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}

      <div className="toolbar-row" role="group" aria-label="Invoice actions">
        {isDraft && <Button onClick={() => onEditDraft(detail.id)}>Edit draft</Button>}
        <Button variant="primary" disabled={!isDraft || busy} onClick={() => openModal("issue")}>
          Issue
        </Button>
        <Button
          disabled={!isIssued || busy}
          onClick={() =>
            void run(async () => {
              await markSent(repos, detail.id);
              return "Marked as sent.";
            })
          }
        >
          Mark sent
        </Button>
        <Button disabled={!isIssued || busy} onClick={() => void generate()}>
          Generate PDF + XLSX
        </Button>
        <Button disabled={!isIssued || busy} onClick={() => void attach()}>
          Attach file
        </Button>
        <Button
          disabled={!isIssued || !isInvoice || detail.balance_cents <= 0 || busy}
          onClick={() => openModal("payment")}
        >
          Record payment
        </Button>
        <Button disabled={!isIssued || busy} onClick={() => openModal("void")}>
          Void
        </Button>
        <Button
          disabled={!isIssued || !isInvoice || detail.balance_cents <= 0 || busy}
          onClick={() => openModal("credit")}
        >
          Credit note
        </Button>
        <Button
          disabled={!isIssued || !isInvoice || detail.balance_cents <= 0 || busy}
          onClick={() => openModal("writeoff")}
        >
          Write off
        </Button>
        <Button disabled={!isInvoice || busy} onClick={doDuplicate}>
          Duplicate
        </Button>
        {isOpen && (
          <Button disabled={busy} onClick={() => void sendEmail()}>
            Send
          </Button>
        )}
        {isOpen && isOverdue && (
          <Button disabled={busy} onClick={() => void remind()}>
            Remind
          </Button>
        )}
        {isInvoice && detail.status !== "void" && schedule === null && (
          <Button disabled={busy} onClick={openRecurring}>
            Make recurring
          </Button>
        )}
        {isOpen && isOverdue && detail.late_fee_for_invoice_id === null && (
          <Button
            disabled={busy || lateFee.suggestion === null}
            onClick={() => setModal("latefee")}
          >
            Create late fee invoice
          </Button>
        )}
      </div>
      {isOpen && (
        <p className="invoice-extras__hint">
          Send opens your mail app. Attach the generated PDF manually (see Documents below).
        </p>
      )}
      {lateFeeReason !== null && <p className="invoice-extras__hint">{lateFeeReason}</p>}
      {lateFee.existingFee !== null && (
        <p className="invoice-extras__hint">
          <a
            href="#"
            onClick={(e) => {
              e.preventDefault();
              if (lateFee.existingFee) onOpenInvoice?.(lateFee.existingFee.id);
            }}
          >
            Late fee invoice {lateFee.existingFee.number ?? `draft #${lateFee.existingFee.id}`}
          </a>
        </p>
      )}
      {feeParent !== null && (
        <p className="invoice-extras__hint">
          <a
            href="#"
            onClick={(e) => {
              e.preventDefault();
              onOpenInvoice?.(feeParent.id);
            }}
          >
            Late fee for {invoiceLabel(feeParent)}
          </a>
        </p>
      )}

      <dl aria-label="Invoice summary">
        <dt>Customer</dt>
        <dd>{detail.customer_name}</dd>
        <dt>Issue date</dt>
        <dd>{detail.issue_date ?? "—"}</dd>
        <dt>Due date</dt>
        <dd>{detail.due_date ?? "—"}</dd>
        {detail.period_start && (
          <>
            <dt>Period</dt>
            <dd>
              {detail.period_start} to {detail.period_end ?? ""}
            </dd>
          </>
        )}
        <dt>Total</dt>
        <dd data-testid="detail-total">
          <Money cents={detail.total_cents} tone="none" />
        </dd>
        <dt>Paid</dt>
        <dd data-testid="detail-paid">
          <Money cents={detail.paid_cents} tone="none" />
        </dd>
        <dt>Balance</dt>
        <dd data-testid="detail-balance">
          <Money cents={detail.balance_cents} tone="none" />
        </dd>
        {detail.void_reason && (
          <>
            <dt>Void reason</dt>
            <dd>{detail.void_reason}</dd>
          </>
        )}
      </dl>

      <h3>Lines</h3>
      <table className="ui-table" aria-label="Invoice lines">
        <thead>
          <tr>
            <th scope="col">Date</th>
            <th scope="col">Description</th>
            <th scope="col">Kind</th>
            <th scope="col">Qty</th>
            <th scope="col">Unit price</th>
            <th scope="col">Amount</th>
          </tr>
        </thead>
        <tbody>
          {detail.lines.map((line) => (
            <tr key={line.id}>
              <td>{line.service_date ?? ""}</td>
              <td>{line.description}</td>
              <td>{line.kind}</td>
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
      <p>
        Subtotal <Money cents={detail.subtotal_cents} tone="none" />
        {detail.discount_cents > 0 && (
          <>
            {" "}
            · Discount <Money cents={detail.discount_cents} tone="none" />
          </>
        )}{" "}
        · Tax <Money cents={detail.tax_cents} tone="none" />
      </p>

      {detail.custom_fields.length > 0 && (
        <>
          <h3>Custom fields</h3>
          <ul aria-label="Custom fields">
            {detail.custom_fields.map((f) => (
              <li key={f.id}>
                {f.label}: {f.value}
              </li>
            ))}
          </ul>
        </>
      )}

      <h3>Payments</h3>
      {payments.length === 0 ? (
        <p>No payments.</p>
      ) : (
        <ul aria-label="Payments">
          {payments.map((p) => (
            <li key={p.id}>
              <Money cents={p.amount_cents} tone="none" /> on {p.paid_date} —{" "}
              {p.transaction_id !== null && p.deposit_date !== null
                ? `Deposit ${p.deposit_date}${p.deposit_account_name ? ` · ${p.deposit_account_name}` : ""}`
                : "Not linked to a deposit"}{" "}
              {p.transaction_id !== null && (
                <Button
                  size="sm"
                  disabled={busy}
                  aria-label={`Unlink payment ${p.id} from deposit`}
                  onClick={() =>
                    void run(async () => {
                      await unlinkPayment(repos, p.id);
                      return "Payment unlinked from its deposit.";
                    })
                  }
                >
                  Unlink from deposit
                </Button>
              )}{" "}
              <Button
                size="sm"
                variant="danger"
                disabled={busy}
                aria-label={`Delete payment ${p.id}`}
                onClick={() => setDeletePaymentId(p.id)}
              >
                Delete payment
              </Button>
            </li>
          ))}
        </ul>
      )}

      {detail.credit_notes.length > 0 && (
        <>
          <h3>Credit notes</h3>
          <ul aria-label="Credit notes">
            {detail.credit_notes.map((c) => (
              <li key={c.id}>
                {c.number} — <Money cents={c.total_cents} tone="none" /> (
                {c.credit_reason === "write_off" ? "write-off" : "credit"})
              </li>
            ))}
          </ul>
        </>
      )}

      {schedule !== null && (
        <section className="invoice-extras__section" aria-label="Recurring schedule">
          <h3>Recurring schedule</h3>
          <p>
            {FREQUENCY_LABEL[schedule.frequency]} · next run {schedule.next_run_date} ·{" "}
            {schedule.active ? "Active" : "Paused"}
          </p>
          <div className="toolbar-row">
            <Button
              size="sm"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await updateRecurringSchedule(repos, schedule.id, { active: !schedule.active });
                  return schedule.active ? "Schedule paused." : "Schedule resumed.";
                })
              }
            >
              {schedule.active ? "Pause schedule" : "Resume schedule"}
            </Button>
            <Button
              size="sm"
              variant="danger"
              disabled={busy}
              onClick={() => setModal("deleteSchedule")}
            >
              Delete schedule
            </Button>
          </div>
        </section>
      )}

      {reminders.length > 0 && (
        <section className="invoice-extras__section" aria-label="Reminders">
          <h3>Reminders</h3>
          <p>Last reminded {reminders[0].reminded_at}</p>
          <ul className="invoice-extras__list" aria-label="Reminder history">
            {reminders.map((r) => (
              <li key={r.id}>
                {r.reminded_at}
                {r.note ? ` — ${r.note}` : ""}
              </li>
            ))}
          </ul>
        </section>
      )}

      <h3>Documents</h3>
      {detail.documents.length === 0 ? (
        <p>No documents.</p>
      ) : (
        <ul aria-label="Documents">
          {detail.documents.map((doc) => (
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

      <Dialog
        open={modal === "issue"}
        title="Issue invoice"
        onClose={closeModal}
        footer={
          <>
            <Button onClick={closeModal}>Cancel</Button>
            <Button variant="primary" loading={busy} onClick={submitIssue}>
              Confirm issue
            </Button>
          </>
        }
      >
        <div className="settings-stack">
          <Field label="Issue date">
            {(props) => (
              <DateInput
                id={props.id}
                aria-label="Issue date"
                value={issueDate}
                onChange={setIssueDate}
              />
            )}
          </Field>
          <Field
            label="Invoice number (optional override)"
            hint={issuePreview ? `Next number: ${issuePreview}` : undefined}
          >
            <TextInput value={numberOverride} onChange={(e) => setNumberOverride(e.target.value)} />
          </Field>
          {modalError !== null && <InlineAlert tone="error">{modalError}</InlineAlert>}
        </div>
      </Dialog>

      <Dialog
        open={modal === "payment"}
        title="Record payment"
        onClose={closeModal}
        footer={
          <>
            <Button onClick={closeModal}>Cancel</Button>
            <Button variant="primary" loading={busy} onClick={submitPayment}>
              Save payment
            </Button>
          </>
        }
      >
        <div className="settings-stack">
          <Field label="Amount ($)">
            <TextInput
              inputMode="decimal"
              value={payAmount}
              onChange={(e) => setPayAmount(e.target.value)}
            />
          </Field>
          <Field label="Paid date">
            {(props) => (
              <DateInput
                id={props.id}
                aria-label="Paid date"
                value={payDate}
                onChange={setPayDate}
              />
            )}
          </Field>
          <Field label="Note">
            <TextInput value={payNote} onChange={(e) => setPayNote(e.target.value)} />
          </Field>
          {modalError !== null && <InlineAlert tone="error">{modalError}</InlineAlert>}
        </div>
      </Dialog>

      <Dialog
        open={modal === "void"}
        title="Void invoice"
        onClose={closeModal}
        footer={
          <>
            <Button onClick={closeModal}>Cancel</Button>
            <Button variant="danger" loading={busy} disabled={hasPayments} onClick={submitVoid}>
              Void invoice
            </Button>
          </>
        }
      >
        <div className="settings-stack">
          {hasPayments && (
            <InlineAlert tone="error">
              This invoice has payments and cannot be voided. Delete its payments first.
            </InlineAlert>
          )}
          <Field label="Void reason" required>
            <TextInput value={reason} onChange={(e) => setReason(e.target.value)} />
          </Field>
          {modalError !== null && !hasPayments && (
            <InlineAlert tone="error">{modalError}</InlineAlert>
          )}
        </div>
      </Dialog>

      <Dialog
        open={modal === "credit"}
        title="Create credit note"
        onClose={closeModal}
        footer={
          <>
            <Button onClick={closeModal}>Cancel</Button>
            <Button variant="primary" loading={busy} onClick={submitCredit}>
              Create credit note
            </Button>
          </>
        }
      >
        <div className="settings-stack">
          <Field
            label="Credit amount ($)"
            hint={`Up to the balance of ${centsToDollarText(Math.max(detail.balance_cents, 0))}.`}
          >
            <TextInput
              inputMode="decimal"
              value={creditAmount}
              onChange={(e) => setCreditAmount(e.target.value)}
            />
          </Field>
          <Field label="Credit reason" required>
            <TextInput value={reason} onChange={(e) => setReason(e.target.value)} />
          </Field>
          {modalError !== null && <InlineAlert tone="error">{modalError}</InlineAlert>}
        </div>
      </Dialog>

      <ConfirmDialog
        open={deletePaymentId !== null}
        title="Delete payment"
        message="Delete this payment? The invoice balance will increase by its amount."
        confirmLabel="Delete payment"
        tone="danger"
        onConfirm={() => {
          const id = deletePaymentId;
          setDeletePaymentId(null);
          if (id === null) return;
          void run(async () => {
            await deleteInvoicePayment(repos, id);
            return "Payment deleted.";
          });
        }}
        onCancel={() => setDeletePaymentId(null)}
      />

      <Dialog
        open={modal === "recurring"}
        title="Make recurring"
        onClose={closeModal}
        footer={
          <>
            <Button onClick={closeModal}>Cancel</Button>
            <Button variant="primary" loading={busy} onClick={submitRecurring}>
              Create schedule
            </Button>
          </>
        }
      >
        <div className="settings-stack">
          <Field label="Frequency">
            <Select
              value={frequency}
              onChange={(e) => setFrequency(e.target.value as RecurringFrequency)}
            >
              <option value="weekly">Weekly</option>
              <option value="biweekly">Biweekly</option>
              <option value="monthly">Monthly</option>
            </Select>
          </Field>
          <Field label="First run date" hint="Drafts are generated on or after this date.">
            {(props) => (
              <DateInput
                id={props.id}
                aria-label="First run date"
                value={firstRun}
                onChange={setFirstRun}
              />
            )}
          </Field>
          {modalError !== null && <InlineAlert tone="error">{modalError}</InlineAlert>}
        </div>
      </Dialog>

      <ConfirmDialog
        open={modal === "deleteSchedule"}
        title="Delete schedule"
        message="Delete this recurring schedule? Drafts it already generated are kept."
        confirmLabel="Delete schedule"
        tone="danger"
        onConfirm={() => {
          const id = schedule?.id;
          if (id === undefined) return;
          void run(async () => {
            await deleteRecurringSchedule(repos, id);
            return "Schedule deleted.";
          });
        }}
        onCancel={closeModal}
      />

      <ConfirmDialog
        open={modal === "latefee"}
        title="Create late fee invoice"
        message={
          lateFee.suggestion === null
            ? "No late fee applies."
            : `Create an issued late fee invoice of $${centsToDollarText(lateFee.suggestion.fee_cents)} for ${invoiceLabel(detail)} (${lateFee.suggestion.days_overdue} days overdue)?`
        }
        confirmLabel="Create late fee invoice"
        onConfirm={submitLateFee}
        onCancel={closeModal}
      />

      <ConfirmDialog
        open={modal === "writeoff"}
        title="Write off invoice"
        message={`Write off the remaining balance of ${centsToDollarText(Math.max(detail.balance_cents, 0))}? A credit note for the full balance will be created.`}
        confirmLabel="Write off"
        tone="danger"
        onConfirm={submitWriteOff}
        onCancel={closeModal}
      />
    </section>
  );
}
