/** Precious-metal product types and constants (migration 0038, goal investments-metals). */

export type Metal = "gold" | "silver" | "platinum" | "palladium";
export const METALS: readonly Metal[] = ["gold", "silver", "platinum", "palladium"];

export type MetalForm = "coin" | "bar" | "round" | "other";
export const METAL_FORMS: readonly MetalForm[] = ["coin", "bar", "round", "other"];

export type WeightUnit = "troy_oz" | "gram";
export const WEIGHT_UNITS: readonly WeightUnit[] = ["troy_oz", "gram"];

export type MetalValueBy = "melt" | "price" | "premium";
export const METAL_VALUE_BY: readonly MetalValueBy[] = ["melt", "price", "premium"];

/**
 * How a premium over melt is given (migration 0046): `per_piece` in integer cents per piece
 * (negative for a buy-back value), `percent` in basis points of melt (450 = 4.5 %).
 */
export type MetalPremiumKind = "per_piece" | "percent";
export const METAL_PREMIUM_KINDS: readonly MetalPremiumKind[] = ["per_piece", "percent"];
/** Limits the database enforces. */
export const PREMIUM_PER_PIECE_LIMIT_CENTS = 100_000_000;
export const PREMIUM_PERCENT_MIN_BP = -10_000;
export const PREMIUM_PERCENT_MAX_BP = 100_000;

/** Symbol of each metal's spot commodity (price per troy ounce). */
export const SPOT_SYMBOLS: Readonly<Record<Metal, "XAU" | "XAG" | "XPT" | "XPD">> = {
  gold: "XAU",
  silver: "XAG",
  platinum: "XPT",
  palladium: "XPD",
};

/** The metal whose spot symbol this is (case-insensitive, trimmed), or null. */
export function metalOfSpotSymbol(symbol: string | null): Metal | null {
  if (symbol === null) return null;
  const s = symbol.trim().toUpperCase();
  for (const metal of METALS) {
    if (SPOT_SYMBOLS[metal] === s) return metal;
  }
  return null;
}

/** Fine and gross weights are stored scaled by 10^6 in the product's weight unit. */
export const WEIGHT_SCALE = 1_000_000;
/** Fineness is stored in parts per million. */
export const FINENESS_SCALE = 1_000_000;

/** One `metal_products` row. */
export interface MetalProduct {
  commodity_id: number;
  metal: Metal;
  form: MetalForm;
  fineness_ppm: number;
  weight_unit: WeightUnit;
  /** Pure-metal weight per piece, in `weight_unit`, scaled by WEIGHT_SCALE. */
  fine_weight: number;
  /** Reference gross weight per piece (same unit and scale), or null. */
  gross_weight: number | null;
  value_by: MetalValueBy;
  series: string | null;
  mint: string | null;
  country: string | null;
  year: number | null;
  /** Set together; required when `value_by` is `premium`. */
  premium_kind: MetalPremiumKind | null;
  premium_amount: number | null;
  /** An https link to the product at a dealer, opened by "Check price". */
  price_url: string | null;
}

export interface MetalProductInput {
  metal: Metal;
  form: MetalForm;
  fineness_ppm: number;
  weight_unit: WeightUnit;
  fine_weight: number;
  gross_weight?: number | null;
  value_by?: MetalValueBy;
  series?: string | null;
  mint?: string | null;
  country?: string | null;
  year?: number | null;
  premium_kind?: MetalPremiumKind | null;
  premium_amount?: number | null;
  price_url?: string | null;
}

/** An exact ratio; `den` is always greater than zero. */
export interface Fraction {
  num: bigint;
  den: bigint;
}
