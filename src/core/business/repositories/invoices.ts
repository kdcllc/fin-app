/**
 * Invoices, lines and documents repository. All SQL for those tables lives here
 * (plus read-only aggregates over `invoice_payments`; payment writes belong to task 04).
 */
import type { BatchStatement, Database, SqlValue } from "../../db";
import type {
  CreditNoteRow,
  DonationGiver,
  Invoice,
  InvoiceDocument,
  InvoiceFilter,
  InvoiceLine,
  InvoicePayment,
  NewInvoiceDocument,
} from "../business-types";

/** Column -> value map; only whitelisted columns are written. */
export type InvoiceFieldMap = Record<string, SqlValue | undefined>;

const INVOICE_COLUMNS = [
  "business_id",
  "customer_id",
  "kind",
  "number",
  "status",
  "issue_date",
  "due_date",
  "period_start",
  "period_end",
  "hourly_rate_cents",
  "tax_rate_bp",
  "discount_kind",
  "discount_value",
  "subtotal_cents",
  "discount_cents",
  "tax_cents",
  "total_cents",
  "notes",
  "terms_text",
  "credits_invoice_id",
  "credit_reason",
  "source",
  "source_ref",
  "sent_at",
  "voided_at",
  "void_reason",
  "recurring_schedule_id",
  "late_fee_for_invoice_id",
] as const;

/** A payment with its linked ledger deposit (all null when the payment is unlinked). */
export interface InvoicePaymentWithDeposit extends InvoicePayment {
  deposit_date: string | null;
  deposit_account_id: number | null;
  deposit_account_name: string | null;
}

/** A line ready to store (amount already computed). */
export interface StoredLine {
  kind: InvoiceLine["kind"];
  service_date: string | null;
  description: string;
  quantity_milli: number;
  unit_price_cents: number;
  amount_cents: number;
  taxable: boolean;
}

/** Invoice row plus aggregates used for balances. */
export interface InvoiceRow extends Invoice {
  customer_name: string;
  paid_cents: number;
  /** Non-void credit notes, donations included. */
  credited_cents: number;
  /** Non-void donation credit notes (a part of `credited_cents`). */
  donated_cents: number;
}

type LineRow = Omit<InvoiceLine, "taxable"> & { taxable: number };

/** A raw row carries `is_donation` (0/1); `withReadReason` folds it into `credit_reason`. */
type RawReason<T> = T & { is_donation: number };

/** A donation credit note is stored as `'credit'` and reads as `"donation"`. */
const IS_DONATION = `EXISTS (SELECT 1 FROM invoice_donations dn WHERE dn.credit_note_id = i.id)`;

const ROW_SELECT = `
  SELECT i.*, c.name AS customer_name,
    COALESCE((SELECT SUM(p.amount_cents) FROM invoice_payments p WHERE p.invoice_id = i.id), 0)
      AS paid_cents,
    COALESCE((SELECT SUM(n.total_cents) FROM invoices n
              WHERE n.credits_invoice_id = i.id AND n.status != 'void'), 0) AS credited_cents,
    COALESCE((SELECT SUM(n.total_cents) FROM invoices n
                JOIN invoice_donations d ON d.credit_note_id = n.id
              WHERE n.credits_invoice_id = i.id AND n.status != 'void'), 0) AS donated_cents,
    ${IS_DONATION} AS is_donation
  FROM invoices i JOIN customers c ON c.id = i.customer_id`;

function withReadReason<T extends Invoice>(row: RawReason<T>): T {
  const { is_donation: isDonation, ...rest } = row;
  const out = rest as unknown as T;
  return isDonation ? { ...out, credit_reason: "donation" } : out;
}

type CreditNoteRaw = RawReason<Invoice> & {
  donation_giver: DonationGiver | null;
  donation_giver_business_id: number | null;
};

function toCreditNoteRow(row: CreditNoteRaw): CreditNoteRow {
  const { donation_giver: giver, donation_giver_business_id: giverBusinessId, ...rest } = row;
  return {
    ...withReadReason(rest),
    donation: giver === null ? null : { giver, giver_business_id: giverBusinessId },
  };
}

function pickColumns(fields: InvoiceFieldMap): { cols: string[]; values: SqlValue[] } {
  const cols: string[] = [];
  const values: SqlValue[] = [];
  for (const col of INVOICE_COLUMNS) {
    const value = fields[col];
    if (value === undefined) continue;
    cols.push(col);
    values.push(value);
  }
  return { cols, values };
}

function toLine(row: LineRow): InvoiceLine {
  return { ...row, taxable: row.taxable === 1 };
}

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, "\\$&");
}

export interface InvoicesRepo {
  insertInvoice(fields: InvoiceFieldMap): Promise<number>;
  updateInvoice(id: number, fields: InvoiceFieldMap): Promise<void>;
  getInvoice(id: number): Promise<Invoice | null>;
  /** Header plus customer name and paid / credited aggregates. */
  getInvoiceRow(id: number): Promise<InvoiceRow | null>;
  /** Rows for a business (filters: customer, issue year, number/customer text). */
  listInvoiceRows(
    filter: Pick<InvoiceFilter, "business_id" | "customer_id" | "year" | "text">,
  ): Promise<InvoiceRow[]>;
  /** Deletes the invoice with its lines and custom fields. */
  deleteInvoice(id: number): Promise<void>;
  /** One batch (atomic): delete the invoice's lines, insert the new set in order. */
  replaceLines(invoiceId: number, lines: StoredLine[]): Promise<void>;
  listLines(invoiceId: number): Promise<InvoiceLine[]>;
  /** Credit notes on the invoice (any status), with their donation details when donated. */
  listCreditNotes(invoiceId: number): Promise<CreditNoteRow[]>;
  /**
   * Payments with the linked deposit: the transaction's split on one of the business's deposit
   * accounts when present, otherwise its positive ASSET split.
   */
  listPayments(invoiceId: number): Promise<InvoicePaymentWithDeposit[]>;
  /** Number of payments linked to the invoice. */
  countPayments(invoiceId: number): Promise<number>;
  /** Number of credit notes (any status) that credit the invoice. */
  countCreditNotes(invoiceId: number): Promise<number>;
  /** Whether a recurring schedule uses the invoice as its source. */
  hasRecurringSource(invoiceId: number): Promise<boolean>;
  /**
   * Whether `path` is referenced by an `invoice_documents` row of another invoice or by any
   * `estimate_documents` row.
   */
  isDocumentPathShared(path: string, excludeInvoiceId: number): Promise<boolean>;
  /** Newest first. */
  listDocuments(invoiceId: number): Promise<InvoiceDocument[]>;
  insertDocument(invoiceId: number, doc: NewInvoiceDocument): Promise<void>;
  /** One document of the invoice, or null when the id is missing or belongs to another invoice. */
  getDocument(invoiceId: number, docId: number): Promise<InvoiceDocument | null>;
  deleteDocument(docId: number): Promise<void>;
  /**
   * Sets `emailed_at` on every unemailed pdf/xlsx row whose `archived_path` is in `paths`;
   * returns the rows changed.
   */
  markDocumentsEmailed(paths: string[], at: string): Promise<number>;
  /**
   * Whether any OTHER document row (of either table, other versions of the same parent included)
   * has the same `archived_path` or the same `sha256`. `table` and `docId` name the row itself.
   */
  isArchivedFileUsedElsewhere(
    table: "invoice_documents" | "estimate_documents",
    docId: number,
    path: string,
    sha256: string,
  ): Promise<boolean>;
  /** Whether the business already uses `number`, optionally ignoring one invoice. */
  numberExists(businessId: number, number: string, excludeId?: number): Promise<boolean>;
  /** The subset of `numbers` already used by the business. */
  findExistingNumbers(businessId: number, numbers: string[]): Promise<string[]>;
}

export function createInvoicesRepo(db: Database): InvoicesRepo {
  return {
    async insertInvoice(fields) {
      const { cols, values } = pickColumns(fields);
      const result = await db.execute(
        `INSERT INTO invoices (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
        values,
      );
      return result.lastInsertId;
    },

    async updateInvoice(id, fields) {
      const { cols, values } = pickColumns(fields);
      const sets = [...cols.map((col) => `${col} = ?`), "updated_at = datetime('now')"];
      await db.execute(`UPDATE invoices SET ${sets.join(", ")} WHERE id = ?`, [...values, id]);
    },

    async getInvoice(id) {
      const rows = await db.select<RawReason<Invoice>>(
        `SELECT i.*, ${IS_DONATION} AS is_donation FROM invoices i WHERE i.id = ?`,
        [id],
      );
      return rows[0] ? withReadReason(rows[0]) : null;
    },

    async getInvoiceRow(id) {
      const rows = await db.select<RawReason<InvoiceRow>>(`${ROW_SELECT} WHERE i.id = ?`, [id]);
      return rows[0] ? withReadReason(rows[0]) : null;
    },

    async listInvoiceRows(filter) {
      const where = ["i.business_id = ?"];
      const params: SqlValue[] = [filter.business_id];
      if (filter.customer_id !== undefined) {
        where.push("i.customer_id = ?");
        params.push(filter.customer_id);
      }
      if (filter.year !== undefined && filter.year !== null) {
        where.push("substr(i.issue_date, 1, 4) = ?");
        params.push(String(filter.year).padStart(4, "0"));
      }
      const text = filter.text?.trim();
      if (text) {
        const like = `%${escapeLike(text)}%`;
        where.push("(i.number LIKE ? ESCAPE '\\' OR c.name LIKE ? ESCAPE '\\')");
        params.push(like, like);
      }
      const rows = await db.select<RawReason<InvoiceRow>>(
        `${ROW_SELECT} WHERE ${where.join(" AND ")}
         ORDER BY i.issue_date DESC, i.number DESC, i.id DESC`,
        params,
      );
      return rows.map(withReadReason);
    },

    async deleteInvoice(id) {
      await db.batch([
        { sql: "DELETE FROM invoice_lines WHERE invoice_id = ?", params: [id] },
        { sql: "DELETE FROM custom_fields WHERE invoice_id = ?", params: [id] },
        { sql: "DELETE FROM invoices WHERE id = ?", params: [id] },
      ]);
    },

    async replaceLines(invoiceId, lines) {
      const statements: BatchStatement[] = [
        { sql: "DELETE FROM invoice_lines WHERE invoice_id = ?", params: [invoiceId] },
        ...lines.map((line, index) => ({
          sql: `INSERT INTO invoice_lines
                  (invoice_id, sort_order, kind, service_date, description, quantity_milli,
                   unit_price_cents, amount_cents, taxable)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          params: [
            invoiceId,
            index,
            line.kind,
            line.service_date,
            line.description,
            line.quantity_milli,
            line.unit_price_cents,
            line.amount_cents,
            line.taxable ? 1 : 0,
          ] as SqlValue[],
        })),
      ];
      await db.batch(statements);
    },

    async listLines(invoiceId) {
      const rows = await db.select<LineRow>(
        "SELECT * FROM invoice_lines WHERE invoice_id = ? ORDER BY sort_order, id",
        [invoiceId],
      );
      return rows.map(toLine);
    },

    async listCreditNotes(invoiceId) {
      const rows = await db.select<CreditNoteRaw>(
        `SELECT i.*, (d.credit_note_id IS NOT NULL) AS is_donation,
                d.giver AS donation_giver, d.giver_business_id AS donation_giver_business_id
           FROM invoices i LEFT JOIN invoice_donations d ON d.credit_note_id = i.id
          WHERE i.credits_invoice_id = ? ORDER BY i.id`,
        [invoiceId],
      );
      return rows.map(toCreditNoteRow);
    },

    listPayments(invoiceId) {
      return db.select<InvoicePaymentWithDeposit>(
        `SELECT x.*, a.name AS deposit_account_name
         FROM (
           SELECT p.*, t.date AS deposit_date,
             COALESCE(
               (SELECT s.account_id FROM splits s
                  JOIN business_deposit_accounts d ON d.account_id = s.account_id
                   AND d.business_id = (SELECT business_id FROM invoices WHERE id = p.invoice_id)
                 WHERE s.transaction_id = t.id ORDER BY s.id LIMIT 1),
               (SELECT s.account_id FROM splits s JOIN accounts sa ON sa.id = s.account_id
                 WHERE s.transaction_id = t.id AND s.amount_cents > 0 AND sa.type = 'ASSET'
                 ORDER BY s.id LIMIT 1)
             ) AS deposit_account_id
           FROM invoice_payments p
           LEFT JOIN transactions t ON t.id = p.transaction_id
           WHERE p.invoice_id = ?
         ) x
         LEFT JOIN accounts a ON a.id = x.deposit_account_id
         ORDER BY x.paid_date, x.id`,
        [invoiceId],
      );
    },

    async countPayments(invoiceId) {
      const rows = await db.select<{ n: number }>(
        "SELECT COUNT(*) AS n FROM invoice_payments WHERE invoice_id = ?",
        [invoiceId],
      );
      return rows[0]?.n ?? 0;
    },

    async countCreditNotes(invoiceId) {
      const rows = await db.select<{ n: number }>(
        "SELECT COUNT(*) AS n FROM invoices WHERE credits_invoice_id = ?",
        [invoiceId],
      );
      return rows[0]?.n ?? 0;
    },

    async hasRecurringSource(invoiceId) {
      const rows = await db.select<{ n: number }>(
        "SELECT COUNT(*) AS n FROM recurring_schedules WHERE source_invoice_id = ?",
        [invoiceId],
      );
      return (rows[0]?.n ?? 0) > 0;
    },

    async isDocumentPathShared(path, excludeInvoiceId) {
      const rows = await db.select<{ n: number }>(
        `SELECT (SELECT COUNT(*) FROM invoice_documents
                  WHERE archived_path = ? AND invoice_id != ?)
              + (SELECT COUNT(*) FROM estimate_documents WHERE archived_path = ?) AS n`,
        [path, excludeInvoiceId, path],
      );
      return (rows[0]?.n ?? 0) > 0;
    },

    listDocuments(invoiceId) {
      return db.select<InvoiceDocument>(
        "SELECT * FROM invoice_documents WHERE invoice_id = ? ORDER BY created_at DESC, id DESC",
        [invoiceId],
      );
    },

    async getDocument(invoiceId, docId) {
      const rows = await db.select<InvoiceDocument>(
        "SELECT * FROM invoice_documents WHERE id = ? AND invoice_id = ?",
        [docId, invoiceId],
      );
      return rows[0] ?? null;
    },

    async deleteDocument(docId) {
      await db.execute("DELETE FROM invoice_documents WHERE id = ?", [docId]);
    },

    async markDocumentsEmailed(paths, at) {
      let changed = 0;
      for (const path of new Set(paths)) {
        const result = await db.execute(
          `UPDATE invoice_documents SET emailed_at = ?
            WHERE archived_path = ? AND kind IN ('pdf', 'xlsx') AND emailed_at IS NULL`,
          [at, path],
        );
        changed += result.rowsAffected;
      }
      return changed;
    },

    async isArchivedFileUsedElsewhere(table, docId, path, sha256) {
      const invoiceSkip = table === "invoice_documents" ? docId : -1;
      const estimateSkip = table === "estimate_documents" ? docId : -1;
      const rows = await db.select<{ n: number }>(
        `SELECT (SELECT COUNT(*) FROM invoice_documents
                  WHERE id != ? AND (archived_path = ? OR sha256 = ?))
              + (SELECT COUNT(*) FROM estimate_documents
                  WHERE id != ? AND (archived_path = ? OR sha256 = ?)) AS n`,
        [invoiceSkip, path, sha256, estimateSkip, path, sha256],
      );
      return (rows[0]?.n ?? 0) > 0;
    },

    async insertDocument(invoiceId, doc) {
      await db.execute(
        `INSERT INTO invoice_documents
           (invoice_id, kind, archived_path, sha256, version, original_name, spec_sha256)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          invoiceId,
          doc.kind,
          doc.archived_path,
          doc.sha256,
          doc.version,
          doc.original_name,
          doc.spec_sha256,
        ],
      );
    },

    async numberExists(businessId, number, excludeId) {
      const rows = await db.select<{ n: number }>(
        "SELECT COUNT(*) AS n FROM invoices WHERE business_id = ? AND number = ? AND id != ?",
        [businessId, number, excludeId ?? -1],
      );
      return (rows[0]?.n ?? 0) > 0;
    },

    async findExistingNumbers(businessId, numbers) {
      const unique = [...new Set(numbers)];
      const found: string[] = [];
      for (let start = 0; start < unique.length; start += 500) {
        const chunk = unique.slice(start, start + 500);
        const rows = await db.select<{ number: string }>(
          `SELECT number FROM invoices WHERE business_id = ?
             AND number IN (${chunk.map(() => "?").join(", ")})`,
          [businessId, ...chunk],
        );
        found.push(...rows.map((row) => row.number));
      }
      return found;
    },
  };
}
