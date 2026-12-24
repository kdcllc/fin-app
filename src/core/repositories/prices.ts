/** Prices repository: one integer price per commodity, day and source (migration 0034). */
import type { Database } from "../db";
import { ValidationError } from "../errors";
import { PRICE_SOURCES, type NewPrice, type Price } from "../investment-types";

export interface PricesRepo {
  /**
   * Insert a price, or replace the price (and fetched_at) already stored for the same
   * commodity, date and source. Returns the stored row.
   */
  upsert(input: NewPrice): Promise<Price>;
  /**
   * The newest price on or before `asOf` (`YYYY-MM-DD`). On the same date a `manual`
   * price wins over every other source; among the rest the row with the highest id (the
   * one first inserted last) wins. An upsert that replaces a price keeps its row id, so
   * re-fetching a price does not move it ahead of a newer row.
   */
  latest(commodityId: number, asOf: string): Promise<Price | null>;
  /** Every price of a commodity, oldest date first. */
  listByCommodity(commodityId: number): Promise<Price[]>;
}

const COLUMNS = "id, commodity_id, date, price, source, fetched_at, dealer";
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function createPricesRepo(db: Database): PricesRepo {
  return {
    async upsert(input) {
      if (!ISO_DATE_RE.test(input.date)) {
        throw new ValidationError("A price date must be YYYY-MM-DD.");
      }
      if (!Number.isSafeInteger(input.price) || input.price < 0) {
        throw new ValidationError("A price must be a whole number of at least zero.");
      }
      if (!PRICE_SOURCES.includes(input.source)) {
        throw new ValidationError(`Unknown price source: ${String(input.source)}`);
      }
      const dealerText = input.dealer?.trim() ?? "";
      const dealer = dealerText === "" ? null : dealerText;
      if (dealer !== null && input.source !== "manual") {
        throw new ValidationError("Only a price you type can name a dealer.");
      }
      if (dealer !== null && [...dealer].length > 60) {
        throw new ValidationError("A dealer name can be at most 60 characters.");
      }
      await db.execute(
        `INSERT INTO prices (commodity_id, date, price, source, fetched_at, dealer)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(commodity_id, date, source) DO UPDATE SET
           price = excluded.price,
           fetched_at = excluded.fetched_at,
           dealer = excluded.dealer`,
        [
          input.commodity_id,
          input.date,
          input.price,
          input.source,
          input.fetched_at ?? null,
          dealer,
        ],
      );
      const rows = await db.select<Price>(
        `SELECT ${COLUMNS} FROM prices WHERE commodity_id = ? AND date = ? AND source = ?`,
        [input.commodity_id, input.date, input.source],
      );
      return rows[0];
    },

    async latest(commodityId, asOf) {
      const rows = await db.select<Price>(
        `SELECT ${COLUMNS} FROM prices
         WHERE commodity_id = ? AND date <= ?
         ORDER BY date DESC, CASE WHEN source = 'manual' THEN 0 ELSE 1 END, id DESC
         LIMIT 1`,
        [commodityId, asOf],
      );
      return rows[0] ?? null;
    },

    async listByCommodity(commodityId) {
      return db.select<Price>(
        `SELECT ${COLUMNS} FROM prices WHERE commodity_id = ? ORDER BY date, id`,
        [commodityId],
      );
    },
  };
}
