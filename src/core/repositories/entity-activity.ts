/**
 * Read-only queries behind `listEntityActivity`: one statement for payees, one
 * for categories; bound parameters only (a NULL bound means unbounded).
 */
import type { Database } from "../db";
import type { EntityActivity } from "../entity-activity";

export interface EntityActivityRepo {
  summarize(bounds: {
    from: string | null;
    to: string | null;
  }): Promise<{ payees: EntityActivity[]; categories: EntityActivity[] }>;
  years(): Promise<number[]>;
}

interface ActivityRow {
  id: number;
  tx_count: number;
  total_cents: number;
  last_date: string | null;
}

const DATE_WINDOW = "(? IS NULL OR t.date >= ?) AND (? IS NULL OR t.date <= ?)";

const PAYEE_SQL = `
  SELECT t.payee_id AS id,
         COUNT(DISTINCT t.id) AS tx_count,
         COALESCE(SUM(CASE WHEN a.type IN ('INCOME', 'EXPENSE') THEN s.amount_cents ELSE 0 END), 0) AS total_cents,
         MAX(t.date) AS last_date
  FROM transactions t
  LEFT JOIN splits s ON s.transaction_id = t.id
  LEFT JOIN accounts a ON a.id = s.account_id
  WHERE t.payee_id IS NOT NULL AND ${DATE_WINDOW}
  GROUP BY t.payee_id
  ORDER BY t.payee_id`;

const CATEGORY_SQL = `
  SELECT a.id AS id,
         COUNT(DISTINCT t.id) AS tx_count,
         COALESCE(SUM(s.amount_cents), 0) AS total_cents,
         MAX(t.date) AS last_date
  FROM splits s
  JOIN accounts a ON a.id = s.account_id AND a.type IN ('INCOME', 'EXPENSE')
  JOIN transactions t ON t.id = s.transaction_id
  WHERE ${DATE_WINDOW}
  GROUP BY a.id
  ORDER BY a.id`;

function toActivity(row: ActivityRow): EntityActivity {
  return {
    id: row.id,
    txCount: row.tx_count,
    totalCents: row.total_cents,
    lastDate: row.last_date,
  };
}

export function createEntityActivityRepo(db: Database): EntityActivityRepo {
  return {
    async summarize(bounds) {
      const params = [bounds.from, bounds.from, bounds.to, bounds.to];
      const payees = await db.select<ActivityRow>(PAYEE_SQL, params);
      const categories = await db.select<ActivityRow>(CATEGORY_SQL, params);
      return { payees: payees.map(toActivity), categories: categories.map(toActivity) };
    },
    async years() {
      const rows = await db.select<{ y: number }>(
        "SELECT DISTINCT CAST(substr(date, 1, 4) AS INTEGER) AS y FROM transactions ORDER BY y DESC",
      );
      return rows.map((r) => r.y);
    },
  };
}
