import type { BatchStatement, Database, SqlValue } from "../db";
import type {
  AccountSubtype,
  AccountSystemRole,
  AccountType,
  LedgerAccount,
  LedgerAccountPatch,
  NewLedgerAccount,
  NewTransaction,
  ReconcileCandidate,
  ReconcileState,
  Reconciliation,
  Split,
  Transaction,
  TransactionSource,
  XlsxBusinessKey,
} from "../entities";
import { EntityInUseError, ForeignKeyViolationError, ValidationError } from "../errors";
import { moduleTablesPresent } from "../module-schema";
import { buildUpdate, toFlag } from "./helpers";

/** One split joined to its transaction, as the register query returns it. */
export interface RegisterSplitRow {
  split_id: number;
  transaction_id: number;
  /** ISO date `YYYY-MM-DD`. */
  date: string;
  payee_id: number | null;
  transaction_memo: string | null;
  split_memo: string | null;
  /** Signed integer cents, debit-positive. */
  amount_cents: number;
  reconcile_state: ReconcileState;
}

/** Raw (debit-positive) split sum for one account. */
export interface AccountBalanceRow {
  account_id: number;
  /** Signed integer cents, debit-positive. */
  balance_cents: number;
}

/** The xlsx identity snapshot of one `source = 'xlsx'` transaction of ANY shape. */
export interface XlsxIdentityRow {
  id: number;
  payee_id: number;
  import_account_id: number;
  /** ISO date `YYYY-MM-DD`. */
  date: string;
  /** Integer cents — never a float. */
  import_amount_cents: number;
  source_sheet: string;
  source_row: number;
  source_col: number;
  occurrence_index: number;
}

/** One cell of a workbook on one import account and day, whatever the payee. */
export interface XlsxCellKey {
  account_id: number;
  /** ISO date `YYYY-MM-DD`. */
  date: string;
  /** Integer cents — never a float. */
  amount_cents: number;
  source_sheet: string;
  source_row: number;
  source_col: number;
  occurrence_index: number;
}

/** A transaction located by its `external_ref`, with whether it is payment-shaped. */
export interface TransactionRefRow {
  id: number;
  external_ref: string;
  /** Same predicate as the payments facade: payee, exactly two splits, EXPENSE + ASSET/LIABILITY. */
  payment_shaped: boolean;
}

/** Per-account reconcile summary row (raw, debit-positive sum of the account's `y` splits). */
export interface ReconcileSummaryRow {
  account_id: number;
  reconciled_raw_cents: number;
  last_statement_date: string | null;
}

/** 4 bound params per key; 100 keys stays far below SQLite's variable limit. */
const IDENTITY_KEY_CHUNK_SIZE = 100;
const EXTERNAL_REF_CHUNK_SIZE = 500;

export interface RegisterQuery {
  /** Inclusive ISO lower bound. Default: no lower bound. */
  from?: string;
  /** Inclusive ISO upper bound. Default: no upper bound. */
  to?: string;
}

/**
 * SQL-level ledger operations. No transaction-level domain validation lives
 * here (balance, placeholder, reconcile locks) — that is `src/core/ledger.ts`.
 * Account structure rules (parent type, subtype, cycles, system accounts) ARE
 * enforced here. Every write is one `db.batch`, so it is atomic, except `finishReconciliation`:
 * its two statements are atomic only when run inside `inTransaction`.
 *
 * `inTransaction` opens ONE `Database.transaction` and hands the work a repo wired to
 * the transaction handle. Calling it, or `finish` (`reconciliation.ts`), which uses it, on a
 * repo already wired to a transaction (`Repositories.withTransaction`) would nest transactions
 * and is not supported.
 */
export interface GnucashBookImportInput {
  /** Accounts to CREATE, parents before children; reused/mapped accounts are never modified. */
  accounts: {
    gnucash_guid: string;
    name: string;
    type: AccountType;
    subtype: AccountSubtype | null;
    parent: { gnucash_guid: string } | { account_id: number };
    placeholder: boolean;
    archived: boolean;
  }[];
  /** Payees to CREATE. */
  payees: { name: string }[];
  transactions: {
    txn_guid: string;
    date: string;
    payee: { payee_id: number } | { name: string } | null;
    memo: string | null;
    /** Default null. */
    check_number?: string | null;
    splits: {
      account: { gnucash_guid: string } | { account_id: number };
      amount_cents: number;
      memo: string | null;
      reconcile_state: ReconcileState;
    }[];
  }[];
  /** Sets ONLY `gnucash_guid` on existing matched accounts. */
  account_links: { account_id: number; gnucash_guid: string }[];
  links: { txn_guid: string; transaction_id: number }[];
  /** Test-only atomicity hook. */
  fail_after_statement_count?: number;
}

export interface GnucashBookImportResult {
  accounts_created: number;
  accounts_linked: number;
  payees_created: number;
  transactions_inserted: number;
  links_created: number;
}

export interface LedgerRepo {
  /** All accounts ordered by id (placeholders and archived included). */
  listAccounts(): Promise<LedgerAccount[]>;
  /** Account by id, or `null` when unknown. */
  getAccount(id: number): Promise<LedgerAccount | null>;
  /** The account carrying a system role, or `null` when absent. */
  getSystemAccount(role: AccountSystemRole): Promise<LedgerAccount | null>;
  /**
   * Insert an account. An unknown `parent_id` raises `ForeignKeyViolationError`;
   * a `type` differing from the parent's or an invalid subtype raises `ValidationError`.
   */
  insertAccount(account: NewLedgerAccount): Promise<LedgerAccount>;
  /**
   * Apply a partial patch; returns the updated row, or `null` when `id` is unknown.
   * Enforces parent type, subtype validity, no cycles, and that system accounts
   * are not re-parented or archived (`ValidationError`).
   */
  updateAccount(id: number, patch: LedgerAccountPatch): Promise<LedgerAccount | null>;
  /** Soft-archive (additive to the task 01 contract); false when `id` is unknown; system accounts raise `ValidationError`. */
  archiveAccount(id: number): Promise<boolean>;
  /**
   * Hard delete; returns false when `id` is unknown. System accounts raise
   * `ValidationError`; an account with splits, children or payee defaults raises `EntityInUseError`.
   */
  deleteAccount(id: number): Promise<boolean>;
  /** Whether a payee id exists (additive; lets the domain raise `ForeignKeyViolationError` naming the id). */
  payeeExists(id: number): Promise<boolean>;
  /** Transaction with its splits (ordered by split id), or `null` when unknown. */
  getTransaction(id: number): Promise<Transaction | null>;
  /**
   * Locate a split by id with one read-only query: its transaction id and its 0-based
   * position in `getTransaction(transaction_id).splits` (ordered by split id). `null` for an
   * unknown, non-integer or non-positive id.
   */
  getSplitLocation(
    splitId: number,
  ): Promise<{ transaction_id: number; split_index: number } | null>;
  /** Insert a transaction and its splits in one batch; returns the stored row. */
  insertTransaction(transaction: NewTransaction): Promise<Transaction>;
  /** Replace a transaction's fields and splits in one batch; `null` when `id` is unknown. */
  replaceTransaction(id: number, transaction: NewTransaction): Promise<Transaction | null>;
  /** Delete a transaction (splits cascade); returns false when `id` is unknown. */
  deleteTransaction(id: number): Promise<boolean>;
  /**
   * Additive: delete several transactions and optionally replace one (same id)
   * or insert a new one, ALL in one batch. Returns the stored replaced/inserted
   * transaction, or `null` when neither was requested.
   */
  rewriteTransactions(changes: {
    deleteIds: number[];
    replace?: { id: number; transaction: NewTransaction };
    insert?: NewTransaction;
  }): Promise<Transaction | null>;
  /**
   * Additive, read-only: every `source = 'xlsx'` transaction of ANY shape (edited
   * multi-split ones included) whose snapshot business key matches one of `keys`
   * (`account_id` ↔ `import_account_id`), ordered by id. One SELECT per chunk of
   * 100 distinct keys.
   */
  listXlsxIdentities(keys: XlsxBusinessKey[]): Promise<XlsxIdentityRow[]>;
  /**
   * Additive, read-only: every `source = 'xlsx'` transaction on the same import account, date,
   * amount and source cell (sheet, row, column, occurrence) as one of `keys`, whatever its payee,
   * ordered by id. One SELECT per chunk of 100 distinct keys.
   */
  listXlsxIdentitiesByCell(keys: XlsxCellKey[]): Promise<XlsxIdentityRow[]>;
  /**
   * Additive, read-only: every transaction of `source` whose `external_ref` is in
   * `refs`, ordered by id, with its payment-shaped flag. One SELECT per chunk of
   * 500 refs.
   */
  listTransactionsByExternalRef(
    source: TransactionSource,
    refs: string[],
  ): Promise<TransactionRefRow[]>;
  /** Splits of one account in the window, ordered by date, transaction id, split id. */
  listSplitsForAccount(accountId: number, query?: RegisterQuery): Promise<RegisterSplitRow[]>;
  /** Raw split sums per account for transactions dated on or before `asOf` (default: all dates). */
  sumSplitsByAccount(asOf?: string): Promise<AccountBalanceRow[]>;
  /** Existing GnuCash overlap links for the given transaction GUIDs. */
  listGnucashImportLinks(
    txnGuids: string[],
  ): Promise<{ txn_guid: string; transaction_id: number }[]>;
  /** Write a whole GnuCash book import (accounts, payees, transactions, links) in one batch. */
  importGnucashBook(input: GnucashBookImportInput): Promise<GnucashBookImportResult>;
  /** Raw (debit-positive) sum of the account's reconciled (`y`) splits. */
  sumReconciledRaw(accountId: number): Promise<number>;
  /**
   * Raw sum of the account's cleared (`c`) splits in transactions that qualify for finish:
   * dated on or before `toDate` and with no `n` split of this account.
   */
  sumClearedRaw(accountId: number, toDate: string): Promise<number>;
  /**
   * One row per transaction with an open (`n`/`c`) split of the account, dated on or before
   * `toDate` when given; by date then id. `amount_cents` sums the open splits only;
   * `reconcile_state` is `n` when any open split is `n`, else `c`.
   */
  listReconcileCandidates(accountId: number, toDate?: string): Promise<ReconcileCandidate[]>;
  /** Set `toState` on the account's splits in `transactionId` that currently have a state in `fromStates` (one batch); returns the rows changed. */
  setSplitStates(
    accountId: number,
    transactionId: number,
    fromStates: ReconcileState[],
    toState: ReconcileState,
  ): Promise<number>;
  /**
   * Set one split's state `from` -> `to` (`n`/`c` only): a single guarded UPDATE that never
   * touches `y` and never changes split ids. Returns the rows changed (0 when the split is
   * missing or not in `from`).
   */
  setSplitReconcileState(splitId: number, from: "n" | "c", to: "n" | "c"): Promise<number>;
  /**
   * Run `work` inside ONE `Database.transaction`, passing a repo wired to the transaction
   * handle. A throw rolls everything back. Nesting (calling this on a transaction-wired
   * repo) is not supported.
   */
  inTransaction<T>(work: (tx: LedgerRepo) => Promise<T>): Promise<T>;
  /**
   * Distinct transactions and splits that a finish at `toDate` would reconcile: the `c`
   * splits of the account in qualifying transactions (dated on or before `toDate`, no `n` split).
   */
  countQualifying(
    accountId: number,
    toDate: string,
  ): Promise<{ transactionCount: number; splitCount: number }>;
  /** The account's in-progress reconciliation, or `null`. */
  getInProgressReconciliation(accountId: number): Promise<Reconciliation | null>;
  /** Insert an in-progress reconciliation (one per account, enforced by the schema). */
  insertInProgressReconciliation(
    accountId: number,
    statementDate: string,
    endingBalanceCents: number,
    startedAt: string,
  ): Promise<Reconciliation>;
  /** Update the date and ending balance of an in-progress row. */
  updateInProgressReconciliation(
    id: number,
    statementDate: string,
    endingBalanceCents: number,
  ): Promise<Reconciliation | null>;
  /**
   * Two statements, meant to run inside `inTransaction`: first turn the `c` splits of
   * qualifying transactions into `y`, then mark the in-progress row finished with the
   * given counts. Returns the finished row, or `null` when the row UPDATE matched no
   * in-progress row (the caller must then throw so the transaction rolls back).
   */
  finishReconciliation(
    id: number,
    accountId: number,
    toDate: string,
    finishedAt: string,
    counts: { transactionCount: number; splitCount: number },
  ): Promise<Reconciliation | null>;
  /** The account's finished reconciliations, newest first. */
  listFinishedReconciliations(accountId: number): Promise<Reconciliation[]>;
  /** For every account: raw reconciled sum and the latest finished statement date. */
  listReconcileSummaries(): Promise<ReconcileSummaryRow[]>;
}

interface AccountRow {
  id: number;
  name: string;
  type: AccountType;
  subtype: AccountSubtype | null;
  parent_id: number | null;
  placeholder: 0 | 1;
  system_role: AccountSystemRole | null;
  last4: string | null;
  gnucash_guid: string | null;
  archived: 0 | 1;
  /** Migration 0034; absent on older schemas. */
  commodity_id?: number | null;
}

/**
 * `*` rather than a column list so the same query reads books before and after
 * migration 0034 (which added `commodity_id`).
 */
const ACCOUNT_COLUMNS = "*";

function toAccount(row: AccountRow): LedgerAccount {
  const { commodity_id: commodityId, ...rest } = row;
  const account: LedgerAccount = {
    ...rest,
    placeholder: row.placeholder === 1,
    archived: row.archived === 1,
  };
  // Present only on holding accounts, so plain accounts keep their exact shape.
  if (commodityId !== null && commodityId !== undefined) account.commodity_id = commodityId;
  return account;
}

/** A split row as stored; `quantity` is dropped when null (see `Split.quantity`). */
function toSplit(row: Split): Split {
  const { quantity, ...rest } = row;
  return quantity === null || quantity === undefined ? rest : { ...rest, quantity };
}

interface TransactionRow {
  id: number;
  date: string;
  payee_id: number | null;
  memo: string | null;
  source: TransactionSource;
  external_ref: string | null;
  source_sheet: string | null;
  source_row: number | null;
  source_col: number | null;
  occurrence_index: number | null;
  import_account_id: number | null;
  import_amount_cents: number | null;
  created_at: string;
  check_number: string | null;
}

const TRANSACTION_COLUMNS =
  "id, date, payee_id, memo, source, external_ref, source_sheet, source_row, source_col, occurrence_index, import_account_id, import_amount_cents, created_at, check_number";

const RECONCILIATION_COLUMNS =
  "id, account_id, statement_date, ending_balance_cents, status, split_count, transaction_count, started_at, finished_at";

/** SQL fragment (alias `s`): the split's transaction has no `n` split in the same account. */
const NO_OPEN_N_SPLIT = `NOT EXISTS (SELECT 1 FROM splits n WHERE n.transaction_id = s.transaction_id AND n.account_id = s.account_id AND n.reconcile_state = 'n')`;

const SPLIT_INSERT_SQL =
  "INSERT INTO splits (transaction_id, account_id, amount_cents, memo, reconcile_state) VALUES (?, ?, ?, ?, ?)";

/** Same as {@link SPLIT_INSERT_SQL} plus the 0034 `quantity` column (holding splits only). */
const SPLIT_INSERT_QTY_SQL =
  "INSERT INTO splits (transaction_id, account_id, amount_cents, memo, reconcile_state, quantity) VALUES (?, ?, ?, ?, ?, ?)";

const VALID_SUBTYPES: Record<AccountType, readonly AccountSubtype[]> = {
  ASSET: ["bank", "cash", "savings"],
  LIABILITY: ["credit_card", "loan"],
  INCOME: [],
  EXPENSE: [],
  EQUITY: [],
};

function assertValidSubtype(type: AccountType, subtype: AccountSubtype | null): void {
  if (subtype !== null && !VALID_SUBTYPES[type].includes(subtype)) {
    throw new ValidationError(`Subtype "${subtype}" is not valid for ${type} accounts.`);
  }
}

function assertValidLast4(last4: string | null | undefined): void {
  if (last4 !== undefined && last4 !== null && !/^\d{4}$/.test(last4)) {
    throw new ValidationError("Account last4 must be exactly four digits when provided.");
  }
}

/** An account reference inside the import batch: a bound id, or the account just created with this guid. */
function accountRef(ref: { gnucash_guid: string } | { account_id: number }): {
  sql: string;
  params: SqlValue[];
} {
  return "gnucash_guid" in ref
    ? { sql: "(SELECT MAX(id) FROM accounts WHERE gnucash_guid = ?)", params: [ref.gnucash_guid] }
    : { sql: "?", params: [ref.account_id] };
}

/**
 * Every statement of one GnuCash book import, in write order. None of them
 * returns rows: the Rust backend runs each with rusqlite `execute`, which
 * rejects row-returning statements (better-sqlite3 would not notice).
 */
function importStatements(input: GnucashBookImportInput): BatchStatement[] {
  const statements: BatchStatement[] = [];
  for (const account of input.accounts) {
    const parent = accountRef(account.parent);
    statements.push({
      sql: `INSERT INTO accounts (name, type, subtype, parent_id, placeholder, gnucash_guid, archived) VALUES (?, ?, ?, ${parent.sql}, ?, ?, ?)`,
      params: [
        account.name,
        account.type,
        account.subtype,
        ...parent.params,
        account.placeholder ? 1 : 0,
        account.gnucash_guid,
        account.archived ? 1 : 0,
      ],
    });
  }
  for (const payee of input.payees) {
    statements.push({ sql: "INSERT INTO payees (name) VALUES (?)", params: [payee.name] });
  }
  for (const transaction of input.transactions) {
    let payeeSql = "?";
    let payeeParams: SqlValue[] = [null];
    if (transaction.payee !== null) {
      if ("payee_id" in transaction.payee) {
        payeeParams = [transaction.payee.payee_id];
      } else {
        payeeSql = "(SELECT MAX(id) FROM payees WHERE name = ?)";
        payeeParams = [transaction.payee.name];
      }
    }
    statements.push({
      sql: `INSERT INTO transactions (date, payee_id, memo, check_number, source, external_ref) VALUES (?, ${payeeSql}, ?, ?, 'gnucash', ?)`,
      params: [
        transaction.date,
        ...payeeParams,
        transaction.memo,
        transaction.check_number ?? null,
        transaction.txn_guid,
      ],
    });
    for (const split of transaction.splits) {
      const account = accountRef(split.account);
      statements.push({
        sql: `INSERT INTO splits (transaction_id, account_id, amount_cents, memo, reconcile_state) VALUES ((SELECT MAX(id) FROM transactions), ${account.sql}, ?, ?, ?)`,
        params: [...account.params, split.amount_cents, split.memo, split.reconcile_state],
      });
    }
  }
  for (const link of input.account_links) {
    statements.push({
      sql: "UPDATE accounts SET gnucash_guid = ? WHERE id = ? AND gnucash_guid IS NULL",
      params: [link.gnucash_guid, link.account_id],
    });
    // Guard (returns no rows): raises integer overflow unless the account now
    // holds the guid, which rolls the whole batch back.
    statements.push({
      sql: "UPDATE accounts SET gnucash_guid = gnucash_guid WHERE id = (CASE WHEN (SELECT gnucash_guid FROM accounts WHERE id = ?) IS ? THEN ? ELSE abs(-9223372036854775808) END)",
      params: [link.account_id, link.gnucash_guid, link.account_id],
    });
  }
  for (const link of input.links) {
    statements.push({
      sql: "INSERT INTO gnucash_import_links (txn_guid, transaction_id) VALUES (?, ?)",
      params: [link.txn_guid, link.transaction_id],
    });
  }
  return statements;
}

export function createLedgerRepo(db: Database): LedgerRepo {
  async function getAccount(id: number): Promise<LedgerAccount | null> {
    const rows = await db.select<AccountRow>(
      `SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE id = ?`,
      [id],
    );
    return rows.length > 0 ? toAccount(rows[0]) : null;
  }

  async function requireAccount(id: number, label: string): Promise<LedgerAccount> {
    const account = await getAccount(id);
    if (account === null) {
      throw new ForeignKeyViolationError(`${label} ${id} does not exist.`);
    }
    return account;
  }

  async function count(sql: string, params: SqlValue[]): Promise<number> {
    const rows = await db.select<{ count: number }>(sql, params);
    return rows[0]?.count ?? 0;
  }

  async function getTransaction(id: number): Promise<Transaction | null> {
    const rows = await db.select<TransactionRow>(
      `SELECT ${TRANSACTION_COLUMNS} FROM transactions WHERE id = ?`,
      [id],
    );
    if (rows.length === 0) return null;
    // `*` reads `quantity` on 0034+ books and still works on older schemas.
    const splits = await db.select<Split>(
      "SELECT * FROM splits WHERE transaction_id = ? ORDER BY id",
      [id],
    );
    return { ...rows[0], splits: splits.map(toSplit) };
  }

  /**
   * Split inserts for one transaction. `transactionId` is a bound id, or `null`
   * to reference the row just inserted earlier in the same batch (same
   * connection and transaction, so it carries the highest id).
   */
  function splitStatements(
    transactionId: number | null,
    transaction: NewTransaction,
  ): BatchStatement[] {
    return transaction.splits.map((split) => {
      // The quantity column is named only when a split carries one, so books without
      // investments (and pre-0034 schemas) run the exact statements they always did.
      const hasQuantity = split.quantity !== undefined && split.quantity !== null;
      const sql =
        transactionId === null
          ? hasQuantity
            ? "INSERT INTO splits (transaction_id, account_id, amount_cents, memo, reconcile_state, quantity) VALUES ((SELECT MAX(id) FROM transactions), ?, ?, ?, ?, ?)"
            : "INSERT INTO splits (transaction_id, account_id, amount_cents, memo, reconcile_state) VALUES ((SELECT MAX(id) FROM transactions), ?, ?, ?, ?)"
          : hasQuantity
            ? SPLIT_INSERT_QTY_SQL
            : SPLIT_INSERT_SQL;
      return {
        sql,
        params: [
          ...(transactionId === null ? [] : [transactionId]),
          split.account_id,
          split.amount_cents,
          split.memo ?? null,
          split.reconcile_state ?? "n",
          ...(hasQuantity ? [split.quantity as number] : []),
        ],
      };
    });
  }

  function insertStatements(transaction: NewTransaction): BatchStatement[] {
    return [
      {
        sql: "INSERT INTO transactions (date, payee_id, memo, source, external_ref, source_sheet, source_row, source_col, occurrence_index, import_account_id, import_amount_cents, check_number) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params: [
          transaction.date,
          transaction.payee_id ?? null,
          transaction.memo ?? null,
          transaction.source ?? "manual",
          transaction.external_ref ?? null,
          transaction.source_sheet ?? null,
          transaction.source_row ?? null,
          transaction.source_col ?? null,
          transaction.occurrence_index ?? null,
          transaction.import_account_id ?? null,
          transaction.import_amount_cents ?? null,
          transaction.check_number ?? null,
        ],
      },
      ...splitStatements(null, transaction),
    ];
  }

  async function replaceStatements(
    id: number,
    transaction: NewTransaction,
  ): Promise<BatchStatement[]> {
    const header = buildUpdate(
      "transactions",
      {
        date: transaction.date,
        payee_id: transaction.payee_id ?? null,
        memo: transaction.memo ?? null,
        source: transaction.source,
        external_ref: transaction.external_ref,
        source_sheet: transaction.source_sheet,
        source_row: transaction.source_row,
        source_col: transaction.source_col,
        occurrence_index: transaction.occurrence_index,
        import_account_id: transaction.import_account_id,
        import_amount_cents: transaction.import_amount_cents,
        // undefined keeps the stored number; null clears it.
        check_number: transaction.check_number,
      },
      id,
    );
    if (header === null) throw new Error("replaceTransaction produced no header update.");
    // D5: a date edit into another calendar year moves the retirement tags' tax year with it (the
    // same rule as `reattach`). Runs before the header so the old year is still readable.
    const year = transaction.date.slice(0, 4);
    // The tags live in the Investments module; a book without it has none to move.
    const tagTables = (await moduleTablesPresent(db, "investments"))
      ? ["retirement_contributions", "retirement_distributions"]
      : [];
    const moveTags = tagTables.map((table): BatchStatement => ({
      sql: `UPDATE ${table} SET tax_year = CAST(? AS INTEGER)
              WHERE transaction_id = ?
                AND ? <> (SELECT substr(date, 1, 4) FROM transactions WHERE id = ?)`,
      params: [year, id, year, id],
    }));
    return [
      ...moveTags,
      header,
      { sql: "DELETE FROM splits WHERE transaction_id = ?", params: [id] },
      ...splitStatements(id, transaction),
    ];
  }

  /** True when `candidate` is `id` or one of its descendants. */
  async function isSelfOrDescendant(id: number, candidate: number): Promise<boolean> {
    let current: number | null = candidate;
    const seen = new Set<number>();
    while (current !== null && !seen.has(current)) {
      if (current === id) return true;
      seen.add(current);
      const row: LedgerAccount | null = await getAccount(current);
      current = row?.parent_id ?? null;
    }
    return false;
  }

  async function getReconciliation(id: number): Promise<Reconciliation | null> {
    const rows = await db.select<Reconciliation>(
      `SELECT ${RECONCILIATION_COLUMNS} FROM reconciliations WHERE id = ?`,
      [id],
    );
    return rows[0] ?? null;
  }

  return {
    async listAccounts() {
      const rows = await db.select<AccountRow>(
        `SELECT ${ACCOUNT_COLUMNS} FROM accounts ORDER BY id`,
      );
      return rows.map(toAccount);
    },

    getAccount,

    async getSystemAccount(role) {
      const rows = await db.select<AccountRow>(
        `SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE system_role = ?`,
        [role],
      );
      return rows.length > 0 ? toAccount(rows[0]) : null;
    },

    async insertAccount(account) {
      if (account.name.trim().length === 0) {
        throw new ValidationError("Account name is required.");
      }
      assertValidLast4(account.last4);
      const parent = await requireAccount(account.parent_id, "Parent account");
      if (parent.type !== account.type) {
        throw new ValidationError(
          `Account type ${account.type} must match its parent's type ${parent.type}.`,
        );
      }
      const subtype = account.subtype ?? null;
      assertValidSubtype(account.type, subtype);
      const commodityId = account.commodity_id ?? null;
      const [result] = await db.batch([
        commodityId === null
          ? {
              sql: "INSERT INTO accounts (name, type, subtype, parent_id, placeholder, last4, gnucash_guid) VALUES (?, ?, ?, ?, ?, ?, ?)",
              params: [
                account.name,
                account.type,
                subtype,
                account.parent_id,
                account.placeholder ? 1 : 0,
                account.last4 ?? null,
                account.gnucash_guid ?? null,
              ],
            }
          : {
              sql: "INSERT INTO accounts (name, type, subtype, parent_id, placeholder, last4, gnucash_guid, commodity_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
              params: [
                account.name,
                account.type,
                subtype,
                account.parent_id,
                account.placeholder ? 1 : 0,
                account.last4 ?? null,
                account.gnucash_guid ?? null,
                commodityId,
              ],
            },
      ]);
      const created = await getAccount(result.lastInsertId);
      if (created === null) throw new Error("Account insert did not persist.");
      return created;
    },

    async updateAccount(id, patch) {
      const existing = await getAccount(id);
      if (existing === null) return null;
      if (patch.name !== undefined && patch.name.trim().length === 0) {
        throw new ValidationError("Account name is required.");
      }
      assertValidLast4(patch.last4);
      const isSystem = existing.system_role !== null;
      if (isSystem && patch.parent_id !== undefined && patch.parent_id !== existing.parent_id) {
        throw new ValidationError("System accounts cannot be re-parented.");
      }
      if (isSystem && patch.archived === true) {
        throw new ValidationError("System accounts cannot be archived.");
      }
      if (
        isSystem &&
        patch.placeholder !== undefined &&
        patch.placeholder !== existing.placeholder
      ) {
        throw new ValidationError("System accounts cannot change their placeholder flag.");
      }
      if (isSystem && patch.subtype !== undefined && patch.subtype !== existing.subtype) {
        throw new ValidationError("System accounts cannot change subtype.");
      }
      if (patch.parent_id !== undefined && patch.parent_id !== existing.parent_id) {
        const parent = await requireAccount(patch.parent_id, "Parent account");
        if (parent.type !== existing.type) {
          throw new ValidationError(
            `Account type ${existing.type} must match its parent's type ${parent.type}.`,
          );
        }
        if (await isSelfOrDescendant(id, patch.parent_id)) {
          throw new ValidationError("An account cannot be moved under itself or its descendants.");
        }
      }
      if (patch.subtype !== undefined) {
        assertValidSubtype(existing.type, patch.subtype);
      }
      if (patch.placeholder === true && !existing.placeholder) {
        const splitCount = await count(
          "SELECT COUNT(*) AS count FROM splits WHERE account_id = ?",
          [id],
        );
        if (splitCount > 0) {
          throw new ValidationError("An account with splits cannot become a placeholder.");
        }
      }
      const update = buildUpdate(
        "accounts",
        {
          name: patch.name,
          subtype: patch.subtype,
          parent_id: patch.parent_id,
          placeholder: toFlag(patch.placeholder),
          last4: patch.last4,
          gnucash_guid: patch.gnucash_guid,
          archived: toFlag(patch.archived),
        },
        id,
      );
      const statements: BatchStatement[] = update === null ? [] : [update];
      // Reopening a merged category makes imports use it again: a later plain close must not
      // revive the old merge.
      if (patch.archived === false) {
        statements.push({ sql: "DELETE FROM category_merges WHERE source_id = ?", params: [id] });
      }
      if (statements.length > 0) await db.batch(statements);
      return getAccount(id);
    },

    async archiveAccount(id) {
      const existing = await getAccount(id);
      if (existing === null) return false;
      if (existing.system_role !== null) {
        throw new ValidationError("System accounts cannot be archived.");
      }
      await db.batch([{ sql: "UPDATE accounts SET archived = 1 WHERE id = ?", params: [id] }]);
      return true;
    },

    async deleteAccount(id) {
      const existing = await getAccount(id);
      if (existing === null) return false;
      if (existing.system_role !== null) {
        throw new ValidationError("System accounts cannot be deleted.");
      }
      const [splits, children, payees, imports, reconciliations, statementFiles] =
        await Promise.all([
          count("SELECT COUNT(*) AS count FROM splits WHERE account_id = ?", [id]),
          count("SELECT COUNT(*) AS count FROM accounts WHERE parent_id = ?", [id]),
          count(
            "SELECT COUNT(*) AS count FROM payees WHERE default_category_id = ? OR default_account_id = ?",
            [id, id],
          ),
          count("SELECT COUNT(*) AS count FROM transactions WHERE import_account_id = ?", [id]),
          count("SELECT COUNT(*) AS count FROM reconciliations WHERE account_id = ?", [id]),
          count("SELECT COUNT(*) AS count FROM statement_files WHERE account_id = ?", [id]),
        ]);
      // Statement library rows would be cascade-dropped with the account; refuse instead.
      if (statementFiles > 0) {
        throw new EntityInUseError(
          `Account ${id} has ${statementFiles} statement file(s) in the statement library; remove them from its statements before deleting the account.`,
        );
      }
      if (splits > 0 || children > 0 || payees > 0 || imports > 0 || reconciliations > 0) {
        throw new EntityInUseError(
          `Account ${id} is still referenced by splits, child accounts, payee defaults, imported transactions or reconciliations.`,
        );
      }
      await db.batch([{ sql: "DELETE FROM accounts WHERE id = ?", params: [id] }]);
      return true;
    },

    async payeeExists(id) {
      return (await count("SELECT COUNT(*) AS count FROM payees WHERE id = ?", [id])) > 0;
    },

    getTransaction,

    async getSplitLocation(splitId) {
      if (!Number.isInteger(splitId) || splitId <= 0) return null;
      const rows = await db.select<{ transaction_id: number; split_index: number }>(
        "SELECT s.transaction_id AS transaction_id, (SELECT COUNT(*) FROM splits p WHERE p.transaction_id = s.transaction_id AND p.id < s.id) AS split_index FROM splits s WHERE s.id = ?",
        [splitId],
      );
      return rows.length === 0
        ? null
        : { transaction_id: rows[0].transaction_id, split_index: rows[0].split_index };
    },

    async insertTransaction(transaction) {
      const results = await db.batch(insertStatements(transaction));
      const stored = await getTransaction(results[0].lastInsertId);
      if (stored === null) throw new Error("Transaction insert did not persist.");
      return stored;
    },

    async replaceTransaction(id, transaction) {
      const existing = await getTransaction(id);
      if (existing === null) return null;
      await db.batch(await replaceStatements(id, transaction));
      return getTransaction(id);
    },

    async rewriteTransactions({ deleteIds, replace, insert }) {
      const statements: BatchStatement[] = deleteIds.map((id) => ({
        sql: "DELETE FROM transactions WHERE id = ?",
        params: [id],
      }));
      if (replace !== undefined) {
        statements.push(...(await replaceStatements(replace.id, replace.transaction)));
      }
      const insertIndex = statements.length;
      if (insert !== undefined) statements.push(...insertStatements(insert));
      if (statements.length === 0) return null;
      const results = await db.batch(statements);
      if (replace !== undefined) return getTransaction(replace.id);
      if (insert !== undefined) return getTransaction(results[insertIndex].lastInsertId);
      return null;
    },

    async deleteTransaction(id) {
      const [result] = await db.batch([
        { sql: "DELETE FROM transactions WHERE id = ?", params: [id] },
      ]);
      return result.rowsAffected > 0;
    },

    async listXlsxIdentities(keys) {
      const unique: XlsxBusinessKey[] = [];
      const seen = new Set<string>();
      for (const key of keys) {
        const id = `${key.payee_id}|${key.account_id}|${key.date}|${key.amount_cents}`;
        if (seen.has(id)) continue;
        seen.add(id);
        unique.push(key);
      }
      const matches: XlsxIdentityRow[] = [];
      for (let offset = 0; offset < unique.length; offset += IDENTITY_KEY_CHUNK_SIZE) {
        const chunk = unique.slice(offset, offset + IDENTITY_KEY_CHUNK_SIZE);
        const tuples = chunk.map(() => "(?, ?, ?, ?)").join(", ");
        const params: SqlValue[] = [];
        for (const key of chunk) {
          params.push(key.payee_id, key.account_id, key.date, key.amount_cents);
        }
        const rows = await db.select<XlsxIdentityRow>(
          `SELECT t.id AS id, t.payee_id AS payee_id, t.import_account_id AS import_account_id,
                  t.date AS date, t.import_amount_cents AS import_amount_cents,
                  t.source_sheet AS source_sheet, t.source_row AS source_row,
                  t.source_col AS source_col, t.occurrence_index AS occurrence_index
           FROM transactions t
           WHERE t.source = 'xlsx'
             AND (t.payee_id, t.import_account_id, t.date, t.import_amount_cents) IN (VALUES ${tuples})
           ORDER BY t.id`,
          params,
        );
        matches.push(...rows);
      }
      return matches;
    },

    async listXlsxIdentitiesByCell(keys) {
      const unique: XlsxCellKey[] = [];
      const seen = new Set<string>();
      for (const key of keys) {
        const id = JSON.stringify([
          key.account_id,
          key.date,
          key.amount_cents,
          key.source_sheet,
          key.source_row,
          key.source_col,
          key.occurrence_index,
        ]);
        if (seen.has(id)) continue;
        seen.add(id);
        unique.push(key);
      }
      const matches: XlsxIdentityRow[] = [];
      for (let offset = 0; offset < unique.length; offset += IDENTITY_KEY_CHUNK_SIZE) {
        const chunk = unique.slice(offset, offset + IDENTITY_KEY_CHUNK_SIZE);
        const tuples = chunk.map(() => "(?, ?, ?, ?, ?, ?, ?)").join(", ");
        const params: SqlValue[] = [];
        for (const key of chunk) {
          params.push(
            key.account_id,
            key.date,
            key.amount_cents,
            key.source_sheet,
            key.source_row,
            key.source_col,
            key.occurrence_index,
          );
        }
        const rows = await db.select<XlsxIdentityRow>(
          `SELECT t.id AS id, t.payee_id AS payee_id, t.import_account_id AS import_account_id,
                  t.date AS date, t.import_amount_cents AS import_amount_cents,
                  t.source_sheet AS source_sheet, t.source_row AS source_row,
                  t.source_col AS source_col, t.occurrence_index AS occurrence_index
           FROM transactions t
           WHERE t.source = 'xlsx'
             AND (t.import_account_id, t.date, t.import_amount_cents, t.source_sheet,
                  t.source_row, t.source_col, t.occurrence_index) IN (VALUES ${tuples})
           ORDER BY t.id`,
          params,
        );
        matches.push(...rows);
      }
      return matches;
    },

    async listTransactionsByExternalRef(source, refs) {
      const unique = [...new Set(refs)];
      const matches: TransactionRefRow[] = [];
      for (let offset = 0; offset < unique.length; offset += EXTERNAL_REF_CHUNK_SIZE) {
        const chunk = unique.slice(offset, offset + EXTERNAL_REF_CHUNK_SIZE);
        const placeholders = chunk.map(() => "?").join(", ");
        const rows = await db.select<{ id: number; external_ref: string; payment_shaped: number }>(
          `SELECT t.id AS id, t.external_ref AS external_ref,
                  CASE WHEN t.payee_id IS NOT NULL
                        AND (SELECT COUNT(*) FROM splits c WHERE c.transaction_id = t.id) = 2
                        AND EXISTS (SELECT 1 FROM splits es
                                    JOIN accounts ea ON ea.id = es.account_id AND ea.type = 'EXPENSE'
                                    WHERE es.transaction_id = t.id)
                        AND EXISTS (SELECT 1 FROM splits fs
                                    JOIN accounts fa ON fa.id = fs.account_id AND fa.type IN ('ASSET', 'LIABILITY')
                                    WHERE fs.transaction_id = t.id)
                  THEN 1 ELSE 0 END AS payment_shaped
           FROM transactions t
           WHERE t.source = ? AND t.external_ref IN (${placeholders})
           ORDER BY t.id`,
          [source, ...chunk],
        );
        matches.push(
          ...rows.map((row) => ({
            id: row.id,
            external_ref: row.external_ref,
            payment_shaped: row.payment_shaped === 1,
          })),
        );
      }
      return matches;
    },

    async listSplitsForAccount(accountId, query = {}) {
      const params: SqlValue[] = [accountId];
      let where = "WHERE s.account_id = ?";
      if (query.from !== undefined) {
        where += " AND t.date >= ?";
        params.push(query.from);
      }
      if (query.to !== undefined) {
        where += " AND t.date <= ?";
        params.push(query.to);
      }
      return db.select<RegisterSplitRow>(
        `SELECT s.id AS split_id, s.transaction_id, t.date, t.payee_id, t.memo AS transaction_memo, s.memo AS split_memo, s.amount_cents, s.reconcile_state
         FROM splits s JOIN transactions t ON t.id = s.transaction_id
         ${where}
         ORDER BY t.date, t.id, s.id`,
        params,
      );
    },

    async sumSplitsByAccount(asOf) {
      const params: SqlValue[] = [];
      let where = "";
      if (asOf !== undefined) {
        where = "WHERE t.date <= ?";
        params.push(asOf);
      }
      return db.select<AccountBalanceRow>(
        `SELECT s.account_id, COALESCE(SUM(s.amount_cents), 0) AS balance_cents
         FROM splits s JOIN transactions t ON t.id = s.transaction_id
         ${where}
         GROUP BY s.account_id`,
        params,
      );
    },

    async listGnucashImportLinks(txnGuids) {
      const unique = [...new Set(txnGuids)];
      const links: { txn_guid: string; transaction_id: number }[] = [];
      for (let offset = 0; offset < unique.length; offset += EXTERNAL_REF_CHUNK_SIZE) {
        const chunk = unique.slice(offset, offset + EXTERNAL_REF_CHUNK_SIZE);
        const placeholders = chunk.map(() => "?").join(", ");
        const rows = await db.select<{ txn_guid: string; transaction_id: number }>(
          `SELECT txn_guid, transaction_id FROM gnucash_import_links
           WHERE txn_guid IN (${placeholders})
           ORDER BY txn_guid`,
          chunk,
        );
        links.push(...rows);
      }
      return links;
    },

    async importGnucashBook(input) {
      const statements = importStatements(input);
      if (statements.length === 0) {
        return {
          accounts_created: 0,
          accounts_linked: 0,
          payees_created: 0,
          transactions_inserted: 0,
          links_created: 0,
        };
      }
      if (input.fail_after_statement_count !== undefined) {
        // Test-only: poison the batch after N statements so atomicity is provable.
        statements.splice(Math.max(0, input.fail_after_statement_count), 0, {
          sql: 'INSERT INTO "injected failure after gnucash import statement" DEFAULT VALUES',
          params: [],
        });
      }
      await db.batch(statements);
      return {
        accounts_created: input.accounts.length,
        accounts_linked: input.account_links.length,
        payees_created: input.payees.length,
        transactions_inserted: input.transactions.length,
        links_created: input.links.length,
      };
    },

    async sumReconciledRaw(accountId) {
      const rows = await db.select<{ total: number }>(
        "SELECT COALESCE(SUM(amount_cents), 0) AS total FROM splits WHERE account_id = ? AND reconcile_state = 'y'",
        [accountId],
      );
      return rows[0]?.total ?? 0;
    },

    async sumClearedRaw(accountId, toDate) {
      const rows = await db.select<{ total: number }>(
        `SELECT COALESCE(SUM(s.amount_cents), 0) AS total
         FROM splits s JOIN transactions t ON t.id = s.transaction_id
         WHERE s.account_id = ? AND s.reconcile_state = 'c' AND t.date <= ?
           AND ${NO_OPEN_N_SPLIT}`,
        [accountId, toDate],
      );
      return rows[0]?.total ?? 0;
    },

    async listReconcileCandidates(accountId, toDate) {
      const params: SqlValue[] = [accountId];
      let dateFilter = "";
      if (toDate !== undefined) {
        dateFilter = " AND t.date <= ?";
        params.push(toDate);
      }
      return db.select<ReconcileCandidate>(
        `SELECT t.id AS transaction_id, t.date AS date, t.payee_id AS payee_id, t.memo AS memo, t.check_number AS check_number,
                SUM(s.amount_cents) AS amount_cents,
                CASE WHEN SUM(s.reconcile_state = 'n') > 0 THEN 'n' ELSE 'c' END AS reconcile_state
         FROM splits s JOIN transactions t ON t.id = s.transaction_id
         WHERE s.account_id = ? AND s.reconcile_state IN ('n', 'c')${dateFilter}
         GROUP BY t.id
         ORDER BY t.date, t.id`,
        params,
      );
    },

    async setSplitStates(accountId, transactionId, fromStates, toState) {
      if (fromStates.length === 0) return 0;
      const placeholders = fromStates.map(() => "?").join(", ");
      const [result] = await db.batch([
        {
          sql: `UPDATE splits SET reconcile_state = ? WHERE account_id = ? AND transaction_id = ? AND reconcile_state IN (${placeholders})`,
          params: [toState, accountId, transactionId, ...fromStates],
        },
      ]);
      return result.rowsAffected;
    },

    async setSplitReconcileState(splitId, from, to) {
      const result = await db.execute(
        "UPDATE splits SET reconcile_state = ? WHERE id = ? AND reconcile_state = ?",
        [to, splitId, from],
      );
      return result.rowsAffected;
    },

    inTransaction(work) {
      return db.transaction((tx) => work(createLedgerRepo(tx)));
    },

    async countQualifying(accountId, toDate) {
      const rows = await db.select<{ transactions: number; splits: number }>(
        `SELECT COUNT(DISTINCT s.transaction_id) AS transactions, COUNT(*) AS splits
         FROM splits s JOIN transactions t ON t.id = s.transaction_id
         WHERE s.account_id = ? AND s.reconcile_state = 'c' AND t.date <= ?
           AND ${NO_OPEN_N_SPLIT}`,
        [accountId, toDate],
      );
      return { transactionCount: rows[0]?.transactions ?? 0, splitCount: rows[0]?.splits ?? 0 };
    },

    async getInProgressReconciliation(accountId) {
      const rows = await db.select<Reconciliation>(
        `SELECT ${RECONCILIATION_COLUMNS} FROM reconciliations WHERE account_id = ? AND status = 'in_progress'`,
        [accountId],
      );
      return rows[0] ?? null;
    },

    async insertInProgressReconciliation(accountId, statementDate, endingBalanceCents, startedAt) {
      const [result] = await db.batch([
        {
          sql: "INSERT INTO reconciliations (account_id, statement_date, ending_balance_cents, status, started_at) VALUES (?, ?, ?, 'in_progress', ?)",
          params: [accountId, statementDate, endingBalanceCents, startedAt],
        },
      ]);
      const created = await getReconciliation(result.lastInsertId);
      if (created === null) throw new Error("Reconciliation insert did not persist.");
      return created;
    },

    async updateInProgressReconciliation(id, statementDate, endingBalanceCents) {
      await db.batch([
        {
          sql: "UPDATE reconciliations SET statement_date = ?, ending_balance_cents = ? WHERE id = ? AND status = 'in_progress'",
          params: [statementDate, endingBalanceCents, id],
        },
      ]);
      return getReconciliation(id);
    },

    async finishReconciliation(id, accountId, toDate, finishedAt, counts) {
      // The splits go first, then the row: a row UPDATE that matches nothing is the
      // last statement, so the caller's rollback has to undo the split changes.
      await db.execute(
        `UPDATE splits AS s SET reconcile_state = 'y'
         WHERE s.account_id = ? AND s.reconcile_state = 'c'
           AND s.transaction_id IN (SELECT id FROM transactions WHERE date <= ?)
           AND ${NO_OPEN_N_SPLIT}`,
        [accountId, toDate],
      );
      const result = await db.execute(
        `UPDATE reconciliations
         SET status = 'finished', finished_at = ?, split_count = ?, transaction_count = ?
         WHERE id = ? AND status = 'in_progress'`,
        [finishedAt, counts.splitCount, counts.transactionCount, id],
      );
      if (result.rowsAffected === 0) return null;
      return getReconciliation(id);
    },

    async listFinishedReconciliations(accountId) {
      return db.select<Reconciliation>(
        `SELECT ${RECONCILIATION_COLUMNS} FROM reconciliations
         WHERE account_id = ? AND status = 'finished'
         ORDER BY statement_date DESC, id DESC`,
        [accountId],
      );
    },

    async listReconcileSummaries() {
      return db.select<ReconcileSummaryRow>(
        `SELECT a.id AS account_id,
                COALESCE((SELECT SUM(s.amount_cents) FROM splits s
                          WHERE s.account_id = a.id AND s.reconcile_state = 'y'), 0) AS reconciled_raw_cents,
                (SELECT MAX(r.statement_date) FROM reconciliations r
                 WHERE r.account_id = a.id AND r.status = 'finished') AS last_statement_date
         FROM accounts a
         ORDER BY a.id`,
      );
    },
  };
}
