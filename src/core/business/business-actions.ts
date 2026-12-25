/**
 * Executes a confirmed `BusinessAction` by delegating to the existing core functions
 * (design-brief D5, payload-conventions.md). The executor never trusts the prepare step:
 * every rule is re-checked by the core function it calls, and domain errors become
 * `{ ok: false, message }` instead of exceptions. No SQL lives here.
 */
import { formatMoney } from "../agent-tools";
import type {
  BusinessAction,
  BusinessActionLine,
  BusinessActionOutcome,
} from "./business-action-types";
import type { InvoiceDetail, NewInvoiceLine } from "./business-types";
import { createCustomer, updateCustomer } from "./businesses";
import { recordReminder } from "./collections";
import { EntityInUseError, ValidationError } from "../errors";
import { convertEstimateToInvoice, createEstimate, getEstimateDetail } from "./estimates";
import type { Repositories } from "../index";
import { linkDonationExpense } from "./invoice-donations";
import { lineAmountCents } from "./invoice-math";
import {
  createCreditNote,
  createDraft,
  deleteInvoice,
  donateInvoice,
  issueInvoice,
  markSent,
  updateDraft,
  voidInvoice,
  writeOffInvoice,
} from "./invoices";
import { recordManualPayment } from "./receivables";
import { createRecurringSchedule, deleteRecurringSchedule } from "./recurring";
import { billUnbilledTime, createTimeEntry } from "./time-log";

type Ok = Extract<BusinessActionOutcome, { ok: true }>;

const money = (cents: number): string => formatMoney(cents).display;

/** Drops `undefined` keys so core "absent = unchanged/default" semantics are preserved. */
function defined<T extends object>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
}

function toLines(lines: BusinessActionLine[]): NewInvoiceLine[] {
  return lines.map((line) => ({
    kind: line.kind,
    description: line.description,
    quantity_milli: line.quantity_milli,
    unit_price_cents: line.unit_price_cents,
    service_date: line.service_date ?? null,
    ...(line.taxable !== undefined ? { taxable: line.taxable } : {}),
  }));
}

async function requireInvoice(
  repos: Repositories,
  businessId: number,
  invoiceId: number,
): Promise<InvoiceDetail["id"]> {
  const row = await repos.invoices.getInvoiceRow(invoiceId);
  if (!row) throw new ValidationError(`invoice ${invoiceId} does not exist`);
  if (row.business_id !== businessId) {
    throw new ValidationError(`invoice ${invoiceId} does not belong to business ${businessId}`);
  }
  return row.id;
}

async function customerName(repos: Repositories, customerId: number): Promise<string> {
  return (await repos.businesses.getCustomer(customerId))?.name ?? `customer ${customerId}`;
}

async function describeInvoice(repos: Repositories, inv: InvoiceDetail): Promise<string> {
  const who = await customerName(repos, inv.customer_id);
  return `${inv.number ?? "draft invoice"} for ${who} — ${money(inv.total_cents)}`;
}

async function perform(repos: Repositories, action: BusinessAction, today: string): Promise<Ok> {
  switch (action.kind) {
    case "create_customer": {
      const { kind: _kind, businessId, ...rest } = action;
      void _kind;
      const customer = await createCustomer(repos, defined({ ...rest, business_id: businessId }));
      return { ok: true, message: `Created customer ${customer.name}`, customerId: customer.id };
    }
    case "update_customer": {
      const existing = await repos.businesses.getCustomer(action.customerId);
      if (!existing || existing.business_id !== action.businessId) {
        throw new ValidationError(
          `customer ${action.customerId} does not belong to business ${action.businessId}`,
        );
      }
      const customer = await updateCustomer(repos, action.customerId, defined(action.patch));
      return { ok: true, message: `Updated customer ${customer.name}`, customerId: customer.id };
    }
    case "create_invoice": {
      const who = await customerName(repos, action.customerId);
      const header = {
        period_start: action.period_start ?? null,
        period_end: action.period_end ?? null,
        notes: action.notes,
      };
      // create / bill / patch are one transaction so a failure leaves no draft or billed time;
      // the issue step below stays outside (a failed issue keeps the draft).
      const detail: InvoiceDetail = await repos.withTransaction(async (tx) => {
        const newDraft = (lines: BusinessActionLine[]) =>
          createDraft(
            tx,
            defined({
              business_id: action.businessId,
              customer_id: action.customerId,
              ...header,
              lines: toLines(lines),
            }),
          );
        if (!action.fromUnbilledTime) return newDraft(action.lines);
        const draftId = action.lines.length > 0 ? (await newDraft(action.lines)).id : undefined;
        const billed = await billUnbilledTime(tx, action.customerId, {
          ...(action.period_end ? { through: action.period_end } : {}),
          ...(draftId !== undefined ? { draftInvoiceId: draftId } : {}),
        });
        if (draftId !== undefined) return billed.invoice;
        const patch = defined({
          notes: action.notes,
          period_start: action.period_start ?? undefined,
          period_end: action.period_end ?? undefined,
        });
        return Object.keys(patch).length > 0
          ? updateDraft(tx, billed.invoice.id, patch)
          : billed.invoice;
      });
      if (!action.issue) {
        return {
          ok: true,
          message: `Created draft invoice for ${who} — ${money(detail.total_cents)}`,
          invoiceId: detail.id,
        };
      }
      try {
        const issued = await issueInvoice(repos, detail.id, { issueDate: today });
        return {
          ok: true,
          message: `Created invoice ${issued.number} for ${who} — ${money(issued.total_cents)}`,
          invoiceId: issued.id,
        };
      } catch (err) {
        if (err instanceof ValidationError || err instanceof EntityInUseError) {
          throw new ValidationError(
            `The draft invoice was created (id ${detail.id}) but could not be issued: ${err.message}`,
          );
        }
        throw err;
      }
    }
    case "update_invoice_draft": {
      const id = await requireInvoice(repos, action.businessId, action.invoiceId);
      const detail = await updateDraft(
        repos,
        id,
        defined({
          lines: toLines(action.lines),
          notes: action.notes,
          period_start: action.period_start,
          period_end: action.period_end,
        }),
      );
      return {
        ok: true,
        message: `Updated draft invoice for ${await customerName(repos, detail.customer_id)} — ${money(detail.total_cents)}`,
        invoiceId: detail.id,
      };
    }
    case "issue_invoice": {
      const id = await requireInvoice(repos, action.businessId, action.invoiceId);
      const detail = await issueInvoice(repos, id, {
        issueDate: today,
        ...(action.numberOverride ? { numberOverride: action.numberOverride } : {}),
      });
      return {
        ok: true,
        message: `Issued invoice ${await describeInvoice(repos, detail)}`,
        invoiceId: detail.id,
      };
    }
    case "mark_invoice_sent": {
      const id = await requireInvoice(repos, action.businessId, action.invoiceId);
      const detail = await markSent(repos, id);
      return { ok: true, message: `Marked invoice ${detail.number} as sent`, invoiceId: detail.id };
    }
    case "record_invoice_payment": {
      const id = await requireInvoice(repos, action.businessId, action.invoiceId);
      const payment = await recordManualPayment(repos, id, {
        amount_cents: action.amount_cents,
        paid_date: action.paid_date,
        ...(action.note ? { note: action.note } : {}),
      });
      const inv = await repos.invoices.getInvoiceRow(id);
      return {
        ok: true,
        message: `Recorded payment of ${money(payment.amount_cents)} on ${inv?.number ?? `invoice ${id}`}`,
        invoiceId: id,
      };
    }
    case "void_invoice": {
      const id = await requireInvoice(repos, action.businessId, action.invoiceId);
      const detail = await voidInvoice(repos, id, action.reason);
      return { ok: true, message: `Voided invoice ${detail.number}`, invoiceId: detail.id };
    }
    case "delete_invoice": {
      const id = await requireInvoice(repos, action.businessId, action.invoiceId);
      const before = await repos.invoices.getInvoiceRow(id);
      const { deletedDocumentPaths } = await deleteInvoice(repos, id);
      return {
        ok: true,
        message: `Deleted invoice ${before?.number ?? "draft"}`,
        invoiceId: id,
        deletedDocumentPaths,
      };
    }
    case "create_credit_note": {
      const id = await requireInvoice(repos, action.businessId, action.invoiceId);
      const amount = (action.lines ?? []).reduce(
        (sum, line) => sum + lineAmountCents(line.quantity_milli, line.unit_price_cents),
        0,
      );
      const note = await createCreditNote(repos, id, {
        amount_cents: amount,
        description: action.reason?.trim() || "Credit note",
      });
      return {
        ok: true,
        message: `Created credit note ${note.number} for ${await customerName(repos, note.customer_id)} — ${money(note.total_cents)}`,
        invoiceId: note.id,
      };
    }
    case "donate_invoice": {
      const id = await requireInvoice(repos, action.businessId, action.invoiceId);
      // One transaction: the donation and its expense links land together or not at all.
      return repos.withTransaction(async (tx) => {
        const note = await donateInvoice(tx, id, {
          amount_cents: action.amount_cents,
          giver: action.giver,
          giver_business_id: action.giver === "business" ? action.giverBusinessId : null,
          description: action.description?.trim() || undefined,
          issue_date: today,
        });
        for (const txId of action.expenseTransactionIds) {
          await linkDonationExpense(tx, note.id, txId);
        }
        const linked = action.expenseTransactionIds.length;
        return {
          ok: true as const,
          message: `Donated ${money(note.total_cents)} with credit note ${note.number}${
            linked > 0 ? `, ${linked} out-of-pocket cost${linked === 1 ? "" : "s"} linked` : ""
          }`,
          invoiceId: note.id,
        };
      });
    }
    case "write_off_invoice": {
      const id = await requireInvoice(repos, action.businessId, action.invoiceId);
      const note = await writeOffInvoice(
        repos,
        id,
        action.reason?.trim() || "Written off via assistant",
      );
      return {
        ok: true,
        message: `Wrote off ${money(note.total_cents)} with credit note ${note.number}`,
        invoiceId: note.id,
      };
    }
    case "create_estimate": {
      const est = await createEstimate(
        repos,
        defined({
          business_id: action.businessId,
          customer_id: action.customerId,
          issue_date: today,
          valid_until: action.valid_until,
          discount_kind: action.discount_kind,
          discount_value: action.discount_value,
          notes: action.notes,
          lines: toLines(action.lines),
        }),
      );
      return {
        ok: true,
        message: `Created estimate ${est.number} for ${await customerName(repos, est.customer_id)} — ${money(est.total_cents)}`,
        estimateId: est.id,
      };
    }
    case "convert_estimate": {
      const existing = await getEstimateDetail(repos, action.estimateId, today);
      if (!existing || existing.business_id !== action.businessId) {
        throw new ValidationError(
          `estimate ${action.estimateId} does not belong to business ${action.businessId}`,
        );
      }
      const result = await convertEstimateToInvoice(repos, action.estimateId, today);
      return {
        ok: true,
        message: `Converted estimate ${result.estimate.number} to a draft invoice — ${money(result.invoice.total_cents)}`,
        invoiceId: result.invoice.id,
        estimateId: result.estimate.id,
      };
    }
    case "log_time": {
      const entry = await createTimeEntry(
        repos,
        defined({
          business_id: action.businessId,
          customer_id: action.customerId,
          work_date: action.work_date,
          hours_milli: action.hours_milli,
          description: action.description,
          rate_cents: action.rate_cents,
        }),
      );
      const who = await customerName(repos, entry.customer_id);
      return {
        ok: true,
        message: `Logged ${(entry.hours_milli / 1000).toFixed(2)} h for ${who} on ${entry.work_date}`,
        customerId: entry.customer_id,
      };
    }
    case "bill_unbilled_time": {
      const customer = await repos.businesses.getCustomer(action.customerId);
      if (!customer || customer.business_id !== action.businessId) {
        throw new ValidationError(
          `customer ${action.customerId} does not belong to business ${action.businessId}`,
        );
      }
      const through = action.to ?? undefined;
      const result = await billUnbilledTime(repos, action.customerId, {
        ...(through ? { through } : {}),
      });
      return {
        ok: true,
        message: `Billed ${result.billed_entry_ids.length} time entries to a draft invoice for ${customer.name} — ${money(result.invoice.total_cents)}`,
        invoiceId: result.invoice.id,
        customerId: customer.id,
      };
    }
    case "create_recurring_schedule": {
      const id = await requireInvoice(repos, action.businessId, action.sourceInvoiceId);
      const schedule = await createRecurringSchedule(repos, {
        source_invoice_id: id,
        frequency: action.frequency,
        next_run_date: action.next_run_date,
      });
      return {
        ok: true,
        message: `Scheduled ${schedule.frequency} recurring invoices starting ${schedule.next_run_date}`,
        invoiceId: id,
      };
    }
    case "delete_recurring_schedule": {
      const schedule = await repos.recurringSchedules.get(action.scheduleId);
      if (!schedule || schedule.business_id !== action.businessId) {
        throw new ValidationError(
          `recurring schedule ${action.scheduleId} does not belong to business ${action.businessId}`,
        );
      }
      await deleteRecurringSchedule(repos, action.scheduleId);
      return {
        ok: true,
        message: `Deleted the ${schedule.frequency} recurring schedule`,
        invoiceId: schedule.source_invoice_id,
      };
    }
    case "log_reminder": {
      const id = await requireInvoice(repos, action.businessId, action.invoiceId);
      await recordReminder(repos, id, today, action.note ?? null);
      const inv = await repos.invoices.getInvoiceRow(id);
      return {
        ok: true,
        message: `Logged a reminder on ${inv?.number ?? `invoice ${id}`} for ${today}`,
        invoiceId: id,
      };
    }
    default: {
      const unknown: never = action;
      throw new ValidationError(`unknown action kind: ${(unknown as { kind: string }).kind}`);
    }
  }
}

/**
 * Runs one confirmed action; `today` is the ISO date used for defaults (issue date, estimate
 * date, reminder date). Never throws: domain errors keep their message verbatim, anything
 * else becomes `unexpected error: …`.
 */
export async function executeBusinessAction(
  repos: Repositories,
  action: BusinessAction,
  today: string,
): Promise<BusinessActionOutcome> {
  try {
    return await perform(repos, action, today);
  } catch (err) {
    if (err instanceof ValidationError || err instanceof EntityInUseError) {
      return { ok: false, message: err.message };
    }
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, message: `unexpected error: ${detail}` };
  }
}
