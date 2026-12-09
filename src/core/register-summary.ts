import { ForeignKeyViolationError, ValidationError } from "./errors";
import { naturalBalance } from "./ledger";
import type { LedgerRepo } from "./repositories/ledger";

/** GnuCash-style register footer figures, natural-sign integer cents. */
export interface RegisterSummary {
  /** Balance of splits dated on or before `today`. */
  present_cents: number;
  /** Balance of all splits, future-dated included. */
  future_cents: number;
  /** Balance of splits in state `c` or `y`. */
  cleared_cents: number;
  /** Balance of splits in state `y`. */
  reconciled_cents: number;
  /** Lowest natural running balance from present through every later transaction. */
  projected_minimum_cents: number;
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function assertIsoDate(date: string, label: string): void {
  const match = typeof date === "string" ? ISO_DATE.exec(date) : null;
  if (match === null) {
    throw new ValidationError(`${label} must be an ISO date (YYYY-MM-DD).`);
  }
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    throw new ValidationError(`${label} ${date} is not a real calendar date.`);
  }
}

/**
 * The five register footer figures for one account's own splits (no descendants).
 * @param ledger repository to read through
 * @param accountId account to summarise
 * @param today ISO `YYYY-MM-DD` date splitting present from future
 * @throws ValidationError for an invalid `today`
 * @throws ForeignKeyViolationError for an unknown account
 */
export async function getRegisterSummary(
  ledger: LedgerRepo,
  accountId: number,
  today: string,
): Promise<RegisterSummary> {
  assertIsoDate(today, "today");
  const account = await ledger.getAccount(accountId);
  if (account === null) {
    throw new ForeignKeyViolationError(`Account ${accountId} does not exist.`);
  }
  // Ordered by date, transaction id, split id.
  const splits = await ledger.listSplitsForAccount(accountId);

  let present = 0;
  let future = 0;
  let cleared = 0;
  let reconciled = 0;
  // Raw balance after each transaction dated after today, in order.
  const afterFuture: number[] = [];
  let lastFutureTx: number | null = null;
  for (const split of splits) {
    future += split.amount_cents;
    if (split.reconcile_state === "c" || split.reconcile_state === "y")
      cleared += split.amount_cents;
    if (split.reconcile_state === "y") reconciled += split.amount_cents;
    if (split.date <= today) {
      present += split.amount_cents;
    } else if (split.transaction_id === lastFutureTx) {
      afterFuture[afterFuture.length - 1] = future;
    } else {
      lastFutureTx = split.transaction_id;
      afterFuture.push(future);
    }
  }

  const natural = (raw: number): number => naturalBalance(account.type, raw);
  return {
    present_cents: natural(present),
    future_cents: natural(future),
    cleared_cents: natural(cleared),
    reconciled_cents: natural(reconciled),
    projected_minimum_cents: Math.min(natural(present), ...afterFuture.map(natural)),
  };
}
