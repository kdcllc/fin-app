/**
 * Read-only queries behind `searchTransactions`. Constant query count per call:
 * at most one accounts query (for account/category paths) and one candidate
 * query. Date and account filters run in SQL; each candidate's row split,
 * counterpart label and haystack (split memos, account ids, absolute amounts)
 * come from correlated subqueries with `group_concat`, never per-row loops.
 * Text, amount, status and min/max matching run in `transaction-search.ts`.
 */
import type { Database, SqlValue } from "../db";

/** Separator for grouped split memos: ASCII unit separator, never typed in a memo. */
export const SEARCH_MEMO_SEPARATOR = "\u001f";

export interface SearchAccountRow {
  id: number;
  name: string;
  parent_id: number | null;
}

/** One transaction that passed the SQL filters, with its row split and haystack. */
export interface SearchCandidateRow {
  transaction_id: number;
  date: string;
  payee_id: number | null;
  payee_name: string | null;
  memo: string | null;
  check_number: string | null;
  /** Null only when the transaction has no splits. */
  account_id: number | null;
  account_name: string | null;
  amount_cents: number | null;
  reconcile_state: "n" | "c" | "y" | null;
  other_count: number;
  other_name: string | null;
  /** Split memos joined by `SEARCH_MEMO_SEPARATOR`; null when there are no splits. */
  split_memos: string | null;
  /** Comma-joined account ids of every split; null when there are no splits. */
  split_account_ids: string | null;
  /** Comma-joined absolute split amounts in cents; null when there are no splits. */
  split_abs_amounts: string | null;
}

export interface TransactionSearchRepo {
  listAccounts(): Promise<SearchAccountRow[]>;
  /** Candidates newest first (date DESC, id DESC). */
  listCandidates(filters: {
    from?: string;
    to?: string;
    accountId?: number;
  }): Promise<SearchCandidateRow[]>;
}

// Row split without an account filter: first ASSET/LIABILITY/EQUITY split, else
// the first split, else NULL (a transaction with no splits still shows).
const FUNDING_SPLIT = `COALESCE(
    (SELECT fs.id FROM splits fs JOIN accounts fa ON fa.id = fs.account_id
       WHERE fs.transaction_id = t.id AND fa.type IN ('ASSET', 'LIABILITY', 'EQUITY')
       ORDER BY fs.id LIMIT 1),
    (SELECT MIN(f2.id) FROM splits f2 WHERE f2.transaction_id = t.id))`;

// Row split with an account filter (`?` = account id): first split on that account.
const ACCOUNT_SPLIT =
  "(SELECT MIN(f3.id) FROM splits f3 WHERE f3.transaction_id = t.id AND f3.account_id = ?)";

export function createTransactionSearchRepo(db: Database): TransactionSearchRepo {
  return {
    listAccounts() {
      return db.select<SearchAccountRow>(
        "SELECT id, name, parent_id FROM accounts ORDER BY id",
        [],
      );
    },

    listCandidates(filters) {
      // Parameters in placeholder order: row-split account (select list), then WHERE.
      const where: string[] = [];
      const params: SqlValue[] = [];
      const whereParams: SqlValue[] = [];
      let rowSplit = FUNDING_SPLIT;
      if (filters.accountId !== undefined) {
        rowSplit = ACCOUNT_SPLIT;
        params.push(filters.accountId);
        where.push(
          "EXISTS (SELECT 1 FROM splits x WHERE x.transaction_id = t.id AND x.account_id = ?)",
        );
        whereParams.push(filters.accountId);
      }
      if (filters.from !== undefined) {
        where.push("t.date >= ?");
        whereParams.push(filters.from);
      }
      if (filters.to !== undefined) {
        where.push("t.date <= ?");
        whereParams.push(filters.to);
      }
      const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
      return db.select<SearchCandidateRow>(
        `WITH base(transaction_id, split_id) AS (
           SELECT t.id, ${rowSplit} FROM transactions t ${whereSql}
         )
         SELECT t.id AS transaction_id, t.date AS date,
                t.payee_id AS payee_id, p.name AS payee_name,
                t.memo AS memo, t.check_number AS check_number,
                a.id AS account_id, a.name AS account_name,
                s.amount_cents AS amount_cents, s.reconcile_state AS reconcile_state,
                (SELECT COUNT(*) FROM splits o
                   WHERE o.transaction_id = t.id AND o.id <> b.split_id) AS other_count,
                (SELECT oa.name FROM splits o JOIN accounts oa ON oa.id = o.account_id
                   WHERE o.transaction_id = t.id AND o.id <> b.split_id
                   ORDER BY o.id LIMIT 1) AS other_name,
                (SELECT group_concat(COALESCE(m.memo, ''), char(31)) FROM splits m
                   WHERE m.transaction_id = t.id) AS split_memos,
                (SELECT group_concat(m.account_id) FROM splits m
                   WHERE m.transaction_id = t.id) AS split_account_ids,
                (SELECT group_concat(abs(m.amount_cents)) FROM splits m
                   WHERE m.transaction_id = t.id) AS split_abs_amounts
         FROM base b
         JOIN transactions t ON t.id = b.transaction_id
         LEFT JOIN splits s ON s.id = b.split_id
         LEFT JOIN accounts a ON a.id = s.account_id
         LEFT JOIN payees p ON p.id = t.payee_id
         ORDER BY t.date DESC, t.id DESC`,
        [...params, ...whereParams],
      );
    },
  };
}
