/** allocation: slices sum exactly, metal and cash slices, tax treatment split (invented data). */
import { afterEach, describe, expect, it } from "vitest";
import {
  addHolding,
  allocation,
  createBrokerageAccount,
  createMetalProduct,
  recordBuy,
  recordCashTransfer,
  type CommodityKind,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

const SH = 1_000_000;
let t: TestDb;
afterEach(() => t.close());

async function checking(): Promise<number> {
  const root = (await t.repos.ledger.getSystemAccount("root_asset"))!;
  return (
    await t.repos.ledger.insertAccount({
      name: "Sample Checking",
      type: "ASSET",
      parent_id: root.id,
    })
  ).id;
}

async function buy(brokerageId: number, symbol: string, kind: CommodityKind, cost: number) {
  const c = await t.repos.commodities.create({ kind, name: `${symbol} Inc`, symbol });
  const h = await addHolding(t.repos, brokerageId, c.id);
  await recordBuy(t.repos, {
    holdingAccountId: h.id,
    date: "2025-01-10",
    quantity: 10 * SH,
    costCents: cost,
  });
  return c;
}

describe("allocation", () => {
  it("splits by asset type with largest-remainder basis points that sum to 10000", async () => {
    t = openTestDb({ newBook: true, modules: ["investments"] });
    const b = await createBrokerageAccount(t.repos, {
      name: "Sample Brokerage",
      kind: "brokerage",
    });
    await recordCashTransfer(t.repos, {
      date: "2025-01-02",
      investmentAccountId: b.account.id,
      counterAccountId: await checking(),
      amount_cents: 312_000,
    });
    // Cash left after buys of 100,000 + 100,000 + 12,000 is the invented 100,000.
    const a = await buy(b.account.id, "AAA", "stock", 100_000);
    const f = await buy(b.account.id, "BBB", "etf", 100_000);
    const { commodity } = await createMetalProduct(t.repos, {
      name: "Invented one-ounce round",
      metal: "silver",
      form: "round",
      finenessPpm: 999_000,
      weightUnit: "troy_oz",
      fineWeight: 999_000,
    });
    const mh = await addHolding(t.repos, b.account.id, commodity.id);
    await recordBuy(t.repos, {
      holdingAccountId: mh.id,
      date: "2025-01-10",
      quantity: 4,
      costCents: 12_000,
    });
    await t.repos.prices.upsert({
      commodity_id: a.id,
      date: "2025-06-30",
      price: 150 * SH,
      source: "manual",
    });
    await t.repos.prices.upsert({
      commodity_id: f.id,
      date: "2025-05-30",
      price: 120 * SH,
      source: "manual",
    });

    const r = await allocation(t.repos, { date: "2025-06-30" });
    // stock 1,500.00 + fund 1,200.00 (stale) + metal 120.00 at cost + cash 1,000.00 = 3,820.00.
    expect(r.total_cents).toBe(382_000);
    expect(r.byAssetType).toEqual([
      { key: "stock", value_cents: 150_000, percent_bp: 3927 },
      { key: "fund", value_cents: 120_000, percent_bp: 3141 },
      { key: "cash", value_cents: 100_000, percent_bp: 2618 },
      { key: "metal", value_cents: 12_000, percent_bp: 314 },
    ]);
    expect(r.byAssetType.reduce((s, x) => s + x.percent_bp, 0)).toBe(10_000);
    expect(r.byAssetType.reduce((s, x) => s + x.value_cents, 0)).toBe(r.total_cents);
    expect(r.byTaxTreatment).toEqual([
      { key: "taxable", value_cents: 382_000, percent_bp: 10_000 },
    ]);
    expect(r.flags.map((x) => x.flag).sort()).toEqual(["no_price_at_cost", "stale_price"]);
  });

  it("splits by tax treatment", async () => {
    t = openTestDb({ newBook: true, modules: ["investments"] });
    const taxable = await createBrokerageAccount(t.repos, {
      name: "Sample Taxable",
      kind: "brokerage",
    });
    const roth = await createBrokerageAccount(t.repos, {
      name: "Sample Roth",
      kind: "retirement",
      retirementType: "roth_ira",
    });
    const trad = await createBrokerageAccount(t.repos, {
      name: "Sample Traditional",
      kind: "retirement",
      retirementType: "traditional_ira",
    });
    const from = await checking();
    for (const acct of [taxable, roth, trad]) {
      await recordCashTransfer(t.repos, {
        date: "2025-01-02",
        investmentAccountId: acct.account.id,
        counterAccountId: from,
        amount_cents: 100_000,
      });
    }
    await buy(taxable.account.id, "AAA", "stock", 100_000);
    await buy(roth.account.id, "BBB", "stock", 100_000);
    await buy(trad.account.id, "CCC", "stock", 100_000);
    const r = await allocation(t.repos, { date: "2025-06-30" });
    expect(r.total_cents).toBe(300_000);
    expect(r.byTaxTreatment.map((s) => s.key).sort()).toEqual([
      "tax_deferred",
      "tax_free",
      "taxable",
    ]);
    expect(r.byTaxTreatment.reduce((s, x) => s + x.percent_bp, 0)).toBe(10_000);
    expect(r.byTaxTreatment.find((s) => s.key === "tax_free")!.value_cents).toBe(100_000);
    expect(r.byAssetType).toEqual([{ key: "stock", value_cents: 300_000, percent_bp: 10_000 }]);
  });

  it("returns empty slices when nothing is held", async () => {
    t = openTestDb({ newBook: true, modules: ["investments"] });
    const r = await allocation(t.repos, { date: "2025-06-30" });
    expect(r).toEqual({
      date: "2025-06-30",
      total_cents: 0,
      byAssetType: [],
      byTaxTreatment: [],
      flags: [],
    });
  });
});
