/**
 * Metal product valuation (goal investments-metals, task 03): the spot commodity of each
 * metal and the value of a product holding by melt or by its own price. Reads repositories
 * only; imports neither `investments.ts` nor `metals.ts` (so `holdings()` can use it).
 */
import type { Repositories } from "./index";
import type { Commodity, Price } from "./investment-types";
import { meltValueCents } from "./metal-math";
import { SPOT_SYMBOLS, type Metal, type MetalProduct } from "./metal-types";
import { valueCents } from "./money-math";

/**
 * The commodity of kind `metal` whose symbol is the metal's spot symbol (case-insensitive),
 * archived or not, that has no `metal_products` row; null when there is none.
 */
export async function spotCommodity(repos: Repositories, metal: Metal): Promise<Commodity | null> {
  const symbol = SPOT_SYMBOLS[metal];
  const productIds = new Set((await repos.metalProducts.list()).map((p) => p.commodity_id));
  const all = await repos.commodities.list({ includeArchived: true });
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
  valuation: "melt" | "price" | null;
  /** The product's own price used for the value; null when valued by melt. */
  price: Price | null;
  spotPrice: Price | null;
  meltCents: number | null;
  valueCents: number | null;
}

/** Value `quantity` pieces of a product on `asOf`: its own price when chosen and present, else melt. */
export async function metalProductValue(
  repos: Repositories,
  input: { commodity: Commodity; product: MetalProduct; quantity: number; asOf: string },
): Promise<MetalProductValue> {
  const { commodity, product, quantity, asOf } = input;
  const spot = await spotCommodity(repos, product.metal);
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
