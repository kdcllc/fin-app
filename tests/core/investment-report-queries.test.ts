/** investmentReports repository on an invented book (all SQL for the reports). */
import { afterEach, describe, expect, it } from "vitest";
import {
  addHolding,
  createBrokerageAccount,
  recordBuy,
  recordCashTransfer,
  recordContribution,
  recordDividend,
  recordInvestmentFee,
  recordReinvestedDividend,
  recordSell,
  recordCapitalGainDistribution,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

const SH = 1_000_000;
let t: TestDb;
afterEach(() => t.close());

async function plainAccount(name: string): Promise<number> {
  const root = (await t.repos.ledger.getSystemAccount("root_asset"))!;
  return (await t.repos.ledger.insertAccount({ name, type: "ASSET", parent_id: root.id })).id;
}

describe("brokerageCashFlows", () => {
  it("counts deposits and employer money but not income, fees or in-brokerage moves", async () => {
    t = openTestDb({ newBook: true, modules: ["investments"] });
    const b = await createBrokerageAccount(t.repos, {
      name: "Sample Brokerage",
      kind: "brokerage",
    });
    const k = await createBrokerageAccount(t.repos, {
      name: "Sample 401k",
      kind: "retirement",
      retirementType: "401k",
    });
    const bank = await plainAccount("Sample Checking");
    const c = await t.repos.commodities.create({ kind: "stock", name: "AAA Inc", symbol: "AAA" });
    const h = await addHolding(t.repos, b.account.id, c.id);

    await recordCashTransfer(t.repos, {
      date: "2025-02-01",
      investmentAccountId: b.account.id,
      counterAccountId: bank,
      amount_cents: 400_000,
    });
    await recordBuy(t.repos, {
      holdingAccountId: h.id,
      date: "2025-02-02",
      quantity: 10 * SH,
      costCents: 100_000,
    });
    await recordDividend(t.repos, {
      date: "2025-03-01",
      accountId: b.account.id,
      amountCents: 1_000,
    });
    await recordReinvestedDividend(t.repos, {
      holdingAccountId: h.id,
      date: "2025-03-02",
      amountCents: 500,
      quantity: 100_000,
    });
    await recordCapitalGainDistribution(t.repos, {
      date: "2025-03-03",
      accountId: b.account.id,
      longTermCents: 700,
    });
    await recordInvestmentFee(t.repos, {
      date: "2025-03-04",
      accountId: b.account.id,
      amountCents: 300,
    });
    await recordSell(t.repos, {
      holdingAccountId: h.id,
      date: "2025-04-01",
      quantity: 5 * SH,
      proceedsCents: 70_000,
    });
    await recordCashTransfer(t.repos, {
      date: "2025-05-01",
      investmentAccountId: b.account.id,
      counterAccountId: bank,
      amount_cents: -50_000,
    });
    await recordContribution(t.repos, {
      date: "2025-06-01",
      accountId: k.account.id,
      kind: "employer",
      amountCents: 20_000,
      taxYear: 2025,
    });

    const flows = await t.repos.investmentReports.brokerageCashFlows({
      from: "2025-01-01",
      to: "2025-12-31",
    });
    expect(flows.map((f) => [f.date, f.brokerage_id, f.cents])).toEqual([
      ["2025-02-01", b.account.id, 400_000],
      ["2025-05-01", b.account.id, -50_000],
      ["2025-06-01", k.account.id, 20_000],
    ]);
    const only = await t.repos.investmentReports.brokerageCashFlows({
      brokerageIds: [k.account.id],
      from: "2025-01-01",
      to: "2025-12-31",
    });
    expect(only).toHaveLength(1);
    const ranged = await t.repos.investmentReports.brokerageCashFlows({
      from: "2025-03-01",
      to: "2025-05-31",
    });
    expect(ranged.map((f) => f.cents)).toEqual([-50_000]);
    expect(
      await t.repos.investmentReports.brokerageCashFlows({
        brokerageIds: [],
        from: "2025-01-01",
        to: "2025-12-31",
      }),
    ).toEqual([]);
  });

  it("books a transfer between two brokerages as out of one and into the other", async () => {
    t = openTestDb({ newBook: true, modules: ["investments"] });
    const a = await createBrokerageAccount(t.repos, { name: "Sample A", kind: "brokerage" });
    const b = await createBrokerageAccount(t.repos, { name: "Sample B", kind: "brokerage" });
    await recordCashTransfer(t.repos, {
      date: "2025-02-01",
      investmentAccountId: a.account.id,
      counterAccountId: b.cash.id,
      amount_cents: 9_000,
    });
    const flows = await t.repos.investmentReports.brokerageCashFlows({
      from: "2025-01-01",
      to: "2025-12-31",
    });
    expect(flows.map((f) => [f.brokerage_id, f.cents]).sort()).toEqual(
      [
        [a.account.id, 9_000],
        [b.account.id, -9_000],
      ].sort(),
    );
  });
});

describe("gainAssignments, gainYears and accountBalancesAt", () => {
  it("joins sales to lots, commodity and account kind, in range", async () => {
    t = openTestDb({ newBook: true, modules: ["investments"] });
    const b = await createBrokerageAccount(t.repos, {
      name: "Sample IRA",
      kind: "retirement",
      retirementType: "roth_ira",
    });
    const bank = await plainAccount("Sample Checking");
    const c = await t.repos.commodities.create({
      kind: "stock",
      name: "AAA Inc, Class A",
      symbol: "AAA",
    });
    const h = await addHolding(t.repos, b.account.id, c.id);
    await recordCashTransfer(t.repos, {
      date: "2024-01-02",
      investmentAccountId: b.account.id,
      counterAccountId: bank,
      amount_cents: 300_000,
    });
    await recordBuy(t.repos, {
      holdingAccountId: h.id,
      date: "2024-01-10",
      quantity: 10 * SH,
      costCents: 100_000,
    });
    await recordSell(t.repos, {
      holdingAccountId: h.id,
      date: "2025-03-10",
      quantity: 4 * SH,
      proceedsCents: 60_000,
    });
    await recordSell(t.repos, {
      holdingAccountId: h.id,
      date: "2026-03-10",
      quantity: 1 * SH,
      proceedsCents: 20_000,
    });

    const q = t.repos.investmentReports;
    expect(await q.gainYears()).toEqual([2026, 2025]);
    const rows = await q.gainAssignments({ from: "2025-01-01", to: "2025-12-31" });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      open_date: "2024-01-10",
      sold_date: "2025-03-10",
      commodity_name: "AAA Inc, Class A",
      commodity_symbol: "AAA",
      quantity_scale: 1_000_000,
      quantity: 4 * SH,
      cost_cents: 40_000,
      proceeds_cents: 60_000,
      term: "long",
      brokerage_id: b.account.id,
      kind: "retirement",
      tax_treatment: "tax_free",
    });

    const bal = await q.accountBalancesAt(["2024-01-05", "2025-12-31"]);
    const at = (date: string, id: number) =>
      bal.find((r) => r.date === date && r.account_id === id)?.balance_cents;
    expect(at("2024-01-05", b.cash.id)).toBe(300_000);
    expect(at("2025-12-31", b.cash.id)).toBe(300_000 - 100_000 + 60_000);
    expect(await q.accountBalancesAt([])).toEqual([]);
  });
});
