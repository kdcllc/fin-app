/**
 * Built-in list of common bullion products (read-only; nothing is fetched). Fine content is
 * the issuer's stated figure in the issuer's unit, scaled by 10^6. A published gross weight is
 * kept only when it is at least the fine weight and within 0.05% of fine / fineness;
 * otherwise `gross_weight` is null.
 */
import type { Metal, MetalForm, WeightUnit } from "./metal-types";

export interface MetalCatalogEntry {
  id: string;
  label: string;
  metal: Metal;
  form: MetalForm;
  fineness_ppm: number;
  weight_unit: WeightUnit;
  fine_weight: number;
  gross_weight: number | null;
  series: string | null;
  mint: string | null;
  country: string | null;
}

const OZ = 1_000_000;
const G = 1_000_000;

function coin(
  id: string,
  label: string,
  metal: Metal,
  fineness_ppm: number,
  fine_weight: number,
  gross_weight: number | null,
  series: string,
  mint: string,
  country: string,
): MetalCatalogEntry {
  return {
    id,
    label,
    metal,
    form: "coin",
    fineness_ppm,
    weight_unit: "troy_oz",
    fine_weight,
    gross_weight,
    series,
    mint,
    country,
  };
}

function generic(
  id: string,
  label: string,
  metal: Metal,
  form: MetalForm,
  fineness_ppm: number,
  weight_unit: WeightUnit,
  fine_weight: number,
): MetalCatalogEntry {
  return {
    id,
    label,
    metal,
    form,
    fineness_ppm,
    weight_unit,
    fine_weight,
    gross_weight: null,
    series: null,
    mint: null,
    country: null,
  };
}

export const METAL_CATALOG: readonly MetalCatalogEntry[] = [
  coin(
    "american-gold-eagle-1oz",
    "American Gold Eagle 1 oz",
    "gold",
    916_700,
    OZ,
    1_090_900,
    "American Gold Eagle",
    "U.S. Mint",
    "United States",
  ),
  coin(
    "american-gold-eagle-half-oz",
    "American Gold Eagle 1/2 oz",
    "gold",
    916_700,
    OZ / 2,
    null,
    "American Gold Eagle",
    "U.S. Mint",
    "United States",
  ),
  coin(
    "american-gold-eagle-quarter-oz",
    "American Gold Eagle 1/4 oz",
    "gold",
    916_700,
    OZ / 4,
    null,
    "American Gold Eagle",
    "U.S. Mint",
    "United States",
  ),
  coin(
    "american-gold-eagle-tenth-oz",
    "American Gold Eagle 1/10 oz",
    "gold",
    916_700,
    OZ / 10,
    null,
    "American Gold Eagle",
    "U.S. Mint",
    "United States",
  ),
  coin(
    "american-silver-eagle-1oz",
    "American Silver Eagle 1 oz",
    "silver",
    999_000,
    OZ,
    null,
    "American Silver Eagle",
    "U.S. Mint",
    "United States",
  ),
  coin(
    "american-gold-buffalo-1oz",
    "American Gold Buffalo 1 oz",
    "gold",
    999_900,
    OZ,
    null,
    "American Gold Buffalo",
    "U.S. Mint",
    "United States",
  ),
  coin(
    "canadian-gold-maple-leaf-1oz",
    "Canadian Gold Maple Leaf 1 oz",
    "gold",
    999_900,
    OZ,
    null,
    "Canadian Gold Maple Leaf",
    "Royal Canadian Mint",
    "Canada",
  ),
  coin(
    "canadian-silver-maple-leaf-1oz",
    "Canadian Silver Maple Leaf 1 oz",
    "silver",
    999_900,
    OZ,
    null,
    "Canadian Silver Maple Leaf",
    "Royal Canadian Mint",
    "Canada",
  ),
  coin(
    "south-african-krugerrand-1oz",
    "South African Krugerrand 1 oz",
    "gold",
    916_700,
    OZ,
    1_090_875,
    "South African Krugerrand",
    "Rand Refinery",
    "South Africa",
  ),
  coin(
    "british-gold-britannia-1oz",
    "British Gold Britannia 1 oz",
    "gold",
    999_900,
    OZ,
    null,
    "British Gold Britannia",
    "The Royal Mint",
    "United Kingdom",
  ),
  coin(
    "british-silver-britannia-1oz",
    "British Silver Britannia 1 oz",
    "silver",
    999_000,
    OZ,
    null,
    "British Silver Britannia",
    "The Royal Mint",
    "United Kingdom",
  ),
  coin(
    "austrian-gold-philharmonic-1oz",
    "Austrian Philharmonic gold 1 oz",
    "gold",
    999_900,
    OZ,
    null,
    "Austrian Philharmonic",
    "Austrian Mint",
    "Austria",
  ),
  coin(
    "austrian-silver-philharmonic-1oz",
    "Austrian Philharmonic silver 1 oz",
    "silver",
    999_000,
    OZ,
    null,
    "Austrian Philharmonic",
    "Austrian Mint",
    "Austria",
  ),
  generic("silver-round-1oz", "Silver round 1 oz", "silver", "round", 999_000, "troy_oz", OZ),
  generic("silver-bar-10oz", "Silver bar 10 oz", "silver", "bar", 999_000, "troy_oz", 10 * OZ),
  generic("silver-bar-100oz", "Silver bar 100 oz", "silver", "bar", 999_000, "troy_oz", 100 * OZ),
  generic("gold-bar-1oz", "Gold bar 1 oz", "gold", "bar", 999_900, "troy_oz", OZ),
  generic("gold-bar-10g", "Gold bar 10 g", "gold", "bar", 999_900, "gram", 10 * G),
  generic("gold-bar-1kg", "Gold bar 1 kg", "gold", "bar", 999_900, "gram", 1000 * G),
];

/** Weight text: integers without decimals, else up to 6 decimals; "1 troy oz", "100 g". */
export function formatMetalWeight(fineWeight: number, unit: WeightUnit): string {
  const big = BigInt(fineWeight);
  const whole = (big / 1_000_000n).toString();
  let frac = (big % 1_000_000n).toString().padStart(6, "0");
  while (frac.endsWith("0")) frac = frac.slice(0, -1);
  return `${whole}${frac === "" ? "" : `.${frac}`} ${unit === "gram" ? "g" : "troy oz"}`;
}

/** "<year> <series> <weight> <form word>", skipping a null year or series. */
export function defaultProductName(p: {
  year: number | null;
  series: string | null;
  fine_weight: number;
  weight_unit: WeightUnit;
  form: MetalForm;
}): string {
  const formWord = p.form === "other" ? "piece" : p.form;
  const parts: string[] = [];
  if (p.year !== null) parts.push(String(p.year));
  if (p.series !== null && p.series !== "") parts.push(p.series);
  parts.push(formatMetalWeight(p.fine_weight, p.weight_unit), formWord);
  return parts.join(" ");
}
