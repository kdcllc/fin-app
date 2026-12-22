import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ValidationError,
  addHolding,
  createBrokerageAccount,
  holdings,
  investmentInputOf,
  postTransaction,
  recordBuy,
  recordCapitalGainDistribution,
  recordDividend,
  recordInterest,
  recordInvestmentFee,
  recordReinvestedDividend,
  recordReturnOfCapital,
  recordSell,
  recordStockSplit,
  replaceInvestmentTransaction,
  transferInKind,
  type BrokerageAccountInput,
  type Commodity,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

// Invented brokerages, symbols, quantities and prices only (CLAUDE.md rule 6).
const SH = 1_000_000;

describe("investmentInputOf and replaceInvestmentTransaction", () => {
  let t: TestDb;
  beforeEach(() => {
    t = openTestDb();
  });
  afterEach(() => t.close());

  async function setup(input: Partial<BrokerageAccountInput> = {}) {
    const b = await createBrokerageAccount(t.repos, {
      name: "Sample Brokerage",
      kind: "brokerage",
      ...input,
    });
    const commodity: Commodity = await t.repos.commodities.create({
      kind: "stock",
      name: "Example EXA",
      symbol: "EXA",
    });
    const holding = await addHolding(t.repos, b.account.id, commodity.id);
    return { ...b, commodity, holding };
  }

  async function openLots(accountId: number) {
    const out: { date: string; open: number; basis: number }[] = [];
    for (const lot of await t.repos.lots.listByAccount(accountId)) {
      const as = await t.repos.lots.listAssignmentsByLot(lot.id);
      const open = lot.quantity - as.reduce((s, a) => s + a.quantity, 0);
      const basis = lot.cost_cents - as.reduce((s, a) => s + a.cost_cents, 0);
      if (open > 0) out.push({ date: lot.open_date, open, basis });
    }
    return out;
  }

  async function cashBalance(accountId: number): Promise<number> {
    const rows = await t.db.select<{ s: number }>(
      "SELECT COALESCE(SUM(amount_cents), 0) AS s FROM splits WHERE account_id = ?",
      [accountId],
    );
    return rows[0].s;
  }

  const base = { memo: "Invented memo", payeeId: null };

  describe("round trip per kind", () => {
    it("buy", async () => {
      const s = await setup();
      const input = {
        ...base,
        date: "2024-01-10",
        holdingAccountId: s.holding.id,
        quantity: 10 * SH,
        costCents: 100_000,
        feeCents: 0,
      };
      const txn = await recordBuy(t.repos, input);
      expect(await investmentInputOf(t.repos, txn.id)).toEqual({ kind: "buy", input });
    });

    it("sell (default method and specific lots)", async () => {
      const s = await setup();
      const h = s.holding.id;
      await recordBuy(t.repos, {
        date: "2024-01-10",
        holdingAccountId: h,
        quantity: 10 * SH,
        costCents: 100_000,
      });
      await recordBuy(t.repos, {
        date: "2024-02-10",
        holdingAccountId: h,
        quantity: 10 * SH,
        costCents: 120_000,
      });
      const fifo = {
        ...base,
        date: "2024-03-01",
        holdingAccountId: h,
        quantity: 4 * SH,
        proceedsCents: 50_000,
        feeCents: 0,
      };
      const sold = await recordSell(t.repos, fifo);
      expect(await investmentInputOf(t.repos, sold.id)).toEqual({ kind: "sell", input: fifo });

      const second = (await t.repos.lots.listByAccount(h))[1];
      const specific = {
        ...base,
        date: "2024-04-01",
        holdingAccountId: h,
        quantity: 3 * SH,
        proceedsCents: 40_000,
        feeCents: 0,
        lots: [{ lotId: second.id, quantity: 3 * SH }],
      };
      const picked = await recordSell(t.repos, specific);
      expect(await investmentInputOf(t.repos, picked.id)).toEqual({
        kind: "sell",
        input: specific,
      });
    });

    it("dividend, interest, fee and capital gain distribution", async () => {
      const s = await setup();
      const cash = { ...base, date: "2024-05-01", accountId: s.account.id, amountCents: 1_234 };
      const div = await recordDividend(t.repos, cash);
      expect(await investmentInputOf(t.repos, div.id)).toEqual({ kind: "dividend", input: cash });
      const int = await recordInterest(t.repos, cash);
      expect(await investmentInputOf(t.repos, int.id)).toEqual({ kind: "interest", input: cash });
      const fee = await recordInvestmentFee(t.repos, cash);
      expect(await investmentInputOf(t.repos, fee.id)).toEqual({ kind: "fee", input: cash });
      const cgd = {
        ...base,
        date: "2024-05-02",
        accountId: s.account.id,
        shortTermCents: 300,
        longTermCents: 700,
      };
      const dist = await recordCapitalGainDistribution(t.repos, cgd);
      expect(await investmentInputOf(t.repos, dist.id)).toEqual({
        kind: "capital_gain_distribution",
        input: cgd,
      });
    });

    it("reinvested dividend, return of capital and stock split", async () => {
      const s = await setup();
      const h = s.holding.id;
      await recordBuy(t.repos, {
        date: "2024-01-10",
        holdingAccountId: h,
        quantity: 10 * SH,
        costCents: 100_000,
      });
      const reinvest = {
        ...base,
        date: "2024-02-01",
        holdingAccountId: h,
        amountCents: 2_500,
        quantity: SH / 4,
      };
      const r = await recordReinvestedDividend(t.repos, reinvest);
      expect(await investmentInputOf(t.repos, r.id)).toEqual({
        kind: "reinvested_dividend",
        input: reinvest,
      });
      const roc = { ...base, date: "2024-03-01", holdingAccountId: h, amountCents: 5_000 };
      const rc = await recordReturnOfCapital(t.repos, roc);
      expect(await investmentInputOf(t.repos, rc.id)).toEqual({
        kind: "return_of_capital",
        input: roc,
      });
      const split = {
        ...base,
        date: "2024-04-01",
        holdingAccountId: h,
        quantityChange: 10_250_000,
      };
      const sp = await recordStockSplit(t.repos, split);
      expect(await investmentInputOf(t.repos, sp.id)).toEqual({
        kind: "stock_split",
        input: split,
      });
    });

    it("transfer in kind", async () => {
      const s = await setup();
      const other = await createBrokerageAccount(t.repos, {
        name: "Other Brokerage",
        kind: "brokerage",
      });
      await recordBuy(t.repos, {
        date: "2024-01-10",
        holdingAccountId: s.holding.id,
        quantity: 10 * SH,
        costCents: 100_000,
      });
      const input = {
        ...base,
        date: "2024-06-01",
        fromHoldingAccountId: s.holding.id,
        toBrokerageId: other.account.id,
        quantity: 4 * SH,
      };
      const moved = await transferInKind(t.repos, input);
      expect(await investmentInputOf(t.repos, moved.id)).toEqual({
        kind: "transfer_in_kind",
        input,
      });
    });

    it("throws ValidationError for an unknown shape or id", async () => {
      const s = await setup();
      const accounts = await t.repos.ledger.listAccounts();
      const expense = accounts.find((a) => a.type === "EXPENSE" && !a.placeholder);
      const other = expense ?? accounts.find((a) => a.system_role === "root_expense");
      const plain = await postTransaction(t.repos.ledger, {
        date: "2024-01-01",
        memo: "Invented",
        payee_id: null,
        splits: [
          { account_id: s.cash.id, amount_cents: 500 },
          { account_id: (other ?? s.cash).id, amount_cents: -500 },
        ],
      });
      await expect(investmentInputOf(t.repos, plain.id)).rejects.toBeInstanceOf(ValidationError);
      await expect(investmentInputOf(t.repos, 999_999)).rejects.toBeInstanceOf(ValidationError);
    });
  });

  describe("replace", () => {
    it("editing a dividend amount updates the cash balance", async () => {
      const s = await setup();
      const div = await recordDividend(t.repos, {
        ...base,
        date: "2024-05-01",
        accountId: s.account.id,
        amountCents: 1_000,
      });
      expect(await cashBalance(s.cash.id)).toBe(1_000);
      const { kind, input } = await investmentInputOf(t.repos, div.id);
      expect(kind).toBe("dividend");
      const next = await replaceInvestmentTransaction(t.repos, div.id, "dividend", {
        ...(input as { date: string; accountId: number; amountCents: number }),
        amountCents: 1_750,
      });
      expect(await cashBalance(s.cash.id)).toBe(1_750);
      expect(await t.repos.ledger.getTransaction(div.id)).toBeNull();
      expect((await investmentInputOf(t.repos, next.id)).input).toMatchObject({
        amountCents: 1_750,
      });
    });

    it("editing a split ratio rescales lots and keeps a later sale's gain right", async () => {
      const s = await setup();
      const h = s.holding.id;
      await recordBuy(t.repos, {
        date: "2024-01-10",
        holdingAccountId: h,
        quantity: 10 * SH,
        costCents: 100_000,
      });
      const split = await recordStockSplit(t.repos, {
        ...base,
        date: "2024-02-01",
        holdingAccountId: h,
        quantityChange: 10 * SH,
      });
      // A later sale that needs the split's units (so the split cannot simply be deleted first).
      await recordSell(t.repos, {
        date: "2024-03-01",
        holdingAccountId: h,
        quantity: 15 * SH,
        proceedsCents: 90_000,
      });
      expect(await openLots(h)).toEqual([{ date: "2024-01-10", open: 5 * SH, basis: 25_000 }]);

      // 2 for 1 becomes 3 for 1: 10 more units become 20 more.
      await replaceInvestmentTransaction(t.repos, split.id, "stock_split", {
        ...base,
        date: "2024-02-01",
        holdingAccountId: h,
        quantityChange: 20 * SH,
      });
      expect(await openLots(h)).toEqual([{ date: "2024-01-10", open: 15 * SH, basis: 50_000 }]);
      const [position] = await holdings(t.repos, { asOf: "2024-12-31" });
      expect(position.quantity).toBe(15 * SH);
      expect(position.costBasisCents).toBe(50_000);
    });

    it("editing a sale keeps its specific lots and rebuilds gains", async () => {
      const s = await setup();
      const h = s.holding.id;
      await recordBuy(t.repos, {
        date: "2024-01-10",
        holdingAccountId: h,
        quantity: 10 * SH,
        costCents: 100_000,
      });
      await recordBuy(t.repos, {
        date: "2024-02-10",
        holdingAccountId: h,
        quantity: 10 * SH,
        costCents: 200_000,
      });
      const second = (await t.repos.lots.listByAccount(h))[1];
      const sale = await recordSell(t.repos, {
        date: "2024-03-01",
        holdingAccountId: h,
        quantity: 5 * SH,
        proceedsCents: 120_000,
        lots: [{ lotId: second.id, quantity: 5 * SH }],
      });
      const entry = await investmentInputOf(t.repos, sale.id);
      if (entry.kind !== "sell") throw new Error("expected a sell");
      const next = await replaceInvestmentTransaction(t.repos, sale.id, "sell", {
        ...entry.input,
        proceedsCents: 130_000,
      });
      // Still from the second lot (basis 100,000 for 5 shares): gain 30,000.
      const gain = next.splits.reduce(
        (sum, sp) =>
          sp.account_id !== h && sp.account_id !== s.cash.id ? sum - sp.amount_cents : sum,
        0,
      );
      expect(gain).toBe(30_000);
      expect(await openLots(h)).toEqual([
        { date: "2024-01-10", open: 10 * SH, basis: 100_000 },
        { date: "2024-02-10", open: 5 * SH, basis: 100_000 },
      ]);
    });

    it("rolls back when the new input is invalid", async () => {
      const s = await setup();
      const h = s.holding.id;
      const buy = await recordBuy(t.repos, {
        date: "2024-01-10",
        holdingAccountId: h,
        quantity: 10 * SH,
        costCents: 100_000,
      });
      await recordSell(t.repos, {
        date: "2024-03-01",
        holdingAccountId: h,
        quantity: 8 * SH,
        proceedsCents: 90_000,
      });
      await expect(
        replaceInvestmentTransaction(t.repos, buy.id, "buy", {
          date: "2024-01-10",
          holdingAccountId: h,
          quantity: 5 * SH,
          costCents: 50_000,
        }),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(await t.repos.ledger.getTransaction(buy.id)).not.toBeNull();
      expect(await openLots(h)).toEqual([{ date: "2024-01-10", open: 2 * SH, basis: 20_000 }]);
    });
  });

  describe("replace a transfer in kind whose shares were later sold", () => {
    // Source: 10 sh for 100,000 (2024-01-10) and 10 sh for 150,000 (2024-03-10).
    // Destination: its own 10 sh for 200,000 (2024-02-01), 12 sh moved in on 2024-06-01
    // (lots 2024-01-10 10 sh / 100,000 and 2024-03-10 2 sh / 30,000), then 15 sh sold
    // on 2025-06-01 for 300,000: FIFO 10 sh / 100,000 + 5 sh / 100,000, gain 100,000.
    async function scenario() {
      const s = await setup();
      const other = await createBrokerageAccount(t.repos, {
        name: "Other Brokerage",
        kind: "brokerage",
      });
      const dest = await addHolding(t.repos, other.account.id, s.commodity.id);
      await recordBuy(t.repos, {
        date: "2024-01-10",
        holdingAccountId: s.holding.id,
        quantity: 10 * SH,
        costCents: 100_000,
      });
      await recordBuy(t.repos, {
        date: "2024-03-10",
        holdingAccountId: s.holding.id,
        quantity: 10 * SH,
        costCents: 150_000,
      });
      await recordBuy(t.repos, {
        date: "2024-02-01",
        holdingAccountId: dest.id,
        quantity: 10 * SH,
        costCents: 200_000,
      });
      const input = {
        ...base,
        date: "2024-06-01",
        fromHoldingAccountId: s.holding.id,
        toBrokerageId: other.account.id,
        quantity: 12 * SH,
      };
      const moved = await transferInKind(t.repos, input);
      const sale = await recordSell(t.repos, {
        date: "2025-06-01",
        holdingAccountId: dest.id,
        quantity: 15 * SH,
        proceedsCents: 300_000,
      });
      const gainOf = async () => {
        const txn = await t.repos.ledger.getTransaction(sale.id);
        if (txn === null) throw new Error("sale missing");
        return txn.splits.reduce(
          (sum, sp) =>
            sp.account_id !== dest.id && sp.account_id !== other.cash.id
              ? sum - sp.amount_cents
              : sum,
          0,
        );
      };
      return { s, dest, input, moved, gainOf };
    }

    it("a memo-only edit succeeds and leaves lots and gains unchanged", async () => {
      const { s, dest, input, moved, gainOf } = await scenario();
      expect(await gainOf()).toBe(100_000);
      const next = await replaceInvestmentTransaction(t.repos, moved.id, "transfer_in_kind", {
        ...input,
        memo: "Invented new memo",
      });
      expect(next.memo).toBe("Invented new memo");
      expect(await t.repos.ledger.getTransaction(moved.id)).toBeNull();
      expect(await gainOf()).toBe(100_000);
      expect(await openLots(dest.id)).toEqual([
        { date: "2024-02-01", open: 5 * SH, basis: 100_000 },
        { date: "2024-03-10", open: 2 * SH, basis: 30_000 },
      ]);
      expect(await openLots(s.holding.id)).toEqual([
        { date: "2024-03-10", open: 8 * SH, basis: 120_000 },
      ]);
    });

    it("a smaller transfer that the later sale still fits rebuilds lots and its gain", async () => {
      const { s, dest, input, moved, gainOf } = await scenario();
      await replaceInvestmentTransaction(t.repos, moved.id, "transfer_in_kind", {
        ...input,
        quantity: 8 * SH,
      });
      // Moved: 8 sh / 80,000 (2024-01-10). Sale: 8 sh / 80,000 + 7 sh / 140,000; gain 80,000.
      expect(await gainOf()).toBe(80_000);
      expect(await openLots(dest.id)).toEqual([
        { date: "2024-02-01", open: 3 * SH, basis: 60_000 },
      ]);
      expect(await openLots(s.holding.id)).toEqual([
        { date: "2024-01-10", open: 2 * SH, basis: 20_000 },
        { date: "2024-03-10", open: 10 * SH, basis: 150_000 },
      ]);
    });

    it("a transfer too small for the later sale is refused and nothing changes", async () => {
      const { s, dest, input, moved, gainOf } = await scenario();
      await expect(
        replaceInvestmentTransaction(t.repos, moved.id, "transfer_in_kind", {
          ...input,
          quantity: 4 * SH,
        }),
      ).rejects.toThrow(/would close more units than it holds/);
      expect(await t.repos.ledger.getTransaction(moved.id)).not.toBeNull();
      expect(await gainOf()).toBe(100_000);
      expect(await openLots(dest.id)).toEqual([
        { date: "2024-02-01", open: 5 * SH, basis: 100_000 },
        { date: "2024-03-10", open: 2 * SH, basis: 30_000 },
      ]);
      expect(await openLots(s.holding.id)).toEqual([
        { date: "2024-03-10", open: 8 * SH, basis: 120_000 },
      ]);
    });
  });
});
