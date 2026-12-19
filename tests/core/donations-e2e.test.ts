/**
 * Donated invoices end to end: core donation, render spec, In-kind giving report, void, mixed
 * credit + donation + payment, and out-of-pocket links. Every name, date and amount is invented.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildRenderSpec,
  createBusiness,
  createCreditNote,
  createCustomer,
  createDraft,
  donateInvoice,
  getInvoiceDetail,
  inKindGivingReport,
  issueInvoice,
  linkDonationExpense,
  recordManualPayment,
  unlinkDonationExpense,
  voidInvoice,
  type Business,
  type Customer,
  type NewInvoiceLine,
  type Repositories,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let repos: Repositories;
let biz: Business;
let shelter: Customer;

beforeEach(async () => {
  t = openTestDb();
  repos = t.repos;
  biz = await createBusiness(repos, { name: "Maple Fern Labs" });
  shelter = await createCustomer(repos, { business_id: biz.id, name: "Bright Path Shelter" });
});
afterEach(() => t.close());

const hourly = (milli: number, cents: number, description = "Volunteer dev"): NewInvoiceLine => ({
  kind: "hourly",
  description,
  quantity_milli: milli,
  unit_price_cents: cents,
});

async function issued(lines: NewInvoiceLine[], issueDate: string) {
  const d = await createDraft(repos, {
    business_id: biz.id,
    customer_id: shelter.id,
    lines,
  });
  return issueInvoice(repos, d.id, { issueDate });
}

async function role(r: string): Promise<number> {
  return (
    await t.db.select<{ id: number }>("SELECT id FROM accounts WHERE system_role = ?", [r])
  )[0].id;
}

async function account(name: string, type: "ASSET" | "EXPENSE"): Promise<number> {
  return (
    await repos.ledger.insertAccount({
      name,
      type,
      subtype: type === "ASSET" ? "bank" : null,
      parent_id: await role(type === "ASSET" ? "root_asset" : "root_expense"),
    })
  ).id;
}

const emptyTotals = {
  donation_count: 0,
  donated_cents: 0,
  hours_milli: 0,
  personal_cents: 0,
  business_cents: 0,
  out_of_pocket_cents: 0,
};

describe("donated invoices end to end", () => {
  it("Flow 1: full business donation shows on the render spec and report; void restores", async () => {
    // 6 h + 1.5 h at $75.00 = $562.50
    const inv = await issued(
      [hourly(6000, 7500), hourly(1500, 7500, "Volunteer review")],
      "2026-08-03",
    );
    expect(inv).toMatchObject({ total_cents: 56250 });
    expect(await getInvoiceDetail(repos, inv.id)).toMatchObject({
      balance_cents: 56250,
      donated_cents: 0,
    });

    const cn = await donateInvoice(repos, inv.id, {
      amount_cents: 56250,
      giver: "business",
      giver_business_id: biz.id,
      issue_date: "2026-08-10",
    });
    expect(cn).toMatchObject({
      kind: "credit_note",
      credit_reason: "donation",
      total_cents: 56250,
    });

    const spec = await buildRenderSpec(repos, inv.id);
    expect(spec.donatedCents).toBe(56250);
    expect(spec.balanceCents).toBe(0);
    expect(spec.status).toBe("paid");

    const report = await inKindGivingReport(repos, { business_id: biz.id, year: 2026 });
    expect(report.rows).toEqual([
      {
        customer_id: shelter.id,
        customer_name: "Bright Path Shelter",
        donation_count: 1,
        donated_cents: 56250,
        hours_milli: 7500,
        personal_cents: 0,
        business_cents: 56250,
        out_of_pocket_cents: 0,
      },
    ]);
    expect(report.donations).toHaveLength(1);
    expect(report.donations[0]).toMatchObject({
      giver: "business",
      giver_business_id: biz.id,
      amount_cents: 56250,
    });

    await voidInvoice(repos, cn.id, "logged on the wrong invoice");
    const after = await inKindGivingReport(repos, { business_id: biz.id, year: 2026 });
    expect(after.rows).toEqual([]);
    expect(after.donations).toEqual([]);
    expect(after.totals).toEqual(emptyTotals);
    expect(await getInvoiceDetail(repos, inv.id)).toMatchObject({
      credited_cents: 0,
      donated_cents: 0,
      balance_cents: 56250,
    });
    const restored = await buildRenderSpec(repos, inv.id);
    expect(restored.donatedCents).toBeUndefined();
    expect(restored.balanceCents).toBe(56250);
    expect(restored.status).toBeNull();
  });

  it("Flow 2: ordinary credit + partial personal donation + manual payment", async () => {
    // 10 h at $60.00 = $600.00
    const inv = await issued([hourly(10000, 6000)], "2026-09-01");
    expect(inv).toMatchObject({ total_cents: 60000 });

    const credit = await createCreditNote(repos, inv.id, {
      amount_cents: 5000,
      description: "Billing fix",
    });
    expect(credit.credit_reason).toBe("credit");
    await donateInvoice(repos, inv.id, {
      amount_cents: 25000,
      giver: "personal",
      issue_date: "2026-09-05",
    });
    expect(await getInvoiceDetail(repos, inv.id)).toMatchObject({ balance_cents: 30000 });

    await recordManualPayment(repos, inv.id, { amount_cents: 30000, paid_date: "2026-09-20" });
    expect(await getInvoiceDetail(repos, inv.id)).toMatchObject({
      total_cents: 60000,
      paid_cents: 30000,
      credited_cents: 30000,
      donated_cents: 25000,
      balance_cents: 0,
      display_status: "paid",
    });

    const report = await inKindGivingReport(repos, { business_id: biz.id, year: 2026 });
    expect(report.rows).toHaveLength(1);
    expect(report.rows[0]).toMatchObject({
      customer_id: shelter.id,
      donation_count: 1,
      donated_cents: 25000,
      personal_cents: 25000,
      business_cents: 0,
      hours_milli: 10000,
    });
    expect(report.totals).toMatchObject({
      donated_cents: 25000,
      personal_cents: 25000,
      business_cents: 0,
    });
    expect(report.donations.map((d) => [d.giver, d.amount_cents])).toEqual([["personal", 25000]]);

    const spec = await buildRenderSpec(repos, inv.id);
    expect(spec.donatedCents).toBe(25000);
    expect(spec.paidCents).toBe(30000);
    expect(spec.balanceCents).toBe(0);
  });

  it("Flow 3: an out-of-pocket transaction linked to a donation counts, then unlinks to 0", async () => {
    const inv = await issued([hourly(4000, 5000)], "2026-10-01");
    const cn = await donateInvoice(repos, inv.id, {
      amount_cents: 20000,
      giver: "personal",
      issue_date: "2026-10-02",
    });
    const bank = await account("Everyday Checking", "ASSET");
    const supplies = await account("Craft Supplies", "EXPENSE");
    const spend = (
      await repos.ledger.insertTransaction({
        date: "2026-10-03",
        payee_id: null,
        memo: "Printer paper for the shelter",
        splits: [
          { account_id: supplies, amount_cents: 1875 },
          { account_id: bank, amount_cents: -1875 },
        ],
      })
    ).id;

    const before = await inKindGivingReport(repos, { business_id: biz.id, year: 2026 });
    expect(before.totals.out_of_pocket_cents).toBe(0);

    const linked = await linkDonationExpense(repos, cn.id, spend);
    expect(linked.map((e) => [e.transaction_id, e.amount_cents])).toEqual([[spend, 1875]]);
    const withLink = await inKindGivingReport(repos, { business_id: biz.id, year: 2026 });
    expect(withLink.rows[0].out_of_pocket_cents).toBe(1875);
    expect(withLink.totals.out_of_pocket_cents).toBe(1875);
    expect(withLink.donations[0]).toMatchObject({ expense_count: 1, out_of_pocket_cents: 1875 });

    expect(await unlinkDonationExpense(repos, cn.id, spend)).toEqual([]);
    const unlinked = await inKindGivingReport(repos, { business_id: biz.id, year: 2026 });
    expect(unlinked.rows[0].out_of_pocket_cents).toBe(0);
    expect(unlinked.totals.out_of_pocket_cents).toBe(0);
    expect(unlinked.donations[0]).toMatchObject({ expense_count: 0, out_of_pocket_cents: 0 });
    // The donation itself is untouched by link/unlink.
    expect(unlinked.totals).toMatchObject({ donation_count: 1, donated_cents: 20000 });
  });
});
