/**
 * UI money formatting and parsing. Money is integer cents everywhere; these helpers format
 * and parse at the edge using digit-wise integer arithmetic (never floats).
 */

export interface FormatCentsOptions {
  /** `auto`: minus for negatives; `always`: plus for positives too; `never`: absolute value. */
  sign?: "auto" | "always" | "never";
  /** Prefix the amount with `$` (default true). */
  currency?: boolean;
}

function groupThousands(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

export function formatCents(cents: number, opts: FormatCentsOptions = {}): string {
  const { sign = "auto", currency = true } = opts;
  const abs = Math.abs(cents);
  const dollars = groupThousands(Math.floor(abs / 100).toString());
  const fraction = (abs % 100).toString().padStart(2, "0");
  let prefix = "";
  if (sign !== "never") {
    if (cents < 0) prefix = "-";
    else if (sign === "always" && cents > 0) prefix = "+";
  }
  return `${prefix}${currency ? "$" : ""}${dollars}.${fraction}`;
}

/**
 * Parse user-entered dollars into integer cents. Accepts `1,234.5`, `$1,234.56`, `-12` and
 * accounting negatives such as `(12.30)`. Returns null for empty input, letters, or more than
 * two decimal places.
 */
export function parseCurrencyToCents(input: string): number | null {
  let normalized = input.trim().replace(/[$,\s]/g, "");
  let negate = false;
  const parens = normalized.match(/^\((.*)\)$/);
  if (parens) {
    normalized = parens[1];
    negate = true;
  }
  if (normalized.length === 0) return null;

  const match = normalized.match(/^(-?)(\d+)(?:\.(\d{1,2}))?$/);
  if (!match) return null;
  if (negate && match[1] === "-") return null;

  const sign = match[1] === "-" || negate ? -1 : 1;
  const dollars = Number.parseInt(match[2], 10);
  const cents = Number.parseInt((match[3] ?? "").padEnd(2, "0") || "0", 10);
  const total = sign * (dollars * 100 + cents);
  return Number.isSafeInteger(total) ? total : null;
}
