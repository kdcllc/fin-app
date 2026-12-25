/**
 * Retirement tags (migration 0037): which transactions are contributions to or distributions from
 * a retirement account. A tag stores no amount; it is the net of the transaction's splits on the
 * account and its sub-accounts, read when asked. Foreign-key failures are mapped by the adapter.
 */
import type { Database } from "../../db";
import { ValidationError } from "../../errors";
import {
  CONTRIBUTION_KINDS,
  DISTRIBUTION_KINDS,
  type ContributionKind,
  type DistributionKind,
  type RetirementContribution,
  type RetirementDistribution,
  type RetirementTag,
  type TaggedAmount,
  type TransactionTags,
  type UntaggedActivity,
} from "../retirement-types";

export interface NewTag<K> {
  transaction_id: number;
  account_id: number;
  kind: K;
  tax_year: number;
}

export interface TagFilter {
  accountId?: number;
  taxYear?: number;
}

export interface RetirementTagsRepo {
  addContribution(input: NewTag<ContributionKind>): Promise<RetirementContribution>;
  addDistribution(input: NewTag<DistributionKind>): Promise<RetirementDistribution>;
  updateContribution(
    id: number,
    patch: { kind?: ContributionKind; tax_year?: number },
  ): Promise<RetirementContribution | null>;
  updateDistribution(
    id: number,
    patch: { kind?: DistributionKind; tax_year?: number },
  ): Promise<RetirementDistribution | null>;
  removeContribution(id: number): Promise<boolean>;
  removeDistribution(id: number): Promise<boolean>;
  /** Contributions with their amount in (net of the account subtree), by date then transaction. */
  listContributions(filter?: TagFilter): Promise<TaggedAmount<ContributionKind>[]>;
  /** Distributions with their amount out (positive), by date then transaction. */
  listDistributions(filter?: TagFilter): Promise<TaggedAmount<DistributionKind>[]>;
  getForTransaction(transactionId: number): Promise<TransactionTags>;
  /** Copy tags onto another transaction, skipping accounts it is already tagged for. */
  reattach(transactionId: number, tags: TransactionTags): Promise<void>;
  /** Net of the transaction's splits on the account and its sub-accounts. */
  netIntoAccount(transactionId: number, accountId: number): Promise<number>;
  /** Transactions on the account in the date range that carry no tag. */
  listUntagged(
    accountId: number,
    range: { from: string; to: string; excludeAccountIds: number[] },
  ): Promise<UntaggedActivity[]>;
}

type Table = "retirement_contributions" | "retirement_distributions";

const SUBTREE = `WITH RECURSIVE sub(root, id) AS (
  SELECT account_id, account_id FROM investment_accounts
  UNION ALL
  SELECT sub.root, a.id FROM accounts a JOIN sub ON a.parent_id = sub.id
)`;

function checkYear(year: number): void {
  if (!Number.isSafeInteger(year) || year < 2000 || year > 2100) {
    throw new ValidationError("The tax year must be a whole year between 2000 and 2100.");
  }
}

function checkKind(kind: string, allowed: readonly string[]): void {
  if (!allowed.includes(kind)) throw new ValidationError(`Unknown kind: ${kind}`);
}

export function createRetirementTagsRepo(db: Database): RetirementTagsRepo {
  const COLS = "id, transaction_id, account_id, kind, tax_year";

  async function getRow<K>(
    d: Database,
    table: Table,
    id: number,
  ): Promise<RetirementTag<K> | null> {
    const rows = await d.select<RetirementTag<K>>(`SELECT ${COLS} FROM ${table} WHERE id = ?`, [
      id,
    ]);
    return rows[0] ?? null;
  }

  async function alreadyTagged(d: Database, txnId: number, accountId: number): Promise<boolean> {
    const rows = await d.select<{ n: number }>(
      `SELECT (SELECT COUNT(*) FROM retirement_contributions WHERE transaction_id = ? AND account_id = ?)
            + (SELECT COUNT(*) FROM retirement_distributions WHERE transaction_id = ? AND account_id = ?) AS n`,
      [txnId, accountId, txnId, accountId],
    );
    return (rows[0]?.n ?? 0) > 0;
  }

  async function add<K extends string>(
    table: Table,
    allowed: readonly string[],
    input: NewTag<K>,
  ): Promise<RetirementTag<K>> {
    checkKind(input.kind, allowed);
    checkYear(input.tax_year);
    return db.transaction(async (tx) => {
      if (await alreadyTagged(tx, input.transaction_id, input.account_id)) {
        throw new ValidationError("This transaction is already marked for this account.");
      }
      const r = await tx.execute(
        `INSERT INTO ${table} (transaction_id, account_id, kind, tax_year) VALUES (?, ?, ?, ?)`,
        [input.transaction_id, input.account_id, input.kind, input.tax_year],
      );
      const row = await getRow<K>(tx, table, r.lastInsertId);
      if (row === null) throw new ValidationError("The tag could not be read back.");
      return row;
    });
  }

  async function update<K extends string>(
    table: Table,
    allowed: readonly string[],
    id: number,
    patch: { kind?: K; tax_year?: number },
  ): Promise<RetirementTag<K> | null> {
    if (patch.kind !== undefined) checkKind(patch.kind, allowed);
    if (patch.tax_year !== undefined) checkYear(patch.tax_year);
    const sets: string[] = [];
    const params: (string | number)[] = [];
    if (patch.kind !== undefined) {
      sets.push("kind = ?");
      params.push(patch.kind);
    }
    if (patch.tax_year !== undefined) {
      sets.push("tax_year = ?");
      params.push(patch.tax_year);
    }
    if (sets.length > 0) {
      await db.execute(`UPDATE ${table} SET ${sets.join(", ")} WHERE id = ?`, [...params, id]);
    }
    return getRow<K>(db, table, id);
  }

  async function remove(table: Table, id: number): Promise<boolean> {
    const r = await db.execute(`DELETE FROM ${table} WHERE id = ?`, [id]);
    return r.rowsAffected > 0;
  }

  async function list<K>(
    table: Table,
    sign: 1 | -1,
    filter: TagFilter = {},
  ): Promise<TaggedAmount<K>[]> {
    const where: string[] = [];
    const params: number[] = [];
    if (filter.accountId !== undefined) {
      where.push("t.account_id = ?");
      params.push(filter.accountId);
    }
    if (filter.taxYear !== undefined) {
      where.push("t.tax_year = ?");
      params.push(filter.taxYear);
    }
    return db.select<TaggedAmount<K>>(
      `${SUBTREE}
       SELECT t.id, t.transaction_id, t.account_id, t.kind, t.tax_year, x.date, x.memo,
              ${sign} * COALESCE((
                SELECT SUM(s.amount_cents) FROM splits s JOIN sub ON sub.id = s.account_id
                WHERE s.transaction_id = t.transaction_id AND sub.root = t.account_id
              ), 0) AS amount_cents
       FROM ${table} t JOIN transactions x ON x.id = t.transaction_id
       ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY x.date, t.transaction_id, t.id`,
      params,
    );
  }

  async function netInto(d: Database, transactionId: number, accountId: number): Promise<number> {
    const rows = await d.select<{ n: number }>(
      `${SUBTREE}
       SELECT COALESCE(SUM(s.amount_cents), 0) AS n
       FROM splits s JOIN sub ON sub.id = s.account_id
       WHERE s.transaction_id = ? AND sub.root = ?`,
      [transactionId, accountId],
    );
    return rows[0]?.n ?? 0;
  }

  return {
    addContribution: (input) => add("retirement_contributions", CONTRIBUTION_KINDS, input),
    addDistribution: (input) => add("retirement_distributions", DISTRIBUTION_KINDS, input),
    updateContribution: (id, patch) =>
      update("retirement_contributions", CONTRIBUTION_KINDS, id, patch),
    updateDistribution: (id, patch) =>
      update("retirement_distributions", DISTRIBUTION_KINDS, id, patch),
    removeContribution: (id) => remove("retirement_contributions", id),
    removeDistribution: (id) => remove("retirement_distributions", id),
    listContributions: (filter) => list("retirement_contributions", 1, filter),
    listDistributions: (filter) => list("retirement_distributions", -1, filter),

    async getForTransaction(transactionId) {
      const contributions = await db.select<RetirementContribution>(
        `SELECT ${COLS} FROM retirement_contributions WHERE transaction_id = ? ORDER BY id`,
        [transactionId],
      );
      const distributions = await db.select<RetirementDistribution>(
        `SELECT ${COLS} FROM retirement_distributions WHERE transaction_id = ? ORDER BY id`,
        [transactionId],
      );
      const dates = await db.select<{ date: string }>(
        "SELECT date FROM transactions WHERE id = ?",
        [transactionId],
      );
      return { date: dates[0]?.date ?? "", contributions, distributions };
    },

    async reattach(transactionId, tags) {
      await db.transaction(async (tx) => {
        // A move into another calendar year takes the new year; the same year keeps each tax_year.
        const rows = await tx.select<{ date: string }>(
          "SELECT date FROM transactions WHERE id = ?",
          [transactionId],
        );
        const newYear = rows[0]?.date.slice(0, 4);
        const moved =
          newYear !== undefined && tags.date !== "" && newYear !== tags.date.slice(0, 4);
        const yearFor = (taxYear: number) => (moved ? Number(newYear) : taxYear);
        for (const c of tags.contributions) {
          if (await alreadyTagged(tx, transactionId, c.account_id)) continue;
          await tx.execute(
            `INSERT INTO retirement_contributions (transaction_id, account_id, kind, tax_year)
             VALUES (?, ?, ?, ?)`,
            [transactionId, c.account_id, c.kind, yearFor(c.tax_year)],
          );
        }
        for (const d of tags.distributions) {
          if (await alreadyTagged(tx, transactionId, d.account_id)) continue;
          await tx.execute(
            `INSERT INTO retirement_distributions (transaction_id, account_id, kind, tax_year)
             VALUES (?, ?, ?, ?)`,
            [transactionId, d.account_id, d.kind, yearFor(d.tax_year)],
          );
        }
      });
    },

    netIntoAccount: (transactionId, accountId) => netInto(db, transactionId, accountId),

    async listUntagged(accountId, range) {
      const exclude = range.excludeAccountIds;
      const excludeSql =
        exclude.length > 0
          ? `AND NOT EXISTS (SELECT 1 FROM splits e WHERE e.transaction_id = x.id
                             AND e.account_id IN (${exclude.map(() => "?").join(", ")}))`
          : "";
      return db.select<UntaggedActivity>(
        `${SUBTREE}
         SELECT x.id AS transaction_id, x.date, x.memo, n.net AS net_cents
         FROM transactions x
         JOIN (
           SELECT s.transaction_id AS tid, SUM(s.amount_cents) AS net
           FROM splits s JOIN sub ON sub.id = s.account_id
           WHERE sub.root = ?
           GROUP BY s.transaction_id
         ) n ON n.tid = x.id
         WHERE x.date >= ? AND x.date <= ? AND n.net <> 0
           AND NOT EXISTS (SELECT 1 FROM retirement_contributions c
                           WHERE c.transaction_id = x.id AND c.account_id = ?)
           AND NOT EXISTS (SELECT 1 FROM retirement_distributions d
                           WHERE d.transaction_id = x.id AND d.account_id = ?)
           ${excludeSql}
         ORDER BY x.date, x.id`,
        [accountId, range.from, range.to, accountId, accountId, ...exclude],
      );
    },
  };
}
