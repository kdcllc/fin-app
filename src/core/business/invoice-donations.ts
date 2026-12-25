/**
 * Donated invoices: out-of-pocket expense links and the In-kind giving report. The value of
 * donated services is recorded, never deducted (IRS Publication 526); nothing here posts to the
 * ledger or reaches a tax line. `donateInvoice` itself lives in `invoices.ts`.
 */
import type { BusinessReportCell, BusinessReportTable } from "./business-reports";
import type { DonationExpense, InKindGivingReport, InKindGivingRow } from "./business-types";
import { getBusiness } from "./businesses";
import { ValidationError } from "../errors";
import type { Repositories } from "../index";
import type { DonationRecord } from "./repositories/invoice-donations";

function assertId(value: unknown, label: string): asserts value is number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new ValidationError(`${label} is invalid`);
  }
}

async function requireDonation(repos: Repositories, creditNoteId: number): Promise<DonationRecord> {
  assertId(creditNoteId, "donation credit note id");
  const donation = await repos.donations.getDonation(creditNoteId);
  if (!donation) throw new ValidationError(`credit note ${creditNoteId} is not a donation`);
  return donation;
}

/** Out-of-pocket transactions linked to a donation, oldest first, amounts positive cents. */
export async function listDonationExpenses(
  repos: Repositories,
  creditNoteId: number,
): Promise<DonationExpense[]> {
  await requireDonation(repos, creditNoteId);
  return repos.donations.listExpenses(creditNoteId);
}

/**
 * Links an existing ledger transaction (an out-of-pocket cost) to a non-void donation credit
 * note. A duplicate link is a ValidationError. Returns the donation's linked expenses.
 */
export function linkDonationExpense(
  repos: Repositories,
  creditNoteId: number,
  transactionId: number,
): Promise<DonationExpense[]> {
  return repos.withTransaction(async (tx) => {
    const donation = await requireDonation(tx, creditNoteId);
    if (donation.credit_note_status === "void") {
      throw new ValidationError("a void donation cannot take expenses");
    }
    assertId(transactionId, "transaction id");
    if (!(await tx.donations.transactionExists(transactionId))) {
      throw new ValidationError(`transaction ${transactionId} does not exist`);
    }
    if (await tx.donations.expenseLinkExists(creditNoteId, transactionId)) {
      throw new ValidationError("that transaction is already linked to this donation");
    }
    await tx.donations.insertExpenseLink(creditNoteId, transactionId);
    return tx.donations.listExpenses(creditNoteId);
  });
}

/** Removes a link; a missing link is a ValidationError. Returns the donation's linked expenses. */
export function unlinkDonationExpense(
  repos: Repositories,
  creditNoteId: number,
  transactionId: number,
): Promise<DonationExpense[]> {
  return repos.withTransaction(async (tx) => {
    await requireDonation(tx, creditNoteId);
    assertId(transactionId, "transaction id");
    if ((await tx.donations.deleteExpenseLink(creditNoteId, transactionId)) === 0) {
      throw new ValidationError("that transaction is not linked to this donation");
    }
    return tx.donations.listExpenses(creditNoteId);
  });
}

type Totals = InKindGivingReport["totals"];

const zeroTotals = (): Totals => ({
  donation_count: 0,
  donated_cents: 0,
  hours_milli: 0,
  personal_cents: 0,
  business_cents: 0,
  out_of_pocket_cents: 0,
});

/**
 * In-kind giving of one business for a calendar year, one row per nonprofit customer (any
 * customer with a counted donation), sorted by name. A donation counts when its credit note is
 * dated in the year and is not void and its invoice is still issued (not void). Hours count each
 * donated invoice's hourly lines once, however many donations it has. All money integer cents.
 */
export async function inKindGivingReport(
  repos: Repositories,
  opts: { business_id: number; year: number },
): Promise<InKindGivingReport> {
  const { business_id: businessId, year } = opts;
  if (!Number.isInteger(year) || year < 1900 || year > 2200) {
    throw new ValidationError("year must be an integer between 1900 and 2200");
  }
  if (!(await getBusiness(repos, businessId))) {
    throw new ValidationError(`business ${businessId} does not exist`);
  }
  const [donations, hours] = await Promise.all([
    repos.donations.listReportDonations(businessId, year),
    repos.donations.listDonatedInvoiceHours(businessId, year),
  ]);

  const byCustomer = new Map<number, InKindGivingRow>();
  for (const d of donations) {
    let row = byCustomer.get(d.customer_id);
    if (!row) {
      row = { customer_id: d.customer_id, customer_name: d.customer_name, ...zeroTotals() };
      byCustomer.set(d.customer_id, row);
    }
    row.donation_count += 1;
    row.donated_cents += d.amount_cents;
    if (d.giver === "business") row.business_cents += d.amount_cents;
    else row.personal_cents += d.amount_cents;
    row.out_of_pocket_cents += d.out_of_pocket_cents;
  }
  for (const h of hours) {
    const row = byCustomer.get(h.customer_id);
    if (row) row.hours_milli += h.hours_milli;
  }

  const rows = [...byCustomer.values()].sort(
    (a, b) => a.customer_name.localeCompare(b.customer_name) || a.customer_id - b.customer_id,
  );
  const totals = zeroTotals();
  for (const row of rows) {
    totals.donation_count += row.donation_count;
    totals.donated_cents += row.donated_cents;
    totals.hours_milli += row.hours_milli;
    totals.personal_cents += row.personal_cents;
    totals.business_cents += row.business_cents;
    totals.out_of_pocket_cents += row.out_of_pocket_cents;
  }
  return { business_id: businessId, year, rows, donations, totals };
}

/** Thousandths of an hour as a decimal text without trailing zeros (7500 -> "7.5"). */
export function formatHoursMilli(milli: number): string {
  const sign = milli < 0 ? "-" : "";
  const abs = Math.abs(milli);
  const whole = Math.floor(abs / 1000);
  const frac = String(abs % 1000)
    .padStart(3, "0")
    .replace(/0+$/, "");
  return `${sign}${whole}${frac ? `.${frac}` : ""}`;
}

const text = (value: string): BusinessReportCell => ({ kind: "text", value });
const cents = (amountCents: number): BusinessReportCell => ({ kind: "cents", amountCents });
const integer = (value: number): BusinessReportCell => ({ kind: "integer", value });

/** The In-kind giving report as an xlsx/CSV table (one row per customer plus a Total row). */
export function inKindGivingReportTable(report: InKindGivingReport): BusinessReportTable {
  const cells = (label: string, r: Totals): BusinessReportCell[] => [
    text(label),
    integer(r.donation_count),
    text(formatHoursMilli(r.hours_milli)),
    cents(r.personal_cents),
    cents(r.business_cents),
    cents(r.donated_cents),
    cents(r.out_of_pocket_cents),
  ];
  return {
    sheetName: "In-kind giving",
    headers: [
      "Customer",
      "Donations",
      "Hours",
      "Personal",
      "Business",
      "Donated value",
      "Out-of-pocket",
    ],
    rows: [
      ...report.rows.map((row) => ({ cells: cells(row.customer_name, row) })),
      { cells: cells("Total", report.totals) },
    ],
  };
}
