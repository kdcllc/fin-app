/** Commodities repository: securities and metal products a book can hold (migration 0034). */
import type { Database, SqlValue } from "../db";
import { ValidationError } from "../errors";
import { moduleTablesPresent } from "../module-schema";
import {
  COMMODITY_KINDS,
  QUANTITY_SCALES,
  QUOTE_SOURCES,
  type Commodity,
  type QuoteSource,
  type CommodityPatch,
  type NewCommodity,
} from "../commodity-types";

export interface CommoditiesRepo {
  /** Commodities ordered by name, then id; archived ones only when asked. */
  list(opts?: { includeArchived?: boolean }): Promise<Commodity[]>;
  /** One commodity, or `null` when there is no such id. */
  get(id: number): Promise<Commodity | null>;
  /** Insert a commodity and return the stored row. */
  create(input: NewCommodity): Promise<Commodity>;
  /**
   * Update only the keys present in `patch`; returns the stored row. A change of
   * `quantity_scale`, `price_scale` or `kind` is refused (ValidationError) once a price, a
   * lot or a holding account references the commodity, because stored integers would be
   * read at the wrong scale.
   */
  update(id: number, patch: CommodityPatch): Promise<Commodity>;
  /** Mark a commodity archived (kept for history, hidden from pickers). */
  archive(id: number): Promise<void>;
}

const COLUMNS = `id, kind, symbol, name, exchange, cusip, quantity_scale, price_scale,
  quote_source, quote_symbol, collectible, archived, created_at`;

/** Quote sources that fetch a live price (never allowed on a metal product, follow-up F10). */
const LIVE_QUOTE_SOURCES: readonly QuoteSource[] = ["tiingo", "yahoo", "cnbc", "goldprice"];

function trimOrNull(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const t = value.trim();
  return t === "" ? null : t;
}

function validate(patch: CommodityPatch): void {
  if (patch.kind !== undefined && !COMMODITY_KINDS.includes(patch.kind)) {
    throw new ValidationError(`Unknown commodity kind: ${String(patch.kind)}`);
  }
  if (patch.name !== undefined && patch.name.trim() === "") {
    throw new ValidationError("A commodity needs a name.");
  }
  if (patch.quantity_scale !== undefined && !QUANTITY_SCALES.includes(patch.quantity_scale)) {
    throw new ValidationError("Quantity scale must be a power of ten from 1 to 10^12.");
  }
  if (
    patch.price_scale !== undefined &&
    (!Number.isSafeInteger(patch.price_scale) || patch.price_scale <= 0)
  ) {
    throw new ValidationError("Price scale must be a positive whole number.");
  }
  if (patch.quote_source !== undefined && !QUOTE_SOURCES.includes(patch.quote_source)) {
    throw new ValidationError(`Unknown quote source: ${String(patch.quote_source)}`);
  }
}

export function createCommoditiesRepo(db: Database): CommoditiesRepo {
  async function get(id: number): Promise<Commodity | null> {
    const rows = await db.select<Commodity>(`SELECT ${COLUMNS} FROM commodities WHERE id = ?`, [
      id,
    ]);
    return rows[0] ?? null;
  }

  async function mustGet(id: number): Promise<Commodity> {
    const row = await get(id);
    if (row === null) throw new ValidationError("This commodity no longer exists.");
    return row;
  }

  return {
    async list(opts) {
      const where = opts?.includeArchived === true ? "" : "WHERE archived = 0";
      return db.select<Commodity>(`SELECT ${COLUMNS} FROM commodities ${where} ORDER BY name, id`);
    },

    get,

    async create(input) {
      validate(input);
      const columns: string[] = ["kind", "name"];
      const params: SqlValue[] = [input.kind, input.name.trim()];
      const optional: [string, SqlValue | undefined][] = [
        ["symbol", input.symbol === undefined ? undefined : trimOrNull(input.symbol)],
        ["exchange", input.exchange === undefined ? undefined : trimOrNull(input.exchange)],
        ["cusip", input.cusip === undefined ? undefined : trimOrNull(input.cusip)],
        ["quantity_scale", input.quantity_scale],
        ["price_scale", input.price_scale],
        ["quote_source", input.quote_source],
        [
          "quote_symbol",
          input.quote_symbol === undefined ? undefined : trimOrNull(input.quote_symbol),
        ],
        ["collectible", input.collectible === undefined ? undefined : input.collectible ? 1 : 0],
      ];
      for (const [column, value] of optional) {
        if (value === undefined) continue;
        columns.push(column);
        params.push(value);
      }
      const r = await db.execute(
        `INSERT INTO commodities (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
        params,
      );
      return mustGet(r.lastInsertId);
    },

    async update(id, patch) {
      validate(patch);
      const current = await mustGet(id);
      const hasInvestments = await moduleTablesPresent(db, "investments");
      if (
        hasInvestments &&
        patch.quote_source !== undefined &&
        LIVE_QUOTE_SOURCES.includes(patch.quote_source)
      ) {
        const product = await db.select<{ one: number }>(
          "SELECT 1 AS one FROM metal_products WHERE commodity_id = ?",
          [id],
        );
        if (product.length > 0) {
          throw new ValidationError(
            "A metal product is valued from spot or your own price; it cannot use a live price source.",
          );
        }
      }
      const changesScaleOrKind =
        (patch.quantity_scale !== undefined && patch.quantity_scale !== current.quantity_scale) ||
        (patch.price_scale !== undefined && patch.price_scale !== current.price_scale) ||
        (patch.kind !== undefined && patch.kind !== current.kind);
      if (changesScaleOrKind) {
        const used = await db.select<{ used: number }>(
          `SELECT (EXISTS (SELECT 1 FROM prices WHERE commodity_id = ?)
                ${hasInvestments ? "OR EXISTS (SELECT 1 FROM lots WHERE commodity_id = ?)" : ""}
                OR EXISTS (SELECT 1 FROM accounts WHERE commodity_id = ?)) AS used`,
          hasInvestments ? [id, id, id] : [id, id],
        );
        if ((used[0]?.used ?? 0) !== 0) {
          throw new ValidationError(
            "The kind, quantity scale and price scale cannot change once prices, lots or holding accounts use this commodity.",
          );
        }
      }
      const sets: string[] = [];
      const params: SqlValue[] = [];
      const fields: [string, SqlValue | undefined][] = [
        ["kind", patch.kind],
        ["name", patch.name === undefined ? undefined : patch.name.trim()],
        ["symbol", patch.symbol === undefined ? undefined : trimOrNull(patch.symbol)],
        ["exchange", patch.exchange === undefined ? undefined : trimOrNull(patch.exchange)],
        ["cusip", patch.cusip === undefined ? undefined : trimOrNull(patch.cusip)],
        ["quantity_scale", patch.quantity_scale],
        ["price_scale", patch.price_scale],
        ["quote_source", patch.quote_source],
        [
          "quote_symbol",
          patch.quote_symbol === undefined ? undefined : trimOrNull(patch.quote_symbol),
        ],
        ["collectible", patch.collectible === undefined ? undefined : patch.collectible ? 1 : 0],
      ];
      for (const [column, value] of fields) {
        if (value === undefined) continue;
        sets.push(`${column} = ?`);
        params.push(value);
      }
      if (sets.length > 0) {
        params.push(id);
        await db.execute(`UPDATE commodities SET ${sets.join(", ")} WHERE id = ?`, params);
      }
      return mustGet(id);
    },

    async archive(id) {
      await mustGet(id);
      await db.execute("UPDATE commodities SET archived = 1 WHERE id = ?", [id]);
    },
  };
}
