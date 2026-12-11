import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ValidationError,
  billUnbilledTime,
  createBusiness,
  createCustomer,
  createDraft,
  createTimeEntry,
  deleteDraft,
  deleteTimeEntry,
  getInvoiceDetail,
  issueInvoice,
  listTimeEntries,
  summarizeUnbilledTime,
  updateDraft,
  updateTimeEntry,
  voidInvoice,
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
  biz = await createBusiness(repos, { name: "Acme Consulting" });
  cust = await createCustomer(repos, {
    business_id: biz.id,
    name: "Globex",
    default_rate_cents: 8000,
  });
});
afterEach(() => t.close());

async function entry(date: string, hours: number, extra: Record<string, unknown> = {}) {
  return createTimeEntry(repos, {
    business_id: biz.id,
    customer_id: cust.id,
    work_date: date,
    hours_milli: hours,
    description: "Work",
    ...extra,
  });
}

async function linkOf(id: number): Promise<number | null> {
  const rows = await t.db.select<{ invoice_id: number | null }>(
    "SELECT invoice_id FROM time_entries WHERE id = ?",
    [id],
  );
  return rows[0].invoice_id;
}

describe("createTimeEntry / update / delete", () => {
  it("creates a trimmed entry with a null rate by default", async () => {
    const e = await entry("2026-03-01", 2500, { description: "  Design  " });
    expect(e).toMatchObject({
      work_date: "2026-03-01",
      hours_milli: 2500,
      description: "Design",
      rate_cents: null,
      invoice_id: null,
    });
  });

  it("rejects invalid input (AC8)", async () => {
    for (const hours of [0, -1, 1.5]) {
      await expect(entry("2026-03-01", hours)).rejects.toThrow(ValidationError);
    }
    await expect(entry("2026-03-01", 1000, { description: "  " })).rejects.toThrow(ValidationError);
    await expect(entry("2026-03-01", 1000, { description: undefined })).rejects.toThrow(
      ValidationError,
    );
    await expect(entry("2026-02-30", 1000)).rejects.toThrow(ValidationError);
    await expect(entry("2026-03-01", 1000, { rate_cents: -1 })).rejects.toThrow(ValidationError);
    await expect(entry("2026-03-01", 1000, { rate_cents: 10.5 })).rejects.toThrow(ValidationError);
    const biz2 = await createBusiness(repos, { name: "Other" });
    const foreign = await createCustomer(repos, { business_id: biz2.id, name: "Initech" });
    await expect(entry("2026-03-01", 1000, { customer_id: foreign.id })).rejects.toThrow(
      ValidationError,
    );
  });

  it("updates and deletes only unbilled entries", async () => {
    const e = await entry("2026-03-01", 1000);
    const upd = await updateTimeEntry(repos, e.id, { hours_milli: 2000, rate_cents: 9000 });
    expect(upd).toMatchObject({ hours_milli: 2000, rate_cents: 9000, description: "Work" });
    await expect(updateTimeEntry(repos, e.id, { hours_milli: 0 })).rejects.toThrow(ValidationError);
    await expect(updateTimeEntry(repos, 999, {})).rejects.toThrow(ValidationError);
    await billUnbilledTime(repos, cust.id);
    await expect(updateTimeEntry(repos, e.id, { hours_milli: 1000 })).rejects.toThrow(/billed/);
    await expect(deleteTimeEntry(repos, e.id)).rejects.toThrow(/billed/);
    const free = await entry("2026-03-05", 1000);
    await deleteTimeEntry(repos, free.id);
    expect(await listTimeEntries(repos, { business_id: biz.id, billed: false })).toEqual([]);
  });
});

describe("listTimeEntries", () => {
  it("orders by date then id, filters, and carries names and invoice info", async () => {
    const b = await entry("2026-03-02", 1000);
    const a = await entry("2026-03-01", 1000);
    const c = await entry("2026-03-02", 1000);
    const all = await listTimeEntries(repos, { business_id: biz.id });
    expect(all.map((e) => e.id)).toEqual([a.id, b.id, c.id]);
    expect(all[0]).toMatchObject({
      customer_name: "Globex",
      invoice_number: null,
      invoice_status: null,
    });
    expect(
      (
        await listTimeEntries(repos, { business_id: biz.id, from: "2026-03-02", to: "2026-03-02" })
      ).map((e) => e.id),
    ).toEqual([b.id, c.id]);
    const bill = await billUnbilledTime(repos, cust.id, { through: "2026-03-01" });
    const issued = await issueInvoice(repos, bill.invoice.id, { issueDate: "2026-03-10" });
    const billed = await listTimeEntries(repos, { business_id: biz.id, billed: true });
    expect(billed).toHaveLength(1);
    expect(billed[0]).toMatchObject({
      id: a.id,
      invoice_number: issued.number,
      invoice_status: "sent",
    });
    expect(
      (await listTimeEntries(repos, { business_id: biz.id, billed: false })).map((e) => e.id),
    ).toEqual([b.id, c.id]);
    expect(await listTimeEntries(repos, { business_id: biz.id, customer_id: cust.id + 1 })).toEqual(
      [],
    );
  });
});

describe("billUnbilledTime", () => {
  it("bills entries into a new draft with rate fallback and links them (AC9)", async () => {
    const e1 = await entry("2026-03-01", 2500, { rate_cents: 10000 });
    const e2 = await entry("2026-03-02", 1000);
    const result = await billUnbilledTime(repos, cust.id);
    const inv = result.invoice;
    expect(inv.status).toBe("draft");
    expect(inv.lines.map((l) => [l.kind, l.service_date, l.amount_cents, l.taxable])).toEqual([
      ["hourly", "2026-03-01", 25000, true],
      ["hourly", "2026-03-02", 8000, true],
    ]);
    expect(inv.subtotal_cents).toBe(33000);
    expect(inv.total_cents).toBe(33000 + inv.tax_cents);
    expect([inv.period_start, inv.period_end]).toEqual(["2026-03-01", "2026-03-02"]);
    expect(result.billed_entry_ids).toEqual([e1.id, e2.id]);
    expect(await linkOf(e1.id)).toBe(inv.id);
    expect(await linkOf(e2.id)).toBe(inv.id);
  });

  it("through is inclusive", async () => {
    const e1 = await entry("2026-03-01", 1000);
    const e2 = await entry("2026-03-02", 1000);
    const result = await billUnbilledTime(repos, cust.id, { through: "2026-03-01" });
    expect(result.billed_entry_ids).toEqual([e1.id]);
    expect(await linkOf(e2.id)).toBeNull();
    await expect(billUnbilledTime(repos, cust.id, { through: "2026-02-28" })).rejects.toThrow(
      "no unbilled time",
    );
  });

  it("rejects entries without any rate and links nothing", async () => {
    const noRate = await createCustomer(repos, { business_id: biz.id, name: "NoRate" });
    const ok = await entry("2026-03-01", 1000, { customer_id: noRate.id, rate_cents: 5000 });
    const bad = await entry("2026-03-02", 1000, { customer_id: noRate.id });
    await expect(billUnbilledTime(repos, noRate.id)).rejects.toThrow(/2026-03-02/);
    expect(await linkOf(ok.id)).toBeNull();
    expect(await linkOf(bad.id)).toBeNull();
    const drafts = await t.db.select("SELECT id FROM invoices WHERE customer_id = ?", [noRate.id]);
    expect(drafts).toEqual([]);
  });

  it("appends to an existing draft; later draft edits keep all entries billed (AC10)", async () => {
    const a1 = await entry("2026-03-01", 1000);
    const first = await billUnbilledTime(repos, cust.id);
    const b1 = await entry("2026-03-05", 2000);
    const b2 = await entry("2026-03-06", 1000);
    const second = await billUnbilledTime(repos, cust.id, { draftInvoiceId: first.invoice.id });
    expect(second.invoice.id).toBe(first.invoice.id);
    expect(second.invoice.lines.map((l) => l.service_date)).toEqual([
      "2026-03-01",
      "2026-03-05",
      "2026-03-06",
    ]);
    expect(second.invoice.period_start).toBe("2026-03-01");
    expect(second.invoice.period_end).toBe("2026-03-06");
    // edit the draft: drop a line entirely
    await updateDraft(repos, first.invoice.id, { lines: [second.invoice.lines[0]] });
    for (const e of [a1, b1, b2]) expect(await linkOf(e.id)).toBe(first.invoice.id);
    expect(await listTimeEntries(repos, { business_id: biz.id, billed: false })).toEqual([]);
  });

  it("append leaves a period-less draft without a period", async () => {
    const d = await createDraft(repos, { business_id: biz.id, customer_id: cust.id, lines: [] });
    await entry("2026-03-01", 1000);
    const res = await billUnbilledTime(repos, cust.id, { draftInvoiceId: d.id });
    expect([res.invoice.period_start, res.invoice.period_end]).toEqual([null, null]);
    expect(res.invoice.lines).toHaveLength(1);
  });

  it("rejects issued and other-customer drafts", async () => {
    const e = await entry("2026-03-01", 1000);
    const draft = await createDraft(repos, {
      business_id: biz.id,
      customer_id: cust.id,
      lines: [{ kind: "item", description: "x", quantity_milli: 1000, unit_price_cents: 100 }],
    });
    const issued = await issueInvoice(repos, draft.id, { issueDate: "2026-03-10" });
    await expect(billUnbilledTime(repos, cust.id, { draftInvoiceId: issued.id })).rejects.toThrow(
      ValidationError,
    );
    const other = await createCustomer(repos, { business_id: biz.id, name: "Other" });
    const otherDraft = await createDraft(repos, {
      business_id: biz.id,
      customer_id: other.id,
      lines: [],
    });
    await expect(
      billUnbilledTime(repos, cust.id, { draftInvoiceId: otherDraft.id }),
    ).rejects.toThrow(/another customer/);
    await expect(billUnbilledTime(repos, cust.id, { draftInvoiceId: 9999 })).rejects.toThrow(
      ValidationError,
    );
    expect(await linkOf(e.id)).toBeNull();
  });

  it("deleting the draft frees its entries; a voided invoice keeps them billed (AC11)", async () => {
    const e = await entry("2026-03-01", 1000);
    const res = await billUnbilledTime(repos, cust.id);
    expect(await listTimeEntries(repos, { business_id: biz.id, billed: false })).toHaveLength(0);
    await deleteDraft(repos, res.invoice.id);
    const free = await listTimeEntries(repos, { business_id: biz.id, billed: false });
    expect(free.map((x) => x.id)).toEqual([e.id]);

    // Out of scope: voiding does not release entries; they stay linked to the void invoice.
    const again = await billUnbilledTime(repos, cust.id);
    const issued = await issueInvoice(repos, again.invoice.id, { issueDate: "2026-03-10" });
    await voidInvoice(repos, issued.id, "mistake");
    expect(await linkOf(e.id)).toBe(issued.id);
    expect((await getInvoiceDetail(repos, issued.id))?.status).toBe("void");
  });
});

describe("summarizeUnbilledTime", () => {
  it("sums exact line amounts per customer, null when a rate is missing (AC11)", async () => {
    await entry("2026-03-01", 2500, { rate_cents: 10000 });
    await entry("2026-03-02", 333); // customer default 8000 -> 2664
    const noRate = await createCustomer(repos, { business_id: biz.id, name: "Aaa NoRate" });
    await entry("2026-03-03", 1000, { customer_id: noRate.id, rate_cents: 100 });
    await entry("2026-03-04", 1000, { customer_id: noRate.id });
    const billedEntry = await entry("2026-03-05", 1000);
    void billedEntry;
    const summary = await summarizeUnbilledTime(repos, biz.id);
    expect(summary).toEqual([
      {
        customer_id: noRate.id,
        customer_name: "Aaa NoRate",
        entries: 2,
        hours_milli: 2000,
        amount_cents: null,
      },
      {
        customer_id: cust.id,
        customer_name: "Globex",
        entries: 3,
        hours_milli: 3833,
        amount_cents: 25000 + 2664 + 8000,
      },
    ]);
    await billUnbilledTime(repos, cust.id);
    expect((await summarizeUnbilledTime(repos, biz.id)).map((s) => s.customer_id)).toEqual([
      noRate.id,
    ]);
  });
});
