/** Labels and small pure helpers for the Metals page (no components; amounts without floats). */
import {
  WEIGHT_SCALE,
  formatMetalWeight,
  formatOunces,
  type Fraction,
  type Metal,
  type MetalForm,
  type MetalValueBy,
  type WeightUnit,
} from "../../core";
import { parseScaled } from "./decimal";

export const METAL_LABELS: Readonly<Record<Metal, string>> = {
  gold: "Gold",
  silver: "Silver",
  platinum: "Platinum",
  palladium: "Palladium",
};

export const FORM_LABELS: Readonly<Record<MetalForm, string>> = {
  coin: "Coin",
  bar: "Bar",
  round: "Round",
  other: "Other",
};

export const UNIT_LABELS: Readonly<Record<WeightUnit, string>> = {
  troy_oz: "troy oz",
  gram: "g",
};

export const VALUE_BY_LABELS: Readonly<Record<MetalValueBy, string>> = {
  melt: "Melt value",
  price: "My prices",
  premium: "Spot + premium",
};

/** Price scale of a spot commodity created by the core (the table default). */
export const DEFAULT_SPOT_SCALE = 1_000_000;

export const NO_ADVICE_TEXT = "fin-app keeps records; it does not give tax or investment advice.";

/** Weight text to a value scaled by 10^6; more than 6 decimals is refused with parseScaled's message. */
export function parseWeight(text: string): number {
  return parseScaled(text, WEIGHT_SCALE);
}

/** "1 troy oz", "100 g", "0.1 troy oz" (delegates to the core's formatter). */
export function formatWeight(value: number, unit: WeightUnit): string {
  return formatMetalWeight(value, unit);
}

/** Basis points as a percent with two decimals: 409 -> "4.09%". */
export function formatPremiumBp(bp: number): string {
  const big = BigInt(bp);
  const negative = big < 0n;
  const abs = negative ? -big : big;
  return `${negative ? "-" : ""}${abs / 100n}.${(abs % 100n).toString().padStart(2, "0")}%`;
}

/** Piece count of an exact fraction: whole numbers plain, else up to 4 decimals without trailing zeros. */
export function formatPieces(f: Fraction): string {
  if (f.den === 1n) return formatOunces(f, 0);
  const text = formatOunces(f, 4);
  return text.replace(/0+$/, "").replace(/\.$/, "");
}

/** Premium share text for a lot or holding: basis points of melt, or "—" when unknown. */
export function premiumPercentText(bp: number | null): string {
  return bp === null ? "—" : formatPremiumBp(bp);
}
