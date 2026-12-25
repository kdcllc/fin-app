/** Collections repository: invoice reminders, late-fee links and the estimate email read. */
import type { Database, SqlValue } from "../../db";
import type { InvoiceReminder } from "../business-types";

export interface LateFeeLink {
  /** The late-fee invoice. */
  invoice_id: number;
  /** The invoice it was charged for. */
  late_fee_for_invoice_id: number;
  status: string;
}

export interface EstimateForEmail {
  id: number;
  business_id: number;
  customer_id: number;
  number: string | null;
  total_cents: number;
  valid_until: string | null;
}

export interface CollectionsRepo {
  insertReminder(invoiceId: number, remindedAt: string, note: string | null): Promise<number>;
  getReminder(id: number): Promise<InvoiceReminder | null>;
  /** Newest first (reminded_at desc, id desc). */
  listReminders(invoiceId: number): Promise<InvoiceReminder[]>;
  /** The latest reminder (max reminded_at, ties by max id) of each given invoice. */
  latestReminders(invoiceIds: number[]): Promise<InvoiceReminder[]>;
  /** Every invoice of the business that is a late-fee invoice, with its parent and status. */
  listLateFeeLinks(businessId: number): Promise<LateFeeLink[]>;
  /** The invoice this one is a late fee for (null when it is not a late-fee invoice). */
  getLateFeeFor(invoiceId: number): Promise<number | null>;
  /** True when a non-void late-fee invoice exists for the invoice. */
  hasActiveLateFee(invoiceId: number): Promise<boolean>;
  setLateFeeFor(invoiceId: number, parentInvoiceId: number): Promise<void>;
  getEstimateForEmail(estimateId: number): Promise<EstimateForEmail | null>;
}

const CHUNK = 400;

export function createCollectionsRepo(db: Database): CollectionsRepo {
  return {
    async insertReminder(invoiceId, remindedAt, note) {
      const result = await db.execute(
        "INSERT INTO invoice_reminders (invoice_id, reminded_at, channel, note) VALUES (?, ?, 'email', ?)",
        [invoiceId, remindedAt, note],
      );
      return result.lastInsertId;
    },

    async getReminder(id) {
      const rows = await db.select<InvoiceReminder>(
        "SELECT * FROM invoice_reminders WHERE id = ?",
        [id],
      );
      return rows[0] ?? null;
    },

    listReminders(invoiceId) {
      return db.select<InvoiceReminder>(
        "SELECT * FROM invoice_reminders WHERE invoice_id = ? ORDER BY reminded_at DESC, id DESC",
        [invoiceId],
      );
    },

    async latestReminders(invoiceIds) {
      const out: InvoiceReminder[] = [];
      for (let i = 0; i < invoiceIds.length; i += CHUNK) {
        const chunk = invoiceIds.slice(i, i + CHUNK);
        const marks = chunk.map(() => "?").join(", ");
        const rows = await db.select<InvoiceReminder>(
          `SELECT r.* FROM invoice_reminders r
            WHERE r.invoice_id IN (${marks})
              AND r.id = (SELECT x.id FROM invoice_reminders x WHERE x.invoice_id = r.invoice_id
                           ORDER BY x.reminded_at DESC, x.id DESC LIMIT 1)`,
          chunk as SqlValue[],
        );
        out.push(...rows);
      }
      return out;
    },

    listLateFeeLinks(businessId) {
      return db.select<LateFeeLink>(
        `SELECT id AS invoice_id, late_fee_for_invoice_id, status FROM invoices
          WHERE business_id = ? AND late_fee_for_invoice_id IS NOT NULL`,
        [businessId],
      );
    },

    async getLateFeeFor(invoiceId) {
      const rows = await db.select<{ late_fee_for_invoice_id: number | null }>(
        "SELECT late_fee_for_invoice_id FROM invoices WHERE id = ?",
        [invoiceId],
      );
      return rows[0]?.late_fee_for_invoice_id ?? null;
    },

    async hasActiveLateFee(invoiceId) {
      const rows = await db.select<{ id: number }>(
        "SELECT id FROM invoices WHERE late_fee_for_invoice_id = ? AND status != 'void' LIMIT 1",
        [invoiceId],
      );
      return rows.length > 0;
    },

    async setLateFeeFor(invoiceId, parentInvoiceId) {
      await db.execute("UPDATE invoices SET late_fee_for_invoice_id = ? WHERE id = ?", [
        parentInvoiceId,
        invoiceId,
      ]);
    },

    async getEstimateForEmail(estimateId) {
      const rows = await db.select<EstimateForEmail>(
        "SELECT id, business_id, customer_id, number, total_cents, valid_until FROM estimates WHERE id = ?",
        [estimateId],
      );
      return rows[0] ?? null;
    },
  };
}
