/**
 * Agent read-query repository. All SQL for the agent tool catalog lives here and
 * aggregates ledger SPLITS (never the payment-shaped report queries). Every filter
 * value is a bound parameter; list parameters expand to `?` placeholders. Amounts are
 * raw debit-positive integer cents; natural-sign conversion happens in the tools.
 */
import type { Database, SqlValue } from "../db";
import type {
  AccountNode,
  SplitAggregateRow,
  SplitDetailRow,
  SplitFilter,
  SplitGroupBy,
  SplitAccountType,
} from "../agent-tool-types";

export interface AgentQueriesRepo {
  accountTree(): Promise<AccountNode[]>;
  aggregateSplits(
    filter: SplitFilter,
    groupBy: SplitGroupBy,
    idCap: number,
  ): Promise<SplitAggregateRow[]>;
  listSplits(
    filter: SplitFilter,
    limit: number,
    offset: number,
  ): Promise<{ rows: SplitDetailRow[]; total: number }>;
  accountBalance(
    accountId: number,
    asOf: string,
    options: { clearedOnly: boolean; includeSubaccounts: boolean },
  ): Promise<number>;
  transactionSplits(transactionId: number): Promise<SplitDetailRow[]>;
  payeeNames(): Promise<{ id: number; name: string }[]>;
}

/** Colon-joined account path from the root. */
const CHAIN_CTE = `chain(id, path) AS (
  SELECT id, name FROM accounts WHERE parent_id IS NULL
  UNION ALL
  SELECT a.id, chain.path || ':' || a.name FROM accounts a JOIN chain ON a.parent_id = chain.id
)`;

/** Walks up from each account until the first mapped ancestor (inclusive of itself). */
const UP_CTE = `up(origin, cur, tl) AS (
  SELECT a.id, a.id, atl.tax_line_id
  FROM accounts a LEFT JOIN account_tax_lines atl ON atl.account_id = a.id
  UNION ALL
  SELECT up.origin, p.id, atl.tax_line_id
  FROM up
  JOIN accounts c ON c.id = up.cur
  JOIN accounts p ON p.id = c.parent_id
  LEFT JOIN account_tax_lines atl ON atl.account_id = p.id
  WHERE up.tl IS NULL
)`;

/** Effective tax line: own mapping, else the nearest mapped ancestor's. */
const EFF_CTE = `eff(account_id, tax_line_id) AS (SELECT origin, tl FROM up WHERE tl IS NOT NULL)`;

const SPLIT_FROM = `FROM splits s
  JOIN transactions t ON t.id = s.transaction_id
  JOIN accounts a ON a.id = s.account_id
  JOIN chain ch ON ch.id = a.id
  LEFT JOIN payees p ON p.id = t.payee_id
  LEFT JOIN eff ON eff.account_id = a.id
  LEFT JOIN tax_lines tl ON tl.id = eff.tax_line_id`;

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

interface BuiltFilter {
  withSql: string;
  fromSql: string;
  whereSql: string;
  /** CTE parameters first, then WHERE parameters: the order of `?` in the final text. */
  params: SqlValue[];
}

function buildFilter(filter: SplitFilter): BuiltFilter {
  const ctes = [CHAIN_CTE, UP_CTE, EFF_CTE];
  const cteParams: SqlValue[] = [];
  const where: string[] = [];
  const params: SqlValue[] = [];

  if (filter.from !== undefined) {
    where.push("t.date >= ?");
    params.push(filter.from);
  }
  if (filter.to !== undefined) {
    where.push("t.date <= ?");
    params.push(filter.to);
  }
  if (filter.accountIds !== undefined && filter.accountIds.length > 0) {
    if (filter.includeSubaccounts ?? true) {
      ctes.push(`sub(id) AS (
  SELECT id FROM accounts WHERE id IN (${placeholders(filter.accountIds.length)})
  UNION
  SELECT a.id FROM accounts a JOIN sub ON a.parent_id = sub.id
)`);
      cteParams.push(...filter.accountIds);
      where.push("s.account_id IN (SELECT id FROM sub)");
    } else {
      where.push(`s.account_id IN (${placeholders(filter.accountIds.length)})`);
      params.push(...filter.accountIds);
    }
  }
  if (filter.accountTypes !== undefined && filter.accountTypes.length > 0) {
    where.push(`a.type IN (${placeholders(filter.accountTypes.length)})`);
    params.push(...filter.accountTypes);
  }
  if (filter.payeeIds !== undefined && filter.payeeIds.length > 0) {
    where.push(`t.payee_id IN (${placeholders(filter.payeeIds.length)})`);
    params.push(...filter.payeeIds);
  }
  if (filter.taxLineIds !== undefined && filter.taxLineIds.length > 0) {
    where.push(`eff.tax_line_id IN (${placeholders(filter.taxLineIds.length)})`);
    params.push(...filter.taxLineIds);
  }
  if (filter.reconcileStates !== undefined && filter.reconcileStates.length > 0) {
    where.push(`s.reconcile_state IN (${placeholders(filter.reconcileStates.length)})`);
    params.push(...filter.reconcileStates);
  }
  if (filter.textQuery !== undefined && filter.textQuery.trim().length > 0) {
    const like = `%${escapeLike(filter.textQuery.trim().toLowerCase())}%`;
    where.push(
      `(LOWER(COALESCE(p.name, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(t.memo, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(s.memo, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(t.check_number, '')) LIKE ? ESCAPE '\\')`,
    );
    params.push(like, like, like, like);
  }

  return {
    withSql: `WITH RECURSIVE ${ctes.join(",\n")}`,
    fromSql: SPLIT_FROM,
    whereSql: where.length > 0 ? `WHERE ${where.join(" AND ")}` : "",
    params: [...cteParams, ...params],
  };
}

const GROUP_KEY: Record<SplitGroupBy, string> = {
  account: "CAST(a.id AS TEXT)",
  payee: "COALESCE(CAST(t.payee_id AS TEXT), 'none')",
  month: "substr(t.date, 1, 7)",
  tax_line: "COALESCE(CAST(eff.tax_line_id AS TEXT), 'none')",
  none: "'total'",
};

const GROUP_LABEL: Record<SplitGroupBy, string> = {
  account: "ch.path",
  payee: "COALESCE(p.name, '(no payee)')",
  month: "substr(t.date, 1, 7)",
  tax_line: "'x'",
  none: "'total'",
};

function taxLineLabel(form: string | null, line: string | null, label: string | null): string {
  if (form === null || label === null) return "(no tax line)";
  return `${form}${line === null ? "" : ` line ${line}`} - ${label}`;
}

interface AggregateRow {
  gkey: string;
  glabel: string;
  tl_form: string | null;
  tl_line: string | null;
  tl_label: string | null;
  cnt: number;
  total: number;
}

interface IdRow {
  gkey: string;
  tid: number;
  sid: number;
}

interface DetailRow {
  split_id: number;
  transaction_id: number;
  date: string;
  payee_id: number | null;
  payee_name: string | null;
  memo: string | null;
  check_number: string | null;
  account_id: number;
  account_path: string;
  account_type: SplitAccountType;
  amount_cents: number;
  reconcile_state: "n" | "c" | "y";
}

const DETAIL_COLUMNS = `s.id AS split_id, t.id AS transaction_id, t.date AS date,
  t.payee_id AS payee_id, p.name AS payee_name,
  COALESCE(NULLIF(s.memo, ''), NULLIF(t.memo, '')) AS memo,
  t.check_number AS check_number,
  a.id AS account_id, ch.path AS account_path, a.type AS account_type,
  s.amount_cents AS amount_cents, s.reconcile_state AS reconcile_state`;

function toDetail(row: DetailRow): SplitDetailRow {
  return {
    splitId: row.split_id,
    transactionId: row.transaction_id,
    date: row.date,
    payeeId: row.payee_id,
    payeeName: row.payee_name,
    memo: row.memo,
    checkNumber: row.check_number,
    accountId: row.account_id,
    accountPath: row.account_path,
    accountType: row.account_type,
    amountCents: row.amount_cents,
    reconcileState: row.reconcile_state,
  };
}

function capSorted(values: Iterable<number>, cap: number): number[] {
  return [...new Set(values)].sort((x, y) => x - y).slice(0, Math.max(0, cap));
}

export function createAgentQueriesRepo(db: Database): AgentQueriesRepo {
  return {
    async accountTree() {
      const rows = await db.select<{
        id: number;
        name: string;
        path: string;
        type: SplitAccountType;
        parent_id: number | null;
        placeholder: number;
        archived: number;
        own_tl: number | null;
        eff_tl: number | null;
      }>(
        `WITH RECURSIVE ${CHAIN_CTE}, ${UP_CTE}, ${EFF_CTE}
         SELECT a.id AS id, a.name AS name, ch.path AS path, a.type AS type,
                a.parent_id AS parent_id, a.placeholder AS placeholder, a.archived AS archived,
                own.tax_line_id AS own_tl, eff.tax_line_id AS eff_tl
         FROM accounts a
         JOIN chain ch ON ch.id = a.id
         LEFT JOIN account_tax_lines own ON own.account_id = a.id
         LEFT JOIN eff ON eff.account_id = a.id
         ORDER BY ch.path, a.id`,
      );
      return rows.map((row) => ({
        id: row.id,
        name: row.name,
        path: row.path,
        type: row.type,
        parentId: row.parent_id,
        placeholder: row.placeholder === 1,
        archived: row.archived === 1,
        taxLineId: row.own_tl,
        effectiveTaxLineId: row.eff_tl,
      }));
    },

    async aggregateSplits(filter, groupBy, idCap) {
      const built = buildFilter(filter);
      const keyExpr = GROUP_KEY[groupBy];
      const labelExpr = GROUP_LABEL[groupBy];
      const aggregates = await db.select<AggregateRow>(
        `${built.withSql}
         SELECT ${keyExpr} AS gkey, ${labelExpr} AS glabel,
                MIN(tl.form) AS tl_form, MIN(tl.line) AS tl_line, MIN(tl.label) AS tl_label,
                COUNT(*) AS cnt, COALESCE(SUM(s.amount_cents), 0) AS total
         ${built.fromSql}
         ${built.whereSql}
         GROUP BY gkey`,
        built.params,
      );
      const idRows =
        aggregates.length === 0
          ? []
          : await db.select<IdRow>(
              `${built.withSql}
               SELECT ${keyExpr} AS gkey, t.id AS tid, s.id AS sid
               ${built.fromSql}
               ${built.whereSql}
               ORDER BY s.id`,
              built.params,
            );
      const txByKey = new Map<string, number[]>();
      const splitByKey = new Map<string, number[]>();
      for (const row of idRows) {
        const tx = txByKey.get(row.gkey) ?? [];
        tx.push(row.tid);
        txByKey.set(row.gkey, tx);
        const sp = splitByKey.get(row.gkey) ?? [];
        sp.push(row.sid);
        splitByKey.set(row.gkey, sp);
      }
      const rows: SplitAggregateRow[] = aggregates.map((row) => ({
        key: row.gkey,
        label:
          groupBy === "tax_line"
            ? taxLineLabel(row.tl_form, row.tl_line, row.tl_label)
            : row.glabel,
        totalCents: row.total,
        count: row.cnt,
        transactionIds: capSorted(txByKey.get(row.gkey) ?? [], idCap),
        splitIds: capSorted(splitByKey.get(row.gkey) ?? [], idCap),
      }));
      if (groupBy === "none" && rows.length === 0) {
        return [
          {
            key: "total",
            label: "total",
            totalCents: 0,
            count: 0,
            transactionIds: [],
            splitIds: [],
          },
        ];
      }
      rows.sort((x, y) => {
        const left = groupBy === "month" ? x.key : x.label;
        const right = groupBy === "month" ? y.key : y.label;
        if (left !== right) return left < right ? -1 : 1;
        return x.key < y.key ? -1 : x.key > y.key ? 1 : 0;
      });
      return rows;
    },

    async listSplits(filter, limit, offset) {
      const built = buildFilter(filter);
      const [count] = await db.select<{ n: number }>(
        `${built.withSql} SELECT COUNT(*) AS n ${built.fromSql} ${built.whereSql}`,
        built.params,
      );
      const rows = await db.select<DetailRow>(
        `${built.withSql}
         SELECT ${DETAIL_COLUMNS}
         ${built.fromSql}
         ${built.whereSql}
         ORDER BY t.date DESC, s.id DESC
         LIMIT ? OFFSET ?`,
        [...built.params, limit, offset],
      );
      return { rows: rows.map(toDetail), total: count?.n ?? 0 };
    },

    async accountBalance(accountId, asOf, options) {
      const built = buildFilter({
        to: asOf,
        accountIds: [accountId],
        includeSubaccounts: options.includeSubaccounts,
        reconcileStates: options.clearedOnly ? ["c", "y"] : undefined,
      });
      const [row] = await db.select<{ total: number }>(
        `${built.withSql}
         SELECT COALESCE(SUM(s.amount_cents), 0) AS total
         ${built.fromSql}
         ${built.whereSql}`,
        built.params,
      );
      return row?.total ?? 0;
    },

    async transactionSplits(transactionId) {
      const rows = await db.select<DetailRow>(
        `WITH RECURSIVE ${CHAIN_CTE}, ${UP_CTE}, ${EFF_CTE}
         SELECT ${DETAIL_COLUMNS}
         ${SPLIT_FROM}
         WHERE t.id = ?
         ORDER BY s.id`,
        [transactionId],
      );
      return rows.map(toDetail);
    },

    async payeeNames() {
      return db.select<{ id: number; name: string }>(
        "SELECT id, name FROM payees WHERE archived = 0 ORDER BY name, id",
      );
    },
  };
}
