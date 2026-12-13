/**
 * QuickBooks import repository (goal quickbooks-import). All SQL for the QuickBooks import
 * lives here, over the provenance tables of migration 0022 (`quickbooks_imports`,
 * `quickbooks_import_accounts`, `quickbooks_import_txns`) and the ledger tables.
 *
 * Task 01 ships the interface and a stub factory; the bodies land in a later task.
 */
import type { Database } from "../db";
import type { AccountSubtype, AccountType } from "../entities";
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
  /** The `quickbooks_import_txns` links among `keys`. */
  listTxnLinks(keys: string[]): Promise<{ txn_key: string; transaction_id: number }[]>;
  /**
   * Splits of `accountIds` dated `fromDate`..`toDate` inclusive, excluding transactions
   * already in `quickbooks_import_txns` — the duplicate-detection candidates.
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
    }[]
  >;
  /** Commit one import as ONE atomic `db.batch`. */
  commitImport(input: QuickbooksCommitInput): Promise<{ import_id: number }>;
}

export function createQuickbooksRepo(db: Database): QuickbooksRepo {
  void db;
  return {
    async listAccountLinks() {
      throw new Error("not implemented");
    },
    async listTxnLinks() {
      throw new Error("not implemented");
    },
    async listSplitsInRange() {
      throw new Error("not implemented");
    },
    async commitImport() {
      throw new Error("not implemented");
    },
  };
}
