/** Time log repository. All SQL for `time_entries` lives here. */
import type { BatchStatement, Database, SqlValue } from "../../db";
import type { TimeEntry, TimeEntryFilter, TimeEntryWithNames } from "../business-types";

export interface NewTimeEntryRow {
  business_id: number;
  customer_id: number;
  work_date: string;
  hours_milli: number;
  description: string;
  rate_cents: number | null;
}

export interface TimeEntryUpdate {
  customer_id: number;
  work_date: string;
  hours_milli: number;
  description: string;
  rate_cents: number | null;
}

/** An unbilled entry with its customer's name and default rate. */
export interface UnbilledTimeRow extends TimeEntry {
  customer_name: string;
  customer_default_rate_cents: number | null;
}

const UNBILLED_SELECT = `
  SELECT t.*, c.name AS customer_name, c.default_rate_cents AS customer_default_rate_cents
    FROM time_entries t JOIN customers c ON c.id = t.customer_id
   WHERE t.invoice_id IS NULL`;

export interface TimeLogRepo {
  insert(row: NewTimeEntryRow): Promise<number>;
  get(id: number): Promise<TimeEntry | null>;
  update(id: number, fields: TimeEntryUpdate): Promise<void>;
  delete(id: number): Promise<void>;
  /** Ordered by work date then id, with customer name and linked invoice number/status. */
  list(filter: TimeEntryFilter): Promise<TimeEntryWithNames[]>;
  /** Unbilled entries of one customer (work date <= `through` when given), by date then id. */
  listUnbilledForCustomer(customerId: number, through?: string): Promise<UnbilledTimeRow[]>;
  /** Unbilled entries of a business, by customer name, date, id. */
  listUnbilledForBusiness(businessId: number): Promise<UnbilledTimeRow[]>;
  /** Links the entries to the invoice (one atomic batch). */
  markEntriesBilled(entryIds: number[], invoiceId: number): Promise<void>;
}

export function createTimeLogRepo(db: Database): TimeLogRepo {
  return {
    async insert(row) {
      const result = await db.execute(
        `INSERT INTO time_entries
           (business_id, customer_id, work_date, hours_milli, description, rate_cents)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          row.business_id,
          row.customer_id,
          row.work_date,
          row.hours_milli,
          row.description,
          row.rate_cents,
        ],
      );
      return result.lastInsertId;
    },

    async get(id) {
      const rows = await db.select<TimeEntry>("SELECT * FROM time_entries WHERE id = ?", [id]);
      return rows[0] ?? null;
    },

    async update(id, fields) {
      await db.execute(
        `UPDATE time_entries
            SET customer_id = ?, work_date = ?, hours_milli = ?, description = ?, rate_cents = ?
          WHERE id = ?`,
        [
          fields.customer_id,
          fields.work_date,
          fields.hours_milli,
          fields.description,
          fields.rate_cents,
          id,
        ],
      );
    },

    async delete(id) {
      await db.execute("DELETE FROM time_entries WHERE id = ?", [id]);
    },

    async list(filter) {
      const where = ["t.business_id = ?"];
      const params: SqlValue[] = [filter.business_id];
      if (filter.customer_id !== undefined) {
        where.push("t.customer_id = ?");
        params.push(filter.customer_id);
      }
      if (filter.billed === false) where.push("t.invoice_id IS NULL");
      if (filter.billed === true) where.push("t.invoice_id IS NOT NULL");
      if (filter.from) {
        where.push("t.work_date >= ?");
        params.push(filter.from);
      }
      if (filter.to) {
        where.push("t.work_date <= ?");
        params.push(filter.to);
      }
      return db.select<TimeEntryWithNames>(
        `SELECT t.*, c.name AS customer_name, i.number AS invoice_number,
                i.status AS invoice_status
           FROM time_entries t
           JOIN customers c ON c.id = t.customer_id
           LEFT JOIN invoices i ON i.id = t.invoice_id
          WHERE ${where.join(" AND ")}
          ORDER BY t.work_date, t.id`,
        params,
      );
    },

    listUnbilledForCustomer(customerId, through) {
      const params: SqlValue[] = [customerId];
      let extra = "";
      if (through !== undefined) {
        extra = " AND t.work_date <= ?";
        params.push(through);
      }
      return db.select<UnbilledTimeRow>(
        `${UNBILLED_SELECT} AND t.customer_id = ?${extra} ORDER BY t.work_date, t.id`,
        params,
      );
    },

    listUnbilledForBusiness(businessId) {
      return db.select<UnbilledTimeRow>(
        `${UNBILLED_SELECT} AND t.business_id = ? ORDER BY c.name, t.customer_id, t.work_date, t.id`,
        [businessId],
      );
    },

    async markEntriesBilled(entryIds, invoiceId) {
      if (entryIds.length === 0) return;
      const statements: BatchStatement[] = entryIds.map((id) => ({
        sql: "UPDATE time_entries SET invoice_id = ? WHERE id = ?",
        params: [invoiceId, id],
      }));
      await db.batch(statements);
    },
  };
}
