/** Collections: late fees, reminders and email drafts. */
import type {
  CustomerReminderEmail,
  EmailDraft,
  EmailPlaceholderValues,
  InvoiceDetail,
  InvoiceReminder,
  InvoiceWithBalance,
  LateFeeSuggestion,
} from "./business-types";
import { getBusiness, getCustomer, listCustomers } from "./businesses";
import {
  buildMailto,
  customPlaceholderValues,
  DEFAULT_EMAIL_TEMPLATES,
  fillTemplate,
  parseEmailList,
  resolveEmailTemplate,
  type PlaceholderField,
} from "./email";
import { ValidationError } from "../errors";
import { joinNatural } from "../ledger";
import type { Repositories } from "../index";
import { addDaysIso } from "./invoice-math";
import {
  lateFeeCentsFor as lateFeeAmountCents,
  lateFeeRuleFor as effectiveLateFeeRule,
} from "./invoice-late-fee";
import { createDraft, getInvoiceDetail, issueInvoice, listInvoices } from "./invoices";
import { customerBalances, daysPastDue, isOpenInvoice } from "./receivables";

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function assertIsoDate(value: string, label: string): void {
  if (typeof value !== "string" || !ISO_DATE_RE.test(value)) {
    throw new ValidationError(`${label} must be a YYYY-MM-DD date`);
  }
  addDaysIso(value, 0); // rejects impossible calendar dates
}

/** `$1,234.56`, `-$5.00`, `EUR 1,234.56` — integer arithmetic only (mirrors the Rust renderer). */
function formatMoney(cents: number, currency: string): string {
  const abs = Math.abs(cents);
  const whole = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const prefix =
    currency === "" || currency.toUpperCase() === "USD" ? "$" : `${currency.toUpperCase()} `;
  return `${cents < 0 ? "-" : ""}${prefix}${whole}.${String(abs % 100).padStart(2, "0")}`;
}

function plural(n: number, unit: string): string {
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

/** The invoice rows that can be a late fee of another invoice. */
interface LateFeeCandidate {
  id: number;
  number: string | null;
  status: string;
  late_fee_for_invoice_id: number | null;
}

/** The live (non-void) late-fee invoice charged on `parentId`, if any. One rule for core and UI. */
export function activeLateFeeOf<T extends LateFeeCandidate>(
  invoices: readonly T[],
  parentId: number,
): T | null {
  return (
    invoices.find((i) => i.late_fee_for_invoice_id === parentId && i.status !== "void") ?? null
  );
}

/** True when a non-void late-fee invoice already exists for `parentId` in `invoices`. */
export function hasActiveLateFee(invoices: readonly LateFeeCandidate[], parentId: number): boolean {
  return activeLateFeeOf(invoices, parentId) !== null;
}

/** Default subject of the customer reminder: one invoice or several, read naturally. */
function customerReminderSubject(overdue: { number: string | null; days_overdue: number }[]) {
  const numbers = overdue.map((inv) => inv.number ?? "?");
  if (overdue.length === 1) {
    return `Invoice ${numbers[0]} is ${plural(overdue[0].days_overdue, "day")} overdue`;
  }
  return `Invoices ${joinNatural(numbers)} are overdue`;
}

// ---------------------------------------------------------------- late fee rules

export { effectiveLateFeeRule, lateFeeAmountCents };

// ---------------------------------------------------------------- reminders

export async function recordReminder(
  repos: Repositories,
  invoiceId: number,
  remindedAt: string,
  note?: string | null,
): Promise<InvoiceReminder> {
  assertIsoDate(remindedAt, "reminder date");
  const inv = await getInvoiceDetail(repos, invoiceId);
  if (!inv) throw new ValidationError(`invoice ${invoiceId} does not exist`);
  if (!isOpenInvoice(inv)) throw new ValidationError("only open invoices can be reminded");
  const trimmed = note?.trim();
  const id = await repos.collections.insertReminder(
    invoiceId,
    remindedAt,
    trimmed ? trimmed : null,
  );
  const row = await repos.collections.getReminder(id);
  if (!row) throw new ValidationError("reminder was not stored");
  return row;
}

export function listReminders(repos: Repositories, invoiceId: number): Promise<InvoiceReminder[]> {
  return repos.collections.listReminders(invoiceId);
}

export async function lastReminderByInvoice(
  repos: Repositories,
  invoiceIds: number[],
): Promise<Map<number, InvoiceReminder>> {
  const map = new Map<number, InvoiceReminder>();
  if (invoiceIds.length === 0) return map;
  for (const row of await repos.collections.latestReminders(invoiceIds)) {
    map.set(row.invoice_id, row);
  }
  return map;
}

// ---------------------------------------------------------------- overdue

/** Open invoices past their due date, most overdue first. Due today is not overdue. */
export async function listOverdueInvoices(
  repos: Repositories,
  businessId: number,
  today: string,
  opts?: { customerId?: number },
): Promise<(InvoiceWithBalance & { days_overdue: number })[]> {
  const invoices = await listInvoices(repos, {
    business_id: businessId,
    customer_id: opts?.customerId,
  });
  return invoices
    .filter(isOpenInvoice)
    .map((inv) => ({ ...inv, days_overdue: daysPastDue(inv, today) }))
    .filter((inv) => inv.days_overdue > 0)
    .sort((a, b) => b.days_overdue - a.days_overdue || a.id - b.id);
}

// ---------------------------------------------------------------- email drafts

/** Custom placeholder values of an email: own fields over the customer's over the business's. */
async function customValuesFor(
  repos: Repositories,
  businessId: number,
  customerId: number,
  own: readonly PlaceholderField[],
): Promise<Record<string, string>> {
  const [business, customer] = await Promise.all([
    repos.businesses.listCustomFields({ business_id: businessId }),
    repos.businesses.listCustomFields({ customer_id: customerId }),
  ]);
  return customPlaceholderValues({ business, customer, invoice: own });
}

function draftOf(to: string[], subject: string, body: string): EmailDraft {
  return { to, cc: [], subject, body, mailto: buildMailto({ to, subject, body }) };
}

async function buildInvoiceKindEmail(
  repos: Repositories,
  invoiceId: number,
  today: string,
  kind: "invoice" | "reminder",
): Promise<EmailDraft> {
  const inv = await getInvoiceDetail(repos, invoiceId);
  if (!inv) throw new ValidationError(`invoice ${invoiceId} does not exist`);
  if (inv.number === null) throw new ValidationError("only issued invoices can be emailed");
  const [business, customer] = await Promise.all([
    getBusiness(repos, inv.business_id),
    getCustomer(repos, inv.customer_id),
  ]);
  if (!business || !customer) throw new ValidationError("invoice business or customer is missing");
  const values: EmailPlaceholderValues = {
    customer: customer.name,
    number: inv.number,
    total: formatMoney(inv.total_cents, business.currency),
    balance: formatMoney(inv.balance_cents, business.currency),
    due_date: inv.due_date ?? "",
    days_overdue: String(Math.max(0, daysPastDue(inv, today))),
    business: business.name,
  };
  const template = resolveEmailTemplate(business, kind);
  const custom = await customValuesFor(repos, business.id, customer.id, inv.custom_fields);
  return draftOf(
    parseEmailList(customer.billing_emails),
    fillTemplate(template.subject, values, custom),
    fillTemplate(template.body, values, custom),
  );
}

export function buildInvoiceEmail(
  repos: Repositories,
  invoiceId: number,
  today: string,
): Promise<EmailDraft> {
  return buildInvoiceKindEmail(repos, invoiceId, today, "invoice");
}

export function buildReminderEmail(
  repos: Repositories,
  invoiceId: number,
  today: string,
): Promise<EmailDraft> {
  return buildInvoiceKindEmail(repos, invoiceId, today, "reminder");
}

/** One email listing every overdue invoice of the customer, oldest first. */
export async function buildCustomerReminderEmail(
  repos: Repositories,
  customerId: number,
  today: string,
): Promise<CustomerReminderEmail> {
  const customer = await getCustomer(repos, customerId);
  if (!customer) throw new ValidationError(`customer ${customerId} does not exist`);
  const business = await getBusiness(repos, customer.business_id);
  if (!business) throw new ValidationError("customer business is missing");
  const overdue = await listOverdueInvoices(repos, business.id, today, { customerId });
  if (overdue.length === 0) throw new ValidationError("nothing overdue");
  const currency = business.currency;
  const totalCents = overdue.reduce((sum, inv) => sum + inv.balance_cents, 0);
  const lines = overdue.map(
    (inv) =>
      `#${inv.number ?? "?"} - due ${inv.due_date ?? inv.issue_date ?? ""}, ` +
      `${plural(inv.days_overdue, "day")} overdue, balance ${formatMoney(inv.balance_cents, currency)}`,
  );
  const oldest = overdue[0];
  const values: EmailPlaceholderValues = {
    customer: customer.name,
    number: overdue.map((inv) => inv.number ?? "?").join(", "),
    total: formatMoney(totalCents, currency),
    balance: formatMoney(totalCents, currency),
    due_date: oldest.due_date ?? oldest.issue_date ?? "",
    days_overdue: String(oldest.days_overdue),
    business: business.name,
  };
  const template = resolveEmailTemplate(business, "reminder");
  // One email covers several invoices, so only customer and business fields fill it.
  const custom = await customValuesFor(repos, business.id, customer.id, []);
  const body =
    `${fillTemplate(template.body, values, custom)}\n\nOverdue invoices:\n${lines.join("\n")}\n\n` +
    `Total overdue: ${formatMoney(totalCents, currency)}`;
  const to = parseEmailList(customer.billing_emails);
  // Only the built-in subject is rewritten; a subject the owner customised is filled as written.
  const subject =
    template.subject === DEFAULT_EMAIL_TEMPLATES.reminder.subject
      ? customerReminderSubject(overdue)
      : fillTemplate(template.subject, values, custom);
  return { ...draftOf(to, subject, body), invoice_ids: overdue.map((inv) => inv.id) };
}

export async function buildEstimateEmail(
  repos: Repositories,
  estimateId: number,
  today: string,
): Promise<EmailDraft> {
  void today;
  const estimate = await repos.collections.getEstimateForEmail(estimateId);
  if (!estimate) throw new ValidationError(`estimate ${estimateId} does not exist`);
  if (estimate.number === null) throw new ValidationError("only numbered estimates can be emailed");
  const [business, customer] = await Promise.all([
    getBusiness(repos, estimate.business_id),
    getCustomer(repos, estimate.customer_id),
  ]);
  if (!business || !customer) throw new ValidationError("estimate business or customer is missing");
  const total = formatMoney(estimate.total_cents, business.currency);
  const values: EmailPlaceholderValues = {
    customer: customer.name,
    number: estimate.number,
    total,
    balance: total,
    due_date: estimate.valid_until ?? "",
    days_overdue: "0",
    business: business.name,
  };
  const template = resolveEmailTemplate(business, "estimate");
  const custom = await customValuesFor(
    repos,
    business.id,
    customer.id,
    await repos.estimates.listCustomFields(estimateId),
  );
  return draftOf(
    parseEmailList(customer.billing_emails),
    fillTemplate(template.subject, values, custom),
    fillTemplate(template.body, values, custom),
  );
}

/** A statement email: the customer's open balance as of `today`, to their billing addresses. */
export async function buildStatementEmail(
  repos: Repositories,
  customerId: number,
  today: string,
): Promise<EmailDraft> {
  const customer = await getCustomer(repos, customerId);
  if (!customer) throw new ValidationError(`customer ${customerId} does not exist`);
  const business = await getBusiness(repos, customer.business_id);
  if (!business) throw new ValidationError("customer business is missing");
  const balances = await customerBalances(repos, business.id, today);
  const open = balances.find((b) => b.customer_id === customerId)?.open_cents ?? 0;
  const subject = `Statement from ${business.name}`;
  const body =
    `Hello ${customer.name},\n\n` +
    `Your open balance with ${business.name} as of ${today} is ${formatMoney(open, business.currency)}.\n\n` +
    `Thank you,\n${business.name}`;
  return draftOf(parseEmailList(customer.billing_emails), subject, body);
}

// ---------------------------------------------------------------- late fees

export async function suggestLateFees(
  repos: Repositories,
  businessId: number,
  today: string,
): Promise<LateFeeSuggestion[]> {
  const business = await getBusiness(repos, businessId);
  if (!business) throw new ValidationError(`business ${businessId} does not exist`);
  const [overdue, customers, links] = await Promise.all([
    listOverdueInvoices(repos, businessId, today),
    listCustomers(repos, businessId, { includeArchived: true }),
    repos.collections.listLateFeeLinks(businessId),
  ]);
  const customerById = new Map(customers.map((c) => [c.id, c]));
  const feeInvoiceIds = new Set(links.map((l) => l.invoice_id));
  const covered = new Set(
    links.filter((l) => l.status !== "void").map((l) => l.late_fee_for_invoice_id),
  );
  const out: LateFeeSuggestion[] = [];
  for (const inv of overdue) {
    const customer = customerById.get(inv.customer_id);
    if (!customer || feeInvoiceIds.has(inv.id) || covered.has(inv.id)) continue;
    const rule = effectiveLateFeeRule(business, customer);
    if (rule.kind === "none" || inv.days_overdue < rule.after_days) continue;
    const fee = lateFeeAmountCents(rule, inv.balance_cents);
    if (fee <= 0) continue;
    out.push({
      invoice_id: inv.id,
      invoice_number: inv.number,
      customer_id: inv.customer_id,
      customer_name: inv.customer_name,
      due_date: inv.due_date ?? inv.issue_date ?? "",
      days_overdue: inv.days_overdue,
      balance_cents: inv.balance_cents,
      fee_cents: fee,
      rule,
    });
  }
  return out;
}

export function createLateFeeInvoice(
  repos: Repositories,
  invoiceId: number,
  today: string,
): Promise<InvoiceDetail> {
  assertIsoDate(today, "today");
  return repos.withTransaction(async (tx) => {
    const inv = await getInvoiceDetail(tx, invoiceId);
    if (!inv) throw new ValidationError(`invoice ${invoiceId} does not exist`);
    if (!isOpenInvoice(inv))
      throw new ValidationError("only open invoices can be charged a late fee");
    const daysOverdue = daysPastDue(inv, today);
    if (daysOverdue <= 0) throw new ValidationError("invoice is not overdue");
    if ((await tx.collections.getLateFeeFor(invoiceId)) !== null) {
      throw new ValidationError("a late-fee invoice cannot itself be charged a late fee");
    }
    if (await tx.collections.hasActiveLateFee(invoiceId)) {
      throw new ValidationError("a late fee already exists for this invoice");
    }
    const [business, customer] = await Promise.all([
      getBusiness(tx, inv.business_id),
      getCustomer(tx, inv.customer_id),
    ]);
    if (!business || !customer)
      throw new ValidationError("invoice business or customer is missing");
    const rule = effectiveLateFeeRule(business, customer);
    if (rule.kind === "none")
      throw new ValidationError("no late-fee rule applies to this customer");
    if (daysOverdue < rule.after_days) {
      throw new ValidationError(`invoice is not ${plural(rule.after_days, "day")} overdue yet`);
    }
    const fee = lateFeeAmountCents(rule, inv.balance_cents);
    if (fee <= 0) throw new ValidationError("the late fee rounds to zero");
    const draft = await createDraft(tx, {
      business_id: inv.business_id,
      customer_id: inv.customer_id,
      issue_date: today,
      tax_rate_bp: 0,
      discount_kind: "none",
      notes: null,
      hourly_rate_cents: null,
      lines: [
        {
          kind: "item",
          description: `Late fee on #${inv.number} (${plural(daysOverdue, "day")} overdue)`,
          quantity_milli: 1000,
          unit_price_cents: fee,
          taxable: false,
        },
      ],
    });
    const issued = await issueInvoice(tx, draft.id, { issueDate: today });
    await tx.collections.setLateFeeFor(issued.id, invoiceId);
    const detail = await getInvoiceDetail(tx, issued.id);
    if (!detail) throw new ValidationError("late-fee invoice was not stored");
    return detail;
  });
}
