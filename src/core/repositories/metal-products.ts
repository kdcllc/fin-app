/** Metal product details (`metal_products`, migration 0038): one row per metal commodity. */
import type { Database, SqlValue } from "../db";
import { ForeignKeyViolationError, ValidationError } from "../errors";
import {
  METALS,
  METAL_FORMS,
  METAL_VALUE_BY,
  WEIGHT_UNITS,
  metalOfSpotSymbol,
  type MetalProduct,
  type MetalProductInput,
} from "../metal-types";

export interface MetalProductsRepo {
  get(commodityId: number): Promise<MetalProduct | null>;
  /** Every product, ordered by commodity id. */
  list(): Promise<MetalProduct[]>;
  /** Insert or replace the product's details after validating them. */
  set(commodityId: number, input: MetalProductInput): Promise<MetalProduct>;
}

const COLUMNS =
  "commodity_id, metal, form, fineness_ppm, weight_unit, fine_weight, gross_weight, value_by, series, mint, country, year";

function text(value: string | null | undefined, label: string): string | null {
  if (value === undefined || value === null) return null;
  const t = value.trim();
  if (t === "") return null;
  if ([...t].length > 100) {
    throw new ValidationError(`${label} can be at most 100 characters.`);
  }
  return t;
}

export function createMetalProductsRepo(db: Database): MetalProductsRepo {
  async function getWith(d: Database, commodityId: number): Promise<MetalProduct | null> {
    const rows = await d.select<MetalProduct>(
      `SELECT ${COLUMNS} FROM metal_products WHERE commodity_id = ?`,
      [commodityId],
    );
    return rows[0] ?? null;
  }

  return {
    get: (commodityId) => getWith(db, commodityId),

    list() {
      return db.select<MetalProduct>(`SELECT ${COLUMNS} FROM metal_products ORDER BY commodity_id`);
    },

    async set(commodityId, input) {
      if (!METALS.includes(input.metal)) {
        throw new ValidationError(`Unknown metal: ${String(input.metal)}`);
      }
      if (!METAL_FORMS.includes(input.form)) {
        throw new ValidationError(`Unknown metal form: ${String(input.form)}`);
      }
      if (!WEIGHT_UNITS.includes(input.weight_unit)) {
        throw new ValidationError(`Unknown weight unit: ${String(input.weight_unit)}`);
      }
      const valueBy = input.value_by ?? "melt";
      if (!METAL_VALUE_BY.includes(valueBy)) {
        throw new ValidationError(`Unknown value-by choice: ${String(valueBy)}`);
      }
      if (
        !Number.isSafeInteger(input.fineness_ppm) ||
        input.fineness_ppm < 1 ||
        input.fineness_ppm > 1_000_000
      ) {
        throw new ValidationError("Fineness must be between 1 and 1,000,000 parts per million.");
      }
      if (!Number.isSafeInteger(input.fine_weight) || input.fine_weight <= 0) {
        throw new ValidationError("Fine weight must be a positive whole number.");
      }
      const gross = input.gross_weight ?? null;
      if (gross !== null && !Number.isSafeInteger(gross)) {
        throw new ValidationError("Gross weight must be a whole number.");
      }
      if (gross !== null && gross < input.fine_weight) {
        throw new ValidationError("Gross weight cannot be less than the fine weight.");
      }
      const series = text(input.series, "Series");
      const mint = text(input.mint, "Mint");
      const country = text(input.country, "Country");
      const year = input.year ?? null;
      if (year !== null && (!Number.isInteger(year) || year < 1000 || year > 9999)) {
        throw new ValidationError("Year must be a whole number from 1000 to 9999.");
      }

      return db.transaction(async (tx) => {
        const commodities = await tx.select<{
          kind: string;
          symbol: string | null;
          quote_source: string;
        }>("SELECT kind, symbol, quote_source FROM commodities WHERE id = ?", [commodityId]);
        const commodity = commodities[0];
        if (commodity === undefined) {
          throw new ForeignKeyViolationError("This commodity no longer exists.");
        }
        if (commodity.kind !== "metal") {
          throw new ValidationError("A metal product must be a commodity of kind Metal.");
        }
        if (metalOfSpotSymbol(commodity.symbol) !== null) {
          throw new ValidationError(
            "A metal product cannot use a spot symbol (XAU, XAG, XPT or XPD).",
          );
        }
        if (commodity.quote_source !== "none") {
          throw new ValidationError(
            "A metal product is valued from spot; its quote source must be None.",
          );
        }
        const params: SqlValue[] = [
          commodityId,
          input.metal,
          input.form,
          input.fineness_ppm,
          input.weight_unit,
          input.fine_weight,
          gross,
          valueBy,
          series,
          mint,
          country,
          year,
        ];
        await tx.execute(
          `INSERT INTO metal_products (${COLUMNS})
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(commodity_id) DO UPDATE SET
             metal = excluded.metal,
             form = excluded.form,
             fineness_ppm = excluded.fineness_ppm,
             weight_unit = excluded.weight_unit,
             fine_weight = excluded.fine_weight,
             gross_weight = excluded.gross_weight,
             value_by = excluded.value_by,
             series = excluded.series,
             mint = excluded.mint,
             country = excluded.country,
             year = excluded.year`,
          params,
        );
        const row = await getWith(tx, commodityId);
        if (row === null) throw new ValidationError("This commodity no longer exists.");
        return row;
      });
    },
  };
}
