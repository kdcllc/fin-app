import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ValidationError,
  agingReport,
  buildStatementSpec,
  createBusiness,
  createCreditNote,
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

async function issued(cents: number, issueDate: string, dueDate: string, number: string) {
  const d = await createDraft(repos, {
    business_id: biz.id,
    customer_id: cust.id,
    lines: [
      { kind: "item", description: "Service", quantity_milli: 1000, unit_price_cents: cents },
    ],
  });
  const inv = await issueInvoice(repos, d.id, { issueDate });
  await t.db.execute("UPDATE invoices SET due_date = ?, number = ? WHERE id = ?", [
    dueDate,
    number,
    inv.id,
  ]);
  return inv;
}

const pay = (invoiceId: number, cents: number, date: string) =>
  recordManualPayment(repos, invoiceId, { amount_cents: cents, paid_date: date });

async function credit(invoiceId: number, cents: number, issueDate: string) {
  const cn = await createCreditNote(repos, invoiceId, { amount_cents: cents, description: "Adj" });
  await t.db.execute("UPDATE invoices SET issue_date = ? WHERE id = ?", [issueDate, cn.id]);
}

function keysOf(value: unknown): unknown {
  if (Array.isArray(value)) return value.length === 0 ? [] : [keysOf(value[0])];
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, keysOf(v)]),
    );
  }
  // Nullable fields are null in the test book and populated in the fixture: compare keys only.
  return "leaf";
}

beforeEach(async () => {
  t = openTestDb();
  repos = t.repos;
  biz = await createBusiness(repos, { name: "Acme Consulting" });
  await updateBusiness(repos, biz.id, {
    address: "1 Main St\nTown, ST 1",
    payment_instructions: "Wire it",
    remit_to: "PO Box 1",
  });
  cust = await createCustomer(repos, {
    business_id: biz.id,
    name: "Globex",
    billing_emails: "a@x.test, b@x.test",
    address: "9 Road\nCity",
  });
});
afterEach(() => t.close());

describe("buildStatementSpec open invoices (AC7)", () => {
  it("evaluates balances as of asOf", async () => {
    const early = await issued(10000, "2026-01-10", "2026-02-09", "1");
    await pay(early.id, 4000, "2026-04-20"); // after asOf
    const credited = await issued(8000, "2026-02-01", "2026-03-03", "2");
    await credit(credited.id, 1000, "2026-05-01"); // after asOf
    await issued(5000, "2026-04-20", "2026-05-20", "3"); // after asOf
    const spec = await buildStatementSpec(repos, cust.id, { asOf: "2026-04-15" });

    expect(spec.openInvoices.map((i) => [i.number, i.balanceCents])).toEqual([
      ["1", 10000],
      ["2", 8000],
    ]);
    expect(spec.openInvoices[0]).toMatchObject({
      issueDate: "2026-01-10",
      dueDate: "2026-02-09",
      paidCents: 0,
      creditedCents: 0,
      daysOverdue: 65,
    });
    expect(spec.totalDueCents).toBe(18000);
    expect(spec.aging.map((b) => b.label)).toEqual(["Current", "1-30", "31-60", "61-90", "90+"]);
    expect(spec.aging.reduce((a, b) => a + b.amountCents, 0)).toBe(18000);
    expect(spec.aging.map((b) => b.amountCents)).toEqual([0, 0, 8000, 10000, 0]);
    expect(spec.business.addressLines).toEqual(["1 Main St", "Town, ST 1"]);
    expect(spec.customer.emails).toEqual(["a@x.test", "b@x.test"]);
    expect(spec.paymentInstructions).toBe("Wire it");
    expect(spec.remitTo).toBe("PO Box 1");
  });

  it("drops invoices settled by asOf", async () => {
    const a = await issued(10000, "2026-01-10", "2026-02-09", "1");
    await pay(a.id, 10000, "2026-02-01");
    const spec = await buildStatementSpec(repos, cust.id, { asOf: "2026-04-15" });
    expect(spec.openInvoices).toEqual([]);
  });
});

describe("recentPayments window (AC8)", () => {
  it("includes both ends and any invoice", async () => {
    const a = await issued(100000, "2025-10-01", "2025-10-31", "1");
    const asOf = "2026-04-15";
    await pay(a.id, 100, "2026-01-15"); // asOf-90
    await pay(a.id, 200, "2026-01-14"); // asOf-91
    await pay(a.id, 300, asOf);
    await pay(a.id, 400, "2026-04-16");
    const spec = await buildStatementSpec(repos, cust.id, { asOf });
    expect(spec.paymentsSince).toBe("2026-01-15");
    expect(spec.recentPayments.map((p) => p.amountCents)).toEqual([300, 100]);
    expect(spec.recentPayments[0]).toMatchObject({ paidDate: asOf, invoiceNumber: "1" });

    const b = await issued(500, "2026-03-01", "2026-03-31", "2");
    await pay(b.id, 500, "2026-03-05");
    const again = await buildStatementSpec(repos, cust.id, { asOf });
    expect(again.recentPayments.map((p) => p.invoiceNumber)).toEqual(["1", "2", "1"]);
  });
});

describe("parity and shape (AC9, AC10)", () => {
  it("matches agingReport and the Rust fixture keys, deterministically", async () => {
    await issued(10000, "2026-01-01", "2026-02-01", "1");
    await issued(2000, "2026-02-20", "2026-03-20", "2");
    const partial = await issued(3000, "2026-04-01", "2026-04-30", "3");
    await pay(partial.id, 1000, "2026-04-05");
    await issued(700, "2026-04-10", "2026-04-12", "4");
    const today = "2026-04-15";
    const spec = await buildStatementSpec(repos, cust.id, { asOf: today });
    const report = await agingReport(repos, biz.id, today);
    const row = report.customers.find((c) => c.customer_id === cust.id)!;
    expect(spec.aging.map((b) => b.amountCents)).toEqual([
      row.buckets.current,
      row.buckets["1-30"],
      row.buckets["31-60"],
      row.buckets["61-90"],
      row.buckets["90+"],
    ]);
    expect(spec.totalDueCents).toBe(row.total_cents);

    const fixture = JSON.parse(
      readFileSync("tests/fixtures/business/statement-spec.json", "utf8"),
    ) as Record<string, unknown>;
    expect(keysOf(spec)).toEqual(keysOf(fixture));
    expect(await buildStatementSpec(repos, cust.id, { asOf: today })).toEqual(spec);
  });

  it("returns a valid empty spec and rejects bad input", async () => {
    const spec = await buildStatementSpec(repos, cust.id, { asOf: "2026-04-15" });
    expect(spec.openInvoices).toEqual([]);
    expect(spec.aging.map((b) => b.amountCents)).toEqual([0, 0, 0, 0, 0]);
    expect(spec.totalDueCents).toBe(0);
    await expect(buildStatementSpec(repos, 999, { asOf: "2026-04-15" })).rejects.toThrow(
      ValidationError,
    );
    await expect(buildStatementSpec(repos, cust.id, { asOf: "2026-02-30" })).rejects.toThrow(
      ValidationError,
    );
    await expect(buildStatementSpec(repos, cust.id, { asOf: "26-1-1" })).rejects.toThrow(
      ValidationError,
    );
  });
});
