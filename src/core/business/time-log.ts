/** Time log and billing of unbilled time into invoice drafts. */
import type {
  BillTimeResult,
  NewInvoiceLine,
  NewTimeEntry,
  TimeEntry,
  TimeEntryFilter,
  TimeEntryPatch,
  TimeEntryWithNames,
} from "./business-types";
import { ValidationError } from "../errors";
import type { Repositories } from "../index";
import { addDaysIso, lineAmountCents } from "./invoice-math";
import { createDraft, getInvoiceDetail, updateDraft } from "./invoices";

/** Unbilled time of one customer. `amount_cents` is null when any entry has no rate at all. */
export interface UnbilledTimeSummary {
  customer_id: number;
  customer_name: string;
  entries: number;
  hours_milli: number;
  amount_cents: number | null;
}

function assertIsoDate(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string") throw new ValidationError(`${label} must be a YYYY-MM-DD date`);
  addDaysIso(value, 0); // rejects malformed and impossible calendar dates
}

function checkFields(fields: {
  work_date: string;
  hours_milli: number;
  description?: string;
  rate_cents?: number | null;
}): { description: string; rate_cents: number | null } {
  assertIsoDate(fields.work_date, "work date");
  if (!Number.isInteger(fields.hours_milli) || fields.hours_milli <= 0) {
    throw new ValidationError("hours must be a positive whole number of thousandths");
  }
  const description = (fields.description ?? "").trim();
  if (description === "") throw new ValidationError("description is required");
  const rate = fields.rate_cents ?? null;
  if (rate !== null && (!Number.isInteger(rate) || rate < 0)) {
    throw new ValidationError("rate must be integer cents of 0 or more");
  }
  return { description, rate_cents: rate };
}

async function requireCustomerOf(repos: Repositories, customerId: number, businessId: number) {
  const customer = await repos.businesses.getCustomer(customerId);
  if (!customer || customer.business_id !== businessId) {
    throw new ValidationError(`customer ${customerId} does not belong to business ${businessId}`);
  }
  return customer;
}

async function requireEntry(repos: Repositories, id: number): Promise<TimeEntry> {
  const entry = await repos.timeLog.get(id);
  if (!entry) throw new ValidationError(`time entry ${id} does not exist`);
  return entry;
}

export function createTimeEntry(repos: Repositories, input: NewTimeEntry): Promise<TimeEntry> {
  return repos.withTransaction(async (tx) => {
    const business = await tx.businesses.getBusiness(input.business_id);
    if (!business) throw new ValidationError(`business ${input.business_id} does not exist`);
    await requireCustomerOf(tx, input.customer_id, input.business_id);
    const { description, rate_cents } = checkFields(input);
    const id = await tx.timeLog.insert({
      business_id: input.business_id,
      customer_id: input.customer_id,
      work_date: input.work_date,
      hours_milli: input.hours_milli,
      description,
      rate_cents,
    });
    return requireEntry(tx, id);
  });
}

/** Only unbilled entries can be edited. */
export function updateTimeEntry(
  repos: Repositories,
  id: number,
  patch: TimeEntryPatch,
): Promise<TimeEntry> {
  return repos.withTransaction(async (tx) => {
    const entry = await requireEntry(tx, id);
    if (entry.invoice_id !== null)
      throw new ValidationError("a billed time entry cannot be edited");
    const merged = {
      customer_id: patch.customer_id ?? entry.customer_id,
      work_date: patch.work_date ?? entry.work_date,
      hours_milli: patch.hours_milli ?? entry.hours_milli,
      description: patch.description === undefined ? entry.description : patch.description,
      rate_cents: patch.rate_cents === undefined ? entry.rate_cents : patch.rate_cents,
    };
    await requireCustomerOf(tx, merged.customer_id, entry.business_id);
    const { description, rate_cents } = checkFields(merged);
    await tx.timeLog.update(id, { ...merged, description, rate_cents });
    return requireEntry(tx, id);
  });
}

/** Only unbilled entries can be deleted. */
export function deleteTimeEntry(repos: Repositories, id: number): Promise<void> {
  return repos.withTransaction(async (tx) => {
    const entry = await requireEntry(tx, id);
    if (entry.invoice_id !== null)
      throw new ValidationError("a billed time entry cannot be deleted");
    await tx.timeLog.delete(id);
  });
}

export function listTimeEntries(
  repos: Repositories,
  filter: TimeEntryFilter,
): Promise<TimeEntryWithNames[]> {
  return repos.timeLog.list(filter);
}

/** Per customer: unbilled entry count, hours and amount (null when a rate is missing). */
export async function summarizeUnbilledTime(
  repos: Repositories,
  businessId: number,
): Promise<UnbilledTimeSummary[]> {
  const rows = await repos.timeLog.listUnbilledForBusiness(businessId);
  const byCustomer = new Map<number, UnbilledTimeSummary>();
  for (const row of rows) {
    const summary = byCustomer.get(row.customer_id) ?? {
      customer_id: row.customer_id,
      customer_name: row.customer_name,
      entries: 0,
      hours_milli: 0,
      amount_cents: 0,
    };
    const rate = row.rate_cents ?? row.customer_default_rate_cents;
    summary.entries += 1;
    summary.hours_milli += row.hours_milli;
    summary.amount_cents =
      summary.amount_cents === null || rate === null
        ? null
        : summary.amount_cents + lineAmountCents(row.hours_milli, rate);
    byCustomer.set(row.customer_id, summary);
  }
  return [...byCustomer.values()];
}

/**
 * Bills the customer's unbilled entries (work date <= `through`) as hourly lines into a new
 * draft, or appends them to `draftInvoiceId`. Entries link to the invoice, so later draft edits
 * never unbill them; deleting the draft frees them.
 */
export function billUnbilledTime(
  repos: Repositories,
  customerId: number,
  opts?: { through?: string; draftInvoiceId?: number },
): Promise<BillTimeResult> {
  if (opts?.through !== undefined) assertIsoDate(opts.through, "through date");
  return repos.withTransaction(async (tx) => {
    const customer = await tx.businesses.getCustomer(customerId);
    if (!customer) throw new ValidationError(`customer ${customerId} does not exist`);
    const entries = await tx.timeLog.listUnbilledForCustomer(customerId, opts?.through);
    if (entries.length === 0) throw new ValidationError("no unbilled time");
    const unrated = entries.filter(
      (entry) => entry.rate_cents === null && customer.default_rate_cents === null,
    );
    if (unrated.length > 0) {
      const dates = unrated.map((entry) => entry.work_date).join(", ");
      throw new ValidationError(`no rate for time entries dated ${dates}`);
    }
    const lines: NewInvoiceLine[] = entries.map((entry) => ({
      kind: "hourly",
      service_date: entry.work_date,
      description: entry.description,
      quantity_milli: entry.hours_milli,
      unit_price_cents: (entry.rate_cents ?? customer.default_rate_cents) as number,
      taxable: true,
    }));
    const firstDate = entries[0].work_date;
    const lastDate = entries.reduce((max, e) => (e.work_date > max ? e.work_date : max), firstDate);

    let invoice;
    if (opts?.draftInvoiceId === undefined) {
      invoice = await createDraft(tx, {
        business_id: customer.business_id,
        customer_id: customerId,
        period_start: firstDate,
        period_end: lastDate,
        lines,
      });
    } else {
      const existing = await getInvoiceDetail(tx, opts.draftInvoiceId);
      if (!existing) throw new ValidationError(`invoice ${opts.draftInvoiceId} does not exist`);
      if (existing.status !== "draft") {
        throw new ValidationError("time can only be added to a draft invoice");
      }
      if (existing.customer_id !== customerId) {
        throw new ValidationError("the draft belongs to another customer");
      }
      const widen =
        existing.period_start !== null && existing.period_end !== null
          ? {
              period_start: firstDate < existing.period_start ? firstDate : existing.period_start,
              period_end: lastDate > existing.period_end ? lastDate : existing.period_end,
            }
          : {};
      invoice = await updateDraft(tx, existing.id, {
        ...widen,
        lines: [
          ...existing.lines.map((line) => ({
            kind: line.kind,
            service_date: line.service_date,
            description: line.description,
            quantity_milli: line.quantity_milli,
            unit_price_cents: line.unit_price_cents,
            taxable: line.taxable,
          })),
          ...lines,
        ],
      });
    }
    const billedIds = entries.map((entry) => entry.id);
    await tx.timeLog.markEntriesBilled(billedIds, invoice.id);
    return { invoice, billed_entry_ids: billedIds };
  });
}
