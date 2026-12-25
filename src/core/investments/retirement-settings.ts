/** The per-book `retirement` setting (`book_settings` key `retirement`) and the tax-rate parser. */
import { ValidationError } from "../errors";
import type { Repositories } from "../index";
import {
  DEFAULT_RETIREMENT_SETTINGS,
  type HsaCoverage,
  type RetirementSettings,
} from "./retirement-types";

const KEY = "retirement";
const VERSION = 1;

function isInt(v: unknown, min: number, max: number): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
}

function isCoverage(v: unknown): v is HsaCoverage {
  return v === "self" || v === "family";
}

function readCoverage(raw: unknown): Record<string, HsaCoverage> {
  const out: Record<string, HsaCoverage> = {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return out;
  for (const [year, value] of Object.entries(raw)) {
    if (/^\d{4}$/.test(year) && isCoverage(value)) out[year] = value;
  }
  return out;
}

/** Stored settings; missing, malformed or wrong-version reads as defaults, bad fields as theirs. */
export async function loadRetirementSettings(
  repos: Pick<Repositories, "bookSettings">,
): Promise<RetirementSettings> {
  const raw = await repos.bookSettings.get(KEY);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ...DEFAULT_RETIREMENT_SETTINGS, hsaCoverage: {} };
  }
  const o = raw as Record<string, unknown>;
  if (o.version !== VERSION) return { ...DEFAULT_RETIREMENT_SETTINGS, hsaCoverage: {} };
  return {
    assumedTaxRateBp: isInt(o.assumedTaxRateBp, 0, 10_000) ? o.assumedTaxRateBp : null,
    birthYear: isInt(o.birthYear, 1900, 2100) ? o.birthYear : null,
    hsaCoverage: readCoverage(o.hsaCoverage),
  };
}

/** Validate and store the settings; throws `ValidationError` for any invalid field. */
export async function saveRetirementSettings(
  repos: Pick<Repositories, "bookSettings">,
  value: RetirementSettings,
): Promise<void> {
  const { assumedTaxRateBp, birthYear, hsaCoverage } = value;
  if (typeof hsaCoverage !== "object" || hsaCoverage === null || Array.isArray(hsaCoverage)) {
    throw new ValidationError("HSA coverage must be a list of years with self or family.");
  }
  if (assumedTaxRateBp !== null && !isInt(assumedTaxRateBp, 0, 10_000)) {
    throw new ValidationError("The assumed tax rate must be between 0% and 100%.");
  }
  if (birthYear !== null && !isInt(birthYear, 1900, 2100)) {
    throw new ValidationError("The birth year must be a year between 1900 and 2100.");
  }
  for (const [year, cover] of Object.entries(hsaCoverage)) {
    if (!/^\d{4}$/.test(year)) {
      throw new ValidationError("HSA coverage years must have four digits.");
    }
    if (!isCoverage(cover)) {
      throw new ValidationError("HSA coverage must be self or family.");
    }
  }
  await repos.bookSettings.set(KEY, { version: VERSION, assumedTaxRateBp, birthYear, hsaCoverage });
}

/** Parse "22", "22.5", "22.25%" into basis points (0 to 10,000) using digits only. */
export function parseTaxRateBp(text: string): number {
  const m = /^(\d{1,3})(?:\.(\d{1,2}))?$/.exec(text.trim().replace(/%$/, "").trim());
  if (m === null) {
    throw new ValidationError(
      "Enter a tax rate like 22 or 22.5 with at most two decimals, between 0 and 100.",
    );
  }
  const frac = (m[2] ?? "").padEnd(2, "0");
  const bp = BigInt(m[1]) * 100n + BigInt(frac);
  if (bp > 10_000n) throw new ValidationError("The tax rate cannot be more than 100%.");
  return Number(bp);
}

/**
 * "22.5%"-style text for basis points, without trailing zeros; rejects negative or fractional
 * input. Same output as business-parse's `formatBpAsPercent` for every valid rate (tested), kept
 * separate because investments code may not import business code (eslint boundary).
 */
export function formatBp(bp: number): string {
  if (!Number.isInteger(bp) || bp < 0) {
    throw new ValidationError("A rate in basis points must be a whole number of zero or more.");
  }
  const frac = String(bp % 100)
    .padStart(2, "0")
    .replace(/0+$/, "");
  return `${Math.trunc(bp / 100)}${frac ? `.${frac}` : ""}%`;
}
