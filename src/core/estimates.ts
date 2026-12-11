/** Estimates: numbering, lifecycle, conversion to invoices, render spec. */
import type {
  Business,
  ConvertEstimateResult,
  Customer,
  EstimateDetail,
  EstimateDisplayStatus,
  EstimateFilter,
  EstimatePatch,
  EstimateStoredStatus,
  EstimateWithStatus,
  InvoiceRenderSpec,
  LineKind,
  NewCustomField,
  NewEstimate,
  NewEstimateDocument,
  NewInvoiceLine,
} from "./business-types";
import { formatBpAsPercent } from "./business-parse";
import { ValidationError } from "./errors";
import type { Repositories } from "./index";
import { createDraft } from "./invoices";
import { addDaysIso, computeTotals, lineAmountCents } from "./invoice-math";
import { formatInvoiceNumber } from "./invoice-numbering";
import type { EstimateFieldMap, EstimateRow } from "./repositories/estimates";
import type { StoredLine } from "./repositories/invoices";

const LINE_KINDS: readonly LineKind[] = ["hourly", "item", "expense"];
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function todayIso(): string {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
}

function isInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

function assertIsoDate(value: string | null | undefined, label: string): void {
  if (value === null || value === undefined) return;
  if (!ISO_DATE_RE.test(value)) throw new ValidationError(`${label} must be a YYYY-MM-DD date`);
  addDaysIso(value, 0); // rejects impossible calendar dates
}

// ---------------------------------------------------------------- status

/** `expired` iff the estimate is still `sent` and `today` is strictly after `validUntil`. */
export function deriveEstimateStatus(
  status: EstimateStoredStatus,
  validUntil: string | null,
  today: string,
): EstimateDisplayStatus {
  if (status === "sent" && validUntil !== null && today > validUntil) return "expired";
  return status;
}

// ---------------------------------------------------------------- loading

function withStatus(row: EstimateRow, today: string): EstimateWithStatus {
  return { ...row, display_status: deriveEstimateStatus(row.status, row.valid_until, today) };
}

async function requireRow(repos: Repositories, id: number): Promise<EstimateRow> {
  const row = await repos.estimates.getEstimateRow(id);
  if (!row) throw new ValidationError(`estimate ${id} does not exist`);
  return row;
}

async function loadDetail(
  repos: Repositories,
  id: number,
  today: string,
): Promise<EstimateDetail | null> {
  const row = await repos.estimates.getEstimateRow(id);
  if (!row) return null;
  const [lines, customFields, documents] = await Promise.all([
    repos.estimates.listLines(id),
    repos.estimates.listCustomFields(id),
    repos.estimates.listDocuments(id),
  ]);
  return { ...withStatus(row, today), lines, custom_fields: customFields, documents };
}

async function requireDetail(repos: Repositories, id: number): Promise<EstimateDetail> {
  const detail = await loadDetail(repos, id, todayIso());
  if (!detail) throw new ValidationError(`estimate ${id} does not exist`);
  return detail;
}

async function requireBusiness(repos: Repositories, id: number): Promise<Business> {
  const business = await repos.businesses.getBusiness(id);
  if (!business) throw new ValidationError(`business ${id} does not exist`);
  return business;
}

async function requireCustomerOf(
  repos: Repositories,
  customerId: number,
  businessId: number,
): Promise<Customer> {
  const customer = await repos.businesses.getCustomer(customerId);
  if (!customer || customer.business_id !== businessId) {
    throw new ValidationError(`customer ${customerId} does not belong to business ${businessId}`);
  }
  return customer;
}

// ---------------------------------------------------------------- lines and totals

function normalizeLines(lines: NewInvoiceLine[], descriptionPrefix: string | null): StoredLine[] {
  return lines.map((line) => {
    if (!LINE_KINDS.includes(line.kind))
      throw new ValidationError(`invalid line kind: ${line.kind}`);
    if (!isInt(line.quantity_milli)) throw new ValidationError("quantity must be an integer");
    if (!isInt(line.unit_price_cents))
      throw new ValidationError("unit price must be integer cents");
    assertIsoDate(line.service_date, "line date");
    const description =
      line.description.trim() === "" && descriptionPrefix ? descriptionPrefix : line.description;
    return {
      kind: line.kind,
      service_date: line.service_date ?? null,
      description,
      quantity_milli: line.quantity_milli,
      unit_price_cents: line.unit_price_cents,
      amount_cents: lineAmountCents(line.quantity_milli, line.unit_price_cents),
      taxable: line.taxable !== false,
    };
  });
}

interface Header {
  tax_rate_bp: number;
  discount_kind: "none" | "percent" | "amount";
  discount_value: number;
  hourly_rate_cents: number | null;
  period_start: string | null;
  period_end: string | null;
}

function validateHeader(fields: Header): void {
  if (!isInt(fields.tax_rate_bp) || fields.tax_rate_bp < 0 || fields.tax_rate_bp > 10000) {
    throw new ValidationError("tax_rate_bp must be an integer from 0 to 10000");
  }
  if (!["none", "percent", "amount"].includes(fields.discount_kind)) {
    throw new ValidationError("invalid discount kind");
  }
  if (!isInt(fields.discount_value) || fields.discount_value < 0) {
    throw new ValidationError("discount value must be a non-negative integer");
  }
  if (fields.discount_kind === "percent" && fields.discount_value > 10000) {
    throw new ValidationError("a percent discount cannot exceed 100%");
  }
  if (fields.hourly_rate_cents !== null && !isInt(fields.hourly_rate_cents)) {
    throw new ValidationError("hourly rate must be integer cents");
  }
  assertIsoDate(fields.period_start, "period start");
  assertIsoDate(fields.period_end, "period end");
  if (fields.period_start && fields.period_end && fields.period_start > fields.period_end) {
    throw new ValidationError("period start must not be after period end");
  }
}

function totalsFields(lines: StoredLine[], header: Header): EstimateFieldMap {
  return { ...computeTotals(lines, header) };
}

function checkCustomFields(fields: NewCustomField[]): void {
  for (const field of fields) {
    if (field.label.trim() === "")
      throw new ValidationError("custom field label must not be empty");
  }
}

// ---------------------------------------------------------------- numbering

/** Series sequence for `date`: restarts at 1 for a new year when the business resets yearly. */
function startingSeq(business: Business, date: string): number {
  const year = Number(date.slice(0, 4));
  return business.seq_reset_yearly && business.estimate_seq_year !== year
    ? 1
    : business.estimate_next_seq;
}

/** The number `createEstimate` would allocate for `issue_date = today` (ignores collisions). */
export function nextEstimateNumberPreview(business: Business, today: string): string {
  return formatInvoiceNumber(business.estimate_number_pattern, {
    date: today,
    seq: startingSeq(business, today),
    customerExternalId: null,
  });
}

async function allocateNumber(
  tx: Repositories,
  business: Business,
  customer: Customer,
  date: string,
): Promise<{ number: string; seq: number; year: number }> {
  const year = Number(date.slice(0, 4));
  let seq = startingSeq(business, date);
  for (;;) {
    const number = formatInvoiceNumber(business.estimate_number_pattern, {
      date,
      seq,
      customerExternalId: customer.external_id,
    });
    if (!(await tx.estimates.numberExists(business.id, number))) return { number, seq, year };
    seq += 1;
  }
}

// ---------------------------------------------------------------- drafts

export function createEstimate(repos: Repositories, input: NewEstimate): Promise<EstimateDetail> {
  return repos.withTransaction(async (tx) => {
    const business = await requireBusiness(tx, input.business_id);
    const customer = await requireCustomerOf(tx, input.customer_id, input.business_id);
    const header: Header = {
      tax_rate_bp: input.tax_rate_bp ?? business.default_tax_rate_bp,
      discount_kind: input.discount_kind ?? "none",
      discount_value: input.discount_value ?? 0,
      hourly_rate_cents:
        input.hourly_rate_cents === undefined
          ? customer.default_rate_cents
          : input.hourly_rate_cents,
      period_start: input.period_start ?? null,
      period_end: input.period_end ?? null,
    };
    validateHeader(header);
    if (typeof input.issue_date !== "string") throw new ValidationError("issue date is required");
    assertIsoDate(input.issue_date, "issue date");
    assertIsoDate(input.valid_until, "valid until");
    checkCustomFields(input.custom_fields ?? []);
    const lines = normalizeLines(input.lines ?? [], customer.line_prefix);
    const validUntil =
      input.valid_until === undefined || input.valid_until === null
        ? addDaysIso(input.issue_date, business.estimate_valid_days)
        : input.valid_until;

    const allocated = await allocateNumber(tx, business, customer, input.issue_date);
    const id = await tx.estimates.insertEstimate({
      business_id: input.business_id,
      customer_id: input.customer_id,
      number: allocated.number,
      status: "draft",
      issue_date: input.issue_date,
      valid_until: validUntil,
      ...header,
      notes: input.notes === undefined ? business.default_notes : input.notes,
      terms_text: input.terms_text ?? null,
      ...totalsFields(lines, header),
    });
    await tx.estimates.replaceLines(id, lines);
    if (input.custom_fields?.length)
      await tx.estimates.replaceCustomFields(id, input.custom_fields);
    await tx.estimates.raiseNextSeq(
      business.id,
      allocated.seq + 1,
      allocated.year,
      business.seq_reset_yearly,
    );
    return requireDetail(tx, id);
  });
}

export function updateEstimate(
  repos: Repositories,
  id: number,
  patch: EstimatePatch,
): Promise<EstimateDetail> {
  return repos.withTransaction(async (tx) => {
    const est = await requireRow(tx, id);
    if (est.status !== "draft") throw new ValidationError("only draft estimates can be edited");

    const customerId = patch.customer_id ?? est.customer_id;
    const customer = await requireCustomerOf(tx, customerId, est.business_id);
    const header: Header = {
      tax_rate_bp: patch.tax_rate_bp ?? est.tax_rate_bp,
      discount_kind: patch.discount_kind ?? est.discount_kind,
      discount_value: patch.discount_value ?? est.discount_value,
      hourly_rate_cents:
        patch.hourly_rate_cents === undefined ? est.hourly_rate_cents : patch.hourly_rate_cents,
      period_start: patch.period_start === undefined ? est.period_start : patch.period_start,
      period_end: patch.period_end === undefined ? est.period_end : patch.period_end,
    };
    validateHeader(header);
    if (patch.issue_date !== undefined && typeof patch.issue_date !== "string") {
      throw new ValidationError("issue date is required");
    }
    assertIsoDate(patch.issue_date, "issue date");
    assertIsoDate(patch.valid_until, "valid until");
    if (patch.custom_fields) checkCustomFields(patch.custom_fields);

    let lines: StoredLine[];
    if (patch.lines) {
      lines = normalizeLines(patch.lines, customer.line_prefix);
    } else {
      lines = (await tx.estimates.listLines(id)).map((line) => ({
        kind: line.kind,
        service_date: line.service_date,
        description: line.description,
        quantity_milli: line.quantity_milli,
        unit_price_cents: line.unit_price_cents,
        amount_cents: line.amount_cents,
        taxable: line.taxable,
      }));
    }

    await tx.estimates.updateEstimate(id, {
      customer_id: patch.customer_id,
      issue_date: patch.issue_date,
      valid_until: patch.valid_until,
      notes: patch.notes,
      terms_text: patch.terms_text,
      ...header,
      ...totalsFields(lines, header),
    });
    if (patch.lines) await tx.estimates.replaceLines(id, lines);
    if (patch.custom_fields) await tx.estimates.replaceCustomFields(id, patch.custom_fields);
    return requireDetail(tx, id);
  });
}

export async function deleteEstimate(repos: Repositories, id: number): Promise<void> {
  await repos.withTransaction(async (tx) => {
    const est = await requireRow(tx, id);
    if (est.status !== "draft") throw new ValidationError("only draft estimates can be deleted");
    await tx.estimates.deleteEstimate(id);
  });
}

// ---------------------------------------------------------------- lifecycle

export function markEstimateSent(
  repos: Repositories,
  id: number,
  sentAt: string,
): Promise<EstimateDetail> {
  return repos.withTransaction(async (tx) => {
    const est = await requireRow(tx, id);
    if (est.status !== "draft") {
      throw new ValidationError("only draft estimates can be marked sent");
    }
    const lines = await tx.estimates.listLines(id);
    if (lines.length === 0) throw new ValidationError("an estimate needs at least one line");
    if (est.total_cents <= 0) {
      throw new ValidationError("estimate total must be greater than zero");
    }
    await tx.estimates.updateEstimate(id, { status: "sent", sent_at: sentAt });
    return requireDetail(tx, id);
  });
}

export function acceptEstimate(
  repos: Repositories,
  id: number,
  date: string,
): Promise<EstimateDetail> {
  return repos.withTransaction(async (tx) => {
    const est = await requireRow(tx, id);
    if (est.status !== "sent") throw new ValidationError("only sent estimates can be accepted");
    assertIsoDate(date, "accepted date");
    await tx.estimates.updateEstimate(id, { status: "accepted", accepted_at: date });
    return requireDetail(tx, id);
  });
}

export function declineEstimate(
  repos: Repositories,
  id: number,
  date: string,
): Promise<EstimateDetail> {
  return repos.withTransaction(async (tx) => {
    const est = await requireRow(tx, id);
    if (est.status !== "sent") throw new ValidationError("only sent estimates can be declined");
    assertIsoDate(date, "declined date");
    await tx.estimates.updateEstimate(id, { status: "declined", declined_at: date });
    return requireDetail(tx, id);
  });
}

export function convertEstimateToInvoice(
  repos: Repositories,
  id: number,
  today: string,
): Promise<ConvertEstimateResult> {
  return repos.withTransaction(async (tx) => {
    const est = await requireDetail(tx, id);
    if (est.converted_invoice_id !== null) {
      throw new ValidationError("estimate is already converted to an invoice");
    }
    if (est.status === "draft") throw new ValidationError("send the estimate first");
    if (est.status === "declined") {
      throw new ValidationError("a declined estimate cannot be converted");
    }
    assertIsoDate(today, "today");
    const invoice = await createDraft(tx, {
      business_id: est.business_id,
      customer_id: est.customer_id,
      period_start: est.period_start,
      period_end: est.period_end,
      hourly_rate_cents: est.hourly_rate_cents,
      tax_rate_bp: est.tax_rate_bp,
      discount_kind: est.discount_kind,
      discount_value: est.discount_value,
      notes: est.notes,
      terms_text: est.terms_text ?? undefined,
      lines: est.lines.map((line) => ({
        kind: line.kind,
        service_date: line.service_date,
        description: line.description,
        quantity_milli: line.quantity_milli,
        unit_price_cents: line.unit_price_cents,
        taxable: line.taxable,
      })),
      custom_fields: est.custom_fields.map((field) => ({
        label: field.label,
        value: field.value,
        sort_order: field.sort_order,
        print_on_invoice: field.print_on_invoice,
      })),
    });
    await tx.estimates.updateEstimate(id, {
      converted_invoice_id: invoice.id,
      ...(est.status === "sent" ? { status: "accepted", accepted_at: today } : {}),
    });
    return { estimate: await requireDetail(tx, id), invoice };
  });
}

// ---------------------------------------------------------------- queries

/** Estimates of one business: drafts first, then newest issue date first. */
export async function listEstimates(
  repos: Repositories,
  filter: EstimateFilter,
  today: string,
): Promise<EstimateWithStatus[]> {
  const rows = await repos.estimates.listEstimateRows(filter);
  const statuses = filter.statuses?.length ? new Set(filter.statuses) : null;
  return rows
    .map((row) => withStatus(row, today))
    .filter((row) => statuses === null || statuses.has(row.display_status));
}

export function getEstimateDetail(
  repos: Repositories,
  id: number,
  today: string,
): Promise<EstimateDetail | null> {
  return loadDetail(repos, id, today);
}

function splitLines(text: string | null): string[] {
  return (text ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

export async function buildEstimateRenderSpec(
  repos: Repositories,
  id: number,
): Promise<InvoiceRenderSpec> {
  const detail = await requireDetail(repos, id);
  const business = await requireBusiness(repos, detail.business_id);
  const customer = await requireCustomerOf(repos, detail.customer_id, detail.business_id);
  const [businessFields, customerFields] = await Promise.all([
    repos.businesses.listCustomFields({ business_id: business.id }),
    repos.businesses.listCustomFields({ customer_id: customer.id }),
  ]);
  const customFields = [...businessFields, ...customerFields, ...detail.custom_fields]
    .filter((field) => field.print_on_invoice)
    .map((field) => ({ label: field.label, value: field.value }));

  let discountLabel: string | null = null;
  if (detail.discount_cents > 0 || detail.discount_value > 0) {
    if (detail.discount_kind === "percent") {
      discountLabel = `Discount (${formatBpAsPercent(detail.discount_value)})`;
    } else if (detail.discount_kind === "amount") {
      discountLabel = "Discount";
    }
  }

  return {
    title: "Estimate",
    currency: business.currency,
    business: {
      name: business.name,
      addressLines: splitLines(business.address),
      email: business.email,
      phone: business.phone,
      website: business.website,
      taxId: business.tax_id,
      slogan: business.slogan,
      logoPngBase64: business.logo_png_base64,
    },
    number: detail.number,
    issueDate: detail.issue_date,
    dueDate: detail.valid_until,
    customer: {
      name: customer.name,
      company: customer.company,
      addressLines: splitLines(customer.address),
      emails: (customer.billing_emails ?? "")
        .split(/[,;\n]/)
        .map((email) => email.trim())
        .filter((email) => email !== ""),
      phone: customer.phone,
      externalId: customer.external_id,
    },
    periodStart: detail.period_start,
    periodEnd: detail.period_end,
    hourlyRateCents: detail.hourly_rate_cents,
    lines: detail.lines.map((line) => ({
      kind: line.kind,
      date: line.service_date,
      description: line.description,
      quantityMilli: line.quantity_milli,
      unitPriceCents: line.unit_price_cents,
      amountCents: line.amount_cents,
    })),
    customFields,
    subtotalCents: detail.subtotal_cents,
    discountCents: detail.discount_cents,
    discountLabel,
    taxRateBp: detail.tax_rate_bp,
    taxCents: detail.tax_cents,
    totalCents: detail.total_cents,
    paidCents: 0,
    balanceCents: detail.total_cents,
    paymentInstructions: business.payment_instructions,
    remitTo: business.remit_to,
    notes: detail.notes,
    termsText: detail.terms_text,
    thankYouMessage: business.thank_you_message,
  };
}

// ---------------------------------------------------------------- documents

export async function recordEstimateDocument(
  repos: Repositories,
  estimateId: number,
  doc: NewEstimateDocument,
): Promise<void> {
  await requireRow(repos, estimateId);
  await repos.estimates.insertDocument(estimateId, doc);
}
