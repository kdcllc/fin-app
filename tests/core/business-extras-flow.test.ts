import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_EMAIL_TEMPLATES,
  ValidationError,
  acceptEstimate,
  addDaysIso,
  billUnbilledTime,
  buildCustomerReminderEmail,
  buildMailto,
  buildStatementSpec,
  commitInvoiceXlsxImport,
  computeTotals,
  convertEstimateToInvoice,
  createBusiness,
  createCreditNote,
  createCustomer,
  createDraft,
  createEstimate,
  createLateFeeInvoice,
  createRecurringSchedule,
  createTimeEntry,
  deleteDraft,
  deriveEstimateStatus,
  generateDueRecurringDrafts,
  getBusiness,
  getEstimateDetail,
  getInvoiceDetail,
  insertImportedInvoice,
  issueInvoice,
  lastReminderByInvoice,
  listEstimates,
  listInvoices,
  listRecurringSchedules,
  listTimeEntries,
  markEstimateSent,
  planInvoiceXlsxImportBatch,
  reconcile1099,
  recordManualPayment,
  recordReminder,
  resolveEmailTemplate,
  revenueReport,
  set1099Reported,
  suggestLateFees,
  summarizeUnbilledTime,
  trackerExportRows,
  updateBusiness,
  updateDraft,
  updateRecurringSchedule,
  voidInvoice,
  yearEndIncomeSummary,
  type Business,
  type Customer,
  type InvoiceDetail,
  type InvoiceXlsxFilePlan,
  type NewInvoiceLine,
  type Repositories,
  type TrackerCell,
  type TrackerWorkbook,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

/**
 * Cross-module flows for the business-invoicing extras (estimates, recurring drafts, time log,
 * collections, statements, reports, invoice xlsx import, email) over an in-memory test database
 * with the real migrations. Every date is explicit; the few places the core reads the clock
 * (credit-note issue date) pin it with a fake `Date` built from local-time components.
 */

let t: TestDb;
let repos: Repositories;
let biz: Business;
let alpha: Customer;

function item(description: string, cents: number, quantityMilli = 1000): NewInvoiceLine {
  return {
    kind: "item",
    description,
    quantity_milli: quantityMilli,
    unit_price_cents: cents,
    taxable: true,
  };
}

async function issued(
  cents: number,
  issueDate: string,
  customerId = alpha.id,
): Promise<InvoiceDetail> {
  const draft = await createDraft(repos, {
    business_id: biz.id,
    customer_id: customerId,
    lines: [item("Service", cents)],
  });
  return issueInvoice(repos, draft.id, { issueDate });
}

/** Runs `work` with the clock pinned to local noon of `iso` (credit notes take today's date). */
async function atClock<T>(iso: string, work: () => Promise<T>): Promise<T> {
  const [y, m, d] = iso.split("-").map(Number);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(y, m - 1, d, 12, 0, 0));
  try {
    return await work();
  } finally {
    vi.useRealTimers();
  }
}

beforeEach(async () => {
  t = openTestDb({ newBook: true, modules: ["business"] });
  repos = t.repos;
  biz = await createBusiness(repos, { name: "Acme Studio", payment_terms_days: 30 });
  alpha = await createCustomer(repos, {
    business_id: biz.id,
    name: "Alpha Co",
    default_rate_cents: 10000,
    billing_emails: "ap@alpha.test",
  });
});

afterEach(() => {
  vi.useRealTimers();
  t.close();
});

// ------------------------------------------------------------------ schema 20 smoke

describe("schema 20", () => {
  const NEW_TABLES = [
    "customer_1099",
    "estimate_custom_fields",
    "estimate_documents",
    "estimate_lines",
    "estimates",
    "invoice_reminders",
    "recurring_schedules",
    "time_entries",
  ];
  const tableNames = async (db: TestDb["db"]) =>
    (await db.select<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")).map(
      (row) => row.name,
    );

  it("adds the eight new tables over a version-19 database", async () => {
    // The TS adapter does not set PRAGMA user_version (the Rust runner does; `cargo test` covers
    // it), so the schema step is proven through the database itself.
    const v19 = openTestDb({ upToVersion: 19 });
    try {
      const before = await tableNames(v19.db);
      for (const name of NEW_TABLES) expect(before).not.toContain(name);
    } finally {
      v19.close();
    }
    const after = await tableNames(t.db);
    for (const name of NEW_TABLES) expect(after).toContain(name);
  });
});

// ------------------------------------------------------------------ estimate -> invoice

describe("estimate to invoice", () => {
  const TODAY = "2026-03-10";

  async function sentEstimate(validUntil?: string) {
    const est = await createEstimate(repos, {
      business_id: biz.id,
      customer_id: alpha.id,
      issue_date: "2026-03-02",
      valid_until: validUntil,
      tax_rate_bp: 825,
      lines: [item("Design", 50000), item("Survey", 1234, 7500)],
      custom_fields: [{ label: "PO", value: "42", print_on_invoice: true }],
    });
    return markEstimateSent(repos, est.id, "2026-03-03");
  }

  it("numbers Q-YYYY0001, converts to a draft with identical lines, fields and totals, once", async () => {
    const created = await createEstimate(repos, {
      business_id: biz.id,
      customer_id: alpha.id,
      issue_date: "2026-03-02",
      tax_rate_bp: 825,
      lines: [item("Design", 50000), item("Survey", 1234, 7500)],
      custom_fields: [{ label: "PO", value: "42", print_on_invoice: true }],
    });
    expect(created.number).toBe("Q-20260001");
    expect(created.status).toBe("draft");
    expect(created.lines.map((l) => l.amount_cents)).toEqual([50000, 9255]);
    expect(created.subtotal_cents).toBe(59255);
    expect(created.total_cents).toBe(
      computeTotals(created.lines, {
        tax_rate_bp: 825,
        discount_kind: "none",
        discount_value: 0,
      }).total_cents,
    );

    const sent = await markEstimateSent(repos, created.id, "2026-03-03");
    expect(sent.status).toBe("sent");
    await expect(convertEstimateToInvoice(repos, created.id, TODAY)).resolves.toBeTruthy();
    // converting a sent estimate accepts it on the conversion date
    const after = (await getEstimateDetail(repos, created.id, TODAY))!;
    expect(after.status).toBe("accepted");
    expect(after.accepted_at).toBe(TODAY);

    const invoices = await listInvoices(repos, { business_id: biz.id });
    expect(invoices).toHaveLength(1);
    expect(after.converted_invoice_id).toBe(invoices[0].id);
    const invoice = (await getInvoiceDetail(repos, invoices[0].id))!;
    expect(invoice.status).toBe("draft");
    expect(invoice.number).toBeNull();
    const shape = (l: {
      kind: string;
      description: string;
      quantity_milli: number;
      unit_price_cents: number;
      amount_cents: number;
    }) => [l.kind, l.description, l.quantity_milli, l.unit_price_cents, l.amount_cents];
    expect(invoice.lines.map(shape)).toEqual(created.lines.map(shape));
    expect(invoice.custom_fields.map((f) => [f.label, f.value, f.print_on_invoice])).toEqual([
      ["PO", "42", true],
    ]);
    expect([invoice.subtotal_cents, invoice.tax_cents, invoice.total_cents]).toEqual([
      created.subtotal_cents,
      created.tax_cents,
      created.total_cents,
    ]);
    expect(invoice.tax_cents).toBeGreaterThan(0);

    await expect(convertEstimateToInvoice(repos, created.id, TODAY)).rejects.toThrow(
      /already converted/,
    );
    expect(await listInvoices(repos, { business_id: biz.id })).toHaveLength(1);
  });

  it("converts after an explicit accept, keeping the original accepted date", async () => {
    const sent = await sentEstimate();
    await acceptEstimate(repos, sent.id, "2026-03-05");
    const { estimate, invoice } = await convertEstimateToInvoice(repos, sent.id, TODAY);
    expect(estimate).toMatchObject({
      status: "accepted",
      accepted_at: "2026-03-05",
      converted_invoice_id: invoice.id,
    });
    expect(invoice.status).toBe("draft");
    expect(invoice.total_cents).toBe(sent.total_cents);
    expect(await listInvoices(repos, { business_id: biz.id })).toHaveLength(1);
  });

  it("refuses to convert a draft or declined estimate", async () => {
    const draft = await createEstimate(repos, {
      business_id: biz.id,
      customer_id: alpha.id,
      issue_date: "2026-03-02",
      lines: [item("Design", 50000)],
    });
    await expect(convertEstimateToInvoice(repos, draft.id, TODAY)).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(await listInvoices(repos, { business_id: biz.id })).toHaveLength(0);
  });

  it("derives expired only when today is strictly after valid_until", async () => {
    const est = await sentEstimate("2026-03-10");
    expect(deriveEstimateStatus("sent", "2026-03-10", "2026-03-10")).toBe("sent");
    expect(deriveEstimateStatus("sent", "2026-03-10", "2026-03-11")).toBe("expired");
    expect(deriveEstimateStatus("accepted", "2026-03-10", "2026-04-01")).toBe("accepted");

    const onEdge = await listEstimates(repos, { business_id: biz.id }, "2026-03-10");
    expect(onEdge.map((e) => [e.id, e.display_status])).toEqual([[est.id, "sent"]]);
    const dayAfter = await listEstimates(repos, { business_id: biz.id }, "2026-03-11");
    expect(dayAfter.map((e) => [e.id, e.display_status])).toEqual([[est.id, "expired"]]);
    // the stored status never changes
    expect((await getEstimateDetail(repos, est.id, "2026-03-11"))!.status).toBe("sent");

    await acceptEstimate(repos, est.id, "2026-03-09");
    const accepted = await listEstimates(repos, { business_id: biz.id }, "2026-06-01");
    expect(accepted[0].display_status).toBe("accepted");
  });
});

// ------------------------------------------------------------------ recurring catch-up

describe("recurring catch-up", () => {
  async function monthlySource() {
    const draft = await createDraft(repos, {
      business_id: biz.id,
      customer_id: alpha.id,
      period_start: "2026-01-01",
      period_end: "2026-01-31",
      lines: [item("Retainer", 100000)],
    });
    return issueInvoice(repos, draft.id, { issueDate: "2026-01-31" });
  }

  it("creates one draft per elapsed calendar month, then none on a second run", async () => {
    const source = await monthlySource();
    const schedule = await createRecurringSchedule(repos, {
      source_invoice_id: source.id,
      frequency: "monthly",
      next_run_date: "2026-02-01",
    });

    const first = await generateDueRecurringDrafts(repos, "2026-04-15");
    expect(first.skipped).toEqual([]);
    expect(first.created).toHaveLength(3);
    expect(first.created.map((c) => c.period_start)).toEqual([
      "2026-02-01",
      "2026-03-01",
      "2026-04-01",
    ]);
    const details = await Promise.all(
      first.created.map((c) => getInvoiceDetail(repos, c.invoice_id)),
    );
    expect(details.map((d) => [d!.period_start, d!.period_end])).toEqual([
      ["2026-02-01", "2026-02-28"],
      ["2026-03-01", "2026-03-31"],
      ["2026-04-01", "2026-04-30"],
    ]);
    for (const d of details) {
      expect(d!.status).toBe("draft");
      expect(d!.number).toBeNull();
      expect(d!.recurring_schedule_id).toBe(schedule.id);
      expect(d!.total_cents).toBe(100000);
    }
    expect(details.map((d) => d!.issue_date)).toEqual(["2026-02-01", "2026-03-01", "2026-04-01"]);

    const second = await generateDueRecurringDrafts(repos, "2026-04-15");
    expect(second.created).toEqual([]);
    expect(await listInvoices(repos, { business_id: biz.id })).toHaveLength(4);
    const [stored] = await listRecurringSchedules(repos, biz.id);
    expect(stored.next_run_date).toBe("2026-05-01");
  });

  it("generates nothing for a paused schedule and catches up after it resumes", async () => {
    const source = await monthlySource();
    const schedule = await createRecurringSchedule(repos, {
      source_invoice_id: source.id,
      frequency: "monthly",
      next_run_date: "2026-02-01",
    });
    await updateRecurringSchedule(repos, schedule.id, { active: false });
    const paused = await generateDueRecurringDrafts(repos, "2026-04-15");
    expect(paused.created).toEqual([]);
    expect(await listInvoices(repos, { business_id: biz.id })).toHaveLength(1);

    await updateRecurringSchedule(repos, schedule.id, { active: true });
    const resumed = await generateDueRecurringDrafts(repos, "2026-04-15");
    expect(resumed.created).toHaveLength(3);
  });

  it("deleting the source invoice cascades the schedule away", async () => {
    const source = await createDraft(repos, {
      business_id: biz.id,
      customer_id: alpha.id,
      lines: [item("Retainer", 5000)],
    });
    await createRecurringSchedule(repos, {
      source_invoice_id: source.id,
      frequency: "weekly",
      next_run_date: "2026-02-01",
    });
    expect(await listRecurringSchedules(repos, biz.id)).toHaveLength(1);
    await deleteDraft(repos, source.id);
    expect(await listRecurringSchedules(repos, biz.id)).toEqual([]);
  });
});

// ------------------------------------------------------------------ time log -> bill

describe("time log to bill", () => {
  async function entry(date: string, hoursMilli: number, description: string, rate?: number) {
    return createTimeEntry(repos, {
      business_id: biz.id,
      customer_id: alpha.id,
      work_date: date,
      hours_milli: hoursMilli,
      description,
      rate_cents: rate ?? null,
    });
  }

  it("bills entries up to `through` as hourly lines, appends to the draft, and frees entries on delete", async () => {
    await entry("2026-03-02", 1500, "Kickoff");
    await entry("2026-03-03", 2000, "Build", 12500);
    await entry("2026-03-04", 500, "Review");
    await entry("2026-03-10", 1000, "Later");

    const through = await billUnbilledTime(repos, alpha.id, { through: "2026-03-05" });
    const draft = through.invoice;
    expect(draft.status).toBe("draft");
    expect(
      draft.lines.map((l) => [l.kind, l.service_date, l.quantity_milli, l.unit_price_cents]),
    ).toEqual([
      ["hourly", "2026-03-02", 1500, 10000],
      ["hourly", "2026-03-03", 2000, 12500],
      ["hourly", "2026-03-04", 500, 10000],
    ]);
    expect(draft.lines.map((l) => l.amount_cents)).toEqual([15000, 25000, 5000]);
    expect(draft.subtotal_cents).toBe(45000);
    expect([draft.period_start, draft.period_end]).toEqual(["2026-03-02", "2026-03-04"]);

    let entries = await listTimeEntries(repos, { business_id: biz.id });
    const byDescription = (d: string) => entries.find((e) => e.description === d)!;
    expect(through.billed_entry_ids).toHaveLength(3);
    for (const d of ["Kickoff", "Build", "Review"]) {
      expect(byDescription(d).invoice_id).toBe(draft.id);
    }
    expect(byDescription("Later").invoice_id).toBeNull();

    // billing into the existing draft appends and widens the period
    const appended = await billUnbilledTime(repos, alpha.id, { draftInvoiceId: draft.id });
    expect(appended.invoice.id).toBe(draft.id);
    expect(appended.invoice.lines).toHaveLength(4);
    expect(appended.invoice.subtotal_cents).toBe(55000);
    expect(appended.invoice.period_end).toBe("2026-03-10");

    // editing the draft afterwards keeps every entry billed to it
    await updateDraft(repos, draft.id, { notes: "Thanks" });
    entries = await listTimeEntries(repos, { business_id: biz.id });
    expect(entries.map((e) => e.invoice_id)).toEqual([draft.id, draft.id, draft.id, draft.id]);
    expect(await summarizeUnbilledTime(repos, biz.id)).toEqual([]);

    // deleting the draft frees them again
    await deleteDraft(repos, draft.id);
    entries = await listTimeEntries(repos, { business_id: biz.id });
    expect(entries).toHaveLength(4);
    expect(entries.every((e) => e.invoice_id === null)).toBe(true);
    expect(await summarizeUnbilledTime(repos, biz.id)).toEqual([
      expect.objectContaining({
        customer_id: alpha.id,
        entries: 4,
        hours_milli: 5000,
        amount_cents: 55000,
      }),
    ]);
  });

  it("refuses to bill when nothing is unbilled", async () => {
    await expect(billUnbilledTime(repos, alpha.id)).rejects.toThrow(/no unbilled time/);
  });
});

// ------------------------------------------------------------------ reminders and late fees

describe("reminders and late fees", () => {
  const TODAY = "2026-12-11";
  /** Issued so that it is exactly `daysOverdue` days past due on TODAY (30-day terms). */
  const overdueInvoice = (cents: number, daysOverdue: number, customerId = alpha.id) =>
    issued(cents, addDaysIso(TODAY, -(30 + daysOverdue)), customerId);

  it("records a reminder and lists the overdue invoice in the customer email", async () => {
    const inv = await overdueInvoice(33333, 10);
    const rec = await recordReminder(repos, inv.id, TODAY, "  phoned first ");
    expect(rec).toMatchObject({ invoice_id: inv.id, reminded_at: TODAY, note: "phoned first" });
    expect((await lastReminderByInvoice(repos, [inv.id])).get(inv.id)?.reminded_at).toBe(TODAY);
    await recordReminder(repos, inv.id, addDaysIso(TODAY, 3));
    expect((await lastReminderByInvoice(repos, [inv.id])).get(inv.id)?.reminded_at).toBe(
      addDaysIso(TODAY, 3),
    );
    expect((await lastReminderByInvoice(repos, [])).size).toBe(0);

    const email = await buildCustomerReminderEmail(repos, alpha.id, TODAY);
    expect(email.invoice_ids).toEqual([inv.id]);
    expect(email.to).toEqual(["ap@alpha.test"]);
    expect(email.body).toContain(`#${inv.number}`);
    expect(email.body).toContain("10 days overdue");
    expect(email.body).toContain("$333.33");
    expect(email.mailto.startsWith("mailto:ap@alpha.test?")).toBe(true);
    expect(decodeURIComponent(email.mailto)).toContain(`#${inv.number}`);
  });

  it("rejects reminders for paid invoices", async () => {
    const inv = await overdueInvoice(10000, 5);
    await recordManualPayment(repos, inv.id, { amount_cents: 10000, paid_date: TODAY });
    await expect(recordReminder(repos, inv.id, TODAY)).rejects.toThrow(/open invoices/);
    expect((await lastReminderByInvoice(repos, [inv.id])).size).toBe(0);
  });

  it("includes the after_days boundary day and excludes the day before", async () => {
    await updateBusiness(repos, biz.id, {
      late_fee_kind: "flat",
      late_fee_value: 2500,
      late_fee_after_days: 10,
    });
    const beta = await createCustomer(repos, { business_id: biz.id, name: "Beta LLC" });
    const onDay = await overdueInvoice(10000, 10);
    const dayBefore = await overdueInvoice(10000, 9, beta.id);
    const suggestions = await suggestLateFees(repos, biz.id, TODAY);
    expect(suggestions.map((s) => [s.invoice_id, s.fee_cents, s.days_overdue])).toEqual([
      [onDay.id, 2500, 10],
    ]);
    expect(suggestions.some((s) => s.invoice_id === dayBefore.id)).toBe(false);
    // one day later the second invoice reaches the boundary
    const later = await suggestLateFees(repos, biz.id, addDaysIso(TODAY, 1));
    expect(later.map((s) => s.invoice_id).sort()).toEqual([onDay.id, dayBefore.id].sort());
  });

  it("rounds a percent fee half away from zero ($333.33 x 1.5% = $5.00)", async () => {
    await updateBusiness(repos, biz.id, {
      late_fee_kind: "percent",
      late_fee_value: 150,
      late_fee_after_days: 0,
    });
    const inv = await overdueInvoice(33333, 10);
    const [suggestion] = await suggestLateFees(repos, biz.id, TODAY);
    expect(suggestion.fee_cents).toBe(500); // 499.995 cents of fee rounds up, not down to 499
    const fee = await createLateFeeInvoice(repos, inv.id, TODAY);
    expect(fee.total_cents).toBe(500);
    expect(fee.status).toBe("sent");
    expect(fee.late_fee_for_invoice_id).toBe(inv.id);
  });

  it("allows one fee per invoice until the fee invoice is voided", async () => {
    await updateBusiness(repos, biz.id, {
      late_fee_kind: "flat",
      late_fee_value: 2500,
      late_fee_after_days: 5,
    });
    const inv = await overdueInvoice(10000, 8);
    const fee = await createLateFeeInvoice(repos, inv.id, TODAY);
    expect(fee.total_cents).toBe(2500);
    expect(await suggestLateFees(repos, biz.id, TODAY)).toEqual([]);
    await expect(createLateFeeInvoice(repos, inv.id, TODAY)).rejects.toThrow(
      /late fee already exists/,
    );
    expect(
      (await listInvoices(repos, { business_id: biz.id })).filter(
        (i) => i.late_fee_for_invoice_id === inv.id,
      ),
    ).toHaveLength(1);

    await voidInvoice(repos, fee.id, "billing error");
    expect((await suggestLateFees(repos, biz.id, TODAY)).map((s) => s.invoice_id)).toEqual([
      inv.id,
    ]);
    const second = await createLateFeeInvoice(repos, inv.id, TODAY);
    expect(second.id).not.toBe(fee.id);
    expect(second.total_cents).toBe(2500);
  });
});

// ------------------------------------------------------------------ statement

describe("customer statement", () => {
  const ASOF = "2026-12-11";

  it("totals open balances into five aging buckets and windows payments at 90 days", async () => {
    // 30-day terms: due = issue + 30, days overdue = ASOF - due
    const a = await issued(10000, "2026-12-01"); // due 12-31: current
    const b = await issued(20000, addDaysIso(ASOF, -50)); // 20 days overdue
    const c = await issued(30000, addDaysIso(ASOF, -75)); // 45 days overdue
    const d = await issued(40000, addDaysIso(ASOF, -105)); // 75 days overdue
    const e = await issued(50000, addDaysIso(ASOF, -150)); // 120 days overdue
    await recordManualPayment(repos, b.id, { amount_cents: 5000, paid_date: "2026-11-30" });
    await recordManualPayment(repos, e.id, {
      amount_cents: 7000,
      paid_date: addDaysIso(ASOF, -90), // day 90 is inside the window
    });
    await recordManualPayment(repos, e.id, {
      amount_cents: 3000,
      paid_date: addDaysIso(ASOF, -91), // day 91 is outside
    });
    await atClock("2026-12-05", () =>
      createCreditNote(repos, c.id, { amount_cents: 10000, description: "Goodwill" }),
    );

    const spec = await buildStatementSpec(repos, alpha.id, { asOf: ASOF });
    // oldest due date first: e (120 days), d (75), c (45), b (20), a (current)
    expect(spec.openInvoices.map((r) => [r.number, r.balanceCents])).toEqual([
      [e.number, 40000],
      [d.number, 40000],
      [c.number, 20000],
      [b.number, 15000],
      [a.number, 10000],
    ]);
    expect(spec.aging.map((x) => [x.label, x.amountCents])).toEqual([
      ["Current", 10000],
      ["1-30", 15000],
      ["31-60", 20000],
      ["61-90", 40000],
      ["90+", 40000],
    ]);
    expect(spec.totalDueCents).toBe(125000);
    expect(spec.totalDueCents).toBe(spec.openInvoices.reduce((s, r) => s + r.balanceCents, 0));
    expect(spec.paymentsSince).toBe(addDaysIso(ASOF, -90));
    expect(spec.recentPayments.map((p) => [p.paidDate, p.amountCents]).sort()).toEqual(
      [
        ["2026-11-30", 5000],
        [addDaysIso(ASOF, -90), 7000],
      ].sort(),
    );
    expect(spec.recentPayments.some((p) => p.amountCents === 3000)).toBe(false);
  });

  it("drops a fully credited or paid invoice from the open list", async () => {
    const inv = await issued(10000, "2026-12-01");
    await atClock("2026-12-05", () =>
      createCreditNote(repos, inv.id, { amount_cents: 10000, description: "Cancelled" }),
    );
    const spec = await buildStatementSpec(repos, alpha.id, { asOf: ASOF });
    expect(spec.openInvoices).toEqual([]);
    expect(spec.totalDueCents).toBe(0);
  });
});

// ------------------------------------------------------------------ reports

describe("business reports", () => {
  let beta: Customer;
  let i1: InvoiceDetail;
  let i2: InvoiceDetail;
  let i3: InvoiceDetail;
  let i4: InvoiceDetail;

  beforeEach(async () => {
    beta = await createCustomer(repos, { business_id: biz.id, name: "Beta LLC" });
    i1 = await issued(100000, "2026-01-10");
    i2 = await issued(50000, "2026-02-10");
    i3 = await issued(80000, "2026-02-15", beta.id);
    i4 = await issued(30000, "2026-02-20", beta.id);
    await recordManualPayment(repos, i1.id, { amount_cents: 60000, paid_date: "2026-02-05" });
    await recordManualPayment(repos, i2.id, { amount_cents: 50000, paid_date: "2026-03-05" });
    await recordManualPayment(repos, i4.id, { amount_cents: 30000, paid_date: "2026-03-05" });
    await atClock("2026-03-10", () =>
      createCreditNote(repos, i1.id, { amount_cents: 10000, description: "Discount" }),
    );
  });

  it("revenue: invoiced, credited, net and collected by month and by customer", async () => {
    const byMonth = await revenueReport(repos, biz.id, { year: 2026, groupBy: "month" });
    expect(byMonth.rows).toHaveLength(12);
    const pick = (key: string) => byMonth.rows.find((r) => r.key === key)!;
    expect(pick("2026-01")).toMatchObject({ invoiced_cents: 100000, collected_cents: 0 });
    expect(pick("2026-02")).toMatchObject({ invoiced_cents: 160000, collected_cents: 60000 });
    expect(pick("2026-03")).toMatchObject({
      invoiced_cents: 0,
      credited_cents: 10000,
      net_invoiced_cents: -10000,
      collected_cents: 80000,
    });
    expect(byMonth.totals).toEqual({
      invoiced_cents: 260000,
      credited_cents: 10000,
      net_invoiced_cents: 250000,
      collected_cents: 140000,
    });

    const byCustomer = await revenueReport(repos, biz.id, { year: 2026, groupBy: "customer" });
    expect(
      byCustomer.rows.map((r) => [
        r.label,
        r.invoiced_cents,
        r.credited_cents,
        r.net_invoiced_cents,
        r.collected_cents,
      ]),
    ).toEqual([
      ["Alpha Co", 150000, 10000, 140000, 110000],
      ["Beta LLC", 110000, 0, 110000, 30000],
    ]);
    expect(byCustomer.totals).toEqual(byMonth.totals);
  });

  it("1099: reported vs collected difference, upsert keeps one row, null clears it", async () => {
    await set1099Reported(repos, alpha.id, 2026, 120000);
    let report = await reconcile1099(repos, biz.id, 2026);
    const row = report.rows.find((r) => r.customer_id === alpha.id)!;
    expect(row).toMatchObject({
      reported_cents: 120000,
      collected_cents: 110000,
      difference_cents: 10000,
    });
    // Beta collected money but reported nothing: a null difference
    expect(report.rows.find((r) => r.customer_id === beta.id)).toMatchObject({
      reported_cents: null,
      collected_cents: 30000,
      difference_cents: null,
    });

    await set1099Reported(repos, alpha.id, 2026, 110000);
    report = await reconcile1099(repos, biz.id, 2026);
    expect(report.rows.find((r) => r.customer_id === alpha.id)!.difference_cents).toBe(0);
    const stored = await t.db.select<{ reported_cents: number }>(
      "SELECT reported_cents FROM customer_1099",
    );
    expect(stored).toEqual([{ reported_cents: 110000 }]);

    await set1099Reported(repos, alpha.id, 2026, null);
    expect(await t.db.select("SELECT * FROM customer_1099")).toEqual([]);
    await expect(set1099Reported(repos, alpha.id, 2026, -1)).rejects.toBeInstanceOf(
      ValidationError,
    );
  });

  it("year-end income total equals the revenue collected total", async () => {
    const summary = await yearEndIncomeSummary(repos, biz.id, 2026);
    const revenue = await revenueReport(repos, biz.id, { year: 2026, groupBy: "month" });
    expect(summary.total_cents).toBe(140000);
    expect(summary.total_cents).toBe(revenue.totals.collected_cents);
    expect(summary.rows.map((r) => [r.customer_name, r.collected_cents, r.payment_count])).toEqual([
      ["Alpha Co", 110000, 2],
      ["Beta LLC", 30000, 1],
    ]);
  });

  it("tracker export puts the deposit only on the last row of a deposit group", async () => {
    const layout = await trackerExportRows(repos, biz.id, 2026);
    expect(
      layout.rows.map((r) => [r.invoice_date, r.amount_cents, r.paid_date, r.deposit_cents]),
    ).toEqual([
      ["2026-01-10", 100000, null, null], // i1 is still open (paid 600 + credit 100 of 1000)
      ["2026-02-10", 50000, "2026-03-05", null], // i2 settles on 03-05 with i4
      ["2026-02-15", 80000, null, null], // i3 unpaid
      ["2026-02-20", 30000, "2026-03-05", 80000], // i4 is last of the group: 500 + 300
    ]);
    expect(layout.rows.map((r) => r.number)).toEqual([i1.number, i2.number, i3.number, i4.number]);
    expect(layout.total_invoiced_cents).toBe(260000);
    expect(layout.total_deposited_cents).toBe(80000);
    expect(layout.unpaid_cents).toBe(110000); // i1 300 + i3 800
  });
});

// ------------------------------------------------------------------ invoice xlsx import

describe("invoice xlsx import", () => {
  /** One invoice in the default template layout: 2 h at $100 = $200. */
  function workbook(opts: {
    number?: string;
    externalId?: string;
    rate?: string;
    stray?: Array<[number, number, string]>;
  }): TrackerWorkbook {
    const cells: TrackerCell[] = [];
    const str = (row: number, col: number, text: string) =>
      cells.push({ row, col, kind: "string", text, isoDate: null, formula: null });
    const num = (row: number, col: number, text: string) =>
      cells.push({ row, col, kind: "number", text, isoDate: null, formula: null });
    const date = (row: number, col: number, iso: string) =>
      cells.push({ row, col, kind: "date", text: "46000", isoDate: iso, formula: null });
    str(2, 3, "Date");
    date(2, 4, "2026-01-15");
    if (opts.number !== undefined) {
      str(3, 3, "Invoice #");
      num(3, 4, opts.number);
    }
    if (opts.externalId) {
      str(4, 3, "Customer ID");
      str(4, 4, opts.externalId);
    }
    str(8, 3, "Rate");
    if (opts.rate === "abc") str(8, 4, "abc");
    else num(8, 4, opts.rate ?? "100");
    str(11, 1, "Date");
    str(11, 2, "Description");
    str(11, 3, "Hours");
    str(11, 4, "Amount");
    date(12, 1, "2026-01-10");
    str(12, 2, "Consulting");
    num(12, 3, "2");
    num(12, 4, "200");
    str(14, 3, "Total");
    num(14, 4, "200");
    for (const [r, c, text] of opts.stray ?? []) str(r, c, text);
    return { fileSha256: "0".repeat(64), sheets: [{ name: "Invoice", cells }] };
  }

  const nonEmpty = (wb: TrackerWorkbook) =>
    wb.sheets.flatMap((s) => s.cells).filter((c) => c.text.trim() !== "" || c.formula !== null)
      .length;

  async function plans(): Promise<{ plans: InvoiceXlsxFilePlan[]; books: TrackerWorkbook[] }> {
    await createCustomer(repos, { business_id: biz.id, name: "Globex", external_id: "GLX" });
    await insertImportedInvoice(repos, {
      business_id: biz.id,
      customer_id: alpha.id,
      number: "20260003",
      issue_date: "2025-12-01",
      due_date: "2025-12-31",
      sent_at: "2025-12-01",
      amount_cents: 1000,
      line_description: "Old",
      source_ref: "pre",
    });
    const books = [
      workbook({ number: "20260007", externalId: "GLX" }),
      workbook({
        number: "20260009",
        externalId: "GLX",
        rate: "abc",
        stray: [[20, 0, "stray note"]],
      }),
      workbook({ number: "20260003", externalId: "GLX" }), // duplicate of the existing invoice
      workbook({ externalId: "GLX" }), // no invoice number at all
    ];
    const out = await planInvoiceXlsxImportBatch(
      repos,
      books.map((workbook, i) => ({ sourcePath: `/in/${i}.xlsx`, workbook })),
      { businessId: biz.id },
    );
    return { plans: out, books };
  }

  it("conserves every non-empty cell as a field or an unparsed cell", async () => {
    const { plans: out, books } = await plans();
    out.forEach((plan, i) => {
      expect(plan.fields.length + plan.unparsed_cells.length).toBe(nonEmpty(books[i]));
    });
    // the malformed rate and the stray note are surfaced, not dropped
    const surfaced = out[1].unparsed_cells.map((c) => [c.row, c.col, c.text, c.reason]);
    expect(surfaced).toContainEqual([8, 4, "abc", "not a positive money amount"]);
    expect(surfaced).toContainEqual([20, 0, "stray note", "unrecognised cell"]);
    expect(out.map((p) => p.status)).toEqual(["new", "new", "duplicate", "unparsed"]);
  });

  it("commits manual_backfill invoices with verbatim numbers, skips the rest and raises numbering", async () => {
    const { plans: out } = await plans();
    const before = await getBusiness(repos, biz.id);
    const result = await commitInvoiceXlsxImport(repos, biz.id, out);

    expect(result.created.map((c) => c.number)).toEqual(["20260007", "20260009"]);
    expect(result.skipped.map((s) => [s.source_path, s.reason])).toEqual([
      ["/in/2.xlsx", "duplicate_number"],
      ["/in/3.xlsx", "unparsed"],
    ]);
    for (const created of result.created) {
      const detail = (await getInvoiceDetail(repos, created.invoice_id))!;
      expect(detail).toMatchObject({
        number: created.number,
        source: "manual_backfill",
        status: "sent",
        issue_date: "2026-01-15",
        total_cents: 20000,
      });
    }
    // nothing else was written: the existing invoice plus the two imports
    const all = await listInvoices(repos, { business_id: biz.id });
    expect(all.map((i) => i.number).sort()).toEqual(["20260003", "20260007", "20260009"]);

    expect(result.next_seq).toBe(10); // one past the highest imported sequence (…0009)
    expect(result.next_seq).toBeGreaterThan(before!.next_seq);
    expect((await getBusiness(repos, biz.id))!.next_seq).toBe(10);
  });
});

// ------------------------------------------------------------------ email

describe("email", () => {
  it("percent-encodes & ? # space é and normalises newlines to CRLF (RFC 6068)", () => {
    const url = buildMailto({
      to: ["ap@alpha.test"],
      subject: "Q&A? #1 café",
      body: "line one\nline two\r\nline three",
    });
    expect(url).toBe(
      "mailto:ap@alpha.test?subject=Q%26A%3F%20%231%20caf%C3%A9" +
        "&body=line%20one%0D%0Aline%20two%0D%0Aline%20three",
    );
    expect(() => buildMailto({ to: ["a@b.test, c@d.test"], subject: "s", body: "b" })).toThrow(
      ValidationError,
    );
  });

  it("falls back to the default templates when the columns are NULL or blank", async () => {
    expect(biz.invoice_email_subject).toBeNull();
    expect(resolveEmailTemplate(biz, "invoice")).toEqual(DEFAULT_EMAIL_TEMPLATES.invoice);
    expect(resolveEmailTemplate(biz, "reminder")).toEqual(DEFAULT_EMAIL_TEMPLATES.reminder);
    expect(resolveEmailTemplate(biz, "estimate")).toEqual(DEFAULT_EMAIL_TEMPLATES.estimate);

    const custom = await updateBusiness(repos, biz.id, {
      reminder_email_subject: "Pay up {number}",
      reminder_email_body: "   ",
    });
    expect(resolveEmailTemplate(custom, "reminder")).toEqual({
      subject: "Pay up {number}",
      body: DEFAULT_EMAIL_TEMPLATES.reminder.body,
    });
  });
});
