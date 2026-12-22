import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  METALS,
  ValidationError,
  addMetalDetails,
  archiveMetalLocation,
  createBrokerageAccount,
  createMetalLocation,
  createMetalProduct,
  ensureMetalSpot,
  formatOunces,
  listMetalLocations,
  metalLots,
  metalsOverview,
  moveMetal,
  postTransaction,
  recordMetalBuy,
  recordSell,
  setSpotPrice,
  spotCommodity,
  updateMetalLocation,
  updateMetalProduct,
  type LedgerAccount,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

// Invented values only (CLAUDE.md rule 6). Spot prices are scaled by 10^6 (price_scale).
const GOLD_SPOT = 2_345_678_901; // 2,345.678901
const SILVER_SPOT = 31_234_567; // 31.234567
const DAY = "2031-03-03";

describe("metals core operations", () => {
  let t: TestDb;
  beforeEach(() => {
    t = openTestDb();
  });
  afterEach(() => t.close());

  async function checking(): Promise<LedgerAccount> {
    const root = await t.repos.ledger.getSystemAccount("root_asset");
    return t.repos.ledger.insertAccount({
      name: "Sample Checking",
      type: "ASSET",
      parent_id: root!.id,
    });
  }

  async function scenario() {
    const bank = await checking();
    const safe = await createMetalLocation(t.repos, { name: "Sample Home Safe" });
    const box = await createMetalLocation(t.repos, { name: "Sample Bank Box" });
    const a = await createMetalProduct(t.repos, {
      name: "Sample Gold Coin 1 oz",
      metal: "gold",
      form: "coin",
      finenessPpm: 916_700,
      weightUnit: "troy_oz",
      fineWeight: 1_000_000,
      grossWeight: 1_090_900,
    });
    const b = await createMetalProduct(t.repos, {
      name: "Sample Silver Bar 100 g",
      metal: "silver",
      form: "bar",
      finenessPpm: 999_000,
      weightUnit: "gram",
      fineWeight: 99_900_000,
    });
    const buyA = await recordMetalBuy(t.repos, {
      date: DAY,
      locationId: safe.account.id,
      commodityId: a.commodity.id,
      quantity: 3,
      costCents: 730_000,
      feeCents: 2_500,
      paidFromAccountId: bank.id,
      spotPrice: GOLD_SPOT,
    });
    const buyB = await recordMetalBuy(t.repos, {
      date: DAY,
      locationId: safe.account.id,
      commodityId: b.commodity.id,
      quantity: 2,
      costCents: 22_000,
      spotPrice: SILVER_SPOT,
    });
    return { bank, safe, box, a, b, buyA, buyB };
  }

  it("creates the spot once, refuses spot symbols and empty names, converts a phase 1 metal", async () => {
    const s = await scenario();
    const spots = (await t.repos.commodities.list()).filter((c) => c.symbol === "XAU");
    expect(spots).toHaveLength(1);
    expect(spots[0]).toMatchObject({
      name: "Gold spot",
      quote_source: "goldprice",
      collectible: 0,
    });
    expect(s.a.commodity).toMatchObject({
      quantity_scale: 1,
      quote_source: "none",
      collectible: 1,
    });
    // A second gold product makes no second spot.
    await createMetalProduct(t.repos, {
      name: "Sample Gold Bar",
      metal: "gold",
      form: "bar",
      finenessPpm: 999_900,
      weightUnit: "gram",
      fineWeight: 10_000_000,
    });
    expect((await t.repos.commodities.list()).filter((c) => c.symbol === "XAU")).toHaveLength(1);

    const base = {
      metal: "gold",
      form: "coin",
      finenessPpm: 999_000,
      weightUnit: "troy_oz",
      fineWeight: 1_000_000,
    } as const;
    await expect(
      createMetalProduct(t.repos, { ...base, name: "Sample", symbol: "xau" }),
    ).rejects.toThrow(ValidationError);
    await expect(createMetalProduct(t.repos, { ...base, name: "  " })).rejects.toThrow(
      ValidationError,
    );

    const old = await t.repos.commodities.create({
      kind: "metal",
      name: "Sample Old Metal",
      symbol: "SAMPLEMETAL",
      quantity_scale: 1000,
      quote_source: "goldprice",
      quote_symbol: "SAMPLEMETAL",
    });
    const stock = await t.repos.commodities.create({ kind: "stock", name: "Sample Stock" });
    await expect(addMetalDetails(t.repos, stock.id, base)).rejects.toThrow(ValidationError);
    await expect(addMetalDetails(t.repos, spots[0].id, base)).rejects.toThrow(ValidationError);
    const done = await addMetalDetails(t.repos, old.id, base);
    expect(done.commodity).toMatchObject({ quote_source: "none", quantity_scale: 1000 });
    expect(done.commodity.quote_symbol).toBeNull();
    expect(done.product.metal).toBe("gold");
  });

  it("round-trips series, mint, country and year (blank year is null)", async () => {
    const full = await createMetalProduct(t.repos, {
      name: "Sample Series Coin",
      metal: "silver",
      form: "coin",
      finenessPpm: 999_000,
      weightUnit: "troy_oz",
      fineWeight: 1_000_000,
      series: "Sample Series",
      mint: "Sample Mint",
      country: "Sampleland",
      year: 2031,
    });
    expect(full.product).toMatchObject({
      series: "Sample Series",
      mint: "Sample Mint",
      country: "Sampleland",
      year: 2031,
    });
    const blank = await createMetalProduct(t.repos, {
      name: "Sample Plain Round",
      metal: "silver",
      form: "round",
      finenessPpm: 999_000,
      weightUnit: "troy_oz",
      fineWeight: 1_000_000,
      year: null,
    });
    expect(blank.product.year).toBeNull();
    const old = await t.repos.commodities.create({ kind: "metal", name: "Sample Old Bar" });
    const details = await addMetalDetails(t.repos, old.id, {
      metal: "gold",
      form: "bar",
      finenessPpm: 999_900,
      weightUnit: "gram",
      fineWeight: 31_103_477,
      series: "Sample Bars",
      mint: "Sample Refinery",
      country: "Sampleland",
      year: 2030,
    });
    expect(await t.repos.metalProducts.get(old.id)).toMatchObject({
      series: "Sample Bars",
      mint: "Sample Refinery",
      country: "Sampleland",
      year: 2030,
    });
    expect(details.product.year).toBe(2030);
  });

  it("buys with a funding transfer and a typed spot; a second spot for the day is refused", async () => {
    const s = await scenario();
    expect(s.buyA.funding?.splits.map((x) => x.amount_cents).sort((x, y) => x - y)).toEqual([
      -732_500, 732_500,
    ]);
    expect(s.buyA.funding?.memo).toBe("Funds for Sample Gold Coin 1 oz");
    expect(s.buyA.transaction.splits.reduce((n, x) => n + x.amount_cents, 0)).toBe(0);
    expect(s.buyA.spotPriceSaved).toMatchObject({ source: "manual", date: DAY, price: GOLD_SPOT });
    expect(s.buyB.funding).toBeNull();

    const before = (await t.repos.ledger.sumSplitsByAccount()).length;
    const beforeCash = (await t.repos.ledger.sumSplitsByAccount()).find(
      (r) => r.account_id === s.bank.id,
    );
    await expect(
      recordMetalBuy(t.repos, {
        date: DAY,
        locationId: s.safe.account.id,
        commodityId: s.a.commodity.id,
        quantity: 1,
        costCents: 250_000,
        paidFromAccountId: s.bank.id,
        spotPrice: GOLD_SPOT + 1,
      }),
    ).rejects.toThrow(`A spot price for ${DAY} is already recorded.`);
    const after = await t.repos.ledger.sumSplitsByAccount();
    expect(after).toHaveLength(before);
    expect(after.find((r) => r.account_id === s.bank.id)).toEqual(beforeCash);
    expect(beforeCash?.balance_cents).toBe(-732_500);
  });

  it("computes premium per lot; a day without a spot has none", async () => {
    const s = await scenario();
    const [lotA] = await metalLots(t.repos, s.buyA.holdingAccountId);
    expect(lotA).toMatchObject({
      piecesBought: 3,
      piecesOpen: 3,
      meltAtPurchaseCents: 703_704,
      premiumCents: 28_796,
      premiumBp: 409,
    });
    const [lotB] = await metalLots(t.repos, s.buyB.holdingAccountId);
    expect(lotB).toMatchObject({
      meltAtPurchaseCents: 20_064,
      premiumCents: 1_936,
      premiumBp: 965,
    });
    await recordMetalBuy(t.repos, {
      date: "2031-03-05",
      locationId: s.safe.account.id,
      commodityId: s.b.commodity.id,
      quantity: 1,
      costCents: 11_000,
    });
    const lots = await metalLots(t.repos, s.buyB.holdingAccountId);
    expect(lots).toHaveLength(2);
    expect(lots[1]).toMatchObject({
      spotPrice: null,
      meltAtPurchaseCents: null,
      premiumCents: null,
      premiumBp: null,
      openPremiumCents: null,
    });
  });

  it("moves, refuses a retirement target, sells with a gain, and builds the overview", async () => {
    const s = await scenario();
    const move = await moveMetal(t.repos, {
      date: "2031-04-01",
      fromHoldingAccountId: s.buyA.holdingAccountId,
      toLocationId: s.box.account.id,
      quantity: 1,
    });
    expect(move.memo).toBe("Move Sample Gold Coin 1 oz to Sample Bank Box");
    const incomeRoot = await t.repos.ledger.getSystemAccount("root_income");
    const accounts = await t.repos.ledger.listAccounts();
    const incomeIds = new Set(accounts.filter((a) => a.type === "INCOME").map((a) => a.id));
    expect(incomeRoot).not.toBeNull();
    expect(move.splits.some((x) => incomeIds.has(x.account_id))).toBe(false);

    const safeLots = await metalLots(t.repos, s.buyA.holdingAccountId);
    expect(safeLots[0]).toMatchObject({ piecesOpen: 2, openPremiumCents: 19_197 });
    const boxHolding = accounts.find(
      (a) => a.parent_id === s.box.account.id && a.commodity_id === s.a.commodity.id,
    )!;
    const boxLots = await metalLots(t.repos, boxHolding.id);
    expect(boxLots).toHaveLength(1);
    expect(boxLots[0].lot).toMatchObject({ open_date: DAY, cost_cents: 244_167 });
    expect(boxLots[0]).toMatchObject({ premiumCents: 9_599, openPremiumCents: 9_599 });

    const ira = await createBrokerageAccount(t.repos, {
      name: "Sample IRA",
      kind: "retirement",
      retirementType: "traditional_ira",
    });
    const sizeBefore = (await t.repos.ledger.sumSplitsByAccount()).length;
    await expect(
      moveMetal(t.repos, {
        date: "2031-04-02",
        fromHoldingAccountId: s.buyA.holdingAccountId,
        toLocationId: ira.account.id,
        quantity: 1,
      }),
    ).rejects.toThrow(
      "Moving metal into or out of a retirement account is not a move between places.",
    );
    expect((await t.repos.ledger.sumSplitsByAccount()).length).toBe(sizeBefore);
    await expect(
      moveMetal(t.repos, {
        date: "2031-04-02",
        fromHoldingAccountId: s.buyA.holdingAccountId,
        toLocationId: s.safe.account.id,
        quantity: 1,
      }),
    ).rejects.toThrow(ValidationError);

    const sell = await recordSell(t.repos, {
      date: "2031-06-01",
      holdingAccountId: boxHolding.id,
      quantity: 1,
      proceedsCents: 250_000,
    });
    const shortTerm = (await t.repos.ledger.listAccounts()).find((a) => a.name === "Short-term");
    const gainSplit = sell.splits.find((x) => x.account_id === shortTerm?.id);
    expect(gainSplit?.amount_cents).toBe(-5_833);

    await createMetalLocation(t.repos, { name: "Sample Depository" });
    const unconfigured = await t.repos.commodities.create({
      kind: "metal",
      name: "Sample Unconfigured Metal",
      symbol: "SAMPLEUNCONF",
    });
    await setSpotPrice(t.repos, "gold", { date: "2031-06-01", price: 2_400_000_000 });

    const ov = await metalsOverview(t.repos, { today: "2031-06-01" });
    expect(ov.spots.map((x) => x.metal)).toEqual([...METALS]);
    expect(ov.spots[0].price?.price).toBe(2_400_000_000);
    expect(ov.spots[1].price?.price).toBe(SILVER_SPOT);
    expect(ov.spots[2]).toMatchObject({ commodity: null, price: null });

    const gold = ov.positions.find((p) => p.metal === "gold")!;
    expect(gold).toMatchObject({
      quantity: 2,
      meltCents: 480_000,
      valueCents: 480_000,
      valuation: "melt",
    });
    expect(gold.locationName).toBe("Sample Home Safe");
    expect(formatOunces(gold.fineOunces)).toBe("2.0000");
    expect(gold.premiumCents).toBe(19_197);
    expect(ov.positions.find((p) => p.metal === "silver")!.premiumCents).toBe(1_936);
    const silver = ov.byMetal.find((m) => m.metal === "silver")!;
    expect(formatOunces(silver.fineOunces)).toBe("6.4237");
    expect(ov.byMetal.map((m) => m.metal)).toEqual(["gold", "silver"]);
    expect(ov.byMetal[0]).toMatchObject({ meltCents: 480_000, noMeltCount: 0 });
    expect(ov.byLocation).toHaveLength(1);
    expect(ov.byLocation[0].meltCents).toBe(
      ov.positions.reduce((n, p) => n + (p.meltCents ?? 0), 0),
    );
    expect(ov.byLocation[0].meltCents).toBe(ov.byMetal.reduce((n, m) => n + m.meltCents, 0));
    expect(ov.locations.map((l) => l.account.name)).toContain("Sample Depository");
    expect(ov.needsDetails.map((c) => c.id)).toEqual([unconfigured.id]);
  });

  it("totals the A premium over both locations at 28,796 before the sale", async () => {
    const s = await scenario();
    await moveMetal(t.repos, {
      date: "2031-04-01",
      fromHoldingAccountId: s.buyA.holdingAccountId,
      toLocationId: s.box.account.id,
      quantity: 1,
    });
    const ov = await metalsOverview(t.repos, { today: "2031-04-02" });
    const total = ov.positions
      .filter((p) => p.metal === "gold")
      .reduce((n, p) => n + (p.premiumCents ?? 0), 0);
    expect(total).toBe(28_796);
    expect(ov.byLocation).toHaveLength(2);
  });

  it("archives an emptied location only when no pieces and no cash are left", async () => {
    const s = await scenario();
    await moveMetal(t.repos, {
      date: "2031-04-01",
      fromHoldingAccountId: s.buyA.holdingAccountId,
      toLocationId: s.box.account.id,
      quantity: 1,
    });
    await expect(archiveMetalLocation(t.repos, s.safe.account.id)).rejects.toThrow(
      /Sample Gold Coin 1 oz/,
    );
    const boxHolding = (await t.repos.ledger.listAccounts()).find(
      (a) => a.parent_id === s.box.account.id && a.commodity_id === s.a.commodity.id,
    )!;
    await recordSell(t.repos, {
      date: "2031-06-01",
      holdingAccountId: boxHolding.id,
      quantity: 1,
      proceedsCents: 250_000,
    });
    await expect(archiveMetalLocation(t.repos, s.box.account.id)).rejects.toThrow(/cash/);
    await postTransaction(t.repos.ledger, {
      date: "2031-06-02",
      memo: "Sample cash out",
      splits: [
        { account_id: s.box.cash.id, amount_cents: -250_000 },
        { account_id: s.bank.id, amount_cents: 250_000 },
      ],
    });
    await archiveMetalLocation(t.repos, s.box.account.id);
    const open = await listMetalLocations(t.repos);
    expect(open.map((l) => l.account.id)).toEqual([s.safe.account.id]);
    expect(await listMetalLocations(t.repos, { includeArchived: true })).toHaveLength(2);

    const renamed = await updateMetalLocation(t.repos, s.safe.account.id, {
      name: "Sample Big Safe",
      institution: "Sample Vault Co",
    });
    expect(renamed.account.name).toBe("Sample Big Safe");
    expect(renamed.details).toMatchObject({ kind: "metals_vault", institution: "Sample Vault Co" });
    const brokerage = await createBrokerageAccount(t.repos, {
      name: "Sample Brokerage",
      kind: "brokerage",
    });
    await expect(updateMetalLocation(t.repos, brokerage.account.id, { name: "X" })).rejects.toThrow(
      ValidationError,
    );
  });

  it("uses an existing non-product XAU commodity as the spot", async () => {
    const old = await t.repos.commodities.create({
      kind: "metal",
      name: "Sample Old Gold",
      symbol: "xau",
    });
    expect((await ensureMetalSpot(t.repos, "gold")).id).toBe(old.id);
    expect((await spotCommodity(t.repos, "gold"))?.id).toBe(old.id);
    expect(await spotCommodity(t.repos, "silver")).toBeNull();
    await expect(setSpotPrice(t.repos, "gold", { date: DAY, price: 0 })).rejects.toThrow(
      ValidationError,
    );
  });
});

describe("metals product edits and overview loading", () => {
  let t: TestDb;
  beforeEach(() => {
    t = openTestDb();
  });
  afterEach(() => t.close());

  const COIN = {
    name: "Sample Gold Coin",
    metal: "gold" as const,
    form: "coin" as const,
    finenessPpm: 916_700,
    weightUnit: "troy_oz" as const,
    fineWeight: 1_000_000,
  };

  it("F7: names are trimmed on create and on update", async () => {
    const made = await createMetalProduct(t.repos, { ...COIN, name: "  Sample Gold Coin  " });
    expect(made.commodity.name).toBe("Sample Gold Coin");
    const edited = await updateMetalProduct(t.repos, made.commodity.id, {
      name: "  Renamed Coin ",
      series: "  Sample Series ",
    });
    expect(edited.commodity.name).toBe("Renamed Coin");
    expect(edited.product.series).toBe("Sample Series");
  });

  it("F7: updateMetalProduct renames, refuses a blank name and an unknown product", async () => {
    const made = await createMetalProduct(t.repos, COIN);
    expect(
      (await updateMetalProduct(t.repos, made.commodity.id, { name: "Other Coin" })).commodity.name,
    ).toBe("Other Coin");
    await expect(updateMetalProduct(t.repos, made.commodity.id, { name: "   " })).rejects.toThrow(
      ValidationError,
    );
    await expect(updateMetalProduct(t.repos, 9_999, { name: "X" })).rejects.toThrow(
      ValidationError,
    );
  });

  it("F7: the quantity scale of a product cannot change once pieces are held", async () => {
    const made = await createMetalProduct(t.repos, COIN);
    const safe = await createMetalLocation(t.repos, { name: "Sample Safe" });
    await recordMetalBuy(t.repos, {
      date: DAY,
      locationId: safe.account.id,
      commodityId: made.commodity.id,
      quantity: 2,
      costCents: 500_000,
    });
    await expect(
      t.repos.commodities.update(made.commodity.id, { quantity_scale: 100 }),
    ).rejects.toThrow(ValidationError);
  });

  it("F6: metalsOverview does not call metalProducts.get or load commodities per row", async () => {
    const safe = await createMetalLocation(t.repos, { name: "Sample Safe" });
    for (const name of ["Sample Coin A", "Sample Coin B", "Sample Coin C"]) {
      const made = await createMetalProduct(t.repos, { ...COIN, name });
      await recordMetalBuy(t.repos, {
        date: DAY,
        locationId: safe.account.id,
        commodityId: made.commodity.id,
        quantity: 1,
        costCents: 250_000,
        spotPrice: name === "Sample Coin A" ? GOLD_SPOT : undefined,
      });
    }
    const getSpy = vi.spyOn(t.repos.metalProducts, "get");
    const commoditiesSpy = vi.spyOn(t.repos.commodities, "list");
    const overview = await metalsOverview(t.repos, { today: "2031-06-01" });
    expect(overview.positions).toHaveLength(3);
    expect(getSpy).not.toHaveBeenCalled();
    // spots and holdings share one load each, plus the needsDetails list: constant, not per row.
    expect(commoditiesSpy.mock.calls.length).toBeLessThanOrEqual(4);
  });
});
