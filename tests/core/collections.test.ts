import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ValidationError,
  addDaysIso,
  buildCustomerReminderEmail,
  buildEstimateEmail,
  buildInvoiceEmail,
  buildMailto,
  buildReminderEmail,
  buildStatementEmail,
  createBusiness,
  createCreditNote,
  createCustomer,
  createDraft,
  createLateFeeInvoice,
  effectiveLateFeeRule,
  issueInvoice,
  lastReminderByInvoice,
  lateFeeAmountCents,
  listOverdueInvoices,
  listReminders,
  receivablesSummary,
  recordManualPayment,
  recordReminder,
  suggestLateFees,
  updateBusiness,
  updateCustomer,
  voidInvoice,
  type Business,
  type Customer,
  type LateFeeRule,
  type Repositories,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let repos: Repositories;
let biz: Business;
let cust: Customer;

/** Issues an invoice whose due date is exactly `dueDate` (issue date = due - terms). */
async function issuedDue(cents: number, dueDate: string, customerId = cust.id) {
  const draft = await createDraft(repos, {
    business_id: biz.id,
    customer_id: customerId,
    lines: [
      { kind: "item", description: "Service", quantity_milli: 1000, unit_price_cents: cents },
    ],
  });
  const issueDate = addDaysIso(dueDate, -biz.payment_terms_days);
  return issueInvoice(repos, draft.id, { issueDate });
}

async function setBusinessRule(kind: "none" | "percent" | "flat", value: number, days = 30) {
  biz = await updateBusiness(repos, biz.id, {
    late_fee_kind: kind,
    late_fee_value: value,
    late_fee_after_days: days,
  });
}

beforeEach(async () => {
  t = openTestDb();
  repos = t.repos;
  biz = await createBusiness(repos, { name: "Acme Consulting" });
  cust = await createCustomer(repos, { business_id: biz.id, name: "Globex" });
});
afterEach(() => t.close());

describe("email builders", () => {
  it("fills invoice and reminder emails from integer cents (AC4)", async () => {
    cust = await updateCustomer(repos, cust.id, { billing_emails: "A@x.com; a@x.com, b@x.com" });
    const inv = await issuedDue(123450, "2026-03-01");
    await recordManualPayment(repos, inv.id, { amount_cents: 23450, paid_date: "2026-03-02" });
    const reminder = await buildReminderEmail(repos, inv.id, "2026-03-11");
    expect(reminder.to).toEqual(["A@x.com", "b@x.com"]);
    expect(reminder.cc).toEqual([]);
    expect(reminder.body).toContain(`invoice ${inv.number} for $1,234.50`);
    expect(reminder.body).toContain("balance of $1,000.00");
    expect(reminder.subject).toBe(`Reminder: invoice ${inv.number} is 10 days overdue`);
    expect(reminder.mailto).toBe(
      buildMailto({ to: reminder.to, subject: reminder.subject, body: reminder.body }),
    );
    const invoiceEmail = await buildInvoiceEmail(repos, inv.id, "2026-03-11");
    expect(invoiceEmail.subject).toBe(`Invoice ${inv.number} from Acme Consulting`);
    expect(invoiceEmail.body).toContain("for $1,234.50, due 2026-03-01");
  });

  it("clamps days overdue at zero, tolerates no recipients and rejects drafts", async () => {
    const inv = await issuedDue(5000, "2026-03-20");
    const draftEmail = await buildReminderEmail(repos, inv.id, "2026-03-11");
    expect(draftEmail.to).toEqual([]);
    expect(draftEmail.subject).toContain("is 0 days overdue");
    expect(draftEmail.mailto.startsWith("mailto:?subject=")).toBe(true);
    const draft = await createDraft(repos, {
      business_id: biz.id,
      customer_id: cust.id,
      lines: [{ kind: "item", description: "x", quantity_milli: 1000, unit_price_cents: 100 }],
    });
    await expect(buildInvoiceEmail(repos, draft.id, "2026-03-11")).rejects.toThrow(ValidationError);
    await expect(buildReminderEmail(repos, draft.id, "2026-03-11")).rejects.toThrow(
      ValidationError,
    );
  });

  it("formats other currencies with the code prefix", async () => {
    biz = await updateBusiness(repos, biz.id, { currency: "EUR" });
    const inv = await issuedDue(123456, "2026-03-01");
    const email = await buildInvoiceEmail(repos, inv.id, "2026-03-11");
    expect(email.body).toContain("EUR 1,234.56");
  });

  it("lists every overdue invoice of one customer, oldest first, with a total (AC5)", async () => {
    const other = await createCustomer(repos, { business_id: biz.id, name: "Initech" });
    const newer = await issuedDue(2000, "2026-03-05");
    const older = await issuedDue(100050, "2026-02-01");
    await issuedDue(9999, "2026-03-11"); // due today
    await issuedDue(7777, "2026-02-01", other.id); // another customer
    const email = await buildCustomerReminderEmail(repos, cust.id, "2026-03-11");
    expect(email.invoice_ids).toEqual([older.id, newer.id]);
    expect(email.body).toContain(
      `#${older.number} - due 2026-02-01, 38 days overdue, balance $1,000.50\n#${newer.number} - due 2026-03-05, 6 days overdue, balance $20.00`,
    );
    expect(email.body).toContain("Total overdue: $1,020.50");
    expect(email.body).not.toContain("77.77");
    expect(email.mailto).toBe(
      buildMailto({ to: email.to, subject: email.subject, body: email.body }),
    );
    await expect(buildCustomerReminderEmail(repos, other.id, "2026-01-01")).rejects.toThrow(
      "nothing overdue",
    );
  });

  it("builds a statement email with the open balance and the billing addresses", async () => {
    await updateCustomer(repos, cust.id, { billing_emails: "ap@example.com, boss@example.com" });
    await issuedDue(100050, "2026-02-01");
    const paid = await issuedDue(2000, "2026-03-05");
    await recordManualPayment(repos, paid.id, { amount_cents: 2000, paid_date: "2026-03-06" });
    const other = await createCustomer(repos, { business_id: biz.id, name: "Initech" });
    await issuedDue(7777, "2026-02-01", other.id);
    const email = await buildStatementEmail(repos, cust.id, "2026-03-11");
    expect(email.subject).toBe(`Statement from ${biz.name}`);
    expect(email.to).toEqual(["ap@example.com", "boss@example.com"]);
    expect(email.body).toContain("$1,000.50");
    expect(email.body).not.toContain("77.77");
    expect(email.body).not.toContain("$20.00");
    expect(email.mailto).toBe(
      buildMailto({ to: email.to, subject: email.subject, body: email.body }),
    );
    const none = await buildStatementEmail(repos, other.id, "2026-03-11");
    expect(none.body).toContain("$77.77");
    await expect(buildStatementEmail(repos, 9999, "2026-03-11")).rejects.toThrow(ValidationError);
  });

  it("renders estimate number, total and valid_until (AC5)", async () => {
    const est = await t.db.execute(
      `INSERT INTO estimates (business_id, customer_id, number, status, issue_date, valid_until, total_cents)
       VALUES (?, ?, 'Q-2026-0001', 'draft', '2026-03-01', '2026-03-31', 250000)`,
      [biz.id, cust.id],
    );
    const email = await buildEstimateEmail(repos, est.lastInsertId, "2026-03-11");
    expect(email.subject).toBe("Estimate Q-2026-0001 from Acme Consulting");
    expect(email.body).toContain("estimate Q-2026-0001 for $2,500.00, valid until 2026-03-31");
    const unnumbered = await t.db.execute(
      "INSERT INTO estimates (business_id, customer_id, status, total_cents) VALUES (?, ?, 'draft', 100)",
      [biz.id, cust.id],
    );
    await expect(buildEstimateEmail(repos, unnumbered.lastInsertId, "2026-03-11")).rejects.toThrow(
      ValidationError,
    );
    await expect(buildEstimateEmail(repos, 9999, "2026-03-11")).rejects.toThrow(ValidationError);
  });
});

describe("listOverdueInvoices", () => {
  it("matches receivablesSummary.overdue_count on a mixed fixture (AC6)", async () => {
    const today = "2026-03-11";
    await issuedDue(1000, "2026-02-01"); // overdue
    const partial = await issuedDue(2000, "2026-02-10"); // overdue, partial
    await recordManualPayment(repos, partial.id, { amount_cents: 500, paid_date: "2026-02-11" });
    const paid = await issuedDue(3000, "2026-02-01");
    await recordManualPayment(repos, paid.id, { amount_cents: 3000, paid_date: "2026-02-02" });
    const voided = await issuedDue(4000, "2026-02-01");
    await voidInvoice(repos, voided.id, "mistake");
    await createDraft(repos, {
      business_id: biz.id,
      customer_id: cust.id,
      lines: [{ kind: "item", description: "d", quantity_milli: 1000, unit_price_cents: 100 }],
    });
    const credited = await issuedDue(5000, "2026-02-01");
    await createCreditNote(repos, credited.id, { amount_cents: 5000, description: "all" });
    const dueToday = await issuedDue(6000, today);
    const dueYesterday = await issuedDue(7000, "2026-03-10");

    const overdue = await listOverdueInvoices(repos, biz.id, today);
    const summary = await receivablesSummary(repos, biz.id, today);
    expect(overdue).toHaveLength(summary.overdue_count);
    expect(overdue.map((i) => i.id)).not.toContain(dueToday.id);
    expect(overdue.find((i) => i.id === dueYesterday.id)?.days_overdue).toBe(1);
    expect(overdue.map((i) => i.days_overdue)).toEqual(
      [...overdue.map((i) => i.days_overdue)].sort((a, b) => b - a),
    );
    expect(await listOverdueInvoices(repos, biz.id, today, { customerId: 99999 })).toEqual([]);
  });

  it("does not restate the open-invoice predicate (AC6 grep)", () => {
    const src = readFileSync("src/core/business/collections.ts", "utf8");
    expect(src).not.toMatch(/status *=== *["']sent["']/);
  });
});

describe("reminders", () => {
  it("rejects drafts, void, fully paid invoices and malformed dates (AC7)", async () => {
    const draft = await createDraft(repos, {
      business_id: biz.id,
      customer_id: cust.id,
      lines: [{ kind: "item", description: "d", quantity_milli: 1000, unit_price_cents: 100 }],
    });
    const voided = await issuedDue(1000, "2026-02-01");
    await voidInvoice(repos, voided.id, "x");
    const paid = await issuedDue(1000, "2026-02-01");
    await recordManualPayment(repos, paid.id, { amount_cents: 1000, paid_date: "2026-02-02" });
    const open = await issuedDue(1000, "2026-02-01");
    for (const id of [draft.id, voided.id, paid.id, 99999]) {
      await expect(recordReminder(repos, id, "2026-03-01")).rejects.toThrow(ValidationError);
    }
    for (const bad of ["2026-3-1", "03/01/2026", "2026-02-30", ""]) {
      await expect(recordReminder(repos, open.id, bad)).rejects.toThrow(ValidationError);
    }
    const ok = await recordReminder(repos, open.id, "2026-03-01", "  called  ");
    expect(ok).toMatchObject({ invoice_id: open.id, channel: "email", note: "called" });
  });

  it("returns the newest reminder per invoice and omits never-reminded ones (AC7)", async () => {
    const a = await issuedDue(1000, "2026-02-01");
    const b = await issuedDue(1000, "2026-02-01");
    await recordReminder(repos, a.id, "2026-03-05");
    const newest = await recordReminder(repos, a.id, "2026-03-09");
    await recordReminder(repos, a.id, "2026-03-01"); // later id, earlier date
    const map = await lastReminderByInvoice(repos, [a.id, b.id]);
    expect(map.size).toBe(1);
    expect(map.get(a.id)?.id).toBe(newest.id);
    expect(map.has(b.id)).toBe(false);
    expect((await lastReminderByInvoice(repos, [])).size).toBe(0);
    const tie = await recordReminder(repos, a.id, "2026-03-09");
    expect((await lastReminderByInvoice(repos, [a.id])).get(a.id)?.id).toBe(tie.id);
    expect((await listReminders(repos, a.id)).map((r) => r.reminded_at)).toEqual([
      "2026-03-09",
      "2026-03-09",
      "2026-03-05",
      "2026-03-01",
    ]);
  });
});

describe("late fee rules", () => {
  const rule = (kind: LateFeeRule["kind"], value: number): LateFeeRule => ({
    kind,
    value,
    after_days: 30,
    source: "business",
  });

  it("rounds percent half away from zero with integers (exact half pinned)", () => {
    expect(lateFeeAmountCents(rule("percent", 150), 300)).toBe(5); // 4.5 -> 5
    expect(lateFeeAmountCents(rule("percent", 150), 299)).toBe(4); // 4.485
    expect(lateFeeAmountCents(rule("percent", 150), 301)).toBe(5); // 4.515
    expect(lateFeeAmountCents(rule("percent", 1), 100)).toBe(0);
    expect(lateFeeAmountCents(rule("flat", 2500), 123)).toBe(2500);
    expect(lateFeeAmountCents(rule("none", 2500), 123)).toBe(0);
  });

  it("uses the customer rule only when overridden, NULL days fall back to the business", async () => {
    await setBusinessRule("percent", 150, 30);
    expect(effectiveLateFeeRule(biz, cust)).toEqual({
      kind: "percent",
      value: 150,
      after_days: 30,
      source: "business",
    });
    const over = await updateCustomer(repos, cust.id, {
      late_fee_override: true,
      late_fee_kind: "flat",
      late_fee_value: 900,
      late_fee_after_days: 10,
    });
    expect(effectiveLateFeeRule(biz, over)).toEqual({
      kind: "flat",
      value: 900,
      after_days: 10,
      source: "customer",
    });
    const nullDays = {
      ...over,
      late_fee_kind: null,
      late_fee_value: null,
      late_fee_after_days: null,
    };
    expect(effectiveLateFeeRule(biz, nullDays)).toEqual({
      kind: "none",
      value: 0,
      after_days: 30,
      source: "customer",
    });
  });
});

describe("suggestLateFees", () => {
  const today = "2026-04-30";

  it("applies the after-days threshold inclusively (AC8)", async () => {
    await setBusinessRule("percent", 150, 30);
    const at29 = await issuedDue(100000, addDaysIso(today, -29));
    const at30 = await issuedDue(30000, addDaysIso(today, -30));
    const suggestions = await suggestLateFees(repos, biz.id, today);
    expect(suggestions.map((s) => s.invoice_id)).toEqual([at30.id]);
    expect(suggestions[0]).toMatchObject({
      invoice_number: at30.number,
      customer_id: cust.id,
      customer_name: "Globex",
      days_overdue: 30,
      balance_cents: 30000,
      fee_cents: 450,
    });
    expect(at29.id).not.toBe(at30.id);
  });

  it("pins half-cent rounding, flat fees, kind none and customer overrides (AC8)", async () => {
    await setBusinessRule("percent", 150, 30);
    const half = await issuedDue(300, addDaysIso(today, -40));
    expect((await suggestLateFees(repos, biz.id, today))[0]).toMatchObject({
      invoice_id: half.id,
      fee_cents: 5,
    });
    await setBusinessRule("flat", 2500, 30);
    expect((await suggestLateFees(repos, biz.id, today))[0].fee_cents).toBe(2500);
    await setBusinessRule("none", 0, 30);
    expect(await suggestLateFees(repos, biz.id, today)).toEqual([]);

    await setBusinessRule("percent", 150, 30);
    await updateCustomer(repos, cust.id, {
      late_fee_override: true,
      late_fee_kind: "none",
      late_fee_value: 0,
      late_fee_after_days: 30,
    });
    expect(await suggestLateFees(repos, biz.id, today)).toEqual([]);
    await updateCustomer(repos, cust.id, {
      late_fee_kind: "flat",
      late_fee_value: 700,
      late_fee_after_days: 35,
    });
    const [s] = await suggestLateFees(repos, biz.id, today);
    expect(s.rule).toEqual({ kind: "flat", value: 700, after_days: 35, source: "customer" });
  });

  it("omits zero-cent fees (AC10)", async () => {
    await setBusinessRule("percent", 1, 30);
    await issuedDue(100, addDaysIso(today, -40));
    expect(await suggestLateFees(repos, biz.id, today)).toEqual([]);
  });

  it("suggests an overdue invoice once, skips a not-yet-due one, and ignores a voided late fee (C11)", async () => {
    await setBusinessRule("flat", 2500, 1);
    const overdue = await issuedDue(80000, addDaysIso(today, -10));
    await issuedDue(90000, addDaysIso(today, 5)); // due in the future: never suggested
    const first = await suggestLateFees(repos, biz.id, today);
    expect(first.map((s) => s.invoice_id)).toEqual([overdue.id]);
    expect(first[0]).toMatchObject({ days_overdue: 10, fee_cents: 2500 });

    // A live late fee blocks the suggestion; voiding it brings back exactly one suggestion.
    const fee = await createLateFeeInvoice(repos, overdue.id, today);
    expect(await suggestLateFees(repos, biz.id, today)).toEqual([]);
    await voidInvoice(repos, fee.id, "waived");
    const afterVoid = await suggestLateFees(repos, biz.id, today);
    expect(afterVoid.map((s) => s.invoice_id)).toEqual([overdue.id]);
    expect(afterVoid[0].fee_cents).toBe(2500);
  });
});

describe("createLateFeeInvoice", () => {
  const today = "2026-04-30";

  it("creates one issued fee invoice and blocks duplicates until voided (AC9)", async () => {
    await setBusinessRule("percent", 150, 30);
    const parent = await issuedDue(100000, addDaysIso(today, -45));
    const fee = await createLateFeeInvoice(repos, parent.id, today);
    expect(fee.status).toBe("sent");
    expect(fee.total_cents).toBe(1500);
    expect(fee.tax_cents).toBe(0);
    expect(fee.late_fee_for_invoice_id).toBe(parent.id);
    expect(fee.issue_date).toBe(today);
    expect(fee.lines).toHaveLength(1);
    expect(fee.lines[0]).toMatchObject({
      kind: "item",
      description: `Late fee on #${parent.number} (45 days overdue)`,
      quantity_milli: 1000,
      unit_price_cents: 1500,
      taxable: false,
    });

    expect((await suggestLateFees(repos, biz.id, today)).map((s) => s.invoice_id)).not.toContain(
      parent.id,
    );
    await expect(createLateFeeInvoice(repos, parent.id, today)).rejects.toThrow(ValidationError);
    await expect(createLateFeeInvoice(repos, fee.id, today)).rejects.toThrow(ValidationError);

    await voidInvoice(repos, fee.id, "waived");
    expect((await suggestLateFees(repos, biz.id, today)).map((s) => s.invoice_id)).toEqual([
      parent.id,
    ]);
    const again = await createLateFeeInvoice(repos, parent.id, today);
    expect(again.id).not.toBe(fee.id);
  });

  it("never suggests a fee invoice itself, even when it is overdue", async () => {
    await setBusinessRule("flat", 500, 1);
    const parent = await issuedDue(100000, addDaysIso(today, -45));
    const fee = await createLateFeeInvoice(repos, parent.id, "2026-01-01").catch(() => null);
    expect(fee).toBeNull(); // not overdue on 2026-01-01
    const real = await createLateFeeInvoice(repos, parent.id, addDaysIso(today, -20));
    // Evaluate far in the future so the fee invoice is itself overdue and past the threshold.
    const future = addDaysIso(today, 200);
    const ids = (await suggestLateFees(repos, biz.id, future)).map((s) => s.invoice_id);
    expect(ids).not.toContain(real.id);
    expect(ids).not.toContain(parent.id);
  });

  it("uses the reduced balance of a partially paid parent and singular day text", async () => {
    await setBusinessRule("percent", 1000, 1);
    const parent = await issuedDue(100000, addDaysIso(today, -1));
    await recordManualPayment(repos, parent.id, { amount_cents: 50000, paid_date: "2026-04-01" });
    const fee = await createLateFeeInvoice(repos, parent.id, today);
    expect(fee.total_cents).toBe(5000);
    expect(fee.lines[0].description).toBe(`Late fee on #${parent.number} (1 day overdue)`);
  });

  it("rejects ineligible invoices and zero-cent fees (AC10)", async () => {
    await setBusinessRule("percent", 1, 30);
    const tiny = await issuedDue(100, addDaysIso(today, -40));
    await expect(createLateFeeInvoice(repos, tiny.id, today)).rejects.toThrow(ValidationError);
    await setBusinessRule("percent", 150, 30);
    const notYet = await issuedDue(100000, addDaysIso(today, -10));
    await expect(createLateFeeInvoice(repos, notYet.id, today)).rejects.toThrow(ValidationError);
    const paid = await issuedDue(100000, addDaysIso(today, -40));
    await recordManualPayment(repos, paid.id, { amount_cents: 100000, paid_date: "2026-04-01" });
    await expect(createLateFeeInvoice(repos, paid.id, today)).rejects.toThrow(ValidationError);
    await setBusinessRule("none", 0, 30);
    const ruleless = await issuedDue(100000, addDaysIso(today, -40));
    await expect(createLateFeeInvoice(repos, ruleless.id, today)).rejects.toThrow(ValidationError);
  });
});
