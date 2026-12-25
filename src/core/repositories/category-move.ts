/**
 * All SQL for moving splits between categories, merging categories (`category_merges`) and the
 * category purpose writes (business rule, business tax line, personal tax line). Reads return
 * plain rows; writes are statement builders that the caller runs in ONE `Repositories.batch`
 * (so a move, a merge or a starter-set write is atomic).
 */
import { moduleTablesPresent } from "../module-schema";
import type { BatchStatement, Database, SqlValue } from "../db";
import type { ReconcileState } from "../entities";

const CHUNK = 400;

/** One split joined to its account and transaction. */
export interface SplitMoveRow {
  split_id: number;
  transaction_id: number;
  account_id: number;
  account_type: "ASSET" | "LIABILITY" | "INCOME" | "EXPENSE" | "EQUITY";
  system_role: string | null;
  /** Debit-positive integer cents. */
  amount_cents: number;
  reconcile_state: ReconcileState;
  /** ISO date `YYYY-MM-DD`. */
  date: string;
  created_at: string;
  payee_id: number | null;
}

export interface CategoryMergeRow {
  source_id: number;
  target_id: number;
}

export interface PayeeDefaultRow {
  id: number;
  default_category_id: number | null;
  archived: boolean;
}

export interface BusinessTaxLineRow {
  business_id: number;
  account_id: number;
  line_key: string;
}

/** An account in a statement: a known id, or the account inserted just before in the same batch. */
export type AccountRef = number | "new";

export interface CategoryMoveRepo {
  /** The splits with these ids (unknown ids are absent), ordered by split id. */
  listSplitsById(splitIds: readonly number[]): Promise<SplitMoveRow[]>;
  /** Every split of these transactions (unknown transactions are absent), ordered by split id. */
  listSplitsByTransaction(transactionIds: readonly number[]): Promise<SplitMoveRow[]>;
  /** Every split posted to these accounts, ordered by split id. */
  listSplitsByAccount(accountIds: readonly number[]): Promise<SplitMoveRow[]>;
  /** Which of these transactions have a reconciled (`y`) split. */
  listReconciledTransactionIds(transactionIds: readonly number[]): Promise<number[]>;
  listMerges(): Promise<CategoryMergeRow[]>;
  /** Payees by id, with their default category. */
  listPayeeDefaults(payeeIds: readonly number[]): Promise<PayeeDefaultRow[]>;
  /** Every payee whose default category is one of these accounts. */
  listPayeesDefaultingTo(categoryIds: readonly number[]): Promise<PayeeDefaultRow[]>;
  listBusinessTaxLines(): Promise<BusinessTaxLineRow[]>;

  // --- statement builders (pure) ---------------------------------------------------------
  /** Point every split of these accounts at `targetId`. */
  moveAllSplits(fromIds: readonly number[], targetId: number): BatchStatement[];
  /** Point one split at `toAccountId`, only while it is still on `fromAccountId`. */
  setSplitAccount(splitId: number, toAccountId: number, fromAccountId: number): BatchStatement;
  /** Set a payee's default category, only while it is still `ifCurrent`. */
  setPayeeDefault(
    payeeId: number,
    categoryId: number | null,
    ifCurrent: number | null,
  ): BatchStatement;
  /** Repoint every payee default from these categories to `targetId`. */
  repointPayeeDefaults(fromIds: readonly number[], targetId: number): BatchStatement[];
  setArchived(accountId: number, archived: boolean): BatchStatement;
  deleteMergeRows(sourceIds: readonly number[]): BatchStatement[];
  repointMergeTargets(fromIds: readonly number[], targetId: number): BatchStatement[];
  upsertMerge(sourceId: number, targetId: number): BatchStatement;
  /** `parentId` null = top level. */
  insertCategory(name: string, parentId?: number | null): BatchStatement;
  /** Put a category inside another one, or at the top level for null. Rules are the caller's. */
  setCategoryParent(accountId: number, parentId: number | null): BatchStatement;
  renameAccount(accountId: number, name: string): BatchStatement;
  /** Set (business id) or clear (`undefined`) the account's own business rule; `null` = never. */
  setRule(account: AccountRef, businessId: number | null): BatchStatement;
  clearRule(account: AccountRef): BatchStatement;
  setBusinessLine(businessId: number, account: AccountRef, lineKey: string): BatchStatement;
  /** Delete the account's own business tax lines, except those of `exceptBusinessId`. */
  deleteBusinessLines(account: AccountRef, exceptBusinessId?: number): BatchStatement;
  setAccountLine(account: AccountRef, taxLineId: number): BatchStatement;
  deleteAccountLine(account: AccountRef): BatchStatement;
}

function chunks<T>(items: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += CHUNK) out.push(items.slice(i, i + CHUNK));
  return out;
}

const marks = (n: number): string => Array.from({ length: n }, () => "?").join(", ");

const SPLIT_SELECT = `SELECT s.id AS split_id, s.transaction_id AS transaction_id, s.account_id AS account_id,
       a.type AS account_type, a.system_role AS system_role, s.amount_cents AS amount_cents,
       s.reconcile_state AS reconcile_state, t.date AS date, t.created_at AS created_at,
       t.payee_id AS payee_id
  FROM splits s JOIN transactions t ON t.id = s.transaction_id JOIN accounts a ON a.id = s.account_id`;

function ref(account: AccountRef): { sql: string; params: SqlValue[] } {
  return account === "new"
    ? { sql: "(SELECT MAX(id) FROM accounts)", params: [] }
    : { sql: "?", params: [account] };
}

export function createCategoryMoveRepo(db: Database): CategoryMoveRepo {
  async function byIds<T>(
    ids: readonly number[],
    sql: (placeholders: string) => string,
  ): Promise<T[]> {
    const out: T[] = [];
    for (const part of chunks([...new Set(ids)])) {
      out.push(...(await db.select<T>(sql(marks(part.length)), part)));
    }
    return out;
  }

  const sortSplits = (rows: SplitMoveRow[]): SplitMoveRow[] =>
    rows.sort((a, b) => a.split_id - b.split_id);

  return {
    async listSplitsById(splitIds) {
      return sortSplits(
        await byIds<SplitMoveRow>(splitIds, (m) => `${SPLIT_SELECT} WHERE s.id IN (${m})`),
      );
    },

    async listSplitsByTransaction(transactionIds) {
      return sortSplits(
        await byIds<SplitMoveRow>(
          transactionIds,
          (m) => `${SPLIT_SELECT} WHERE s.transaction_id IN (${m})`,
        ),
      );
    },

    async listSplitsByAccount(accountIds) {
      return sortSplits(
        await byIds<SplitMoveRow>(
          accountIds,
          (m) => `${SPLIT_SELECT} WHERE s.account_id IN (${m})`,
        ),
      );
    },

    async listReconciledTransactionIds(transactionIds) {
      const rows = await byIds<{ transaction_id: number }>(
        transactionIds,
        (m) =>
          `SELECT DISTINCT transaction_id FROM splits WHERE reconcile_state = 'y' AND transaction_id IN (${m})`,
      );
      return rows.map((r) => r.transaction_id).sort((a, b) => a - b);
    },

    listMerges() {
      return db.select<CategoryMergeRow>(
        "SELECT source_id, target_id FROM category_merges ORDER BY source_id",
      );
    },

    async listPayeeDefaults(payeeIds) {
      const rows = await byIds<{
        id: number;
        default_category_id: number | null;
        archived: number;
      }>(
        payeeIds,
        (m) => `SELECT id, default_category_id, archived FROM payees WHERE id IN (${m})`,
      );
      return rows.map((r) => ({ ...r, archived: r.archived === 1 })).sort((a, b) => a.id - b.id);
    },

    async listPayeesDefaultingTo(categoryIds) {
      const rows = await byIds<{
        id: number;
        default_category_id: number | null;
        archived: number;
      }>(
        categoryIds,
        (m) =>
          `SELECT id, default_category_id, archived FROM payees WHERE default_category_id IN (${m})`,
      );
      return rows.map((r) => ({ ...r, archived: r.archived === 1 })).sort((a, b) => a.id - b.id);
    },

    async listBusinessTaxLines() {
      // Without the Business module there are no tax lines to carry over.
      if (!(await moduleTablesPresent(db, "business"))) return [];
      return db.select<BusinessTaxLineRow>(
        "SELECT business_id, account_id, line_key FROM business_tax_lines ORDER BY business_id, account_id",
      );
    },

    moveAllSplits(fromIds, targetId) {
      return chunks([...new Set(fromIds)]).map((part) => ({
        sql: `UPDATE splits SET account_id = ? WHERE account_id IN (${marks(part.length)})`,
        params: [targetId, ...part],
      }));
    },

    setSplitAccount(splitId, toAccountId, fromAccountId) {
      return {
        sql: "UPDATE splits SET account_id = ? WHERE id = ? AND account_id = ?",
        params: [toAccountId, splitId, fromAccountId],
      };
    },

    setPayeeDefault(payeeId, categoryId, ifCurrent) {
      return ifCurrent === null
        ? {
            sql: "UPDATE payees SET default_category_id = ? WHERE id = ? AND default_category_id IS NULL",
            params: [categoryId, payeeId],
          }
        : {
            sql: "UPDATE payees SET default_category_id = ? WHERE id = ? AND default_category_id = ?",
            params: [categoryId, payeeId, ifCurrent],
          };
    },

    repointPayeeDefaults(fromIds, targetId) {
      return chunks([...new Set(fromIds)]).map((part) => ({
        sql: `UPDATE payees SET default_category_id = ? WHERE default_category_id IN (${marks(part.length)})`,
        params: [targetId, ...part],
      }));
    },

    setArchived(accountId, archived) {
      return {
        sql: "UPDATE accounts SET archived = ? WHERE id = ?",
        params: [archived ? 1 : 0, accountId],
      };
    },

    deleteMergeRows(sourceIds) {
      return chunks([...new Set(sourceIds)]).map((part) => ({
        sql: `DELETE FROM category_merges WHERE source_id IN (${marks(part.length)})`,
        params: [...part],
      }));
    },

    repointMergeTargets(fromIds, targetId) {
      return chunks([...new Set(fromIds)]).map((part) => ({
        sql: `UPDATE category_merges SET target_id = ? WHERE target_id IN (${marks(part.length)})`,
        params: [targetId, ...part],
      }));
    },

    upsertMerge(sourceId, targetId) {
      return {
        sql: "INSERT OR REPLACE INTO category_merges (source_id, target_id) VALUES (?, ?)",
        params: [sourceId, targetId],
      };
    },

    insertCategory(name, parentId = null) {
      return {
        sql: "INSERT INTO accounts (name, type, parent_id) VALUES (?, 'EXPENSE', COALESCE(?, (SELECT id FROM accounts WHERE system_role = 'root_expense')))",
        params: [name, parentId],
      };
    },

    setCategoryParent(accountId, parentId) {
      return {
        sql: "UPDATE accounts SET parent_id = COALESCE(?, (SELECT id FROM accounts WHERE system_role = 'root_expense')) WHERE id = ?",
        params: [parentId, accountId],
      };
    },

    renameAccount(accountId, name) {
      return { sql: "UPDATE accounts SET name = ? WHERE id = ?", params: [name, accountId] };
    },

    setRule(account, businessId) {
      const a = ref(account);
      return {
        sql: `INSERT OR REPLACE INTO business_category_rules (account_id, business_id) VALUES (${a.sql}, ?)`,
        params: [...a.params, businessId],
      };
    },

    clearRule(account) {
      const a = ref(account);
      return {
        sql: `DELETE FROM business_category_rules WHERE account_id = ${a.sql}`,
        params: a.params,
      };
    },

    setBusinessLine(businessId, account, lineKey) {
      const a = ref(account);
      return {
        sql: `INSERT OR REPLACE INTO business_tax_lines (business_id, account_id, line_key) VALUES (?, ${a.sql}, ?)`,
        params: [businessId, ...a.params, lineKey],
      };
    },

    deleteBusinessLines(account, exceptBusinessId) {
      const a = ref(account);
      return exceptBusinessId === undefined
        ? { sql: `DELETE FROM business_tax_lines WHERE account_id = ${a.sql}`, params: a.params }
        : {
            sql: `DELETE FROM business_tax_lines WHERE account_id = ${a.sql} AND business_id <> ?`,
            params: [...a.params, exceptBusinessId],
          };
    },

    setAccountLine(account, taxLineId) {
      const a = ref(account);
      return {
        sql: `INSERT INTO account_tax_lines (account_id, tax_line_id) VALUES (${a.sql}, ?)
              ON CONFLICT(account_id) DO UPDATE SET tax_line_id = excluded.tax_line_id`,
        params: [...a.params, taxLineId],
      };
    },

    deleteAccountLine(account) {
      const a = ref(account);
      return {
        sql: `DELETE FROM account_tax_lines WHERE account_id = ${a.sql}`,
        params: a.params,
      };
    },
  };
}
