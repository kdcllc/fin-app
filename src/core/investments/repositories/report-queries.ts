/** Read-only SQL for the investment reports (capital gains, net worth, performance). */
import type { Database } from "../../db";
import type { SqlValue } from "../../db";
import { INVESTMENT_FEES_PATH, INVESTMENT_INCOME_PATHS } from "../investments";
import type { InvestmentAccountKind, InvestmentTaxTreatment } from "../investment-types";

export interface GainAssignmentRow {
  assignment_id: number;
  open_date: string;
  sold_date: string;
  commodity_name: string;
  commodity_symbol: string | null;
  quantity_scale: number;
  /** Scaled units closed. */
  quantity: number;
  cost_cents: number;
  proceeds_cents: number;
  term: "short" | "long";
  account_id: number;
  account_name: string;
  brokerage_id: number | null;
  kind: InvestmentAccountKind | null;
  tax_treatment: InvestmentTaxTreatment | null;
}

export interface AccountBalanceAtRow {
  account_id: number;
  date: string;
  /** Raw (debit-positive) cents. */
  balance_cents: number;
}

export interface BrokerageCashFlowRow {
  date: string;
  brokerage_id: number;
  transaction_id: number;
  /** Signed cents of the in-subtree splits; positive into the brokerage. */
  cents: number;
}

export interface InvestmentReportsRepo {
  /** Lot assignments whose closing sale is dated in `from`..`to` (inclusive). */
  gainAssignments(range: { from: string; to: string }): Promise<GainAssignmentRow[]>;
  /** Distinct sale years that have lot assignments, newest first. */
  gainYears(): Promise<number[]>;
  /** Raw balance of every account with splits on or before each date. */
  accountBalancesAt(dates: string[]): Promise<AccountBalanceAtRow[]>;
  /** External money moved into (+) or out of (-) each brokerage, per transaction. */
  brokerageCashFlows(opts: {
    brokerageIds?: number[];
    from: string;
    to: string;
  }): Promise<BrokerageCashFlowRow[]>;
}

interface AccountNode {
  id: number;
  name: string;
  parent_id: number | null;
  system_role: string | null;
  archived: number;
}

export function createInvestmentReportsRepo(db: Database): InvestmentReportsRepo {
  /** Ids of the investment income and fee accounts that exist (never external flows). */
  async function incomeAndFeeIds(): Promise<number[]> {
    const accounts = await db.select<AccountNode>(
      "SELECT id, name, parent_id, system_role, archived FROM accounts",
    );
    const find = (role: string, path: readonly string[]): number | null => {
      let parent = accounts.find((a) => a.system_role === role);
      for (const name of path) {
        if (parent === undefined) return null;
        const id: number = parent.id;
        parent = accounts.find((a) => a.parent_id === id && a.name === name && a.archived === 0);
      }
      return parent?.id ?? null;
    };
    const ids: number[] = [];
    for (const path of Object.values(INVESTMENT_INCOME_PATHS)) {
      const id = find("root_income", path);
      if (id !== null) ids.push(id);
    }
    const fees = find("root_expense", INVESTMENT_FEES_PATH);
    if (fees !== null) ids.push(fees);
    return ids;
  }

  return {
    async gainAssignments({ from, to }) {
      return db.select<GainAssignmentRow>(
        `SELECT la.id AS assignment_id, l.open_date, t.date AS sold_date,
                c.name AS commodity_name, c.symbol AS commodity_symbol, c.quantity_scale,
                la.quantity, la.cost_cents, la.proceeds_cents, la.term,
                l.account_id, a.name AS account_name, a.parent_id AS brokerage_id,
                ia.kind, ia.tax_treatment
         FROM lot_assignments la
         JOIN lots l ON l.id = la.lot_id
         JOIN splits s ON s.id = la.close_split_id
         JOIN transactions t ON t.id = s.transaction_id
         JOIN commodities c ON c.id = l.commodity_id
         JOIN accounts a ON a.id = l.account_id
         LEFT JOIN investment_accounts ia ON ia.account_id = a.parent_id
         WHERE t.date >= ? AND t.date <= ?
         ORDER BY t.date, la.id`,
        [from, to],
      );
    },

    async gainYears() {
      const rows = await db.select<{ year: string }>(
        `SELECT DISTINCT substr(t.date, 1, 4) AS year
         FROM lot_assignments la
         JOIN splits s ON s.id = la.close_split_id
         JOIN transactions t ON t.id = s.transaction_id
         ORDER BY year DESC`,
      );
      return rows.map((r) => Number(r.year));
    },

    async accountBalancesAt(dates) {
      if (dates.length === 0) return [];
      const values = dates.map(() => "(?)").join(", ");
      return db.select<AccountBalanceAtRow>(
        `WITH d(date) AS (VALUES ${values})
         SELECT s.account_id, d.date, COALESCE(SUM(s.amount_cents), 0) AS balance_cents
         FROM d
         JOIN transactions t ON t.date <= d.date
         JOIN splits s ON s.transaction_id = t.id
         GROUP BY s.account_id, d.date
         ORDER BY d.date, s.account_id`,
        dates,
      );
    },

    async brokerageCashFlows({ brokerageIds, from, to }) {
      const excluded = await incomeAndFeeIds();
      const params: SqlValue[] = [from, to];
      let only = "";
      if (brokerageIds !== undefined) {
        if (brokerageIds.length === 0) return [];
        only = `AND sub.root_id IN (${brokerageIds.map(() => "?").join(", ")})`;
        params.push(...brokerageIds);
      }
      const notExcluded =
        excluded.length === 0
          ? ""
          : `AND o.account_id NOT IN (${excluded.map(() => "?").join(", ")})`;
      params.push(...excluded);
      return db.select<BrokerageCashFlowRow>(
        `WITH RECURSIVE sub(root_id, id) AS (
           SELECT account_id, account_id FROM investment_accounts
           UNION ALL
           SELECT sub.root_id, a.id FROM accounts a JOIN sub ON a.parent_id = sub.id
         )
         SELECT t.date, sub.root_id AS brokerage_id, t.id AS transaction_id,
                SUM(s.amount_cents) AS cents
         FROM sub
         JOIN splits s ON s.account_id = sub.id
         JOIN transactions t ON t.id = s.transaction_id
         WHERE t.date >= ? AND t.date <= ? ${only}
           AND EXISTS (
             SELECT 1 FROM splits o
             WHERE o.transaction_id = t.id
               AND o.account_id NOT IN (SELECT id FROM sub s2 WHERE s2.root_id = sub.root_id)
               ${notExcluded}
           )
         GROUP BY t.id, sub.root_id
         HAVING SUM(s.amount_cents) != 0
         ORDER BY t.date, t.id, sub.root_id`,
        params,
      );
    },
  };
}
