/** Pure ISO-date helpers for DateInput. All arithmetic is UTC so DST never shifts a day. */

export interface YMD {
  y: number;
  m: number; // 1-12
  d: number;
}

const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const US_RE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;

function build(y: number, m: number, d: number): YMD | null {
  if (m < 1 || m > 12 || d < 1 || y < 1) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCFullYear(y); // years 0-99 are otherwise mapped to 19xx
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return { y, m, d };
}

export function parseIso(text: string): YMD | null {
  const match = ISO_RE.exec(text);
  return match ? build(Number(match[1]), Number(match[2]), Number(match[3])) : null;
}

/** Accepts `yyyy-mm-dd`, `m/d/yyyy` and `mm/dd/yyyy`; returns the ISO string or null. */
export function normalizeDateText(text: string): string | null {
  const trimmed = text.trim();
  const iso = parseIso(trimmed);
  if (iso) return toIso(iso);
  const us = US_RE.exec(trimmed);
  if (!us) return null;
  const ymd = build(Number(us[3]), Number(us[1]), Number(us[2]));
  return ymd ? toIso(ymd) : null;
}

const pad = (n: number, width: number) => String(n).padStart(width, "0");

export function toIso({ y, m, d }: YMD): string {
  return `${pad(y, 4)}-${pad(m, 2)}-${pad(d, 2)}`;
}

function toUtc({ y, m, d }: YMD): Date {
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCFullYear(y);
  return dt;
}

function fromUtc(dt: Date): YMD {
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
}

export function addDays(ymd: YMD, days: number): YMD {
  const dt = toUtc(ymd);
  dt.setUTCDate(dt.getUTCDate() + days);
  return fromUtc(dt);
}

/** Moves by whole months, clamping the day to the target month's length. */
export function addMonths(ymd: YMD, months: number): YMD {
  const index = ymd.y * 12 + (ymd.m - 1) + months;
  const y = Math.floor(index / 12);
  const m = (index % 12) + 1;
  return { y, m, d: Math.min(ymd.d, daysInMonth(y, m)) };
}

export function daysInMonth(y: number, m: number): number {
  const dt = new Date(Date.UTC(2000, m, 0));
  dt.setUTCFullYear(y, m, 0);
  return dt.getUTCDate();
}

/** 0 = Sunday. */
export function weekday(ymd: YMD): number {
  return toUtc(ymd).getUTCDay();
}

export function todayIso(now = new Date()): string {
  return toIso({ y: now.getFullYear(), m: now.getMonth() + 1, d: now.getDate() });
}

export function clampIso(iso: string, min?: string, max?: string): string {
  if (min && iso < min) return min;
  if (max && iso > max) return max;
  return iso;
}

export function inRange(iso: string, min?: string, max?: string): boolean {
  return !(min && iso < min) && !(max && iso > max);
}

const LONG_DATE = new Intl.DateTimeFormat("en-US", {
  weekday: "long",
  year: "numeric",
  month: "long",
  day: "numeric",
  timeZone: "UTC",
});
const MONTH_YEAR = new Intl.DateTimeFormat("en-US", {
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});

export const formatLongDate = (ymd: YMD): string => LONG_DATE.format(toUtc(ymd));
export const formatMonthYear = (y: number, m: number): string =>
  MONTH_YEAR.format(toUtc({ y, m, d: 1 }));

export const WEEKDAY_LABELS = [
  { short: "Su", long: "Sunday" },
  { short: "Mo", long: "Monday" },
  { short: "Tu", long: "Tuesday" },
  { short: "We", long: "Wednesday" },
  { short: "Th", long: "Thursday" },
  { short: "Fr", long: "Friday" },
  { short: "Sa", long: "Saturday" },
] as const;
