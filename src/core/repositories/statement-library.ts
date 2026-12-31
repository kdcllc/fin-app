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

const DISMISSED_KEY = "statement_library_dismissed";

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

  return {
    async add(input) {
      checkMonth(input.periodMonth ?? null);
      checkCents(input.endingBalanceCents ?? null);
      const existing = await findBySha(input.accountId, input.sha256);
      const all = await readDismissed();
      const undismiss = (all[String(input.accountId)] ?? []).includes(input.sha256);
      if (existing !== null) {
        if (undismiss) {
          await db.batch([dismissedStatement(all, input.accountId, input.sha256, false)]);
        }
        return { file: existing, deduplicated: true };
      }
      if (undismiss)
        await db.batch([dismissedStatement(all, input.accountId, input.sha256, false)]);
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
