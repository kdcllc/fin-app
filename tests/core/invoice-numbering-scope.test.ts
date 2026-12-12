import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ValidationError,
  createBusiness,
  createCreditNote,
  createCustomer,
  createDraft,
  getCustomer,
  getBusiness,
  issueInvoice,
  nextNumberPreview,
  updateBusiness,
  updateCustomer,
  type Business,
  type Customer,
  type Repositories,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let repos: Repositories;
let biz: Business;
let a: Customer;
let b: Customer;

beforeEach(async () => {
  t = openTestDb();
  repos = t.repos;
  biz = await createBusiness(repos, {
    name: "Acme",
    number_pattern: "{CUST}-{YYYY}-{SEQ:3}",
    seq_scope: "customer",
    seq_reset_yearly: true,
  });
  a = await createCustomer(repos, { business_id: biz.id, name: "Alpha", external_id: "ALP" });
  b = await createCustomer(repos, { business_id: biz.id, name: "Beta", external_id: "BET" });
});
afterEach(() => t.close());

async function issue(customerId: number, date: string, numberOverride?: string) {
  const d = await createDraft(repos, {
    business_id: biz.id,
    customer_id: customerId,
    lines: [{ kind: "item", description: "S", quantity_milli: 1000, unit_price_cents: 1000 }],
  });
  return issueInvoice(repos, d.id, { issueDate: date, numberOverride });
}

describe("customer-scoped numbering", () => {
  it("allocates per customer and resets yearly per customer", async () => {
    expect((await issue(a.id, "2026-03-01")).number).toBe("ALP-2026-001");
    expect((await issue(a.id, "2026-03-02")).number).toBe("ALP-2026-002");
    expect((await issue(b.id, "2026-03-03")).number).toBe("BET-2026-001");
    expect((await issue(a.id, "2027-01-05")).number).toBe("ALP-2027-001");
    expect((await issue(b.id, "2027-01-06")).number).toBe("BET-2027-001");
    const ca = await getCustomer(repos, a.id);
    expect([ca?.next_seq, ca?.seq_year]).toEqual([2, 2027]);
    const cb = await getCustomer(repos, b.id);
    expect([cb?.next_seq, cb?.seq_year]).toEqual([2, 2027]);
  });

  it("does not raise the business counter", async () => {
    const before = await getBusiness(repos, biz.id);
    await issue(a.id, "2026-03-01");
    const after = await getBusiness(repos, biz.id);
    expect(after?.next_seq).toBe(before?.next_seq);
    expect(after?.seq_year).toBe(before?.seq_year);
  });

  it("credit notes take the business credit counter, not the customer's", async () => {
    const inv = await issue(a.id, `${new Date().getFullYear()}-03-01`);
    const before = await getBusiness(repos, biz.id);
    const caBefore = await getCustomer(repos, a.id);
    const cn = await createCreditNote(repos, inv.id, { amount_cents: 100, description: "x" });
    expect(cn.number).toBe(
      `CN-${new Date().getFullYear()}${String(before!.credit_next_seq).padStart(4, "0")}`,
    );
    const after = await getBusiness(repos, biz.id);
    expect(after!.credit_next_seq).toBe(before!.credit_next_seq + 1);
    const caAfter = await getCustomer(repos, a.id);
    expect([caAfter?.next_seq, caAfter?.seq_year]).toEqual([
      caBefore?.next_seq,
      caBefore?.seq_year,
    ]);
  });

  it("numberOverride does not raise the customer counter", async () => {
    const inv = await issue(a.id, "2026-03-01", "CUSTOM-1");
    expect(inv.number).toBe("CUSTOM-1");
    const ca = await getCustomer(repos, a.id);
    expect(ca?.next_seq).toBe(1);
    expect(ca?.seq_year).toBeNull();
  });

  it("skips numbers already used", async () => {
    await issue(a.id, "2026-03-01", "ALP-2026-001");
    expect((await issue(a.id, "2026-03-02")).number).toBe("ALP-2026-002");
  });

  it("honours a customer's edited next_seq", async () => {
    await issue(a.id, "2026-03-01"); // records the counter year (yearly reset needs it)
    await updateCustomer(repos, a.id, { next_seq: 40 });
    expect((await issue(a.id, "2026-03-02")).number).toBe("ALP-2026-040");
  });

  it("business scope still uses the business counter", async () => {
    await updateBusiness(repos, biz.id, { seq_scope: "business" });
    expect((await issue(a.id, "2026-03-01")).number).toBe("ALP-2026-001");
    expect((await issue(b.id, "2026-03-02")).number).toBe("BET-2026-002");
    expect((await getCustomer(repos, a.id))?.next_seq).toBe(1);
  });
});

describe("nextNumberPreview", () => {
  it("is unchanged without a customer", () => {
    expect(nextNumberPreview(biz, "2026-03-01")).toBe("-2026-001");
    expect(nextNumberPreview(biz, "2026-03-01", "invoice", null)).toBe("-2026-001");
  });

  it("uses the customer code and counter in customer scope", () => {
    const c = { ...a, next_seq: 7, seq_year: 2026 };
    expect(nextNumberPreview(biz, "2026-03-01", "invoice", c)).toBe("ALP-2026-007");
    expect(nextNumberPreview(biz, "2027-03-01", "invoice", c)).toBe("ALP-2027-001");
  });

  it("uses the customer code but business counter in business scope", () => {
    const bs = { ...biz, seq_scope: "business" as const, next_seq: 5, seq_year: 2026 };
    const c = { ...a, next_seq: 9, seq_year: 2026 };
    expect(nextNumberPreview(bs, "2026-03-01", "invoice", c)).toBe("ALP-2026-005");
  });

  it("credit notes use the business counter even in customer scope", () => {
    const bs = {
      ...biz,
      credit_number_pattern: "CN-{SEQ:2}",
      credit_next_seq: 3,
      credit_seq_year: 2026,
    };
    const c = { ...a, next_seq: 9, seq_year: 2026 };
    expect(nextNumberPreview(bs, "2026-03-01", "credit_note", c)).toBe("CN-03");
  });
});

describe("seq_scope guard", () => {
  const msg = "per-customer numbering needs {CUST} in the number pattern";

  it("rejects customer scope without {CUST} on create", async () => {
    await expect(
      createBusiness(repos, { name: "X", number_pattern: "INV-{SEQ}", seq_scope: "customer" }),
    ).rejects.toThrow(msg);
  });

  it("rejects switching scope on a pattern without {CUST}", async () => {
    const plain = await createBusiness(repos, { name: "Plain" });
    await expect(updateBusiness(repos, plain.id, { seq_scope: "customer" })).rejects.toThrow(msg);
    await expect(updateBusiness(repos, plain.id, { seq_scope: "customer" })).rejects.toBeInstanceOf(
      ValidationError,
    );
  });

  it("rejects dropping {CUST} while the scope is customer", async () => {
    await expect(updateBusiness(repos, biz.id, { number_pattern: "INV-{SEQ}" })).rejects.toThrow(
      msg,
    );
  });

  it("accepts both together and defaults to business scope", async () => {
    const ok = await createBusiness(repos, { name: "Y" });
    expect(ok.seq_scope).toBe("business");
    const upd = await updateBusiness(repos, ok.id, {
      seq_scope: "customer",
      number_pattern: "{CUST}-{SEQ}",
    });
    expect(upd.seq_scope).toBe("customer");
  });
});
