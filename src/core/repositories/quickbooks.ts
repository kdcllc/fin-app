/**
 * QuickBooks import repository (goal quickbooks-import). All SQL for the QuickBooks import
 * lives here, over the provenance tables of migration 0022 (`quickbooks_imports`,
 * `quickbooks_import_accounts`, `quickbooks_import_txns`) and the ledger tables.
 */
import type { BatchStatement, Database, SqlValue } from "../db";
import type { AccountSubtype, AccountType } from "../entities";
import { ValidationError, mapSqliteError } from "../errors";
import type { QuickbooksImportMode } from "../quickbooks-types";

/** An account reference inside one commit: an account created by it, or an existing one. */
export type QuickbooksAccountRef = { qb_key: string } | { account_id: number };

/** Everything one QuickBooks import writes, committed as ONE atomic batch. */
export interface QuickbooksCommitInput {
  /** Fields of the `quickbooks_imports` row. */
  import: {
    mode: QuickbooksImportMode;
    /** Base names of the source files (stored as a JSON array). */
    file_names: string[];
    accounts_created: number;
    accounts_matched: number;
    transactions_imported: number;
    transactions_linked: number;
  };
  /** Accounts to CREATE, parents before children; each gets a `quickbooks_import_accounts` row. */
  accounts: {
    qb_key: string;
    name: string;
    type: AccountType;
    subtype: AccountSubtype | null;
    /** True for QuickBooks accounts marked hidden/inactive. */
    archived: boolean;
    parent: QuickbooksAccountRef;
  }[];
  /** Matched existing accounts: a `quickbooks_import_accounts` row each; the account is not modified. */
  account_links: { qb_key: string; account_id: number }[];
  /** Payees to CREATE. */
  payees: { name: string }[];
  /** Transactions to INSERT; each gets a `quickbooks_import_txns` row with `linked = 0`. */
  transactions: {
    txn_key: string;
    /** `YYYY-MM-DD`. */
    date: string;
    memo: string | null;
    /** Printed check number; default null. */
    check_number?: string | null;
    payee: { payee_id: number } | { name: string } | null;
    splits: {
      account: QuickbooksAccountRef;
      /** Signed integer cents, debit-positive; a transaction's splits sum to 0. */
      amount_cents: number;
      memo: string | null;
    }[];
  }[];
  /** Duplicates matched to existing transactions: a `quickbooks_import_txns` row with `linked = 1`. */
  duplicate_links: { txn_key: string; transaction_id: number }[];
  /** Test-only atomicity hook; absent = never fail. */
  fail_after_statement_count?: number;
}

export interface QuickbooksRepo {
  /** Every `quickbooks_import_accounts` link. */
  listAccountLinks(): Promise<{ qb_key: string; account_id: number }[]>;
  /** The `quickbooks_import_txns` links among `keys` (one SELECT per chunk of 500 keys). */
  listTxnLinks(keys: string[]): Promise<{ txn_key: string; transaction_id: number }[]>;
  /**
   * Splits of `accountIds` dated `fromDate`..`toDate` inclusive, excluding transactions
   * already in `quickbooks_import_txns` — the duplicate-detection candidates. `memo` is the
   * transaction's memo. One SELECT per chunk of 500 account ids; ordered by date,
   * transaction id, split id.
   */
  listSplitsInRange(
    accountIds: number[],
    fromDate: string,
    toDate: string,
  ): Promise<
    {
      transaction_id: number;
      account_id: number;
      date: string;
      amount_cents: number;
      memo: string | null;
      check_number: string | null;
    }[]
  >;
  /**
   * Commit one import as ONE atomic `db.batch`. A key that is already linked (the plan is
   * stale) raises `ValidationError`; any failure rolls the whole batch back.
   */
  commitImport(input: QuickbooksCommitInput): Promise<{ import_id: number }>;
}

/** Most values bound in one `IN (...)` list, as ledger.ts and statements.ts do. */
const CHUNK = 500;

const STALE_MESSAGE =
  "This QuickBooks import changed since it was reviewed: an account or transaction is already imported. Review it again.";

function chunks<T>(items: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += CHUNK) out.push(items.slice(i, i + CHUNK));
  return out;
}

function marks(count: number): string {
  return new Array<string>(count).fill("?").join(", ");
}

/** SQL for an account reference: a bound id, or the account this commit created for a key. */
function accountRefSql(ref: QuickbooksAccountRef): { sql: string; params: SqlValue[] } {
  return "qb_key" in ref
    ? {
        sql: "(SELECT account_id FROM quickbooks_import_accounts WHERE qb_key = ?)",
        params: [ref.qb_key],
      }
    : { sql: "?", params: [ref.account_id] };
}

/**
 * Every statement of one commit, in write order. None returns rows (the Rust backend
 * runs each with rusqlite `execute`). Rows just inserted are addressed with
 * `SELECT MAX(id)`: same connection and transaction, so they carry the highest id.
 */
function commitStatements(input: QuickbooksCommitInput): BatchStatement[] {
  const stmts: BatchStatement[] = [];
  const add = (sql: string, params: SqlValue[] = []) => stmts.push({ sql, params });
  const lastImport = "(SELECT MAX(id) FROM quickbooks_imports)";

  add(
    `INSERT INTO quickbooks_imports (mode, file_names, accounts_created, accounts_matched,
       transactions_imported, transactions_linked)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      input.import.mode,
      JSON.stringify(input.import.file_names),
      input.import.accounts_created,
      input.import.accounts_matched,
      input.import.transactions_imported,
      input.import.transactions_linked,
    ],
  );
  for (const account of input.accounts) {
    const parent = accountRefSql(account.parent);
    add(
      `INSERT INTO accounts (name, type, subtype, parent_id, placeholder, archived)
       VALUES (?, ?, ?, ${parent.sql}, 0, ?)`,
      [account.name, account.type, account.subtype, ...parent.params, account.archived ? 1 : 0],
    );
    add(
      `INSERT INTO quickbooks_import_accounts (qb_key, account_id, import_id)
       VALUES (?, (SELECT MAX(id) FROM accounts), ${lastImport})`,
      [account.qb_key],
    );
  }
  for (const link of input.account_links) {
    add(
      `INSERT INTO quickbooks_import_accounts (qb_key, account_id, import_id)
       VALUES (?, ?, ${lastImport})`,
      [link.qb_key, link.account_id],
    );
  }
  for (const payee of input.payees) {
    add("INSERT INTO payees (name) VALUES (?)", [payee.name]);
  }
  for (const txn of input.transactions) {
    let payeeSql = "NULL";
    const payeeParams: SqlValue[] = [];
    if (txn.payee !== null) {
      if ("payee_id" in txn.payee) {
        payeeSql = "?";
        payeeParams.push(txn.payee.payee_id);
      } else {
        payeeSql = "(SELECT MAX(id) FROM payees WHERE name = ?)";
        payeeParams.push(txn.payee.name);
      }
    }
    add(
      `INSERT INTO transactions (date, payee_id, memo, check_number, source) VALUES (?, ${payeeSql}, ?, ?, 'manual')`,
      [txn.date, ...payeeParams, txn.memo, txn.check_number ?? null],
    );
    for (const split of txn.splits) {
      const account = accountRefSql(split.account);
      add(
        `INSERT INTO splits (transaction_id, account_id, amount_cents, memo, reconcile_state)
         VALUES ((SELECT MAX(id) FROM transactions), ${account.sql}, ?, ?, 'n')`,
        [...account.params, split.amount_cents, split.memo],
      );
    }
    add(
      `INSERT INTO quickbooks_import_txns (txn_key, transaction_id, import_id, linked)
       VALUES (?, (SELECT MAX(id) FROM transactions), ${lastImport}, 0)`,
      [txn.txn_key],
    );
  }
  for (const link of input.duplicate_links) {
    add(
      `INSERT INTO quickbooks_import_txns (txn_key, transaction_id, import_id, linked)
       VALUES (?, ?, ${lastImport}, 1)`,
      [link.txn_key, link.transaction_id],
    );
  }
  return stmts;
}

export function createQuickbooksRepo(db: Database): QuickbooksRepo {
  return {
    async listAccountLinks() {
      return db.select<{ qb_key: string; account_id: number }>(
        "SELECT qb_key, account_id FROM quickbooks_import_accounts ORDER BY qb_key",
      );
    },

    async listTxnLinks(keys) {
      const links: { txn_key: string; transaction_id: number }[] = [];
      for (const chunk of chunks([...new Set(keys)])) {
        const rows = await db.select<{ txn_key: string; transaction_id: number }>(
          `SELECT txn_key, transaction_id FROM quickbooks_import_txns
           WHERE txn_key IN (${marks(chunk.length)})
           ORDER BY txn_key`,
          chunk,
        );
        links.push(...rows);
      }
      return links;
    },

    async listSplitsInRange(accountIds, fromDate, toDate) {
      const rows: {
        transaction_id: number;
        account_id: number;
        date: string;
        amount_cents: number;
        memo: string | null;
        check_number: string | null;
        split_id: number;
      }[] = [];
      for (const chunk of chunks([...new Set(accountIds)])) {
        rows.push(
          ...(await db.select<{
            transaction_id: number;
            account_id: number;
            date: string;
            amount_cents: number;
            memo: string | null;
            check_number: string | null;
            split_id: number;
          }>(
            `SELECT s.transaction_id AS transaction_id, s.account_id AS account_id, t.date AS date,
                    s.amount_cents AS amount_cents, t.memo AS memo, t.check_number AS check_number, s.id AS split_id
             FROM splits s JOIN transactions t ON t.id = s.transaction_id
             WHERE s.account_id IN (${marks(chunk.length)})
               AND t.date >= ? AND t.date <= ?
               AND NOT EXISTS (SELECT 1 FROM quickbooks_import_txns q
                               WHERE q.transaction_id = s.transaction_id)
             ORDER BY t.date, s.transaction_id, s.id`,
            [...chunk, fromDate, toDate],
          )),
        );
      }
      rows.sort(
        (a, b) =>
          a.date.localeCompare(b.date) ||
          a.transaction_id - b.transaction_id ||
          a.split_id - b.split_id,
      );
      return rows.map((row) => ({
        transaction_id: row.transaction_id,
        account_id: row.account_id,
        date: row.date,
        amount_cents: row.amount_cents,
        memo: row.memo,
        check_number: row.check_number,
      }));
    },

    async commitImport(input) {
      const stmts = commitStatements(input);
      if (input.fail_after_statement_count !== undefined) {
        // Test-only: poison the batch after N statements so atomicity is provable
        // (violates the `mode` CHECK constraint).
        stmts.splice(Math.max(0, input.fail_after_statement_count), 0, {
          sql: "INSERT INTO quickbooks_imports (mode, file_names) VALUES ('injected failure', '[]')",
          params: [],
        });
      }
      let results;
      try {
        results = await db.batch(stmts);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (
          message.includes("UNIQUE constraint failed") &&
          (message.includes("quickbooks_import_accounts") ||
            message.includes("quickbooks_import_txns"))
        ) {
          throw new ValidationError(STALE_MESSAGE);
        }
        throw mapSqliteError(error);
      }
      return { import_id: results[0].lastInsertId };
    },
  };
}
