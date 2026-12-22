/**
 * Precious metals end to end on a real in-memory book: a version 37 book with an invented
 * checking account is upgraded to 38, then products, spot prices, buys paid from checking,
 * premiums, moves, sales and the overview are checked against hand-computed numbers.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  createMetalLocation,
  createMetalProduct,
  fineFromGross,
  formatOunces,
  holdings,
  metalLots,
  metalsOverview,
  moveMetal,
  parseFineness,
  recordMetalBuy,
  recordSell,
  setSpotPrice,
  updateMetalProduct,
  type LedgerAccount,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

// Invented names, amounts and dates only (CLAUDE.md rule 6). Pieces are whole numbers
// (quantity scale 1). Spot prices are per troy ounce, scaled by 10^6.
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

/** Every transaction balances to zero. */
async function unbalanced(): Promise<number> {
  const rows = await t.db.select<{ n: number }>(
    `SELECT COUNT(*) AS n FROM (SELECT transaction_id FROM splits
       GROUP BY transaction_id HAVING SUM(amount_cents) <> 0)`,
  );
  return rows[0].n;
}

describe("precious metals flow", () => {
  it("upgrades a version 37 book, then buys, moves, sells and values metals with exact numbers", async () => {
    t = openTestDb({ upToVersion: 37 });
    await t.db.execute(
      `INSERT INTO accounts (id, name, type, subtype, parent_id) VALUES
         (501, 'Sample Checking', 'ASSET', 'bank', ${root("root_asset")}),
         (502, 'Groceries', 'EXPENSE', NULL, ${root("root_expense")})`,
    );
    await t.db.execute(
      "INSERT INTO transactions (id, date, source) VALUES (1, '2029-11-02', 'manual')",
    );
    await t.db.execute(
      "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (1, 502, 3100), (1, 501, -3100)",
    );
    await t.db.execute(
      "INSERT INTO commodities (id, kind, symbol, name) VALUES (900, 'stock', 'EXA', 'Example Corp')",
    );

    t.applyRemainingMigrations();

    // Step 9: the old rows survive; the old stock is not collectible.
    expect(
      await t.db.select("SELECT id, name FROM accounts WHERE id IN (501, 502) ORDER BY id"),
    ).toEqual([
      { id: 501, name: "Sample Checking" },
      { id: 502, name: "Groceries" },
    ]);
    expect(await raw(501)).toBe(-3100);
    expect(await raw(502)).toBe(3100);
    expect(await t.db.select("SELECT symbol, collectible FROM commodities WHERE id = 900")).toEqual(
      [{ symbol: "EXA", collectible: 0 }],
    );

    // Step 1: two locations and three products.
    const safe = await createMetalLocation(t.repos, { name: "Sample Home Safe" });
    const box = await createMetalLocation(t.repos, { name: "Sample Bank Box" });
    expect(parseFineness("916.7")).toBe(916_700);
    // A 1,000 g bar at 0.999: gross 1,000.000000 g -> fine 999.000000 g, no rounding.
    expect(fineFromGross(1_000_000_000, parseFineness("0.999"))).toEqual({
      fine: 999_000_000,
      rounded: false,
    });
    const gold = await createMetalProduct(t.repos, {
      name: "Sample Gold Coin 1 oz",
      metal: "gold",
      form: "coin",
      finenessPpm: parseFineness("916.7"),
      weightUnit: "troy_oz",
      fineWeight: 1_000_000,
    });
    const silver = await createMetalProduct(t.repos, {
      name: "Sample Silver Bar 1 kg",
      metal: "silver",
      form: "bar",
      finenessPpm: 999_000,
      weightUnit: "gram",
      fineWeight: 999_000_000,
      grossWeight: 1_000_000_000,
    });
    const rare = await createMetalProduct(t.repos, {
      name: "Sample Rare Coin",
      metal: "gold",
      form: "coin",
      finenessPpm: 900_000,
      weightUnit: "troy_oz",
      fineWeight: 200_000,
      valueBy: "price",
    });

    // Step 9 (cont.): products collectible, spot commodities not.
    const flags = await t.db.select<{ spot: number; collectible: number; n: number }>(
      `SELECT symbol IN ('XAU', 'XAG') AS spot, collectible, COUNT(*) AS n
         FROM commodities WHERE kind = 'metal'
        GROUP BY spot, collectible ORDER BY spot`,
    );
    expect(flags).toEqual([
      { spot: null, collectible: 1, n: 3 },
      { spot: 1, collectible: 0, n: 2 },
    ]);

    // Step 2: spot prices on two dates (per troy ounce).
    await setSpotPrice(t.repos, "gold", { date: "2030-01-10", price: 2_000_000_000 });
    await setSpotPrice(t.repos, "gold", { date: "2030-06-10", price: 2_400_000_000 });
    await setSpotPrice(t.repos, "silver", { date: "2030-01-10", price: 25_000_000 });
    await setSpotPrice(t.repos, "silver", { date: "2030-06-10", price: 30_000_000 });

    // Step 3: buys paid from checking. 2030-03-01 has no spot price.
    const buyG = await recordMetalBuy(t.repos, {
      date: "2030-01-10",
      locationId: safe.account.id,
      commodityId: gold.commodity.id,
      quantity: 4,
      costCents: 840_000,
      paidFromAccountId: 501,
    });
    const buyS1 = await recordMetalBuy(t.repos, {
      date: "2030-01-10",
      locationId: safe.account.id,
      commodityId: silver.commodity.id,
      quantity: 1,
      costCents: 95_000,
      paidFromAccountId: 501,
    });
    const buyS2 = await recordMetalBuy(t.repos, {
      date: "2030-03-01",
      locationId: safe.account.id,
      commodityId: silver.commodity.id,
      quantity: 2,
      costCents: 200_000,
      paidFromAccountId: 501,
    });
    await recordMetalBuy(t.repos, {
      date: "2030-03-01",
      locationId: safe.account.id,
      commodityId: rare.commodity.id,
      quantity: 1,
      costCents: 50_000,
      paidFromAccountId: 501,
    });
    expect(buyG.funding).not.toBeNull();
    // Checking: -3,100 - (840,000 + 95,000 + 200,000 + 50,000); each funding balanced.
    expect(await raw(501)).toBe(-3_100 - 1_185_000);
    expect(await raw(safe.cash.id)).toBe(0);
    expect(await unbalanced()).toBe(0);

    // Step 4: premium per lot. Gold: 4 x 2,000.00 = 800,000 melt, premium 40,000, 500 bp.
    const [lotG] = await metalLots(t.repos, buyG.holdingAccountId);
    expect(lotG).toMatchObject({
      piecesBought: 4,
      piecesOpen: 4,
      meltAtPurchaseCents: 800_000,
      premiumCents: 40_000,
      premiumBp: 500,
      openPremiumCents: 40_000,
    });
    // Silver bar: 999 g = 32.118596 oz x 25.00 = 802.96 melt; premium 950.00 - 802.96 = 147.04.
    const [lotS1] = await metalLots(t.repos, buyS1.holdingAccountId);
    expect(lotS1).toMatchObject({
      meltAtPurchaseCents: 80_296,
      premiumCents: 14_704,
      premiumBp: 1_831,
    });
    // No spot dated 2030-03-01: premium is unknown, never 0.
    const lotsS = await metalLots(t.repos, buyS2.holdingAccountId);
    expect(lotsS).toHaveLength(2);
    expect(lotsS[1]).toMatchObject({
      piecesBought: 2,
      spotPrice: null,
      meltAtPurchaseCents: null,
      premiumCents: null,
      premiumBp: null,
      openPremiumCents: null,
    });

    // Step 5: move 2 coins to the bank box; no income, lot date and cost kept, premium same.
    const before = await metalsOverview(t.repos, { today: "2030-03-31" });
    const goldBefore = before.byMetal.find((m) => m.metal === "gold");
    expect(goldBefore?.premiumCents).toBe(40_000);
    const incomeBefore = await t.db.select(
      "SELECT COUNT(*) AS n FROM splits s JOIN accounts a ON a.id = s.account_id WHERE a.type = 'INCOME'",
    );
    await moveMetal(t.repos, {
      date: "2030-04-01",
      fromHoldingAccountId: buyG.holdingAccountId,
      toLocationId: box.account.id,
      quantity: 2,
    });
    expect(
      await t.db.select(
        "SELECT COUNT(*) AS n FROM splits s JOIN accounts a ON a.id = s.account_id WHERE a.type = 'INCOME'",
      ),
    ).toEqual(incomeBefore);
    expect(await unbalanced()).toBe(0);
    const afterMove = await metalsOverview(t.repos, { today: "2030-04-02" });
    expect(afterMove.byMetal.find((m) => m.metal === "gold")?.premiumCents).toBe(40_000);
    const boxGold = afterMove.positions.find(
      (p) => p.locationName === "Sample Bank Box" && p.commodity.id === gold.commodity.id,
    );
    expect(boxGold).toMatchObject({ quantity: 2, costBasisCents: 420_000, premiumCents: 20_000 });
    const [boxLot] = await metalLots(t.repos, boxGold!.accountId);
    expect(boxLot.lot).toMatchObject({ open_date: "2030-01-10", cost_cents: 420_000 });
    expect(boxLot).toMatchObject({ meltAtPurchaseCents: 400_000, premiumCents: 20_000 });

    // Step 6: a short-term sale (2030-09-01), then a long-term sale after 2031-01-10.
    // Short: proceeds 2,500.00 - cost 2,100.00 = 400.00. Long: 2,600.00 - 2,100.00 = 500.00.
    await recordSell(t.repos, {
      holdingAccountId: buyG.holdingAccountId,
      date: "2030-09-01",
      quantity: 1,
      proceedsCents: 250_000,
    });
    await recordSell(t.repos, {
      holdingAccountId: boxGold!.accountId,
      date: "2031-02-01",
      quantity: 1,
      proceedsCents: 260_000,
    });
    const shortTerm = await accountAt(["Investments", "Capital Gains", "Short-term"]);
    const longTerm = await accountAt(["Investments", "Capital Gains", "Long-term"]);
    expect(await raw(shortTerm.id)).toBe(-40_000);
    expect(await raw(longTerm.id)).toBe(-50_000);
    // Sale money lands in each location's Cash.
    expect(await raw(safe.cash.id)).toBe(250_000);
    expect(await raw(box.cash.id)).toBe(260_000);
    expect(await unbalanced()).toBe(0);

    // Step 7: the overview on 2031-03-01 uses the latest spot (gold 2,400.00, silver 30.00).
    await t.repos.prices.upsert({
      commodity_id: rare.commodity.id,
      date: "2030-05-01",
      price: 650_000_000,
      source: "manual",
    });
    const view = await metalsOverview(t.repos, { today: "2031-03-01" });
    const at = (loc: string, id: number) =>
      view.positions.find((p) => p.locationName === loc && p.commodity.id === id)!;
    expect(at("Sample Home Safe", gold.commodity.id)).toMatchObject({
      quantity: 1,
      meltCents: 240_000,
      valueCents: 240_000,
      costBasisCents: 210_000,
      premiumCents: 10_000,
    });
    expect(at("Sample Bank Box", gold.commodity.id)).toMatchObject({
      quantity: 1,
      meltCents: 240_000,
      costBasisCents: 210_000,
    });
    // 3 bars x 32.118596 oz = 96.3558 oz; melt 96.355787 x 30.00 = 2,890.67.
    const silverRow = at("Sample Home Safe", silver.commodity.id);
    expect(formatOunces(silverRow.fineOunces)).toBe("96.3558");
    expect(silverRow).toMatchObject({
      quantity: 3,
      meltCents: 289_067,
      costBasisCents: 295_000,
      premiumCents: 14_704,
      lotsWithoutSpot: 1,
    });
    // The rare coin: valued at its own price 650.00; melt 0.2 oz x 2,400.00 = 480.00.
    expect(at("Sample Home Safe", rare.commodity.id)).toMatchObject({
      meltCents: 48_000,
      valueCents: 65_000,
      valuation: "price",
    });

    const goldTotals = view.byMetal.find((m) => m.metal === "gold")!;
    expect(formatOunces(goldTotals.fineOunces)).toBe("2.2000");
    expect(goldTotals).toMatchObject({
      meltCents: 240_000 + 240_000 + 48_000,
      valueCents: 240_000 + 240_000 + 65_000,
      costBasisCents: 210_000 + 210_000 + 50_000,
    });
    expect(goldTotals.pieces).toEqual({ num: 3n, den: 1n });
    const silverTotals = view.byMetal.find((m) => m.metal === "silver")!;
    expect(silverTotals).toMatchObject({ meltCents: 289_067, valueCents: 289_067 });
    const safeTotals = view.byLocation.find((l) => l.locationName === "Sample Home Safe")!;
    expect(safeTotals).toMatchObject({
      meltCents: 240_000 + 289_067 + 48_000,
      valueCents: 240_000 + 289_067 + 65_000,
      costBasisCents: 210_000 + 295_000 + 50_000,
    });
    const boxTotals = view.byLocation.find((l) => l.locationName === "Sample Bank Box")!;
    expect(boxTotals).toMatchObject({ meltCents: 240_000, valueCents: 240_000 });

    // Step 8: holdings() shows the metals at the overview's values.
    const held = await holdings(t.repos, { asOf: "2031-03-01" });
    for (const p of view.positions) {
      expect(held.find((h) => h.accountId === p.accountId)?.marketValueCents).toBe(p.valueCents);
    }

    // Switching the rare coin to Value by melt values it at melt.
    await updateMetalProduct(t.repos, rare.commodity.id, { valueBy: "melt" });
    const melted = await metalsOverview(t.repos, { today: "2031-03-01" });
    expect(melted.positions.find((p) => p.commodity.id === rare.commodity.id)).toMatchObject({
      valueCents: 48_000,
      valuation: "melt",
    });
    expect(melted.byMetal.find((m) => m.metal === "gold")?.valueCents).toBe(528_000);
    const heldMelt = await holdings(t.repos, { asOf: "2031-03-01" });
    expect(heldMelt.find((h) => h.commodity.id === rare.commodity.id)?.marketValueCents).toBe(
      48_000,
    );
  });
});
