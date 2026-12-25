/** Pure text parsers/formatters for money, percent and quantity (string arithmetic only). */

const MONEY_RE = /^(-)?\$?(-)?(\d{1,3}(?:,\d{3})+|\d+)?(?:\.(\d{1,2}))?$/;
const PERCENT_RE = /^(\d+)?(?:\.(\d{1,2}))?%?$/;
const QUANTITY_RE = /^(\d+)?(?:\.(\d{1,3}))?$/;

/** `int` digits and `frac` digits scaled to `scale` decimals, as a safe integer or null. */
function scaled(int: string | undefined, frac: string | undefined, scale: number): number | null {
  if (int === undefined && frac === undefined) return null;
  const whole = int === undefined ? "0" : int.replace(/,/g, "");
  const value = Number(whole + (frac ?? "").padEnd(scale, "0"));
  return Number.isSafeInteger(value) ? value : null;
}

export function parseMoneyToCents(text: string): number | null {
  const match = MONEY_RE.exec(text.trim());
  if (!match) return null;
  if (match[1] && match[2]) return null;
  const value = scaled(match[3], match[4], 2);
  if (value === null) return null;
  if (value === 0) return 0;
  return match[1] || match[2] ? -value : value;
}

export function parsePercentToBp(text: string): number | null {
  const match = PERCENT_RE.exec(text.trim());
  if (!match) return null;
  const value = scaled(match[1], match[2], 2);
  if (value === null || value > 10000) return null;
  return value;
}

export function parseQuantityToMilli(text: string): number | null {
  const match = QUANTITY_RE.exec(text.trim());
  if (!match) return null;
  return scaled(match[1], match[2], 3);
}

/** String-based, e.g. 825 -> "8.25%". */
export function formatBpAsPercent(bp: number): string {
  const sign = bp < 0 ? "-" : "";
  const abs = Math.abs(Math.trunc(bp));
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100)
    .padStart(2, "0")
    .replace(/0+$/, "");
  return `${sign}${whole}${frac ? `.${frac}` : ""}%`;
}
