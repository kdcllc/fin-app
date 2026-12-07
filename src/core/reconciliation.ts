/**
 * Account reconciliation domain API.
 *
 * Every function takes the `LedgerRepo` as its FIRST parameter, except `getStatementPrefill`,
 * which takes `Repositories`. Amounts are
 * integer cents; balances returned here are in natural sign (ASSET as-is,
 * LIABILITY negated). One `in_progress` session per account.
 *
 * Mixed split states: a transaction's *open* own splits are the account's splits in
 * it that are `n` or `c`; `y` splits are reconciled and never touched by ticking. A
 * transaction *qualifies for finish* when it is dated on or before the statement
 * date, has an open own split, and none of them is `n`. The cleared sum and `finish`
 * only count and convert qualifying transactions. `finish` runs in ONE database
 * transaction (opened by the repository's `inTransaction`) and refuses when nothing
 * qualifies. All SQL lives in `repositories/ledger.ts`.
 */
import type { AccountType, LedgerAccount, ReconcileCandidate, Reconciliation } from "./entities";
import { naturalBalance } from "./ledger";
import type { Repositories } from "./index";
import type { LedgerRepo } from "./repositories/ledger";

/** Thrown when a reconcile operation is not allowed (bad account, no session, locked split, non-zero difference). */
export class ReconciliationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReconciliationError";
  }
}

/** Thrown when a transaction id does not exist (deleted elsewhere); the message names no internal id. */
export class TransactionNotFoundError extends Error {
  constructor() {
    super("That transaction no longer exists. Refresh and try again.");
    this.name = "TransactionNotFoundError";
  }
}

/** Natural-sign balances of a reconcile session, integer cents. */
export interface ReconcileBalances {
  startingCents: number;
  clearedCents: number;
  differenceCents: number;
}

/** Per-account reconcile summary, natural sign. */
export interface ReconcileSummary {
  reconciledCents: number;
  lastStatementDate: string | null;
}

/** Only ASSET and LIABILITY accounts can be reconciled. */
export function isReconcilable(type: AccountType): boolean {
  return type === "ASSET" || type === "LIABILITY";
}

async function requireReconcilableAccount(
  ledger: LedgerRepo,
  accountId: number,
): Promise<LedgerAccount> {
  const account = await ledger.getAccount(accountId);
  if (account === null) throw new ReconciliationError(`Account ${accountId} does not exist.`);
  if (!isReconcilable(account.type) || account.placeholder) {
    throw new ReconciliationError(`Account "${account.name}" cannot be reconciled.`);
  }
  return account;
}

async function requireInProgress(ledger: LedgerRepo, accountId: number): Promise<Reconciliation> {
  const row = await ledger.getInProgressReconciliation(accountId);
  if (row === null) {
    throw new ReconciliationError(`Account ${accountId} has no reconciliation in progress.`);
  }
  return row;
}

/**
 * Create the account's in-progress reconciliation, or resume it with the new
 * statement date and ending balance (never a second row).
 * @throws ReconciliationError for a non-reconcilable or placeholder account
 */
export async function startOrResume(
  ledger: LedgerRepo,
  accountId: number,
  statementDate: string,
  endingBalanceCents: number,
): Promise<Reconciliation> {
  await requireReconcilableAccount(ledger, accountId);
  const existing = await ledger.getInProgressReconciliation(accountId);
  if (existing === null) {
    return ledger.insertInProgressReconciliation(
      accountId,
      statementDate,
      endingBalanceCents,
      new Date().toISOString(),
    );
  }
  const updated = await ledger.updateInProgressReconciliation(
    existing.id,
    statementDate,
    endingBalanceCents,
  );
  return updated ?? existing;
}

/** The account's in-progress reconciliation, or `null`. */
export function getInProgress(
  ledger: LedgerRepo,
  accountId: number,
): Promise<Reconciliation | null> {
  return ledger.getInProgressReconciliation(accountId);
}

/**
 * One row per transaction with an open (`n`/`c`) split of the account; the amount sums the
 * open splits only and the state is `n` when any open split is `n`, else `c`. With `includeLater` false (default) only those dated on or before `statementDate`.
 */
export function listCandidates(
  ledger: LedgerRepo,
  accountId: number,
  options: { statementDate: string; includeLater?: boolean },
): Promise<ReconcileCandidate[]> {
  return ledger.listReconcileCandidates(
    accountId,
    options.includeLater === true ? undefined : options.statementDate,
  );
}

/**
 * Mark (or unmark) the account's open (`n`/`c`) splits in a transaction as cleared;
 * reconciled (`y`) splits are left as they are.
 * @throws TransactionNotFoundError when the transaction does not exist
 * @throws ReconciliationError when the transaction has no split in the account, or all of them are reconciled
 */
export async function setCleared(
  ledger: LedgerRepo,
  accountId: number,
  transactionId: number,
  cleared: boolean,
): Promise<void> {
  const transaction = await ledger.getTransaction(transactionId);
  if (transaction === null) throw new TransactionNotFoundError();
  const own = transaction.splits.filter((split) => split.account_id === accountId);
  if (own.length === 0) {
    throw new ReconciliationError("This transaction has no split in this account.");
  }
  if (own.every((split) => split.reconcile_state === "y")) {
    throw new ReconciliationError("This transaction is already reconciled for this account.");
  }
  await ledger.setSplitStates(accountId, transactionId, ["n", "c"], cleared ? "c" : "n");
}

/**
 * Natural-sign balances of the in-progress session; the cleared sum counts only qualifying transactions. The passed
 * `endingBalanceCents` (a live, possibly unsaved edit) drives `differenceCents`;
 * the cleared cut-off is the in-progress row's `statement_date`.
 * @throws ReconciliationError when there is no in-progress row
 */
export async function getBalances(
  ledger: LedgerRepo,
  accountId: number,
  endingBalanceCents: number,
): Promise<ReconcileBalances> {
  const session = await requireInProgress(ledger, accountId);
  return computeBalances(ledger, accountId, session.statement_date, endingBalanceCents);
}

async function computeBalances(
  ledger: LedgerRepo,
  accountId: number,
  statementDate: string,
  endingBalanceCents: number,
): Promise<ReconcileBalances> {
  const account = await ledger.getAccount(accountId);
  if (account === null) throw new ReconciliationError(`Account ${accountId} does not exist.`);
  const [reconciledRaw, clearedRaw] = await Promise.all([
    ledger.sumReconciledRaw(accountId),
    ledger.sumClearedRaw(accountId, statementDate),
  ]);
  const startingCents = naturalBalance(account.type, reconciledRaw);
  const clearedCents = startingCents + naturalBalance(account.type, clearedRaw);
  return { startingCents, clearedCents, differenceCents: endingBalanceCents - clearedCents };
}

/**
 * Finish the in-progress session atomically: the `c` splits of qualifying transactions
 * (dated on or before the statement date, no `n` split of the account) become reconciled
 * and the row records `split_count` and `transaction_count`. Uses the row's STORED ending
 * balance. Everything runs inside the repository's single database transaction
 * (`inTransaction`); `ledger` must not already be wired to a transaction.
 * `options.allowEmpty` (default `false`) lets a statement period with no qualifying
 * transaction be recorded as a finished row with zero counts (the difference must still be 0).
 * @throws ReconciliationError without a session, unless the difference is 0, when nothing
 *   qualifies, or when the row can no longer be finished (everything rolls back)
 */
export async function finish(
  ledger: LedgerRepo,
  accountId: number,
  options?: { allowEmpty?: boolean },
): Promise<Reconciliation> {
  return ledger.inTransaction(async (tx) => {
    const session = await requireInProgress(tx, accountId);
    const balances = await computeBalances(
      tx,
      accountId,
      session.statement_date,
      session.ending_balance_cents,
    );
    if (balances.differenceCents !== 0) {
      throw new ReconciliationError(
        `Cannot finish: difference is ${balances.differenceCents} cents, expected 0.`,
      );
    }
    const counts = await tx.countQualifying(accountId, session.statement_date);
    if (counts.transactionCount === 0 && options?.allowEmpty !== true) {
      throw new ReconciliationError(
        `Nothing to reconcile: no cleared transactions on or before ${session.statement_date}.`,
      );
    }
    const finished = await tx.finishReconciliation(
      session.id,
      accountId,
      session.statement_date,
      new Date().toISOString(),
      counts,
    );
    if (finished === null) throw new ReconciliationError("Reconciliation finish did not persist.");
    return finished;
  });
}

/**
 * Move the account's reconciled (`y`) splits in a transaction back to cleared (`c`).
 * @returns the number of splits changed (0 when none were reconciled)
 * @throws TransactionNotFoundError when the transaction does not exist
 */
export async function unreconcile(
  ledger: LedgerRepo,
  accountId: number,
  transactionId: number,
): Promise<number> {
  const transaction = await ledger.getTransaction(transactionId);
  if (transaction === null) throw new TransactionNotFoundError();
  return ledger.setSplitStates(accountId, transactionId, ["y"], "c");
}

/**
 * Whether the transaction has a reconciled (`y`) split in an account OTHER than `accountId`
 * (so it stays locked after un-reconciling this account).
 * @throws TransactionNotFoundError when the transaction does not exist
 */
export async function hasOtherReconciledSplits(
  ledger: LedgerRepo,
  accountId: number,
  transactionId: number,
): Promise<boolean> {
  const transaction = await ledger.getTransaction(transactionId);
  if (transaction === null) throw new TransactionNotFoundError();
  return transaction.splits.some(
    (split) => split.account_id !== accountId && split.reconcile_state === "y",
  );
}

/** Finished reconciliations of the account, newest first. */
export function listHistory(ledger: LedgerRepo, accountId: number): Promise<Reconciliation[]> {
  return ledger.listFinishedReconciliations(accountId);
}

/** Natural-sign reconciled balance and last finished statement date for every account. */
export async function getReconcileSummaries(
  ledger: LedgerRepo,
): Promise<Map<number, ReconcileSummary>> {
  const [accounts, rows] = await Promise.all([
    ledger.listAccounts(),
    ledger.listReconcileSummaries(),
  ]);
  const types = new Map(accounts.map((account) => [account.id, account.type]));
  const summaries = new Map<number, ReconcileSummary>();
  for (const row of rows) {
    const type = types.get(row.account_id);
    if (type === undefined) continue;
    summaries.set(row.account_id, {
      reconciledCents: naturalBalance(type, row.reconciled_raw_cents),
      lastStatementDate: row.last_statement_date,
    });
  }
  return summaries;
}

/**
 * The newest imported statement balance for the account, to prefill the reconcile start form.
 * `ending_balance_cents` is in natural sign. Null when there is no import balance, or when a
 * finished reconciliation already covers that balance date.
 * @throws ReconciliationError for an unknown account
 */
export async function getStatementPrefill(
  repos: Repositories,
  accountId: number,
): Promise<{ statement_date: string; ending_balance_cents: number; source_file: string } | null> {
  const account = await repos.ledger.getAccount(accountId);
  if (account === null) throw new ReconciliationError(`Account ${accountId} does not exist.`);
  const latest = await repos.statements.latestStatementBalance(accountId);
  if (latest === null) return null;
  const history = await repos.ledger.listFinishedReconciliations(accountId);
  if (history.some((row) => row.statement_date >= latest.date)) return null;
  return {
    statement_date: latest.date,
    ending_balance_cents: naturalBalance(account.type, latest.amount_cents),
    source_file: latest.source_file,
  };
}
