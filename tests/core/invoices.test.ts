import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ValidationError,
  buildRenderSpec,
  createBusiness,
  createCreditNote,
  createCustomer,
  createDraft,
  deleteDraft,
  duplicateInvoice,
  findExistingNumbers,
  getBusiness,
  getInvoiceDetail,
  insertImportedInvoice,
  listInvoicePaymentsWithDeposits,
  issueInvoice,
  listInvoices,
  markSent,
  recordInvoiceDocument,
  saveCustomFields,
  updateBusiness,
  updateCustomer,
  updateDraft,
  voidInvoice,
  writeOffInvoice,
  type Business,
  type Customer,
  type NewInvoiceLine,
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
  biz = await createBusiness(repos, { name: "Acme Consulting" });
  cust = await createCustomer(repos, { business_id: biz.id, name: "Globex", external_id: "GLB" });
});
afterEach(() => t.close());

const item = (cents: number, extra: Partial<NewInvoiceLine> = {}): NewInvoiceLine => ({
  kind: "item",
  description: "Service",
  quantity_milli: 1000,
  unit_price_cents: cents,
  ...extra,
});

async function draft(cents = 10000, extra: Record<string, unknown> = {}) {
  return createDraft(repos, {
    business_id: biz.id,
    customer_id: cust.id,
    lines: [item(cents)],
    ...extra,
  });
}

async function issued(cents = 10000, issueDate = "2026-03-10", customerId = cust.id) {
  const d = await createDraft(repos, {
    business_id: biz.id,
    customer_id: customerId,
    lines: [item(cents)],
  });
  return issueInvoice(repos, d.id, { issueDate });
}

function today(): string {
  const n = new Date();
  return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, "0")}-${String(n.getDate()).padStart(2, "0")}`;
}

async function addPayment(invoiceId: number, cents: number) {
  await t.db.execute(
    "INSERT INTO invoice_payments (invoice_id, amount_cents, paid_date, source) VALUES (?, ?, '2026-04-01', 'manual')",
    [invoiceId, cents],
  );
}

describe("drafts", () => {
  it("applies defaults from customer and business and stores a totals snapshot", async () => {
    await updateBusiness(repos, biz.id, { default_tax_rate_bp: 1000, payment_terms_days: 14 });
    await updateBusiness(repos, biz.id, { default_notes: "Pay promptly" });
    await updateCustomer(repos, cust.id, { default_rate_cents: 15000, line_prefix: "Dev work" });
    const d = await createDraft(repos, {
      business_id: biz.id,
      customer_id: cust.id,
      lines: [
        { kind: "hourly", description: "", quantity_milli: 2000, unit_price_cents: 15000 },
        item(5000, { description: "Hosting", taxable: false }),
      ],
    });
    expect(d.status).toBe("draft");
    expect(d.display_status).toBe("draft");
    expect(d.number).toBeNull();
    expect(d.hourly_rate_cents).toBe(15000);
    expect(d.tax_rate_bp).toBe(1000);
    expect(d.notes).toBe("Pay promptly");
    expect(d.terms_text).toBeTruthy();
    expect(d.lines.map((l) => l.description)).toEqual(["Dev work", "Hosting"]);
    expect(d.lines.map((l) => l.sort_order)).toEqual([0, 1]);
    expect(d.lines.map((l) => l.amount_cents)).toEqual([30000, 5000]);
    expect(d.subtotal_cents).toBe(35000);
    expect(d.tax_cents).toBe(3000);
    expect(d.total_cents).toBe(38000);
    expect(d.balance_cents).toBe(38000);
    expect(d.customer_name).toBe("Globex");
  });

  it("explicit input overrides defaults and custom fields are stored", async () => {
    const d = await draft(10000, {
      tax_rate_bp: 0,
      notes: "mine",
      terms_text: "Net 5",
      custom_fields: [{ label: "PO", value: "123" }],
    });
    expect(d.notes).toBe("mine");
    expect(d.terms_text).toBe("Net 5");
    expect(d.custom_fields.map((f) => [f.label, f.value, f.print_on_invoice])).toEqual([
      ["PO", "123", true],
    ]);
  });

  it("rejects bad input", async () => {
    await expect(
      createDraft(repos, { business_id: 999, customer_id: cust.id }),
    ).rejects.toBeInstanceOf(ValidationError);
    const other = await createBusiness(repos, { name: "Other" });
    await expect(
      createDraft(repos, { business_id: other.id, customer_id: cust.id }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      createDraft(repos, {
        business_id: biz.id,
        customer_id: cust.id,
        lines: [item(100, { quantity_milli: 1.5 })],
      }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      createDraft(repos, { business_id: biz.id, customer_id: cust.id, number: "X1" }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("updateDraft replaces lines and recomputes totals", async () => {
    const d = await draft(10000);
    const u = await updateDraft(repos, d.id, {
      lines: [item(2500), item(2500, { description: "B" })],
      discount_kind: "amount",
      discount_value: 1000,
    });
    expect(u.lines).toHaveLength(2);
    expect(u.subtotal_cents).toBe(5000);
    expect(u.discount_cents).toBe(1000);
    expect(u.total_cents).toBe(4000);
    const v = await updateDraft(repos, d.id, { tax_rate_bp: 1000 });
    expect(v.tax_cents).toBe(400);
    expect(v.lines).toHaveLength(2);
  });

  it("only allows notes edits on issued invoices", async () => {
    const inv = await issued();
    const u = await updateDraft(repos, inv.id, { notes: "late note" });
    expect(u.notes).toBe("late note");
    await expect(updateDraft(repos, inv.id, { tax_rate_bp: 5 })).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(updateDraft(repos, inv.id, { lines: [item(1)] })).rejects.toBeInstanceOf(
      ValidationError,
    );
    const voided = await voidInvoice(repos, inv.id, "oops");
    await expect(updateDraft(repos, voided.id, { notes: "x" })).rejects.toBeInstanceOf(
      ValidationError,
    );
  });

  it("deleteDraft deletes drafts only and cascades lines", async () => {
    const d = await draft();
    await deleteDraft(repos, d.id);
    expect(await getInvoiceDetail(repos, d.id)).toBeNull();
    const lines = await t.db.select("SELECT id FROM invoice_lines WHERE invoice_id = ?", [d.id]);
    expect(lines).toHaveLength(0);
    const inv = await issued();
    await expect(deleteDraft(repos, inv.id)).rejects.toBeInstanceOf(ValidationError);
    const backfill = await draft(1000, { source: "manual_backfill", number: "OLD-1" });
    await expect(deleteDraft(repos, backfill.id)).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("issueInvoice", () => {
  it("assigns sequential numbers, due date from terms, and null sent_at", async () => {
    const a = await issued(10000, "2026-03-10");
    const b = await issued(10000, "2026-03-11");
    expect(a.number).toBe("20260001");
    expect(b.number).toBe("20260002");
    expect(a.status).toBe("sent");
    expect(a.sent_at).toBeNull();
    expect(a.issue_date).toBe("2026-03-10");
    expect(a.due_date).toBe("2026-04-09");
    expect((await getBusiness(repos, biz.id))?.next_seq).toBe(3);
  });

  it("uses customer terms when set", async () => {
    await updateCustomer(repos, cust.id, { payment_terms_days: 10 });
    const a = await issued(10000, "2026-03-10");
    expect(a.due_date).toBe("2026-03-20");
  });

  it("resets the sequence on a new year and keeps the stored counter for past years", async () => {
    await issued(100, "2026-03-10");
    await issued(100, "2026-03-11");
    const next = await issued(100, "2027-01-05");
    expect(next.number).toBe("20270001");
    let b = await getBusiness(repos, biz.id);
    expect([b?.next_seq, b?.seq_year]).toEqual([2, 2027]);
    // a backfilled earlier year never lowers the counter
    const past = await issued(100, "2026-12-30");
    expect(past.number).toBe("20260003");
    b = await getBusiness(repos, biz.id);
    expect([b?.next_seq, b?.seq_year]).toEqual([2, 2027]);
  });

  it("keeps counting when yearly reset is off", async () => {
    await updateBusiness(repos, biz.id, { number_pattern: "INV-{SEQ:3}", seq_reset_yearly: false });
    expect((await issued(100, "2026-03-10")).number).toBe("INV-001");
    expect((await issued(100, "2027-03-10")).number).toBe("INV-002");
  });

  it("skips numbers that already exist", async () => {
    await insertImportedInvoice(repos, {
      business_id: biz.id,
      customer_id: cust.id,
      number: "20260001",
      issue_date: "2026-01-02",
      due_date: "2026-02-01",
      sent_at: "2026-01-02",
      amount_cents: 500,
      line_description: "old",
      source_ref: "tracker:1",
    });
    await insertImportedInvoice(repos, {
      business_id: biz.id,
      customer_id: cust.id,
      number: "20260002",
      issue_date: "2026-01-03",
      due_date: "2026-02-02",
      sent_at: "2026-01-03",
      amount_cents: 500,
      line_description: "old",
      source_ref: "tracker:2",
    });
    const a = await issued(100, "2026-03-10");
    expect(a.number).toBe("20260003");
    expect((await getBusiness(repos, biz.id))?.next_seq).toBe(4);
  });

  it("honors a unique number override without bumping the counter", async () => {
    const d = await draft();
    const a = await issueInvoice(repos, d.id, {
      issueDate: "2026-03-10",
      numberOverride: "CUSTOM-9",
    });
    expect(a.number).toBe("CUSTOM-9");
    expect((await getBusiness(repos, biz.id))?.next_seq).toBe(1);
    const d2 = await draft();
    await expect(issueInvoice(repos, d2.id, { numberOverride: "CUSTOM-9" })).rejects.toBeInstanceOf(
      ValidationError,
    );
    const still = await getInvoiceDetail(repos, d2.id);
    expect(still?.status).toBe("draft");
    expect(still?.number).toBeNull();
  });

  it("defaults the issue date to today", async () => {
    const d = await draft();
    const a = await issueInvoice(repos, d.id);
    const today = new Date();
    const iso = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
    expect(a.issue_date).toBe(iso);
  });

  it("rejects empty, zero-total and already issued invoices", async () => {
    const empty = await createDraft(repos, { business_id: biz.id, customer_id: cust.id });
    await expect(issueInvoice(repos, empty.id)).rejects.toBeInstanceOf(ValidationError);
    const zero = await draft(0);
    await expect(issueInvoice(repos, zero.id)).rejects.toBeInstanceOf(ValidationError);
    const a = await issued();
    await expect(issueInvoice(repos, a.id)).rejects.toBeInstanceOf(ValidationError);
    await expect(issueInvoice(repos, 9999)).rejects.toBeInstanceOf(ValidationError);
  });

  it("manual backfill keeps its source, number and a past issue date", async () => {
    const d = await draft(5000, { source: "manual_backfill", number: "2019-77" });
    const a = await issueInvoice(repos, d.id, { issueDate: "2019-05-01" });
    expect(a.source).toBe("manual_backfill");
    expect(a.number).toBe("2019-77");
    expect(a.issue_date).toBe("2019-05-01");
    expect(a.due_date).toBe("2019-05-31");
    expect(a.display_status).toBe("overdue");
    expect((await getBusiness(repos, biz.id))?.next_seq).toBe(1);
  });

  it("markSent records the delivery time without changing the number", async () => {
    const a = await issued();
    const s = await markSent(repos, a.id);
    expect(s.sent_at).toBeTruthy();
    expect(s.number).toBe(a.number);
    const d = await draft();
    await expect(markSent(repos, d.id)).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("void, credit notes and write-offs", () => {
  it("voids an unpaid invoice, keeping the number", async () => {
    const a = await issued();
    const v = await voidInvoice(repos, a.id, "wrong customer");
    expect(v.status).toBe("void");
    expect(v.display_status).toBe("void");
    expect(v.number).toBe(a.number);
    expect(v.void_reason).toBe("wrong customer");
    expect(v.voided_at).toBeTruthy();
  });

  it("refuses to void drafts or invoices with payments", async () => {
    const d = await draft();
    await expect(voidInvoice(repos, d.id, "x")).rejects.toBeInstanceOf(ValidationError);
    const a = await issued();
    await addPayment(a.id, 100);
    await expect(voidInvoice(repos, a.id, "x")).rejects.toThrow(/delete its payments first/);
  });

  it("creates numbered credit notes that reduce the balance", async () => {
    const a = await issued(10000, today());
    const cn = await createCreditNote(repos, a.id, { amount_cents: 2500, description: "Goodwill" });
    expect(cn.kind).toBe("credit_note");
    expect(cn.number).toBe(`CN-${cn.issue_date?.slice(0, 4)}0001`);
    expect(cn.credit_reason).toBe("credit");
    expect(cn.credits_invoice_id).toBe(a.id);
    expect(cn.lines).toHaveLength(1);
    expect(cn.lines[0].description).toBe("Goodwill");
    expect(cn.total_cents).toBe(2500);
    expect(cn.display_status).toBe("sent");
    const after = await getInvoiceDetail(repos, a.id);
    expect(after?.credited_cents).toBe(2500);
    expect(after?.balance_cents).toBe(7500);
    expect(after?.display_status).toBe("partial");
    expect(after?.credit_notes.map((n) => n.id)).toEqual([cn.id]);

    const cn2 = await createCreditNote(repos, a.id, { amount_cents: 1, description: "More" });
    expect(cn2.number?.endsWith("0002")).toBe(true);
    await expect(
      createCreditNote(repos, a.id, { amount_cents: 7500, description: "Too much" }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      createCreditNote(repos, a.id, { amount_cents: 0, description: "Zero" }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("limits credits by payments too, and voiding a credit note restores the balance", async () => {
    const a = await issued(10000);
    await addPayment(a.id, 6000);
    await expect(
      createCreditNote(repos, a.id, { amount_cents: 4001, description: "x" }),
    ).rejects.toBeInstanceOf(ValidationError);
    const cn = await createCreditNote(repos, a.id, { amount_cents: 4000, description: "x" });
    expect((await getInvoiceDetail(repos, a.id))?.display_status).toBe("paid");
    const v = await voidInvoice(repos, cn.id, "mistake");
    expect(v.display_status).toBe("void");
    const after = await getInvoiceDetail(repos, a.id);
    expect(after?.credited_cents).toBe(0);
    expect(after?.balance_cents).toBe(4000);
  });

  it("only credits issued invoices, never credit notes", async () => {
    const d = await draft();
    await expect(
      createCreditNote(repos, d.id, { amount_cents: 1, description: "x" }),
    ).rejects.toBeInstanceOf(ValidationError);
    const a = await issued();
    const cn = await createCreditNote(repos, a.id, { amount_cents: 1, description: "x" });
    await expect(
      createCreditNote(repos, cn.id, { amount_cents: 1, description: "x" }),
    ).rejects.toBeInstanceOf(ValidationError);
    const v = await voidInvoice(repos, (await issued()).id, "gone");
    await expect(
      createCreditNote(repos, v.id, { amount_cents: 1, description: "x" }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("writes off the full remaining balance", async () => {
    const a = await issued(10000);
    await addPayment(a.id, 3000);
    const w = await writeOffInvoice(repos, a.id, "Uncollectible");
    expect(w.credit_reason).toBe("write_off");
    expect(w.total_cents).toBe(7000);
    expect(w.lines[0].description).toBe("Uncollectible");
    const after = await getInvoiceDetail(repos, a.id);
    expect(after?.balance_cents).toBe(0);
    expect(after?.display_status).toBe("paid");
    await expect(writeOffInvoice(repos, a.id, "again")).rejects.toBeInstanceOf(ValidationError);
  });

  it("credit numbering resets yearly independently of invoices", async () => {
    await updateBusiness(repos, biz.id, { credit_number_pattern: "CN-{YYYY}-{SEQ:2}" });
    const a = await issued(10000, "2026-03-10");
    const cn = await createCreditNote(repos, a.id, { amount_cents: 1, description: "x" });
    const year = cn.issue_date?.slice(0, 4);
    expect(cn.number).toBe(`CN-${year}-01`);
    const b = await getBusiness(repos, biz.id);
    expect(b?.credit_next_seq).toBe(2);
    expect(b?.credit_seq_year).toBe(Number(year));
    expect(b?.next_seq).toBe(2);
    // stale stored year -> sequence restarts
    await t.db.execute(
      "UPDATE businesses SET credit_seq_year = 1999, credit_next_seq = 40 WHERE id = ?",
      [biz.id],
    );
    // restarts at 1 (not 40), then skips the number already used by the first credit note
    const cn2 = await createCreditNote(repos, a.id, { amount_cents: 1, description: "y" });
    expect(cn2.number).toBe(`CN-${year}-02`);
  });
});

describe("duplicateInvoice", () => {
  async function weekInvoice() {
    const d = await createDraft(repos, {
      business_id: biz.id,
      customer_id: cust.id,
      period_start: "2026-03-02",
      period_end: "2026-03-08",
      hourly_rate_cents: 20000,
      notes: "n",
      custom_fields: [{ label: "PO", value: "7", print_on_invoice: false }],
      lines: [
        ...[0, 1, 2, 3, 4, 5, 6].map((i) => ({
          kind: "hourly" as const,
          service_date: `2026-03-0${2 + i}`,
          description: "Dev",
          quantity_milli: i < 5 ? 8000 : 0,
          unit_price_cents: 20000,
        })),
        item(1500, { description: "Expense", service_date: "2026-03-04" }),
      ],
    });
    return d;
  }

  it("shifts the period by its length and re-expands hourly lines with the same hours", async () => {
    const src = await weekInvoice();
    const dup = await duplicateInvoice(repos, src.id);
    expect(dup.id).not.toBe(src.id);
    expect(dup.status).toBe("draft");
    expect(dup.number).toBeNull();
    expect(dup.customer_id).toBe(cust.id);
    expect([dup.period_start, dup.period_end]).toEqual(["2026-03-09", "2026-03-15"]);
    const hourly = dup.lines.filter((l) => l.kind === "hourly");
    expect(hourly.map((l) => l.service_date)).toEqual([
      "2026-03-09",
      "2026-03-10",
      "2026-03-11",
      "2026-03-12",
      "2026-03-13",
      "2026-03-14",
      "2026-03-15",
    ]);
    expect(hourly.map((l) => l.quantity_milli)).toEqual([8000, 8000, 8000, 8000, 8000, 0, 0]);
    expect(dup.lines.find((l) => l.kind === "item")?.service_date).toBe("2026-03-11");
    expect(dup.total_cents).toBe(src.total_cents);
    expect(dup.notes).toBe("n");
    expect(dup.custom_fields.map((f) => [f.label, f.print_on_invoice])).toEqual([["PO", false]]);
  });

  it("keeps totals when hourly groups overlap on a day or fall outside the period", async () => {
    const hourly = (date: string, desc: string, milli: number, price: number): NewInvoiceLine => ({
      kind: "hourly",
      service_date: date,
      description: desc,
      quantity_milli: milli,
      unit_price_cents: price,
    });
    const src = await createDraft(repos, {
      business_id: biz.id,
      customer_id: cust.id,
      period_start: "2026-03-02",
      period_end: "2026-03-04",
      lines: [
        hourly("2026-03-02", "Dev", 2000, 10000),
        hourly("2026-03-02", "Dev", 1000, 10000), // same day, same group
        hourly("2026-03-02", "Review", 500, 12000), // other group, same day
        hourly("2026-03-03", "Dev", 4000, 10000),
        hourly("2026-03-10", "Dev", 1000, 10000), // outside the period
      ],
    });
    const dup = await duplicateInvoice(repos, src.id);
    expect(dup.total_cents).toBe(src.total_cents);
    expect(dup.subtotal_cents).toBe(2000 * 10 + 1000 * 10 + 500 * 12 + 4000 * 10 + 1000 * 10);
    // the out-of-period line is shifted by the 3-day period length, not dropped
    expect(
      dup.lines.some((l) => l.service_date === "2026-03-13" && l.quantity_milli === 1000),
    ).toBe(true);
    const review = dup.lines.filter((l) => l.description === "Review" && l.quantity_milli > 0);
    expect(review.map((l) => [l.service_date, l.unit_price_cents])).toEqual([
      ["2026-03-05", 12000],
    ]);
  });

  it("copies unchanged when shiftPeriod is false", async () => {
    const src = await weekInvoice();
    const dup = await duplicateInvoice(repos, src.id, { shiftPeriod: false });
    expect([dup.period_start, dup.period_end]).toEqual(["2026-03-02", "2026-03-08"]);
    expect(dup.lines.map((l) => l.service_date)).toEqual(src.lines.map((l) => l.service_date));
  });

  it("duplicates an issued invoice as a fresh draft and refuses credit notes", async () => {
    const a = await issued();
    const dup = await duplicateInvoice(repos, a.id);
    expect(dup.status).toBe("draft");
    expect(dup.issue_date).toBeNull();
    expect(dup.total_cents).toBe(a.total_cents);
    const cn = await createCreditNote(repos, a.id, { amount_cents: 1, description: "x" });
    await expect(duplicateInvoice(repos, cn.id)).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("listInvoices and detail", () => {
  it("lists with balances, default sort, and filters", async () => {
    const other = await createCustomer(repos, { business_id: biz.id, name: "Initech" });
    const a = await issued(10000, "2026-03-10"); // 20260001
    const b = await issued(20000, "2026-03-10", other.id); // 20260002
    const c = await issued(30000, "2025-12-01"); // 20250001
    await addPayment(a.id, 4000);
    await addPayment(b.id, 20000);
    await createCreditNote(repos, c.id, { amount_cents: 1000, description: "cr" });
    const d = await draft(100);

    const all = await listInvoices(repos, { business_id: biz.id });
    const invoices = all.filter((r) => r.kind === "invoice");
    expect(invoices.map((r) => r.number)).toEqual(["20260002", "20260001", "20250001", null]);
    const byId = new Map(all.map((r) => [r.id, r]));
    expect(byId.get(a.id)).toMatchObject({
      paid_cents: 4000,
      credited_cents: 0,
      balance_cents: 6000,
      customer_name: "Globex",
    });
    expect(byId.get(b.id)).toMatchObject({ balance_cents: 0, display_status: "paid" });
    expect(byId.get(c.id)).toMatchObject({ credited_cents: 1000, balance_cents: 29000 });
    expect(byId.get(d.id)?.display_status).toBe("draft");

    const ids = async (f: Record<string, unknown>) =>
      (await listInvoices(repos, { business_id: biz.id, ...f })).map((r) => r.id).sort();
    expect(await ids({ customer_id: other.id })).toEqual([b.id]);
    expect(await ids({ year: 2025 })).toEqual([c.id]);
    expect(await ids({ statuses: ["paid"] })).toEqual([b.id]);
    expect(await ids({ statuses: ["draft"] })).toEqual([d.id]);
    expect(await ids({ statuses: ["overdue"] })).toEqual([a.id, c.id].sort());
    expect(await ids({ text: "initech" })).toEqual([b.id]);
    expect(await ids({ text: "20260002" })).toEqual([b.id]);
    expect(await ids({ text: "50%_" })).toEqual([]);

    const otherBiz = await createBusiness(repos, { name: "Other" });
    expect(await listInvoices(repos, { business_id: otherBiz.id })).toEqual([]);
  });

  it("derives overdue for past-due invoices", async () => {
    const a = await issued(10000, "2020-01-01");
    const row = (await listInvoices(repos, { business_id: biz.id })).find((r) => r.id === a.id);
    expect(row?.display_status).toBe("overdue");
  });

  it("returns detail with payments, documents newest first and credit notes", async () => {
    const a = await issued();
    await addPayment(a.id, 500);
    await recordInvoiceDocument(repos, a.id, {
      kind: "pdf",
      archived_path: "/tmp/x/v1.pdf",
      sha256: "aa",
      version: 1,
      original_name: null,
      spec_sha256: "spec1",
    });
    await recordInvoiceDocument(repos, a.id, {
      kind: "pdf",
      archived_path: "/tmp/x/v2.pdf",
      sha256: "bb",
      version: 2,
      original_name: "v2.pdf",
      spec_sha256: "spec2",
    });
    const detail = await getInvoiceDetail(repos, a.id);
    expect(detail?.payments.map((p) => p.amount_cents)).toEqual([500]);
    expect(detail?.documents.map((d) => d.version)).toEqual([2, 1]);
    expect(detail?.documents[0].spec_sha256).toBe("spec2");
    expect(await getInvoiceDetail(repos, 424242)).toBeNull();
    await expect(
      recordInvoiceDocument(repos, 424242, {
        kind: "pdf",
        archived_path: "p",
        sha256: "s",
        version: 1,
        original_name: null,
        spec_sha256: null,
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("payment deposits", () => {
  async function account(name: string, type: string, role: string): Promise<number> {
    const root = await t.db.select<{ id: number }>(
      "SELECT id FROM accounts WHERE system_role = ?",
      [role],
    );
    const r = await t.db.execute("INSERT INTO accounts (name, type, parent_id) VALUES (?, ?, ?)", [
      name,
      type,
      root[0].id,
    ]);
    return r.lastInsertId;
  }

  it("returns linked deposit date/account and nulls for unlinked payments", async () => {
    const checking = await account("Biz Checking", "ASSET", "root_asset");
    const income = await account("Consulting", "INCOME", "root_income");
    const txn = await t.db.execute("INSERT INTO transactions (date) VALUES ('2026-04-02')");
    await t.db.execute(
      "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (?, ?, 5000), (?, ?, -5000)",
      [txn.lastInsertId, checking, txn.lastInsertId, income],
    );
    const a = await issued(10000);
    await t.db.execute(
      "INSERT INTO invoice_payments (invoice_id, transaction_id, amount_cents, paid_date, source) VALUES (?, ?, 5000, '2026-04-02', 'match')",
      [a.id, txn.lastInsertId],
    );
    await addPayment(a.id, 100);

    const payments = await listInvoicePaymentsWithDeposits(repos, a.id);
    expect(payments).toHaveLength(2);
    const linked = payments.find((p) => p.transaction_id === txn.lastInsertId);
    expect(linked).toMatchObject({
      deposit_date: "2026-04-02",
      deposit_account_id: checking,
      deposit_account_name: "Biz Checking",
    });
    const unlinked = payments.find((p) => p.transaction_id === null);
    expect(unlinked).toMatchObject({
      deposit_date: null,
      deposit_account_id: null,
      deposit_account_name: null,
    });
    const detail = await getInvoiceDetail(repos, a.id);
    expect(detail?.payments).toHaveLength(2);
    expect(detail?.payments.find((p) => p.transaction_id !== null)).toMatchObject({
      deposit_account_name: "Biz Checking",
    });
  });

  it("prefers the split on a configured business deposit account", async () => {
    const savings = await account("Savings", "ASSET", "root_asset");
    const deposit = await account("Biz Checking", "ASSET", "root_asset");
    await t.db.execute(
      "INSERT INTO business_deposit_accounts (business_id, account_id) VALUES (?, ?)",
      [biz.id, deposit],
    );
    const txn = await t.db.execute("INSERT INTO transactions (date) VALUES ('2026-04-03')");
    // an earlier positive ASSET split on a non-deposit account must not win
    await t.db.execute(
      "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (?, ?, 100), (?, ?, 900), (?, ?, -1000)",
      [txn.lastInsertId, savings, txn.lastInsertId, deposit, txn.lastInsertId, savings],
    );
    const a = await issued(10000);
    await t.db.execute(
      "INSERT INTO invoice_payments (invoice_id, transaction_id, amount_cents, paid_date, source) VALUES (?, ?, 900, '2026-04-03', 'match')",
      [a.id, txn.lastInsertId],
    );
    const [p] = await listInvoicePaymentsWithDeposits(repos, a.id);
    expect(p.deposit_account_id).toBe(deposit);
  });
});

describe("buildRenderSpec", () => {
  it("fills blank day rows for a period and totals the real quantities without changing money", async () => {
    const dated = (service_date: string, qty: number) =>
      item(1000, { kind: "hourly", service_date, quantity_milli: qty });
    const lines = [dated("2030-03-04", 2000), dated("2030-03-06", 3500), dated("2030-03-09", 1000)];
    const withPeriod = await createDraft(repos, {
      business_id: biz.id,
      customer_id: cust.id,
      lines,
      period_start: "2030-03-04",
      period_end: "2030-03-10",
    });
    const without = await createDraft(repos, {
      business_id: biz.id,
      customer_id: cust.id,
      lines,
    });
    const spec = await buildRenderSpec(repos, withPeriod.id);
    const plain = await buildRenderSpec(repos, without.id);
    expect(spec.lines).toHaveLength(7);
    expect(spec.lines.filter((l) => l.blank)).toHaveLength(4);
    expect(spec.lines.map((l) => l.date)).toEqual([
      "2030-03-04",
      "2030-03-05",
      "2030-03-06",
      "2030-03-07",
      "2030-03-08",
      "2030-03-09",
      "2030-03-10",
    ]);
    expect(spec.totalQuantityMilli).toBe(6500);
    expect(plain.lines.every((l) => !l.blank)).toBe(true);
    expect(spec.subtotalCents).toBe(plain.subtotalCents);
    expect(spec.totalCents).toBe(plain.totalCents);
  });

  it("combines business, customer, lines, print fields and totals with camelCase keys", async () => {
    await updateBusiness(repos, biz.id, {
      address: "1 Main St\n\nSpringfield",
      email: "a@acme.test",
      payment_instructions: "ACH to 123",
      remit_to: "PO Box 1",
      thank_you_message: "Thanks!",
    });
    await updateCustomer(repos, cust.id, {
      address: "9 Elm\nShelbyville",
      billing_emails: "x@g.test; y@g.test, z@g.test",
      company: "Globex Corp",
    });
    await saveCustomFields(repos, { business_id: biz.id }, [
      { label: "EIN", value: "11" },
      { label: "Hidden", value: "no", print_on_invoice: false },
    ]);
    await saveCustomFields(repos, { customer_id: cust.id }, [{ label: "Vendor", value: "V1" }]);
    const d = await draft(10000, {
      discount_kind: "percent",
      discount_value: 1000,
      tax_rate_bp: 825,
      period_start: "2026-03-01",
      period_end: "2026-03-07",
      custom_fields: [{ label: "PO", value: "P9" }],
    });
    const a = await issueInvoice(repos, d.id, { issueDate: "2026-03-10" });
    await addPayment(a.id, 2000);
    const spec = await buildRenderSpec(repos, a.id);
    expect(spec.title).toBe("Invoice");
    expect(spec.currency).toBe("USD");
    expect(spec.business.addressLines).toEqual(["1 Main St", "Springfield"]);
    expect(spec.business.logoPngBase64).toBeNull();
    expect(spec.customer).toMatchObject({
      name: "Globex",
      company: "Globex Corp",
      addressLines: ["9 Elm", "Shelbyville"],
      emails: ["x@g.test", "y@g.test", "z@g.test"],
      externalId: "GLB",
    });
    expect(spec.number).toBe("20260001");
    expect(spec.issueDate).toBe("2026-03-10");
    expect(spec.dueDate).toBe("2026-04-09");
    expect(spec.periodStart).toBe("2026-03-01");
    expect(spec.customFields).toEqual([
      { label: "EIN", value: "11" },
      { label: "Vendor", value: "V1" },
      { label: "PO", value: "P9" },
    ]);
    // An undated-only invoice gets no blank day rows even with a period.
    expect(spec.lines.filter((l) => l.blank)).toHaveLength(0);
    expect(spec.lines.filter((l) => !l.blank)).toEqual([
      {
        kind: "item",
        date: null,
        description: "Service",
        quantityMilli: 1000,
        unitPriceCents: 10000,
        amountCents: 10000,
        blank: false,
      },
    ]);
    expect(spec.totalQuantityMilli).toBe(1000);
    expect(spec.subtotalCents).toBe(10000);
    expect(spec.discountCents).toBe(1000);
    expect(spec.discountLabel).toBe("Discount (10%)");
    expect(spec.taxRateBp).toBe(825);
    expect(spec.taxCents).toBe(743); // 9000 * 8.25% = 742.5 -> 743
    expect(spec.totalCents).toBe(9743);
    expect(spec.paidCents).toBe(2000);
    expect(spec.balanceCents).toBe(7743);
    expect(spec.paymentInstructions).toBe("ACH to 123");
    expect(spec.remitTo).toBe("PO Box 1");
    expect(spec.thankYouMessage).toBe("Thanks!");
    expect(Object.keys(spec)).toContain("hourlyRateCents");
  });

  it("labels amount discounts plainly, omits the label with no discount, and titles credit notes", async () => {
    const d = await draft(10000, { discount_kind: "amount", discount_value: 500 });
    expect((await buildRenderSpec(repos, d.id)).discountLabel).toBe("Discount");
    const plain = await draft(10000);
    expect((await buildRenderSpec(repos, plain.id)).discountLabel).toBeNull();
    const a = await issued();
    const cn = await createCreditNote(repos, a.id, { amount_cents: 100, description: "r" });
    const spec = await buildRenderSpec(repos, cn.id);
    expect(spec.title).toBe("Credit Note");
    expect(spec.totalCents).toBe(100);
    await expect(buildRenderSpec(repos, 987654)).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("imported invoices", () => {
  it("inserts an issued tracker_import invoice and finds existing numbers", async () => {
    const id = await insertImportedInvoice(repos, {
      business_id: biz.id,
      customer_id: cust.id,
      number: "T-1",
      issue_date: "2025-01-02",
      due_date: "2025-02-01",
      sent_at: "2025-01-02",
      amount_cents: 12345,
      line_description: "Imported work",
      source_ref: "sheet:Q1:4",
    });
    const d = await getInvoiceDetail(repos, id);
    expect(d).toMatchObject({
      status: "sent",
      source: "tracker_import",
      source_ref: "sheet:Q1:4",
      number: "T-1",
      issue_date: "2025-01-02",
      due_date: "2025-02-01",
      sent_at: "2025-01-02",
      subtotal_cents: 12345,
      total_cents: 12345,
      tax_cents: 0,
    });
    expect(d?.lines).toHaveLength(1);
    expect(d?.lines[0]).toMatchObject({
      kind: "item",
      description: "Imported work",
      amount_cents: 12345,
    });

    const found = await findExistingNumbers(repos, biz.id, ["T-1", "T-2", "T-1"]);
    expect([...found]).toEqual(["T-1"]);
    const otherBiz = await createBusiness(repos, { name: "Other" });
    expect((await findExistingNumbers(repos, otherBiz.id, ["T-1"])).size).toBe(0);
    expect((await findExistingNumbers(repos, biz.id, [])).size).toBe(0);

    await expect(
      insertImportedInvoice(repos, {
        business_id: biz.id,
        customer_id: cust.id,
        number: "T-1",
        issue_date: "2025-01-02",
        due_date: "2025-02-01",
        sent_at: "2025-01-02",
        amount_cents: 1,
        line_description: "dup",
        source_ref: "x",
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});
