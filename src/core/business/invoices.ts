/** Invoice lifecycle, listing and render-spec building. */
import type {
  Business,
  Customer,
  DonateInvoiceInput,
  ImportedInvoiceInput,
  Invoice,
  InvoiceDetail,
  InvoiceDraftPatch,
  InvoiceFilter,
  InvoiceLine,
  InvoiceRenderSpec,
  InvoiceWithBalance,
  LineKind,
  NewCustomField,
  NewInvoiceDocument,
  NewInvoiceDraft,
  NewInvoiceLine,
  StoredCreditReason,
} from "./business-types";
import { formatBpAsPercent } from "./business-parse";
import {
  effectiveTermsDays,
  raiseCustomerNextSeq,
  raiseNextSeq,
  saveCustomFields,
} from "./businesses";
import { ValidationError } from "../errors";
import type { Repositories } from "../index";
import { renderSpecLines } from "./invoice-days";
import { formatInvoiceNumber } from "./invoice-numbering";
import {
  addDaysIso,
  computeTotals,
  deriveDisplayStatus,
  diffDaysIso,
  expandHourlyLines,
  lineAmountCents,
} from "./invoice-math";
import type {
  InvoiceFieldMap,
  InvoicePaymentWithDeposit,
  InvoiceRow,
  StoredLine,
} from "./repositories/invoices";
import { lateFeeNotice, lateFeeRuleFor } from "./invoice-late-fee";
import { localToday } from "../local-date";

export type { InvoicePaymentWithDeposit } from "./repositories/invoices";

const LINE_KINDS: readonly LineKind[] = ["hourly", "item", "expense"];
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

function assertIsoDate(value: string | null | undefined, label: string): void {
  if (value === null || value === undefined) return;
  if (!ISO_DATE_RE.test(value)) throw new ValidationError(`${label} must be a YYYY-MM-DD date`);
  addDaysIso(value, 0); // rejects impossible calendar dates
}

// ---------------------------------------------------------------- loading

function withBalance(row: InvoiceRow, today: string): InvoiceWithBalance {
  if (row.kind === "credit_note") {
    return {
      ...row,
      paid_cents: 0,
      credited_cents: 0,
      donated_cents: 0,
      balance_cents: 0,
      display_status: row.status === "void" ? "void" : "sent",
    };
  }
  return {
    ...row,
    balance_cents: row.total_cents - row.paid_cents - row.credited_cents,
    display_status: deriveDisplayStatus(row, today),
  };
}

async function requireRow(repos: Repositories, id: number): Promise<InvoiceRow> {
  const row = await repos.invoices.getInvoiceRow(id);
  if (!row) throw new ValidationError(`invoice ${id} does not exist`);
  return row;
}

async function loadDetail(repos: Repositories, id: number): Promise<InvoiceDetail | null> {
  const row = await repos.invoices.getInvoiceRow(id);
  if (!row) return null;
  const [lines, customFields, payments, documents, creditNotes] = await Promise.all([
    repos.invoices.listLines(id),
    repos.businesses.listCustomFields({ invoice_id: id }),
    repos.invoices.listPayments(id),
    repos.invoices.listDocuments(id),
    repos.invoices.listCreditNotes(id),
  ]);
  return {
    ...withBalance(row, localToday()),
    lines,
    custom_fields: customFields,
    payments,
    documents,
    credit_notes: creditNotes,
  };
}

async function requireDetail(repos: Repositories, id: number): Promise<InvoiceDetail> {
  const detail = await loadDetail(repos, id);
  if (!detail) throw new ValidationError(`invoice ${id} does not exist`);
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

function validateHeader(fields: {
  tax_rate_bp: number;
  discount_kind: string;
  discount_value: number;
  hourly_rate_cents: number | null;
  period_start: string | null;
  period_end: string | null;
}): void {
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

function totalsFields(
  lines: StoredLine[],
  opts: { tax_rate_bp: number; discount_kind: Invoice["discount_kind"]; discount_value: number },
): InvoiceFieldMap {
  return { ...computeTotals(lines, opts) };
}

function checkCustomFields(fields: NewCustomField[]): void {
  for (const field of fields) {
    if (field.label.trim() === "")
      throw new ValidationError("custom field label must not be empty");
  }
}

// ---------------------------------------------------------------- drafts

export function createDraft(repos: Repositories, input: NewInvoiceDraft): Promise<InvoiceDetail> {
  return repos.withTransaction(async (tx) => {
    const business = await requireBusiness(tx, input.business_id);
    const customer = await requireCustomerOf(tx, input.customer_id, input.business_id);
    const source = input.source ?? "app";
    if (source !== "app" && source !== "manual_backfill") {
      throw new ValidationError("invalid draft source");
    }
    const number = input.number?.trim() || null;
    if (number !== null) {
      if (source !== "manual_backfill") {
        throw new ValidationError("only manual backfill drafts may carry a number");
      }
      if (await tx.invoices.numberExists(input.business_id, number)) {
        throw new ValidationError(`invoice number ${number} is already used`);
      }
    }
    const header = {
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
    assertIsoDate(input.issue_date, "issue date");
    assertIsoDate(input.due_date, "due date");
    checkCustomFields(input.custom_fields ?? []);
    const lines = normalizeLines(input.lines ?? [], customer.line_prefix);
    const id = await tx.invoices.insertInvoice({
      business_id: input.business_id,
      customer_id: input.customer_id,
      kind: "invoice",
      number,
      status: "draft",
      issue_date: input.issue_date ?? null,
      due_date: input.due_date ?? null,
      ...header,
      notes: input.notes === undefined ? business.default_notes : input.notes,
      terms_text:
        input.terms_text === undefined
          ? `Payment due within ${effectiveTermsDays(customer, business)} days.`
          : input.terms_text,
      source,
      ...totalsFields(lines, header),
    });
    await tx.invoices.replaceLines(id, lines);
    if (input.custom_fields?.length) {
      await saveCustomFields(tx, { invoice_id: id }, input.custom_fields);
    }
    return requireDetail(tx, id);
  });
}

export function updateDraft(
  repos: Repositories,
  id: number,
  patch: InvoiceDraftPatch,
): Promise<InvoiceDetail> {
  return repos.withTransaction(async (tx) => {
    const inv = await requireRow(tx, id);
    if (inv.status === "void") throw new ValidationError("a void invoice cannot be edited");
    if (inv.status !== "draft") {
      const others = Object.entries(patch).some(
        ([key, value]) => key !== "notes" && value !== undefined,
      );
      if (others) throw new ValidationError("only notes can be edited on an issued invoice");
      if (patch.notes !== undefined) await tx.invoices.updateInvoice(id, { notes: patch.notes });
      return requireDetail(tx, id);
    }

    if (patch.customer_id !== undefined) {
      await requireCustomerOf(tx, patch.customer_id, inv.business_id);
    }
    const header = {
      tax_rate_bp: patch.tax_rate_bp ?? inv.tax_rate_bp,
      discount_kind: patch.discount_kind ?? inv.discount_kind,
      discount_value: patch.discount_value ?? inv.discount_value,
      hourly_rate_cents:
        patch.hourly_rate_cents === undefined ? inv.hourly_rate_cents : patch.hourly_rate_cents,
      period_start: patch.period_start === undefined ? inv.period_start : patch.period_start,
      period_end: patch.period_end === undefined ? inv.period_end : patch.period_end,
    };
    validateHeader(header);
    assertIsoDate(patch.issue_date, "issue date");
    assertIsoDate(patch.due_date, "due date");
    if (patch.custom_fields) checkCustomFields(patch.custom_fields);

    let lines: StoredLine[];
    if (patch.lines) {
      const customerId = patch.customer_id ?? inv.customer_id;
      const customer = await requireCustomerOf(tx, customerId, inv.business_id);
      lines = normalizeLines(patch.lines, customer.line_prefix);
    } else {
      lines = (await tx.invoices.listLines(id)).map((line) => ({
        kind: line.kind,
        service_date: line.service_date,
        description: line.description,
        quantity_milli: line.quantity_milli,
        unit_price_cents: line.unit_price_cents,
        amount_cents: line.amount_cents,
        taxable: line.taxable,
      }));
    }

    await tx.invoices.updateInvoice(id, {
      customer_id: patch.customer_id,
      issue_date: patch.issue_date,
      due_date: patch.due_date,
      notes: patch.notes,
      terms_text: patch.terms_text,
      ...header,
      ...totalsFields(lines, header),
    });
    if (patch.lines) await tx.invoices.replaceLines(id, lines);
    if (patch.custom_fields) await saveCustomFields(tx, { invoice_id: id }, patch.custom_fields);
    return requireDetail(tx, id);
  });
}

export async function deleteDraft(repos: Repositories, id: number): Promise<void> {
  await repos.withTransaction(async (tx) => {
    const inv = await requireRow(tx, id);
    if (inv.status !== "draft" || inv.number !== null) {
      throw new ValidationError("only unnumbered drafts can be deleted");
    }
    await tx.invoices.deleteInvoice(id);
  });
}

const DELETE_BLOCKERS = {
  payments: "invoice has payments: delete its payments first",
  credits: "invoice has credit notes: delete them first",
  recurring: "invoice is the source of a recurring schedule: delete the schedule first",
  creditStatus: "only draft or void credit notes can be deleted",
} as const;

/** Pure: whether `deleteInvoice` would accept the invoice (same blocker messages). */
export function canDeleteInvoice(
  detail: InvoiceDetail,
  hasRecurringSource: boolean,
): { ok: true } | { ok: false; reason: string } {
  if (detail.paid_cents > 0 || detail.payments.length > 0) {
    return { ok: false, reason: DELETE_BLOCKERS.payments };
  }
  if (detail.credit_notes.length > 0) return { ok: false, reason: DELETE_BLOCKERS.credits };
  if (hasRecurringSource) return { ok: false, reason: DELETE_BLOCKERS.recurring };
  if (detail.kind === "credit_note" && detail.status !== "draft" && detail.status !== "void") {
    return { ok: false, reason: DELETE_BLOCKERS.creditStatus };
  }
  return { ok: true };
}

export async function hasRecurringSource(repos: Repositories, invoiceId: number): Promise<boolean> {
  return repos.invoices.hasRecurringSource(invoiceId);
}

/**
 * Deletes an invoice (any status) when nothing depends on it. Returns the archived document
 * paths no other invoice or estimate document still uses, for the caller to remove from disk.
 * The number counter is not rolled back (gaps are kept).
 */
export function deleteInvoice(
  repos: Repositories,
  id: number,
): Promise<{ deletedDocumentPaths: string[] }> {
  return repos.withTransaction(async (tx) => {
    const inv = await requireRow(tx, id);
    if ((await tx.invoices.countPayments(id)) > 0) {
      throw new ValidationError(DELETE_BLOCKERS.payments);
    }
    if ((await tx.invoices.countCreditNotes(id)) > 0) {
      throw new ValidationError(DELETE_BLOCKERS.credits);
    }
    if (await tx.invoices.hasRecurringSource(id)) {
      throw new ValidationError(DELETE_BLOCKERS.recurring);
    }
    if (inv.kind === "credit_note" && inv.status !== "draft" && inv.status !== "void") {
      throw new ValidationError(DELETE_BLOCKERS.creditStatus);
    }
    const paths = new Set((await tx.invoices.listDocuments(id)).map((doc) => doc.archived_path));
    const deletedDocumentPaths: string[] = [];
    for (const path of paths) {
      if (!(await tx.invoices.isDocumentPathShared(path, id))) deletedDocumentPaths.push(path);
    }
    await tx.invoices.deleteInvoice(id);
    return { deletedDocumentPaths };
  });
}

// ---------------------------------------------------------------- numbering

/** Next free number for the series; the sequence used is returned for the counter update. */
async function allocateNumber(
  tx: Repositories,
  business: Business,
  customer: Customer,
  kind: "invoice" | "credit_note",
  date: string,
): Promise<{ number: string; seq: number; year: number }> {
  const credit = kind === "credit_note";
  const pattern = credit ? business.credit_number_pattern : business.number_pattern;
  const perCustomer = !credit && business.seq_scope === "customer";
  let storedSeq = credit ? business.credit_next_seq : business.next_seq;
  let storedYear = credit ? business.credit_seq_year : business.seq_year;
  if (perCustomer) {
    storedSeq = customer.next_seq;
    storedYear = customer.seq_year;
  }
  const year = Number(date.slice(0, 4));
  let seq = business.seq_reset_yearly && storedYear !== year ? 1 : storedSeq;
  for (;;) {
    const number = formatInvoiceNumber(pattern, {
      date,
      seq,
      customerExternalId: customer.external_id,
    });
    if (!(await tx.invoices.numberExists(business.id, number))) return { number, seq, year };
    seq += 1;
  }
}

// ---------------------------------------------------------------- lifecycle

export function issueInvoice(
  repos: Repositories,
  id: number,
  opts?: { issueDate?: string; numberOverride?: string },
): Promise<InvoiceDetail> {
  return repos.withTransaction(async (tx) => {
    const inv = await requireRow(tx, id);
    if (inv.status !== "draft") throw new ValidationError("invoice is already issued");
    const lines = await tx.invoices.listLines(id);
    if (lines.length === 0) throw new ValidationError("an invoice needs at least one line");
    if (inv.total_cents <= 0) throw new ValidationError("invoice total must be greater than zero");

    const issueDate = opts?.issueDate ?? inv.issue_date ?? localToday();
    assertIsoDate(issueDate, "issue date");
    const business = await requireBusiness(tx, inv.business_id);
    const customer = await requireCustomerOf(tx, inv.customer_id, inv.business_id);
    const dueDate = addDaysIso(issueDate, effectiveTermsDays(customer, business));

    const override = opts?.numberOverride?.trim() || inv.number;
    let number: string;
    if (override) {
      if (await tx.invoices.numberExists(inv.business_id, override, id)) {
        throw new ValidationError(`invoice number ${override} is already used`);
      }
      number = override;
    } else {
      const allocated = await allocateNumber(tx, business, customer, "invoice", issueDate);
      number = allocated.number;
      if (business.seq_scope === "customer") {
        await raiseCustomerNextSeq(tx, customer.id, allocated.seq + 1, allocated.year);
      } else {
        await raiseNextSeq(tx, business.id, allocated.seq + 1, allocated.year, "invoice");
      }
    }

    await tx.invoices.updateInvoice(id, {
      number,
      status: "sent",
      issue_date: issueDate,
      due_date: dueDate,
      sent_at: null,
    });
    return requireDetail(tx, id);
  });
}

export function markSent(repos: Repositories, id: number): Promise<InvoiceDetail> {
  return repos.withTransaction(async (tx) => {
    const inv = await requireRow(tx, id);
    if (inv.status !== "sent") throw new ValidationError("only issued invoices can be marked sent");
    await tx.invoices.updateInvoice(id, { sent_at: new Date().toISOString() });
    return requireDetail(tx, id);
  });
}

export function voidInvoice(
  repos: Repositories,
  id: number,
  reason: string,
): Promise<InvoiceDetail> {
  return repos.withTransaction(async (tx) => {
    const inv = await requireRow(tx, id);
    if (inv.status === "void") throw new ValidationError("invoice is already void");
    if (inv.status !== "sent") {
      throw new ValidationError("only issued invoices can be voided; delete the draft instead");
    }
    if (reason.trim() === "") throw new ValidationError("a void reason is required");
    if ((await tx.invoices.countPayments(id)) > 0) {
      throw new ValidationError("invoice has linked payments: delete its payments first");
    }
    await tx.invoices.updateInvoice(id, {
      status: "void",
      voided_at: new Date().toISOString(),
      void_reason: reason.trim(),
    });
    // A schedule cannot keep copying a void invoice: pause it and record why.
    const schedule = await tx.recurringSchedules.getActiveForSource(id);
    if (schedule) {
      await tx.recurringSchedules.update(schedule.id, {
        active: false,
        paused_reason: "source_voided",
      });
    }
    return requireDetail(tx, id);
  });
}

/**
 * Shared body of every credit note: validates the target invoice, the description, the amount
 * (`amountOf(balance)`, integer cents, > 0 and at most the balance) and `issueDate`, then inserts
 * the credit note dated `issueDate` with a number from the business credit series of that date.
 * Runs on the caller's `tx`; returns the new credit note's id.
 */
async function insertCreditNote(
  tx: Repositories,
  invoiceId: number,
  reason: StoredCreditReason,
  amountOf: (balance: number) => number,
  description: string,
  issueDate: string,
): Promise<number> {
  const target = await requireRow(tx, invoiceId);
  if (target.kind !== "invoice") throw new ValidationError("a credit note cannot be credited");
  if (target.status !== "sent") {
    throw new ValidationError("only issued invoices can be credited");
  }
  if (description.trim() === "") throw new ValidationError("a description is required");
  const balance = target.total_cents - target.paid_cents - target.credited_cents;
  const amount = amountOf(balance);
  if (!isInt(amount) || amount <= 0) throw new ValidationError("amount must be greater than zero");
  if (amount > balance) throw new ValidationError("amount exceeds the invoice balance");
  if (typeof issueDate !== "string")
    throw new ValidationError("issue date must be a YYYY-MM-DD date");
  assertIsoDate(issueDate, "issue date");

  const business = await requireBusiness(tx, target.business_id);
  const customer = await requireCustomerOf(tx, target.customer_id, target.business_id);
  const allocated = await allocateNumber(tx, business, customer, "credit_note", issueDate);
  const id = await tx.invoices.insertInvoice({
    business_id: target.business_id,
    customer_id: target.customer_id,
    kind: "credit_note",
    number: allocated.number,
    status: "sent",
    issue_date: issueDate,
    credits_invoice_id: invoiceId,
    credit_reason: reason,
    source: "app",
    tax_rate_bp: 0,
    discount_kind: "none",
    discount_value: 0,
    subtotal_cents: amount,
    discount_cents: 0,
    tax_cents: 0,
    total_cents: amount,
  });
  await tx.invoices.replaceLines(id, [
    {
      kind: "item",
      service_date: null,
      description: description.trim(),
      quantity_milli: 1000,
      unit_price_cents: amount,
      amount_cents: amount,
      taxable: false,
    },
  ]);
  await raiseNextSeq(tx, business.id, allocated.seq + 1, allocated.year, "credit_note");
  return id;
}

/** Issues a credit note dated today in its own transaction; returns its detail. */
function issueCreditNote(
  repos: Repositories,
  invoiceId: number,
  reason: StoredCreditReason,
  amountOf: (balance: number) => number,
  description: string,
): Promise<InvoiceDetail> {
  return repos.withTransaction(async (tx) => {
    const id = await insertCreditNote(tx, invoiceId, reason, amountOf, description, localToday());
    return requireDetail(tx, id);
  });
}

/** Returns the new credit note's detail. */
export function createCreditNote(
  repos: Repositories,
  invoiceId: number,
  input: { amount_cents: number; description: string },
): Promise<InvoiceDetail> {
  return issueCreditNote(repos, invoiceId, "credit", () => input.amount_cents, input.description);
}

/** Credits the full remaining balance; returns the new credit note's detail. */
export function writeOffInvoice(
  repos: Repositories,
  invoiceId: number,
  reason: string,
): Promise<InvoiceDetail> {
  return issueCreditNote(repos, invoiceId, "write_off", (balance) => balance, reason);
}

/**
 * Issues a `write_off` credit note of exactly `amountCents` (integer cents, at most the invoice
 * balance) on `invoiceId`, dated `issueDate` (YYYY-MM-DD) and described `description`; returns the
 * new credit note's id. Must run inside the caller's `withTransaction` (`tx` is its repositories).
 * The number comes from the business credit series of `issueDate`'s year.
 */
export function issueWriteOffInTransaction(
  tx: Repositories,
  invoiceId: number,
  amountCents: number,
  description: string,
  issueDate: string,
): Promise<number> {
  return insertCreditNote(tx, invoiceId, "write_off", () => amountCents, description, issueDate);
}

/**
 * Donates `amount_cents` (1 up to the balance) of an issued invoice: one transaction issues a
 * credit note through the shared credit-note path (stored reason `'credit'`, numbered from the
 * credit series of its date) and records it in `invoice_donations` with its giver. Nothing posts
 * to the ledger. Description defaults to "Donated services", the date to the local today.
 * Returns the new credit note's detail (its `credit_reason` reads `"donation"`).
 */
export function donateInvoice(
  repos: Repositories,
  invoiceId: number,
  input: DonateInvoiceInput,
): Promise<InvoiceDetail> {
  return repos.withTransaction(async (tx) => {
    const giverBusinessId = input.giver_business_id ?? null;
    if (input.giver === "business") {
      if (giverBusinessId === null) {
        throw new ValidationError("a business donation needs the giving business");
      }
      if (!isInt(giverBusinessId)) throw new ValidationError("giving business id is invalid");
      await requireBusiness(tx, giverBusinessId);
    } else if (input.giver === "personal") {
      if (giverBusinessId !== null) {
        throw new ValidationError("a personal donation cannot name a giving business");
      }
    } else {
      throw new ValidationError("giver must be personal or business");
    }
    const id = await insertCreditNote(
      tx,
      invoiceId,
      "credit",
      () => input.amount_cents,
      input.description ?? "Donated services",
      input.issue_date ?? localToday(),
    );
    await tx.donations.insertDonation(id, input.giver, giverBusinessId);
    return requireDetail(tx, id);
  });
}

// ---------------------------------------------------------------- duplicate

/** `shiftPeriod` defaults to true. */
export function duplicateInvoice(
  repos: Repositories,
  id: number,
  opts?: { shiftPeriod?: boolean },
): Promise<InvoiceDetail> {
  const shiftPeriod = opts?.shiftPeriod ?? true;
  return repos.withTransaction(async (tx) => {
    const src = await requireDetail(tx, id);
    if (src.kind !== "invoice") throw new ValidationError("a credit note cannot be duplicated");

    let periodStart = src.period_start;
    let periodEnd = src.period_end;
    let lines: NewInvoiceLine[] = src.lines.map(toNewLine);
    if (shiftPeriod && periodStart && periodEnd) {
      const shift = diffDaysIso(periodStart, periodEnd) + 1;
      lines = shiftLines(src, shift);
      periodStart = addDaysIso(periodStart, shift);
      periodEnd = addDaysIso(periodEnd, shift);
    }
    return createDraft(tx, {
      business_id: src.business_id,
      customer_id: src.customer_id,
      period_start: periodStart,
      period_end: periodEnd,
      hourly_rate_cents: src.hourly_rate_cents,
      tax_rate_bp: src.tax_rate_bp,
      discount_kind: src.discount_kind,
      discount_value: src.discount_value,
      notes: src.notes,
      terms_text: src.terms_text,
      lines,
      custom_fields: src.custom_fields.map((field) => ({
        label: field.label,
        value: field.value,
        sort_order: field.sort_order,
        print_on_invoice: field.print_on_invoice,
      })),
    });
  });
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
 * Moves the lines forward by `shift` days. In-period dated hourly lines are re-expanded per
 * day, one expansion per distinct (description, unit price, taxable) group; every other line
 * (including out-of-period or undated hourly lines) is copied with its date shifted.
 */
function shiftLines(src: InvoiceDetail, shift: number): NewInvoiceLine[] {
  const start = src.period_start as string;
  const end = src.period_end as string;
  const newStart = addDaysIso(start, shift);
  const newEnd = addDaysIso(end, shift);
  const inPeriodHourly = (line: InvoiceLine): boolean =>
    line.kind === "hourly" &&
    line.service_date !== null &&
    line.service_date >= start &&
    line.service_date <= end;
  const groupKey = (line: InvoiceLine): string =>
    JSON.stringify([line.description, line.unit_price_cents, line.taxable]);

  const groups = new Map<string, { first: InvoiceLine; hours: Record<string, number> }>();
  for (const line of src.lines.filter(inPeriodHourly)) {
    const key = groupKey(line);
    const group = groups.get(key) ?? { first: line, hours: {} };
    const date = addDaysIso(line.service_date as string, shift);
    group.hours[date] = (group.hours[date] ?? 0) + line.quantity_milli;
    groups.set(key, group);
  }

  const result: NewInvoiceLine[] = [];
  const expanded = new Set<string>();
  for (const line of src.lines) {
    if (inPeriodHourly(line)) {
      const key = groupKey(line);
      if (expanded.has(key)) continue;
      expanded.add(key);
      const { first, hours } = groups.get(key) as {
        first: InvoiceLine;
        hours: Record<string, number>;
      };
      result.push(
        ...expandHourlyLines(
          newStart,
          newEnd,
          first.unit_price_cents,
          hours,
          first.description,
        ).map((day) => ({ ...day, taxable: first.taxable })),
      );
    } else {
      result.push({
        ...toNewLine(line),
        service_date: line.service_date ? addDaysIso(line.service_date, shift) : null,
      });
    }
  }
  return result;
}

// ---------------------------------------------------------------- queries

/** Invoices and credit notes of one business, newest first. */
export async function listInvoices(
  repos: Repositories,
  filter: InvoiceFilter,
): Promise<InvoiceWithBalance[]> {
  const today = localToday();
  const rows = await repos.invoices.listInvoiceRows(filter);
  const statuses = filter.statuses?.length ? new Set(filter.statuses) : null;
  return rows
    .map((row) => withBalance(row, today))
    .filter((row) => statuses === null || statuses.has(row.display_status));
}

/** Payments of an invoice with their linked deposit date and account (null when unlinked). */
export function listInvoicePaymentsWithDeposits(
  repos: Repositories,
  invoiceId: number,
): Promise<InvoicePaymentWithDeposit[]> {
  return repos.invoices.listPayments(invoiceId);
}

export function getInvoiceDetail(repos: Repositories, id: number): Promise<InvoiceDetail | null> {
  return loadDetail(repos, id);
}

function splitLines(text: string | null): string[] {
  return (text ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

export async function buildRenderSpec(repos: Repositories, id: number): Promise<InvoiceRenderSpec> {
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
  // Open invoices (not late fee invoices themselves) state the fee that follows the due date.
  if (
    detail.kind === "invoice" &&
    detail.status !== "void" &&
    detail.late_fee_for_invoice_id === null
  ) {
    const notice = lateFeeNotice(
      lateFeeRuleFor(business, customer),
      detail.due_date,
      detail.balance_cents,
      business.currency,
    );
    if (notice !== null) customFields.push({ label: "Late fee", value: notice.text });
  }

  let discountLabel: string | null = null;
  if (detail.discount_cents > 0 || detail.discount_value > 0) {
    if (detail.discount_kind === "percent") {
      discountLabel = `Discount (${formatBpAsPercent(detail.discount_value)})`;
    } else if (detail.discount_kind === "amount") {
      discountLabel = "Discount";
    }
  }

  let status: InvoiceRenderSpec["status"] = null;
  if (detail.status === "void") status = "void";
  else if (detail.status === "draft") status = "draft";
  else if (
    detail.kind === "invoice" &&
    detail.status === "sent" &&
    detail.total_cents > 0 &&
    detail.balance_cents === 0
  ) {
    status = "paid";
  }

  const specLines = renderSpecLines(detail.lines, detail.period_start, detail.period_end);
  return {
    title: detail.kind === "credit_note" ? "Credit Note" : "Invoice",
    status,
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
    dueDate: detail.due_date,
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
    lines: specLines.lines,
    totalQuantityMilli: specLines.totalQuantityMilli,
    customFields,
    subtotalCents: detail.subtotal_cents,
    discountCents: detail.discount_cents,
    discountLabel,
    taxRateBp: detail.tax_rate_bp,
    taxCents: detail.tax_cents,
    totalCents: detail.total_cents,
    paidCents: detail.paid_cents,
    ...(detail.donated_cents > 0 ? { donatedCents: detail.donated_cents } : {}),
    balanceCents: detail.balance_cents,
    paymentInstructions: business.payment_instructions,
    remitTo: business.remit_to,
    notes: detail.notes,
    termsText: detail.terms_text,
    thankYouMessage: business.thank_you_message,
  };
}

// ---------------------------------------------------------------- documents and imports

export async function recordInvoiceDocument(
  repos: Repositories,
  invoiceId: number,
  doc: NewInvoiceDocument,
): Promise<void> {
  await requireRow(repos, invoiceId);
  await repos.invoices.insertDocument(invoiceId, doc);
}

export function insertImportedInvoice(
  repos: Repositories,
  input: ImportedInvoiceInput,
): Promise<number> {
  return repos.withTransaction(async (tx) => {
    await requireBusiness(tx, input.business_id);
    await requireCustomerOf(tx, input.customer_id, input.business_id);
    if (!isInt(input.amount_cents) || input.amount_cents <= 0) {
      throw new ValidationError("imported amount must be a positive integer number of cents");
    }
    assertIsoDate(input.issue_date, "issue date");
    assertIsoDate(input.due_date, "due date");
    if (await tx.invoices.numberExists(input.business_id, input.number)) {
      throw new ValidationError(`invoice number ${input.number} is already used`);
    }
    const id = await tx.invoices.insertInvoice({
      business_id: input.business_id,
      customer_id: input.customer_id,
      kind: "invoice",
      number: input.number,
      status: "sent",
      issue_date: input.issue_date,
      due_date: input.due_date,
      tax_rate_bp: 0,
      discount_kind: "none",
      discount_value: 0,
      subtotal_cents: input.amount_cents,
      discount_cents: 0,
      tax_cents: 0,
      total_cents: input.amount_cents,
      source: "tracker_import",
      source_ref: input.source_ref,
      sent_at: input.sent_at,
    });
    await tx.invoices.replaceLines(id, [
      {
        kind: "item",
        service_date: null,
        description: input.line_description,
        quantity_milli: 1000,
        unit_price_cents: input.amount_cents,
        amount_cents: input.amount_cents,
        taxable: false,
      },
    ]);
    return id;
  });
}

export async function findExistingNumbers(
  repos: Repositories,
  businessId: number,
  numbers: string[],
): Promise<Set<string>> {
  return new Set(await repos.invoices.findExistingNumbers(businessId, numbers));
}
