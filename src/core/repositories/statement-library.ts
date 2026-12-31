/** Statement library repository: stored statement files and their embedded text chunks (migration 0050). */
import type { BatchStatement, Database } from "../db";
import {
  decodeEmbedding,
  encodeEmbedding,
  isStatementMonth,
  StatementLibraryError,
} from "../statement-library";
import type {
  NewStatementFile,
  StatementChunkWithFile,
  StatementFile,
  StatementFileSource,
  StatementLibraryRepo,
} from "../statement-library-types";

export type {
  NewStatementFile,
  StatementChunkWithFile,
  StatementLibraryRepo,
} from "../statement-library-types";

interface FileRow {
  id: number;
  account_id: number;
  period_month: string | null;
  archived_path: string;
  sha256: string;
  original_name: string;
  source: StatementFileSource;
  import_id: number | null;
  ending_balance_cents: number | null;
  page_count: number | null;
  indexed_model: string | null;
  indexed_at: string | null;
  index_error: string | null;
  created_at: string;
}

interface ChunkRow {
  id: number;
  file_id: number;
  page: number;
  ordinal: number;
  text: string;
  model: string;
  dims: number;
  embedding: string;
  account_id: number;
  account_name: string;
  period_month: string | null;
  archived_path: string;
  original_name: string;
}

const FILE_COLUMNS = `id, account_id, period_month, archived_path, sha256, original_name, source,
  import_id, ending_balance_cents, page_count, indexed_model, indexed_at, index_error, created_at`;

function toFile(r: FileRow): StatementFile {
  return {
    id: r.id,
    accountId: r.account_id,
    periodMonth: r.period_month,
    archivedPath: r.archived_path,
    sha256: r.sha256,
    originalName: r.original_name,
    source: r.source,
    importId: r.import_id,
    endingBalanceCents: r.ending_balance_cents,
    pageCount: r.page_count,
    indexedModel: r.indexed_model,
    indexedAt: r.indexed_at,
    indexError: r.index_error,
    createdAt: r.created_at,
  };
}

function checkMonth(month: string | null): void {
  if (month !== null && !isStatementMonth(month)) {
    throw new StatementLibraryError(`"${month}" is not a month in the form YYYY-MM.`);
  }
}

function checkCents(cents: number | null): void {
  if (cents !== null && !Number.isInteger(cents)) {
    throw new StatementLibraryError("The ending balance must be a whole number of cents.");
  }
}

function baseName(path: string): string {
  return path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
}

/** `YYYY-MM` of an ISO date's month, or null when it is not a valid month. */
function monthOf(periodEnd: string | null): string | null {
  if (periodEnd === null) return null;
  const m = /^(\d{4}-\d{2})/.exec(periodEnd);
  return m !== null && isStatementMonth(m[1]) ? m[1] : null;
}

export function createStatementLibraryRepo(db: Database): StatementLibraryRepo {
  async function getFile(id: number): Promise<StatementFile | null> {
    const rows = await db.select<FileRow>(
      `SELECT ${FILE_COLUMNS} FROM statement_files WHERE id = ?`,
      [id],
    );
    return rows.length === 0 ? null : toFile(rows[0]);
  }

  async function findBySha(accountId: number, sha256: string): Promise<StatementFile | null> {
    const rows = await db.select<FileRow>(
      `SELECT ${FILE_COLUMNS} FROM statement_files WHERE account_id = ? AND sha256 = ?`,
      [accountId, sha256],
    );
    return rows.length === 0 ? null : toFile(rows[0]);
  }

  const insertSql = `INSERT INTO statement_files (account_id, period_month, archived_path, sha256,
    original_name, source, import_id, ending_balance_cents, page_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`;

  function insertParams(input: NewStatementFile): (string | number | null)[] {
    return [
      input.accountId,
      input.periodMonth ?? null,
      input.archivedPath,
      input.sha256,
      input.originalName,
      input.source,
      input.importId ?? null,
      input.endingBalanceCents ?? null,
      input.pageCount ?? null,
    ];
  }

  return {
    async add(input) {
      checkMonth(input.periodMonth ?? null);
      checkCents(input.endingBalanceCents ?? null);
      const existing = await findBySha(input.accountId, input.sha256);
      if (existing !== null) return { file: existing, deduplicated: true };
      const res = await db.execute(insertSql, insertParams(input));
      const file = await getFile(res.lastInsertId);
      if (file === null) throw new StatementLibraryError("The statement file was not saved.");
      return { file, deduplicated: false };
    },

    get: getFile,

    async listByAccount(accountId) {
      const rows = await db.select<FileRow>(
        `SELECT ${FILE_COLUMNS} FROM statement_files WHERE account_id = ? ORDER BY period_month, id`,
        [accountId],
      );
      return rows.map(toFile);
    },

    async listAll() {
      const rows = await db.select<FileRow>(
        `SELECT ${FILE_COLUMNS} FROM statement_files ORDER BY account_id, period_month, id`,
      );
      return rows.map(toFile);
    },

    async setMonth(id, month) {
      checkMonth(month);
      await db.execute("UPDATE statement_files SET period_month = ? WHERE id = ?", [month, id]);
    },

    async setEndingBalance(id, cents) {
      checkCents(cents);
      await db.execute("UPDATE statement_files SET ending_balance_cents = ? WHERE id = ?", [
        cents,
        id,
      ]);
    },

    async remove(id) {
      await db.batch([
        { sql: "DELETE FROM statement_chunks WHERE file_id = ?", params: [id] },
        { sql: "DELETE FROM statement_files WHERE id = ?", params: [id] },
      ]);
    },

    async replaceChunks(fileId, model, chunks, pageCount) {
      const statements: BatchStatement[] = [
        { sql: "DELETE FROM statement_chunks WHERE file_id = ?", params: [fileId] },
      ];
      for (const c of chunks) {
        statements.push({
          sql: `INSERT INTO statement_chunks (file_id, page, ordinal, text, model, dims, embedding)
                VALUES (?, ?, ?, ?, ?, ?, ?)`,
          params: [
            fileId,
            c.page,
            c.ordinal,
            c.text,
            model,
            c.embedding.length,
            encodeEmbedding(c.embedding),
          ],
        });
      }
      statements.push({
        sql: `UPDATE statement_files SET indexed_model = ?, indexed_at = datetime('now'),
              index_error = NULL, page_count = COALESCE(?, page_count) WHERE id = ?`,
        params: [model, pageCount ?? null, fileId],
      });
      await db.batch(statements);
    },

    async setIndexError(fileId, message) {
      await db.execute("UPDATE statement_files SET index_error = ? WHERE id = ?", [
        message,
        fileId,
      ]);
    },

    async chunks(filter) {
      const where: string[] = [];
      const params: (string | number)[] = [];
      if (filter.accountId !== undefined) {
        where.push("f.account_id = ?");
        params.push(filter.accountId);
      }
      if (filter.fromMonth !== undefined) {
        where.push("f.period_month >= ?");
        params.push(filter.fromMonth);
      }
      if (filter.toMonth !== undefined) {
        where.push("f.period_month <= ?");
        params.push(filter.toMonth);
      }
      const rows = await db.select<ChunkRow>(
        `SELECT c.id, c.file_id, c.page, c.ordinal, c.text, c.model, c.dims, c.embedding,
                f.account_id, a.name AS account_name, f.period_month, f.archived_path, f.original_name
         FROM statement_chunks c
         JOIN statement_files f ON f.id = c.file_id
         JOIN accounts a ON a.id = f.account_id
         ${where.length === 0 ? "" : `WHERE ${where.join(" AND ")}`}
         ORDER BY c.id`,
        params,
      );
      return rows.map((r): StatementChunkWithFile => ({
        id: r.id,
        fileId: r.file_id,
        page: r.page,
        ordinal: r.ordinal,
        text: r.text,
        model: r.model,
        dims: r.dims,
        embedding: decodeEmbedding(r.embedding, r.dims),
        accountId: r.account_id,
        accountName: r.account_name,
        periodMonth: r.period_month,
        archivedPath: r.archived_path,
        originalName: r.original_name,
      }));
    },

    async needingIndex(model) {
      const rows = await db.select<FileRow>(
        `SELECT ${FILE_COLUMNS} FROM statement_files
         WHERE indexed_model IS NULL OR indexed_model != ? ORDER BY id`,
        [model],
      );
      return rows.map(toFile);
    },

    async repath(fromPath, toPath) {
      const res = await db.execute(
        "UPDATE statement_files SET archived_path = ? WHERE archived_path = ?",
        [toPath, fromPath],
      );
      return res.rowsAffected;
    },

    async backfillFromImports() {
      const imports = await db.select<{
        id: number;
        account_id: number;
        archived_path: string;
        archived_sha256: string | null;
        period_end: string | null;
      }>(
        `SELECT id, account_id, archived_path, archived_sha256, period_end FROM statement_imports
         WHERE archived_path IS NOT NULL AND undone_at IS NULL ORDER BY id`,
      );
      const known = new Set(
        (
          await db.select<{ account_id: number; sha256: string }>(
            "SELECT account_id, sha256 FROM statement_files",
          )
        ).map((r) => `${r.account_id}:${r.sha256}`),
      );
      const statements: BatchStatement[] = [];
      let skipped = 0;
      for (const imp of imports) {
        const key = `${imp.account_id}:${imp.archived_sha256}`;
        if (imp.archived_sha256 === null || known.has(key)) {
          skipped++;
          continue;
        }
        known.add(key);
        statements.push({
          sql: insertSql,
          params: insertParams({
            accountId: imp.account_id,
            periodMonth: monthOf(imp.period_end),
            archivedPath: imp.archived_path,
            sha256: imp.archived_sha256,
            originalName: baseName(imp.archived_path),
            source: "import",
            importId: imp.id,
          }),
        });
      }
      if (statements.length > 0) await db.batch(statements);
      return { added: statements.length, skipped };
    },
  };
}
