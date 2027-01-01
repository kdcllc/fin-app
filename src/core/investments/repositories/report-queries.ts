/** Read-only SQL for the investment reports (capital gains, net worth, performance). */
import type { Database } from "../../db";
import type { SqlValue } from "../../db";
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

/** Units and remaining cost of one holding account, cumulative to a date. */
export interface HoldingTotalAtRow {
  account_id: number;
  date: string;
  /** Scaled units. */
  quantity: number;
  cost_cents: number;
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
  /** Units and cost of every holding account with splits on or before each date. */
  holdingTotalsAt(dates: string[]): Promise<HoldingTotalAtRow[]>;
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
  /**
   * Ids of the investment income and fee accounts (never external flows): the "Investments"
   * node under the income root and the "Investment Fees" node under the expense root, each
   * with every account below it (the roots are found by system role; the two nodes by name directly under them). Employer
   * contributions sit under "Investments" too, but they are money in from outside.
   */
  async function incomeAndFeeIds(): Promise<number[]> {
    const accounts = await db.select<AccountNode>(
      "SELECT id, name, parent_id, system_role, archived FROM accounts",
    );
    const roots = new Map<string, string>([
      ["root_income", "Investments"],
      ["root_expense", "Investment Fees"],
    ]);
    const ids = new Set<number>();
    const queue: AccountNode[] = [];
    for (const [role, name] of roots) {
      const root = accounts.find((a) => a.system_role === role);
      if (root === undefined) continue;
      for (const a of accounts) {
        if (a.parent_id === root.id && a.name === name) queue.push(a);
      }
    }
    for (let i = 0; i < queue.length; i += 1) {
      const node = queue[i]!;
      if (ids.has(node.id)) continue;
      if (node.name === "Employer Contributions") continue;
      ids.add(node.id);
      queue.push(...accounts.filter((a) => a.parent_id === node.id));
    }
    return [...ids];
  }

  /** Daily per-account sums on or before the last date, as running totals at each date. */
  async function cumulative(
    dates: string[],
    onlyHoldings: boolean,
  ): Promise<{ account_id: number; date: string; cents: number; quantity: number }[]> {
    if (dates.length === 0) return [];
    const sorted = [...new Set(dates)].sort();
    const daily = await db.select<{
      account_id: number;
      date: string;
      cents: number;
      quantity: number;
    }>(
      `SELECT s.account_id, t.date, SUM(s.amount_cents) AS cents,
              COALESCE(SUM(s.quantity), 0) AS quantity
       FROM splits s
       JOIN transactions t ON t.id = s.transaction_id
       WHERE t.date <= ?
         ${onlyHoldings ? "AND s.account_id IN (SELECT id FROM accounts WHERE commodity_id IS NOT NULL)" : ""}
       GROUP BY s.account_id, t.date
       ORDER BY t.date, s.account_id`,
      [sorted[sorted.length - 1]!],
    );
    const running = new Map<number, { cents: number; quantity: number }>();
    const out: { account_id: number; date: string; cents: number; quantity: number }[] = [];
    let next = 0;
    for (const date of sorted) {
      while (next < daily.length && daily[next]!.date <= date) {
        const row = daily[next]!;
        const cur = running.get(row.account_id) ?? { cents: 0, quantity: 0 };
        cur.cents += row.cents;
        cur.quantity += row.quantity;
        running.set(row.account_id, cur);
        next += 1;
      }
      for (const id of [...running.keys()].sort((a, b) => a - b)) {
        const cur = running.get(id)!;
        out.push({ account_id: id, date, cents: cur.cents, quantity: cur.quantity });
      }
    }
    return out;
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
      const rows = await cumulative(dates, false);
      return rows.map((r) => ({ account_id: r.account_id, date: r.date, balance_cents: r.cents }));
    },

    async holdingTotalsAt(dates) {
      const rows = await cumulative(dates, true);
      return rows.map((r) => ({
        account_id: r.account_id,
        date: r.date,
        quantity: r.quantity,
        cost_cents: r.cents,
      }));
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
