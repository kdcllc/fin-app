import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ValidationError,
  addHolding,
  createBrokerageAccount,
  deleteTransaction,
  getRegister,
  holdingTerm,
  holdings,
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
  transferInKind,
  updateTransaction,
  type BrokerageAccountInput,
  type Commodity,
  type LedgerAccount,
  type Transaction,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

// Invented brokerages, symbols, quantities and prices only (CLAUDE.md rule 6).
// Quantities use the default scale: 1 share = 1_000_000.
const SH = 1_000_000;

describe("investment operations", () => {
  let t: TestDb;
  beforeEach(() => {
    t = openTestDb();
  });
  afterEach(() => t.close());

  async function brokerage(input: Partial<BrokerageAccountInput> = {}) {
    return createBrokerageAccount(t.repos, {
      name: "Sample Brokerage",
      kind: "brokerage",
      ...input,
    });
  }

  async function stock(kind: Commodity["kind"] = "stock", symbol = "EXA"): Promise<Commodity> {
    return t.repos.commodities.create({ kind, name: `Example ${symbol}`, symbol });
  }

  /** A brokerage with one holding of a new commodity. */
  async function setup(input: Partial<BrokerageAccountInput> = {}, kind?: Commodity["kind"]) {
    const b = await brokerage(input);
    const commodity = await stock(kind);
    const holding = await addHolding(t.repos, b.account.id, commodity.id);
    return { ...b, commodity, holding };
  }

  async function accountAt(path: string[], role = "root_income"): Promise<LedgerAccount> {
    const accounts = await t.repos.ledger.listAccounts();
    let parent = accounts.find((a) => a.system_role === role);
    for (const name of path) {
      parent = accounts.find((a) => a.parent_id === parent?.id && a.name === name);
    }
    if (parent === undefined) throw new Error(`no account at ${path.join(" > ")}`);
    return parent;
  }

  /** Raw (debit-positive) split sum of an account. */
  async function raw(accountId: number): Promise<number> {
    const rows = await t.db.select<{ s: number }>(
      "SELECT COALESCE(SUM(amount_cents), 0) AS s FROM splits WHERE account_id = ?",
      [accountId],
    );
    return rows[0].s;
  }

  function amountOn(txn: Transaction, accountId: number): number | undefined {
    return txn.splits.find((s) => s.account_id === accountId)?.amount_cents;
  }

  function balanced(txn: Transaction): void {
    expect(txn.splits.reduce((sum, s) => sum + s.amount_cents, 0)).toBe(0);
  }

  async function lotsOf(accountId: number) {
    const lots = await t.repos.lots.listByAccount(accountId);
    const out = [];
    for (const lot of lots) {
      const assigned = await t.repos.lots.listAssignmentsByLot(lot.id);
      out.push({
        open_date: lot.open_date,
        quantity: lot.quantity,
        cost_cents: lot.cost_cents,
        assignments: assigned.map((a) => ({
          quantity: a.quantity,
          cost_cents: a.cost_cents,
          proceeds_cents: a.proceeds_cents,
          term: a.term,
        })),
      });
    }
    return out;
  }

  describe("accounts", () => {
    it("creates a brokerage placeholder, its Cash child and its details in one go", async () => {
      const b = await brokerage({ institution: "Sample Securities" });
      const root = await t.repos.ledger.getSystemAccount("root_asset");
      expect(b.account).toMatchObject({
        name: "Sample Brokerage",
        type: "ASSET",
        parent_id: root?.id,
        placeholder: true,
      });
      expect(b.cash).toMatchObject({ name: "Cash", parent_id: b.account.id, placeholder: false });
      expect(b.details).toMatchObject({
        kind: "brokerage",
        tax_treatment: "taxable",
        cost_basis_method: "fifo",
        institution: "Sample Securities",
      });
      // Plain accounts keep their exact shape: no commodity_id key at all.
      expect(Object.keys(b.cash)).not.toContain("commodity_id");
    });

    it("defaults retirement tax treatment from the retirement type", async () => {
      const roth = await brokerage({
        name: "Sample Roth",
        kind: "retirement",
        retirementType: "roth_ira",
      });
      const trad = await brokerage({
        name: "Sample IRA",
        kind: "retirement",
        retirementType: "traditional_ira",
      });
      expect(roth.details.tax_treatment).toBe("tax_free");
      expect(trad.details.tax_treatment).toBe("tax_deferred");
    });

    it("adds one holding account per commodity and reuses it", async () => {
      const b = await brokerage();
      const c = await stock();
      const h = await addHolding(t.repos, b.account.id, c.id);
      expect(h).toMatchObject({ name: "EXA", parent_id: b.account.id, commodity_id: c.id });
      expect((await addHolding(t.repos, b.account.id, c.id)).id).toBe(h.id);
      await expect(addHolding(t.repos, b.cash.id, c.id)).rejects.toBeInstanceOf(ValidationError);
    });

    it("refuses a scale or kind change once a holding account uses the commodity", async () => {
      const { commodity } = await setup();
      await expect(
        t.repos.commodities.update(commodity.id, { quantity_scale: 1000 }),
      ).rejects.toBeInstanceOf(ValidationError);
      await expect(
        t.repos.commodities.update(commodity.id, { price_scale: 100 }),
      ).rejects.toBeInstanceOf(ValidationError);
      await expect(
        t.repos.commodities.update(commodity.id, { kind: "etf" }),
      ).rejects.toBeInstanceOf(ValidationError);
      // Same values and other fields are fine.
      expect(
        await t.repos.commodities.update(commodity.id, { quantity_scale: 1_000_000, name: "Ex" }),
      ).toMatchObject({ name: "Ex" });
      const unused = await stock("etf", "UNU");
      expect(await t.repos.commodities.update(unused.id, { kind: "mutual_fund" })).toMatchObject({
        kind: "mutual_fund",
      });
    });
  });

  describe("postTransaction quantity rules", () => {
    it("rejects a holding split without quantity and a cash split with one", async () => {
      const { holding, cash } = await setup();
      await expect(
        postTransaction(t.repos.ledger, {
          date: "2026-01-05",
          splits: [
            { account_id: holding.id, amount_cents: 1_000 },
            { account_id: cash.id, amount_cents: -1_000 },
          ],
        }),
      ).rejects.toBeInstanceOf(ValidationError);
      await expect(
        postTransaction(t.repos.ledger, {
          date: "2026-01-05",
          splits: [
            { account_id: holding.id, amount_cents: 1_000, quantity: SH },
            { account_id: cash.id, amount_cents: -1_000, quantity: SH },
          ],
        }),
      ).rejects.toBeInstanceOf(ValidationError);
      const ok = await postTransaction(t.repos.ledger, {
        date: "2026-01-05",
        splits: [
          { account_id: holding.id, amount_cents: 1_000, quantity: SH },
          { account_id: cash.id, amount_cents: -1_000, quantity: null },
        ],
      });
      expect(ok.splits.map((s) => s.quantity)).toEqual([SH, undefined]);
      expect(Object.keys(ok.splits[1])).not.toContain("quantity");
    });

    it("refuses the generic editors on an investment transaction", async () => {
      const { holding, cash } = await setup();
      const buy = await recordBuy(t.repos, {
        holdingAccountId: holding.id,
        date: "2026-01-05",
        quantity: SH,
        costCents: 5_000,
      });
      await expect(
        updateTransaction(t.repos.ledger, buy.id, {
          date: "2026-01-06",
          splits: [
            { account_id: holding.id, amount_cents: 5_000, quantity: SH },
            { account_id: cash.id, amount_cents: -5_000 },
          ],
        }),
      ).rejects.toBeInstanceOf(ValidationError);
      await expect(deleteTransaction(t.repos.ledger, buy.id)).rejects.toBeInstanceOf(
        ValidationError,
      );
    });
  });

  describe("buy and sell", () => {
    it("buys with a fee: cash out cost plus fee, holding in with units, one lot", async () => {
      const { holding, cash } = await setup();
      const buy = await recordBuy(t.repos, {
        holdingAccountId: holding.id,
        date: "2026-01-05",
        quantity: 10 * SH,
        costCents: 100_000,
        feeCents: 495,
      });
      balanced(buy);
      expect(buy.splits.find((s) => s.account_id === holding.id)).toMatchObject({
        amount_cents: 100_495,
        quantity: 10 * SH,
      });
      expect(amountOn(buy, cash.id)).toBe(-100_495);
      expect(await lotsOf(holding.id)).toEqual([
        { open_date: "2026-01-05", quantity: 10 * SH, cost_cents: 100_495, assignments: [] },
      ]);
    });

    async function twoBuys(holdingId: number) {
      await recordBuy(t.repos, {
        holdingAccountId: holdingId,
        date: "2023-01-10",
        quantity: 10 * SH,
        costCents: 100_000,
      });
      await recordBuy(t.repos, {
        holdingAccountId: holdingId,
        date: "2023-06-15",
        quantity: 10 * SH,
        costCents: 150_000,
      });
    }

    it("sells FIFO with hand-computed short and long gains", async () => {
      const { holding, cash } = await setup();
      await twoBuys(holding.id);
      const sale = await recordSell(t.repos, {
        holdingAccountId: holding.id,
        date: "2024-03-01",
        quantity: 15 * SH,
        proceedsCents: 240_000,
        feeCents: 1_000,
      });
      balanced(sale);
      const shortTerm = await accountAt(["Investments", "Capital Gains", "Short-term"]);
      const longTerm = await accountAt(["Investments", "Capital Gains", "Long-term"]);
      // Lot 1: 10 sh, cost 100,000, long. Lot 2: 5 of 10 sh, cost 75,000, short.
      // Net proceeds 239,000 split 10:5 by largest remainder -> 159,333 and 79,667.
      expect(amountOn(sale, cash.id)).toBe(239_000);
      expect(sale.splits.find((s) => s.account_id === holding.id)).toMatchObject({
        amount_cents: -175_000,
        quantity: -15 * SH,
      });
      expect(amountOn(sale, longTerm.id)).toBe(-59_333);
      expect(amountOn(sale, shortTerm.id)).toBe(-4_667);
      expect(await lotsOf(holding.id)).toEqual([
        {
          open_date: "2023-01-10",
          quantity: 10 * SH,
          cost_cents: 100_000,
          assignments: [
            { quantity: 10 * SH, cost_cents: 100_000, proceeds_cents: 159_333, term: "long" },
          ],
        },
        {
          open_date: "2023-06-15",
          quantity: 10 * SH,
          cost_cents: 150_000,
          assignments: [
            { quantity: 5 * SH, cost_cents: 75_000, proceeds_cents: 79_667, term: "short" },
          ],
        },
      ]);
    });

    it("sells specific lots", async () => {
      const { holding } = await setup();
      await twoBuys(holding.id);
      const [lotA, lotB] = await t.repos.lots.listOpenByAccount(holding.id);
      const sale = await recordSell(t.repos, {
        holdingAccountId: holding.id,
        date: "2024-03-01",
        quantity: 15 * SH,
        proceedsCents: 240_000,
        feeCents: 1_000,
        lots: [
          { lotId: lotB.id, quantity: 10 * SH },
          { lotId: lotA.id, quantity: 5 * SH },
        ],
      });
      balanced(sale);
      const shortTerm = await accountAt(["Investments", "Capital Gains", "Short-term"]);
      const longTerm = await accountAt(["Investments", "Capital Gains", "Long-term"]);
      // Lot 2 whole (150,000, short) then 5 sh of lot 1 (50,000, long).
      // Net 239,000 split 10:5 in that order -> 159,333 and 79,667.
      expect(amountOn(sale, holding.id)).toBe(-200_000);
      expect(amountOn(sale, shortTerm.id)).toBe(-9_333);
      expect(amountOn(sale, longTerm.id)).toBe(-29_667);
      await expect(
        recordSell(t.repos, {
          holdingAccountId: holding.id,
          date: "2024-03-02",
          quantity: 2 * SH,
          proceedsCents: 1_000,
          lots: [{ lotId: lotA.id, quantity: 9 * SH }],
        }),
      ).rejects.toBeInstanceOf(ValidationError);
    });

    it("uses average cost for a mutual fund in an average-cost account", async () => {
      const { holding } = await setup({ costBasisMethod: "average" }, "mutual_fund");
      await recordBuy(t.repos, {
        holdingAccountId: holding.id,
        date: "2023-01-10",
        quantity: 10 * SH,
        costCents: 100_000,
      });
      await recordBuy(t.repos, {
        holdingAccountId: holding.id,
        date: "2023-06-15",
        quantity: 20 * SH,
        costCents: 250_000,
      });
      const first = await recordSell(t.repos, {
        holdingAccountId: holding.id,
        date: "2024-03-01",
        quantity: 7 * SH,
        proceedsCents: 98_000,
      });
      const longTerm = await accountAt(["Investments", "Capital Gains", "Long-term"]);
      // 350,000 x 7 / 30 = 81,666.67 -> 81,667; gain 16,333 (lot 1, long).
      expect(amountOn(first, holding.id)).toBe(-81_667);
      expect(amountOn(first, longTerm.id)).toBe(-16_333);
      const rest = await recordSell(t.repos, {
        holdingAccountId: holding.id,
        date: "2024-07-01",
        quantity: 23 * SH,
        proceedsCents: 300_000,
      });
      // Everything left: cost 350,000 - 81,667 = 268,333; gain 31,667, all long.
      expect(amountOn(rest, holding.id)).toBe(-268_333);
      expect(amountOn(rest, longTerm.id)).toBe(-31_667);
      balanced(rest);
    });

    describe("average cost over very different lot prices", () => {
      /** Lot 1: 10 sh for 1,000; lot 2: 10 sh for 100,001; then sell 5 sh at average. */
      async function cheapAndDearThenSell() {
        const fund = await setup({ costBasisMethod: "average" }, "mutual_fund");
        await recordBuy(t.repos, {
          holdingAccountId: fund.holding.id,
          date: "2023-01-10",
          quantity: 10 * SH,
          costCents: 1_000,
        });
        await recordBuy(t.repos, {
          holdingAccountId: fund.holding.id,
          date: "2023-02-10",
          quantity: 10 * SH,
          costCents: 100_001,
        });
        const sale = await recordSell(t.repos, {
          holdingAccountId: fund.holding.id,
          date: "2024-03-01",
          quantity: 5 * SH,
          proceedsCents: 60_000,
        });
        return { ...fund, sale };
      }

      /** Remaining cost of each lot: cost less assigned cost. */
      async function remaining(accountId: number): Promise<number[]> {
        return (await lotsOf(accountId)).map(
          (l) => l.cost_cents - l.assignments.reduce((sum, a) => sum + a.cost_cents, 0),
        );
      }

      it("re-spreads the pool so no open lot has negative remaining cost", async () => {
        const { holding, sale } = await cheapAndDearThenSell();
        const longTerm = await accountAt(["Investments", "Capital Gains", "Long-term"]);
        // 101,001 x 5 / 20 = 25,250.25 -> 25,250; gain 34,750 (lot 1, long).
        expect(amountOn(sale, holding.id)).toBe(-25_250);
        expect(amountOn(sale, longTerm.id)).toBe(-34_750);
        // Pool left 75,751 spread 5:10 by open units -> 25,250 and 50,501.
        expect(await remaining(holding.id)).toEqual([25_250, 50_501]);
        expect((await lotsOf(holding.id)).map((l) => l.cost_cents)).toEqual([50_500, 50_501]);
        expect(await raw(holding.id)).toBe(101_001 - 25_250);
      });

      it("then books a large return of capital against the true pool basis", async () => {
        const { holding, cash } = await cheapAndDearThenSell();
        const roc = await recordReturnOfCapital(t.repos, {
          holdingAccountId: holding.id,
          date: "2024-06-01",
          amountCents: 90_000,
        });
        balanced(roc);
        const longTerm = await accountAt(["Investments", "Capital Gains", "Long-term"]);
        // Basis 75,751 is used up; the 14,249 excess is a long-term gain.
        expect(amountOn(roc, holding.id)).toBe(-75_751);
        expect(amountOn(roc, longTerm.id)).toBe(-14_249);
        expect(amountOn(roc, cash.id)).toBe(90_000);
        expect(await remaining(holding.id)).toEqual([0, 0]);
        expect(await raw(holding.id)).toBe(0);
      });

      it("then transfers in kind with non-negative lot costs at the destination", async () => {
        const { holding } = await cheapAndDearThenSell();
        const other = await brokerage({ name: "Other Brokerage" });
        const transfer = await transferInKind(t.repos, {
          fromHoldingAccountId: holding.id,
          toBrokerageId: other.account.id,
          date: "2024-04-01",
          quantity: 12 * SH,
        });
        balanced(transfer);
        const dest = await addHolding(t.repos, other.account.id, holding.commodity_id as number);
        // FIFO: lot 1's 5 sh at 25,250, then 7 of lot 2's 10 sh: 50,501 x 7 / 10 -> 35,351.
        expect(amountOn(transfer, dest.id)).toBe(60_601);
        expect(await lotsOf(dest.id)).toEqual([
          { open_date: "2023-01-10", quantity: 5 * SH, cost_cents: 25_250, assignments: [] },
          { open_date: "2023-02-10", quantity: 7 * SH, cost_cents: 35_351, assignments: [] },
        ]);
        expect(await remaining(holding.id)).toEqual([0, 15_150]);
      });
    });

    it("refuses average cost for a stock", async () => {
      const { holding } = await setup({ costBasisMethod: "average" });
      await recordBuy(t.repos, {
        holdingAccountId: holding.id,
        date: "2023-01-10",
        quantity: SH,
        costCents: 1_000,
      });
      await expect(
        recordSell(t.repos, {
          holdingAccountId: holding.id,
          date: "2023-02-10",
          quantity: SH,
          proceedsCents: 1_000,
        }),
      ).rejects.toBeInstanceOf(ValidationError);
    });

    it("refuses to sell more units than are held, writing nothing", async () => {
      const { holding, cash } = await setup();
      await recordBuy(t.repos, {
        holdingAccountId: holding.id,
        date: "2023-01-10",
        quantity: SH,
        costCents: 1_000,
      });
      await expect(
        recordSell(t.repos, {
          holdingAccountId: holding.id,
          date: "2023-02-10",
          quantity: 2 * SH,
          proceedsCents: 3_000,
        }),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(await raw(cash.id)).toBe(-1_000);
    });
  });

  describe("holding term", () => {
    it("is long only after the one-year anniversary", () => {
      expect(holdingTerm("2023-03-01", "2024-03-01")).toBe("short");
      expect(holdingTerm("2023-03-01", "2024-03-02")).toBe("long");
      expect(holdingTerm("2023-01-10", "2024-01-10")).toBe("short");
      expect(holdingTerm("2023-01-10", "2024-01-11")).toBe("long");
      expect(holdingTerm("2024-02-29", "2025-02-28")).toBe("short");
      expect(holdingTerm("2024-02-29", "2025-03-01")).toBe("long");
    });

    it("books a sale on the anniversary as short-term and the day after as long-term", async () => {
      const { holding } = await setup();
      await recordBuy(t.repos, {
        holdingAccountId: holding.id,
        date: "2023-03-01",
        quantity: 10 * SH,
        costCents: 50_000,
      });
      const onDay = await recordSell(t.repos, {
        holdingAccountId: holding.id,
        date: "2024-03-01",
        quantity: 4 * SH,
        proceedsCents: 30_000,
      });
      const dayAfter = await recordSell(t.repos, {
        holdingAccountId: holding.id,
        date: "2024-03-02",
        quantity: 4 * SH,
        proceedsCents: 30_000,
      });
      const shortTerm = await accountAt(["Investments", "Capital Gains", "Short-term"]);
      const longTerm = await accountAt(["Investments", "Capital Gains", "Long-term"]);
      expect(amountOn(onDay, shortTerm.id)).toBe(-10_000);
      expect(amountOn(onDay, longTerm.id)).toBeUndefined();
      expect(amountOn(dayAfter, longTerm.id)).toBe(-10_000);
      expect(amountOn(dayAfter, shortTerm.id)).toBeUndefined();
    });
  });

  describe("income and fees", () => {
    it("posts dividends, interest, distributions and fees to found-or-created accounts", async () => {
      const { holding, cash } = await setup();
      const dividend = await recordDividend(t.repos, {
        accountId: holding.id,
        date: "2026-02-01",
        amountCents: 1_250,
      });
      const interest = await recordInterest(t.repos, {
        accountId: cash.parent_id as number,
        date: "2026-02-02",
        amountCents: 75,
      });
      const distribution = await recordCapitalGainDistribution(t.repos, {
        accountId: holding.id,
        date: "2026-02-03",
        shortTermCents: 300,
        longTermCents: 900,
      });
      const fee = await recordInvestmentFee(t.repos, {
        accountId: holding.id,
        date: "2026-02-04",
        amountCents: 2_500,
      });
      for (const txn of [dividend, interest, distribution, fee]) balanced(txn);
      const dividends = await accountAt(["Investments", "Dividends"]);
      const interestAccount = await accountAt(["Investments", "Interest"]);
      const shortTerm = await accountAt(["Investments", "Capital Gains", "Short-term"]);
      const longTerm = await accountAt(["Investments", "Capital Gains", "Long-term"]);
      const fees = await accountAt(["Investment Fees"], "root_expense");
      expect(await raw(dividends.id)).toBe(-1_250);
      expect(await raw(interestAccount.id)).toBe(-75);
      expect(await raw(shortTerm.id)).toBe(-300);
      expect(await raw(longTerm.id)).toBe(-900);
      expect(await raw(fees.id)).toBe(2_500);
      expect(await raw(cash.id)).toBe(1_250 + 75 + 1_200 - 2_500);
      expect(fees.placeholder).toBe(false);
      // A second dividend reuses the same account.
      await recordDividend(t.repos, { accountId: holding.id, date: "2026-03-01", amountCents: 50 });
      expect(await raw(dividends.id)).toBe(-1_300);
    });

    it("posts income in a tax-deferred account to Retirement Gains", async () => {
      const { holding } = await setup({
        name: "Sample 401k",
        kind: "retirement",
        retirementType: "401k",
      });
      await recordDividend(t.repos, {
        accountId: holding.id,
        date: "2026-02-01",
        amountCents: 400,
      });
      await recordCapitalGainDistribution(t.repos, {
        accountId: holding.id,
        date: "2026-02-03",
        shortTermCents: 100,
        longTermCents: 200,
      });
      await recordBuy(t.repos, {
        holdingAccountId: holding.id,
        date: "2026-01-05",
        quantity: 2 * SH,
        costCents: 10_000,
      });
      await recordSell(t.repos, {
        holdingAccountId: holding.id,
        date: "2026-03-05",
        quantity: SH,
        proceedsCents: 6_000,
      });
      const retirement = await accountAt(["Investments", "Retirement Gains"]);
      // 400 + 300 + sale gain (6,000 - 5,000).
      expect(await raw(retirement.id)).toBe(-1_700);
      const accounts = await t.repos.ledger.listAccounts();
      expect(accounts.some((a) => a.name === "Dividends")).toBe(false);
    });

    it("reinvests a dividend as two splits and opens a lot", async () => {
      const { holding } = await setup();
      const txn = await recordReinvestedDividend(t.repos, {
        holdingAccountId: holding.id,
        date: "2026-02-01",
        amountCents: 2_500,
        quantity: 125_000,
      });
      const dividends = await accountAt(["Investments", "Dividends"]);
      expect(txn.splits).toHaveLength(2);
      balanced(txn);
      expect(amountOn(txn, dividends.id)).toBe(-2_500);
      expect(txn.splits.find((s) => s.account_id === holding.id)).toMatchObject({
        amount_cents: 2_500,
        quantity: 125_000,
      });
      expect(await lotsOf(holding.id)).toEqual([
        { open_date: "2026-02-01", quantity: 125_000, cost_cents: 2_500, assignments: [] },
      ]);
    });
  });

  describe("return of capital and splits", () => {
    async function twoLots(holdingId: number) {
      await recordBuy(t.repos, {
        holdingAccountId: holdingId,
        date: "2023-01-10",
        quantity: 10 * SH,
        costCents: 100_000,
      });
      await recordBuy(t.repos, {
        holdingAccountId: holdingId,
        date: "2023-02-10",
        quantity: 30 * SH,
        costCents: 90_000,
      });
    }

    it("lowers basis pro rata by open quantity and books the excess as long-term gain", async () => {
      const { holding, cash } = await setup();
      await twoLots(holding.id);
      const first = await recordReturnOfCapital(t.repos, {
        holdingAccountId: holding.id,
        date: "2023-05-01",
        amountCents: 20_000,
      });
      balanced(first);
      // 20,000 split 10:30 -> 5,000 and 15,000.
      expect(first.splits.find((s) => s.account_id === holding.id)).toMatchObject({
        amount_cents: -20_000,
        quantity: 0,
      });
      expect((await lotsOf(holding.id)).map((l) => l.cost_cents)).toEqual([95_000, 75_000]);

      const second = await recordReturnOfCapital(t.repos, {
        holdingAccountId: holding.id,
        date: "2023-06-01",
        amountCents: 200_000,
      });
      balanced(second);
      // Basis left 170,000 is used up (never below 0); 30,000 excess is a long-term gain.
      const longTerm = await accountAt(["Investments", "Capital Gains", "Long-term"]);
      expect(amountOn(second, holding.id)).toBe(-170_000);
      expect(amountOn(second, longTerm.id)).toBe(-30_000);
      expect(amountOn(second, cash.id)).toBe(200_000);
      expect((await lotsOf(holding.id)).map((l) => l.cost_cents)).toEqual([0, 0]);
      expect(await raw(holding.id)).toBe(0);
    });

    it("doubles open lot quantities on a 2-for-1 split and keeps basis", async () => {
      const { holding } = await setup();
      await recordBuy(t.repos, {
        holdingAccountId: holding.id,
        date: "2023-01-10",
        quantity: 10 * SH,
        costCents: 100_000,
      });
      await recordBuy(t.repos, {
        holdingAccountId: holding.id,
        date: "2023-02-10",
        quantity: 5 * SH,
        costCents: 60_000,
      });
      await recordSell(t.repos, {
        holdingAccountId: holding.id,
        date: "2023-03-01",
        quantity: 4 * SH,
        proceedsCents: 44_000,
      });
      const split = await recordStockSplit(t.repos, {
        holdingAccountId: holding.id,
        date: "2023-04-01",
        quantityChange: 11 * SH,
      });
      expect(split.splits.map((s) => s.amount_cents)).toEqual([0, 0]);
      expect(split.splits.find((s) => s.account_id === holding.id)?.quantity).toBe(11 * SH);
      // Lot 1: 4 sh closed before + 6 open -> 12 open; lot 2: 5 -> 10. Basis unchanged.
      const lots = await lotsOf(holding.id);
      expect(lots.map((l) => [l.quantity, l.cost_cents])).toEqual([
        [16 * SH, 100_000],
        [10 * SH, 60_000],
      ]);
      const open = await t.repos.lots.listOpenByAccount(holding.id);
      expect(open).toHaveLength(2);
      const rows = await getRegister(t.repos.ledger, holding.id);
      expect(rows.map((r) => [r.quantity, r.running_quantity])).toEqual([
        [10 * SH, 10 * SH],
        [5 * SH, 15 * SH],
        [-4 * SH, 11 * SH],
        [11 * SH, 22 * SH],
      ]);
      // A sale after the split uses the halved cost: 12 sh of lot 1 cost 60,000.
      const after = await recordSell(t.repos, {
        holdingAccountId: holding.id,
        date: "2023-05-01",
        quantity: 12 * SH,
        proceedsCents: 70_000,
      });
      expect(amountOn(after, holding.id)).toBe(-60_000);
      // A 1-for-2 reverse split of the 10 sh left.
      await recordStockSplit(t.repos, {
        holdingAccountId: holding.id,
        date: "2023-06-01",
        quantityChange: -5 * SH,
      });
      expect((await t.repos.lots.listOpenByAccount(holding.id)).map((l) => l.quantity)).toEqual([
        5 * SH,
      ]);
    });
  });

  describe("transfers in kind and holdings", () => {
    it("moves lots with their dates and basis at cost", async () => {
      const { holding } = await setup();
      const other = await brokerage({ name: "Other Brokerage" });
      await recordBuy(t.repos, {
        holdingAccountId: holding.id,
        date: "2023-01-10",
        quantity: 10 * SH,
        costCents: 100_000,
      });
      await recordBuy(t.repos, {
        holdingAccountId: holding.id,
        date: "2023-06-15",
        quantity: 10 * SH,
        costCents: 150_000,
      });
      const transfer = await transferInKind(t.repos, {
        fromHoldingAccountId: holding.id,
        toBrokerageId: other.account.id,
        date: "2024-01-05",
        quantity: 15 * SH,
      });
      const dest = await addHolding(t.repos, other.account.id, holding.commodity_id as number);
      expect(transfer.splits).toHaveLength(2);
      balanced(transfer);
      expect(transfer.splits.find((s) => s.account_id === dest.id)).toMatchObject({
        amount_cents: 175_000,
        quantity: 15 * SH,
      });
      expect(await lotsOf(dest.id)).toEqual([
        { open_date: "2023-01-10", quantity: 10 * SH, cost_cents: 100_000, assignments: [] },
        { open_date: "2023-06-15", quantity: 5 * SH, cost_cents: 75_000, assignments: [] },
      ]);
      const source = await lotsOf(holding.id);
      expect(source[1].assignments).toEqual([
        { quantity: 5 * SH, cost_cents: 75_000, proceeds_cents: 75_000, term: "short" },
      ]);
      // Selling at the destination keeps the original open date: long-term.
      const sale = await recordSell(t.repos, {
        holdingAccountId: dest.id,
        date: "2024-03-01",
        quantity: 10 * SH,
        proceedsCents: 120_000,
      });
      const longTerm = await accountAt(["Investments", "Capital Gains", "Long-term"]);
      expect(amountOn(sale, longTerm.id)).toBe(-20_000);
    });

    it("values holdings at the latest price and reports null without one", async () => {
      const { holding, account } = await setup();
      const second = await stock("etf", "SMP");
      const etf = await addHolding(t.repos, account.id, second.id);
      await recordBuy(t.repos, {
        holdingAccountId: holding.id,
        date: "2026-01-05",
        quantity: 10 * SH,
        costCents: 100_000,
      });
      await recordBuy(t.repos, {
        holdingAccountId: etf.id,
        date: "2026-01-06",
        quantity: 3 * SH,
        costCents: 30_000,
      });
      await t.repos.prices.upsert({
        commodity_id: holding.commodity_id as number,
        date: "2026-02-01",
        price: 112_500_000,
        source: "manual",
      });
      const before = await holdings(t.repos, { accountId: account.id, asOf: "2026-01-20" });
      expect(before.map((h) => [h.quantity, h.costBasisCents, h.marketValueCents])).toEqual([
        [10 * SH, 100_000, null],
        [3 * SH, 30_000, null],
      ]);
      const after = await holdings(t.repos, { asOf: "2026-02-15" });
      expect(after[0]).toMatchObject({
        accountId: holding.id,
        quantity: 10 * SH,
        costBasisCents: 100_000,
        marketValueCents: 112_500,
        unrealizedGainCents: 12_500,
      });
      expect(after[1]).toMatchObject({ marketValueCents: null, unrealizedGainCents: null });
      const empty = await holdings(t.repos, { asOf: "2026-01-04" });
      expect(empty.map((h) => [h.quantity, h.costBasisCents, h.marketValueCents])).toEqual([
        [0, 0, null],
        [0, 0, null],
      ]);
    });

    it("shows quantities only on holding-account register rows", async () => {
      const { holding, cash } = await setup();
      await recordBuy(t.repos, {
        holdingAccountId: holding.id,
        date: "2026-01-05",
        quantity: 2 * SH,
        costCents: 2_000,
      });
      await recordBuy(t.repos, {
        holdingAccountId: holding.id,
        date: "2026-01-06",
        quantity: 3 * SH,
        costCents: 3_000,
      });
      const rows = await getRegister(t.repos.ledger, holding.id, { from: "2026-01-06" });
      expect(rows.map((r) => [r.quantity, r.running_quantity])).toEqual([[3 * SH, 5 * SH]]);
      const cashRows = await getRegister(t.repos.ledger, cash.id);
      expect(cashRows).toHaveLength(2);
      expect(Object.keys(cashRows[0])).not.toContain("quantity");
      expect(Object.keys(cashRows[0])).not.toContain("running_quantity");
    });
  });
});
