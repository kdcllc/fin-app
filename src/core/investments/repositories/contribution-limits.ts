/** Yearly IRS contribution limits (migration 0037); user-editable, seeded per year. */
import type { Database } from "../../db";
import { ValidationError } from "../../errors";
import { LIMIT_KINDS, type ContributionLimit, type LimitKind } from "../retirement-types";

export interface ContributionLimitsRepo {
  /** Limits ordered by tax year then kind order; one year when given. */
  list(taxYear?: number): Promise<ContributionLimit[]>;
  /** Tax years that have limits, ascending. */
  years(): Promise<number[]>;
  get(taxYear: number, kind: LimitKind): Promise<ContributionLimit | null>;
  /** Upsert; marks the row edited, keeps an existing source URL. */
  set(taxYear: number, kind: LimitKind, amountCents: number): Promise<ContributionLimit>;
  remove(taxYear: number, kind: LimitKind): Promise<boolean>;
  /** Copy every row of one year to an empty year as edited rows; returns the count. */
  copyYear(fromYear: number, toYear: number): Promise<number>;
}

interface Row {
  id: number;
  tax_year: number;
  limit_kind: LimitKind;
  amount_cents: number;
  source_url: string | null;
  edited: number;
}

const COLUMNS = "id, tax_year, limit_kind, amount_cents, source_url, edited";

function toLimit(r: Row): ContributionLimit {
  return { ...r, edited: r.edited === 1 };
}

function checkYear(year: number): void {
  if (!Number.isSafeInteger(year) || year < 2000 || year > 2100) {
    throw new ValidationError("The tax year must be a whole year between 2000 and 2100.");
  }
}

function checkKind(kind: string): void {
  if (!(LIMIT_KINDS as readonly string[]).includes(kind)) {
    throw new ValidationError(`Unknown limit type: ${kind}`);
  }
}

export function createContributionLimitsRepo(db: Database): ContributionLimitsRepo {
  const order = `CASE limit_kind ${LIMIT_KINDS.map((k, i) => `WHEN '${k}' THEN ${i}`).join(" ")} END`;

  async function get(taxYear: number, kind: LimitKind): Promise<ContributionLimit | null> {
    checkYear(taxYear);
    checkKind(kind);
    const rows = await db.select<Row>(
      `SELECT ${COLUMNS} FROM contribution_limits WHERE tax_year = ? AND limit_kind = ?`,
      [taxYear, kind],
    );
    return rows[0] ? toLimit(rows[0]) : null;
  }

  return {
    async list(taxYear) {
      if (taxYear !== undefined) {
        checkYear(taxYear);
        const rows = await db.select<Row>(
          `SELECT ${COLUMNS} FROM contribution_limits WHERE tax_year = ? ORDER BY ${order}`,
          [taxYear],
        );
        return rows.map(toLimit);
      }
      const rows = await db.select<Row>(
        `SELECT ${COLUMNS} FROM contribution_limits ORDER BY tax_year, ${order}`,
      );
      return rows.map(toLimit);
    },

    async years() {
      const rows = await db.select<{ tax_year: number }>(
        "SELECT DISTINCT tax_year FROM contribution_limits ORDER BY tax_year",
      );
      return rows.map((r) => r.tax_year);
    },

    get,

    async set(taxYear, kind, amountCents) {
      checkYear(taxYear);
      checkKind(kind);
      if (!Number.isSafeInteger(amountCents) || amountCents < 0) {
        throw new ValidationError("The limit must be a whole number of cents, zero or more.");
      }
      await db.execute(
        `INSERT INTO contribution_limits (tax_year, limit_kind, amount_cents, source_url, edited)
         VALUES (?, ?, ?, NULL, 1)
         ON CONFLICT (tax_year, limit_kind)
         DO UPDATE SET amount_cents = excluded.amount_cents, edited = 1`,
        [taxYear, kind, amountCents],
      );
      const row = await get(taxYear, kind);
      if (row === null) throw new ValidationError("The limit could not be read back.");
      return row;
    },

    async remove(taxYear, kind) {
      checkYear(taxYear);
      checkKind(kind);
      const r = await db.execute(
        "DELETE FROM contribution_limits WHERE tax_year = ? AND limit_kind = ?",
        [taxYear, kind],
      );
      return r.rowsAffected > 0;
    },

    async copyYear(fromYear, toYear) {
      checkYear(fromYear);
      checkYear(toYear);
      return db.transaction(async (tx) => {
        const src = await tx.select<{ n: number }>(
          "SELECT COUNT(*) AS n FROM contribution_limits WHERE tax_year = ?",
          [fromYear],
        );
        if ((src[0]?.n ?? 0) === 0) {
          throw new ValidationError(`There are no limits for ${fromYear} to copy.`);
        }
        const dst = await tx.select<{ n: number }>(
          "SELECT COUNT(*) AS n FROM contribution_limits WHERE tax_year = ?",
          [toYear],
        );
        if ((dst[0]?.n ?? 0) > 0) {
          throw new ValidationError(`${toYear} already has limits.`);
        }
        const r = await tx.execute(
          `INSERT INTO contribution_limits (tax_year, limit_kind, amount_cents, source_url, edited)
           SELECT ?, limit_kind, amount_cents, NULL, 1 FROM contribution_limits WHERE tax_year = ?`,
          [toYear, fromYear],
        );
        return r.rowsAffected;
      });
    },
  };
}
