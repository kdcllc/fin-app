/** Customer statements: open invoices, aging and recent payments as of a date. */
import type {
  InvoiceWithBalance,
  StatementAgingBucket,
  StatementInvoiceRow,
  StatementRenderSpec,
} from "./business-types";
import { getBusiness, getCustomer } from "./businesses";
import { ValidationError } from "../errors";
import type { Repositories } from "../index";
import { addDaysIso } from "./invoice-math";
import { daysPastDue } from "./receivables";

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const AGING_LABELS = ["Current", "1-30", "31-60", "61-90", "90+"] as const;
const RECENT_PAYMENT_DAYS = 90;

function splitLines(text: string | null): string[] {
  return (text ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/** Same edges as `receivables.ts` `bucketOf` (private there). */
function bucketIndex(days: number): number {
  if (days <= 0) return 0;
  if (days <= 30) return 1;
  if (days <= 60) return 2;
  if (days <= 90) return 3;
  return 4;
}

export async function buildStatementSpec(
  repos: Repositories,
  customerId: number,
  opts: { asOf: string },
): Promise<StatementRenderSpec> {
  const { asOf } = opts;
  if (typeof asOf !== "string" || !ISO_DATE_RE.test(asOf)) {
    throw new ValidationError("asOf must be a YYYY-MM-DD date");
  }
  const paymentsSince = addDaysIso(asOf, -RECENT_PAYMENT_DAYS); // rejects impossible dates
  const customer = await getCustomer(repos, customerId);
  if (!customer) throw new ValidationError(`customer ${customerId} does not exist`);
  const business = await getBusiness(repos, customer.business_id);
  if (!business) throw new ValidationError(`business ${customer.business_id} does not exist`);

  const [aggregates, payments] = await Promise.all([
    repos.businessReports.listCustomerInvoiceAggregates(customerId, asOf),
    repos.businessReports.listCustomerPaymentsBetween(customerId, paymentsSince, asOf),
  ]);

  const open = aggregates
    .map((agg) => {
      const balanceCents = agg.total_cents - agg.paid_cents - agg.credited_cents;
      const row: StatementInvoiceRow = {
        number: agg.number,
        issueDate: agg.issue_date,
        dueDate: agg.due_date,
        totalCents: agg.total_cents,
        paidCents: agg.paid_cents,
        creditedCents: agg.credited_cents,
        balanceCents,
        daysOverdue: daysPastDue(
          { due_date: agg.due_date, issue_date: agg.issue_date } as InvoiceWithBalance,
          asOf,
        ),
      };
      return row;
    })
    .filter((row) => row.balanceCents > 0)
    .sort(
      (a, b) =>
        (a.dueDate ?? a.issueDate ?? "").localeCompare(b.dueDate ?? b.issueDate ?? "") ||
        (a.number ?? "").localeCompare(b.number ?? "", undefined, { numeric: true }),
    );

  const amounts = [0, 0, 0, 0, 0];
  for (const row of open) amounts[bucketIndex(row.daysOverdue)] += row.balanceCents;
  const aging: StatementAgingBucket[] = AGING_LABELS.map((label, i) => ({
    label,
    amountCents: amounts[i],
  }));

  return {
    currency: business.currency,
    asOf,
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
    openInvoices: open,
    aging,
    recentPayments: payments.map((p) => ({
      paidDate: p.paid_date,
      invoiceNumber: p.invoice_number,
      amountCents: p.amount_cents,
    })),
    paymentsSince,
    totalDueCents: amounts.reduce((acc, v) => acc + v, 0),
    paymentInstructions: business.payment_instructions,
    remitTo: business.remit_to,
  };
}
