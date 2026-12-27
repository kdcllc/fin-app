/**
 * Estimates, estimate lines / custom fields / documents repository. All SQL for the estimate
 * tables lives here, plus the estimate series counter on `businesses`.
 */
import type { BatchStatement, Database, SqlValue } from "../../db";
import type {
  Estimate,
  EstimateCustomField,
  EstimateDocument,
  EstimateFilter,
  EstimateLine,
  NewCustomField,
  NewEstimateDocument,
} from "../business-types";
import type { StoredLine } from "./invoices";

/** Column -> value map; only whitelisted columns are written. */
export type EstimateFieldMap = Record<string, SqlValue | undefined>;

const ESTIMATE_COLUMNS = [
  "business_id",
  "customer_id",
  "number",
  "status",
  "issue_date",
  "valid_until",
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
  "converted_invoice_id",
  "sent_at",
  "accepted_at",
  "declined_at",
] as const;

/** Estimate row plus the customer's name. */
export interface EstimateRow extends Estimate {
  customer_name: string;
}

type LineRow = Omit<EstimateLine, "taxable"> & { taxable: number };
type CustomFieldRow = Omit<EstimateCustomField, "print_on_invoice"> & { print_on_invoice: number };

const ROW_SELECT = `
  SELECT e.*, c.name AS customer_name
  FROM estimates e JOIN customers c ON c.id = e.customer_id`;

function pickColumns(fields: EstimateFieldMap): { cols: string[]; values: SqlValue[] } {
  const cols: string[] = [];
  const values: SqlValue[] = [];
  for (const col of ESTIMATE_COLUMNS) {
    const value = fields[col];
    if (value === undefined) continue;
    cols.push(col);
    values.push(value);
  }
  return { cols, values };
}

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, "\\$&");
}

export interface EstimatesRepo {
  insertEstimate(fields: EstimateFieldMap): Promise<number>;
  updateEstimate(id: number, fields: EstimateFieldMap): Promise<void>;
  /** Header plus the customer's name. */
  getEstimateRow(id: number): Promise<EstimateRow | null>;
  /**
   * Rows for a business (filters: customer, issue year, number/customer text). Drafts first
   * (id desc), then the rest by issue date desc, id desc.
   */
  listEstimateRows(
    filter: Pick<EstimateFilter, "business_id" | "customer_id" | "year" | "text">,
  ): Promise<EstimateRow[]>;
  /** Deletes the estimate; lines, custom fields and documents cascade. */
  deleteEstimate(id: number): Promise<void>;
  /** One batch (atomic): delete the estimate's lines, insert the new set in order. */
  replaceLines(estimateId: number, lines: StoredLine[]): Promise<void>;
  listLines(estimateId: number): Promise<EstimateLine[]>;
  /** One batch (atomic): delete the estimate's custom fields, insert the new set. */
  replaceCustomFields(estimateId: number, fields: NewCustomField[]): Promise<void>;
  listCustomFields(estimateId: number): Promise<EstimateCustomField[]>;
  /** Newest first. */
  listDocuments(estimateId: number): Promise<EstimateDocument[]>;
  insertDocument(estimateId: number, doc: NewEstimateDocument): Promise<void>;
  /** One document of the estimate, or null when the id is missing or belongs to another estimate. */
  getDocument(estimateId: number, docId: number): Promise<EstimateDocument | null>;
  deleteDocument(docId: number): Promise<void>;
  /**
   * Sets `emailed_at` on every unemailed pdf/xlsx row whose `archived_path` is in `paths`;
   * returns the rows changed.
   */
  markDocumentsEmailed(paths: string[], at: string): Promise<number>;
  /** Whether the business already uses `number` for an estimate. */
  numberExists(businessId: number, number: string): Promise<boolean>;
  /**
   * Raises the estimate series counter, never lowers it. With `resetYearly` a later year always
   * raises (the counter restarts for it); within the stored year only a higher sequence raises.
   */
  raiseNextSeq(businessId: number, seq: number, year: number, resetYearly: boolean): Promise<void>;
}

export function createEstimatesRepo(db: Database): EstimatesRepo {
  return {
    async insertEstimate(fields) {
      const { cols, values } = pickColumns(fields);
      const result = await db.execute(
        `INSERT INTO estimates (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
        values,
      );
      return result.lastInsertId;
    },

    async updateEstimate(id, fields) {
      const { cols, values } = pickColumns(fields);
      const sets = [...cols.map((col) => `${col} = ?`), "updated_at = datetime('now')"];
      await db.execute(`UPDATE estimates SET ${sets.join(", ")} WHERE id = ?`, [...values, id]);
    },

    async getEstimateRow(id) {
      const rows = await db.select<EstimateRow>(`${ROW_SELECT} WHERE e.id = ?`, [id]);
      return rows[0] ?? null;
    },

    async listEstimateRows(filter) {
      const where = ["e.business_id = ?"];
      const params: SqlValue[] = [filter.business_id];
      if (filter.customer_id !== undefined && filter.customer_id !== null) {
        where.push("e.customer_id = ?");
        params.push(filter.customer_id);
      }
      if (filter.year !== undefined && filter.year !== null) {
        where.push("substr(e.issue_date, 1, 4) = ?");
        params.push(String(filter.year).padStart(4, "0"));
      }
      const text = filter.text?.trim();
      if (text) {
        const like = `%${escapeLike(text)}%`;
        where.push("(e.number LIKE ? ESCAPE '\\' OR c.name LIKE ? ESCAPE '\\')");
        params.push(like, like);
      }
      return db.select<EstimateRow>(
        `${ROW_SELECT} WHERE ${where.join(" AND ")}
         ORDER BY CASE WHEN e.status = 'draft' THEN 0 ELSE 1 END,
                  CASE WHEN e.status = 'draft' THEN NULL ELSE e.issue_date END DESC,
                  e.id DESC`,
        params,
      );
    },

    async deleteEstimate(id) {
      await db.execute("DELETE FROM estimates WHERE id = ?", [id]);
    },

    async replaceLines(estimateId, lines) {
      const statements: BatchStatement[] = [
        { sql: "DELETE FROM estimate_lines WHERE estimate_id = ?", params: [estimateId] },
        ...lines.map((line, index) => ({
          sql: `INSERT INTO estimate_lines
                  (estimate_id, sort_order, kind, service_date, description, quantity_milli,
                   unit_price_cents, amount_cents, taxable)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          params: [
            estimateId,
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

    async listLines(estimateId) {
      const rows = await db.select<LineRow>(
        "SELECT * FROM estimate_lines WHERE estimate_id = ? ORDER BY sort_order, id",
        [estimateId],
      );
      return rows.map((row) => ({ ...row, taxable: row.taxable === 1 }));
    },

    async replaceCustomFields(estimateId, fields) {
      const statements: BatchStatement[] = [
        { sql: "DELETE FROM estimate_custom_fields WHERE estimate_id = ?", params: [estimateId] },
        ...fields.map((field, index) => ({
          sql: `INSERT INTO estimate_custom_fields
                  (estimate_id, label, value, sort_order, print_on_invoice)
                VALUES (?, ?, ?, ?, ?)`,
          params: [
            estimateId,
            field.label.trim(),
            field.value,
            field.sort_order ?? index,
            field.print_on_invoice === false ? 0 : 1,
          ] as SqlValue[],
        })),
      ];
      await db.batch(statements);
    },

    async listCustomFields(estimateId) {
      const rows = await db.select<CustomFieldRow>(
        "SELECT * FROM estimate_custom_fields WHERE estimate_id = ? ORDER BY sort_order, id",
        [estimateId],
      );
      return rows.map((row) => ({ ...row, print_on_invoice: row.print_on_invoice === 1 }));
    },

    listDocuments(estimateId) {
      return db.select<EstimateDocument>(
        "SELECT * FROM estimate_documents WHERE estimate_id = ? ORDER BY created_at DESC, id DESC",
        [estimateId],
      );
    },

    async getDocument(estimateId, docId) {
      const rows = await db.select<EstimateDocument>(
        "SELECT * FROM estimate_documents WHERE id = ? AND estimate_id = ?",
        [docId, estimateId],
      );
      return rows[0] ?? null;
    },

    async deleteDocument(docId) {
      await db.execute("DELETE FROM estimate_documents WHERE id = ?", [docId]);
    },

    async markDocumentsEmailed(paths, at) {
      let changed = 0;
      for (const path of new Set(paths)) {
        const result = await db.execute(
          `UPDATE estimate_documents SET emailed_at = ?
            WHERE archived_path = ? AND kind IN ('pdf', 'xlsx') AND emailed_at IS NULL`,
          [at, path],
        );
        changed += result.rowsAffected;
      }
      return changed;
    },

    async insertDocument(estimateId, doc) {
      await db.execute(
        `INSERT INTO estimate_documents
           (estimate_id, kind, archived_path, sha256, version, spec_sha256)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [estimateId, doc.kind, doc.archived_path, doc.sha256, doc.version, doc.spec_sha256],
      );
    },

    async numberExists(businessId, number) {
      const rows = await db.select<{ n: number }>(
        "SELECT COUNT(*) AS n FROM estimates WHERE business_id = ? AND number = ?",
        [businessId, number],
      );
      return (rows[0]?.n ?? 0) > 0;
    },

    async raiseNextSeq(businessId, seq, year, resetYearly) {
      const condition = resetYearly
        ? "(estimate_seq_year IS NULL OR ? > estimate_seq_year OR (? = estimate_seq_year AND ? > estimate_next_seq))"
        : "? > estimate_next_seq";
      const params: SqlValue[] = resetYearly
        ? [seq, year, businessId, year, year, seq]
        : [seq, year, businessId, seq];
      await db.execute(
        `UPDATE businesses SET estimate_next_seq = ?, estimate_seq_year = ?,
           updated_at = datetime('now')
         WHERE id = ? AND ${condition}`,
        params,
      );
    },
  };
}
