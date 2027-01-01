/** capitalGains and capitalGainsCsv on an invented book (two tax years, metal, retirement). */
import { afterEach, describe, expect, it } from "vitest";
import {
  addHolding,
  capitalGains,
  capitalGainsCsv,
  createBrokerageAccount,
  createMetalProduct,
  recordBuy,
  recordCapitalGainDistribution,
  recordSell,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

const SH = 1_000_000;
let t: TestDb;
afterEach(() => t.close());

async function seed(): Promise<void> {
  t = openTestDb({ newBook: true, modules: ["investments"] });
  const b = await createBrokerageAccount(t.repos, { name: "Sample Brokerage", kind: "brokerage" });
  const k = await createBrokerageAccount(t.repos, {
    name: "Sample 401k",
    kind: "retirement",
    retirementType: "401k",
  });
  const v = await createBrokerageAccount(t.repos, { name: "Sample Vault", kind: "metals_vault" });
  const aaa = await t.repos.commodities.create({ kind: "stock", name: "AAA Inc", symbol: "AAA" });
  const bbb = await t.repos.commodities.create({ kind: "stock", name: "BBB Inc", symbol: "BBB" });
  const ha = await addHolding(t.repos, b.account.id, aaa.id);
  const hb = await addHolding(t.repos, k.account.id, bbb.id);
  await recordBuy(t.repos, {
    holdingAccountId: ha.id,
    date: "2024-01-10",
    quantity: 10 * SH,
    costCents: 100_000,
  });
  await recordBuy(t.repos, {
    holdingAccountId: ha.id,
    date: "2025-03-01",
    quantity: 10 * SH,
    costCents: 150_000,
  });
  await recordSell(t.repos, {
    holdingAccountId: ha.id,
    date: "2025-06-01",
    quantity: 15 * SH,
    proceedsCents: 300_000,
  });
  await recordCapitalGainDistribution(t.repos, {
    date: "2025-07-01",
    accountId: b.account.id,
    longTermCents: 700,
  });
  await recordSell(t.repos, {
    holdingAccountId: ha.id,
    date: "2026-02-01",
    quantity: 5 * SH,
    proceedsCents: 90_000,
  });
  const { commodity } = await createMetalProduct(t.repos, {
    name: "Invented one-ounce round",
    metal: "silver",
    form: "round",
    finenessPpm: 999_000,
    weightUnit: "troy_oz",
    fineWeight: 999_000,
  });
  const hm = await addHolding(t.repos, v.account.id, commodity.id);
  await recordBuy(t.repos, {
    holdingAccountId: hm.id,
    date: "2025-02-01",
    quantity: 4,
    costCents: 12_000,
  });
  await recordSell(t.repos, {
    holdingAccountId: hm.id,
    date: "2025-08-01",
    quantity: 2,
    proceedsCents: 9_000,
  });
  await recordBuy(t.repos, {
    holdingAccountId: hb.id,
    date: "2025-01-05",
    quantity: 10 * SH,
    costCents: 50_000,
  });
  await recordSell(t.repos, {
    holdingAccountId: hb.id,
    date: "2025-09-01",
    quantity: 5 * SH,
    proceedsCents: 60_000,
  });
}

/** Net credit postings to a gain account (by name) dated in a year. */
async function postings(name: string, year: string): Promise<number> {
  const rows = await t.db.select<{ c: number | null }>(
    `SELECT SUM(-s.amount_cents) AS c FROM splits s
     JOIN transactions x ON x.id = s.transaction_id
     JOIN accounts a ON a.id = s.account_id
     WHERE a.name = ? AND substr(x.date, 1, 4) = ?`,
    [name, year],
  );
  return rows[0].c ?? 0;
}

describe("capitalGains", () => {
  it("lists the year's lot sales and ties the totals to the gain-account postings", async () => {
    await seed();
    const r = await capitalGains(t.repos, { taxYear: 2025 });
    expect(r.flags).toEqual([]);
    expect(
      r.rows.map((x) => [x.sold, x.acquired, x.description, x.gain_cents, x.term, x.retirement]),
    ).toEqual([
      ["2025-06-01", "2024-01-10", "10 AAA", 100_000, "long", false],
      ["2025-06-01", "2025-03-01", "5 AAA", 25_000, "short", false],
      ["2025-08-01", "2025-02-01", "2 Invented one-ounce round", 3_000, "short", false],
      ["2025-09-01", "2025-01-05", "5 BBB", 35_000, "short", true],
    ]);
    expect(r.totals.short_cents).toBe(28_000);
    expect(r.totals.long_cents).toBe(100_000);
    expect(r.totals.retirement_cents).toBe(35_000);
    // Postings include the 700 distribution, which has no lot assignment and is not a row.
    expect(r.totals.long_cents).toBe((await postings("Long-term", "2025")) - 700);
    expect(r.totals.short_cents).toBe(await postings("Short-term", "2025"));
    expect(r.totals.retirement_cents).toBe(await postings("Retirement Gains", "2025"));
  });

  it("keeps each year apart (bite: the year filter)", async () => {
    await seed();
    const r = await capitalGains(t.repos, { taxYear: 2026 });
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).toMatchObject({ sold: "2026-02-01", gain_cents: 15_000, term: "short" });
    expect(r.totals).toEqual({ short_cents: 15_000, long_cents: 0, retirement_cents: 0 });
    expect((await capitalGains(t.repos, { taxYear: 2023 })).rows).toEqual([]);
  });
});

describe("capitalGainsCsv", () => {
  it("writes Form 8949 columns, short then long then retirement, with totals", async () => {
    await seed();
    const csv = capitalGainsCsv(await capitalGains(t.repos, { taxYear: 2025 }));
    expect(csv).toBe(
      "\uFEFF" +
        [
          "Description (a),Date acquired (b),Date sold (c),Proceeds (d),Cost (e),Gain or loss (h),Term (short or long),Section (taxable or retirement)",
          "5 AAA,2025-03-01,2025-06-01,1000.00,750.00,250.00,short,taxable",
          "2 Invented one-ounce round,2025-02-01,2025-08-01,90.00,60.00,30.00,short,taxable",
          "10 AAA,2024-01-10,2025-06-01,2000.00,1000.00,1000.00,long,taxable",
          "5 BBB,2025-01-05,2025-09-01,600.00,250.00,350.00,short,retirement",
          "Total short-term,,,1090.00,810.00,280.00,short,taxable",
          "Total long-term,,,2000.00,1000.00,1000.00,long,taxable",
          "Total retirement,,,600.00,250.00,350.00,,retirement",
          "",
        ].join("\r\n"),
    );
  });
});

describe("capitalGains classification and dates", () => {
  it("uses the stored tax treatment, not the kind (IR-F15)", async () => {
    t = openTestDb({ newBook: true, modules: ["investments"] });
    const k = await createBrokerageAccount(t.repos, {
      name: "Sample Odd 401k",
      kind: "retirement",
      retirementType: "401k",
      taxTreatment: "taxable",
    });
    const c = await t.repos.commodities.create({ kind: "stock", name: "CCC Inc", symbol: "CCC" });
    const h = await addHolding(t.repos, k.account.id, c.id);
    await recordBuy(t.repos, {
      holdingAccountId: h.id,
      date: "2025-01-05",
      quantity: 10 * SH,
      costCents: 50_000,
    });
    await recordSell(t.repos, {
      holdingAccountId: h.id,
      date: "2025-09-01",
      quantity: 5 * SH,
      proceedsCents: 60_000,
    });
    const r = await capitalGains(t.repos, { taxYear: 2025 });
    // The sale posts to Short-term (taxable account), so the report agrees.
    expect(await postings("Short-term", "2025")).toBe(35_000);
    expect(r.rows.map((x) => x.retirement)).toEqual([false]);
    expect(r.totals).toEqual({ short_cents: 35_000, long_cents: 0, retirement_cents: 0 });
  });

  it("keeps short or long term for retirement rows in the CSV (IR-F4)", async () => {
    await seed();
    const lines = capitalGainsCsv(await capitalGains(t.repos, { taxYear: 2025 })).split("\r\n");
    expect(lines[0]).toContain("Term (short or long),Section (taxable or retirement)");
    expect(lines).toContain("5 BBB,2025-01-05,2025-09-01,600.00,250.00,350.00,short,retirement");
  });

  it("splits tax years at Dec 31 and Jan 1 (IR-F6)", async () => {
    t = openTestDb({ newBook: true, modules: ["investments"] });
    const b = await createBrokerageAccount(t.repos, {
      name: "Sample Brokerage",
      kind: "brokerage",
    });
    const c = await t.repos.commodities.create({ kind: "stock", name: "DDD Inc", symbol: "DDD" });
    const h = await addHolding(t.repos, b.account.id, c.id);
    await recordBuy(t.repos, {
      holdingAccountId: h.id,
      date: "2024-01-05",
      quantity: 10 * SH,
      costCents: 50_000,
    });
    for (const [date, proceeds] of [
      ["2025-12-31", 6_000],
      ["2026-01-01", 7_000],
    ] as const) {
      await recordSell(t.repos, {
        holdingAccountId: h.id,
        date,
        quantity: 1 * SH,
        proceedsCents: proceeds,
      });
    }
    expect((await capitalGains(t.repos, { taxYear: 2025 })).rows.map((x) => x.sold)).toEqual([
      "2025-12-31",
    ]);
    expect((await capitalGains(t.repos, { taxYear: 2026 })).rows.map((x) => x.sold)).toEqual([
      "2026-01-01",
    ]);
  });
});
