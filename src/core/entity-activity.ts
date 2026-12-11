/**
 * Period-scoped activity (transaction count, total, last date) per payee and
 * per category, for the Managed Entities lists. Validation lives here; all SQL
 * lives in `repositories/entity-activity.ts`. Money is integer cents.
 */
import { ValidationError } from "./errors";
import type { Repositories } from "./index";

export type EntityPeriod =
  | { kind: "year"; year: number }
  | { kind: "range"; from: string; to: string } // inclusive YYYY-MM-DD
  | { kind: "all" };

export interface EntityActivity {
  id: number;
  txCount: number;
  totalCents: number;
  lastDate: string | null;
}

export interface EntityActivitySummary {
  from: string | null;
  to: string | null;
  payees: EntityActivity[];
  categories: EntityActivity[];
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function validateDate(value: unknown, name: string): void {
  const m = typeof value === "string" ? ISO_DATE.exec(value) : null;
  if (m) {
    const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const d = new Date(Date.UTC(year, month - 1, day));
    if (d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day) {
      return;
    }
  }
  throw new ValidationError(`${name} must be a valid date (YYYY-MM-DD)`);
}

/** Inclusive date bounds of a period; `null` = unbounded. Does not validate. */
export function periodBounds(period: EntityPeriod): { from: string | null; to: string | null } {
  switch (period.kind) {
    case "year":
      return { from: `${period.year}-01-01`, to: `${period.year}-12-31` };
    case "range":
      return { from: period.from, to: period.to };
    case "all":
      return { from: null, to: null };
  }
}

/** @throws ValidationError on a bad year, a non-real range date, or from > to. */
export async function listEntityActivity(
  repos: Repositories,
  period: EntityPeriod,
): Promise<EntityActivitySummary> {
  if (period.kind === "year") {
    if (!Number.isInteger(period.year) || period.year < 1900 || period.year > 2200) {
      throw new ValidationError("year must be an integer between 1900 and 2200");
    }
  } else if (period.kind === "range") {
    validateDate(period.from, "from");
    validateDate(period.to, "to");
    if (period.from > period.to) throw new ValidationError("from must not be after to");
  }
  const bounds = periodBounds(period);
  const { payees, categories } = await repos.entityActivity.summarize(bounds);
  return { ...bounds, payees, categories };
}

/** Distinct transaction years, newest first. */
export async function listActivityYears(repos: Repositories): Promise<number[]> {
  return repos.entityActivity.years();
}
