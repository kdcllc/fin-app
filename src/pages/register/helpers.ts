/** Pure helpers shared by the Register page and its grid. */
import {
  DatabaseLockedError,
  ForeignKeyViolationError,
  ReconciledTransactionError,
  TransactionNotFoundError,
  UnbalancedTransactionError,
  ValidationError,
  type AccountType,
  type LedgerAccount,
} from "../../core";

export function toUiErrorMessage(error: unknown): string {
  if (error instanceof DatabaseLockedError) {
    return "Database is locked by another program — most likely an external SQLite tool has this book file open. Close it, then try again.";
  }
  if (
    error instanceof ValidationError ||
    error instanceof ForeignKeyViolationError ||
    error instanceof UnbalancedTransactionError ||
    error instanceof ReconciledTransactionError ||
    error instanceof TransactionNotFoundError
  ) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

/** Integer cents to an editable decimal string, using integer arithmetic only. */
export function centsToInput(cents: number): string {
  const abs = Math.abs(cents);
  const whole = Math.trunc(abs / 100);
  const frac = String(abs % 100).padStart(2, "0");
  return `${cents < 0 ? "-" : ""}${whole}.${frac}`;
}

export function accountPath(account: LedgerAccount, byId: Map<number, LedgerAccount>): string {
  const names: string[] = [];
  const seen = new Set<number>();
  let current: LedgerAccount | undefined = account;
  while (current !== undefined && !seen.has(current.id)) {
    seen.add(current.id);
    names.unshift(current.name);
    current = current.parent_id === null ? undefined : byId.get(current.parent_id);
  }
  return names.join(" : ");
}

export function isFunding(account: LedgerAccount): boolean {
  return account.type === "ASSET" || account.type === "LIABILITY";
}

export interface AmountColumns {
  /** Header of the left amount column. */
  first: string;
  /** Header of the right amount column. */
  second: string;
  /** True when the left column holds natural-sign increases (balance grows). */
  firstIsIncrease: boolean;
}

/** GnuCash-style amount column headers for an account type and subtype. */
export function amountColumns(type: AccountType, subtype: string | null): AmountColumns {
  switch (type) {
    case "LIABILITY":
      return subtype === "credit_card"
        ? { first: "Payment", second: "Charge", firstIsIncrease: false }
        : { first: "Payment", second: "Increase", firstIsIncrease: false };
    case "INCOME":
      return { first: "Charge", second: "Income", firstIsIncrease: false };
    case "EXPENSE":
      return { first: "Expense", second: "Rebate", firstIsIncrease: true };
    case "EQUITY":
      return { first: "Decrease", second: "Increase", firstIsIncrease: false };
    default:
      return { first: "Deposit", second: "Withdrawal", firstIsIncrease: true };
  }
}

/** True for the registers that show a Check # column: bank and savings accounts. */
export function hasCheckColumn(account: { type: AccountType; subtype: string | null }): boolean {
  return account.type === "ASSET" && (account.subtype === "bank" || account.subtype === "savings");
}

/** First day of the month of an ISO date (`YYYY-MM-DD`). */
export function firstOfMonth(isoDate: string): string {
  return `${isoDate.slice(0, 7)}-01`;
}
