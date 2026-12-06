/**
 * Account reconciliation domain API.
 *
 * Every function takes the `LedgerRepo` as its FIRST parameter. Amounts are
 * integer cents; balances returned here are in natural sign (ASSET as-is,
 * LIABILITY negated). One `in_progress` session per account; `finish` turns
 * cleared (`c`) splits dated on or before the statement date into reconciled
 * (`y`). All SQL lives in `repositories/ledger.ts`.
 */
import type { AccountType, LedgerAccount, ReconcileCandidate, Reconciliation } from "./entities";
import { naturalBalance } from "./ledger";
import type { LedgerRepo } from "./repositories/ledger";

/** Thrown when a reconcile operation is not allowed (bad account, no session, locked split, non-zero difference). */
export class ReconciliationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReconciliationError";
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

/** Unreconciled and cleared transactions; with `includeLater` false (default) only those dated on or before `statementDate`. */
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
 * Mark (or unmark) the account's splits in a transaction as cleared.
 * @throws ReconciliationError when any of them is already reconciled (`y`)
 */
export async function setCleared(
  ledger: LedgerRepo,
  accountId: number,
  transactionId: number,
  cleared: boolean,
): Promise<void> {
  const transaction = await ledger.getTransaction(transactionId);
  const own = transaction?.splits.filter((split) => split.account_id === accountId) ?? [];
  if (own.some((split) => split.reconcile_state === "y")) {
    throw new ReconciliationError(
      `Transaction ${transactionId} is already reconciled for account ${accountId}.`,
    );
  }
  await ledger.setSplitStates(accountId, transactionId, ["n", "c"], cleared ? "c" : "n");
}

/**
 * Natural-sign balances of the in-progress session. The passed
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
 * Finish the in-progress session in one batch: cleared splits dated on or
 * before the statement date become reconciled. Uses the row's STORED ending balance.
 * @throws ReconciliationError without a session or unless the difference is 0
 */
export async function finish(ledger: LedgerRepo, accountId: number): Promise<Reconciliation> {
  const session = await requireInProgress(ledger, accountId);
  const balances = await computeBalances(
    ledger,
    accountId,
    session.statement_date,
    session.ending_balance_cents,
  );
  if (balances.differenceCents !== 0) {
    throw new ReconciliationError(
      `Cannot finish: difference is ${balances.differenceCents} cents, expected 0.`,
    );
  }
  const finished = await ledger.finishReconciliation(
    session.id,
    accountId,
    session.statement_date,
    new Date().toISOString(),
  );
  if (finished === null) throw new ReconciliationError("Reconciliation finish did not persist.");
  return finished;
}

/** Move the account's reconciled (`y`) splits in a transaction back to cleared (`c`). */
export async function unreconcile(
  ledger: LedgerRepo,
  accountId: number,
  transactionId: number,
): Promise<void> {
  await ledger.setSplitStates(accountId, transactionId, ["y"], "c");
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
