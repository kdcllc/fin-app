/** Business reports and statements repository. All SQL for revenue, 1099 and statement data lives here. */
import type { Database } from "../../db";

/** Sums grouped by month and customer; the core folds them into the requested grouping. */
export interface PeriodAmountRow {
  /** `YYYY-MM` */
  month: string;
  customer_id: number;
  customer_name: string;
  cents: number;
  count: number;
}

export interface Reported1099Row {
  customer_id: number;
  customer_name: string;
  reported_cents: number;
}

/** Collected cents and payment count of one customer in a year. */
export interface CustomerCollectedRow {
  customer_id: number;
  customer_name: string;
  collected_cents: number;
  payment_count: number;
}

/** An issued invoice of a year with payment/credit aggregates (tracker layout). */
export interface TrackerInvoiceRow {
  id: number;
  number: string | null;
  issue_date: string | null;
  total_cents: number;
  paid_cents: number;
  credited_cents: number;
  last_paid_date: string | null;
}

/** An issued invoice with its balance components as of a date. */
export interface StatementInvoiceAggregate {
  id: number;
  number: string | null;
  issue_date: string | null;
  due_date: string | null;
  total_cents: number;
  paid_cents: number;
  credited_cents: number;
}

export interface CustomerPaymentRow {
  paid_date: string;
  invoice_number: string | null;
  amount_cents: number;
}

export interface BusinessReportsRepo {
  /** Issued (non-draft, non-void) invoices or credit notes by issue month and customer. */
  listIssuedByMonth(
    businessId: number,
    year: number,
    kind: "invoice" | "credit_note",
  ): Promise<PeriodAmountRow[]>;
  /** Payments of the business's invoices by paid month and customer (any link state). */
  listPaymentsByMonth(businessId: number, year: number): Promise<PeriodAmountRow[]>;
  upsert1099(customerId: number, year: number, reportedCents: number): Promise<void>;
  delete1099(customerId: number, year: number): Promise<void>;
  list1099(businessId: number, year: number): Promise<Reported1099Row[]>;
  listCollectedByCustomer(businessId: number, year: number): Promise<CustomerCollectedRow[]>;
  listTrackerInvoices(businessId: number, year: number): Promise<TrackerInvoiceRow[]>;
  /** Invoices issued on or before `asOf`, payments and credits counted up to `asOf`. */
  listCustomerInvoiceAggregates(
    customerId: number,
    asOf: string,
  ): Promise<StatementInvoiceAggregate[]>;
  /** Payments of any invoice of the customer with `from <= paid_date <= to`, newest first. */
  listCustomerPaymentsBetween(
    customerId: number,
    from: string,
    to: string,
  ): Promise<CustomerPaymentRow[]>;
}

export function createBusinessReportsRepo(db: Database): BusinessReportsRepo {
  return {
    listIssuedByMonth(businessId, year, kind) {
      return db.select<PeriodAmountRow>(
        `SELECT SUBSTR(i.issue_date, 1, 7) AS month, i.customer_id, c.name AS customer_name,
                SUM(i.total_cents) AS cents, COUNT(*) AS count
           FROM invoices i JOIN customers c ON c.id = i.customer_id
          WHERE i.business_id = ? AND i.kind = ? AND i.status = 'sent'
            AND SUBSTR(i.issue_date, 1, 4) = ?
          GROUP BY month, i.customer_id`,
        [businessId, kind, String(year)],
      );
    },
    listPaymentsByMonth(businessId, year) {
      return db.select<PeriodAmountRow>(
        `SELECT SUBSTR(p.paid_date, 1, 7) AS month, i.customer_id, c.name AS customer_name,
                SUM(p.amount_cents) AS cents, COUNT(*) AS count
           FROM invoice_payments p
           JOIN invoices i ON i.id = p.invoice_id
           JOIN customers c ON c.id = i.customer_id
          WHERE i.business_id = ? AND SUBSTR(p.paid_date, 1, 4) = ?
          GROUP BY month, i.customer_id`,
        [businessId, String(year)],
      );
    },
    async upsert1099(customerId, year, reportedCents) {
      await db.execute(
        `INSERT INTO customer_1099 (customer_id, year, reported_cents) VALUES (?, ?, ?)
         ON CONFLICT (customer_id, year)
         DO UPDATE SET reported_cents = excluded.reported_cents, updated_at = datetime('now')`,
        [customerId, year, reportedCents],
      );
    },
    async delete1099(customerId, year) {
      await db.execute("DELETE FROM customer_1099 WHERE customer_id = ? AND year = ?", [
        customerId,
        year,
      ]);
    },
    list1099(businessId, year) {
      return db.select<Reported1099Row>(
        `SELECT r.customer_id, c.name AS customer_name, r.reported_cents
           FROM customer_1099 r JOIN customers c ON c.id = r.customer_id
          WHERE c.business_id = ? AND r.year = ?
          ORDER BY c.name, c.id`,
        [businessId, year],
      );
    },
    listCollectedByCustomer(businessId, year) {
      return db.select<CustomerCollectedRow>(
        `SELECT i.customer_id, c.name AS customer_name,
                SUM(p.amount_cents) AS collected_cents, COUNT(*) AS payment_count
           FROM invoice_payments p
           JOIN invoices i ON i.id = p.invoice_id
           JOIN customers c ON c.id = i.customer_id
          WHERE i.business_id = ? AND SUBSTR(p.paid_date, 1, 4) = ?
          GROUP BY i.customer_id
          ORDER BY c.name, i.customer_id`,
        [businessId, String(year)],
      );
    },
    listTrackerInvoices(businessId, year) {
      return db.select<TrackerInvoiceRow>(
        `SELECT i.id, i.number, i.issue_date, i.total_cents,
                COALESCE((SELECT SUM(p.amount_cents) FROM invoice_payments p
                           WHERE p.invoice_id = i.id), 0) AS paid_cents,
                COALESCE((SELECT SUM(n.total_cents) FROM invoices n
                           WHERE n.credits_invoice_id = i.id AND n.status != 'void'), 0)
                  AS credited_cents,
                (SELECT MAX(p.paid_date) FROM invoice_payments p WHERE p.invoice_id = i.id)
                  AS last_paid_date
           FROM invoices i
          WHERE i.business_id = ? AND i.kind = 'invoice' AND i.status = 'sent'
            AND SUBSTR(i.issue_date, 1, 4) = ?
          ORDER BY i.issue_date, i.id`,
        [businessId, String(year)],
      );
    },
    listCustomerInvoiceAggregates(customerId, asOf) {
      return db.select<StatementInvoiceAggregate>(
        `SELECT i.id, i.number, i.issue_date, i.due_date, i.total_cents,
                COALESCE((SELECT SUM(p.amount_cents) FROM invoice_payments p
                           WHERE p.invoice_id = i.id AND p.paid_date <= ?), 0) AS paid_cents,
                COALESCE((SELECT SUM(n.total_cents) FROM invoices n
                           WHERE n.credits_invoice_id = i.id AND n.status != 'void'
                             AND n.issue_date <= ?), 0) AS credited_cents
           FROM invoices i
          WHERE i.customer_id = ? AND i.kind = 'invoice' AND i.status = 'sent'
            AND i.issue_date <= ?
          ORDER BY i.id`,
        [asOf, asOf, customerId, asOf],
      );
    },
    listCustomerPaymentsBetween(customerId, from, to) {
      return db.select<CustomerPaymentRow>(
        `SELECT p.paid_date, i.number AS invoice_number, p.amount_cents
           FROM invoice_payments p JOIN invoices i ON i.id = p.invoice_id
          WHERE i.customer_id = ? AND p.paid_date >= ? AND p.paid_date <= ?
          ORDER BY p.paid_date DESC, p.id DESC`,
        [customerId, from, to],
      );
    },
  };
}
