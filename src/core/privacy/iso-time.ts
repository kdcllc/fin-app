/**
 * One check for the ISO timestamps the privacy repositories accept: a full date and time with
 * a zone (`Z` or an offset), and a date that exists on the calendar (no 30 February, no month
 * 13, no 29 February in a common year). `Date.parse` alone is not enough: it accepts some
 * impossible days by rolling them over in some engines.
 */
const ISO_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-](\d{2}):(\d{2}))$/;

export function isIsoTimestamp(s: string): boolean {
  const m = ISO_TIME.exec(s);
  if (m === null) return false;
  const [year, month, day, hour, minute, second] = [m[1], m[2], m[3], m[4], m[5], m[6]].map(Number);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return false;
  if (m[9] !== undefined && (Number(m[9]) > 23 || Number(m[10]) > 59)) return false;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day < 1 || day > daysInMonth) return false;
  return !Number.isNaN(Date.parse(s));
}
