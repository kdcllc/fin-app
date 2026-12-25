/**
 * Donated invoices repository: all SQL for `invoice_donations` and `donation_expenses`
 * (migration 0029) and the In-kind giving report reads. Donations never post to the ledger;
 * linked expenses only read `transactions`/`splits`.
 */
import type { Database } from "../../db";
import type { DonationExpense, DonationGiver, InvoiceStoredStatus } from "../business-types";

/** A donation row with its credit note's status and business. */
export interface DonationRecord {
  credit_note_id: number;
  giver: DonationGiver;
  giver_business_id: number | null;
  credit_note_status: InvoiceStoredStatus;
  business_id: number;
}

/** One qualifying donation of a year (credit note not void, target invoice still `sent`). */
export interface DonationReportRow {
  credit_note_id: number;
  credit_note_number: string | null;
  issue_date: string;
  invoice_id: number;
  invoice_number: string | null;
  customer_id: number;
  customer_name: string;
  giver: DonationGiver;
  giver_business_id: number | null;
  amount_cents: number;
  expense_count: number;
  out_of_pocket_cents: number;
}

/** Hourly-line quantity of one donated invoice. */
export interface DonatedInvoiceHoursRow {
  invoice_id: number;
  customer_id: number;
  hours_milli: number;
}

/**
 * Outflow of transaction `t` in positive cents: the money leaving its funding accounts
 * (negative ASSET/LIABILITY splits); when it has none, its positive EXPENSE splits.
 */
const TXN_OUTFLOW = `COALESCE(
  NULLIF((SELECT -SUM(s.amount_cents) FROM splits s JOIN accounts a ON a.id = s.account_id
          WHERE s.transaction_id = t.id AND s.amount_cents < 0
            AND a.type IN ('ASSET', 'LIABILITY')), 0),
  (SELECT SUM(s.amount_cents) FROM splits s JOIN accounts a ON a.id = s.account_id
    WHERE s.transaction_id = t.id AND s.amount_cents > 0 AND a.type = 'EXPENSE'),
  0)`;

/** Donation credit notes (`n`) of a business dated in a year that count, with their invoice (`inv`). */
const QUALIFYING_FROM = `
  FROM invoice_donations d
  JOIN invoices n ON n.id = d.credit_note_id
  JOIN invoices inv ON inv.id = n.credits_invoice_id`;
const QUALIFYING_WHERE = `
  WHERE n.business_id = ? AND n.status = 'sent' AND inv.status = 'sent'
    AND substr(n.issue_date, 1, 4) = ?`;

export interface DonationsRepo {
  insertDonation(
    creditNoteId: number,
    giver: DonationGiver,
    giverBusinessId: number | null,
  ): Promise<void>;
  getDonation(creditNoteId: number): Promise<DonationRecord | null>;
  transactionExists(transactionId: number): Promise<boolean>;
  expenseLinkExists(creditNoteId: number, transactionId: number): Promise<boolean>;
  insertExpenseLink(creditNoteId: number, transactionId: number): Promise<void>;
  /** Returns the number of links removed (0 or 1). */
  deleteExpenseLink(creditNoteId: number, transactionId: number): Promise<number>;
  /** Linked transactions, oldest first. */
  listExpenses(creditNoteId: number): Promise<DonationExpense[]>;
  /** Qualifying donations of the business dated in `year`, by date then credit note id. */
  listReportDonations(businessId: number, year: number): Promise<DonationReportRow[]>;
  /** Hourly quantities of every invoice with a qualifying donation in `year`, each once. */
  listDonatedInvoiceHours(businessId: number, year: number): Promise<DonatedInvoiceHoursRow[]>;
}

const yearText = (year: number): string => String(year).padStart(4, "0");

export function createDonationsRepo(db: Database): DonationsRepo {
  return {
    async insertDonation(creditNoteId, giver, giverBusinessId) {
      await db.execute(
        "INSERT INTO invoice_donations (credit_note_id, giver, giver_business_id) VALUES (?, ?, ?)",
        [creditNoteId, giver, giverBusinessId],
      );
    },

    async getDonation(creditNoteId) {
      const rows = await db.select<DonationRecord>(
        `SELECT d.credit_note_id, d.giver, d.giver_business_id,
                n.status AS credit_note_status, n.business_id
           FROM invoice_donations d JOIN invoices n ON n.id = d.credit_note_id
          WHERE d.credit_note_id = ?`,
        [creditNoteId],
      );
      return rows[0] ?? null;
    },

    async transactionExists(transactionId) {
      const rows = await db.select<{ n: number }>(
        "SELECT COUNT(*) AS n FROM transactions WHERE id = ?",
        [transactionId],
      );
      return (rows[0]?.n ?? 0) > 0;
    },

    async expenseLinkExists(creditNoteId, transactionId) {
      const rows = await db.select<{ n: number }>(
        "SELECT COUNT(*) AS n FROM donation_expenses WHERE credit_note_id = ? AND transaction_id = ?",
        [creditNoteId, transactionId],
      );
      return (rows[0]?.n ?? 0) > 0;
    },

    async insertExpenseLink(creditNoteId, transactionId) {
      await db.execute(
        "INSERT INTO donation_expenses (credit_note_id, transaction_id) VALUES (?, ?)",
        [creditNoteId, transactionId],
      );
    },

    async deleteExpenseLink(creditNoteId, transactionId) {
      const result = await db.execute(
        "DELETE FROM donation_expenses WHERE credit_note_id = ? AND transaction_id = ?",
        [creditNoteId, transactionId],
      );
      return result.rowsAffected;
    },

    listExpenses(creditNoteId) {
      return db.select<DonationExpense>(
        `SELECT t.id AS transaction_id, t.date, p.name AS payee_name, t.memo,
                ${TXN_OUTFLOW} AS amount_cents
           FROM donation_expenses e
           JOIN transactions t ON t.id = e.transaction_id
           LEFT JOIN payees p ON p.id = t.payee_id
          WHERE e.credit_note_id = ?
          ORDER BY t.date, t.id`,
        [creditNoteId],
      );
    },

    listReportDonations(businessId, year) {
      return db.select<DonationReportRow>(
        `SELECT n.id AS credit_note_id, n.number AS credit_note_number, n.issue_date,
                inv.id AS invoice_id, inv.number AS invoice_number,
                n.customer_id, c.name AS customer_name,
                d.giver, d.giver_business_id, n.total_cents AS amount_cents,
                (SELECT COUNT(*) FROM donation_expenses e WHERE e.credit_note_id = n.id)
                  AS expense_count,
                COALESCE((SELECT SUM(${TXN_OUTFLOW}) FROM donation_expenses e
                            JOIN transactions t ON t.id = e.transaction_id
                          WHERE e.credit_note_id = n.id), 0) AS out_of_pocket_cents
         ${QUALIFYING_FROM}
         JOIN customers c ON c.id = n.customer_id
         ${QUALIFYING_WHERE}
         ORDER BY n.issue_date, n.id`,
        [businessId, yearText(year)],
      );
    },

    listDonatedInvoiceHours(businessId, year) {
      return db.select<DonatedInvoiceHoursRow>(
        `SELECT x.id AS invoice_id, x.customer_id,
                COALESCE((SELECT SUM(l.quantity_milli) FROM invoice_lines l
                           WHERE l.invoice_id = x.id AND l.kind = 'hourly'), 0) AS hours_milli
           FROM invoices x
          WHERE x.id IN (SELECT inv.id ${QUALIFYING_FROM} ${QUALIFYING_WHERE})
          ORDER BY x.id`,
        [businessId, yearText(year)],
      );
    },
  };
}
