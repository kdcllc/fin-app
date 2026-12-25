/** Metal product details (`metal_products`, migration 0038): one row per metal commodity. */
import type { Database, SqlValue } from "../../db";
import { ForeignKeyViolationError, ValidationError } from "../../errors";
import {
  METALS,
  METAL_FORMS,
  METAL_PREMIUM_KINDS,
  METAL_VALUE_BY,
  PREMIUM_PERCENT_MAX_BP,
  PREMIUM_PERCENT_MIN_BP,
  PREMIUM_PER_PIECE_LIMIT_CENTS,
  WEIGHT_UNITS,
  metalOfSpotSymbol,
  type MetalPremiumKind,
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
  "commodity_id, metal, form, fineness_ppm, weight_unit, fine_weight, gross_weight, value_by, series, mint, country, year, premium_kind, premium_amount, price_url";

/** Validate the premium pair; both null, or a known kind with an amount in its range. */
function premium(
  input: MetalProductInput,
  valueBy: string,
): { kind: MetalPremiumKind | null; amount: number | null } {
  const kind = input.premium_kind ?? null;
  const amount = input.premium_amount ?? null;
  if (kind === null && amount === null) {
    if (valueBy === "premium") {
      throw new ValidationError("Valuing by spot plus premium needs a premium.");
    }
    return { kind: null, amount: null };
  }
  if (kind === null || amount === null) {
    throw new ValidationError("A premium needs both its kind and its amount.");
  }
  if (!METAL_PREMIUM_KINDS.includes(kind)) {
    throw new ValidationError(`Unknown premium kind: ${String(kind)}`);
  }
  if (!Number.isSafeInteger(amount)) {
    throw new ValidationError("A premium must be a whole number.");
  }
  if (
    kind === "per_piece" &&
    (amount < -PREMIUM_PER_PIECE_LIMIT_CENTS || amount > PREMIUM_PER_PIECE_LIMIT_CENTS)
  ) {
    throw new ValidationError("A premium per piece can be at most $1,000,000 either way.");
  }
  if (kind === "percent" && (amount < PREMIUM_PERCENT_MIN_BP || amount > PREMIUM_PERCENT_MAX_BP)) {
    throw new ValidationError("A premium percent must be from -100% to 1000%.");
  }
  return { kind, amount };
}

/** An https link of at most 500 characters, or null for a blank one. */
function priceUrl(value: string | null | undefined): string | null {
  const t = value?.trim() ?? "";
  if (t === "") return null;
  let url: URL;
  try {
    url = new URL(t);
  } catch {
    throw new ValidationError("A dealer link must be a full https:// address.");
  }
  if (url.protocol !== "https:" || !t.toLowerCase().startsWith("https://")) {
    throw new ValidationError("A dealer link must start with https://.");
  }
  if (t.length > 500) throw new ValidationError("A dealer link can be at most 500 characters.");
  return t;
}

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
      const prem = premium(input, valueBy);
      const url = priceUrl(input.price_url);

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
          prem.kind,
          prem.amount,
          url,
        ];
        await tx.execute(
          `INSERT INTO metal_products (${COLUMNS})
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
             year = excluded.year,
             premium_kind = excluded.premium_kind,
             premium_amount = excluded.premium_amount,
             price_url = excluded.price_url`,
          params,
        );
        const row = await getWith(tx, commodityId);
        if (row === null) throw new ValidationError("This commodity no longer exists.");
        return row;
      });
    },
  };
}
