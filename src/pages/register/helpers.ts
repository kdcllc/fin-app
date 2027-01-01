/** Pure helpers shared by the Register page and its grid. */
import {
  DatabaseLockedError,
  ForeignKeyViolationError,
  ReconciledTransactionError,
  TransactionNotFoundError,
  UnbalancedTransactionError,
  ValidationError,
  divRoundHalfAway,
  matchesSearchWords,
  parseSearchAmount,
  type AccountType,
  type LedgerAccount,
  type Payee,
  type RegisterRow,
  type Transaction,
} from "../../core";
import type { SplitDraft } from "./draft";
import { formatCents } from "../../ui-format";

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

/**
 * True when a register row matches the find text: every word must be in the payee, the
 * transaction or split memos, the check number, the Transfer label, the name or path of an
 * account on its splits, or the shown amount; text that is a whole amount also matches a row
 * whose amount column equals it. Case- and accent-insensitive; blank text matches every row.
 */
export function registerRowMatches(
  row: RegisterRow,
  text: string,
  payeesById: ReadonlyMap<number, Payee>,
  accountsById: Map<number, LedgerAccount>,
): boolean {
  if (text.trim() === "") return true;
  const amount = parseSearchAmount(text);
  if (amount !== null && Math.abs(amount) === Math.abs(row.amount_cents)) return true;
  const fields: Array<string | null | undefined> = [
    row.payee_id === null ? null : payeesById.get(row.payee_id)?.name,
    row.memo,
    row.check_number,
    row.counterpart,
    formatCents(Math.abs(row.amount_cents)),
  ];
  for (const split of row.transaction.splits) {
    fields.push(split.memo);
    const account = accountsById.get(split.account_id);
    if (account === undefined) continue;
    const path = accountPath(account, accountsById);
    fields.push(account.name, path, path.replace(/ : /g, ":"));
  }
  return matchesSearchWords(text, fields);
}

/** A scaled integer (scale a power of ten) as decimal text with grouping, trailing zeros trimmed. */
export function formatScaledNumber(value: number, scale: number, minDigits = 0): string {
  const digits = String(scale).length - 1;
  const big = BigInt(value);
  const negative = big < 0n;
  const abs = negative ? -big : big;
  const s = BigInt(scale);
  const whole = (abs / s).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  let frac = digits === 0 ? "" : (abs % s).toString().padStart(digits, "0");
  while (frac.length > minDigits && frac.endsWith("0")) frac = frac.slice(0, -1);
  return `${negative ? "-" : ""}${whole}${frac === "" ? "" : `.${frac}`}`;
}

/**
 * Price per whole unit of a holding-account row (amount ÷ quantity), as text with at least
 * two decimals; empty when the row moves no units. Display only.
 */
export function holdingRowPrice(
  amountCents: number,
  quantity: number,
  quantityScale: number,
  priceScale: number,
): string {
  if (quantity === 0) return "";
  const scaled = divRoundHalfAway(
    BigInt(Math.abs(amountCents)) * BigInt(quantityScale) * BigInt(priceScale),
    BigInt(Math.abs(quantity)) * 100n,
  );
  return formatScaledNumber(Number(scaled), priceScale, 2);
}

/**
 * After an un-reconcile, the split lines of the rebuilt edit: each line keeps what was typed
 * on the line with the same stored split id, even when an outside change reordered, added or
 * removed lines. `snapshot` is the transaction the typed lines were built from (same order),
 * `fresh` the reloaded one and `base` the lines built from it (same order). When the typed lines
 * were added to or removed from, they no longer line up with the snapshot: the fresh lines win.
 */
export function carrySplits(
  typed: readonly SplitDraft[],
  snapshot: Transaction,
  fresh: Transaction | null,
  base: readonly SplitDraft[],
): SplitDraft[] {
  if (fresh === null || typed.length !== snapshot.splits.length) return [...base];
  if (base.length !== fresh.splits.length) return [...base];
  const typedById = new Map(snapshot.splits.map((sp, i) => [sp.id, typed[i]] as const));
  return base.map((line, index) => {
    const mine = typedById.get(fresh.splits[index].id);
    if (mine === undefined) return line;
    return {
      ...mine,
      reconcileState: line.reconcileState,
      accountText: line.reconcileState === "y" ? line.accountText : mine.accountText,
    };
  });
}
