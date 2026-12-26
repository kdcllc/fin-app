/** Small formatting helpers shared by the export writers. Pure; money is integer cents. */

/**
 * Integer cents -> decimal string with exactly two decimals and a leading "-" for negatives
 * (integer arithmetic only, never a float): 0 -> "0.00", -5 -> "-0.05", 1067391 -> "10673.91".
 */
export function formatCents(cents: number): string {
  if (!Number.isSafeInteger(cents)) throw new Error(`Amount is not whole cents: ${cents}`);
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100);
  const frac = abs % 100;
  const sign = cents < 0 ? "-" : "";
  return `${sign}${whole}.${frac < 10 ? "0" : ""}${frac}`;
}

/** ISO `YYYY-MM-DD` -> `MM/DD/YYYY` (what GnuCash QIF import and QuickBooks accept). */
export function formatUsDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!m) throw new Error(`Not an ISO date: ${iso}`);
  return `${m[2]}/${m[3]}/${m[1]}`;
}

/** Replaces tabs and line breaks with a space so a value cannot break a line- or tab-based file. */
export function singleLine(value: string | null | undefined): string {
  return (value ?? "").replace(/[\t\r\n]+/g, " ").trim();
}

/** True when the text holds any non-ASCII character. */
export function hasNonAscii(text: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /[^\x00-\x7f]/.test(text);
}
