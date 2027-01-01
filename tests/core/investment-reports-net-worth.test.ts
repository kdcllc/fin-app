/** netWorth: month-end points, holdings at market (not cost), liabilities, flags (invented data). */
import { afterEach, describe, expect, it } from "vitest";
import {
  addHolding,
  createBrokerageAccount,
  holdings,
  recordBuy,
  recordCashTransfer,
  recordSell,
  netWorth,
} from "../../src/core";
import { netWorthDates } from "../../src/core/investments/reports/net-worth";
import { openTestDb, type TestDb } from "../support/test-db";

const SH = 1_000_000;
let t: TestDb;
afterEach(() => t?.close());

async function equityTxn(accountId: number, date: string, rawCents: number) {
  const equity = (await t.repos.ledger.getSystemAccount("opening_balances"))!;
  await t.repos.ledger.insertTransaction({
    date,
    memo: "Sample",
    splits: [
      { account_id: accountId, amount_cents: rawCents },
      { account_id: equity.id, amount_cents: -rawCents },
    ],
  });
}

async function makeBook() {
  t = openTestDb({ newBook: true, modules: ["investments"] });
  const assetRoot = (await t.repos.ledger.getSystemAccount("root_asset"))!;
  const liabRoot = (await t.repos.ledger.getSystemAccount("root_liability"))!;
  const checking = await t.repos.ledger.insertAccount({
    name: "Sample Checking",
    type: "ASSET",
    parent_id: assetRoot.id,
  });
  const card = await t.repos.ledger.insertAccount({
    name: "Sample Card",
    type: "LIABILITY",
    parent_id: liabRoot.id,
  });
  await equityTxn(checking.id, "2025-01-02", 1_000_000);
  await equityTxn(card.id, "2025-01-15", -30_000);
  await equityTxn(card.id, "2025-03-10", -20_000);
  const b = await createBrokerageAccount(t.repos, { name: "Sample Brokerage", kind: "brokerage" });
  await recordCashTransfer(t.repos, {
    date: "2025-01-05",
    investmentAccountId: b.account.id,
    counterAccountId: checking.id,
    amount_cents: 500_000,
  });
  const c = await t.repos.commodities.create({ kind: "stock", name: "AAA Inc", symbol: "AAA" });
  const h = await addHolding(t.repos, b.account.id, c.id);
  await recordBuy(t.repos, {
    holdingAccountId: h.id,
    date: "2025-01-10",
    quantity: 10 * SH,
    costCents: 100_000,
  });
  await t.repos.prices.upsert({
    commodity_id: c.id,
    date: "2025-02-28",
    price: 120 * SH,
    source: "manual",
  });
  return { b, c, h };
}

describe("netWorthDates", () => {
  it("lists month-ends and ends on the end date", () => {
    expect(netWorthDates(3, "2025-03-15")).toEqual(["2025-01-31", "2025-02-28", "2025-03-15"]);
    expect(netWorthDates(2, "2024-01-31")).toEqual(["2023-12-31", "2024-01-31"]);
    expect(netWorthDates(1, "2024-02-10")).toEqual(["2024-02-10"]);
  });
});

describe("netWorth", () => {
  it("equals a hand sum at two dates, with a liability and a stale price", async () => {
    await makeBook();
    const report = await netWorth(t.repos, { months: 2, endDate: "2025-03-15" });
    // Feb 28: checking 5,000.00 + brokerage Cash 4,000.00 + 10 sh at 12.00 = 1,200.00.
    // Card owes 300.00.
    expect(report.points[0]).toEqual({
      date: "2025-02-28",
      assets_cents: 500_000 + 400_000 + 120_000,
      liabilities_cents: 30_000,
      net_cents: 1_020_000 - 30_000,
      flagged: 0,
    });
    // Mar 15: same assets (price is from Feb 28, so stale); card owes 500.00.
    expect(report.points[1]).toEqual({
      date: "2025-03-15",
      assets_cents: 1_020_000,
      liabilities_cents: 50_000,
      net_cents: 970_000,
      flagged: 1,
    });
    expect(report.flags).toHaveLength(1);
    expect(report.flags[0]).toMatchObject({
      date: "2025-03-15",
      flag: "stale_price",
      priceDate: "2025-02-28",
    });
  });

  it("does not count a holding at its ledger cost as well as at market", async () => {
    await makeBook();
    const [point] = (await netWorth(t.repos, { months: 1, endDate: "2025-02-28" })).points;
    // Market 1,200.00 only: cost 1,000.00 must not be added on top.
    expect(point!.assets_cents).toBe(1_020_000);
    expect(point!.assets_cents).not.toBe(1_020_000 + 100_000);
    expect(point!.assets_cents).not.toBe(920_000);
  });

  it("values a holding without any price at cost and flags it", async () => {
    await makeBook();
    const [point] = (await netWorth(t.repos, { months: 1, endDate: "2025-01-31" })).points;
    // Jan 31: no price at all, so AAA is at its 1,000.00 cost.
    expect(point).toMatchObject({ assets_cents: 500_000 + 400_000 + 100_000, flagged: 1 });
  });

  it("rejects an invalid end date (IR-F8)", async () => {
    t = openTestDb({ newBook: true, modules: ["investments"] });
    for (const bad of ["not-a-date", "2025-13-01", "2025-02-30", ""]) {
      await expect(netWorth(t.repos, { months: 2, endDate: bad })).rejects.toThrow(/valid date/);
    }
    await expect(netWorth(t.repos, { months: 1, endDate: "2024-02-29" })).resolves.toBeDefined();
  });

  it("values every date from one cumulative read and matches a buy-then-sell history (IR-F7)", async () => {
    const { h } = await makeBook();
    await recordSell(t.repos, {
      holdingAccountId: h.id,
      date: "2025-03-05",
      quantity: 4 * SH,
      proceedsCents: 50_000,
    });
    const report = await netWorth(t.repos, { months: 3, endDate: "2025-03-15" });
    // Jan 31: 10 sh unpriced at cost 1,000.00; Feb 28: 10 sh at 12.00; Mar 15: 6 sh at the
    // Feb 28 price (stale) = 720.00, with cost-basis cash of 4,000.00 + 500.00 proceeds.
    expect(report.points.map((p) => p.assets_cents)).toEqual([
      500_000 + 400_000 + 100_000,
      500_000 + 400_000 + 120_000,
      500_000 + 450_000 + 72_000,
    ]);
    expect(report.points.map((p) => p.flagged)).toEqual([1, 0, 1]);
  });

  it("counts the holding of an archived account that still has a balance (IR-F5)", async () => {
    const { h } = await makeBook();
    await t.repos.ledger.updateAccount(h.id, { archived: true });
    const [point] = (await netWorth(t.repos, { months: 1, endDate: "2025-02-28" })).points;
    expect(point!.assets_cents).toBe(1_020_000);
  });

  it("does not flag a fully sold holding that has no price (IR-F9)", async () => {
    const { h } = await makeBook();
    await recordSell(t.repos, {
      holdingAccountId: h.id,
      date: "2025-03-01",
      quantity: 10 * SH,
      proceedsCents: 130_000,
    });
    const [point] = (await netWorth(t.repos, { months: 1, endDate: "2025-03-15" })).points;
    expect(point!.flagged).toBe(0);
  });

  it("values a raw sale of an unpriced holding like the per-date path (no negative value)", async () => {
    const { h } = await makeBook();
    const equity = (await t.repos.ledger.getSystemAccount("opening_balances"))!;
    // Raw sale: no lots consumed; 13 proceeds-worth of cents leave the holding account.
    await t.repos.ledger.insertTransaction({
      date: "2025-01-20",
      memo: "Sample raw sale",
      splits: [
        { account_id: h.id, amount_cents: -130_000, quantity: -10 * SH },
        { account_id: equity.id, amount_cents: 130_000 },
      ],
    });
    const [after] = (await netWorth(t.repos, { months: 1, endDate: "2025-01-31" })).points;
    // Jan 31 has no price: fully sold holding is worth 0, not -30,000; cash 900,000 stays.
    expect(after!.assets_cents).toBe(500_000 + 400_000);
  });

  it("values a partial raw sale of an unpriced holding at the lot-replay cost", async () => {
    const { h } = await makeBook();
    const equity = (await t.repos.ledger.getSystemAccount("opening_balances"))!;
    await t.repos.ledger.insertTransaction({
      date: "2025-01-20",
      memo: "Sample partial raw sale",
      splits: [
        { account_id: h.id, amount_cents: -60_000, quantity: -4 * SH },
        { account_id: equity.id, amount_cents: 60_000 },
      ],
    });
    const [point] = (await netWorth(t.repos, { months: 1, endDate: "2025-01-31" })).points;
    const replay = (await holdings(t.repos, { asOf: "2025-01-31" })).find(
      (p) => p.accountId === h.id,
    )!;
    expect(replay.quantity).toBe(6 * SH);
    expect(point!.assets_cents).toBe(500_000 + 400_000 + replay.costBasisCents);
    expect(replay.costBasisCents).toBeGreaterThanOrEqual(0);
  });

  it("returns zeros for an empty book", async () => {
    t = openTestDb({ newBook: true, modules: ["investments"] });
    const r = await netWorth(t.repos, { months: 2, endDate: "2025-03-15" });
    expect(r.points.map((p) => p.net_cents)).toEqual([0, 0]);
    expect(r.flags).toEqual([]);
  });
});
