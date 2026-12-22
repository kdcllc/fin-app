/**
 * Investments end to end on a real in-memory book: a version 33 book with invented rows is
 * upgraded to 34, then a brokerage buys twice, reinvests a dividend, splits 2 for 1 and
 * sells part. Lots, realized gains, holdings and market value are checked against
 * hand-computed numbers.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  addHolding,
  createBrokerageAccount,
  holdings,
  recordBuy,
  recordReinvestedDividend,
  recordSell,
  recordStockSplit,
  type LedgerAccount,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

// Invented book, brokerage, symbol, quantities and prices only (CLAUDE.md rule 6).
// Quantities use the default scale: 1 share = 1_000_000. Prices: 1 dollar = 1_000_000.
const SH = 1_000_000;

let t: TestDb;
afterEach(() => t.close());

const root = (role: string) => `(SELECT id FROM accounts WHERE system_role = '${role}')`;

async function accountAt(path: string[]): Promise<LedgerAccount> {
  const accounts = await t.repos.ledger.listAccounts();
  let parent = accounts.find((a) => a.system_role === "root_income");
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

async function lotsOf(accountId: number) {
  const out = [];
  for (const lot of await t.repos.lots.listByAccount(accountId)) {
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

describe("investments flow", () => {
  it("upgrades a version 33 book, then buys, reinvests, splits and sells with exact numbers", async () => {
    // A version 33 book with one invented checking account and one grocery purchase.
    t = openTestDb({ upToVersion: 33 });
    await t.db.execute(
      `INSERT INTO accounts (id, name, type, subtype, parent_id) VALUES
         (401, 'Sample Checking', 'ASSET', 'bank', ${root("root_asset")}),
         (402, 'Groceries', 'EXPENSE', NULL, ${root("root_expense")})`,
    );
    await t.db.execute(
      "INSERT INTO transactions (id, date, source) VALUES (1, '2025-02-03', 'manual')",
    );
    await t.db.execute(
      "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (1, 402, 4250), (1, 401, -4250)",
    );

    t.applyRemainingMigrations();

    // The old rows survive with the new nullable columns empty.
    const oldAccounts = await t.db.select<{ id: number; commodity_id: number | null }>(
      "SELECT id, commodity_id FROM accounts WHERE id IN (401, 402) ORDER BY id",
    );
    expect(oldAccounts).toEqual([
      { id: 401, commodity_id: null },
      { id: 402, commodity_id: null },
    ]);
    const oldSplits = await t.db.select<{ amount_cents: number; quantity: number | null }>(
      "SELECT amount_cents, quantity FROM splits WHERE transaction_id = 1 ORDER BY id",
    );
    expect(oldSplits).toEqual([
      { amount_cents: 4250, quantity: null },
      { amount_cents: -4250, quantity: null },
    ]);

    // A brokerage (FIFO by default) with one invented stock.
    const { account, cash } = await createBrokerageAccount(t.repos, {
      name: "Sample Brokerage",
      kind: "brokerage",
    });
    const stock = await t.repos.commodities.create({
      kind: "stock",
      name: "Example Corp",
      symbol: "EXA",
    });
    const holding = await addHolding(t.repos, account.id, stock.id);

    // Buy 1: 10 sh for 1,000.00 plus a 5.00 fee -> lot cost 1,005.00.
    await recordBuy(t.repos, {
      holdingAccountId: holding.id,
      date: "2024-01-10",
      quantity: 10 * SH,
      costCents: 100_000,
      feeCents: 500,
    });
    // Buy 2: 20 sh for 2,400.00.
    await recordBuy(t.repos, {
      holdingAccountId: holding.id,
      date: "2025-03-15",
      quantity: 20 * SH,
      costCents: 240_000,
    });
    // A 25.00 dividend reinvested as 0.2 sh.
    await recordReinvestedDividend(t.repos, {
      holdingAccountId: holding.id,
      date: "2025-06-30",
      amountCents: 2_500,
      quantity: 200_000,
    });
    // 2 for 1: the 30.2 sh held become 60.4 sh; every lot doubles, cost unchanged.
    await recordStockSplit(t.repos, {
      holdingAccountId: holding.id,
      date: "2025-09-01",
      quantityChange: 30_200_000,
    });
    // Sell 30 sh for 1,950.00 less a 10.00 fee -> net 1,940.00.
    // FIFO: all 20 sh of lot 1 (opened 2024-01-10, long) and 10 of lot 2's 40 sh
    // (opened 2025-03-15, short; cost 240,000 x 10 / 40 = 60,000).
    // Net 194,000 split 20:10 by largest remainder -> 129,333 and 64,667.
    await recordSell(t.repos, {
      holdingAccountId: holding.id,
      date: "2025-12-01",
      quantity: 30 * SH,
      proceedsCents: 195_000,
      feeCents: 1_000,
    });

    expect(await lotsOf(holding.id)).toEqual([
      {
        open_date: "2024-01-10",
        quantity: 20 * SH,
        cost_cents: 100_500,
        assignments: [
          { quantity: 20 * SH, cost_cents: 100_500, proceeds_cents: 129_333, term: "long" },
        ],
      },
      {
        open_date: "2025-03-15",
        quantity: 40 * SH,
        cost_cents: 240_000,
        assignments: [
          { quantity: 10 * SH, cost_cents: 60_000, proceeds_cents: 64_667, term: "short" },
        ],
      },
      { open_date: "2025-06-30", quantity: 400_000, cost_cents: 2_500, assignments: [] },
    ]);

    // Realized gains: long 129,333 - 100,500 = 28,833; short 64,667 - 60,000 = 4,667.
    const longTerm = await accountAt(["Investments", "Capital Gains", "Long-term"]);
    const shortTerm = await accountAt(["Investments", "Capital Gains", "Short-term"]);
    const dividends = await accountAt(["Investments", "Dividends"]);
    expect(await raw(longTerm.id)).toBe(-28_833);
    expect(await raw(shortTerm.id)).toBe(-4_667);
    expect(await raw(dividends.id)).toBe(-2_500);
    // Cash: -100,500 - 240,000 + 194,000.
    expect(await raw(cash.id)).toBe(-146_500);

    // Holdings: 30 sh of lot 2 (cost 180,000) + 0.4 sh of lot 3 (cost 2,500).
    await t.repos.prices.upsert({
      commodity_id: stock.id,
      date: "2025-12-15",
      price: 66_500_000,
      source: "manual",
    });
    const [position] = await holdings(t.repos, { accountId: account.id, asOf: "2025-12-31" });
    // 30.4 sh x 66.50 = 2,021.60; unrealized 202,160 - 182,500 = 19,660.
    expect(position).toMatchObject({
      accountId: holding.id,
      brokerageId: account.id,
      quantity: 30_400_000,
      costBasisCents: 182_500,
      marketValueCents: 202_160,
      unrealizedGainCents: 19_660,
    });
    // Before the price exists the value is unknown, never 0.
    const [early] = await holdings(t.repos, { accountId: account.id, asOf: "2025-12-14" });
    expect(early).toMatchObject({
      quantity: 30_400_000,
      costBasisCents: 182_500,
      marketValueCents: null,
      unrealizedGainCents: null,
    });

    // The old grocery purchase is untouched.
    expect(await raw(401)).toBe(-4250);
    expect(await raw(402)).toBe(4250);
  });
});
