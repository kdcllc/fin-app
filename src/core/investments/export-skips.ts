/** Accounts of the Investments module that the export leaves out (core SQL for the module hook). */
import type { Database } from "../db";
import { moduleTablesPresent } from "../module-schema";

export const INVESTMENT_ACCOUNT_SKIP_REASON = "Investment account (not exported)";

export interface InvestmentExportSkipsRepo {
  /**
   * Every account with an `investment_accounts` row plus all its descendants (a brokerage's Cash
   * child holds the splits), each with the skip reason. Empty when the book has no Investments
   * schema.
   */
  list(): Promise<{ id: number; reason: string }[]>;
}

export function createInvestmentExportSkipsRepo(db: Database): InvestmentExportSkipsRepo {
  return {
    async list() {
      if (!(await moduleTablesPresent(db, "investments"))) return [];
      const rows = await db.select<{ id: number }>(
        `WITH RECURSIVE tree(id) AS (
           SELECT account_id FROM investment_accounts
           UNION
           SELECT a.id FROM accounts a JOIN tree ON a.parent_id = tree.id
         )
         SELECT id FROM tree ORDER BY id`,
      );
      return rows.map((r) => ({ id: r.id, reason: INVESTMENT_ACCOUNT_SKIP_REASON }));
    },
  };
}
