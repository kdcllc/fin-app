import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ValidationError,
  createBusiness,
  createCreditNote,
  createCustomer,
  createDraft,
  formatYearEndIncomeCsv,
  incomeSummaryTable,
  issueInvoice,
  reconcile1099,
  recordManualPayment,
  reportTableToCsv,
  revenueReport,
  set1099Reported,
  trackerExportRows,
  trackerExportTable,
  voidInvoice,
  yearEndIncomeSummary,
  type Business,
  type Customer,
  type Repositories,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let repos: Repositories;
let biz: Business;
let cust: Customer;

async function issued(cents: number, issueDate: string, customer = cust, number?: string) {
  const d = await createDraft(repos, {
    business_id: biz.id,
    customer_id: customer.id,
    lines: [
      { kind: "item", description: "Service", quantity_milli: 1000, unit_price_cents: cents },
    ],
  });
  const inv = await issueInvoice(repos, d.id, { issueDate });
  if (number) await t.db.execute("UPDATE invoices SET number = ? WHERE id = ?", [number, inv.id]);
  return inv;
}

async function credit(invoiceId: number, cents: number, issueDate: string) {
  const cn = await createCreditNote(repos, invoiceId, { amount_cents: cents, description: "Adj" });
  await t.db.execute("UPDATE invoices SET issue_date = ? WHERE id = ?", [issueDate, cn.id]);
  return cn;
}

const pay = (invoiceId: number, cents: number, date: string) =>
  recordManualPayment(repos, invoiceId, { amount_cents: cents, paid_date: date });

beforeEach(async () => {
  t = openTestDb();
  repos = t.repos;
  biz = await createBusiness(repos, { name: "Acme Consulting" });
  cust = await createCustomer(repos, { business_id: biz.id, name: "Globex" });
});
afterEach(() => t.close());

describe("revenueReport", () => {
  it("attributes credits to the credit note date and reports invoiced vs collected (AC1)", async () => {
    const a = await issued(100000, "2026-01-10");
    await issued(50000, "2026-02-05");
    await credit(a.id, 20000, "2026-03-02");
    await pay(a.id, 80000, "2026-03-15");
    const dec = await issued(30000, "2025-12-20");
    await credit(dec.id, 10000, "2026-01-12");

    const report = await revenueReport(repos, biz.id, { year: 2026, groupBy: "month" });
    const by = (key: string) => report.rows.find((r) => r.key === key)!;
    expect(by("2026-01")).toMatchObject({ invoiced_cents: 100000, credited_cents: 10000 });
    expect(by("2026-02").invoiced_cents).toBe(50000);
    expect(by("2026-03")).toMatchObject({
      invoiced_cents: 0,
      credited_cents: 20000,
      net_invoiced_cents: -20000,
      collected_cents: 80000,
    });
    expect(by("2025-12")).toBeUndefined();
    expect(report.totals).toEqual({
      invoiced_cents: 150000,
      credited_cents: 30000,
      net_invoiced_cents: 120000,
      collected_cents: 80000,
    });
  });

  it("returns 12 zero-filled months, customer grouping, excludes drafts/void, splits years (AC2)", async () => {
    const empty = await revenueReport(repos, biz.id, { year: 2026, groupBy: "month" });
    expect(empty.rows.map((r) => r.key)).toEqual(
      Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, "0")}`),
    );
    expect(empty.totals.invoiced_cents).toBe(0);
    expect((await revenueReport(repos, biz.id, { year: 2026, groupBy: "customer" })).rows).toEqual(
      [],
    );

    const zed = await createCustomer(repos, { business_id: biz.id, name: "Zed" });
    await createCustomer(repos, { business_id: biz.id, name: "Idle" });
    const a = await issued(1000, "2026-01-05", zed);
    const b = await issued(2000, "2026-01-06");
    const v = await issued(9000, "2026-01-07");
    await voidInvoice(repos, v.id, "oops");
    await createDraft(repos, {
      business_id: biz.id,
      customer_id: cust.id,
      lines: [{ kind: "item", description: "d", quantity_milli: 1000, unit_price_cents: 7777 }],
    });
    await pay(a.id, 500, "2025-12-31");
    await pay(b.id, 700, "2026-01-01");

    const byCustomer = await revenueReport(repos, biz.id, { year: 2026, groupBy: "customer" });
    expect(byCustomer.rows.map((r) => r.label)).toEqual(["Globex", "Zed"]);
    expect(byCustomer.totals.invoiced_cents).toBe(3000);
    expect(byCustomer.totals.collected_cents).toBe(700);
    const prev = await revenueReport(repos, biz.id, { year: 2025, groupBy: "customer" });
    expect(prev.totals.collected_cents).toBe(500);
  });

  it("rejects an unknown business and a bad year", async () => {
    await expect(revenueReport(repos, 999, { year: 2026, groupBy: "month" })).rejects.toThrow(
      ValidationError,
    );
    await expect(revenueReport(repos, biz.id, { year: 26, groupBy: "month" })).rejects.toThrow(
      ValidationError,
    );
    await expect(revenueReport(repos, biz.id, { year: 2201, groupBy: "month" })).rejects.toThrow(
      ValidationError,
    );
  });
});

describe("1099", () => {
  it("upserts, deletes and validates reported amounts (AC3)", async () => {
    await set1099Reported(repos, cust.id, 2026, 100);
    await set1099Reported(repos, cust.id, 2026, 250);
    let rows = await t.db.select("SELECT * FROM customer_1099");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ reported_cents: 250 });
    await set1099Reported(repos, cust.id, 2026, null);
    rows = await t.db.select("SELECT * FROM customer_1099");
    expect(rows).toHaveLength(0);
    await expect(set1099Reported(repos, cust.id, 2026, -1)).rejects.toThrow(ValidationError);
    await expect(set1099Reported(repos, cust.id, 2026, 1.5)).rejects.toThrow(ValidationError);
    await expect(set1099Reported(repos, 999, 2026, 5)).rejects.toThrow(ValidationError);
  });

  it("reconciles reported vs collected", async () => {
    const b = await createCustomer(repos, { business_id: biz.id, name: "Bravo" });
    const c = await createCustomer(repos, { business_id: biz.id, name: "Charlie" });
    await createCustomer(repos, { business_id: biz.id, name: "Nothing" });
    const ia = await issued(700000, "2026-01-02");
    const ib = await issued(20000, "2026-01-02", b);
    await pay(ia.id, 550000, "2026-02-01");
    await pay(ib.id, 10000, "2026-02-01");
    await set1099Reported(repos, cust.id, 2026, 600000);
    await set1099Reported(repos, c.id, 2026, 0);

    const report = await reconcile1099(repos, biz.id, 2026);
    expect(report.rows).toEqual([
      {
        customer_id: b.id,
        customer_name: "Bravo",
        reported_cents: null,
        collected_cents: 10000,
        difference_cents: null,
      },
      {
        customer_id: c.id,
        customer_name: "Charlie",
        reported_cents: 0,
        collected_cents: 0,
        difference_cents: 0,
      },
      {
        customer_id: cust.id,
        customer_name: "Globex",
        reported_cents: 600000,
        collected_cents: 550000,
        difference_cents: 50000,
      },
    ]);
    expect(report.totals).toEqual({
      reported_cents: 600000,
      collected_cents: 560000,
      difference_cents: 50000,
    });
  });
});

describe("yearEndIncomeSummary", () => {
  it("lists collected cents and payment counts per customer (AC4)", async () => {
    const b = await createCustomer(repos, { business_id: biz.id, name: "Bravo" });
    await createCustomer(repos, { business_id: biz.id, name: "Zero" });
    const ia = await issued(10000, "2026-01-02");
    const ib = await issued(5000, "2026-01-02", b);
    await pay(ia.id, 3000, "2026-03-01");
    await pay(ia.id, 2000, "2026-04-01");
    await pay(ib.id, 1000, "2025-12-31");
    const summary = await yearEndIncomeSummary(repos, biz.id, 2026);
    expect(summary.rows).toEqual([
      { customer_id: cust.id, customer_name: "Globex", collected_cents: 5000, payment_count: 2 },
    ]);
    expect(summary.total_cents).toBe(5000);
  });
});

describe("trackerExportRows", () => {
  it("puts deposit cents on the last row of each paid-date group (AC5)", async () => {
    const i10 = await issued(1000, "2026-01-05", cust, "INV-10");
    const i2 = await issued(2000, "2026-01-05", cust, "INV-2");
    const i3 = await issued(3000, "2026-01-06", cust, "INV-3");
    const unpaid = await issued(4000, "2026-01-07", cust, "INV-4");
    const partial = await issued(5000, "2026-01-08", cust, "INV-5");
    await pay(i10.id, 1000, "2026-02-01");
    await pay(i2.id, 2000, "2026-02-01");
    await pay(i3.id, 3000, "2026-02-01");
    await pay(partial.id, 1000, "2026-02-02");
    void unpaid;

    const out = await trackerExportRows(repos, biz.id, 2026);
    expect(out.rows.map((r) => r.number)).toEqual(["INV-2", "INV-10", "INV-3", "INV-4", "INV-5"]);
    expect(out.rows.map((r) => r.deposit_cents)).toEqual([null, null, 6000, null, null]);
    expect(out.rows.map((r) => r.paid_date)).toEqual([
      "2026-02-01",
      "2026-02-01",
      "2026-02-01",
      null,
      null,
    ]);
    expect(out.total_invoiced_cents).toBe(15000);
    expect(out.total_deposited_cents).toBe(6000);
    expect(out.unpaid_cents).toBe(4000 + 4000);
  });

  it("nets credits from the group deposit and renders the table", async () => {
    const a = await issued(1000, "2026-01-05", cust, "A-1");
    const b = await issued(2000, "2026-01-06", cust, "A-2");
    await credit(b.id, 500, "2026-01-20");
    await pay(a.id, 1000, "2026-02-01");
    await pay(b.id, 1500, "2026-02-01");
    const out = await trackerExportRows(repos, biz.id, 2026);
    expect(out.rows[1].deposit_cents).toBe(2500);
    const table = trackerExportTable(out);
    expect(table.rows).toHaveLength(2 + 3);
    expect(table.rows[3].cells[0]).toEqual({ kind: "text", value: "Year total" });
    expect(table.rows[4].cells[1]).toEqual({ kind: "cents", amountCents: 0 });
  });
});

describe("reportTableToCsv", () => {
  it("escapes, guards formulas and formats cents (AC6)", async () => {
    const evil = await createCustomer(repos, { business_id: biz.id, name: '=HYPERLINK("x")' });
    const comma = await createCustomer(repos, { business_id: biz.id, name: 'Smith, "Jo"' });
    const ie = await issued(1000, "2026-01-02", evil);
    const ic = await issued(1000, "2026-01-02", comma);
    await pay(ie.id, 1000, "2026-02-01");
    await pay(ic.id, 5, "2026-02-01");
    const csv = formatYearEndIncomeCsv(await yearEndIncomeSummary(repos, biz.id, 2026));
    expect(csv).toContain(`"'=HYPERLINK(""x"")",1,10.00\r\n`);
    expect(csv).toContain(`"Smith, ""Jo""",1,0.05\r\n`);
    expect(csv.startsWith("Customer,Payments,Collected\r\n")).toBe(true);
    expect(csv.charCodeAt(0)).not.toBe(0xfeff);
  });

  it("formats raw cells", () => {
    const csv = reportTableToCsv({
      sheetName: "x",
      headers: ["a", "b", "c", "d"],
      rows: [
        {
          cells: [
            { kind: "cents", amountCents: 12345 },
            { kind: "cents", amountCents: -5 },
            { kind: "date", iso: "2026-01-02" },
            { kind: "text", value: "-1" },
          ],
        },
      ],
    });
    expect(csv).toBe("a,b,c,d\r\n123.45,-0.05,2026-01-02,'-1\r\n");
    expect(
      incomeSummaryTable({ business_id: 1, year: 2026, rows: [], total_cents: 0 }).rows,
    ).toHaveLength(1);
  });
});
