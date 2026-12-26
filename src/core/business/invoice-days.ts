import type { InvoiceRenderSpec, LineKind } from "./business-types";

/**
 * Blank day rows for an invoice period. Pure helpers shared by the detail screen, the editor and
 * the render-spec builders; nothing here is stored. Quantities are integer thousandths.
 */

/** Longest period (in days) that gets blank day rows. */
export const MAX_BLANK_DAY_PERIOD = 31;

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86_400_000;

function isoToUtcMs(iso: string): number | null {
  const m = ISO_DATE.exec(iso);
  if (m === null) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(ms) ? null : ms;
}

function utcMsToIso(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Every ISO date from start to end inclusive; `[]` when either is missing, end < start or the span exceeds 31 days. */
export function periodDays(start: string | null, end: string | null): string[] {
  if (start === null || end === null) return [];
  const from = isoToUtcMs(start);
  const to = isoToUtcMs(end);
  if (from === null || to === null || to < from) return [];
  const count = Math.round((to - from) / DAY_MS) + 1;
  if (count > MAX_BLANK_DAY_PERIOD) return [];
  const days: string[] = [];
  for (let i = 0; i < count; i += 1) days.push(utcMsToIso(from + i * DAY_MS));
  return days;
}

/**
 * Merges one blank row per period day that has no line into `lines`. Lines keep their order; a
 * blank row for day D goes before the first dated line dated after D, and blank rows past every
 * dated line go right after the last dated line. Lines without a date, or dated outside the
 * period, keep their place. Nothing is added unless at least one line is dated inside the period. Returns a copy of `lines`, unchanged, when nothing is added.
 */
export function withBlankDays<L>(
  lines: readonly L[],
  start: string | null,
  end: string | null,
  dateOf: (line: L) => string | null,
  makeBlank: (date: string) => L,
): L[] {
  const days = periodDays(start, end);
  if (days.length === 0) return [...lines];
  const inPeriod = new Set(days);
  const covered = new Set<string>();
  let lastDated = -1;
  lines.forEach((line, i) => {
    const d = dateOf(line);
    if (d !== null && d !== "") {
      covered.add(d);
      lastDated = i;
    }
  });
  // Only invoices that itemise service days get day rows; undated-only invoices get none.
  if (!Array.from(covered).some((d) => inPeriod.has(d))) {
    return [...lines];
  }
  const before = new Map<number, string[]>();
  for (const day of days) {
    if (covered.has(day)) continue;
    let at = lines.findIndex((line) => {
      const d = dateOf(line);
      return d !== null && d !== "" && d > day;
    });
    if (at < 0) at = lastDated + 1;
    const list = before.get(at);
    if (list === undefined) before.set(at, [day]);
    else list.push(day);
  }
  const out: L[] = [];
  for (let i = 0; i <= lines.length; i += 1) {
    for (const day of before.get(i) ?? []) out.push(makeBlank(day));
    if (i < lines.length) out.push(lines[i]);
  }
  return out;
}

/** Integer sum of every line's quantity thousandths (blank rows carry 0). */
export function totalQuantityMilli(lines: readonly { quantityMilli: number }[]): number;
export function totalQuantityMilli(lines: readonly { quantity_milli: number }[]): number;
export function totalQuantityMilli(
  lines: readonly ({ quantityMilli: number } | { quantity_milli: number })[],
): number {
  let total = 0;
  for (const line of lines) {
    total += "quantityMilli" in line ? line.quantityMilli : line.quantity_milli;
  }
  return total;
}

/** The stored-line fields the render spec needs. */
interface SpecSourceLine {
  kind: LineKind;
  service_date: string | null;
  description: string;
  quantity_milli: number;
  unit_price_cents: number;
  amount_cents: number;
}

/** Render-spec lines (blank day rows merged in) and the real-line quantity total, for invoices and estimates. */
export function renderSpecLines(
  lines: readonly SpecSourceLine[],
  periodStart: string | null,
  periodEnd: string | null,
): { lines: InvoiceRenderSpec["lines"]; totalQuantityMilli: number } {
  const real: InvoiceRenderSpec["lines"] = lines.map((line) => ({
    kind: line.kind,
    date: line.service_date,
    description: line.description,
    quantityMilli: line.quantity_milli,
    unitPriceCents: line.unit_price_cents,
    amountCents: line.amount_cents,
    blank: false,
  }));
  const usual = lines.find((line) => line.kind === "hourly") ? "hourly" : "item";
  return {
    lines: withBlankDays(
      real,
      periodStart,
      periodEnd,
      (line) => line.date,
      (date) => ({
        kind: usual,
        date,
        description: "",
        quantityMilli: 0,
        unitPriceCents: 0,
        amountCents: 0,
        blank: true,
      }),
    ),
    totalQuantityMilli: totalQuantityMilli(real),
  };
}
