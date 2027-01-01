/**
 * Statement-import repository. All SQL for statement import lives here.
 * Commit and undo are each exactly one `db.batch`; their guards are statements that
 * produce no result rows and abort the whole batch through an integer overflow.
 */
import type { BatchStatement, Database, SqlValue } from "../db";
import { ImportRecordNotFoundError, mapSqliteError } from "../errors";
import { validateImportArchive, type ImportArchive } from "../import-archive";
import type { ArchivedStatementRow } from "../statement-archive-names";
import type { PdfExtractionMethod } from "../pdf-types";
import { aliasUpsertStatement } from "./payee-aliases";
import {
  StatementImportError,
  type CsvMapping,
  type StatementFormat,
  type StatementImportResult,
  type StatementImportSummary,
} from "../statement-types";

export interface StatementsRepo {
  findStatementAccount(statementKey: string): Promise<number | null>;
  /** Most recent `updated_at` wins. */
  findCsvProfile(
    headerSignature: string,
  ): Promise<{ account_id: number; mapping: CsvMapping } | null>;
  getCsvProfile(
    accountId: number,
  ): Promise<{ header_signature: string; mapping: CsvMapping } | null>;
  listLineRecords(
    accountId: number,
    lineKeys: string[],
  ): Promise<
    { line_key: string; action: "created" | "linked" | "ignored"; transaction_id: number | null }[]
  >;
  /**
   * One row per transaction having exactly one split on the account, state n/c, not already
   * in statement_import_lines; amount = that split's amount.
   */
  listMatchCandidates(
    accountId: number,
    fromDate: string,
    toDate: string,
  ): Promise<
    {
      transaction_id: number;
      date: string;
      amount_cents: number;
      payee_name: string | null;
      memo: string | null;
      reconcile_state: "n" | "c";
    }[]
  >;
  /** Latest 2-split transaction per payee, the other split's account, non-placeholder non-archived. */
  lastCounterparts(
    payeeIds: number[],
    excludeAccountId: number,
  ): Promise<{ payee_id: number; account_id: number }[]>;
  /** ONE db.batch. */
  commitImport(input: StatementCommitInput): Promise<StatementImportResult>;
  /** Newest first. */
  listImports(accountId?: number): Promise<StatementImportSummary[]>;
  /** Imports with an archived file, joined to the account name, ordered by id. */
  listArchivedStatementImports(): Promise<ArchivedStatementRow[]>;
  /** Record where the source file was archived. @throws ValidationError / ImportRecordNotFoundError */
  setArchive(importId: number, archive: ImportArchive): Promise<void>;
  /** One undone import's archive columns, or null when the import is missing or not undone. */
  getUndoneImportArchive(
    importId: number,
  ): Promise<{ archivedPath: string | null; archivedSha256: string | null } | null>;
  /** True when any OTHER import has the same archived path or the same archived sha256. */
  archiveSharedWithOthers(
    importId: number,
    archivedPath: string | null,
    archivedSha256: string | null,
  ): Promise<boolean>;
  /** Delete the row only while it is undone; false when nothing was deleted. */
  deleteUndoneImport(importId: number): Promise<boolean>;
  /** ONE db.batch. */
  undoImport(importId: number): Promise<{ deleted_transactions: number; restored_links: number }>;
  /** Newest `ledger_balance_date` among not-undone imports. */
  latestStatementBalance(
    accountId: number,
  ): Promise<{ amount_cents: number; date: string; import_id: number; source_file: string } | null>;
}

export interface StatementCommitInput {
  account_id: number;
  format: StatementFormat;
  source_file: string;
  content_hash: string;
  period_start: string | null;
  period_end: string | null;
  ledger_balance: { amount_cents: number; date: string } | null;
  /** Absent = NULL (OFX/CSV). */
  opening_balance?: { amount_cents: number; date: string } | null;
  extraction_method?: PdfExtractionMethod | null;
  checks_json?: string | null;
  statement_key: string | null;
  csv_profile: { header_signature: string; mapping: CsvMapping } | null;
  payees_to_create: string[];
  created: {
    line_key: string;
    date: string;
    amount_cents: number;
    payee: { payee_id: number } | { name: string } | null;
    memo: string | null;
    /** Printed check number; default null. */
    check_number?: string | null;
    counterpart_account_id: number;
  }[];
  linked: { line_key: string; transaction_id: number }[];
  ignored: { line_key: string }[];
  skipped_count: number;
  unparsed_count: number;
  /** Statement names to remember, written in the same batch. Absent = none. */
  aliases?: { alias_key: string; payee: { payee_id: number } | { name: string } }[];
  /** Test-only atomicity hook; absent = no injected failure. */
  fail_after_statement_count?: number;
}

const CHUNK = 500;
/** Evaluating this raises "integer overflow", which aborts the surrounding batch. */
const RAISE = "abs(-9223372036854775808)";
const UNIQUE_MESSAGE =
  "This statement changed since it was reviewed: a line is already imported. Review it again.";
const GUARD_MESSAGE = "A matched transaction changed since it was reviewed. Review it again.";
const UNDO_GONE_MESSAGE = "This import does not exist or was already undone.";

function chunks<T>(items: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += CHUNK) out.push(items.slice(i, i + CHUNK));
  return out;
}

function marks(count: number): string {
  return new Array<string>(count).fill("?").join(", ");
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Lines of an import whose transaction has a reconciled split that blocks undo (per R9's rule). */
const RECONCILED_LINES_SQL = `FROM statement_import_lines l
  JOIN splits s ON s.transaction_id = l.transaction_id
  WHERE l.import_id = ? AND s.reconcile_state = 'y'
    AND (l.action = 'created' OR (l.action = 'linked' AND s.account_id = l.account_id))`;

export function createStatementsRepo(db: Database): StatementsRepo {
  async function countReconciled(importId: number): Promise<number> {
    const rows = await db.select<{ n: number }>(
      `SELECT COUNT(DISTINCT l.transaction_id) AS n ${RECONCILED_LINES_SQL}`,
      [importId],
    );
    return rows[0]?.n ?? 0;
  }

  function reconciledError(count: number): StatementImportError {
    return new StatementImportError(
      `Cannot undo: ${count} transaction(s) from this import are reconciled. Un-reconcile them first.`,
    );
  }

  return {
    async findStatementAccount(statementKey) {
      const rows = await db.select<{ account_id: number }>(
        "SELECT account_id FROM statement_accounts WHERE statement_key = ?",
        [statementKey],
      );
      return rows[0]?.account_id ?? null;
    },

    async findCsvProfile(headerSignature) {
      const rows = await db.select<{ account_id: number; mapping_json: string }>(
        `SELECT account_id, mapping_json FROM csv_profiles
         WHERE header_signature = ? ORDER BY updated_at DESC, account_id DESC LIMIT 1`,
        [headerSignature],
      );
      const row = rows[0];
      if (!row) return null;
      return { account_id: row.account_id, mapping: JSON.parse(row.mapping_json) as CsvMapping };
    },

    async getCsvProfile(accountId) {
      const rows = await db.select<{ header_signature: string; mapping_json: string }>(
        "SELECT header_signature, mapping_json FROM csv_profiles WHERE account_id = ?",
        [accountId],
      );
      const row = rows[0];
      if (!row) return null;
      return {
        header_signature: row.header_signature,
        mapping: JSON.parse(row.mapping_json) as CsvMapping,
      };
    },

    async listLineRecords(accountId, lineKeys) {
      const out: Awaited<ReturnType<StatementsRepo["listLineRecords"]>> = [];
      for (const chunk of chunks(lineKeys)) {
        const rows = await db.select<{
          line_key: string;
          action: "created" | "linked" | "ignored";
          transaction_id: number | null;
        }>(
          `SELECT line_key, action, transaction_id FROM statement_import_lines
           WHERE account_id = ? AND line_key IN (${marks(chunk.length)}) ORDER BY id`,
          [accountId, ...chunk],
        );
        out.push(...rows);
      }
      return out;
    },

    async listMatchCandidates(accountId, fromDate, toDate) {
      return db.select(
        `SELECT t.id AS transaction_id, t.date AS date, s.amount_cents AS amount_cents,
                p.name AS payee_name, t.memo AS memo, s.reconcile_state AS reconcile_state
         FROM transactions t
         JOIN splits s ON s.transaction_id = t.id AND s.account_id = ?
         LEFT JOIN payees p ON p.id = t.payee_id
         WHERE t.date >= ? AND t.date <= ?
           AND s.reconcile_state IN ('n', 'c')
           AND (SELECT COUNT(*) FROM splits x WHERE x.transaction_id = t.id AND x.account_id = ?) = 1
           AND NOT EXISTS (
             SELECT 1 FROM statement_import_lines l
             WHERE l.transaction_id = t.id AND l.account_id = ? AND l.action IN ('created', 'linked'))
         ORDER BY t.date, t.id`,
        [accountId, fromDate, toDate, accountId, accountId],
      );
    },

    async lastCounterparts(payeeIds, excludeAccountId) {
      const found = new Map<number, number>();
      for (const chunk of chunks([...new Set(payeeIds)])) {
        const rows = await db.select<{
          payee_id: number;
          transaction_id: number;
          account_id: number;
          type: string;
          placeholder: number;
          archived: number;
        }>(
          `SELECT t.payee_id AS payee_id, t.id AS transaction_id, s.account_id AS account_id,
                  a.type AS type, a.placeholder AS placeholder, a.archived AS archived
           FROM transactions t
           JOIN splits s ON s.transaction_id = t.id
           JOIN accounts a ON a.id = s.account_id
           WHERE t.payee_id IN (${marks(chunk.length)})
             AND (SELECT COUNT(*) FROM splits c WHERE c.transaction_id = t.id) = 2
           ORDER BY t.payee_id, t.date DESC, t.id DESC, s.id`,
          chunk,
        );
        // Rows arrive grouped per transaction, newest transaction first within a payee.
        const byTransaction: (typeof rows)[] = [];
        for (const row of rows) {
          const last = byTransaction[byTransaction.length - 1];
          if (last && last[0].transaction_id === row.transaction_id) last.push(row);
          else byTransaction.push([row]);
        }
        for (const pair of byTransaction) {
          const payeeId = pair[0].payee_id;
          if (found.has(payeeId)) continue;
          const incomeExpense = pair.filter((r) => r.type === "INCOME" || r.type === "EXPENSE");
          let counterpart: (typeof pair)[number] | undefined;
          if (incomeExpense.length === 1) {
            counterpart = incomeExpense[0];
          } else {
            const onAccount = pair.filter((r) => r.account_id === excludeAccountId);
            if (onAccount.length === 1) counterpart = pair.find((r) => r !== onAccount[0]);
          }
          if (
            counterpart &&
            counterpart.placeholder === 0 &&
            counterpart.archived === 0 &&
            counterpart.account_id !== excludeAccountId
          ) {
            found.set(payeeId, counterpart.account_id);
          }
        }
      }
      return [...found.entries()].map(([payee_id, account_id]) => ({ payee_id, account_id }));
    },

    async commitImport(input) {
      const stmts: BatchStatement[] = [];
      const add = (sql: string, params: SqlValue[] = []) => stmts.push({ sql, params });
      const lastImport = "(SELECT MAX(id) FROM statement_imports)";

      add(
        `INSERT INTO statement_imports (account_id, format, source_file, content_hash, period_start,
           period_end, ledger_balance_cents, ledger_balance_date, created_count, linked_count,
           ignored_count, skipped_count, unparsed_count, opening_balance_cents,
           opening_balance_date, extraction_method, checks_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          input.account_id,
          input.format,
          input.source_file,
          input.content_hash,
          input.period_start,
          input.period_end,
          input.ledger_balance?.amount_cents ?? null,
          input.ledger_balance?.date ?? null,
          input.created.length,
          input.linked.length,
          input.ignored.length,
          input.skipped_count,
          input.unparsed_count,
          input.opening_balance?.amount_cents ?? null,
          input.opening_balance?.date ?? null,
          input.extraction_method ?? null,
          input.checks_json ?? null,
        ],
      );
      for (const name of input.payees_to_create) {
        add("INSERT INTO payees (name) VALUES (?)", [name]);
      }
      for (const line of input.created) {
        let payeeSql = "NULL";
        const payeeParams: SqlValue[] = [];
        if (line.payee !== null) {
          if ("payee_id" in line.payee) {
            payeeSql = "?";
            payeeParams.push(line.payee.payee_id);
          } else {
            payeeSql = "(SELECT MAX(id) FROM payees WHERE name = ?)";
            payeeParams.push(line.payee.name);
          }
        }
        add(
          `INSERT INTO transactions (date, payee_id, memo, check_number, source) VALUES (?, ${payeeSql}, ?, ?, 'manual')`,
          [line.date, ...payeeParams, line.memo, line.check_number ?? null],
        );
        add(
          `INSERT INTO splits (transaction_id, account_id, amount_cents, reconcile_state)
           VALUES ((SELECT MAX(id) FROM transactions), ?, ?, 'c')`,
          [input.account_id, line.amount_cents],
        );
        add(
          `INSERT INTO splits (transaction_id, account_id, amount_cents, reconcile_state)
           VALUES ((SELECT MAX(id) FROM transactions), ?, ?, 'n')`,
          [line.counterpart_account_id, -line.amount_cents],
        );
        add(
          `INSERT INTO statement_import_lines (import_id, account_id, line_key, action, transaction_id)
           VALUES (${lastImport}, ?, ?, 'created', (SELECT MAX(id) FROM transactions))`,
          [input.account_id, line.line_key],
        );
      }
      for (const line of input.linked) {
        const where = "transaction_id = ? AND account_id = ?";
        const key: SqlValue[] = [line.transaction_id, input.account_id];
        add(
          `UPDATE splits SET reconcile_state = reconcile_state WHERE id = (CASE
             WHEN (SELECT COUNT(*) FROM splits WHERE ${where}) = 1
              AND (SELECT COUNT(*) FROM splits WHERE ${where} AND reconcile_state IN ('n', 'c')) = 1
             THEN (SELECT id FROM splits WHERE ${where})
             ELSE ${RAISE} END)`,
          [...key, ...key, ...key],
        );
        add(
          `INSERT INTO statement_import_lines
             (import_id, account_id, line_key, action, transaction_id, prior_state)
           VALUES (${lastImport}, ?, ?, 'linked', ?,
             (SELECT reconcile_state FROM splits WHERE ${where}))`,
          [input.account_id, line.line_key, line.transaction_id, ...key],
        );
        add(
          `UPDATE splits SET reconcile_state = 'c' WHERE ${where} AND reconcile_state = 'n'`,
          key,
        );
      }
      for (const line of input.ignored) {
        add(
          `INSERT INTO statement_import_lines (import_id, account_id, line_key, action, transaction_id)
           VALUES (${lastImport}, ?, ?, 'ignored', NULL)`,
          [input.account_id, line.line_key],
        );
      }
      if (input.statement_key !== null) {
        add(
          `INSERT INTO statement_accounts (statement_key, account_id) VALUES (?, ?)
           ON CONFLICT(statement_key) DO UPDATE
             SET account_id = excluded.account_id, updated_at = datetime('now')`,
          [input.statement_key, input.account_id],
        );
      }
      if (input.csv_profile !== null) {
        add(
          `INSERT INTO csv_profiles (account_id, header_signature, mapping_json) VALUES (?, ?, ?)
           ON CONFLICT(account_id) DO UPDATE
             SET header_signature = excluded.header_signature,
                 mapping_json = excluded.mapping_json, updated_at = datetime('now')`,
          [
            input.account_id,
            input.csv_profile.header_signature,
            JSON.stringify(input.csv_profile.mapping),
          ],
        );
      }
      for (const alias of input.aliases ?? []) {
        stmts.push(aliasUpsertStatement(alias.alias_key, alias.payee));
      }
      if (input.fail_after_statement_count !== undefined) {
        const failing: BatchStatement = {
          sql: `INSERT INTO statement_import_lines (import_id, account_id, line_key, action)
                VALUES (-1, -1, '', 'ignored')`,
          params: [],
        };
        stmts.splice(Math.max(0, input.fail_after_statement_count), 0, failing);
      }

      let results;
      try {
        results = await db.batch(stmts);
      } catch (error) {
        const message = messageOf(error);
        if (
          message.includes("UNIQUE constraint failed") &&
          message.includes("statement_import_lines")
        ) {
          throw new StatementImportError(UNIQUE_MESSAGE);
        }
        if (message.includes("integer overflow")) {
          throw new StatementImportError(GUARD_MESSAGE);
        }
        throw mapSqliteError(error);
      }
      return {
        import_id: results[0].lastInsertId,
        created_count: input.created.length,
        linked_count: input.linked.length,
        ignored_count: input.ignored.length,
        skipped_count: input.skipped_count,
        unparsed_count: input.unparsed_count,
      };
    },

    async listImports(accountId) {
      const rows = await db.select<Omit<StatementImportSummary, "undoable"> & { undoable: number }>(
        `SELECT i.id AS id, i.account_id AS account_id, a.name AS account_name, i.format AS format,
                i.source_file AS source_file, i.period_start AS period_start,
                i.period_end AS period_end, i.created_count AS created_count,
                i.linked_count AS linked_count, i.ignored_count AS ignored_count,
                i.skipped_count AS skipped_count, i.unparsed_count AS unparsed_count,
                i.imported_at AS imported_at, i.undone_at AS undone_at,
                i.opening_balance_cents AS opening_balance_cents,
                i.opening_balance_date AS opening_balance_date,
                i.extraction_method AS extraction_method, i.checks_json AS checks_json,
                i.archived_path AS archived_path, i.archived_sha256 AS archived_sha256,
                (i.undone_at IS NULL AND NOT EXISTS (
                  SELECT 1 FROM statement_import_lines l
                  JOIN splits s ON s.transaction_id = l.transaction_id
                  WHERE l.import_id = i.id AND s.reconcile_state = 'y'
                    AND (l.action = 'created' OR (l.action = 'linked' AND s.account_id = l.account_id))
                )) AS undoable
         FROM statement_imports i JOIN accounts a ON a.id = i.account_id
         ${accountId === undefined ? "" : "WHERE i.account_id = ?"}
         ORDER BY i.imported_at DESC, i.id DESC`,
        accountId === undefined ? [] : [accountId],
      );
      return rows.map((row) => ({ ...row, undoable: row.undoable === 1 }));
    },

    async listArchivedStatementImports() {
      const rows = await db.select<{
        id: number;
        archived_path: string;
        archived_sha256: string;
        period_end: string | null;
        account_name: string | null;
      }>(
        `SELECT i.id AS id, i.archived_path AS archived_path, i.archived_sha256 AS archived_sha256,
                i.period_end AS period_end, a.name AS account_name
         FROM statement_imports i JOIN accounts a ON a.id = i.account_id
         WHERE i.archived_path IS NOT NULL
         ORDER BY i.id`,
      );
      return rows.map((r) => ({
        importId: r.id,
        archivedPath: r.archived_path,
        archivedSha256: r.archived_sha256,
        periodEnd: r.period_end,
        accountName: r.account_name,
      }));
    },

    async setArchive(importId, archive) {
      validateImportArchive(archive);
      const result = await db.execute(
        "UPDATE statement_imports SET archived_path = ?, archived_sha256 = ? WHERE id = ?",
        [archive.archived_path, archive.archived_sha256, importId],
      );
      if (result.rowsAffected !== 1) {
        throw new ImportRecordNotFoundError(`statement import ${importId} not found`);
      }
    },

    async getUndoneImportArchive(importId) {
      const rows = await db.select<{
        archived_path: string | null;
        archived_sha256: string | null;
      }>(
        "SELECT archived_path, archived_sha256 FROM statement_imports WHERE id = ? AND undone_at IS NOT NULL",
        [importId],
      );
      if (rows.length === 0) return null;
      return { archivedPath: rows[0].archived_path, archivedSha256: rows[0].archived_sha256 };
    },

    async archiveSharedWithOthers(importId, archivedPath, archivedSha256) {
      if (archivedPath === null && archivedSha256 === null) return false;
      const rows = await db.select<{ n: number }>(
        `SELECT COUNT(*) AS n FROM statement_imports
         WHERE id != ?
           AND ((? IS NOT NULL AND archived_path = ?) OR (? IS NOT NULL AND archived_sha256 = ?))`,
        [importId, archivedPath, archivedPath, archivedSha256, archivedSha256],
      );
      if (rows[0].n > 0) return true;
      // A statement-library row (an upload, or another import's) also keeps the file.
      const library = await db.select<{ n: number }>(
        `SELECT COUNT(*) AS n FROM statement_files
         WHERE NOT (source = 'import' AND import_id IS ?)
           AND ((? IS NOT NULL AND archived_path = ?) OR (? IS NOT NULL AND sha256 = ?))`,
        [importId, archivedPath, archivedPath, archivedSha256, archivedSha256],
      );
      return library[0].n > 0;
    },

    async deleteUndoneImport(importId) {
      const results = await db.batch([
        // The import's own library row (its chunks cascade), only while the import is undone.
        {
          sql: `DELETE FROM statement_files WHERE source = 'import' AND import_id = ?
                AND EXISTS (SELECT 1 FROM statement_imports WHERE id = ? AND undone_at IS NOT NULL)`,
          params: [importId, importId],
        },
        {
          sql: "DELETE FROM statement_imports WHERE id = ? AND undone_at IS NOT NULL",
          params: [importId],
        },
      ]);
      return results[1].rowsAffected === 1;
    },

    async undoImport(importId) {
      const rows = await db.select<{ id: number }>(
        "SELECT id FROM statement_imports WHERE id = ? AND undone_at IS NULL",
        [importId],
      );
      if (rows.length === 0) throw new StatementImportError(UNDO_GONE_MESSAGE);
      const blocked = await countReconciled(importId);
      if (blocked > 0) throw reconciledError(blocked);

      const stmts: BatchStatement[] = [
        {
          sql: `UPDATE statement_imports SET undone_at = undone_at WHERE id = (CASE
                  WHEN undone_at IS NULL
                   AND NOT EXISTS (SELECT 1 ${RECONCILED_LINES_SQL})
                  THEN id ELSE ${RAISE} END)
                AND id = ?`,
          params: [importId, importId],
        },
        {
          sql: `UPDATE splits SET reconcile_state = (
                  SELECT l.prior_state FROM statement_import_lines l
                  WHERE l.import_id = ? AND l.action = 'linked'
                    AND l.transaction_id = splits.transaction_id AND l.account_id = splits.account_id)
                WHERE reconcile_state = 'c' AND EXISTS (
                  SELECT 1 FROM statement_import_lines l
                  WHERE l.import_id = ? AND l.action = 'linked' AND l.prior_state != 'c'
                    AND l.transaction_id = splits.transaction_id AND l.account_id = splits.account_id)`,
          params: [importId, importId],
        },
        {
          sql: `DELETE FROM transactions WHERE id IN (
                  SELECT transaction_id FROM statement_import_lines
                  WHERE import_id = ? AND action = 'created')`,
          params: [importId],
        },
        { sql: "DELETE FROM statement_import_lines WHERE import_id = ?", params: [importId] },
        {
          sql: "UPDATE statement_imports SET undone_at = datetime('now') WHERE id = ?",
          params: [importId],
        },
        // The import's own library row goes with the undo (its chunks cascade), matching
        // backfill, which never re-adds the archive of an undone import.
        {
          sql: "DELETE FROM statement_files WHERE source = 'import' AND import_id = ?",
          params: [importId],
        },
      ];
      let results;
      try {
        results = await db.batch(stmts);
      } catch (error) {
        if (messageOf(error).includes("integer overflow")) {
          const count = await countReconciled(importId);
          if (count > 0) throw reconciledError(count);
          throw new StatementImportError(UNDO_GONE_MESSAGE);
        }
        throw mapSqliteError(error);
      }
      return {
        deleted_transactions: results[2].rowsAffected,
        restored_links: results[1].rowsAffected,
      };
    },

    async latestStatementBalance(accountId) {
      const rows = await db.select<{
        amount_cents: number;
        date: string;
        import_id: number;
        source_file: string;
      }>(
        `SELECT ledger_balance_cents AS amount_cents, ledger_balance_date AS date,
                id AS import_id, source_file AS source_file
         FROM statement_imports
         WHERE account_id = ? AND undone_at IS NULL AND ledger_balance_cents IS NOT NULL
         ORDER BY ledger_balance_date DESC, id DESC LIMIT 1`,
        [accountId],
      );
      return rows[0] ?? null;
    },
  };
}
