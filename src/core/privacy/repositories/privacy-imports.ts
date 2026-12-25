/**
 * The log of imports from the standalone data-broker-removal project's export folder
 * (`privacy_imports`, migration 0041). One row per import: counts and a JSON report of paths,
 * counts and reasons. The report never holds file text or personal details.
 */
import type { Database } from "../../db";
import { ValidationError } from "../../errors";

export interface PrivacyImport {
  id: number;
  imported_at: string;
  people_added: number;
  people_replaced: number;
  people_kept: number;
  letters_added: number;
  letters_skipped: number;
  not_imported: number;
  /** The parsed report. */
  report: unknown;
}

export interface PrivacyImportInput {
  imported_at: string;
  people_added: number;
  people_replaced: number;
  people_kept: number;
  letters_added: number;
  letters_skipped: number;
  not_imported: number;
  report: unknown;
}

export interface PrivacyImportsRepo {
  /** Imports, newest first. */
  list(): Promise<PrivacyImport[]>;
  record(input: PrivacyImportInput): Promise<PrivacyImport>;
}

interface Row extends Omit<PrivacyImport, "report"> {
  report: string;
}

const COLUMNS =
  "id, imported_at, people_added, people_replaced, people_kept, letters_added, letters_skipped, not_imported, report";

function parse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

export function createPrivacyImportsRepo(db: Database): PrivacyImportsRepo {
  return {
    async list() {
      const rows = await db.select<Row>(`SELECT ${COLUMNS} FROM privacy_imports ORDER BY id DESC`);
      return rows.map((r) => ({ ...r, report: parse(r.report) }));
    },

    async record(i) {
      if (!i.imported_at) throw new ValidationError("imported_at: required");
      const res = await db.execute(
        `INSERT INTO privacy_imports
           (imported_at, people_added, people_replaced, people_kept, letters_added,
            letters_skipped, not_imported, report)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          i.imported_at,
          i.people_added,
          i.people_replaced,
          i.people_kept,
          i.letters_added,
          i.letters_skipped,
          i.not_imported,
          JSON.stringify(i.report),
        ],
      );
      const rows = await db.select<Row>(`SELECT ${COLUMNS} FROM privacy_imports WHERE id = ?`, [
        Number(res.lastInsertId),
      ]);
      return { ...rows[0], report: parse(rows[0].report) };
    },
  };
}
