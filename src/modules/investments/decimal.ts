/**
 * Exact decimal text <-> scaled integers for the Investments module. Strings are split and
 * read with BigInt, never through floats. A scale is a power of ten (cents = scale 100).
 */

/** Number of fraction digits a power-of-ten scale holds (1 -> 0, 100 -> 2, 10^6 -> 6). */
export function scaleDigits(scale: number): number {
  if (!Number.isSafeInteger(scale) || scale < 1)
    throw new RangeError("A scale must be a power of ten.");
  const text = String(scale);
  if (!/^10*$/.test(text)) throw new RangeError("A scale must be a power of ten.");
  return text.length - 1;
}

/**
 * Parse user text such as "10.5" or "1,234.56" into an integer scaled by `scale`.
 * Throws an Error with a user-facing message when the text is not a plain decimal number,
 * has more fraction digits than the scale allows, or the result is not a safe integer.
 */
export function parseScaled(text: string, scale: number): number {
  const digits = scaleDigits(scale);
  const cleaned = text.trim().replace(/,/g, "");
  const match = /^(-?)(\d*)(?:\.(\d*))?$/.exec(cleaned);
  if (match === null || (match[2] === "" && (match[3] ?? "") === "")) {
    throw new Error(`"${text.trim()}" is not a number.`);
  }
  const [, sign, whole, frac = ""] = match;
  if (frac.length > digits) {
    throw new Error(
      digits === 0
        ? `"${text.trim()}" must be a whole number.`
        : `"${text.trim()}" has more than ${digits} decimal place${digits === 1 ? "" : "s"}.`,
    );
  }
  const value =
    BigInt(whole === "" ? "0" : whole) * BigInt(scale) + BigInt(frac.padEnd(digits, "0") || "0");
  const signed = sign === "-" ? -value : value;
  if (signed > BigInt(Number.MAX_SAFE_INTEGER) || signed < -BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`"${text.trim()}" is too large.`);
  }
  return Number(signed);
}

/**
 * Format a scaled integer as decimal text, trimming trailing fraction zeros down to
 * `minDigits` (default 0).
 */
export function formatScaled(value: number | bigint, scale: number, minDigits = 0): string {
  const digits = scaleDigits(scale);
  const big = BigInt(value);
  const negative = big < 0n;
  const abs = negative ? -big : big;
  const s = BigInt(scale);
  const whole = (abs / s).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  let frac = digits === 0 ? "" : (abs % s).toString().padStart(digits, "0");
  while (frac.length > minDigits && frac.endsWith("0")) frac = frac.slice(0, -1);
  return `${negative ? "-" : ""}${whole}${frac === "" ? "" : `.${frac}`}`;
}

/**
 * A scaled price as whole cents, rounded half away from zero, in BigInt arithmetic only (no
 * floats). `scaled` is a price in 1/`scale` dollars, so the cents are `scaled * 100 / scale`.
 * Prices finer than a cent (a scale above 100) are rounded to the cent for display.
 */
export function scaledToCents(scaled: number | bigint, scale: number): number {
  const num = BigInt(scaled) * 100n;
  const den = BigInt(scale);
  const abs = num < 0n ? -num : num;
  const q = (abs * 2n + den) / (den * 2n);
  return Number(num < 0n ? -q : q);
}

/** True when a scaled price has a fraction of a cent left over (rounding to cents would hide it). */
export function hasSubCent(scaled: number | bigint, scale: number): boolean {
  return (BigInt(scaled) * 100n) % BigInt(scale) !== 0n;
}

/** The exact dollar text of a scaled price, keeping at least two decimals ("$1.2345", "$0.004"). */
export function formatScaledDollars(scaled: number | bigint, scale: number): string {
  const text = formatScaled(scaled, scale, 2);
  return text.startsWith("-") ? `-$${text.slice(1)}` : `$${text}`;
}
