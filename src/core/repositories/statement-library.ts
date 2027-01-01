/** Statement library repository: stored statement files and their embedded text chunks (migration 0050). */
import type { BatchStatement, Database } from "../db";
import {
  decodeEmbedding,
  encodeEmbedding,
  isStatementMonth,
  StatementFileNotFoundError,
  StatementLibraryError,
} from "../statement-library";
import type {
  ChunkReadResult,
  NewStatementFile,
  SkippedChunk,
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
  month_guess_failed_hash: string | null;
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
  import_id, ending_balance_cents, page_count, indexed_model, indexed_at, index_error, month_guess_failed_hash, created_at`;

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
    monthGuessFailedHash: r.month_guess_failed_hash,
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

const DISMISSED_KEY = "statement_library_dismissed";
const ALIASES_KEY = "statement_library_folder_aliases";

function parseDismissed(text: string | undefined): Record<string, string[]> {
  if (text === undefined) return {};
  try {
    const v: unknown = JSON.parse(text);
    if (typeof v !== "object" || v === null || Array.isArray(v)) return {};
    const out: Record<string, string[]> = {};
    for (const [k, list] of Object.entries(v)) {
      if (Array.isArray(list)) out[k] = list.filter((x): x is string => typeof x === "string");
    }
    return out;
  } catch {
    return {};
  }
}

function toChunk(r: ChunkRow): StatementChunkWithFile {
  return {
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
  };
}

const UPSERT_SETTING = `INSERT INTO book_settings (key, value, updated_at)
  VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%SZ','now'))
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`;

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

  async function readDismissed(): Promise<Record<string, string[]>> {
    const rows = await db.select<{ value: string }>(
      "SELECT value FROM book_settings WHERE key = ?",
      [DISMISSED_KEY],
    );
    return parseDismissed(rows[0]?.value);
  }

  function dismissedStatement(
    all: Record<string, string[]>,
    accountId: number,
    sha256: string,
    dismissed: boolean,
  ): BatchStatement {
    const key = String(accountId);
    const rest = (all[key] ?? []).filter((s) => s !== sha256);
    const next = { ...all, [key]: dismissed ? [...rest, sha256] : rest };
    if (next[key].length === 0) delete next[key];
    return { sql: UPSERT_SETTING, params: [DISMISSED_KEY, JSON.stringify(next)] };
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

  async function readChunks(
    filter: Parameters<StatementLibraryRepo["chunks"]>[0],
    match?: { query: string; limit: number },
  ): Promise<ChunkReadResult> {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (match !== undefined) {
      where.push("statement_chunks_fts MATCH ?");
      params.push(match.query);
    }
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
    if (filter.model !== undefined) {
      where.push("c.model = ?");
      params.push(filter.model);
    }
    const from =
      match === undefined
        ? "statement_chunks c"
        : "statement_chunks_fts JOIN statement_chunks c ON c.id = statement_chunks_fts.rowid";
    const order = match === undefined ? "c.id" : "statement_chunks_fts.rank, c.id";
    const limit = match === undefined ? "" : ` LIMIT ${Math.max(1, Math.floor(match.limit))}`;
    const rows = await db.select<ChunkRow>(
      `SELECT c.id, c.file_id, c.page, c.ordinal, c.text, c.model, c.dims, c.embedding,
              f.account_id, a.name AS account_name, f.period_month, f.archived_path, f.original_name
       FROM ${from}
       JOIN statement_files f ON f.id = c.file_id
       JOIN accounts a ON a.id = f.account_id
       ${where.length === 0 ? "" : `WHERE ${where.join(" AND ")}`}
       ORDER BY ${order}${limit}`,
      params,
    );
    const chunks: StatementChunkWithFile[] = [];
    const skipped: SkippedChunk[] = [];
    for (const r of rows) {
      try {
        chunks.push(toChunk(r));
      } catch (e) {
        skipped.push({
          chunkId: r.id,
          fileId: r.file_id,
          reason: e instanceof Error ? e.message : String(e),
        });
      }
    }
    return { chunks, skipped };
  }

  return {
    async add(input) {
      checkMonth(input.periodMonth ?? null);
      checkCents(input.endingBalanceCents ?? null);
      const all = await readDismissed();
      const undismiss = (all[String(input.accountId)] ?? []).includes(input.sha256);
      const existing = await findBySha(input.accountId, input.sha256);
      if (existing !== null) {
        const statements: BatchStatement[] = [];
        if (undismiss) {
          statements.push(dismissedStatement(all, input.accountId, input.sha256, false));
        }
        // An import registering a file a folder sync already stored as an upload takes it over.
        const adopt = input.importId != null && existing.importId === null;
        if (adopt) {
          statements.push({
            sql: `UPDATE statement_files SET import_id = ?,
                  period_month = COALESCE(period_month, ?) WHERE id = ?`,
            params: [input.importId ?? null, input.periodMonth ?? null, existing.id],
          });
        }
        if (statements.length > 0) await db.batch(statements);
        return {
          file: adopt ? ((await getFile(existing.id)) ?? existing) : existing,
          deduplicated: true,
        };
      }
      // Undismiss and insert commit together.
      const statements: BatchStatement[] = [];
      if (undismiss) statements.push(dismissedStatement(all, input.accountId, input.sha256, false));
      statements.push({
        sql: `${insertSql} ON CONFLICT (account_id, sha256) DO NOTHING`,
        params: insertParams(input),
      });
      const results = await db.batch(statements);
      const inserted = results[results.length - 1];
      if (inserted.rowsAffected === 0) {
        // Lost a race to another writer: the row exists now.
        const winner = await findBySha(input.accountId, input.sha256);
        if (winner === null) throw new StatementLibraryError("The statement file was not saved.");
        return { file: winner, deduplicated: true };
      }
      const file = await getFile(inserted.lastInsertId);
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
      const res = await db.execute("UPDATE statement_files SET period_month = ? WHERE id = ?", [
        month,
        id,
      ]);
      if (res.rowsAffected === 0) throw new StatementFileNotFoundError(id);
    },

    async setMonthGuessFailed(id, sha256) {
      const res = await db.execute(
        "UPDATE statement_files SET month_guess_failed_hash = ? WHERE id = ?",
        [sha256, id],
      );
      if (res.rowsAffected === 0) throw new StatementFileNotFoundError(id);
    },

    async setEndingBalance(id, cents) {
      checkCents(cents);
      const res = await db.execute(
        "UPDATE statement_files SET ending_balance_cents = ? WHERE id = ?",
        [cents, id],
      );
      if (res.rowsAffected === 0) throw new StatementFileNotFoundError(id);
    },

    async remove(id) {
      const file = await getFile(id);
      const statements: BatchStatement[] = [
        { sql: "DELETE FROM statement_chunks WHERE file_id = ?", params: [id] },
        { sql: "DELETE FROM statement_files WHERE id = ?", params: [id] },
      ];
      if (file !== null) {
        statements.push(
          dismissedStatement(await readDismissed(), file.accountId, file.sha256, true),
        );
      }
      await db.batch(statements);
    },

    async listFolderAliases(accountId) {
      const rows = await db.select<{ value: string }>(
        "SELECT value FROM book_settings WHERE key = ?",
        [ALIASES_KEY],
      );
      return parseDismissed(rows[0]?.value)[String(accountId)] ?? [];
    },

    async addFolderAlias(accountId, folder) {
      const rows = await db.select<{ value: string }>(
        "SELECT value FROM book_settings WHERE key = ?",
        [ALIASES_KEY],
      );
      const all = parseDismissed(rows[0]?.value);
      const key = String(accountId);
      if ((all[key] ?? []).includes(folder)) return;
      all[key] = [...(all[key] ?? []), folder];
      await db.batch([{ sql: UPSERT_SETTING, params: [ALIASES_KEY, JSON.stringify(all)] }]);
    },

    async listDismissed(accountId) {
      return new Set((await readDismissed())[String(accountId)] ?? []);
    },

    async dismiss(accountId, sha256) {
      await db.batch([dismissedStatement(await readDismissed(), accountId, sha256, true)]);
    },

    async undismiss(accountId, sha256) {
      await db.batch([dismissedStatement(await readDismissed(), accountId, sha256, false)]);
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
      return (await readChunks(filter)).chunks;
    },

    readChunks,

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

    async backfillFromImports(accountId) {
      const imports = await db.select<{
        id: number;
        account_id: number;
        archived_path: string;
        archived_sha256: string | null;
        period_end: string | null;
      }>(
        `SELECT id, account_id, archived_path, archived_sha256, period_end FROM statement_imports
         WHERE archived_path IS NOT NULL AND undone_at IS NULL
           ${accountId === undefined ? "" : "AND account_id = ?"} ORDER BY id`,
        accountId === undefined ? [] : [accountId],
      );
      const dismissed = await readDismissed();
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
        if (
          imp.archived_sha256 === null ||
          known.has(key) ||
          (dismissed[String(imp.account_id)] ?? []).includes(imp.archived_sha256)
        ) {
          skipped++;
          continue;
        }
        known.add(key);
        statements.push({
          sql: `${insertSql} ON CONFLICT (account_id, sha256) DO NOTHING`,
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
      let added = 0;
      if (statements.length > 0) {
        const results = await db.batch(statements);
        added = results.reduce((n, r) => n + (r.rowsAffected > 0 ? 1 : 0), 0);
      }
      return { added, skipped: skipped + (statements.length - added) };
    },
  };
}
