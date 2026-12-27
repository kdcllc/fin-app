/**
 * Invoice detail: header, lines, payments, credit notes and documents, plus the lifecycle
 * actions (issue, mark sent, generate/attach documents, record payment, void, credit note,
 * write off, donate, duplicate). All persistence goes through `src/core`; file work goes through the
 * `src/modules/business/invoice-files.ts` bridge.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft } from "lucide-react";
import { open } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import {
  Button,
  Card,
  ConfirmDialog,
  DateInput,
  Dialog,
  EmptyState,
  Field,
  InlineAlert,
  Money,
  OverflowMenu,
  Select,
  TextInput,
  type OverflowMenuItem,
  Toast,
  TOAST_LONG_DURATION_MS,
} from "../../../components";
import {
  buildInvoiceEmail,
  buildReminderEmail,
  canDeleteInvoice,
  createCreditNote,
  activeLateFeeOf,
  createLateFeeInvoice,
  createRecurringSchedule,
  daysPastDue,
  deleteInvoice,
  deleteInvoicePayment,
  deleteRecurringSchedule,
  duplicateInvoice,
  formatLocalIsoDate,
  getBusiness,
  getCustomer,
  getInvoiceDetail,
  getRecurringScheduleForInvoice,
  hasRecurringSource,
  isOpenInvoice,
  issueInvoice,
  listInvoicePaymentsWithDeposits,
  listBusinesses,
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
  totalQuantityMilli,
  unlinkPayment,
  recurringPauseNotice,
  updateRecurringSchedule,
  voidInvoice,
  withBlankDays,
  writeOffInvoice,
  type Business,
  type Customer,
  type InvoiceDetail as InvoiceDetailData,
  type InvoicePaymentWithDeposit,
  type InvoiceReminder,
  type LateFeeSuggestion,
  type RecurringFrequency,
  type RecurringSchedule,
  type Repositories,
  effectiveLateFeeRule,
  lateFeeNotice,
  deleteInvoiceDocument,
  documentDeletable,
  type InvoiceDocument,
} from "../../../core";
import {
  attachInvoiceFile,
  deleteInvoiceFiles,
  documentDeleteErrorText,
  documentDeletedNotice,
  documentFileIo,
  INVALID_LOGO_MESSAGE,
} from "../invoice-files";
import { useBookReadOnly } from "../../../book-access";
import { DELETE_READ_ONLY_REASON, DeleteDocumentDialog } from "./DeleteDocumentDialog";
import { DeleteInvoiceDialog } from "./DeleteInvoiceDialog";
import { DonateInvoiceDialog } from "./DonateInvoiceDialog";
import { DonationExpensesDialog } from "./DonationExpensesDialog";
import { centsToDollarText, milliToText } from "./invoice-format";
import { LinkDepositDialog } from "./LinkDepositDialog";
import { displayDate } from "../display-date";
import { generateInvoiceDocuments, PartialArchiveError, useEmailReview } from "./use-email-review";

function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "object" && e !== null) {
    const obj = e as { kind?: unknown; message?: unknown };
    if (obj.kind === "no_book_open") return "Open a book before archiving invoice documents.";
    if (obj.kind === "invalid_logo") return INVALID_LOGO_MESSAGE;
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
  const existing = activeLateFeeOf(all, inv.id);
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
  | "resumeSchedule"
  | null;

type DetailLine = InvoiceDetailData["lines"][number] | { blankDate: string };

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
  /** Opens the Customers page; the header link is shown only when provided. */
  onOpenCustomers?: () => void;
  /** Opens the Email tab of a business's settings; the review dialog links to it when provided. */
  onOpenEmailSettings?: (businessId: number) => void;
  /** Called after an invoice was deleted (after `onChanged` and `onBack`) with a success message. */
  onDeleted?: (message: string) => void;
}

export function InvoiceDetail({
  repos,
  invoiceId,
  onBack,
  onEditDraft,
  onChanged,
  onOpenInvoice,
  onOpenCustomers,
  onOpenEmailSettings,
  onDeleted,
}: InvoiceDetailProps) {
  const readOnly = useBookReadOnly();
  const [detail, setDetail] = useState<InvoiceDetailData | null>(null);
  const [business, setBusiness] = useState<Business | null>(null);
  const [customer, setCustomer] = useState<Customer | null>(null);
  const [recurringSource, setRecurringSource] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deletedView, setDeletedView] = useState<{
    message: string;
    failed: { path: string; message: string | null }[];
  } | null>(null);
  const [payments, setPayments] = useState<InvoicePaymentWithDeposit[]>([]);
  const [schedule, setSchedule] = useState<RecurringSchedule | null>(null);
  const [reminders, setReminders] = useState<InvoiceReminder[]>([]);
  const [lateFee, setLateFee] = useState<LateFeeState>({ suggestion: null, existingFee: null });
  const [feeParent, setFeeParent] = useState<{ id: number; number: string | null } | null>(null);
  const [frequency, setFrequency] = useState<RecurringFrequency>("monthly");
  const [firstRun, setFirstRun] = useState("");
  const [resumeCandidates, setResumeCandidates] = useState<{ id: number; label: string }[]>([]);
  const [resumeSourceId, setResumeSourceId] = useState("");
  const [resumeRun, setResumeRun] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [modal, setModal] = useState<Modal>(null);
  const [linkDepositOpen, setLinkDepositOpen] = useState(false);
  const [donateOpen, setDonateOpen] = useState(false);
  const [expensesFor, setExpensesFor] = useState<{ id: number; number: string | null } | null>(
    null,
  );
  const [businessNames, setBusinessNames] = useState<ReadonlyMap<number, string>>(new Map());
  const [tick, setTick] = useState(0);
  const [docToDelete, setDocToDelete] = useState<InvoiceDocument | null>(null);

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

  const emailReview = useEmailReview({
    repos,
    onOpenSettings:
      onOpenEmailSettings === undefined || detail === null
        ? undefined
        : () => onOpenEmailSettings(detail.business_id),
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
  });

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
        const givers = d.credit_notes.some((c) => c.donation?.giver === "business");
        const [biz, pays, sched, rems, parent, fee, cust, recSource, all] = await Promise.all([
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
          getCustomer(repos, d.customer_id),
          hasRecurringSource(repos, invoiceId),
          givers ? listBusinesses(repos, { includeArchived: true }) : Promise.resolve([]),
        ]);
        if (cancelled) return;
        setDetail(d);
        setBusiness(biz);
        setCustomer(cust);
        setRecurringSource(recSource);
        setPayments(pays);
        setSchedule(sched);
        setReminders(rems);
        setFeeParent(parent === null ? null : { id: parent.id, number: parent.number });
        setLateFee(fee);
        setBusinessNames(new Map(all.map((b) => [b.id, b.name])));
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
  const missingCustomerCode =
    business !== null &&
    business.seq_scope === "customer" &&
    customer !== null &&
    !customer.external_id;

  function safePreview(biz: Business, date: string): string | null {
    try {
      return nextNumberPreview(
        biz,
        date,
        detail?.kind === "credit_note" ? "credit_note" : "invoice",
        customer,
      );
    } catch {
      return null;
    }
  }

  /** Deletes one unsent generated file: the file and its row, then the list reloads. */
  async function confirmDeleteDocument() {
    const doc = docToDelete;
    if (readOnly) return; // never remove a file the book cannot record
    if (!doc || !detail) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    pendingNotice.current = null;
    try {
      const result = await deleteInvoiceDocument(repos, detail.id, doc.id, await documentFileIo());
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

  async function confirmDelete() {
    if (!detail) return;
    const d = detail;
    setBusy(true);
    setError(null);
    setNotice(null);
    pendingNotice.current = null;
    try {
      const { deletedDocumentPaths } = await deleteInvoice(repos, d.id);
      let failed: { path: string; message: string | null }[] = [];
      if (deletedDocumentPaths.length > 0) {
        try {
          const results = await deleteInvoiceFiles(deletedDocumentPaths);
          failed = results.filter((r) => r.status === "error");
        } catch (e) {
          failed = deletedDocumentPaths.map((path) => ({ path, message: errorMessage(e) }));
        }
      }
      setDeleteOpen(false);
      const message = `Invoice ${d.number ?? `draft #${d.id}`} deleted.`;
      onChanged?.();
      if (failed.length > 0) {
        // Stay on a confirmation view so the user sees which files are still on disk.
        setDeletedView({ message, failed });
      } else {
        onBack();
        onDeleted?.(message);
      }
    } catch (e) {
      setDeleteOpen(false);
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function generate() {
    if (!detail) return;
    const d = detail;
    await run(async () => (await generateInvoiceDocuments(repos, d.id, today)).message);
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

  function sendEmail() {
    if (!detail) return;
    const d = detail;
    void emailReview.start({
      businessId: d.business_id,
      title: "Send invoice by email",
      load: () => buildInvoiceEmail(repos, d.id, today),
      prepare: async () => {
        const { pdf } = await generateInvoiceDocuments(repos, d.id, today);
        if (!pdf) throw new Error("The PDF could not be made, so nothing was sent.");
        return [pdf];
      },
      record: async () => {
        if (d.sent_at === null) await markSent(repos, d.id);
      },
      notices: {
        sent: (to) => `Email sent with Outlook to ${to}.`,
        mail: () => "Email opened. Attach the generated PDF manually in your mail app.",
      },
    });
  }

  function remind() {
    if (!detail) return;
    const d = detail;
    void emailReview.start({
      businessId: d.business_id,
      title: "Send reminder by email",
      load: () => buildReminderEmail(repos, d.id, today),
      prepare: async () => {
        const { pdf } = await generateInvoiceDocuments(repos, d.id, today);
        if (!pdf) throw new Error("The PDF could not be made, so nothing was sent.");
        return [pdf];
      },
      record: () => recordReminder(repos, d.id, today).then(() => undefined),
      notices: {
        sent: (to) => `Reminder sent with Outlook to ${to} and recorded.`,
        mail: () => "Reminder email opened and recorded.",
      },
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

  /** Resume: a void source needs a new source invoice of the same customer first. */
  function resumeSchedule() {
    if (!detail || schedule === null) return;
    if (detail.status !== "void") {
      const id = schedule.id;
      void run(async () => {
        await updateRecurringSchedule(repos, id, { active: true });
        return "Schedule resumed.";
      });
      return;
    }
    const d = detail;
    setModalError(null);
    setResumeSourceId("");
    setResumeRun(
      schedule.next_run_date < today
        ? nextRunDate(today, schedule.frequency, schedule.anchor_day)
        : schedule.next_run_date,
    );
    setResumeCandidates([]);
    setModal("resumeSchedule");
    void listInvoices(repos, {
      business_id: d.business_id,
      customer_id: d.customer_id,
      statuses: ["sent", "partial", "paid", "overdue"],
    })
      .then((rows) =>
        setResumeCandidates(
          rows
            .filter((r) => r.kind === "invoice" && r.id !== d.id)
            .map((r) => ({ id: r.id, label: invoiceLabel(r) })),
        ),
      )
      .catch((e) => setModalError(errorMessage(e)));
  }

  function submitResume() {
    if (schedule === null) return;
    const sourceId = Number(resumeSourceId);
    if (!Number.isInteger(sourceId) || sourceId <= 0) {
      setModalError("Choose the invoice to repeat.");
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(resumeRun) || resumeRun < today) {
      setModalError("Enter a next run date on or after today.");
      return;
    }
    const id = schedule.id;
    void run(async () => {
      const resumed = await updateRecurringSchedule(repos, id, {
        active: true,
        source_invoice_id: sourceId,
        next_run_date: resumeRun,
      });
      return `Schedule resumed on ${
        resumeCandidates.find((c) => c.id === resumed.source_invoice_id)?.label ?? "the new invoice"
      }.`;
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
  // On the voided source invoice's own page the notice speaks of "this invoice".
  let schedulePauseNotice: string | null = null;
  if (schedule !== null) {
    schedulePauseNotice = recurringPauseNotice(schedule, detail.number);
    if (schedulePauseNotice !== null && schedule.source_invoice_id === detail.id) {
      schedulePauseNotice = "Paused: this invoice was voided";
    }
  }
  let lateFeeReason: string | null = null;
  if (isOverdue && detail.late_fee_for_invoice_id === null) {
    if (lateFee.existingFee !== null) lateFeeReason = "A late fee already exists for this invoice.";
    else if (lateFee.suggestion === null) {
      lateFeeReason =
        "No late fee applies (no rule, not yet past the grace days, or the fee rounds to zero).";
    }
  }

  // What the customer will owe on top of the balance once the grace days after the due date pass.
  const feeNotice =
    isOpen && isInvoice && detail.late_fee_for_invoice_id === null && business && customer
      ? lateFeeNotice(
          effectiveLateFeeRule(business, customer),
          detail.due_date,
          detail.balance_cents,
          business.currency,
        )
      : null;

  const deletable = canDeleteInvoice(detail, recurringSource);
  const showMarkSent = isIssued && detail.sent_at === null && detail.display_status !== "paid";
  const canPay = isIssued && isInvoice && detail.balance_cents > 0;
  const primary: "issue" | "markSent" | "pay" | null = isDraft
    ? "issue"
    : showMarkSent
      ? "markSent"
      : canPay
        ? "pay"
        : null;
  const heroLabel = isOpen ? "Amount due" : detail.display_status === "paid" ? "Paid" : "Total";
  const heroCents = isOpen ? detail.balance_cents : detail.total_cents;
  const creditsCents = detail.credited_cents;
  const documentNames = detail.documents.map((doc) => basename(doc.archived_path));

  const menuItems: OverflowMenuItem[] = [
    { label: "Attach file", disabled: !isIssued || busy, onSelect: () => void attach() },
  ];
  menuItems.push(
    { label: "Duplicate", disabled: !isInvoice || busy, onSelect: doDuplicate },
    {
      label: "Credit note",
      disabled: !isIssued || !isInvoice || detail.balance_cents <= 0 || busy,
      onSelect: () => openModal("credit"),
    },
  );
  if (isOpen && isOverdue && detail.late_fee_for_invoice_id === null) {
    menuItems.push({
      label: "Create late fee invoice",
      disabled: busy || lateFee.suggestion === null,
      onSelect: () => setModal("latefee"),
    });
  }
  if (isInvoice && detail.status !== "void" && schedule === null) {
    menuItems.push({ label: "Make recurring", disabled: busy, onSelect: openRecurring });
  }
  if (isIssued && isInvoice && detail.balance_cents > 0) {
    menuItems.push({
      label: "Donate",
      disabled: busy,
      onSelect: () => {
        setError(null);
        setNotice(null);
        setDonateOpen(true);
      },
    });
  }
  menuItems.push(
    {
      label: "Write off",
      tone: "danger",
      separatorBefore: true,
      disabled: !isIssued || !isInvoice || detail.balance_cents <= 0 || busy,
      onSelect: () => openModal("writeoff"),
    },
    {
      label: "Void",
      tone: "danger",
      disabled: !isIssued || busy,
      onSelect: () => openModal("void"),
    },
  );
  // The blocker reason stays out of the UI: an ineligible invoice simply has no Delete item.
  if (deletable.ok) {
    menuItems.push({
      label: "Delete invoice",
      tone: "danger",
      disabled: busy,
      onSelect: () => setDeleteOpen(true),
    });
  }

  if (deletedView !== null) {
    return (
      <section aria-label="Invoice detail" className="invoice-detail">
        {/* Stays inline: the view is a dead end, so the message must outlive any timer. */}
        <InlineAlert tone="success">{deletedView.message}</InlineAlert>
        <InlineAlert tone="warning" title="Some archived files could not be removed">
          <ul aria-label="Files not removed">
            {deletedView.failed.map((f) => (
              <li key={f.path}>
                {f.path}
                {f.message ? ` — ${f.message}` : ""}
              </li>
            ))}
          </ul>
        </InlineAlert>
        <Button icon={<ArrowLeft size={16} />} onClick={onBack}>
          Back to invoices
        </Button>
      </section>
    );
  }

  return (
    <section aria-label="Invoice detail" className="invoice-detail">
      <header className="invoice-detail__header">
        <div className="invoice-detail__heading">
          <Button variant="secondary" icon={<ArrowLeft size={16} />} onClick={onBack}>
            Back to invoices
          </Button>
          <h1 className="invoice-detail__title">
            {detail.number ?? "Draft"} <StatusBadge status={detail.display_status} />
            {detail.recurring_schedule_id !== null && (
              <span className="invoice-badge">Recurring</span>
            )}
          </h1>
          <p className="invoice-detail__meta">
            {detail.customer_name}
            {onOpenCustomers !== undefined && (
              <>
                {" · "}
                <button type="button" className="invoice-detail__link" onClick={onOpenCustomers}>
                  Customers
                </button>
              </>
            )}
            {" · Issued "}
            {detail.issue_date ?? "—"}
            {" · Due "}
            {detail.due_date ?? "—"}
          </p>
        </div>
        <div className="invoice-detail__hero">
          <span className="invoice-detail__hero-label">{heroLabel}</span>
          <span className="invoice-detail__hero-amount" data-testid="detail-hero">
            <Money cents={heroCents} tone="none" />
          </span>
        </div>
      </header>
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

      <div className="invoice-detail__actions" role="group" aria-label="Invoice actions">
        {isDraft && <Button onClick={() => onEditDraft(detail.id)}>Edit draft</Button>}
        {primary === "issue" && (
          <Button variant="primary" disabled={busy} onClick={() => openModal("issue")}>
            Issue
          </Button>
        )}
        {primary === "markSent" && (
          <Button
            variant="primary"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await markSent(repos, detail.id);
                return "Marked as sent.";
              })
            }
          >
            Mark sent
          </Button>
        )}
        {canPay && (
          <Button
            variant={primary === "pay" ? "primary" : "secondary"}
            disabled={busy}
            onClick={() => openModal("payment")}
          >
            Record payment
          </Button>
        )}
        {canPay && (
          <Button
            disabled={busy}
            onClick={() => {
              setError(null);
              setNotice(null);
              setLinkDepositOpen(true);
            }}
          >
            Link a deposit
          </Button>
        )}
        <Button disabled={!isIssued || busy} onClick={() => void generate()}>
          Generate PDF + XLSX
        </Button>
        {isOpen && (
          <Button disabled={busy || emailReview.starting} onClick={() => sendEmail()}>
            Send
          </Button>
        )}
        {isOpen && isOverdue && (
          <Button disabled={busy || emailReview.starting} onClick={() => remind()}>
            Send reminder
          </Button>
        )}
        <OverflowMenu label="More actions" items={menuItems} />
      </div>
      {isOpen && (
        <p className="invoice-extras__hint">
          Send opens a review: it sends with Outlook when an account is connected (Business
          settings, Email tab), or opens your mail app, where you attach the PDF by hand (see
          Documents below).{" "}
          {isOverdue
            ? "Send reminder asks for payment of the balance."
            : "Send reminder appears here once the invoice is overdue."}{" "}
          Receivables and Customers also send reminders, for one invoice or all of a customer's.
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

      <div className="invoice-detail__grid">
        <Card title="Lines" className="invoice-detail__lines">
          {detail.period_start && (
            <p className="invoice-detail__period">
              Period {detail.period_start} to {detail.period_end ?? ""}
            </p>
          )}
          <table className="ui-table invoice-detail__table" aria-label="Invoice lines">
            <thead>
              <tr>
                <th scope="col">Date</th>
                <th scope="col">Description</th>
                <th scope="col">Kind</th>
                <th scope="col" className="invoice-detail__num">
                  Qty
                </th>
                <th scope="col" className="invoice-detail__num">
                  Rate
                </th>
                <th scope="col" className="invoice-detail__num">
                  Amount
                </th>
              </tr>
            </thead>
            <tbody>
              {withBlankDays<DetailLine>(
                detail.lines,
                detail.period_start,
                detail.period_end,
                (line) => ("blankDate" in line ? line.blankDate : line.service_date),
                (date) => ({ blankDate: date }),
              ).map((line) =>
                "blankDate" in line ? (
                  <tr
                    key={`blank-${line.blankDate}`}
                    className="invoice-detail__blank-day"
                    data-testid="blank-day-row"
                  >
                    <td>{line.blankDate}</td>
                    <td colSpan={5} />
                  </tr>
                ) : (
                  <tr key={line.id}>
                    <td>{line.service_date ?? ""}</td>
                    <td>{line.description}</td>
                    <td>{line.kind}</td>
                    <td className="invoice-detail__num">{milliToText(line.quantity_milli)}</td>
                    <td className="invoice-detail__num">
                      <Money cents={line.unit_price_cents} tone="none" />
                    </td>
                    <td className="invoice-detail__num">
                      <Money cents={line.amount_cents} tone="none" />
                    </td>
                  </tr>
                ),
              )}
            </tbody>
            {detail.lines.length > 0 && (
              <tfoot>
                <tr className="invoice-detail__lines-total">
                  <th scope="row" colSpan={3}>
                    Total
                  </th>
                  <td className="invoice-detail__num" data-testid="lines-total-qty">
                    {milliToText(totalQuantityMilli(detail.lines))}
                  </td>
                  <td aria-hidden="true" />
                  <td className="invoice-detail__num" data-testid="lines-total-amount">
                    <Money
                      cents={detail.lines.reduce((sum, l) => sum + l.amount_cents, 0)}
                      tone="none"
                    />
                  </td>
                </tr>
              </tfoot>
            )}
          </table>
        </Card>

        <Card title="Totals" className="invoice-detail__totals">
          <dl aria-label="Invoice summary" className="invoice-detail__totals-list">
            <dt>Subtotal</dt>
            <dd>
              <Money cents={detail.subtotal_cents} tone="none" />
            </dd>
            <dt>Discount</dt>
            <dd>
              <Money cents={detail.discount_cents} tone="none" />
            </dd>
            <dt>Tax</dt>
            <dd>
              <Money cents={detail.tax_cents} tone="none" />
            </dd>
            <dt>Total</dt>
            <dd data-testid="detail-total">
              <Money cents={detail.total_cents} tone="none" />
            </dd>
            <dt>Paid</dt>
            <dd data-testid="detail-paid">
              <Money cents={detail.paid_cents} tone="none" />
            </dd>
            <dt>Credits</dt>
            <dd>
              <Money cents={creditsCents} tone="none" />
            </dd>
            <dt className="invoice-detail__due">Amount due</dt>
            <dd className="invoice-detail__due" data-testid="detail-balance">
              <Money cents={detail.balance_cents} tone="none" />
            </dd>
            {feeNotice !== null && (
              <>
                <dt className="invoice-detail__late-fee">Late fee from {feeNotice.applies_on}</dt>
                <dd className="invoice-detail__late-fee" data-testid="detail-late-fee">
                  +<Money cents={feeNotice.fee_cents} tone="none" />
                </dd>
              </>
            )}
          </dl>
          {feeNotice !== null && (
            <p className="invoice-detail__late-fee-note">
              {feeNotice.text} It prints on the invoice.
            </p>
          )}
        </Card>
      </div>

      {detail.custom_fields.length > 0 && (
        <Card title="Custom fields">
          <ul aria-label="Custom fields">
            {detail.custom_fields.map((f) => (
              <li key={f.id}>
                {f.label}: {f.value}
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Card title="Payments">
        {payments.length === 0 ? (
          <EmptyState title="No payments." description="Recorded payments appear here." />
        ) : (
          <ul aria-label="Payments" className="invoice-detail__list">
            {payments.map((p) => (
              <li key={p.id}>
                <Money cents={p.amount_cents} tone="none" /> on {displayDate(p.paid_date)} —{" "}
                {p.transaction_id !== null && p.deposit_date !== null
                  ? `Deposit ${displayDate(p.deposit_date)}${p.deposit_account_name ? ` · ${p.deposit_account_name}` : ""}`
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
      </Card>

      {detail.credit_notes.length > 0 && (
        <Card title="Credit notes">
          <ul aria-label="Credit notes" className="invoice-detail__list">
            {detail.credit_notes.map((c) => (
              <li key={c.id}>
                {c.number} — <Money cents={c.total_cents} tone="none" /> (
                {c.donation !== null
                  ? "donation"
                  : c.credit_reason === "write_off"
                    ? "write-off"
                    : "credit"}
                )
                {c.donation !== null && (
                  <>
                    {" · given "}
                    {c.donation.giver === "business"
                      ? `by ${businessNames.get(c.donation.giver_business_id ?? 0) ?? "a business"}`
                      : "personally"}
                    {c.status !== "void" && (
                      <>
                        {" "}
                        <Button
                          size="sm"
                          disabled={busy}
                          aria-label={`Out-of-pocket costs for ${c.number ?? `credit note ${c.id}`}`}
                          onClick={() => {
                            setError(null);
                            setNotice(null);
                            setExpensesFor({ id: c.id, number: c.number });
                          }}
                        >
                          Out-of-pocket costs
                        </Button>
                      </>
                    )}
                  </>
                )}
              </li>
            ))}
          </ul>
        </Card>
      )}

      {schedule !== null && (
        <Card title="Recurring schedule">
          <section className="invoice-extras__section" aria-label="Recurring schedule">
            <p>
              {FREQUENCY_LABEL[schedule.frequency]} · next run {displayDate(schedule.next_run_date)}{" "}
              · {schedule.active ? "Active" : "Paused"}
            </p>
            {schedulePauseNotice !== null && (
              <InlineAlert tone="warning">{schedulePauseNotice}</InlineAlert>
            )}
            <div className="toolbar-row invoice-detail__schedule-actions">
              <Button
                size="sm"
                disabled={busy || readOnly}
                onClick={() =>
                  schedule.active
                    ? void run(async () => {
                        await updateRecurringSchedule(repos, schedule.id, { active: false });
                        return "Schedule paused.";
                      })
                    : resumeSchedule()
                }
              >
                {schedule.active ? "Pause schedule" : "Resume schedule"}
              </Button>
              <Button
                size="sm"
                variant="danger"
                disabled={busy || readOnly}
                onClick={() => setModal("deleteSchedule")}
              >
                Delete schedule
              </Button>
            </div>
            {readOnly && (
              <p className="invoice-extras__hint">
                This book is read-only, so the schedule cannot be changed. Reopen it for writing
                first.
              </p>
            )}
          </section>
        </Card>
      )}

      <Card title="Documents">
        {detail.documents.length === 0 ? (
          <EmptyState
            title="No documents."
            description="Generate or attach a file once the invoice is issued."
          />
        ) : (
          <ul aria-label="Documents" className="invoice-detail__list">
            {detail.documents.map((doc) => (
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
      </Card>

      <Card title="Activity">
        <ul aria-label="Activity" className="invoice-detail__list">
          {detail.sent_at !== null && <li>Sent {detail.sent_at}</li>}
          {detail.void_reason && <li>Voided — Void reason: {detail.void_reason}</li>}
          {detail.sent_at === null && !detail.void_reason && reminders.length === 0 && (
            <li>No activity yet.</li>
          )}
        </ul>
        {reminders.length > 0 && (
          <section className="invoice-extras__section" aria-label="Reminders">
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
      </Card>

      <DeleteDocumentDialog
        open={docToDelete !== null}
        fileName={docToDelete ? basename(docToDelete.archived_path) : ""}
        kind={docToDelete ? docToDelete.kind.toUpperCase() : ""}
        version={docToDelete?.version ?? 0}
        busy={busy}
        onConfirm={() => void confirmDeleteDocument()}
        onCancel={() => setDocToDelete(null)}
      />
      <DeleteInvoiceDialog
        open={deleteOpen}
        invoiceNumber={detail.number}
        fileNames={documentNames}
        busy={busy}
        onConfirm={() => void confirmDelete()}
        onCancel={() => setDeleteOpen(false)}
      />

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
            label={
              issuePreview
                ? `Invoice number (leave blank to use ${issuePreview})`
                : "Invoice number (optional override)"
            }
            hint={
              missingCustomerCode
                ? "This customer has no code, so {CUST} will be empty."
                : undefined
            }
          >
            <TextInput
              autoComplete="off"
              value={numberOverride}
              placeholder={issuePreview ?? undefined}
              onChange={(e) => setNumberOverride(e.target.value)}
            />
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
              autoComplete="off"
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
            <TextInput
              autoComplete="off"
              value={payNote}
              onChange={(e) => setPayNote(e.target.value)}
            />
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
            <TextInput
              autoComplete="off"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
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
              autoComplete="off"
              inputMode="decimal"
              value={creditAmount}
              onChange={(e) => setCreditAmount(e.target.value)}
            />
          </Field>
          <Field label="Credit reason" required>
            <TextInput
              autoComplete="off"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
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

      <Dialog
        open={modal === "resumeSchedule"}
        title="Resume schedule"
        onClose={closeModal}
        footer={
          <>
            <Button onClick={closeModal}>Cancel</Button>
            <Button variant="primary" loading={busy} onClick={submitResume}>
              Resume schedule
            </Button>
          </>
        }
      >
        <div className="settings-stack">
          <p>
            This invoice was voided, so the schedule needs a new invoice to copy. Drafts will be
            copied from the invoice you choose.
          </p>
          <Field label="Invoice to repeat">
            <Select value={resumeSourceId} onChange={(e) => setResumeSourceId(e.target.value)}>
              <option value="">Choose an invoice</option>
              {resumeCandidates.map((c) => (
                <option key={c.id} value={String(c.id)}>
                  {c.label}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Next run date">
            {(props) => (
              <DateInput
                id={props.id}
                aria-label="Next run date"
                value={resumeRun}
                onChange={setResumeRun}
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

      {linkDepositOpen && (
        <LinkDepositDialog
          repos={repos}
          businessId={detail.business_id}
          preselectInvoiceIds={[detail.id]}
          onClose={() => setLinkDepositOpen(false)}
          onLinked={() => {
            setLinkDepositOpen(false);
            setError(null);
            setNotice(null);
            // Shown once payments and detail have reloaded, like the other actions.
            pendingNotice.current = "Deposit linked.";
            reload();
            onChanged?.();
          }}
        />
      )}
      {donateOpen && (
        <DonateInvoiceDialog
          repos={repos}
          invoice={detail}
          onClose={() => setDonateOpen(false)}
          onDonated={(message) => {
            setDonateOpen(false);
            setError(null);
            setNotice(null);
            // Shown once the balance and credit notes have reloaded, like the other actions.
            pendingNotice.current = message;
            reload();
            onChanged?.();
          }}
        />
      )}
      {expensesFor !== null && (
        <DonationExpensesDialog
          repos={repos}
          creditNote={expensesFor}
          onClose={() => setExpensesFor(null)}
        />
      )}
      {emailReview.dialog}
    </section>
  );
}
