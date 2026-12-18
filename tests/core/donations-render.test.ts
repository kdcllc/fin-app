/**
 * Donated amount on the invoice render spec. Every name, date and amount here is invented.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildRenderSpec,
  createBusiness,
  createCustomer,
  createDraft,
  donateInvoice,
  issueInvoice,
  recordManualPayment,
  type Business,
  type Customer,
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
  biz = await createBusiness(repos, { name: "Maple Bench Co" });
  shelter = await createCustomer(repos, { business_id: biz.id, name: "Willow Food Pantry" });
});
afterEach(() => t.close());

async function issued(cents: number) {
  const d = await createDraft(repos, {
    business_id: biz.id,
    customer_id: shelter.id,
    lines: [
      { kind: "item", description: "Shelving", quantity_milli: 1000, unit_price_cents: cents },
    ],
  });
  return issueInvoice(repos, d.id, { issueDate: "2026-04-02" });
}

describe("buildRenderSpec donatedCents", () => {
  it("omits donatedCents for an invoice without a donation", async () => {
    const inv = await issued(6400);
    const spec = await buildRenderSpec(repos, inv.id);
    expect("donatedCents" in spec).toBe(false);
    expect(JSON.stringify(spec)).not.toContain("donatedCents");
    expect(spec).toMatchObject({ totalCents: 6400, paidCents: 0, balanceCents: 6400 });
  });

  it("carries a partial donation beside the remaining balance", async () => {
    const inv = await issued(6400);
    await donateInvoice(repos, inv.id, {
      amount_cents: 2400,
      giver: "personal",
      issue_date: "2026-04-09",
    });
    const spec = await buildRenderSpec(repos, inv.id);
    expect(spec).toMatchObject({
      title: "Invoice",
      totalCents: 6400,
      paidCents: 0,
      donatedCents: 2400,
      balanceCents: 4000,
    });
  });

  it("carries a full donation with nothing left due", async () => {
    const inv = await issued(5100);
    await donateInvoice(repos, inv.id, {
      amount_cents: 5100,
      giver: "business",
      giver_business_id: biz.id,
      issue_date: "2026-04-11",
    });
    const spec = await buildRenderSpec(repos, inv.id);
    expect(spec).toMatchObject({ totalCents: 5100, donatedCents: 5100, balanceCents: 0 });
  });

  it("keeps payments and donations apart", async () => {
    const inv = await issued(9000);
    await recordManualPayment(repos, inv.id, { amount_cents: 3000, paid_date: "2026-04-05" });
    await donateInvoice(repos, inv.id, {
      amount_cents: 1500,
      giver: "personal",
      issue_date: "2026-04-12",
    });
    const spec = await buildRenderSpec(repos, inv.id);
    expect(spec).toMatchObject({ paidCents: 3000, donatedCents: 1500, balanceCents: 4500 });
  });
});
