/** PDF layout repository. All SQL for learned/saved PDF statement layouts lives here. */
import type { Database } from "../db";
import type { PdfLayout } from "../pdf-types";

export type PdfLayoutSource = "heuristic" | "layout_ai" | "manual";

export interface PdfLayoutRecord {
  id: number;
  fingerprint: string;
  account_id: number | null;
  name: string;
  layout: PdfLayout;
  source: PdfLayoutSource;
  created_at: string;
  updated_at: string;
}

export interface PdfLayoutInput {
  fingerprint: string;
  account_id: number | null;
  name: string;
  layout: PdfLayout;
  source: PdfLayoutSource;
}

export interface PdfLayoutsRepo {
  findByFingerprint(fingerprint: string): Promise<PdfLayoutRecord | null>;
  /** Newest first. */
  listForAccount(accountId: number): Promise<PdfLayoutRecord[]>;
  /** UNIQUE fingerprint: an existing row is updated in place (id and created_at kept). */
  upsert(input: PdfLayoutInput): Promise<PdfLayoutRecord>;
  remove(id: number): Promise<boolean>;
}

interface Row {
  id: number;
  fingerprint: string;
  account_id: number | null;
  name: string;
  layout_json: string;
  source: PdfLayoutSource;
  created_at: string;
  updated_at: string;
}

const COLUMNS = "id, fingerprint, account_id, name, layout_json, source, created_at, updated_at";

function toRecord(row: Row): PdfLayoutRecord {
  return {
    id: row.id,
    fingerprint: row.fingerprint,
    account_id: row.account_id,
    name: row.name,
    layout: JSON.parse(row.layout_json) as PdfLayout,
    source: row.source,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function createPdfLayoutsRepo(db: Database): PdfLayoutsRepo {
  async function find(fingerprint: string): Promise<PdfLayoutRecord | null> {
    const rows = await db.select<Row>(`SELECT ${COLUMNS} FROM pdf_layouts WHERE fingerprint = ?`, [
      fingerprint,
    ]);
    return rows[0] ? toRecord(rows[0]) : null;
  }

  return {
    findByFingerprint: find,

    async listForAccount(accountId) {
      const rows = await db.select<Row>(
        `SELECT ${COLUMNS} FROM pdf_layouts WHERE account_id = ? ORDER BY updated_at DESC, id DESC`,
        [accountId],
      );
      return rows.map(toRecord);
    },

    async upsert(input) {
      const now = new Date().toISOString();
      await db.execute(
        `INSERT INTO pdf_layouts (fingerprint, account_id, name, layout_json, source, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(fingerprint) DO UPDATE SET
           account_id = excluded.account_id, name = excluded.name,
           layout_json = excluded.layout_json, source = excluded.source,
           updated_at = excluded.updated_at`,
        [
          input.fingerprint,
          input.account_id,
          input.name,
          JSON.stringify(input.layout),
          input.source,
          now,
          now,
        ],
      );
      const saved = await find(input.fingerprint);
      if (saved === null) throw new Error("PDF layout was not saved.");
      return saved;
    },

    async remove(id) {
      const result = await db.execute("DELETE FROM pdf_layouts WHERE id = ?", [id]);
      return result.rowsAffected > 0;
    },
  };
}
