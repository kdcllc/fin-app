/**
 * Metal product valuation (goal investments-metals, task 03): the spot commodity of each
 * metal and the value of a product holding by melt or by its own price. Reads repositories
 * only; imports neither `investments.ts` nor `metals.ts` (so `holdings()` can use it).
 */
import type { Repositories } from "../index";
import type { Commodity, Price } from "./investment-types";
import { meltValueCents } from "./metal-math";
import { SPOT_SYMBOLS, type Metal, type MetalPremiumKind, type MetalProduct } from "./metal-types";
import { divRoundHalfAway, valueCents } from "../money-math";

/**
 * Melt value plus a premium, in integer cents: `per_piece` adds `amount` cents for each whole
 * piece (`quantity` is scaled by `quantityScale`), `percent` adds `amount` basis points of melt.
 * Rounded half away from zero; a negative premium (buy-back) can lower the value, never below 0.
 */
export function premiumValueCents(
  meltCents: number,
  quantity: number,
  quantityScale: number,
  kind: MetalPremiumKind,
  amount: number,
): number {
  const total =
    kind === "per_piece"
      ? BigInt(meltCents) +
        divRoundHalfAway(BigInt(amount) * BigInt(quantity), BigInt(quantityScale))
      : divRoundHalfAway(BigInt(meltCents) * BigInt(10_000 + amount), 10_000n);
  const cents = Number(total);
  return cents < 0 ? 0 : cents;
}

/** Product ids and every commodity, loaded once per call and passed down (follow-up F6). */
export interface MetalContext {
  productIds: ReadonlySet<number>;
  commodities: readonly Commodity[];
}

export async function loadMetalContext(
  repos: Repositories,
  productIds?: ReadonlySet<number>,
): Promise<MetalContext> {
  return {
    productIds:
      productIds ?? new Set((await repos.metalProducts.list()).map((p) => p.commodity_id)),
    commodities: await repos.commodities.list({ includeArchived: true }),
  };
}

/**
 * The commodity of kind `metal` whose symbol is the metal's spot symbol (case-insensitive),
 * archived or not, that has no `metal_products` row; null when there is none.
 */
export async function spotCommodity(
  repos: Repositories,
  metal: Metal,
  context?: MetalContext,
): Promise<Commodity | null> {
  const symbol = SPOT_SYMBOLS[metal];
  const { productIds, commodities: all } = context ?? (await loadMetalContext(repos));
  return (
    all.find(
      (c) =>
        c.kind === "metal" &&
        c.symbol !== null &&
        c.symbol.trim().toUpperCase() === symbol &&
        !productIds.has(c.id),
    ) ?? null
  );
}

export interface MetalProductValue {
  valuation: "melt" | "price" | "premium" | null;
  /** The product's own price used for the value; null when valued by melt. */
  price: Price | null;
  spotPrice: Price | null;
  meltCents: number | null;
  valueCents: number | null;
}

/** Value `quantity` pieces of a product on `asOf`: its own price when chosen and present, else melt. */
export async function metalProductValue(
  repos: Repositories,
  input: {
    commodity: Commodity;
    product: MetalProduct;
    quantity: number;
    asOf: string;
    /** Preloaded products and commodities (skips reloading them per row). */
    context?: MetalContext;
  },
): Promise<MetalProductValue> {
  const { commodity, product, quantity, asOf } = input;
  const spot = await spotCommodity(repos, product.metal, input.context);
  const spotPrice = spot === null ? null : await repos.prices.latest(spot.id, asOf);
  const melt =
    spot === null || spotPrice === null
      ? null
      : meltValueCents(
          quantity,
          commodity.quantity_scale,
          product,
          spotPrice.price,
          spot.price_scale,
        );
  if (
    product.value_by === "premium" &&
    melt !== null &&
    product.premium_kind !== null &&
    product.premium_amount !== null
  ) {
    return {
      valuation: "premium",
      price: null,
      spotPrice,
      meltCents: melt,
      valueCents: premiumValueCents(
        melt,
        quantity,
        commodity.quantity_scale,
        product.premium_kind,
        product.premium_amount,
      ),
    };
  }
  if (product.value_by === "price") {
    const own = await repos.prices.latest(commodity.id, asOf);
    if (own !== null) {
      return {
        valuation: "price",
        price: own,
        spotPrice,
        meltCents: melt,
        valueCents: valueCents(
          quantity,
          commodity.quantity_scale,
          own.price,
          commodity.price_scale,
        ),
      };
    }
  }
  return {
    valuation: melt === null ? null : "melt",
    price: null,
    spotPrice,
    meltCents: melt,
    valueCents: melt,
  };
}
