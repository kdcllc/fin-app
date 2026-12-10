import type { Database } from "../db";
import { ImportRecordNotFoundError } from "../errors";
import type { ImportLogEntry, NewImportLogEntry } from "../entities";
import { validateImportArchive, type ImportArchive } from "../import-archive";

const COLUMNS =
  "id, source_file, content_hash, imported_at, row_count, archived_path, archived_sha256";

export interface ImportLogRepo {
  /** Append-only: record one completed import run (`imported_at` defaults in the DB). */
  append(entry: NewImportLogEntry): Promise<ImportLogEntry>;
  /** Most recent import for a workbook content hash, or null when unseen. */
  findLatestByContentHash(contentHash: string): Promise<ImportLogEntry | null>;
  /** All entries, oldest first. */
  list(): Promise<ImportLogEntry[]>;
  /** Record where the source file was archived. @throws ValidationError / ImportRecordNotFoundError */
  setArchive(id: number, archive: ImportArchive): Promise<void>;
}

export function createImportLogRepo(db: Database): ImportLogRepo {
  async function get(id: number): Promise<ImportLogEntry | null> {
    const rows = await db.select<ImportLogEntry>(`SELECT ${COLUMNS} FROM import_log WHERE id = ?`, [
      id,
    ]);
    return rows.length > 0 ? rows[0] : null;
  }

  return {
    async append(entry) {
      const result = await db.execute(
        "INSERT INTO import_log (source_file, content_hash, row_count) VALUES (?, ?, ?)",
        [entry.source_file, entry.content_hash, entry.row_count],
      );
      const created = await get(result.lastInsertId);
      if (!created) throw new Error(`import_log.append: row ${result.lastInsertId} missing`);
      return created;
    },

    async setArchive(id, archive) {
      validateImportArchive(archive);
      const result = await db.execute(
        "UPDATE import_log SET archived_path = ?, archived_sha256 = ? WHERE id = ?",
        [archive.archived_path, archive.archived_sha256, id],
      );
      if (result.rowsAffected !== 1) {
        throw new ImportRecordNotFoundError(`import_log row ${id} not found`);
      }
    },

    async list() {
      return db.select<ImportLogEntry>(`SELECT ${COLUMNS} FROM import_log ORDER BY id`);
    },

    async findLatestByContentHash(contentHash) {
      const rows = await db.select<ImportLogEntry>(
        `SELECT ${COLUMNS}
         FROM import_log
         WHERE content_hash = ?
         ORDER BY id DESC
         LIMIT 1`,
        [contentHash],
      );
      return rows.length > 0 ? rows[0] : null;
    },
  };
}
