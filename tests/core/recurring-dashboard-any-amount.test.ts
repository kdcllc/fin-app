import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getRecurringDashboardMonth } from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

describe("recurring dashboard: any payment pays, links pick the month", () => {
  let t: TestDb;
  let checkingId: number;

  beforeEach(async () => {
    t = openTestDb();
    checkingId = (await t.repos.accounts.insert({ name: "Checking", kind: "checking" })).id;
  });
  afterEach(() => t.close());

  async function payee(name: string): Promise<number> {
    return (await t.repos.payees.insert({ name, default_account_id: checkingId })).id;
  }
  async function bill(
    payeeId: number,
    expected: number | null,
    dueDay: number,
    extra: { frequency?: "monthly" | "quarterly" | "annual"; anchor_phase?: number } = {},
  ) {
    return t.repos.recurringBills.insert({
      payee_id: payeeId,
      frequency: extra.frequency ?? "monthly",
      expected_amount_cents: expected,
      due_day: dueDay,
      anchor_phase: extra.anchor_phase,
    });
  }
  async function pay(payeeId: number, date: string, cents: number): Promise<number> {
    return (
      await t.repos.payments.insert({
        payee_id: payeeId,
        account_id: checkingId,
        date,
        amount_cents: cents,
        source: "manual",
      })
    ).id;
  }
  const month = (year: number, m: number, asOfDate = `${year}-${String(m).padStart(2, "0")}-28`) =>
    getRecurringDashboardMonth(t.repos, { year, month: m, toleranceCents: 500, asOfDate });

  it("pays with any amount and flags the difference", async () => {
    const p = await payee("Power Invented");
    await bill(p, 5000, 10);
    await pay(p, "2026-03-12", 8712);
    const r = await month(2026, 3);
    expect(r.paid).toHaveLength(1);
    expect(r.paid[0].amount_differs).toBe(true);
    expect(r.paid[0].amount_delta_cents).toBe(3712);
    expect(r.overdue).toHaveLength(0);
  });

  it("matches the closest unlinked payment", async () => {
    const p = await payee("Water Invented");
    await bill(p, 5000, 10);
    await pay(p, "2026-03-02", 4000);
    const close = await pay(p, "2026-03-03", 4900);
    const r = await month(2026, 3);
    expect(r.paid[0].matched_payment_id).toBe(close);
    expect(r.paid[0].amount_differs).toBe(false);
  });

  it("a steady early payer is paid every month through links", async () => {
    const p = await payee("Landlord Invented");
    const b = await bill(p, 100000, 1);
    const dates = ["2026-02-28", "2026-03-28", "2026-04-28"];
    const periods = ["2026-03", "2026-04", "2026-05"];
    const paymentIds: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      const id = await pay(p, dates[i], 100000);
      paymentIds.push(id);
      await t.repos.recurringBills.linkPayment({
        transaction_id: id,
        recurring_bill_id: b.id,
        period: periods[i],
      });
    }
    for (const [i, period] of periods.entries()) {
      const r = await month(2026, Number(period.slice(5)), `${period}-28`);
      expect(r.paid, period).toHaveLength(1);
      expect(r.paid[0].matched_payment_id, period).toBe(paymentIds[i]);
      expect(r.paid[0].matched_amount_cents, period).toBe(100000);
    }
    // Feb 28 payment counts for March only, so February has no payment for this bill.
    const feb = await month(2026, 2, "2026-02-28");
    expect(feb.paid).toHaveLength(0);
  });

  it("a late payment linked to its month pays that month, not the next", async () => {
    const p = await payee("Phone Invented");
    const b = await bill(p, 6000, 3);
    const id = await pay(p, "2026-03-28", 6140);
    await t.repos.recurringBills.linkPayment({
      transaction_id: id,
      recurring_bill_id: b.id,
      period: "2026-03",
    });
    expect((await month(2026, 3)).paid).toHaveLength(1);
    const apr = await month(2026, 4, "2026-04-01");
    expect(apr.paid).toHaveLength(0);
    expect(apr.due).toHaveLength(1);
  });

  it("two payments linked to one bill month add up to the paid total", async () => {
    const p = await payee("Insurance Invented");
    const b = await bill(p, 10000, 5);
    const first = await pay(p, "2026-03-04", 6000);
    const second = await pay(p, "2026-03-20", 4150);
    for (const id of [first, second]) {
      await t.repos.recurringBills.linkPayment({
        transaction_id: id,
        recurring_bill_id: b.id,
        period: "2026-03",
      });
    }
    const r = await month(2026, 3);
    expect(r.paid).toHaveLength(1);
    expect(r.paid[0].matched_payment_id).toBe(first);
    expect(r.paid[0].matched_amount_cents).toBe(10150);
    expect(r.paid[0].amount_delta_cents).toBe(150);
  });

  it("an unlinked late payment pays its own month by the month rule", async () => {
    const p = await payee("Phone Invented");
    await bill(p, 6000, 3);
    await pay(p, "2026-03-28", 6140);
    expect((await month(2026, 3)).paid).toHaveLength(1);
  });

  it("two bills of one payee each take the closer payment; one payment is never reused", async () => {
    const p = await payee("Utility Invented");
    const low = await bill(p, 3000, 5);
    const high = await bill(p, 8000, 6);
    const a = await pay(p, "2026-03-10", 7900);
    const b = await pay(p, "2026-03-11", 3100);
    const r = await month(2026, 3);
    const byBill = new Map(r.paid.map((i) => [i.recurring_bill_id, i.matched_payment_id]));
    expect(byBill.get(low.id)).toBe(b);
    expect(byBill.get(high.id)).toBe(a);
  });

  it("with one payment only the closer bill is paid", async () => {
    const p = await payee("Utility Invented");
    const low = await bill(p, 3000, 5);
    const high = await bill(p, 8000, 6);
    await pay(p, "2026-03-10", 7900);
    const r = await month(2026, 3);
    expect(r.paid.map((i) => i.recurring_bill_id)).toEqual([high.id]);
    expect(r.overdue.map((i) => i.recurring_bill_id)).toEqual([low.id]);
  });

  it("a linked payment is never reused by the month rule", async () => {
    const p = await payee("Utility Invented");
    const first = await bill(p, 3000, 5);
    const second = await bill(p, 3000, 6);
    const id = await pay(p, "2026-03-10", 3000);
    await t.repos.recurringBills.linkPayment({
      transaction_id: id,
      recurring_bill_id: first.id,
      period: "2026-03",
    });
    const r = await month(2026, 3);
    expect(r.paid.map((i) => i.recurring_bill_id)).toEqual([first.id]);
    expect(r.overdue.map((i) => i.recurring_bill_id)).toEqual([second.id]);
  });

  it("a quarterly bill is paid by a link dated the month before; unlinked it is not", async () => {
    const p = await payee("Tax Invented");
    const b = await bill(p, 20000, 10, { frequency: "quarterly", anchor_phase: 1 });
    const id = await pay(p, "2026-03-28", 20000);
    expect((await month(2026, 4, "2026-04-28")).paid).toHaveLength(0);
    await t.repos.recurringBills.linkPayment({
      transaction_id: id,
      recurring_bill_id: b.id,
      period: "2026-04",
    });
    expect((await month(2026, 4, "2026-04-28")).paid).toHaveLength(1);
  });

  it("deleting a linked payment returns the bill to overdue; a payee change ignores the link", async () => {
    const p = await payee("Cable Invented");
    const other = await payee("Other Invented");
    const b = await bill(p, 7000, 3);
    const id = await pay(p, "2026-03-28", 7000);
    await t.repos.recurringBills.linkPayment({
      transaction_id: id,
      recurring_bill_id: b.id,
      period: "2026-04",
    });
    expect((await month(2026, 4)).paid).toHaveLength(1);
    await t.repos.payments.update(id, { payee_id: other });
    expect((await month(2026, 4)).paid).toHaveLength(0);
    await t.repos.payments.update(id, { payee_id: p });
    expect((await month(2026, 4)).paid).toHaveLength(1);
    await t.repos.payments.delete(id);
    expect((await month(2026, 4)).overdue).toHaveLength(1);
    expect(await t.repos.recurringBills.listPaymentLinks({ recurring_bill_id: b.id })).toEqual([]);
  });

  it("listPaymentLinks filters and linkPayment upserts", async () => {
    const p = await payee("Cable Invented");
    const b = await bill(p, 7000, 3);
    const id = await pay(p, "2026-03-28", 7000);
    await t.repos.recurringBills.linkPayment({
      transaction_id: id,
      recurring_bill_id: b.id,
      period: "2026-03",
    });
    await t.repos.recurringBills.linkPayment({
      transaction_id: id,
      recurring_bill_id: b.id,
      period: "2026-04",
    });
    const links = await t.repos.recurringBills.listPaymentLinks({ transaction_ids: [id] });
    expect(links.map((l) => l.period)).toEqual(["2026-04"]);
    expect(await t.repos.recurringBills.listPaymentLinks({ period: "2026-03" })).toEqual([]);
    expect(await t.repos.recurringBills.listPaymentLinks({ transaction_ids: [] })).toEqual([]);
  });
});
