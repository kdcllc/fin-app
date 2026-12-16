/**
 * Read-only queries behind `listEntityTransactions`. Constant query count per call:
 * one aggregate (count + sum over all matching rows) and one page query; counterpart
 * names come from correlated subqueries, never per-row loops. Category/account refs
 * also run one type lookup so a ref of the wrong kind is rejected.
 */
import type { Database, SqlValue } from "../db";
import { ValidationError } from "../errors";
import type { EntityRef, EntityTransactionRow, EntityTransactions } from "../entity-transactions";

export interface EntityTransactionsRepo {
  query(
    ref: EntityRef,
    options: { from?: string; to?: string; limit: number },
  ): Promise<EntityTransactions>;
}

/**
 * Selects (transaction_id, split_id) pairs that represent the entity (`?` = entity id).
 * category and account share SQL; the kinds differ by the account-type check below.
 */
const ACCOUNT_SPLITS =
  "SELECT s.transaction_id AS transaction_id, s.id AS split_id FROM splits s WHERE s.account_id = ?";
const CATEGORY_TYPES: readonly string[] = ["INCOME", "EXPENSE"];

const BASE_SPLITS: Record<EntityRef["kind"], string> = {
  account: ACCOUNT_SPLITS,
  category: ACCOUNT_SPLITS,
  // One funding split per payee transaction: first ASSET/LIABILITY/EQUITY split,
  // else the first split, else NULL (a transaction with no splits still shows).
  payee: `SELECT pt.id AS transaction_id, COALESCE(
      (SELECT fs.id FROM splits fs JOIN accounts fa ON fa.id = fs.account_id
         WHERE fs.transaction_id = pt.id AND fa.type IN ('ASSET', 'LIABILITY', 'EQUITY')
         ORDER BY fs.id LIMIT 1),
      (SELECT MIN(f2.id) FROM splits f2 WHERE f2.transaction_id = pt.id)
    ) AS split_id
    FROM transactions pt WHERE pt.payee_id = ?`,
};

interface PageRow {
  transaction_id: number;
  split_id: number | null;
  date: string;
  account_id: number | null;
  account_name: string | null;
  payee_id: number | null;
  payee_name: string | null;
  other_count: number;
  other_name: string | null;
  memo: string | null;
  check_number: string | null;
  amount_cents: number;
}

export function createEntityTransactionsRepo(db: Database): EntityTransactionsRepo {
  return {
    async query(ref, options) {
      if (ref.kind !== "payee") {
        const [account] = await db.select<{ type: string }>(
          "SELECT type FROM accounts WHERE id = ?",
          [ref.id],
        );
        if (account !== undefined) {
          const isCategory = CATEGORY_TYPES.includes(account.type);
          if (ref.kind === "category" && !isCategory) {
            throw new ValidationError(`Account ${ref.id} is not a category`);
          }
          if (ref.kind === "account" && isCategory) {
            throw new ValidationError(`Account ${ref.id} is a category, not an account`);
          }
        }
      }
      const dateWhere: string[] = [];
      const dateParams: SqlValue[] = [];
      if (options.from !== undefined) {
        dateWhere.push("t.date >= ?");
        dateParams.push(options.from);
      }
      if (options.to !== undefined) {
        dateWhere.push("t.date <= ?");
        dateParams.push(options.to);
      }
      const where = dateWhere.length > 0 ? `WHERE ${dateWhere.join(" AND ")}` : "";
      const withSql = `WITH base(transaction_id, split_id) AS (${BASE_SPLITS[ref.kind]})`;
      const from = `FROM base b
        JOIN transactions t ON t.id = b.transaction_id
        LEFT JOIN splits s ON s.id = b.split_id
        LEFT JOIN accounts a ON a.id = s.account_id
        LEFT JOIN payees p ON p.id = t.payee_id`;
      const params: SqlValue[] = [ref.id, ...dateParams];

      const [agg] = await db.select<{ n: number; total: number }>(
        `${withSql} SELECT COUNT(*) AS n, COALESCE(SUM(COALESCE(s.amount_cents, 0)), 0) AS total ${from} ${where}`,
        params,
      );
      const count = agg?.n ?? 0;
      const total = agg?.total ?? 0;
      if (count === 0) return { rows: [], total_cents: 0, count: 0, truncated: false };

      const page = await db.select<PageRow>(
        `${withSql}
         SELECT t.id AS transaction_id, s.id AS split_id, t.date AS date,
                a.id AS account_id, a.name AS account_name,
                t.payee_id AS payee_id, p.name AS payee_name,
                (SELECT COUNT(*) FROM splits o
                   WHERE o.transaction_id = t.id AND o.id <> s.id) AS other_count,
                (SELECT oa.name FROM splits o JOIN accounts oa ON oa.id = o.account_id
                   WHERE o.transaction_id = t.id AND o.id <> s.id
                   ORDER BY o.id LIMIT 1) AS other_name,
                COALESCE(NULLIF(s.memo, ''), NULLIF(t.memo, '')) AS memo,
                t.check_number AS check_number,
                COALESCE(s.amount_cents, 0) AS amount_cents
         ${from} ${where}
         ORDER BY t.date DESC, t.id DESC, s.id DESC
         LIMIT ?`,
        [...params, options.limit],
      );
      const rows: EntityTransactionRow[] = page.map((row) => ({
        transaction_id: row.transaction_id,
        split_id: row.split_id,
        date: row.date,
        account_id: row.account_id,
        account_name: row.account_name ?? "",
        payee_id: row.payee_id,
        payee_name: row.payee_name,
        category_name: row.other_count > 1 ? `Split (${row.other_count})` : (row.other_name ?? ""),
        memo: row.memo ?? "",
        check_number: row.check_number,
        amount_cents: row.amount_cents,
      }));
      return { rows, total_cents: total, count, truncated: count > rows.length };
    },
  };
}
