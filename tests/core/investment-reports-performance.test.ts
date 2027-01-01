/** xirr and performance: known rates, external flows only (invented data). */
import { afterEach, describe, expect, it } from "vitest";
import {
  addHolding,
  createBrokerageAccount,
  performance,
  recordBuy,
  recordCashTransfer,
  recordDividend,
  xirr,
} from "../../src/core";
import { xirrDetailed } from "../../src/core/investments/reports/performance";
import { openTestDb, type TestDb } from "../support/test-db";

const SH = 1_000_000;
let t: TestDb;
afterEach(() => t?.close());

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

async function cashOf(brokerageId: number): Promise<number> {
  const all = await t.repos.ledger.listAccounts();
  return all.find((a) => a.name === "Cash" && a.parent_id === brokerageId)!.id;
}

/** Brokerage with a deposit, a 10-share buy, a dividend and a price (no withdrawal yet). */
async function scenario() {
  t = openTestDb({ newBook: true, modules: ["investments"] });
  const b = await createBrokerageAccount(t.repos, { name: "Sample Brokerage", kind: "brokerage" });
  const c = await t.repos.commodities.create({ kind: "stock", name: "AAA Inc", symbol: "AAA" });
  const h = await addHolding(t.repos, b.account.id, c.id);
  const chk = await checking();
  await recordCashTransfer(t.repos, {
    date: "2025-01-02",
    investmentAccountId: b.account.id,
    counterAccountId: chk,
    amount_cents: 100_000,
  });
  await recordBuy(t.repos, {
    holdingAccountId: h.id,
    date: "2025-01-02",
    quantity: 10 * SH,
    costCents: 80_000,
  });
  await recordDividend(t.repos, {
    date: "2025-06-01",
    accountId: b.account.id,
    amountCents: 1_000,
  });
  await t.repos.prices.upsert({
    commodity_id: c.id,
    date: "2026-01-02",
    price: 100 * SH, // 10 sh at 100.00 = 100,000 cents
    source: "manual",
  });
  return { b, chk };
}

describe("xirr", () => {
  it("returns 10% for 100,000 in and 110,000 out 365 days later", () => {
    // -100000 + 110000 / (1+r) = 0 -> r = 0.10
    const r = xirr([
      { date: "2025-01-01", cents: -100_000 },
      { date: "2026-01-01", cents: 110_000 },
    ]);
    expect(r).not.toBeNull();
    expect(Math.abs(r! - 0.1)).toBeLessThan(1e-6);
  });

  it("solves two deposits (checked by hand at r = 10%)", () => {
    // Dates 365 days apart (t = 0, 1, 2 years). At r = 0.10:
    // -100000 - 100000/1.1 + 231000/1.21 = -100000 - 90909.09 + 190909.09 = 0.
    const r = xirr([
      { date: "2025-01-01", cents: -100_000 },
      { date: "2026-01-01", cents: -100_000 },
      { date: "2027-01-01", cents: 231_000 },
    ]);
    expect(Math.abs(r! - 0.1)).toBeLessThan(1e-6);
  });

  it("handles a loss (negative rate)", () => {
    // -100000 + 90000/(1+r) = 0 -> r = -0.10
    const r = xirr([
      { date: "2025-01-01", cents: -100_000 },
      { date: "2026-01-01", cents: 90_000 },
    ]);
    expect(Math.abs(r! + 0.1)).toBeLessThan(1e-6);
  });

  it("returns null without a sign change or on a single date", () => {
    expect(
      xirr([
        { date: "2025-01-01", cents: -100_000 },
        { date: "2026-01-01", cents: -50_000 },
      ]),
    ).toBeNull();
    expect(
      xirr([
        { date: "2025-01-01", cents: -100_000 },
        { date: "2025-01-01", cents: 110_000 },
      ]),
    ).toBeNull();
    expect(xirr([])).toBeNull();
  });
});

describe("performance", () => {
  it("keeps the dividend inside the return: 21% on 100,000 in, 121,000 out", async () => {
    // Cash 100,000 - 80,000 buy + 1,000 dividend = 21,000; holding 100,000; end 121,000.
    // -100000 + 121000/(1+r) over 365 days -> r = 0.21 (a dividend counted as a flow would differ).
    await scenario();
    const report = await performance(t.repos, { period: "all", today: "2026-01-02" });
    const all = report.rows.find((r) => r.scope === "all")!;
    expect(all.end_value_cents).toBe(121_000);
    expect(all.start_value_cents).toBe(0);
    expect(all.net_flows_cents).toBe(100_000);
    expect(Math.abs(all.xirr! - 0.21)).toBeLessThan(1e-4);
    const own = report.rows.find((r) => r.scope !== "all")!;
    expect(Math.abs(own.xirr! - 0.21)).toBeLessThan(1e-4);
    expect(report.flags).toEqual([]);
  });

  it("treats a withdrawal as an external flow", async () => {
    const { b, chk } = await scenario();
    await recordCashTransfer(t.repos, {
      date: "2025-07-02",
      investmentAccountId: b.account.id,
      counterAccountId: chk,
      amount_cents: -11_000,
    });
    const report = await performance(t.repos, { period: "all", today: "2026-01-02" });
    const all = report.rows.find((r) => r.scope === "all")!;
    expect(all.net_flows_cents).toBe(89_000);
    expect(all.end_value_cents).toBe(110_000);
    // Independent check: the rate zeroes the dated flows (days 0, 181, 365).
    const r = all.xirr!;
    const residual =
      -100_000 + 11_000 * Math.pow(1 + r, -181 / 365) + 110_000 * Math.pow(1 + r, -365 / 365);
    expect(Math.abs(residual)).toBeLessThan(0.01);
    expect(r).toBeGreaterThan(0.21);
    expect(r).toBeLessThan(0.25);
  });

  it("nets a transfer between two brokerages to zero for the overall row", async () => {
    const { b } = await scenario();
    const b2 = await createBrokerageAccount(t.repos, {
      name: "Second Brokerage",
      kind: "brokerage",
    });
    await recordCashTransfer(t.repos, {
      date: "2025-03-01",
      investmentAccountId: b.account.id,
      counterAccountId: await cashOf(b2.account.id),
      amount_cents: -5_000,
    });
    const report = await performance(t.repos, { period: "all", today: "2026-01-02" });
    const all = report.rows.find((r) => r.scope === "all")!;
    expect(all.net_flows_cents).toBe(100_000);
    expect(Math.abs(all.xirr! - 0.21)).toBeLessThan(1e-4);
    const second = report.rows.find((r) => r.scope === b2.account.id)!;
    expect(second.net_flows_cents).toBe(5_000);
    expect(second.end_value_cents).toBe(5_000);
  });

  it("reports a reason instead of a figure for empty and short periods", async () => {
    await scenario();
    const empty = await performance(t.repos, { period: "all", today: "2024-06-01" });
    expect(empty.rows.every((r) => r.xirr === null && r.reason === "no activity")).toBe(true);
    const short = await performance(t.repos, { period: "all", today: "2025-01-20" });
    expect(short.rows.find((r) => r.scope === "all")!.reason).toBe("under 30 days");
  });

  it("uses the opening market value for a YTD period", async () => {
    await scenario();
    const report = await performance(t.repos, { period: "ytd", today: "2026-01-02" });
    const all = report.rows.find((r) => r.scope === "all")!;
    // Opening value on 2026-01-01 (unpriced holding at cost 80,000 + cash 21,000); only 1 day ytd.
    expect(all.start_value_cents).toBe(101_000);
    expect(all.reason).toBe("under 30 days");
    expect(report.flags.length).toBeGreaterThan(0);
  });
});

describe("xirr reasons reach the report row", () => {
  it("carries did_not_converge as a machine code on the row", async () => {
    t = openTestDb({ newBook: true, modules: ["investments"] });
    const b = await createBrokerageAccount(t.repos, {
      name: "Sample Brokerage",
      kind: "brokerage",
    });
    const chk = await checking();
    await recordCashTransfer(t.repos, {
      date: "2025-01-02",
      investmentAccountId: b.account.id,
      counterAccountId: chk,
      amount_cents: 1,
    });
    await recordDividend(t.repos, {
      date: "2025-06-01",
      accountId: b.account.id,
      amountCents: 100_000_000,
    });
    const report = await performance(t.repos, { period: "all", today: "2026-01-02" });
    const all = report.rows.find((r) => r.scope === "all")!;
    expect(all.xirr).toBeNull();
    expect(all.reason).toBe("did_not_converge");
  });
});

describe("xirr reasons and edge cases (IR-F10)", () => {
  it("reports no_sign_change and did_not_converge as different reasons", () => {
    const none = xirrDetailed([
      { date: "2025-01-01", cents: -100_000 },
      { date: "2026-01-01", cents: -50_000 },
    ]);
    expect(none).toMatchObject({ rate: null, reason: "no_sign_change" });
    // Roots lie beyond the bracket [-0.9999, 10]: 1,000,000 out for 1 in, a year later.
    const far = xirrDetailed([
      { date: "2025-01-01", cents: -1 },
      { date: "2026-01-01", cents: 100_000_000 },
    ]);
    expect(far).toMatchObject({ rate: null, reason: "did_not_converge" });
  });

  it("flags multiple possible rates when the flows change sign twice", () => {
    const flows = [
      { date: "2025-01-01", cents: -100_000 },
      { date: "2025-07-01", cents: 230_000 },
      { date: "2026-01-01", cents: -132_000 },
    ];
    expect(xirrDetailed(flows).multipleRates).toBe(true);
    expect(
      xirrDetailed([
        { date: "2025-01-01", cents: -100_000 },
        { date: "2026-01-01", cents: 110_000 },
      ]).multipleRates,
    ).toBe(false);
  });

  it("copies both onto the report row", async () => {
    const { b, chk } = await scenario();
    await recordCashTransfer(t.repos, {
      date: "2025-07-02",
      investmentAccountId: b.account.id,
      counterAccountId: chk,
      amount_cents: -11_000,
    });
    await recordCashTransfer(t.repos, {
      date: "2025-09-02",
      investmentAccountId: b.account.id,
      counterAccountId: chk,
      amount_cents: 20_000,
    });
    const all = (await performance(t.repos, { period: "all", today: "2026-01-02" })).rows.find(
      (r) => r.scope === "all",
    )!;
    // Deposit in, withdrawal out, deposit in, final value out: three sign changes.
    expect(all.note).toBe("multiple_rates_possible");
  });

  it("solves one-year and three-year windows across Feb 29", () => {
    const oneYear = xirr([
      { date: "2024-02-29", cents: -100_000 },
      { date: "2025-02-28", cents: 110_000 },
    ]);
    // 365 days between the dates: exactly 10%.
    expect(Math.abs(oneYear! - 0.1)).toBeLessThan(1e-9);
    const threeYear = xirr([
      { date: "2024-02-29", cents: -100_000 },
      { date: "2027-02-28", cents: 133_100 },
    ]);
    // 1095 days = 3 x 365: 10% a year.
    expect(Math.abs(threeYear! - 0.1)).toBeLessThan(1e-9);
  });
});

describe("performance scope (IR-F16)", () => {
  it("leaves holdings without a brokerage out of the overall end value", async () => {
    await scenario();
    // A holding account outside any brokerage, with a price that would inflate XIRR.
    const root = (await t.repos.ledger.getSystemAccount("root_asset"))!;
    const c = await t.repos.commodities.create({ kind: "stock", name: "EEE Inc", symbol: "EEE" });
    const loose = await t.repos.ledger.insertAccount({
      name: "Loose EEE",
      type: "ASSET",
      parent_id: root.id,
      commodity_id: c.id,
    });
    const equity = (await t.repos.ledger.getSystemAccount("opening_balances"))!;
    await t.repos.ledger.insertTransaction({
      date: "2025-01-03",
      memo: "Sample",
      splits: [
        { account_id: loose.id, amount_cents: 50_000, quantity: 10 * SH },
        { account_id: equity.id, amount_cents: -50_000 },
      ],
    });
    await t.repos.prices.upsert({
      commodity_id: c.id,
      date: "2026-01-02",
      price: 1_000 * SH,
      source: "manual",
    });
    const all = (await performance(t.repos, { period: "all", today: "2026-01-02" })).rows.find(
      (r) => r.scope === "all",
    )!;
    expect(all.end_value_cents).toBe(121_000);
  });
});
