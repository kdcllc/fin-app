/**
 * Invoice payments and deposit-ignore repository. All SQL for those tables lives here, plus the
 * read-only ledger queries that find deposits. Ledger transactions and splits are never written.
 */
import type { Database, SqlValue } from "../../db";
import type { InvoicePayment, PaymentRecordSource, UnlinkedPayment } from "../business-types";

/** A deposit (positive split on a business deposit account) with what is still unallocated. */
export interface DepositRow {
  transaction_id: number;
  date: string;
  account_id: number;
  account_name: string;
  payee_name: string | null;
  memo: string | null;
  check_number: string | null;
  amount_cents: number;
  remaining_cents: number;
  ignored: boolean;
}

export interface DepositQuery {
  from?: string;
  to?: string;
  /** Restrict to one transaction. */
  transactionId?: number;
  /** Include deposits whose remaining is 0 or less (default: only remaining > 0). */
  includeSpent?: boolean;
}

export interface NewPaymentRow {
  invoice_id: number;
  transaction_id: number | null;
  amount_cents: number;
  paid_date: string;
  source: PaymentRecordSource;
  note: string | null;
}

export interface InvoicePaymentsRepo {
  /** Deposits of one business, oldest first; `ignored` flags `invoice_deposit_ignores` rows. */
  listDeposits(businessId: number, query?: DepositQuery): Promise<DepositRow[]>;
  insertPayment(row: NewPaymentRow): Promise<number>;
  getPayment(id: number): Promise<InvoicePayment | null>;
  /** Whether the invoice already has a payment linked to the transaction. */
  paymentExists(invoiceId: number, transactionId: number): Promise<boolean>;
  setPaymentTransaction(id: number, transactionId: number | null): Promise<void>;
  deletePayment(id: number): Promise<void>;
  /** Payments with no ledger transaction, for the invoices of one business. */
  listUnlinkedPayments(businessId: number): Promise<UnlinkedPayment[]>;
  transactionExists(transactionId: number): Promise<boolean>;
  upsertIgnore(transactionId: number, reason: string | null): Promise<void>;
  deleteIgnore(transactionId: number): Promise<void>;
  /**
   * Non-archived businesses whose deposit accounts receive a positive split of the transaction,
   * default business first, then by name, then by id; empty when it is no business's deposit.
   */
  listDepositBusinesses(
    transactionId: number,
  ): Promise<{ business_id: number; business_name: string }[]>;
}

interface DepositSqlRow extends Omit<DepositRow, "ignored"> {
  ignored: number;
}

export function createInvoicePaymentsRepo(db: Database): InvoicePaymentsRepo {
  return {
    async listDeposits(businessId, query = {}) {
      const params: SqlValue[] = [businessId];
      const inner: string[] = [];
      if (query.from !== undefined) {
        inner.push("AND t.date >= ?");
        params.push(query.from);
      }
      if (query.to !== undefined) {
        inner.push("AND t.date <= ?");
        params.push(query.to);
      }
      if (query.transactionId !== undefined) {
        inner.push("AND t.id = ?");
        params.push(query.transactionId);
      }
      const rows = await db.select<DepositSqlRow>(
        `SELECT x.transaction_id, x.date, x.account_id, a.name AS account_name,
                p.name AS payee_name, x.memo, x.check_number, x.amount_cents, x.remaining_cents,
                CASE WHEN ig.transaction_id IS NULL THEN 0 ELSE 1 END AS ignored
         FROM (
           SELECT t.id AS transaction_id, t.date AS date, t.payee_id AS payee_id, t.memo AS memo, t.check_number AS check_number,
                  MIN(s.account_id) AS account_id, SUM(s.amount_cents) AS amount_cents,
                  SUM(s.amount_cents) - COALESCE(
                    (SELECT SUM(ip.amount_cents) FROM invoice_payments ip
                      WHERE ip.transaction_id = t.id), 0) AS remaining_cents
           FROM splits s JOIN transactions t ON t.id = s.transaction_id
           WHERE s.amount_cents > 0
             AND s.account_id IN
               (SELECT d.account_id FROM business_deposit_accounts d WHERE d.business_id = ?)
             ${inner.join(" ")}
           GROUP BY t.id
         ) x
         JOIN accounts a ON a.id = x.account_id
         LEFT JOIN payees p ON p.id = x.payee_id
         LEFT JOIN invoice_deposit_ignores ig ON ig.transaction_id = x.transaction_id
         ${query.includeSpent ? "" : "WHERE x.remaining_cents > 0"}
         ORDER BY x.date, x.transaction_id`,
        params,
      );
      return rows.map((row) => ({ ...row, ignored: row.ignored === 1 }));
    },

    async insertPayment(row) {
      const result = await db.execute(
        `INSERT INTO invoice_payments
           (invoice_id, transaction_id, amount_cents, paid_date, source, note)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [row.invoice_id, row.transaction_id, row.amount_cents, row.paid_date, row.source, row.note],
      );
      return result.lastInsertId;
    },

    async getPayment(id) {
      const rows = await db.select<InvoicePayment>("SELECT * FROM invoice_payments WHERE id = ?", [
        id,
      ]);
      return rows[0] ?? null;
    },

    async paymentExists(invoiceId, transactionId) {
      const rows = await db.select<{ n: number }>(
        "SELECT COUNT(*) AS n FROM invoice_payments WHERE invoice_id = ? AND transaction_id = ?",
        [invoiceId, transactionId],
      );
      return (rows[0]?.n ?? 0) > 0;
    },

    async setPaymentTransaction(id, transactionId) {
      await db.execute("UPDATE invoice_payments SET transaction_id = ? WHERE id = ?", [
        transactionId,
        id,
      ]);
    },

    async deletePayment(id) {
      await db.execute("DELETE FROM invoice_payments WHERE id = ?", [id]);
    },

    listUnlinkedPayments(businessId) {
      return db.select<UnlinkedPayment>(
        `SELECT p.id AS payment_id, p.invoice_id, i.number AS invoice_number, i.customer_id,
                c.name AS customer_name, p.amount_cents, p.paid_date, p.source, p.note
         FROM invoice_payments p
         JOIN invoices i ON i.id = p.invoice_id
         JOIN customers c ON c.id = i.customer_id
         WHERE p.transaction_id IS NULL AND i.business_id = ?
         ORDER BY p.paid_date, p.id`,
        [businessId],
      );
    },

    async transactionExists(transactionId) {
      const rows = await db.select<{ n: number }>(
        "SELECT COUNT(*) AS n FROM transactions WHERE id = ?",
        [transactionId],
      );
      return (rows[0]?.n ?? 0) > 0;
    },

    async upsertIgnore(transactionId, reason) {
      await db.execute(
        `INSERT INTO invoice_deposit_ignores (transaction_id, reason) VALUES (?, ?)
         ON CONFLICT (transaction_id) DO UPDATE SET reason = excluded.reason`,
        [transactionId, reason],
      );
    },

    async deleteIgnore(transactionId) {
      await db.execute("DELETE FROM invoice_deposit_ignores WHERE transaction_id = ?", [
        transactionId,
      ]);
    },

    listDepositBusinesses(transactionId) {
      return db.select<{ business_id: number; business_name: string }>(
        `SELECT b.id AS business_id, b.name AS business_name
         FROM businesses b
         WHERE b.archived = 0
           AND EXISTS (
             SELECT 1 FROM splits s
             JOIN business_deposit_accounts d ON d.account_id = s.account_id
             WHERE d.business_id = b.id AND s.transaction_id = ? AND s.amount_cents > 0
           )
         ORDER BY b.is_default DESC, b.name, b.id`,
        [transactionId],
      );
    },
  };
}
