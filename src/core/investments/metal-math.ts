/** Exact precious-metal arithmetic (pure BigInt; no repositories, no SQL). */
import { ValidationError } from "../errors";
import { divRoundHalfAway } from "../money-math";
import type { Fraction, MetalProduct } from "./metal-types";

/**
 * One international troy ounce is exactly 31.1034768 grams (the international avoirdupois
 * pound definition, 1 lb = 453.59237 g, gives 1 troy oz = 480 grains of 64.79891 mg).
 */
export const TROY_OUNCE_GRAMS: Fraction = { num: 311034768n, den: 10000000n };

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const MILLION = 1_000_000n;

function safeBig(value: number, name: string): bigint {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`${name} must be a safe integer, got ${value}`);
  }
  return BigInt(value);
}

function gcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    [x, y] = [y, x % y];
  }
  return x;
}

function reduce(num: bigint, den: bigint): Fraction {
  if (num === 0n) return { num: 0n, den: 1n };
  const g = gcd(num, den);
  return { num: num / g, den: den / g };
}

function toSafeNumber(value: bigint, name: string): number {
  if (value > MAX_SAFE || value < -MAX_SAFE) {
    throw new RangeError(`${name} exceeds Number.MAX_SAFE_INTEGER`);
  }
  return Number(value);
}

/**
 * Parse a fineness typed as a fraction ("0.9999", ".999", "1": up to 6 decimals) or in
 * parts per thousand ("999.9", "916.7": 100-1000, up to 3 decimals) into exact ppm.
 */
export function parseFineness(text: string): number {
  const t = text.trim();
  const m = /^(\d*)(?:\.(\d*))?$/.exec(t);
  if (m === null || (m[1] === "" && (m[2] ?? "") === "")) {
    throw new ValidationError("Fineness must be a plain number such as 0.9999 or 999.9.");
  }
  const frac = m[2] ?? "";
  const n = BigInt(`${m[1] || "0"}${frac}`);
  const d = 10n ** BigInt(frac.length);
  if (n > 0n && n <= d) {
    if (frac.length > 6) {
      throw new ValidationError("Fineness as a fraction can have at most 6 decimals.");
    }
    return Number(n * 10n ** BigInt(6 - frac.length));
  }
  if (n >= 100n * d && n <= 1000n * d) {
    if (frac.length > 3) {
      throw new ValidationError("Fineness in parts per thousand can have at most 3 decimals.");
    }
    return Number(n * 10n ** BigInt(3 - frac.length));
  }
  throw new ValidationError(
    "Fineness must be a fraction from 0 to 1 (for example 0.9999) or parts per thousand from 100 to 1000 (for example 999.9).",
  );
}

/** Decimal fraction text of a ppm fineness, at least 3 decimals ("0.9999", "1.000"). */
export function formatFineness(ppm: number): string {
  const big = safeBig(ppm, "ppm");
  const whole = (big / MILLION).toString();
  let frac = (big % MILLION).toString().padStart(6, "0");
  while (frac.length > 3 && frac.endsWith("0")) frac = frac.slice(0, -1);
  return `${whole}.${frac}`;
}

/** Fine weight from gross weight x fineness, rounded half away to the weight scale. */
export function fineFromGross(
  grossWeight: number,
  finenessPpm: number,
): { fine: number; rounded: boolean } {
  const gross = safeBig(grossWeight, "grossWeight");
  const ppm = safeBig(finenessPpm, "finenessPpm");
  if (gross <= 0n || ppm <= 0n) {
    throw new ValidationError("Gross weight and fineness must be above zero.");
  }
  const product = gross * ppm;
  const fine = divRoundHalfAway(product, MILLION);
  if (fine === 0n) {
    throw new ValidationError("The fine weight works out to zero; check the weight and fineness.");
  }
  return { fine: toSafeNumber(fine, "fine weight"), rounded: product % MILLION !== 0n };
}

/** Exact fine troy ounces of `quantity` pieces (stored at `quantityScale`). */
export function fineOunces(
  quantity: number,
  quantityScale: number,
  product: Pick<MetalProduct, "weight_unit" | "fine_weight">,
): Fraction {
  const q = safeBig(quantity, "quantity");
  const qs = safeBig(quantityScale, "quantityScale");
  const w = safeBig(product.fine_weight, "fine_weight");
  if (qs <= 0n) throw new RangeError("quantityScale must be positive");
  if (product.weight_unit === "gram") {
    return reduce(q * w * TROY_OUNCE_GRAMS.den, qs * MILLION * TROY_OUNCE_GRAMS.num);
  }
  return reduce(q * w, qs * MILLION);
}

export function addFractions(...fs: Fraction[]): Fraction {
  let num = 0n;
  let den = 1n;
  for (const f of fs) {
    num = num * f.den + f.num * den;
    den = den * f.den;
    const r = reduce(num, den);
    num = r.num;
    den = r.den;
  }
  return reduce(num, den);
}

/** round_half_away(f x scale). */
export function roundFraction(f: Fraction, scale: bigint): bigint {
  return divRoundHalfAway(f.num * scale, f.den);
}

/** Ounces to `digits` decimals (rounded once, half away), with thousands separators. */
export function formatOunces(f: Fraction, digits = 4): string {
  const scale = 10n ** BigInt(digits);
  const scaled = roundFraction(f, scale);
  const negative = scaled < 0n;
  const abs = negative ? -scaled : scaled;
  const whole = (abs / scale).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const frac = digits === 0 ? "" : (abs % scale).toString().padStart(digits, "0");
  return `${negative ? "-" : ""}${whole}${frac === "" ? "" : `.${frac}`}`;
}

/** Melt value in cents: fine ounces x spot (per troy ounce), one rounding half away. */
export function meltValueCents(
  quantity: number,
  quantityScale: number,
  product: Pick<MetalProduct, "weight_unit" | "fine_weight">,
  spotPrice: number,
  spotPriceScale: number,
): number {
  const f = fineOunces(quantity, quantityScale, product);
  const p = safeBig(spotPrice, "spotPrice");
  const ps = safeBig(spotPriceScale, "spotPriceScale");
  if (ps <= 0n) throw new RangeError("spotPriceScale must be positive");
  return toSafeNumber(divRoundHalfAway(f.num * p * 100n, f.den * ps), "meltValueCents result");
}

/** Premium over melt: cents, and basis points of melt (null when melt is 0). */
export function premiumOf(
  costCents: number,
  meltCents: number,
): { premiumCents: number; premiumBp: number | null } {
  const cost = safeBig(costCents, "costCents");
  const melt = safeBig(meltCents, "meltCents");
  const premium = cost - melt;
  return {
    premiumCents: toSafeNumber(premium, "premiumCents"),
    premiumBp:
      melt === 0n ? null : toSafeNumber(divRoundHalfAway(premium * 10000n, melt), "premiumBp"),
  };
}
