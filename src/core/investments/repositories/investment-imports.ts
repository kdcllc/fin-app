/** Staged-import bookkeeping (`investment_imports`, `investment_import_lines`; module version 2). */
import type { Database } from "../../db";
import { ValidationError } from "../../errors";
import type { InvestmentImportSource } from "../import-types";

export interface InvestmentImport {
  id: number;
  source: InvestmentImportSource;
  file_name: string;
  investment_account_id: number;
  imported_at: string;
  created_count: number;
  skipped_count: number;
  unparsed_count: number;
}

export interface NewInvestmentImport {
  source: InvestmentImportSource;
  file_name: string;
  investment_account_id: number;
  created_count: number;
  skipped_count: number;
  unparsed_count: number;
}

export interface NewInvestmentImportLine {
  line_key: string;
  content_hash: string;
  action: "created" | "skipped_duplicate";
  /** The transaction a `created` line wrote; null for a skipped duplicate. */
  transaction_id: number | null;
}

export interface InvestmentImportsRepo {
  createImport(input: NewInvestmentImport): Promise<InvestmentImport>;
  /** The subset of `keys` already stored for the account (batched). */
  existingLineKeys(accountId: number, keys: readonly string[]): Promise<Set<string>>;
  /** The subset of `hashes` already stored for the account (batched). */
  existingContentHashes(accountId: number, hashes: readonly string[]): Promise<Set<string>>;
  recordLines(
    importId: number,
    accountId: number,
    lines: readonly NewInvestmentImportLine[],
  ): Promise<void>;
  /** Imports newest first, optionally for one account. */
  listImports(accountId?: number): Promise<InvestmentImport[]>;
}

const COLUMNS =
  "id, source, file_name, investment_account_id, imported_at, created_count, skipped_count, unparsed_count";
const CHUNK = 400;

export function createInvestmentImportsRepo(db: Database): InvestmentImportsRepo {
  async function existing(
    accountId: number,
    column: "line_key" | "content_hash",
    values: readonly string[],
  ): Promise<Set<string>> {
    const found = new Set<string>();
    const unique = [...new Set(values)];
    for (let i = 0; i < unique.length; i += CHUNK) {
      const chunk = unique.slice(i, i + CHUNK);
      const rows = await db.select<{ value: string }>(
        `SELECT ${column} AS value FROM investment_import_lines
         WHERE investment_account_id = ? AND ${column} IN (${chunk.map(() => "?").join(", ")})`,
        [accountId, ...chunk],
      );
      for (const row of rows) found.add(row.value);
    }
    return found;
  }

  return {
    async createImport(input) {
      if (input.file_name.trim() === "") throw new ValidationError("An import needs a file name.");
      const result = await db.execute(
        `INSERT INTO investment_imports
           (source, file_name, investment_account_id, created_count, skipped_count, unparsed_count)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          input.source,
          input.file_name,
          input.investment_account_id,
          input.created_count,
          input.skipped_count,
          input.unparsed_count,
        ],
      );
      const rows = await db.select<InvestmentImport>(
        `SELECT ${COLUMNS} FROM investment_imports WHERE id = ?`,
        [result.lastInsertId],
      );
      return rows[0];
    },

    existingLineKeys: (accountId, keys) => existing(accountId, "line_key", keys),

    existingContentHashes: (accountId, hashes) => existing(accountId, "content_hash", hashes),

    async recordLines(importId, accountId, lines) {
      for (const line of lines) {
        await db.execute(
          `INSERT INTO investment_import_lines
             (import_id, investment_account_id, line_key, content_hash, action, transaction_id)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [importId, accountId, line.line_key, line.content_hash, line.action, line.transaction_id],
        );
      }
    },

    listImports(accountId) {
      return accountId === undefined
        ? db.select<InvestmentImport>(`SELECT ${COLUMNS} FROM investment_imports ORDER BY id DESC`)
        : db.select<InvestmentImport>(
            `SELECT ${COLUMNS} FROM investment_imports WHERE investment_account_id = ? ORDER BY id DESC`,
            [accountId],
          );
    },
  };
}
