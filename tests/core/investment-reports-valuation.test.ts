/** valueHoldingsAt: flags, asset types, tax treatment, Cash rows and metals (invented data). */
import { afterEach, describe, expect, it } from "vitest";
import {
  addHolding,
  createBrokerageAccount,
  createMetalProduct,
  recordBuy,
  recordCashTransfer,
  reportCsv,
  valueHoldingsAt,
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

async function stock(
  brokerageId: number,
  symbol: string,
  kind: CommodityKind,
  buyDate = "2025-01-10",
) {
  const c = await t.repos.commodities.create({ kind, name: `${symbol} Inc`, symbol });
  const h = await addHolding(t.repos, brokerageId, c.id);
  await recordBuy(t.repos, {
    holdingAccountId: h.id,
    date: buyDate,
    quantity: 10 * SH,
    costCents: 100_000,
  });
  return { c, h };
}

describe("valueHoldingsAt", () => {
  it("flags priced, stale and unpriced holdings and adds a Cash row", async () => {
    t = openTestDb({ newBook: true, modules: ["investments"] });
    const b = await createBrokerageAccount(t.repos, {
      name: "Sample Brokerage",
      kind: "brokerage",
    });
    await recordCashTransfer(t.repos, {
      date: "2025-01-02",
      investmentAccountId: b.account.id,
      counterAccountId: await checking(),
      amount_cents: 500_000,
    });
    const a = await stock(b.account.id, "AAA", "stock");
    const s = await stock(b.account.id, "BBB", "etf");
    await stock(b.account.id, "CCC", "mutual_fund");
    await stock(b.account.id, "DDD", "bond");
    // 10 sh at 150.00 on the report date; 10 sh at 120.00 a month earlier; none for CCC/DDD.
    await t.repos.prices.upsert({
      commodity_id: a.c.id,
      date: "2025-06-30",
      price: 150 * 1_000_000,
      source: "manual",
    });
    await t.repos.prices.upsert({
      commodity_id: s.c.id,
      date: "2025-05-30",
      price: 120 * 1_000_000,
      source: "manual",
    });

    const rows = await valueHoldingsAt(t.repos, "2025-06-30");
    const by = (name: string) => rows.find((r) => r.accountName.includes(name))!;
    expect(by("AAA")).toMatchObject({
      valueCents: 150_000,
      flag: "priced",
      priceDate: "2025-06-30",
      assetType: "stock",
      taxTreatment: "taxable",
    });
    expect(by("BBB")).toMatchObject({
      valueCents: 120_000,
      flag: "stale_price",
      priceDate: "2025-05-30",
      assetType: "fund",
    });
    expect(by("CCC")).toMatchObject({
      valueCents: 100_000,
      flag: "no_price_at_cost",
      priceDate: null,
      assetType: "fund",
    });
    expect(by("DDD")).toMatchObject({ flag: "no_price_at_cost", assetType: "other" });
    // Cash: 5,000.00 deposited minus four 1,000.00 buys = 1,000.00.
    const cash = rows.find((r) => r.assetType === "cash")!;
    expect(cash).toMatchObject({
      commodity: null,
      quantity: 100_000,
      costBasisCents: 100_000,
      valueCents: 100_000,
      marketValueCents: 100_000,
      unrealizedGainCents: 0,
      price: null,
      flag: "priced",
      brokerageId: b.account.id,
    });
    expect(rows.every((r) => Number.isInteger(r.valueCents))).toBe(true);
    // accountId scopes holdings and the Cash row to that brokerage.
    expect(await valueHoldingsAt(t.repos, "2025-06-30", { accountId: 999_999 })).toEqual([]);
    expect((await valueHoldingsAt(t.repos, "2025-06-30", { accountId: b.account.id })).length).toBe(
      rows.length,
    );
  });

  it("skips a zero Cash balance and takes the tax treatment from the account", async () => {
    t = openTestDb({ newBook: true, modules: ["investments"] });
    const b = await createBrokerageAccount(t.repos, {
      name: "Sample IRA",
      kind: "retirement",
      retirementType: "roth_ira",
    });
    expect(await valueHoldingsAt(t.repos, "2025-06-30")).toEqual([]);
    await stock(b.account.id, "EEE", "stock");
    const rows = await valueHoldingsAt(t.repos, "2025-06-30");
    expect(rows.find((r) => r.assetType === "stock")?.taxTreatment).toBe("tax_free");
  });

  it("keeps the holdings valuation for metals and falls back to cost without a spot", async () => {
    t = openTestDb({ newBook: true, modules: ["investments"] });
    const b = await createBrokerageAccount(t.repos, { name: "Sample Vault", kind: "metals_vault" });
    const { commodity } = await createMetalProduct(t.repos, {
      name: "Invented one-ounce round",
      metal: "silver",
      form: "round",
      finenessPpm: 999_000,
      weightUnit: "troy_oz",
      fineWeight: 999_000,
    });
    const h = await addHolding(t.repos, b.account.id, commodity.id);
    await recordBuy(t.repos, {
      holdingAccountId: h.id,
      date: "2025-01-10",
      quantity: 4,
      costCents: 12_000,
    });
    const none = (await valueHoldingsAt(t.repos, "2025-06-30")).find(
      (r) => r.assetType === "metal",
    )!;
    expect(none).toMatchObject({ valueCents: 12_000, flag: "no_price_at_cost" });

    const spot = (await t.repos.commodities.list()).find((c) => c.symbol === "XAG")!;
    await t.repos.prices.upsert({
      commodity_id: spot.id,
      date: "2025-06-30",
      price: 30 * 1_000_000,
      source: "manual",
    });
    const held = (await import("../../src/core")).holdings;
    const own = (await held(t.repos, { asOf: "2025-06-30" }))[0];
    const priced = (await valueHoldingsAt(t.repos, "2025-06-30")).find(
      (r) => r.assetType === "metal",
    )!;
    expect(own.marketValueCents).not.toBeNull();
    expect(priced).toMatchObject({ valueCents: own.marketValueCents, flag: "priced" });
  });
});

describe("reportCsv", () => {
  it("quotes commas, quotes and newlines", () => {
    const csv = reportCsv(
      [{ a: 'x,"y"', b: 2 }],
      [
        { header: "A", value: (r) => r.a },
        { header: "B", value: (r) => r.b },
      ],
    );
    expect(csv).toBe('\uFEFFA,B\r\n"x,""y""",2\r\n');
  });
});

describe("valueHoldingsAt account filter (IR-F1)", () => {
  it("keeps the Cash row when the filter is an ancestor of the brokerage", async () => {
    t = openTestDb({ newBook: true, modules: ["investments"] });
    const b = await createBrokerageAccount(t.repos, {
      name: "Sample Brokerage",
      kind: "brokerage",
    });
    await recordCashTransfer(t.repos, {
      date: "2025-01-02",
      investmentAccountId: b.account.id,
      counterAccountId: await checking(),
      amount_cents: 70_000,
    });
    const root = (await t.repos.ledger.getSystemAccount("root_asset"))!;
    for (const filter of [root.id, b.account.id, b.cash.id]) {
      const rows = await valueHoldingsAt(t.repos, "2025-06-30", { accountId: filter });
      expect(rows.filter((r) => r.assetType === "cash").map((r) => r.valueCents)).toEqual([70_000]);
    }
    const checkingId = await checking2();
    expect(await valueHoldingsAt(t.repos, "2025-06-30", { accountId: checkingId })).toEqual([]);
  });
});

async function checking2(): Promise<number> {
  const root = (await t.repos.ledger.getSystemAccount("root_asset"))!;
  return (
    await t.repos.ledger.insertAccount({
      name: "Other Checking",
      type: "ASSET",
      parent_id: root.id,
    })
  ).id;
}
