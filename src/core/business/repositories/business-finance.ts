/**
 * Business attribution repository: which accounts belong to a business, per-transaction
 * overrides, category rules, attributed income/expense splits, invoice month totals and tax-line mappings.
 * All SQL for `business_accounts`, `business_transaction_overrides`, `business_category_rules` and `business_tax_lines`
 * lives here. Money is integer cents throughout.
 */
import type { BatchStatement, Database, SqlValue } from "../../db";
import { ValidationError } from "../../errors";
import type {
  AttributedSplitRow,
  BusinessFinanceRepo,
  BusinessTaxLineMapping,
  CategoryRuleRow,
  InvoiceMonthRow,
  TransactionBusinessInfo,
} from "../business-finance-types";

/** Business of a transaction's lowest-id split on a business account (alias `t` = transactions). */
const ACCOUNT_BUSINESS = `(SELECT ba.business_id FROM splits bs
   JOIN business_accounts ba ON ba.account_id = bs.account_id
   WHERE bs.transaction_id = t.id ORDER BY bs.id LIMIT 1)`;

/**
 * Category rule per expense account: the nearest rule on the account or an ancestor.
 * The Uncategorized account is never a base, so it never inherits. Depth is capped so a
 * cycle in account parents ends.
 */
const CATEGORY_RULE_CTE = `WITH RECURSIVE chain(account_id, anc_id, depth) AS (
    SELECT id, id, 0 FROM accounts
     WHERE type = 'EXPENSE' AND (system_role IS NULL OR system_role != 'uncategorized')
    UNION ALL
    SELECT c.account_id, a.parent_id, c.depth + 1 FROM chain c JOIN accounts a ON a.id = c.anc_id
     WHERE a.parent_id IS NOT NULL AND c.depth < 64
  ), cat_rule(account_id, business_id) AS (
    SELECT c.account_id, r.business_id FROM chain c
      JOIN business_category_rules r ON r.account_id = c.anc_id
     WHERE c.depth = (SELECT MIN(c2.depth) FROM chain c2
                        JOIN business_category_rules r2 ON r2.account_id = c2.anc_id
                       WHERE c2.account_id = c.account_id)
     GROUP BY c.account_id
  )`;

/**
 * The one attribution rule, per split (aliases `t` transactions, `o` its override row, `s` the
 * split, `cr` cat_rule on s.account_id, all LEFT JOINed): the override decides; else the
 * category rule of an expense split; else the account rule of the transaction.
 */
const SPLIT_BUSINESS = `(CASE WHEN o.transaction_id IS NOT NULL THEN o.business_id
  WHEN cr.account_id IS NOT NULL THEN cr.business_id ELSE ${ACCOUNT_BUSINESS} END)`;

const SPLIT_SOURCE = `(CASE WHEN o.transaction_id IS NOT NULL THEN 'override'
  WHEN cr.account_id IS NOT NULL THEN 'category' ELSE 'account' END)`;

const ATTRIBUTED_FROM = `FROM transactions t
  JOIN splits s ON s.transaction_id = t.id
  JOIN accounts a ON a.id = s.account_id
  LEFT JOIN business_transaction_overrides o ON o.transaction_id = t.id
  LEFT JOIN cat_rule cr ON cr.account_id = s.account_id`;

/** Integer, half-up share of the invoice tax carried by a payment (alias `p` payments, `i` invoices). */
const PAYMENT_TAX = `(CASE WHEN i.total_cents = 0 THEN 0
  ELSE (2 * p.amount_cents * i.tax_cents + i.total_cents) / (2 * i.total_cents) END)`;

interface CategoryLine {
  split_id: number;
  account_id: number;
  account_name: string;
  business_id: number | null;
}

interface OverrideRow {
  business_id: number | null;
}

export function createBusinessFinanceRepo(db: Database): BusinessFinanceRepo {
  return {
    async listBusinessAccounts(businessId) {
      const rows = await db.select<{ account_id: number }>(
        "SELECT account_id FROM business_accounts WHERE business_id = ? ORDER BY account_id",
        [businessId],
      );
      return rows.map((r) => r.account_id);
    },

    listAllBusinessAccounts() {
      return db.select<{ account_id: number; business_id: number }>(
        "SELECT account_id, business_id FROM business_accounts ORDER BY account_id",
      );
    },

    async setBusinessAccounts(businessId, accountIds) {
      const ids = [...new Set(accountIds)];
      if (ids.length > 0) {
        const marks = ids.map(() => "?").join(", ");
        const taken = await db.select<{ account_id: number; name: string }>(
          `SELECT ba.account_id AS account_id, b.name AS name
             FROM business_accounts ba JOIN businesses b ON b.id = ba.business_id
            WHERE ba.business_id != ? AND ba.account_id IN (${marks}) ORDER BY ba.account_id`,
          [businessId, ...ids],
        );
        if (taken.length > 0) {
          throw new ValidationError(
            `Account ${taken[0].account_id} is already used by the business "${taken[0].name}".`,
          );
        }
      }
      const statements: BatchStatement[] = [
        { sql: "DELETE FROM business_accounts WHERE business_id = ?", params: [businessId] },
        ...ids.map((id) => ({
          sql: "INSERT INTO business_accounts (account_id, business_id) VALUES (?, ?)",
          params: [id, businessId] as SqlValue[],
        })),
      ];
      await db.batch(statements);
    },

    async getTransactionBusiness(transactionId): Promise<TransactionBusinessInfo | null> {
      const exists = await db.select<{ id: number }>("SELECT id FROM transactions WHERE id = ?", [
        transactionId,
      ]);
      if (exists.length === 0) return null;
      const override = await db.select<OverrideRow>(
        "SELECT business_id FROM business_transaction_overrides WHERE transaction_id = ?",
        [transactionId],
      );
      const account = await db.select<{ business_id: number | null }>(
        `SELECT ${ACCOUNT_BUSINESS} AS business_id FROM transactions t WHERE t.id = ?`,
        [transactionId],
      );
      const accountBusiness = account[0]?.business_id ?? null;
      const categoryLines = await db.select<CategoryLine>(
        `${CATEGORY_RULE_CTE}
         SELECT s.id AS split_id, s.account_id AS account_id, a.name AS account_name,
                cr.business_id AS business_id
           FROM splits s JOIN accounts a ON a.id = s.account_id
           JOIN cat_rule cr ON cr.account_id = s.account_id
          WHERE s.transaction_id = ? ORDER BY s.id`,
        [transactionId],
      );
      const overrideValue = override.length === 0 ? undefined : override[0].business_id;
      return {
        transaction_id: transactionId,
        override: overrideValue,
        account_business_id: accountBusiness,
        effective_business_id: overrideValue === undefined ? accountBusiness : overrideValue,
        category_lines: categoryLines,
      };
    },

    async setTransactionOverride(transactionId, businessId) {
      if (businessId === undefined) {
        await db.batch([
          {
            sql: "DELETE FROM business_transaction_overrides WHERE transaction_id = ?",
            params: [transactionId],
          },
        ]);
        return;
      }
      await db.batch([
        {
          sql: "INSERT OR REPLACE INTO business_transaction_overrides (transaction_id, business_id) VALUES (?, ?)",
          params: [transactionId, businessId],
        },
      ]);
    },

    listCategoryRules() {
      return db.select<CategoryRuleRow>(
        "SELECT account_id, business_id FROM business_category_rules ORDER BY account_id",
      );
    },

    async setCategoryRules(changes) {
      if (changes.length === 0) return;
      await db.batch(
        changes.map((c) =>
          c.business_id === undefined
            ? {
                sql: "DELETE FROM business_category_rules WHERE account_id = ?",
                params: [c.account_id] as SqlValue[],
              }
            : {
                sql: "INSERT OR REPLACE INTO business_category_rules (account_id, business_id) VALUES (?, ?)",
                params: [c.account_id, c.business_id] as SqlValue[],
              },
        ),
      );
    },

    async hasCategoryRules(businessId) {
      const rows = await db.select<{ n: number }>(
        "SELECT COUNT(*) AS n FROM business_category_rules WHERE business_id = ?",
        [businessId],
      );
      return (rows[0]?.n ?? 0) > 0;
    },

    async listAttributedSplits(businessId, year) {
      const rows = await db.select<
        Omit<AttributedSplitRow, "is_uncategorized"> & { is_uncategorized: number }
      >(
        `${CATEGORY_RULE_CTE}
         SELECT t.id AS transaction_id, s.id AS split_id, t.date AS date,
                t.payee_id AS payee_id, p.name AS payee_name, t.memo AS memo,
                t.check_number AS check_number, s.account_id AS account_id,
                a.type AS account_type,
                (a.system_role = 'uncategorized') AS is_uncategorized,
                s.amount_cents AS amount_cents,
                COALESCE((SELECT SUM(ip.amount_cents) FROM invoice_payments ip
                           WHERE ip.transaction_id = t.id), 0) AS linked_invoice_cents,
                ${SPLIT_SOURCE} AS source
           ${ATTRIBUTED_FROM}
           LEFT JOIN payees p ON p.id = t.payee_id
          WHERE ${SPLIT_BUSINESS} = ? AND SUBSTR(t.date, 1, 4) = ?
            AND a.type IN ('INCOME', 'EXPENSE')
          ORDER BY t.date, t.id, s.id`,
        [businessId, String(year)],
      );
      return rows.map((r) => ({ ...r, is_uncategorized: r.is_uncategorized === 1 }));
    },

    async listActivityYears(businessId) {
      const rows = await db.select<{ year: string }>(
        `${CATEGORY_RULE_CTE}
         SELECT year FROM (
           SELECT SUBSTR(t.date, 1, 4) AS year
             ${ATTRIBUTED_FROM}
            WHERE ${SPLIT_BUSINESS} = ? AND a.type IN ('INCOME', 'EXPENSE')
           UNION
           SELECT SUBSTR(p.paid_date, 1, 4) FROM invoice_payments p
             JOIN invoices i ON i.id = p.invoice_id WHERE i.business_id = ?
           UNION
           SELECT SUBSTR(i.issue_date, 1, 4) FROM invoices i
            WHERE i.business_id = ? AND i.status = 'sent' AND i.issue_date IS NOT NULL
         ) WHERE year IS NOT NULL ORDER BY year DESC`,
        [businessId, businessId, businessId],
      );
      return rows.map((r) => Number(r.year));
    },

    listCollectedByMonth(businessId, year) {
      return db.select<InvoiceMonthRow>(
        `SELECT SUBSTR(p.paid_date, 1, 7) AS month, SUM(p.amount_cents) AS total_cents,
                SUM(${PAYMENT_TAX}) AS tax_cents
           FROM invoice_payments p JOIN invoices i ON i.id = p.invoice_id
          WHERE i.business_id = ? AND SUBSTR(p.paid_date, 1, 4) = ?
          GROUP BY month ORDER BY month`,
        [businessId, String(year)],
      );
    },

    listInvoicedByMonth(businessId, year) {
      return db.select<InvoiceMonthRow>(
        `SELECT SUBSTR(i.issue_date, 1, 7) AS month,
                SUM(CASE WHEN i.kind = 'credit_note' THEN -i.total_cents ELSE i.total_cents END) AS total_cents,
                SUM(CASE WHEN i.kind = 'credit_note' THEN -i.tax_cents ELSE i.tax_cents END) AS tax_cents
           FROM invoices i
          WHERE i.business_id = ? AND i.status = 'sent' AND SUBSTR(i.issue_date, 1, 4) = ?
          GROUP BY month ORDER BY month`,
        [businessId, String(year)],
      );
    },

    async countUnlinkedPayments(businessId, year) {
      const rows = await db.select<{ count: number; total_cents: number }>(
        `SELECT COUNT(*) AS count, COALESCE(SUM(p.amount_cents), 0) AS total_cents
           FROM invoice_payments p JOIN invoices i ON i.id = p.invoice_id
          WHERE i.business_id = ? AND SUBSTR(p.paid_date, 1, 4) = ? AND p.transaction_id IS NULL`,
        [businessId, String(year)],
      );
      return rows[0] ?? { count: 0, total_cents: 0 };
    },

    listTaxLineMappings(businessId): Promise<BusinessTaxLineMapping[]> {
      return db.select<BusinessTaxLineMapping>(
        "SELECT account_id, line_key FROM business_tax_lines WHERE business_id = ? ORDER BY account_id",
        [businessId],
      );
    },

    async setTaxLineMapping(businessId, accountId, lineKey) {
      if (lineKey === null) {
        await db.batch([
          {
            sql: "DELETE FROM business_tax_lines WHERE business_id = ? AND account_id = ?",
            params: [businessId, accountId],
          },
        ]);
        return;
      }
      await db.batch([
        {
          sql: "INSERT OR REPLACE INTO business_tax_lines (business_id, account_id, line_key) VALUES (?, ?, ?)",
          params: [businessId, accountId, lineKey],
        },
      ]);
    },
  };
}
