/** Invoice arithmetic in integer cents / basis points / milli-units (pure). */
import type {
  DiscountKind,
  InvoiceDisplayStatus,
  InvoiceTotals,
  NewInvoiceLine,
} from "./business-types";
import { ValidationError } from "./errors";

const MAX_HOURLY_DAYS = 62;
const WEEKDAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MS_PER_DAY = 86_400_000;

/** Integer division of `n` by non-zero `d`, rounding half away from zero. */
function divRoundHalfAway(n: bigint, d: bigint): bigint {
  if (d < 0n) {
    n = -n;
    d = -d;
  }
  const negative = n < 0n;
  const abs = negative ? -n : n;
  const q = (2n * abs + d) / (2n * d);
  return negative ? -q : q;
}

export function lineAmountCents(quantityMilli: number, unitPriceCents: number): number {
  return Number(divRoundHalfAway(BigInt(quantityMilli) * BigInt(unitPriceCents), 1000n));
}

export function computeTotals(
  lines: Pick<NewInvoiceLine, "quantity_milli" | "unit_price_cents" | "taxable">[],
  opts: { tax_rate_bp: number; discount_kind: DiscountKind; discount_value: number },
): InvoiceTotals {
  let subtotal = 0n;
  let taxableSubtotal = 0n;
  for (const line of lines) {
    const amount = BigInt(lineAmountCents(line.quantity_milli, line.unit_price_cents));
    subtotal += amount;
    if (line.taxable !== false) taxableSubtotal += amount;
  }
  if (subtotal === 0n) {
    return { subtotal_cents: 0, discount_cents: 0, tax_cents: 0, total_cents: 0 };
  }

  let discount = 0n;
  if (opts.discount_kind === "percent") {
    discount = divRoundHalfAway(subtotal * BigInt(opts.discount_value), 10000n);
    // percent discount and tax mirror on a negative subtotal (credit note); the sign clamp keeps
    // a discount from flipping the subtotal. An amount discount below stays clamped to 0 there.
    if (subtotal > 0n && discount < 0n) discount = 0n;
    if (subtotal < 0n && discount > 0n) discount = 0n;
  } else if (opts.discount_kind === "amount") {
    const value = BigInt(opts.discount_value);
    discount = value < subtotal ? value : subtotal;
    if (discount < 0n) discount = 0n;
  }

  // tax = round(taxable * (subtotal - discount) / subtotal * bp / 10000), one final rounding.
  const taxNumerator = taxableSubtotal * (subtotal - discount) * BigInt(opts.tax_rate_bp);
  const tax = divRoundHalfAway(taxNumerator, subtotal * 10000n);

  return {
    subtotal_cents: Number(subtotal),
    discount_cents: Number(discount),
    tax_cents: Number(tax),
    total_cents: Number(subtotal - discount + tax),
  };
}

/** UTC day number of an ISO date, or null when malformed / not a real calendar date. */
function isoDayNumber(date: string): number | null {
  const match = ISO_DATE_RE.exec(date);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const ms = Date.UTC(year, month - 1, day);
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return ms / MS_PER_DAY;
}

function isoFromDayNumber(dayNumber: number): string {
  return new Date(dayNumber * MS_PER_DAY).toISOString().slice(0, 10);
}

/** Pure ISO date arithmetic (UTC calendar days). Throws `ValidationError` on a bad date. */
export function addDaysIso(date: string, days: number): string {
  const day = isoDayNumber(date);
  if (day === null) throw new ValidationError(`invalid date: ${date}`);
  return isoFromDayNumber(day + days);
}

/** Whole days from `from` to `to` (negative when `to` is earlier). */
export function diffDaysIso(from: string, to: string): number {
  const a = isoDayNumber(from);
  const b = isoDayNumber(to);
  if (a === null) throw new ValidationError(`invalid date: ${from}`);
  if (b === null) throw new ValidationError(`invalid date: ${to}`);
  return b - a;
}

/**
 * One hourly line per calendar day, inclusive. Hours per day are looked up in
 * `hoursMilliPerDay` by exact ISO date, then weekday name (`mon`..`sun`), then `default`,
 * else 0.
 */
export function expandHourlyLines(
  periodStart: string,
  periodEnd: string,
  rateCents: number,
  hoursMilliPerDay: Record<string, number>,
  descriptionPrefix: string,
): NewInvoiceLine[] {
  const span = diffDaysIso(periodStart, periodEnd);
  if (span < 0) throw new ValidationError("period start must not be after period end");
  if (span + 1 > MAX_HOURLY_DAYS) {
    throw new ValidationError(`period must not exceed ${MAX_HOURLY_DAYS} days`);
  }
  const startDay = isoDayNumber(periodStart) as number;
  const lines: NewInvoiceLine[] = [];
  for (let offset = 0; offset <= span; offset += 1) {
    const dayNumber = startDay + offset;
    const date = isoFromDayNumber(dayNumber);
    const weekday = WEEKDAY_KEYS[new Date(dayNumber * MS_PER_DAY).getUTCDay()];
    const hours =
      hoursMilliPerDay[date] ?? hoursMilliPerDay[weekday] ?? hoursMilliPerDay.default ?? 0;
    lines.push({
      kind: "hourly",
      service_date: date,
      description: descriptionPrefix,
      quantity_milli: hours,
      unit_price_cents: rateCents,
      taxable: true,
    });
  }
  return lines;
}

export function deriveDisplayStatus(
  input: {
    status: "draft" | "sent" | "void";
    due_date: string | null;
    total_cents: number;
    paid_cents: number;
    credited_cents: number;
  },
  today: string,
): InvoiceDisplayStatus {
  if (input.status === "void") return "void";
  if (input.status === "draft") return "draft";
  const balance = input.total_cents - input.paid_cents - input.credited_cents;
  if (balance <= 0) return "paid";
  if (input.due_date !== null && input.due_date < today) return "overdue";
  if (input.paid_cents + input.credited_cents > 0) return "partial";
  return "sent";
}
