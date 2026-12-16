/** Payee-alias repository: statement-name keys remembered as payees. */
import type { BatchStatement, Database, SqlValue } from "../db";

export interface PayeeAliasMatch {
  alias_key: string;
  payee_id: number;
  payee_name: string;
  default_category_id: number | null;
}

export interface PayeeAliasesRepo {
  /** Aliases for the keys, non-archived payees only. */
  findByKeys(keys: string[]): Promise<PayeeAliasMatch[]>;
}

const CHUNK = 500;

/**
 * Upsert statement for use inside an importer's atomic batch. A payee given by
 * name must be created earlier in the same batch (`MAX(id)` picks it over an
 * archived namesake).
 */
export function aliasUpsertStatement(
  aliasKey: string,
  payee: { payee_id: number } | { name: string },
): BatchStatement {
  const params: SqlValue[] = [aliasKey];
  let payeeSql: string;
  if ("payee_id" in payee) {
    payeeSql = "?";
    params.push(payee.payee_id);
  } else {
    payeeSql = "(SELECT MAX(id) FROM payees WHERE name = ?)";
    params.push(payee.name);
  }
  return {
    sql: `INSERT INTO payee_aliases (alias_key, payee_id) VALUES (?, ${payeeSql})
          ON CONFLICT(alias_key) DO UPDATE SET payee_id = excluded.payee_id, updated_at = datetime('now')`,
    params,
  };
}

/** Remembers a key for a payee only when no payee has that key yet. */
export function aliasInsertIfAbsentStatement(aliasKey: string, payeeId: number): BatchStatement {
  return {
    sql: `INSERT INTO payee_aliases (alias_key, payee_id) VALUES (?, ?)
          ON CONFLICT(alias_key) DO NOTHING`,
    params: [aliasKey, payeeId],
  };
}

export function createPayeeAliasesRepo(db: Database): PayeeAliasesRepo {
  return {
    async findByKeys(keys) {
      const distinct = [...new Set(keys)];
      const out: PayeeAliasMatch[] = [];
      for (let i = 0; i < distinct.length; i += CHUNK) {
        const chunk = distinct.slice(i, i + CHUNK);
        const rows = await db.select<PayeeAliasMatch>(
          `SELECT a.alias_key, a.payee_id, p.name AS payee_name, p.default_category_id
           FROM payee_aliases a JOIN payees p ON p.id = a.payee_id
           WHERE p.archived = 0 AND a.alias_key IN (${chunk.map(() => "?").join(", ")})
           ORDER BY a.alias_key`,
          chunk,
        );
        out.push(...rows);
      }
      return out;
    },
  };
}
