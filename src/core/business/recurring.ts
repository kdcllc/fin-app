/**
 * Recurring invoice schedules: catch-up generation of invoice DRAFTS (never issued, never
 * numbered) from a source invoice. Idempotent through the run date stored as the draft's
 * `issue_date`.
 */
import type {
  InvoiceLine,
  NewInvoiceLine,
  NewRecurringSchedule,
  RecurringFrequency,
  RecurringRunResult,
  RecurringSchedule,
  RecurringSchedulePatch,
  RecurringScheduleWithNames,
} from "./business-types";
import { ValidationError } from "../errors";
import type { Repositories } from "../index";
import type { ScheduleUpdate } from "./repositories/recurring";
import { addDaysIso } from "./invoice-math";
import { duplicateInvoice, getInvoiceDetail, updateDraft } from "./invoices";

const FREQUENCIES: readonly RecurringFrequency[] = ["weekly", "biweekly", "monthly"];
/** Most drafts generated per schedule per call; the rest are caught up by the next call. */
const MAX_DRAFTS_PER_RUN = 36;

function assertFrequency(value: unknown): asserts value is RecurringFrequency {
  if (!FREQUENCIES.includes(value as RecurringFrequency)) {
    throw new ValidationError("frequency must be weekly, biweekly or monthly");
  }
}

function assertIsoDate(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string") throw new ValidationError(`${label} must be a YYYY-MM-DD date`);
  addDaysIso(value, 0); // rejects malformed and impossible calendar dates
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, "0");
}

/** Same day-of-month in the next calendar month, clamped to its last day. */
function nextMonthClamped(date: string): string {
  const [year, month, day] = date.split("-").map(Number);
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  const clamped = Math.min(day, daysInMonth(nextYear, nextMonth));
  return `${pad(nextYear, 4)}-${pad(nextMonth, 2)}-${pad(clamped, 2)}`;
}

/** Month shift used for monthly drafts: month-end sticky (last day -> last day of next month). */
function shiftOneMonth(date: string): string {
  const [year, month, day] = date.split("-").map(Number);
  if (day !== daysInMonth(year, month)) return nextMonthClamped(date);
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  return `${pad(nextYear, 4)}-${pad(nextMonth, 2)}-${pad(daysInMonth(nextYear, nextMonth), 2)}`;
}

/** Day of the month of an ISO date. */
export function dayOfMonth(date: string): number {
  return Number(date.slice(8, 10));
}

/**
 * Next run date, computed from the current run date. Monthly runs on the anchor day of the
 * month, clamped to the target month's last day, without drifting afterwards (anchor 31:
 * 2026-01-31 -> 2026-02-28 -> 2026-03-31 -> 2026-04-30). Without `anchorDay` the day of `date`
 * is the anchor, which drifts after a short month. Weekly and biweekly ignore the anchor.
 */
export function nextRunDate(
  date: string,
  frequency: RecurringFrequency,
  anchorDay?: number | null,
): string {
  assertIsoDate(date, "run date");
  assertFrequency(frequency);
  if (frequency === "weekly") return addDaysIso(date, 7);
  if (frequency === "biweekly") return addDaysIso(date, 14);
  const anchor = anchorDay ?? dayOfMonth(date);
  if (!Number.isInteger(anchor) || anchor < 1 || anchor > 31) {
    throw new ValidationError("anchor day must be a whole number from 1 to 31");
  }
  const [year, month] = date.split("-").map(Number);
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  const day = Math.min(anchor, daysInMonth(nextYear, nextMonth));
  return `${pad(nextYear, 4)}-${pad(nextMonth, 2)}-${pad(day, 2)}`;
}

/** The sentence shown on a schedule that paused itself, or `null` for a running/owner-paused one. */
export function recurringPauseNotice(
  schedule: Pick<RecurringSchedule, "active" | "paused_reason">,
  sourceInvoiceNumber: string | null,
): string | null {
  if (schedule.active || schedule.paused_reason !== "source_voided") return null;
  return `Paused: source invoice ${sourceInvoiceNumber ?? "(no number)"} was voided`;
}

export async function createRecurringSchedule(
  repos: Repositories,
  input: NewRecurringSchedule,
): Promise<RecurringSchedule> {
  assertFrequency(input.frequency);
  assertIsoDate(input.next_run_date, "next run date");
  return repos.withTransaction(async (tx) => {
    const source = await tx.invoices.getInvoice(input.source_invoice_id);
    if (!source) throw new ValidationError(`invoice ${input.source_invoice_id} does not exist`);
    if (source.kind !== "invoice") {
      throw new ValidationError("a credit note cannot be scheduled");
    }
    if (source.status === "void") throw new ValidationError("a void invoice cannot be scheduled");
    if (await tx.recurringSchedules.getActiveForSource(source.id)) {
      throw new ValidationError("this invoice already has an active recurring schedule");
    }
    const id = await tx.recurringSchedules.insert({
      business_id: source.business_id,
      customer_id: source.customer_id,
      source_invoice_id: source.id,
      frequency: input.frequency,
      next_run_date: input.next_run_date,
      anchor_day: dayOfMonth(input.next_run_date),
    });
    return requireSchedule(tx, id);
  });
}

async function requireSchedule(repos: Repositories, id: number): Promise<RecurringSchedule> {
  const schedule = await repos.recurringSchedules.get(id);
  if (!schedule) throw new ValidationError(`recurring schedule ${id} does not exist`);
  return schedule;
}

export async function updateRecurringSchedule(
  repos: Repositories,
  id: number,
  patch: RecurringSchedulePatch,
): Promise<RecurringSchedule> {
  if (patch.frequency !== undefined) assertFrequency(patch.frequency);
  if (patch.next_run_date !== undefined) assertIsoDate(patch.next_run_date, "next run date");
  return repos.withTransaction(async (tx) => {
    const current = await requireSchedule(tx, id);
    if (patch.active === true && !current.active) {
      if (await tx.recurringSchedules.getActiveForSource(current.source_invoice_id, id)) {
        throw new ValidationError("this invoice already has an active recurring schedule");
      }
    }
    const fields: ScheduleUpdate = {
      frequency: patch.frequency,
      next_run_date: patch.next_run_date,
      active: patch.active,
    };
    // A new run date re-anchors a monthly schedule on that day.
    if (patch.next_run_date !== undefined) fields.anchor_day = dayOfMonth(patch.next_run_date);
    if (patch.active === false) fields.paused_reason = null; // the owner's own pause
    if (patch.source_invoice_id !== undefined) {
      if (patch.active !== true) {
        throw new ValidationError("a new source invoice can only be chosen when resuming");
      }
      const source = await tx.invoices.getInvoice(patch.source_invoice_id);
      if (!source) throw new ValidationError(`invoice ${patch.source_invoice_id} does not exist`);
      if (source.kind !== "invoice") throw new ValidationError("a credit note cannot be scheduled");
      if (source.status === "void") throw new ValidationError("a void invoice cannot be scheduled");
      if (
        source.business_id !== current.business_id ||
        source.customer_id !== current.customer_id
      ) {
        throw new ValidationError("the new source invoice must belong to the same customer");
      }
      if (await tx.recurringSchedules.getActiveForSource(source.id, id)) {
        throw new ValidationError("this invoice already has an active recurring schedule");
      }
      fields.source_invoice_id = source.id;
      // The next draft is copied from the new source, not from the old chain of drafts.
      fields.last_generated_invoice_id = null;
    }
    if (patch.active === true) {
      const sourceId = patch.source_invoice_id ?? current.source_invoice_id;
      const source = await tx.invoices.getInvoice(sourceId);
      if (source?.status === "void") {
        throw new ValidationError("the source invoice is void: choose a new source invoice first");
      }
      fields.paused_reason = null;
    }
    await tx.recurringSchedules.update(id, fields);
    return requireSchedule(tx, id);
  });
}

/** Generated drafts are kept; their `recurring_schedule_id` becomes NULL (FK SET NULL). */
export async function deleteRecurringSchedule(repos: Repositories, id: number): Promise<void> {
  await repos.withTransaction(async (tx) => {
    await requireSchedule(tx, id);
    await tx.recurringSchedules.delete(id);
  });
}

export function listRecurringSchedules(
  repos: Repositories,
  businessId: number,
): Promise<RecurringScheduleWithNames[]> {
  return repos.recurringSchedules.listForBusiness(businessId);
}

/** The active schedule whose source is the invoice, else the newest one, else `null`. */
export function getRecurringScheduleForInvoice(
  repos: Repositories,
  invoiceId: number,
): Promise<RecurringSchedule | null> {
  return repos.recurringSchedules.getForSource(invoiceId);
}

function toNewLine(line: InvoiceLine): NewInvoiceLine {
  return {
    kind: line.kind,
    service_date: line.service_date,
    description: line.description,
    quantity_milli: line.quantity_milli,
    unit_price_cents: line.unit_price_cents,
    taxable: line.taxable,
  };
}

/**
 * Creates the draft for run date `runDate` inside the caller's transaction and returns its id
 * and period start. Weekly/biweekly chain `duplicateInvoice`'s day-length shift; monthly keeps
 * calendar months (`duplicateInvoice` without the day shift, then a month-shifted date update).
 */
async function createRunDraft(
  tx: Repositories,
  schedule: RecurringSchedule,
  baseId: number,
  runDate: string,
): Promise<{ invoiceId: number; periodStart: string | null }> {
  const monthly = schedule.frequency === "monthly";
  const base = await getInvoiceDetail(tx, baseId);
  if (!base) throw new ValidationError(`invoice ${baseId} does not exist`);
  const copy = await duplicateInvoice(tx, baseId, { shiftPeriod: !monthly });
  if (monthly && base.period_start && base.period_end) {
    const detail = await updateDraft(tx, copy.id, {
      issue_date: runDate,
      period_start: shiftOneMonth(base.period_start),
      period_end: shiftOneMonth(base.period_end),
      lines: copy.lines.map((line) => ({
        ...toNewLine(line),
        service_date: line.service_date ? shiftOneMonth(line.service_date) : null,
      })),
    });
    return { invoiceId: detail.id, periodStart: detail.period_start };
  }
  const detail = await updateDraft(tx, copy.id, { issue_date: runDate });
  return { invoiceId: detail.id, periodStart: detail.period_start };
}

/**
 * One draft per elapsed period of every active schedule (catch-up, at most 36 per schedule per
 * call). Never issues or numbers anything. A failing schedule rolls back alone and is reported
 * in `skipped`.
 */
export async function generateDueRecurringDrafts(
  repos: Repositories,
  today: string,
  opts?: { businessId?: number },
): Promise<RecurringRunResult> {
  assertIsoDate(today, "today");
  const result: RecurringRunResult = { created: [], skipped: [] };
  const candidates = await repos.recurringSchedules.listActive(opts?.businessId);
  for (const candidate of candidates) {
    try {
      const created = await repos.withTransaction(async (tx) => {
        // Re-read inside the transaction: an overlapping call may have advanced or paused it.
        const schedule = await tx.recurringSchedules.get(candidate.id);
        const drafts: RecurringRunResult["created"] = [];
        if (!schedule || !schedule.active) return drafts;
        let runDate = schedule.next_run_date;
        let lastGenerated = schedule.last_generated_invoice_id;
        while (runDate <= today && drafts.length < MAX_DRAFTS_PER_RUN) {
          if (!(await tx.recurringSchedules.hasInvoiceForRunDate(schedule.id, runDate))) {
            const baseExists =
              lastGenerated !== null && (await tx.invoices.getInvoice(lastGenerated)) !== null;
            const baseId = baseExists ? (lastGenerated as number) : schedule.source_invoice_id;
            const draft = await createRunDraft(tx, schedule, baseId, runDate);
            await tx.recurringSchedules.setInvoiceSchedule(draft.invoiceId, schedule.id);
            lastGenerated = draft.invoiceId;
            drafts.push({
              schedule_id: schedule.id,
              invoice_id: draft.invoiceId,
              period_start: draft.periodStart,
            });
          }
          runDate = nextRunDate(runDate, schedule.frequency, schedule.anchor_day);
        }
        await tx.recurringSchedules.update(schedule.id, {
          next_run_date: runDate,
          last_generated_invoice_id: lastGenerated,
        });
        return drafts;
      });
      result.created.push(...created);
    } catch (error) {
      result.skipped.push({
        schedule_id: candidate.id,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return result;
}
