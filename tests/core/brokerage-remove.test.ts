import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  EntityInUseError,
  INVESTMENT_ACCOUNT_KINDS,
  RETIREMENT_TYPES,
  ValidationError,
  addHolding,
  brokerageRemoval,
  closeBrokerageAccount,
  createBrokerageAccount,
  currentPrices,
  defaultInvestmentTaxTreatment,
  deleteBrokerageAccount,
  recordBuy,
  recordSell,
} from "../../src/core";
import { createTransfer } from "../../src/core/ledger";
import { createBusiness, setDepositAccounts } from "../../src/core/business/businesses";
import { defaultTreatment } from "../../src/modules/investments/retirement-labels";
import { openTestDb, type TestDb } from "../support/test-db";

// Invented brokerages, symbols and amounts only (CLAUDE.md rule 6). 1 share = 1_000_000.
const SH = 1_000_000;

describe("brokerage delete and close (D10)", () => {
  let t: TestDb;
  beforeEach(() => {
    t = openTestDb();
  });
  afterEach(() => t.close());

  const brokerage = (name = "Sample Brokerage") =>
    createBrokerageAccount(t.repos, { name, kind: "brokerage" });

  async function withBuy() {
    const b = await brokerage();
    const stock = await t.repos.commodities.create({
      kind: "stock",
      name: "Sample Corp",
      symbol: "SMPL",
    });
    const holding = await addHolding(t.repos, b.account.id, stock.id);
    await t.repos.prices.upsert({
      commodity_id: stock.id,
      date: "2031-01-02",
      price: 20_000_000,
      source: "manual",
    });
    await recordBuy(t.repos, {
      date: "2031-01-02",
      holdingAccountId: holding.id,
      quantity: 5 * SH,
      costCents: 10_000,
    });
    return { b, stock, holding };
  }

  async function foreignKeyProblems(): Promise<unknown[]> {
    return t.db.select("PRAGMA foreign_key_check");
  }

  it("deletes an empty brokerage with no orphan rows", async () => {
    const b = await brokerage();
    await addHolding(
      t.repos,
      b.account.id,
      (await t.repos.commodities.create({ kind: "stock", name: "Sample Corp", symbol: "SMPL" })).id,
    );
    expect(await brokerageRemoval(t.repos, b.account.id)).toBe("delete");
    await deleteBrokerageAccount(t.repos, b.account.id);
    const names = (await t.repos.ledger.listAccounts()).map((a) => a.id);
    expect(names).not.toContain(b.account.id);
    expect(names).not.toContain(b.cash.id);
    expect(await t.repos.investmentAccounts.get(b.account.id)).toBeNull();
    expect(await t.repos.investmentAccounts.list()).toEqual([]);
    expect(await foreignKeyProblems()).toEqual([]);
  });

  it("refuses to delete a brokerage with a buy and says close instead", async () => {
    const { b } = await withBuy();
    expect(await brokerageRemoval(t.repos, b.account.id)).toBe("close");
    await expect(deleteBrokerageAccount(t.repos, b.account.id)).rejects.toThrow(EntityInUseError);
    await expect(deleteBrokerageAccount(t.repos, b.account.id)).rejects.toThrow(
      "This brokerage has transactions. Close it instead to keep its history.",
    );
    expect(await t.repos.investmentAccounts.get(b.account.id)).not.toBeNull();
  });

  it("refuses to close while a position or cash is left", async () => {
    const { b, holding } = await withBuy();
    await expect(closeBrokerageAccount(t.repos, b.account.id)).rejects.toThrow(
      "Sell or move its holdings and cash first.",
    );
    // Sold out for a different amount: the position is gone but cash is not zero.
    await recordSell(t.repos, {
      date: "2031-02-01",
      holdingAccountId: holding.id,
      quantity: 5 * SH,
      proceedsCents: 12_000,
    });
    await expect(closeBrokerageAccount(t.repos, b.account.id)).rejects.toBeInstanceOf(
      EntityInUseError,
    );
  });

  it("refuses to close while a position remains even when the cash balance is zero", async () => {
    const b = await brokerage();
    const stock = await t.repos.commodities.create({
      kind: "stock",
      name: "Sample Corp",
      symbol: "SMPL",
    });
    const holding = await addHolding(t.repos, b.account.id, stock.id);
    await t.repos.prices.upsert({
      commodity_id: stock.id,
      date: "2031-01-02",
      price: 20_000_000,
      source: "manual",
    });
    // Deposit exactly the cost first, so the buy leaves the cash account at zero.
    await createTransfer(t.repos.ledger, {
      date: "2031-01-01",
      fromAccountId: (await t.repos.ledger.getSystemAccount("opening_balances"))!.id,
      toAccountId: b.cash.id,
      amount_cents: 10_000,
    });
    await recordBuy(t.repos, {
      date: "2031-01-02",
      holdingAccountId: holding.id,
      quantity: 5 * SH,
      costCents: 10_000,
    });
    const balances = await t.repos.ledger.sumSplitsByAccount();
    expect(balances.find((r) => r.account_id === b.cash.id)?.balance_cents ?? 0).toBe(0);
    await expect(closeBrokerageAccount(t.repos, b.account.id)).rejects.toThrow(
      "Sell or move its holdings and cash first.",
    );
    const tree = (await t.repos.ledger.listAccounts()).filter(
      (a) => a.id === b.account.id || a.parent_id === b.account.id,
    );
    expect(tree.some((a) => a.archived)).toBe(false);
  });

  it("refuses to delete a brokerage whose cash account is a business deposit account", async () => {
    const b = await brokerage();
    const biz = await createBusiness(t.repos, { name: "Sample Biz" });
    await setDepositAccounts(t.repos, biz.id, [b.cash.id]);
    await expect(deleteBrokerageAccount(t.repos, b.account.id)).rejects.toThrow(EntityInUseError);
    await expect(deleteBrokerageAccount(t.repos, b.account.id)).rejects.toThrow(
      "This brokerage's cash account is a business deposit account. Remove it there first.",
    );
    expect(await t.repos.investmentAccounts.get(b.account.id)).not.toBeNull();
    expect(await foreignKeyProblems()).toEqual([]);
  });

  it("closes after selling out, hides the securities from currentPrices, and closing twice is fine", async () => {
    const { b, holding } = await withBuy();
    expect((await currentPrices(t.repos, { date: "2031-01-03" })).securities).toHaveLength(1);
    await recordSell(t.repos, {
      date: "2031-02-01",
      holdingAccountId: holding.id,
      quantity: 5 * SH,
      proceedsCents: 10_000,
    });
    await closeBrokerageAccount(t.repos, b.account.id);
    await closeBrokerageAccount(t.repos, b.account.id);
    const accounts = await t.repos.ledger.listAccounts();
    const tree = accounts.filter((a) => a.id === b.account.id || a.parent_id === b.account.id);
    expect(tree.length).toBeGreaterThanOrEqual(3);
    expect(tree.every((a) => a.archived)).toBe(true);
    expect((await currentPrices(t.repos, { date: "2031-03-01" })).securities).toEqual([]);
    expect(await foreignKeyProblems()).toEqual([]);
  });

  it("refuses an account that is not an investment account", async () => {
    const root = await t.repos.ledger.getSystemAccount("root_asset");
    await expect(deleteBrokerageAccount(t.repos, root!.id)).rejects.toThrow(ValidationError);
    await expect(closeBrokerageAccount(t.repos, 99_999)).rejects.toThrow(ValidationError);
  });
});

describe("defaultInvestmentTaxTreatment", () => {
  it("matches the Retirement screen's rule for every kind and retirement type", () => {
    for (const kind of INVESTMENT_ACCOUNT_KINDS) {
      for (const type of [null, ...RETIREMENT_TYPES]) {
        expect(defaultInvestmentTaxTreatment(kind, type), `${kind}/${String(type)}`).toBe(
          defaultTreatment(kind, type),
        );
      }
    }
  });
});
