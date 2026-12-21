/** Tax lots and lot assignments (migration 0034): cost basis per purchase and what closed it. */
import type { Database } from "../db";
import { ValidationError } from "../errors";
import type { Lot, LotAssignment, NewLot, NewLotAssignment } from "../investment-types";

export interface LotsRepo {
  /** Insert a lot and return the stored row. */
  create(input: NewLot): Promise<Lot>;
  /** One lot, or `null` when there is no such id. */
  get(id: number): Promise<Lot | null>;
  /**
   * Lots of the account that still hold units (quantity minus assigned quantity > 0),
   * oldest open date first. `quantity` is the lot's original quantity.
   */
  listOpenByAccount(accountId: number): Promise<Lot[]>;
  /** Close part (or all) of a lot against a sale split; returns the stored assignment. */
  assign(input: NewLotAssignment): Promise<LotAssignment>;
  /** Assignments of one lot, oldest first. */
  listAssignmentsByLot(lotId: number): Promise<LotAssignment[]>;
}

const LOT_COLUMNS = "id, account_id, commodity_id, open_split_id, open_date, quantity, cost_cents";
const ASSIGNMENT_COLUMNS = "id, lot_id, close_split_id, quantity, cost_cents, proceeds_cents, term";

function requireInt(value: number, name: string, min: number): void {
  if (!Number.isSafeInteger(value) || value < min) {
    throw new ValidationError(`${name} must be a whole number of at least ${min}.`);
  }
}

export function createLotsRepo(db: Database): LotsRepo {
  async function get(id: number): Promise<Lot | null> {
    const rows = await db.select<Lot>(`SELECT ${LOT_COLUMNS} FROM lots WHERE id = ?`, [id]);
    return rows[0] ?? null;
  }

  return {
    async create(input) {
      requireInt(input.quantity, "Lot quantity", 1);
      requireInt(input.cost_cents, "Lot cost", 0);
      const r = await db.execute(
        `INSERT INTO lots (account_id, commodity_id, open_split_id, open_date, quantity, cost_cents)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          input.account_id,
          input.commodity_id,
          input.open_split_id,
          input.open_date,
          input.quantity,
          input.cost_cents,
        ],
      );
      const row = await get(r.lastInsertId);
      if (row === null) throw new ValidationError("The lot could not be read back.");
      return row;
    },

    get,

    async listOpenByAccount(accountId) {
      return db.select<Lot>(
        `SELECT l.id, l.account_id, l.commodity_id, l.open_split_id, l.open_date,
                l.quantity, l.cost_cents
         FROM lots l
         LEFT JOIN (
           SELECT lot_id, SUM(quantity) AS closed FROM lot_assignments GROUP BY lot_id
         ) a ON a.lot_id = l.id
         WHERE l.account_id = ? AND l.quantity - COALESCE(a.closed, 0) > 0
         ORDER BY l.open_date, l.id`,
        [accountId],
      );
    },

    async assign(input) {
      requireInt(input.quantity, "Assigned quantity", 1);
      requireInt(input.cost_cents, "Assigned cost", 0);
      if (!Number.isSafeInteger(input.proceeds_cents)) {
        throw new ValidationError("Proceeds must be a whole number of cents.");
      }
      if (input.term !== "short" && input.term !== "long") {
        throw new ValidationError(`Unknown holding term: ${String(input.term)}`);
      }
      const lot = await get(input.lot_id);
      if (lot === null) throw new ValidationError("This lot no longer exists.");
      const closed = await db.select<{ closed: number }>(
        "SELECT COALESCE(SUM(quantity), 0) AS closed FROM lot_assignments WHERE lot_id = ?",
        [input.lot_id],
      );
      if ((closed[0]?.closed ?? 0) + input.quantity > lot.quantity) {
        throw new ValidationError("A lot cannot close more units than it holds.");
      }
      const r = await db.execute(
        `INSERT INTO lot_assignments
           (lot_id, close_split_id, quantity, cost_cents, proceeds_cents, term)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          input.lot_id,
          input.close_split_id,
          input.quantity,
          input.cost_cents,
          input.proceeds_cents,
          input.term,
        ],
      );
      const rows = await db.select<LotAssignment>(
        `SELECT ${ASSIGNMENT_COLUMNS} FROM lot_assignments WHERE id = ?`,
        [r.lastInsertId],
      );
      return rows[0];
    },

    async listAssignmentsByLot(lotId) {
      return db.select<LotAssignment>(
        `SELECT ${ASSIGNMENT_COLUMNS} FROM lot_assignments WHERE lot_id = ? ORDER BY id`,
        [lotId],
      );
    },
  };
}
