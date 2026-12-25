/**
 * Precious-metal operations (goal investments-metals, task 03): products, spot commodities,
 * storage locations (investment accounts of kind `metals_vault`), buys, moves, per-lot
 * premiums and the metals overview. Selling stays phase 1 `recordSell`. Money is integer
 * cents; every ratio is BigInt (`metal-math`); SQL stays in the repositories.
 */
import type { LedgerAccount, Transaction } from "../entities";
import { ValidationError } from "../errors";
import type { Repositories } from "../index";
import type { Commodity, InvestmentAccount, Lot, Price } from "./investment-types";
import {
  BROKERAGE_CASH_NAME,
  addHolding,
  createBrokerageAccount,
  holdings,
  recordBuy,
  transferInKind,
  type HoldingPosition,
  type SellLotChoice,
} from "./investments";
import { postTransaction } from "../ledger";
import { addFractions, fineOunces, meltValueCents, premiumOf } from "./metal-math";
import {
  METALS,
  SPOT_SYMBOLS,
  metalOfSpotSymbol,
  type Fraction,
  type Metal,
  type MetalForm,
  type MetalProduct,
  type MetalPremiumKind,
  type MetalProductInput,
  type MetalValueBy,
  type WeightUnit,
} from "./metal-types";
import { loadMetalContext, spotCommodity } from "./metal-valuation";
import { divRoundHalfAway } from "../money-math";

const SPOT_NAMES: Readonly<Record<Metal, string>> = {
  gold: "Gold spot",
  silver: "Silver spot",
  platinum: "Platinum spot",
  palladium: "Palladium spot",
};

// ---------------------------------------------------------------------------
// Spot commodities
// ---------------------------------------------------------------------------

/** The metal's spot commodity, created (kind metal, goldprice quotes, not collectible) when missing. */
export async function ensureMetalSpot(repos: Repositories, metal: Metal): Promise<Commodity> {
  return repos.withTransaction(async (tx) => {
    const existing = await spotCommodity(tx, metal);
    if (existing !== null) return existing;
    return tx.commodities.create({
      kind: "metal",
      symbol: SPOT_SYMBOLS[metal],
      name: SPOT_NAMES[metal],
      quote_source: "goldprice",
      quote_symbol: SPOT_SYMBOLS[metal],
      collectible: false,
    });
  });
}

/** Save a manual spot price (scaled by the spot's `price_scale`, > 0) for a date. */
export async function setSpotPrice(
  repos: Repositories,
  metal: Metal,
  input: { date: string; price: number },
): Promise<Price> {
  if (!Number.isSafeInteger(input.price) || input.price <= 0) {
    throw new ValidationError("A spot price must be a whole number above zero.");
  }
  return repos.withTransaction(async (tx) => {
    const spot = await ensureMetalSpot(tx, metal);
    return tx.prices.upsert({
      commodity_id: spot.id,
      date: input.date,
      price: input.price,
      source: "manual",
    });
  });
}

// ---------------------------------------------------------------------------
// Products
// ---------------------------------------------------------------------------

export interface MetalDetailsInput {
  metal: Metal;
  form: MetalForm;
  /** Parts per million (1 to 1,000,000). */
  finenessPpm: number;
  weightUnit: WeightUnit;
  /** Pure-metal weight per piece, scaled by 10^6 in `weightUnit`. */
  fineWeight: number;
  grossWeight?: number | null;
  valueBy?: MetalValueBy;
  series?: string | null;
  mint?: string | null;
  country?: string | null;
  /** A blank year is saved as null. */
  year?: number | null;
  /** Spot + premium: kind and amount together (cents per piece, or basis points of melt). */
  premiumKind?: MetalPremiumKind | null;
  premiumAmount?: number | null;
  /** An https link to the product at a dealer ("Check price"). */
  priceUrl?: string | null;
}

export interface MetalProductCreateInput extends MetalDetailsInput {
  name: string;
  symbol?: string | null;
  /** Default true (P12). */
  collectible?: boolean;
}

export interface MetalProductResult {
  commodity: Commodity;
  product: MetalProduct;
}

function productInput(d: MetalDetailsInput): MetalProductInput {
  return {
    metal: d.metal,
    form: d.form,
    fineness_ppm: d.finenessPpm,
    weight_unit: d.weightUnit,
    fine_weight: d.fineWeight,
    gross_weight: d.grossWeight ?? null,
    value_by: d.valueBy,
    series: d.series,
    mint: d.mint,
    country: d.country,
    year: d.year ?? null,
    premium_kind: d.premiumKind ?? null,
    premium_amount: d.premiumAmount ?? null,
    price_url: d.priceUrl ?? null,
  };
}

function refuseSpotSymbol(symbol: string | null | undefined): void {
  if (metalOfSpotSymbol(symbol ?? null) !== null) {
    throw new ValidationError("A metal product cannot use a spot symbol (XAU, XAG, XPT or XPD).");
  }
}

/** Create a product: its commodity, its details and the metal's spot commodity, in one transaction. */
export async function createMetalProduct(
  repos: Repositories,
  input: MetalProductCreateInput,
): Promise<MetalProductResult> {
  if (input.name.trim() === "") throw new ValidationError("A metal product needs a name.");
  refuseSpotSymbol(input.symbol);
  return repos.withTransaction(async (tx) => {
    const commodity = await tx.commodities.create({
      kind: "metal",
      name: input.name.trim(),
      symbol: input.symbol ?? null,
      quantity_scale: 1,
      quote_source: "none",
      collectible: input.collectible ?? true,
    });
    const product = await tx.metalProducts.set(commodity.id, productInput(input));
    await ensureMetalSpot(tx, input.metal);
    return { commodity, product };
  });
}

/** Turn an existing non-spot metal commodity into a product; it keeps its quantity scale. */
export async function addMetalDetails(
  repos: Repositories,
  commodityId: number,
  details: MetalDetailsInput,
): Promise<MetalProductResult> {
  return repos.withTransaction(async (tx) => {
    const current = await tx.commodities.get(commodityId);
    if (current === null) throw new ValidationError("This commodity no longer exists.");
    if (current.kind !== "metal") {
      throw new ValidationError("Only a metal commodity can get product details.");
    }
    if (metalOfSpotSymbol(current.symbol) !== null) {
      throw new ValidationError("A spot commodity cannot become a product.");
    }
    const commodity = await tx.commodities.update(commodityId, {
      quote_source: "none",
      quote_symbol: null,
    });
    const product = await tx.metalProducts.set(commodityId, productInput(details));
    await ensureMetalSpot(tx, details.metal);
    return { commodity, product };
  });
}

export type MetalProductPatch = Partial<MetalDetailsInput> & {
  name?: string;
  symbol?: string | null;
  collectible?: boolean;
};

/** Edit a product's name, symbol, collectible flag and any product field in one transaction. */
export async function updateMetalProduct(
  repos: Repositories,
  commodityId: number,
  patch: MetalProductPatch,
): Promise<MetalProductResult> {
  if (patch.name !== undefined && patch.name.trim() === "") {
    throw new ValidationError("A metal product needs a name.");
  }
  refuseSpotSymbol(patch.symbol);
  return repos.withTransaction(async (tx) => {
    const current = await tx.metalProducts.get(commodityId);
    if (current === null) throw new ValidationError("This commodity is not a metal product.");
    const commodity = await tx.commodities.update(commodityId, {
      ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
      ...(patch.symbol !== undefined ? { symbol: patch.symbol } : {}),
      ...(patch.collectible !== undefined ? { collectible: patch.collectible } : {}),
    });
    const merged: MetalDetailsInput = {
      metal: patch.metal ?? current.metal,
      form: patch.form ?? current.form,
      finenessPpm: patch.finenessPpm ?? current.fineness_ppm,
      weightUnit: patch.weightUnit ?? current.weight_unit,
      fineWeight: patch.fineWeight ?? current.fine_weight,
      grossWeight: patch.grossWeight !== undefined ? patch.grossWeight : current.gross_weight,
      valueBy: patch.valueBy ?? current.value_by,
      series: patch.series !== undefined ? patch.series : current.series,
      mint: patch.mint !== undefined ? patch.mint : current.mint,
      country: patch.country !== undefined ? patch.country : current.country,
      year: patch.year !== undefined ? patch.year : current.year,
      premiumKind: patch.premiumKind !== undefined ? patch.premiumKind : current.premium_kind,
      premiumAmount:
        patch.premiumAmount !== undefined ? patch.premiumAmount : current.premium_amount,
      priceUrl: patch.priceUrl !== undefined ? patch.priceUrl : current.price_url,
    };
    const product = await tx.metalProducts.set(commodityId, productInput(merged));
    await ensureMetalSpot(tx, merged.metal);
    return { commodity, product };
  });
}

// ---------------------------------------------------------------------------
// Locations
// ---------------------------------------------------------------------------

export interface MetalLocation {
  account: LedgerAccount;
  cash: LedgerAccount;
  details: InvestmentAccount;
}

function cashChild(
  accounts: readonly LedgerAccount[],
  parentId: number,
): LedgerAccount | undefined {
  const cashes = accounts.filter(
    (a) =>
      a.parent_id === parentId &&
      a.name === BROKERAGE_CASH_NAME &&
      !a.placeholder &&
      (a.commodity_id === undefined || a.commodity_id === null),
  );
  return cashes.find((a) => !a.archived) ?? cashes[0];
}

/** Metals vaults (investment accounts of kind `metals_vault`), in account order. */
export async function listMetalLocations(
  repos: Repositories,
  opts: { includeArchived?: boolean } = {},
): Promise<MetalLocation[]> {
  const accounts = await repos.ledger.listAccounts();
  const out: MetalLocation[] = [];
  for (const account of accounts) {
    if (!account.placeholder || account.parent_id === null) continue;
    if (account.commodity_id !== undefined && account.commodity_id !== null) continue;
    if (account.archived && opts.includeArchived !== true) continue;
    const details = await repos.investmentAccounts.get(account.id);
    if (details === null || details.kind !== "metals_vault") continue;
    const cash = cashChild(accounts, account.id);
    if (cash === undefined) continue;
    out.push({ account, cash, details });
  }
  return out;
}

export async function createMetalLocation(
  repos: Repositories,
  input: { name: string; institution?: string | null },
): Promise<MetalLocation> {
  const created = await createBrokerageAccount(repos, {
    name: input.name,
    kind: "metals_vault",
    institution: input.institution ?? null,
  });
  return { account: created.account, cash: created.cash, details: created.details };
}

async function requireLocation(repos: Repositories, id: number): Promise<MetalLocation> {
  const found = (await listMetalLocations(repos, { includeArchived: true })).find(
    (l) => l.account.id === id,
  );
  if (found === undefined) throw new ValidationError("This account is not a metals location.");
  return found;
}

/** Rename a location and/or set its institution; other details are kept. */
export async function updateMetalLocation(
  repos: Repositories,
  id: number,
  patch: { name?: string; institution?: string | null },
): Promise<MetalLocation> {
  if (patch.name !== undefined && patch.name.trim() === "") {
    throw new ValidationError("A location needs a name.");
  }
  return repos.withTransaction(async (tx) => {
    const current = await requireLocation(tx, id);
    if (patch.name !== undefined) await tx.ledger.updateAccount(id, { name: patch.name.trim() });
    const details =
      patch.institution !== undefined
        ? await tx.investmentAccounts.set(id, {
            ...current.details,
            institution: patch.institution,
          })
        : current.details;
    const account = (await tx.ledger.getAccount(id)) ?? current.account;
    return { account, cash: current.cash, details };
  });
}

/** Archive a location once it holds no pieces and its Cash is zero. */
export async function archiveMetalLocation(repos: Repositories, id: number): Promise<void> {
  await repos.withTransaction(async (tx) => {
    const location = await requireLocation(tx, id);
    const open = (await holdings(tx, { accountId: id, asOf: "9999-12-31" })).filter(
      (h) => h.quantity !== 0,
    );
    if (open.length > 0) {
      throw new ValidationError(
        `"${location.account.name}" still holds ${open.map((h) => h.commodity.name).join(", ")}.`,
      );
    }
    const balances = await tx.ledger.sumSplitsByAccount();
    const cashBalance = balances.find((b) => b.account_id === location.cash.id)?.balance_cents ?? 0;
    if (cashBalance !== 0) {
      throw new ValidationError(`"${location.account.name}" still has cash in its Cash account.`);
    }
    const accounts = await tx.ledger.listAccounts();
    for (const child of accounts.filter((a) => a.parent_id === id && !a.archived)) {
      await tx.ledger.archiveAccount(child.id);
    }
    await tx.ledger.archiveAccount(id);
  });
}

// ---------------------------------------------------------------------------
// Buy and move
// ---------------------------------------------------------------------------

export interface MetalBuyInput {
  date: string;
  memo?: string | null;
  locationId: number;
  commodityId: number;
  /** Scaled pieces (> 0). */
  quantity: number;
  /** Price in cents before the fee (> 0). */
  costCents: number;
  feeCents?: number;
  /** An open asset or liability account the money comes from. */
  paidFromAccountId?: number;
  /** Spot price for `date`, scaled by the spot's `price_scale` (> 0). */
  spotPrice?: number;
}

export interface MetalBuyResult {
  transaction: Transaction;
  funding: Transaction | null;
  holdingAccountId: number;
  spotPriceSaved: Price | null;
}

/** Buy pieces into a location, optionally funded from another account, optionally saving that day's spot. */
export async function recordMetalBuy(
  repos: Repositories,
  input: MetalBuyInput,
): Promise<MetalBuyResult> {
  const fee = input.feeCents ?? 0;
  return repos.withTransaction(async (tx) => {
    const commodity = await tx.commodities.get(input.commodityId);
    const product = commodity === null ? null : await tx.metalProducts.get(commodity.id);
    if (commodity === null || product === null) {
      throw new ValidationError("Choose a metal product to buy.");
    }
    const location = await tx.ledger.getAccount(input.locationId);
    if (location === null || location.archived) {
      throw new ValidationError("Choose an open location.");
    }
    if ((await tx.investmentAccounts.get(location.id)) === null) {
      throw new ValidationError(`Account "${location.name}" is not an investment account.`);
    }
    const cash = cashChild(await tx.ledger.listAccounts(), location.id);
    if (cash === undefined) throw new ValidationError(`"${location.name}" has no Cash account.`);
    if (input.spotPrice !== undefined) {
      if (!Number.isSafeInteger(input.spotPrice) || input.spotPrice <= 0) {
        throw new ValidationError("A spot price must be a whole number above zero.");
      }
      const spot = await spotCommodity(tx, product.metal);
      if (spot !== null) {
        const dated = (await tx.prices.listByCommodity(spot.id)).some((p) => p.date === input.date);
        if (dated) {
          throw new ValidationError(`A spot price for ${input.date} is already recorded.`);
        }
      }
    }
    const holding = await addHolding(tx, location.id, commodity.id);
    let funding: Transaction | null = null;
    if (input.paidFromAccountId !== undefined && input.paidFromAccountId !== cash.id) {
      const from = await tx.ledger.getAccount(input.paidFromAccountId);
      if (
        from === null ||
        from.archived ||
        from.placeholder ||
        (from.type !== "ASSET" && from.type !== "LIABILITY") ||
        (from.commodity_id !== undefined && from.commodity_id !== null)
      ) {
        throw new ValidationError("Pay from an open asset or liability account.");
      }
      const total = input.costCents + fee;
      funding = await postTransaction(tx.ledger, {
        date: input.date,
        memo: `Funds for ${commodity.name}`,
        splits: [
          { account_id: from.id, amount_cents: -total },
          { account_id: cash.id, amount_cents: total },
        ],
      });
    }
    const transaction = await recordBuy(tx, {
      date: input.date,
      memo: input.memo ?? null,
      holdingAccountId: holding.id,
      quantity: input.quantity,
      costCents: input.costCents,
      feeCents: fee,
    });
    let spotPriceSaved: Price | null = null;
    if (input.spotPrice !== undefined) {
      const spot = await ensureMetalSpot(tx, product.metal);
      spotPriceSaved = await tx.prices.upsert({
        commodity_id: spot.id,
        date: input.date,
        price: input.spotPrice,
        source: "manual",
      });
    }
    return { transaction, funding, holdingAccountId: holding.id, spotPriceSaved };
  });
}

export interface MetalMoveInput {
  date: string;
  memo?: string | null;
  fromHoldingAccountId: number;
  toLocationId: number;
  /** Scaled pieces (> 0). */
  quantity: number;
  lots?: SellLotChoice[];
}

/** Move pieces to another location without a sale (a transfer in kind; lots keep date and basis). */
export async function moveMetal(repos: Repositories, input: MetalMoveInput): Promise<Transaction> {
  return repos.withTransaction(async (tx) => {
    const holding = await tx.ledger.getAccount(input.fromHoldingAccountId);
    if (holding === null || holding.commodity_id === undefined || holding.commodity_id === null) {
      throw new ValidationError("Choose a holding to move.");
    }
    const commodity = await tx.commodities.get(holding.commodity_id);
    if (commodity === null || commodity.kind !== "metal") {
      throw new ValidationError("Only metal holdings can be moved here.");
    }
    const target = await tx.ledger.getAccount(input.toLocationId);
    const targetDetails = target === null ? null : await tx.investmentAccounts.get(target.id);
    if (target === null || targetDetails === null || target.archived) {
      throw new ValidationError("Choose an open location to move to.");
    }
    if (holding.parent_id === target.id) {
      throw new ValidationError("Choose a different location to move to.");
    }
    const sourceDetails =
      holding.parent_id === null ? null : await tx.investmentAccounts.get(holding.parent_id);
    if (sourceDetails === null) {
      throw new ValidationError("A holding must sit under an investment account.");
    }
    if (sourceDetails.tax_treatment !== targetDetails.tax_treatment) {
      throw new ValidationError(
        "Moving metal into or out of a retirement account is not a move between places.",
      );
    }
    return transferInKind(tx, {
      date: input.date,
      memo: input.memo ?? `Move ${commodity.name} to ${target.name}`,
      fromHoldingAccountId: holding.id,
      toBrokerageId: target.id,
      quantity: input.quantity,
      lots: input.lots,
    });
  });
}

// ---------------------------------------------------------------------------
// Lots
// ---------------------------------------------------------------------------

export interface MetalLotRow {
  lot: Lot;
  piecesBought: number;
  piecesOpen: number;
  /** The spot price dated exactly on the lot's open date; else null. */
  spotPrice: Price | null;
  meltAtPurchaseCents: number | null;
  premiumCents: number | null;
  premiumBp: number | null;
  /** Premium share still open: round_half_away(premium x open / bought). */
  openPremiumCents: number | null;
}

/** Stored lots of a holding, oldest first, with premium over melt at purchase. */
export async function metalLots(
  repos: Repositories,
  holdingAccountId: number,
): Promise<MetalLotRow[]> {
  const holding = await repos.ledger.getAccount(holdingAccountId);
  if (holding === null || holding.commodity_id === undefined || holding.commodity_id === null) {
    throw new ValidationError("Choose a holding account.");
  }
  const commodity = await repos.commodities.get(holding.commodity_id);
  if (commodity === null) throw new ValidationError("This commodity no longer exists.");
  const product = await repos.metalProducts.get(commodity.id);
  const spot = product === null ? null : await spotCommodity(repos, product.metal);
  return lotRows(repos, holdingAccountId, commodity, product, spot);
}

/** The lot rows of a holding whose commodity, product and spot are already loaded. */
async function lotRows(
  repos: Repositories,
  holdingAccountId: number,
  commodity: Commodity,
  product: MetalProduct | null,
  spot: Commodity | null,
): Promise<MetalLotRow[]> {
  const out: MetalLotRow[] = [];
  for (const lot of await repos.lots.listByAccount(holdingAccountId)) {
    const assigned = await repos.lots.listAssignmentsByLot(lot.id);
    const piecesOpen = lot.quantity - assigned.reduce((sum, a) => sum + a.quantity, 0);
    const row: MetalLotRow = {
      lot,
      piecesBought: lot.quantity,
      piecesOpen,
      spotPrice: null,
      meltAtPurchaseCents: null,
      premiumCents: null,
      premiumBp: null,
      openPremiumCents: null,
    };
    if (product !== null && spot !== null) {
      const latest = await repos.prices.latest(spot.id, lot.open_date);
      if (latest !== null && latest.date === lot.open_date) {
        const melt = meltValueCents(
          lot.quantity,
          commodity.quantity_scale,
          product,
          latest.price,
          spot.price_scale,
        );
        const premium = premiumOf(lot.cost_cents, melt);
        row.spotPrice = latest;
        row.meltAtPurchaseCents = melt;
        row.premiumCents = premium.premiumCents;
        row.premiumBp = premium.premiumBp;
        row.openPremiumCents = Number(
          divRoundHalfAway(BigInt(premium.premiumCents) * BigInt(piecesOpen), BigInt(lot.quantity)),
        );
      }
    }
    out.push(row);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------

export interface MetalSpotRow {
  metal: Metal;
  commodity: Commodity | null;
  price: Price | null;
}

export interface MetalPosition {
  accountId: number;
  locationId: number | null;
  locationName: string;
  commodity: Commodity;
  /** Null for a holding of the spot commodity itself (ounces). */
  product: MetalProduct | null;
  metal: Metal;
  quantity: number;
  fineOunces: Fraction;
  meltCents: number | null;
  valueCents: number | null;
  valuation: "melt" | "price" | "premium" | null;
  /** The product's own latest price, shown even when valued by melt. */
  ownPrice: Price | null;
  costBasisCents: number;
  /** Premium paid on the pieces still open; null when no open lot has a spot price. */
  premiumCents: number | null;
  /** Open lots with no spot price on their purchase day. */
  lotsWithoutSpot: number;
}

export interface MetalTotals {
  /** Whole pieces of products (ounce holdings excluded), exact. */
  pieces: Fraction;
  fineOunces: Fraction;
  /** Sums of the rows' rounded cents (P14). */
  meltCents: number;
  valueCents: number;
  costBasisCents: number;
  premiumCents: number | null;
  /** Rows with no melt value. */
  noMeltCount: number;
  positionCount: number;
}

export interface MetalsOverview {
  spots: MetalSpotRow[];
  positions: MetalPosition[];
  byMetal: Array<{ metal: Metal } & MetalTotals>;
  byLocation: Array<{ locationId: number | null; locationName: string } & MetalTotals>;
  locations: MetalLocation[];
  needsDetails: Commodity[];
}

function totalsOf(rows: readonly MetalPosition[]): MetalTotals {
  const pieces: Fraction[] = [];
  const ounces: Fraction[] = [];
  let melt = 0;
  let value = 0;
  let cost = 0;
  let premium: number | null = null;
  let noMelt = 0;
  for (const r of rows) {
    if (r.product !== null) {
      pieces.push({ num: BigInt(r.quantity), den: BigInt(r.commodity.quantity_scale) });
    }
    ounces.push(r.fineOunces);
    if (r.meltCents === null) noMelt += 1;
    else melt += r.meltCents;
    value += r.valueCents ?? 0;
    cost += r.costBasisCents;
    if (r.premiumCents !== null) premium = (premium ?? 0) + r.premiumCents;
  }
  return {
    pieces: addFractions(...pieces),
    fineOunces: addFractions(...ounces),
    meltCents: melt,
    valueCents: value,
    costBasisCents: cost,
    premiumCents: premium,
    noMeltCount: noMelt,
    positionCount: rows.length,
  };
}

async function positionOf(
  repos: Repositories,
  h: HoldingPosition,
  product: MetalProduct | null,
  metal: Metal,
  asOf: string,
  locationName: string,
  spots: ReadonlyMap<Metal, MetalSpotRow>,
): Promise<MetalPosition> {
  const base = {
    accountId: h.accountId,
    locationId: h.brokerageId,
    locationName,
    commodity: h.commodity,
    product,
    metal,
    quantity: h.quantity,
    costBasisCents: h.costBasisCents,
  };
  if (product === null) {
    return {
      ...base,
      fineOunces: addFractions({
        num: BigInt(h.quantity),
        den: BigInt(h.commodity.quantity_scale),
      }),
      meltCents: h.marketValueCents,
      valueCents: h.marketValueCents,
      valuation: h.marketValueCents === null ? null : "melt",
      ownPrice: null,
      premiumCents: null,
      lotsWithoutSpot: 0,
    };
  }
  // holdings() already valued the row; reuse its value and only derive the melt (no reload).
  const spot = spots.get(product.metal);
  const melt =
    spot?.commodity != null && h.spotPrice != null
      ? meltValueCents(
          h.quantity,
          h.commodity.quantity_scale,
          product,
          h.spotPrice.price,
          spot.commodity.price_scale,
        )
      : null;
  let premium: number | null = null;
  let without = 0;
  for (const lot of await lotRows(
    repos,
    h.accountId,
    h.commodity,
    product,
    spot?.commodity ?? null,
  )) {
    if (lot.piecesOpen <= 0) continue;
    if (lot.openPremiumCents === null) without += 1;
    else premium = (premium ?? 0) + lot.openPremiumCents;
  }
  return {
    ...base,
    fineOunces: fineOunces(h.quantity, h.commodity.quantity_scale, product),
    meltCents: melt,
    valueCents: h.marketValueCents,
    valuation: h.valuation ?? null,
    ownPrice: await repos.prices.latest(h.commodity.id, asOf),
    premiumCents: premium,
    lotsWithoutSpot: without,
  };
}

/** Metals by metal and by location, the spot prices and the commodities that still need details. */
export async function metalsOverview(
  repos: Repositories,
  opts: { today: string },
): Promise<MetalsOverview> {
  const products = new Map((await repos.metalProducts.list()).map((p) => [p.commodity_id, p]));
  const accounts = await repos.ledger.listAccounts();
  const nameOf = new Map(accounts.map((a) => [a.id, a.name]));

  const metalContext = await loadMetalContext(repos, new Set(products.keys()));
  const spots: MetalSpotRow[] = [];
  for (const metal of METALS) {
    const commodity = await spotCommodity(repos, metal, metalContext);
    const price = commodity === null ? null : await repos.prices.latest(commodity.id, opts.today);
    spots.push({ metal, commodity, price });
  }

  const spotByMetal = new Map(spots.map((r) => [r.metal, r] as const));
  const positions: MetalPosition[] = [];
  for (const h of await holdings(repos, { asOf: opts.today })) {
    if (h.quantity === 0 || h.commodity.kind !== "metal") continue;
    const product = products.get(h.commodity.id) ?? null;
    const metal = product !== null ? product.metal : metalOfSpotSymbol(h.commodity.symbol);
    if (metal === null) continue;
    const locationName = h.brokerageId === null ? "" : (nameOf.get(h.brokerageId) ?? "");
    positions.push(
      await positionOf(repos, h, product, metal, opts.today, locationName, spotByMetal),
    );
  }

  const byMetal = METALS.flatMap((metal) => {
    const rows = positions.filter((p) => p.metal === metal);
    return rows.length === 0 ? [] : [{ metal, ...totalsOf(rows) }];
  });
  const locationIds = [...new Set(positions.map((p) => p.locationId))].sort(
    (a, b) => (a ?? 0) - (b ?? 0),
  );
  const byLocation = locationIds.map((locationId) => {
    const rows = positions.filter((p) => p.locationId === locationId);
    return { locationId, locationName: rows[0].locationName, ...totalsOf(rows) };
  });

  const needsDetails = (await repos.commodities.list()).filter(
    (c) => c.kind === "metal" && !products.has(c.id) && metalOfSpotSymbol(c.symbol) === null,
  );
  return {
    spots,
    positions,
    byMetal,
    byLocation,
    locations: await listMetalLocations(repos),
    needsDetails,
  };
}
