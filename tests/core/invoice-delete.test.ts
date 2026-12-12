import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildRenderSpec,
  canDeleteInvoice,
  createBusiness,
  createCreditNote,
  createCustomer,
  createDraft,
  deleteInvoice,
  getInvoiceDetail,
  hasRecurringSource,
  issueInvoice,
  recordInvoiceDocument,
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
  biz = await createBusiness(repos, { name: "Acme" });
  cust = await createCustomer(repos, { business_id: biz.id, name: "Globex", external_id: "GLB" });
});
afterEach(() => t.close());

async function draft(cents = 10000) {
  return createDraft(repos, {
    business_id: biz.id,
    customer_id: cust.id,
    lines: [{ kind: "item", description: "S", quantity_milli: 1000, unit_price_cents: cents }],
  });
}
async function issued(date = "2026-03-10", cents = 10000) {
  const d = await draft(cents);
  return issueInvoice(repos, d.id, { issueDate: date });
}
async function count(table: string, where = "1=1"): Promise<number> {
  const r = await t.db.select<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`);
  return r[0].n;
}
async function addPayment(invoiceId: number, cents: number) {
  await t.db.execute(
    "INSERT INTO invoice_payments (invoice_id, amount_cents, paid_date, source) VALUES (?, ?, '2026-04-01', 'manual')",
    [invoiceId, cents],
  );
}
async function addSchedule(invoiceId: number) {
  await t.db.execute(
    `INSERT INTO recurring_schedules (business_id, customer_id, source_invoice_id, frequency, next_run_date)
     VALUES (?, ?, ?, 'monthly', '2026-05-01')`,
    [biz.id, cust.id, invoiceId],
  );
}
function doc(path: string, version = 1) {
  return {
    kind: "pdf" as const,
    archived_path: path,
    sha256: "a".repeat(64),
    version,
    original_name: "x.pdf",
    spec_sha256: null,
  };
}

const MSG = {
  payments: "invoice has payments: delete its payments first",
  credits: "invoice has credit notes: delete them first",
  recurring: "invoice is the source of a recurring schedule: delete the schedule first",
  creditStatus: "only draft or void credit notes can be deleted",
};

describe("deleteInvoice blockers", () => {
  it("rejects an unknown invoice", async () => {
    await expect(deleteInvoice(repos, 9999)).rejects.toThrow("does not exist");
  });

  it("blocks when payments exist", async () => {
    const inv = await issued();
    await addPayment(inv.id, 1000);
    await expect(deleteInvoice(repos, inv.id)).rejects.toThrow(MSG.payments);
    expect(await count("invoices", `id = ${inv.id}`)).toBe(1);
  });

  it("blocks when a credit note exists", async () => {
    const inv = await issued();
    await createCreditNote(repos, inv.id, { amount_cents: 500, description: "oops" });
    await expect(deleteInvoice(repos, inv.id)).rejects.toThrow(MSG.credits);
  });

  it("blocks a recurring source", async () => {
    const inv = await issued();
    await addSchedule(inv.id);
    expect(await hasRecurringSource(repos, inv.id)).toBe(true);
    await expect(deleteInvoice(repos, inv.id)).rejects.toThrow(MSG.recurring);
  });

  it("blocks an issued credit note but deletes a void one", async () => {
    const inv = await issued();
    const cn = await createCreditNote(repos, inv.id, { amount_cents: 500, description: "x" });
    await expect(deleteInvoice(repos, cn.id)).rejects.toThrow(MSG.creditStatus);
    await voidInvoice(repos, cn.id, "mistake");
    await deleteInvoice(repos, cn.id);
    expect(await count("invoices", `id = ${cn.id}`)).toBe(0);
    // parent is deletable again
    await deleteInvoice(repos, inv.id);
  });

  it("canDeleteInvoice mirrors every blocker message", async () => {
    const ok = await issued();
    expect(canDeleteInvoice((await getInvoiceDetail(repos, ok.id))!, false)).toEqual({ ok: true });

    const withPay = await issued();
    await addPayment(withPay.id, 1000);
    const withCredit = await issued();
    await createCreditNote(repos, withCredit.id, { amount_cents: 100, description: "x" });
    const sched = await issued();
    await addSchedule(sched.id);
    const cnParent = await issued();
    const cn = await createCreditNote(repos, cnParent.id, { amount_cents: 100, description: "x" });

    const cases: [number, string][] = [
      [withPay.id, MSG.payments],
      [withCredit.id, MSG.credits],
      [sched.id, MSG.recurring],
      [cn.id, MSG.creditStatus],
    ];
    for (const [id, message] of cases) {
      const detail = (await getInvoiceDetail(repos, id))!;
      const verdict = canDeleteInvoice(detail, await hasRecurringSource(repos, id));
      expect(verdict).toEqual({ ok: false, reason: message });
      await expect(deleteInvoice(repos, id)).rejects.toThrow(message);
    }
  });
});

describe("deleteInvoice effects", () => {
  it("deletes a sent invoice, returns documents, unbills time, unlinks estimate", async () => {
    const inv = await issued();
    await recordInvoiceDocument(repos, inv.id, doc("invoices/a.pdf"));
    await t.db.execute(
      `INSERT INTO time_entries (business_id, customer_id, work_date, hours_milli, invoice_id)
       VALUES (?, ?, '2026-03-01', 1000, ?)`,
      [biz.id, cust.id, inv.id],
    );
    await t.db.execute(
      `INSERT INTO estimates (business_id, customer_id, converted_invoice_id) VALUES (?, ?, ?)`,
      [biz.id, cust.id, inv.id],
    );
    const result = await deleteInvoice(repos, inv.id);
    expect(result.deletedDocumentPaths).toEqual(["invoices/a.pdf"]);
    expect(await count("invoices", `id = ${inv.id}`)).toBe(0);
    expect(await count("invoice_lines", `invoice_id = ${inv.id}`)).toBe(0);
    expect(await count("invoice_documents")).toBe(0);
    expect(await count("time_entries", "invoice_id IS NULL")).toBe(1);
    expect(await count("estimates", "converted_invoice_id IS NULL")).toBe(1);
  });

  it("excludes paths still referenced by another invoice or an estimate", async () => {
    const one = await issued();
    const two = await issued("2026-03-11");
    await recordInvoiceDocument(repos, one.id, doc("invoices/shared.pdf"));
    await recordInvoiceDocument(repos, two.id, doc("invoices/shared.pdf"));
    await recordInvoiceDocument(repos, one.id, doc("invoices/own.pdf", 2));
    await recordInvoiceDocument(repos, one.id, doc("invoices/est.pdf", 3));
    await t.db.execute(`INSERT INTO estimates (business_id, customer_id) VALUES (?, ?)`, [
      biz.id,
      cust.id,
    ]);
    await t.db.execute(
      `INSERT INTO estimate_documents (estimate_id, kind, archived_path, sha256)
       VALUES (1, 'pdf', 'invoices/est.pdf', 'b')`,
    );
    const result = await deleteInvoice(repos, one.id);
    expect(result.deletedDocumentPaths).toEqual(["invoices/own.pdf"]);
    // deleting the second now frees the shared path
    expect((await deleteInvoice(repos, two.id)).deletedDocumentPaths).toEqual([
      "invoices/shared.pdf",
    ]);
  });

  it("keeps the number gap: the counter is not rolled back", async () => {
    const a = await issued("2026-03-01");
    const b = await issued("2026-03-02");
    await deleteInvoice(repos, b.id);
    const c = await issued("2026-03-03");
    const seq = (n: string | null) => Number(/(\d+)$/.exec(n ?? "")![1]);
    expect(seq(c.number)).toBe(seq(b.number) + 1);
    expect(seq(a.number)).toBe(seq(b.number) - 1);
  });

  it("deletes drafts too", async () => {
    const d = await draft();
    expect((await deleteInvoice(repos, d.id)).deletedDocumentPaths).toEqual([]);
    expect(await count("invoices")).toBe(0);
  });
});

describe("buildRenderSpec status", () => {
  it("maps draft, void, paid and otherwise null", async () => {
    const d = await draft();
    expect((await buildRenderSpec(repos, d.id)).status).toBe("draft");

    const sent = await issued();
    expect((await buildRenderSpec(repos, sent.id)).status).toBeNull();

    await addPayment(sent.id, 5000);
    expect((await buildRenderSpec(repos, sent.id)).status).toBeNull();
    await addPayment(sent.id, 5000);
    expect((await buildRenderSpec(repos, sent.id)).status).toBe("paid");

    const v = await issued("2026-03-11");
    await voidInvoice(repos, v.id, "x");
    expect((await buildRenderSpec(repos, v.id)).status).toBe("void");
  });

  it("credit notes never get paid", async () => {
    const inv = await issued();
    const cn = await createCreditNote(repos, inv.id, { amount_cents: 1000, description: "x" });
    expect((await buildRenderSpec(repos, cn.id)).status).toBeNull();
  });
});
