/**
 * Business follow-ups: the customer-reminder default subject (one invoice or several) and the
 * report years lister (a year with payments but no invoices). Invented values only.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  addDaysIso,
  buildCustomerReminderEmail,
  businessActivityYears,
  createBusiness,
  createCustomer,
  createDraft,
  issueInvoice,
  recordManualPayment,
  updateBusiness,
  type Business,
  type Customer,
  type Repositories,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let repos: Repositories;
let biz: Business;
let cust: Customer;

beforeEach(async () => {
  t = openTestDb();
  repos = t.repos;
  biz = await createBusiness(repos, { name: "Sample Studio" });
  cust = await createCustomer(repos, { business_id: biz.id, name: "Sample Client" });
});
afterEach(() => t.close());

async function issuedDue(cents: number, dueDate: string) {
  const draft = await createDraft(repos, {
    business_id: biz.id,
    customer_id: cust.id,
    lines: [
      { kind: "item", description: "Service", quantity_milli: 1000, unit_price_cents: cents },
    ],
  });
  return issueInvoice(repos, draft.id, {
    issueDate: addDaysIso(dueDate, -biz.payment_terms_days),
  });
}

describe("BIE-4 customer reminder subject", () => {
  it("names one invoice with its days overdue", async () => {
    const one = await issuedDue(5000, "2026-03-01");
    const email = await buildCustomerReminderEmail(repos, cust.id, "2026-03-13");
    expect(email.subject).toBe(`Invoice ${one.number} is 12 days overdue`);
    const day = await buildCustomerReminderEmail(repos, cust.id, "2026-03-02");
    expect(day.subject).toBe(`Invoice ${one.number} is 1 day overdue`);
  });

  it("lists several invoices with and, oldest first", async () => {
    const newer = await issuedDue(2000, "2026-03-05");
    const older = await issuedDue(3000, "2026-02-01");
    const email = await buildCustomerReminderEmail(repos, cust.id, "2026-03-11");
    expect(email.subject).toBe(`Invoices ${older.number} and ${newer.number} are overdue`);
    const third = await issuedDue(1000, "2026-03-08");
    const three = await buildCustomerReminderEmail(repos, cust.id, "2026-03-11");
    expect(three.subject).toBe(
      `Invoices ${older.number}, ${newer.number} and ${third.number} are overdue`,
    );
  });

  it("fills a subject the owner customised as written", async () => {
    await issuedDue(2000, "2026-03-05");
    biz = await updateBusiness(repos, biz.id, { reminder_email_subject: "Pay up, {customer}" });
    const email = await buildCustomerReminderEmail(repos, cust.id, "2026-03-11");
    expect(email.subject).toBe("Pay up, Sample Client");
  });
});

describe("BIE-5 report years", () => {
  it("includes a year that has payments but no invoices", async () => {
    // Issued in 2026 (no 2025 invoice), paid in 2025: the payment alone makes 2025 a report year.
    const draft = await createDraft(repos, {
      business_id: biz.id,
      customer_id: cust.id,
      lines: [
        { kind: "item", description: "Service", quantity_milli: 1000, unit_price_cents: 900 },
      ],
    });
    const inv = await issueInvoice(repos, draft.id, { issueDate: "2026-01-10" });
    expect(await businessActivityYears(repos, biz.id)).toEqual([2026]);
    await recordManualPayment(repos, inv.id, { amount_cents: 900, paid_date: "2025-12-30" });
    expect(await businessActivityYears(repos, biz.id)).toEqual([2026, 2025]);
  });
});
