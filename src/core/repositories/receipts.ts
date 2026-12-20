/** Receipt library repository. All receipt SQL lives here. */
import type { Database, SqlValue } from "../db";
import { ValidationError } from "../errors";
import type {
  NewReceipt,
  Receipt,
  ReceiptFilter,
  ReceiptPatch,
  ReceiptRow,
} from "../receipt-types";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function assertDate(value: string | null | undefined): void {
  if (value !== null && value !== undefined && !ISO_DATE.test(value)) {
    throw new ValidationError("Receipt date must look like 2026-03-15.");
  }
}

function assertCents(value: number | null | undefined): void {
  if (value !== null && value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
    throw new ValidationError("Receipt total must be zero or more, in whole cents.");
  }
}

const ROW_SELECT = `
  SELECT r.*, p.name AS payee_name, b.name AS business_name, t.date AS transaction_date
  FROM receipts r
  LEFT JOIN payees p ON p.id = r.payee_id
  LEFT JOIN businesses b ON b.id = r.business_id
  LEFT JOIN transactions t ON t.id = r.transaction_id`;

export interface ReceiptsRepo {
  /** Insert; the same file (sha256) is never stored twice: returns the existing row instead. */
  insert(receipt: NewReceipt): Promise<{ receipt: Receipt; added: boolean }>;
  get(id: number): Promise<ReceiptRow | null>;
  /** Newest receipt date first (undated last), then newest added. */
  list(filter?: ReceiptFilter): Promise<ReceiptRow[]>;
  update(id: number, patch: ReceiptPatch): Promise<ReceiptRow | null>;
  /** Link to a transaction, or unlink with null; null for an unknown receipt. */
  setTransaction(id: number, transactionId: number | null): Promise<ReceiptRow | null>;
  /** Record where the receipt's file now is (after it was renamed or moved). */
  setArchivedPath(id: number, archivedPath: string): Promise<ReceiptRow | null>;
  /** Remove the record (the archived file stays in the book folder). */
  delete(id: number): Promise<boolean>;
  /** Ids of every transaction some receipt documents. */
  linkedTransactionIds(): Promise<Set<number>>;
  /** Every stored path, for the unindexed-file scan. */
  listPaths(): Promise<string[]>;
}

export function createReceiptsRepo(db: Database): ReceiptsRepo {
  async function get(id: number): Promise<ReceiptRow | null> {
    const rows = await db.select<ReceiptRow>(`${ROW_SELECT} WHERE r.id = ?`, [id]);
    return rows[0] ?? null;
  }

  async function assertTransaction(id: number | null | undefined): Promise<void> {
    if (id === null || id === undefined) return;
    const rows = await db.select<{ id: number }>("SELECT id FROM transactions WHERE id = ?", [id]);
    if (rows.length === 0) throw new ValidationError(`Transaction ${id} does not exist.`);
  }

  return {
    async insert(receipt) {
      assertDate(receipt.receipt_date);
      assertCents(receipt.total_cents);
      await assertTransaction(receipt.transaction_id);
      const existing = await db.select<{ id: number }>("SELECT id FROM receipts WHERE sha256 = ?", [
        receipt.sha256,
      ]);
      if (existing.length > 0) {
        return { receipt: (await get(existing[0].id)) as Receipt, added: false };
      }
      const result = await db.execute(
        `INSERT INTO receipts (business_id, payee_id, merchant, receipt_date, total_cents,
           transaction_id, archived_path, sha256, original_name, text, page_count, pages_unread, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          receipt.business_id,
          receipt.payee_id ?? null,
          receipt.merchant ?? null,
          receipt.receipt_date ?? null,
          receipt.total_cents ?? null,
          receipt.transaction_id ?? null,
          receipt.archived_path,
          receipt.sha256,
          receipt.original_name,
          receipt.text ?? "",
          receipt.page_count ?? null,
          receipt.pages_unread ?? 0,
          receipt.notes ?? null,
        ],
      );
      const id = Number(result.lastInsertId);
      const row = await get(id);
      if (row === null) throw new Error(`receipts.insert: row ${id} missing`);
      return { receipt: row, added: true };
    },

    get,

    list(filter = {}) {
      const where: string[] = [];
      const params: SqlValue[] = [];
      if (filter.businessId === null) where.push("r.business_id IS NULL");
      else if (filter.businessId !== undefined) {
        where.push("r.business_id = ?");
        params.push(filter.businessId);
      }
      if (filter.year !== undefined) {
        where.push("(r.receipt_date IS NULL OR substr(r.receipt_date, 1, 4) = ?)");
        params.push(String(filter.year));
      }
      if (filter.linked === true) where.push("r.transaction_id IS NOT NULL");
      if (filter.linked === false) where.push("r.transaction_id IS NULL");
      const search = filter.search?.trim();
      if (search) {
        const like = `%${search.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
        where.push(
          `(lower(coalesce(r.merchant, '')) LIKE ? ESCAPE '\\'
            OR lower(coalesce(p.name, '')) LIKE ? ESCAPE '\\'
            OR lower(coalesce(r.notes, '')) LIKE ? ESCAPE '\\'
            OR lower(r.original_name) LIKE ? ESCAPE '\\'
            OR lower(r.text) LIKE ? ESCAPE '\\')`,
        );
        params.push(like, like, like, like, like);
      }
      return db.select<ReceiptRow>(
        `${ROW_SELECT}${where.length ? ` WHERE ${where.join(" AND ")}` : ""}
         ORDER BY r.receipt_date IS NULL, r.receipt_date DESC, r.id DESC`,
        params,
      );
    },

    async update(id, patch) {
      assertDate(patch.receipt_date);
      assertCents(patch.total_cents);
      const sets: string[] = [];
      const params: SqlValue[] = [];
      for (const key of [
        "business_id",
        "payee_id",
        "merchant",
        "receipt_date",
        "total_cents",
        "notes",
      ] as const) {
        if (patch[key] !== undefined) {
          sets.push(`${key} = ?`);
          params.push(patch[key] as SqlValue);
        }
      }
      if (sets.length > 0) {
        await db.execute(`UPDATE receipts SET ${sets.join(", ")} WHERE id = ?`, [...params, id]);
      }
      return get(id);
    },

    async setTransaction(id, transactionId) {
      await assertTransaction(transactionId);
      const result = await db.execute("UPDATE receipts SET transaction_id = ? WHERE id = ?", [
        transactionId,
        id,
      ]);
      return result.rowsAffected > 0 ? get(id) : null;
    },

    async setArchivedPath(id, archivedPath) {
      if (!/^receipts\/[^\\]+$/.test(archivedPath) || archivedPath.split("/").includes("..")) {
        throw new ValidationError("A receipt file must be inside the receipts folder.");
      }
      const result = await db.execute("UPDATE receipts SET archived_path = ? WHERE id = ?", [
        archivedPath,
        id,
      ]);
      return result.rowsAffected > 0 ? get(id) : null;
    },

    async delete(id) {
      const result = await db.execute("DELETE FROM receipts WHERE id = ?", [id]);
      return result.rowsAffected > 0;
    },

    async linkedTransactionIds() {
      const rows = await db.select<{ transaction_id: number }>(
        "SELECT DISTINCT transaction_id FROM receipts WHERE transaction_id IS NOT NULL",
      );
      return new Set(rows.map((r) => r.transaction_id));
    },

    async listPaths() {
      const rows = await db.select<{ archived_path: string }>(
        "SELECT archived_path FROM receipts ORDER BY id",
      );
      return rows.map((r) => r.archived_path);
    },
  };
}
