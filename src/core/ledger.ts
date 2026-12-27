/**
 * Double-entry ledger domain API.
 *
 * Every function except the pure `naturalBalance` takes the `LedgerRepo` as its
 * FIRST parameter. Amounts are signed integer cents, debit-positive: a
 * transaction's splits must sum to exactly 0. Natural (display) sign: ASSET and
 * EXPENSE show the raw sum; LIABILITY, INCOME and EQUITY show its negation.
 * All SQL lives in `repositories/ledger.ts`.
 */
import type {
  AccountType,
  LedgerAccount,
  NewTransaction,
  ReconcileState,
  Transaction,
} from "./entities";
import { ForeignKeyViolationError, StaleTransactionError, ValidationError } from "./errors";
import type { LedgerRepo, RegisterQuery } from "./repositories/ledger";
import { localToday } from "./local-date";

/** Thrown when a transaction's splits do not sum to 0. */
export class UnbalancedTransactionError extends Error {
  /** Raw split sum in integer cents (non-zero). */
  readonly imbalanceCents: number;
  constructor(imbalanceCents: number) {
    super(`transaction is unbalanced by ${imbalanceCents} cents`);
    this.name = "UnbalancedTransactionError";
    this.imbalanceCents = imbalanceCents;
  }
}

/** Thrown when an edit or delete would touch a reconciled (`y`) split. */
export class ReconciledTransactionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReconciledTransactionError";
  }
}

/** Counterpart label for a multi-split (or degenerate) register row. */
export const SPLIT_COUNTERPART_LABEL = "— Split —";

/** One register line: this account's amount in a transaction plus its running balance. */
export interface RegisterRow {
  transaction: Transaction;
  transaction_id: number;
  /** First split of this account in the transaction. */
  split_id: number;
  /** ISO date `YYYY-MM-DD`. */
  date: string;
  payee_id: number | null;
  /** The transaction memo. */
  memo: string | null;
  /** The printed check number, or null. */
  check_number: string | null;
  /** This account's split amount (summed when it appears in several splits); raw, debit-positive. */
  amount_cents: number;
  /** `y` if any of this account's splits is reconciled, else `c` if any cleared, else `n`. */
  reconcile_state: ReconcileState;
  /** The other account's name when exactly one other split exists, else `"— Split —"`. */
  counterpart: string;
  /** Raw (debit-positive) account balance after this row, starting from the balance before `from`. */
  running_balance_cents: number;
  /** Holding accounts only: this account's scaled share quantity in the transaction. */
  quantity?: number;
  /** Holding accounts only: scaled share balance after this row (from the very first row). */
  running_quantity?: number;
}

/** An account with its raw balances, own and rolled up over its descendants. */
export interface AccountTreeNode {
  account: LedgerAccount;
  /** Raw debit-positive integer cents of this account's own splits. */
  own_balance_cents: number;
  /** Raw debit-positive integer cents including all descendants (archived ones too). */
  rolled_up_balance_cents: number;
  /** Children in name order. */
  children: AccountTreeNode[];
}

export interface AccountTreeOptions {
  /** Inclusive ISO date for balances. Default: today (local date). */
  asOf?: string;
  /** Include archived accounts. Default: `false`. Their balances roll up into parents either way. */
  includeArchived?: boolean;
}

export interface BalanceOptions {
  /** Include all descendant accounts. Default: `false`. */
  includeDescendants?: boolean;
}

export interface TransferInput {
  /** ISO date `YYYY-MM-DD`. */
  date: string;
  /** Account the money leaves (credited, `−amount`). */
  fromAccountId: number;
  /** Account the money enters (debited, `+amount`). */
  toAccountId: number;
  /** Positive integer cents. */
  amount_cents: number;
  /** Default `null`. */
  memo?: string | null;
  /** Default `null`. */
  payee_id?: number | null;
}

export interface IncomeInput {
  /** ISO date `YYYY-MM-DD`. */
  date: string;
  /** INCOME account the money is attributed to (`−amount`). */
  incomeAccountId: number;
  /** ASSET or LIABILITY account that receives the money (`+amount`). */
  depositAccountId: number;
  /** Positive integer cents. */
  amount_cents: number;
  /** Default `null`. */
  memo?: string | null;
  /** Default `null`. */
  payee_id?: number | null;
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function assertIsoDate(date: string, label = "date"): void {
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

function assertPositiveCents(amount: number): void {
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new ValidationError("amount_cents must be a positive integer number of cents.");
  }
}

/** True for the account types that can fund a payment (hold money or debt). */
function isFundingType(type: AccountType): boolean {
  return type === "ASSET" || type === "LIABILITY";
}

/**
 * Pure validation of everything that needs no database: split count, integer
 * amounts, balance, date. Throws before any read or write happens.
 */
function validateShape(input: NewTransaction): void {
  assertIsoDate(input.date);
  if (!Array.isArray(input.splits) || input.splits.length < 2) {
    throw new ValidationError("A transaction needs at least two splits.");
  }
  let sum = 0;
  for (const split of input.splits) {
    if (!Number.isSafeInteger(split.amount_cents)) {
      throw new ValidationError("Every split amount_cents must be a safe integer.");
    }
    sum += split.amount_cents;
  }
  if (!Number.isSafeInteger(sum)) {
    throw new ValidationError("Split amounts overflow the safe integer range.");
  }
  if (sum !== 0) throw new UnbalancedTransactionError(sum);
}

/**
 * Validate references: accounts exist and are not placeholders (archived are
 * fine), payee exists. Returns the accounts by id.
 */
async function validateReferences(
  ledger: LedgerRepo,
  input: NewTransaction,
): Promise<Map<number, LedgerAccount>> {
  const accounts = new Map<number, LedgerAccount>();
  for (const split of input.splits) {
    if (accounts.has(split.account_id)) continue;
    const account = await ledger.getAccount(split.account_id);
    if (account === null) {
      throw new ForeignKeyViolationError(`Account ${split.account_id} does not exist.`);
    }
    if (account.placeholder) {
      throw new ValidationError(
        `Account "${account.name}" is a placeholder and cannot hold splits.`,
      );
    }
    accounts.set(split.account_id, account);
  }
  if (input.payee_id !== undefined && input.payee_id !== null) {
    if (!(await ledger.payeeExists(input.payee_id))) {
      throw new ForeignKeyViolationError(`Payee ${input.payee_id} does not exist.`);
    }
  }
  assertQuantities(input, accounts);
  return accounts;
}

/** True when the account holds a commodity (a holding account, migration 0034). */
function isHoldingAccount(account: LedgerAccount | undefined): boolean {
  return account?.commodity_id !== undefined && account.commodity_id !== null;
}

/**
 * A split on a holding account must carry a whole-number `quantity` (0 allowed, e.g. a
 * return of capital); a split on any other account must leave it absent or null.
 */
function assertQuantities(input: NewTransaction, accounts: Map<number, LedgerAccount>): void {
  for (const split of input.splits) {
    const account = accounts.get(split.account_id);
    const quantity = split.quantity;
    const label = account?.name ?? String(split.account_id);
    if (isHoldingAccount(account)) {
      if (quantity === undefined || quantity === null || !Number.isSafeInteger(quantity)) {
        throw new ValidationError(
          `A split on holding account "${label}" needs a whole-number quantity.`,
        );
      }
    } else if (quantity !== undefined && quantity !== null) {
      throw new ValidationError(
        `Account "${label}" holds no commodity, so its split cannot carry a quantity.`,
      );
    }
  }
}

/** True when any split carries a quantity (it is on a holding account). */
function touchesHoldings(splits: readonly { quantity?: number | null }[]): boolean {
  return splits.some((split) => split.quantity !== undefined && split.quantity !== null);
}

const INVESTMENT_EDIT_REFUSAL =
  "This is an investment transaction (it moves shares or ounces). Edit or delete it from the investment screens.";

/**
 * When the post-write shape is a payment (non-null payee, one EXPENSE split and
 * one ASSET/LIABILITY split), return the xlsx identity snapshot for it.
 */
function paymentSnapshot(
  input: NewTransaction,
  accounts: Map<number, LedgerAccount>,
): { import_account_id: number; import_amount_cents: number } | null {
  if (input.payee_id === undefined || input.payee_id === null || input.splits.length !== 2) {
    return null;
  }
  const types = input.splits.map((split) => accounts.get(split.account_id)?.type);
  const expenseIndex = types.indexOf("EXPENSE");
  if (expenseIndex === -1) return null;
  const funding = input.splits[1 - expenseIndex];
  const fundingType = types[1 - expenseIndex];
  if (fundingType === undefined || !isFundingType(fundingType)) return null;
  return {
    import_account_id: funding.account_id,
    import_amount_cents: input.splits[expenseIndex].amount_cents,
  };
}

/** Ids of the accounts whose splits in this transaction are reconciled (`y`), in split order. */
export function reconciledAccountIds(transaction: Pick<Transaction, "splits">): number[] {
  const ids: number[] = [];
  for (const split of transaction.splits) {
    if (split.reconcile_state === "y" && !ids.includes(split.account_id)) {
      ids.push(split.account_id);
    }
  }
  return ids;
}

/** "A", "A and B", "A, B and C" (the one list-joining rule; collections reuses it). */
export function joinNatural(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/**
 * Why a reconciled transaction cannot be deleted or replaced, naming the accounts it is
 * reconciled in: a split reconciled in another account locks the row in this register too.
 */
export function reconciledLockMessage(
  transaction: Pick<Transaction, "date" | "memo">,
  accountNames: readonly string[],
  verb: string,
): string {
  const memo = transaction.memo === null || transaction.memo === "" ? "" : ` "${transaction.memo}"`;
  if (accountNames.length === 0) {
    return `Transaction on ${transaction.date}${memo} is reconciled and cannot be ${verb}. Un-reconcile it in the Register first.`;
  }
  const where = joinNatural(accountNames);
  const registers =
    accountNames.length === 1 ? `the ${accountNames[0]} register` : "each of those registers";
  return `Transaction on ${transaction.date}${memo} is reconciled in ${where} and cannot be ${verb}. Un-reconcile it in ${registers} first.`;
}

async function assertNotReconciled(
  ledger: LedgerRepo,
  transaction: Transaction,
  verb: string,
): Promise<void> {
  const ids = reconciledAccountIds(transaction);
  if (ids.length === 0) return;
  const names: string[] = [];
  for (const id of ids) {
    const account = await ledger.getAccount(id);
    if (account !== null) names.push(account.name);
  }
  throw new ReconciledTransactionError(reconciledLockMessage(transaction, names, verb));
}

interface ExistingShape {
  date: string;
  memo?: string | null;
  splits: { account_id: number; amount_cents: number; reconcile_state?: string | null }[];
}
interface InputShape {
  date: string;
  splits: { account_id: number; amount_cents: number }[];
}

interface ReconciledMatch {
  violation: string | null;
  /** Per input split: stored reconcile state after the edit. */
  states: ("n" | "c" | "y")[];
}

function matchReconciledEdit(existing: ExistingShape, input: InputShape): ReconciledMatch {
  const memo =
    existing.memo === null || existing.memo === undefined || existing.memo === ""
      ? ""
      : ` "${existing.memo}"`;
  const violation = `Transaction on ${existing.date}${memo} is reconciled: only the category, payee, memo and check number can change. Un-reconcile it in the Register to change the amount, date or reconciled account.`;
  const fail: ReconciledMatch = { violation, states: [] };
  if (input.date !== existing.date || input.splits.length !== existing.splits.length) return fail;
  const states: ("n" | "c" | "y")[] = input.splits.map(() => "n");
  const used = input.splits.map(() => false);
  const isY = (s: { reconcile_state?: string | null }): boolean => s.reconcile_state === "y";
  const take = (
    split: ExistingShape["splits"][number],
    sameAccount: boolean,
    position: number,
  ): number => {
    const fits = (candidate: InputShape["splits"][number], i: number): boolean =>
      !used[i] &&
      candidate.amount_cents === split.amount_cents &&
      (!sameAccount || candidate.account_id === split.account_id);
    // Position first: a tick stays on its own line item when that line still fits.
    if (position < input.splits.length && fits(input.splits[position], position)) return position;
    return input.splits.findIndex(fits);
  };
  for (const [position, split] of existing.splits.entries()) {
    if (!isY(split)) continue;
    const at = take(split, true, position);
    if (at === -1) return fail;
    used[at] = true;
    states[at] = "y";
  }
  const unmatched: { split: ExistingShape["splits"][number]; position: number }[] = [];
  for (const [position, split] of existing.splits.entries()) {
    if (isY(split)) continue;
    const at = take(split, true, position);
    if (at === -1) {
      unmatched.push({ split, position });
      continue;
    }
    used[at] = true;
    states[at] = split.reconcile_state === "c" ? "c" : "n";
  }
  for (const { split, position } of unmatched) {
    const at = take(split, false, position);
    if (at === -1) return fail;
    used[at] = true;
    states[at] = "n";
  }
  return { violation: null, states };
}

/**
 * Why `input` may not replace a reconciled `existing` transaction, or `null`
 * when it may (no `y` split, or only category/payee/memo/check number change).
 * @param existing the stored transaction (or a same-shaped view)
 * @param input the replacement (only date, account ids and amounts are compared)
 * @returns the {@link ReconciledTransactionError} message, or `null`
 */
export function reconciledEditViolation(existing: ExistingShape, input: InputShape): string | null {
  if (!existing.splits.some((s) => s.reconcile_state === "y")) return null;
  return matchReconciledEdit(existing, input).violation;
}

/**
 * Validate and insert a transaction atomically (one batch).
 * @param ledger repository to write through
 * @param input transaction fields and splits (splits must sum to 0; `source` defaults to `"manual"`)
 * @throws UnbalancedTransactionError when the splits do not sum to 0
 * @throws ValidationError for < 2 splits, non-integer amounts, a bad date or a placeholder account
 * @throws ForeignKeyViolationError for an unknown account or payee id
 */
export async function postTransaction(
  ledger: LedgerRepo,
  input: NewTransaction,
): Promise<Transaction> {
  validateShape(input);
  const accounts = await validateReferences(ledger, input);
  let toStore = input;
  if (
    input.source === "xlsx" &&
    (input.import_account_id == null || input.import_amount_cents == null)
  ) {
    const snapshot = paymentSnapshot(input, accounts);
    if (snapshot !== null) toStore = { ...input, ...snapshot };
  }
  return ledger.insertTransaction(toStore);
}

/** Optional guard for `updateTransaction` / `deleteTransaction`. */
export interface StaleGuardOptions {
  /** The transaction as the caller last saw it; a difference from the stored one refuses the write. */
  expected?: Transaction;
}

function transactionShape(t: Transaction): string {
  const splits = t.splits
    .map((s) => [
      s.account_id,
      s.amount_cents,
      s.memo ?? null,
      s.reconcile_state,
      s.quantity ?? null,
    ])
    .map((a) => JSON.stringify(a))
    .sort();
  return JSON.stringify([
    t.date,
    t.payee_id ?? null,
    t.memo ?? null,
    t.check_number ?? null,
    splits,
  ]);
}

function assertNotStale(stored: Transaction, expected: Transaction | undefined): void {
  if (expected !== undefined && transactionShape(stored) !== transactionShape(expected)) {
    throw new StaleTransactionError();
  }
}

/**
 * Throws `StaleTransactionError` when the stored transaction differs from `expected`; does
 * nothing for an unknown id. Lets a caller check before it creates anything else (a payee).
 */
export async function assertTransactionUnchanged(
  ledger: LedgerRepo,
  id: number,
  expected: Transaction,
): Promise<void> {
  const stored = await ledger.getTransaction(id);
  if (stored !== null) assertNotStale(stored, expected);
}

/**
 * Replace a transaction's fields and splits atomically (one batch).
 * xlsx provenance columns (and `source`, `external_ref`) are preserved unless
 * `input` supplies them; an xlsx transaction that is still payment-shaped gets
 * its import snapshot refreshed from the new splits.
 * @param ledger repository to write through
 * @param id transaction id
 * @param input replacement fields and splits (must sum to 0)
 * @returns the stored transaction, or `null` for an unknown id
 * @throws ReconciledTransactionError when a reconciled (`y`) transaction's date, amounts, split count or reconciled account would change
 * @throws UnbalancedTransactionError when the splits do not sum to 0
 * @throws StaleTransactionError when `options.expected` differs from the stored transaction
 */
export async function updateTransaction(
  ledger: LedgerRepo,
  id: number,
  input: NewTransaction,
  options: StaleGuardOptions = {},
): Promise<Transaction | null> {
  return replaceChecked(ledger, id, input, options, false);
}

/**
 * {@link updateTransaction} for investment transactions: the same checks, but splits on
 * holding accounts are allowed. Internal to `investments.ts` (which rebuilds lots after
 * it); not re-exported from the core barrel.
 */
export async function updateHoldingTransaction(
  ledger: LedgerRepo,
  id: number,
  input: NewTransaction,
  options: StaleGuardOptions = {},
): Promise<Transaction | null> {
  return replaceChecked(ledger, id, input, options, true);
}

async function replaceChecked(
  ledger: LedgerRepo,
  id: number,
  input: NewTransaction,
  options: StaleGuardOptions,
  allowHoldings: boolean,
): Promise<Transaction | null> {
  validateShape(input);
  const accounts = await validateReferences(ledger, input);
  if (!allowHoldings && [...accounts.values()].some(isHoldingAccount)) {
    throw new ValidationError(INVESTMENT_EDIT_REFUSAL);
  }
  const existing = await ledger.getTransaction(id);
  if (existing === null) return null;
  if (!allowHoldings && touchesHoldings(existing.splits)) {
    throw new ValidationError(INVESTMENT_EDIT_REFUSAL);
  }
  assertNotStale(existing, options.expected);
  let toStore = input;
  if (existing.splits.some((split) => split.reconcile_state === "y")) {
    const match = matchReconciledEdit(existing, input);
    if (match.violation !== null) throw new ReconciledTransactionError(match.violation);
    toStore = {
      ...input,
      splits: input.splits.map((split, i) => ({ ...split, reconcile_state: match.states[i] })),
    };
  }
  if ((input.source ?? existing.source) === "xlsx") {
    const snapshot = paymentSnapshot(input, accounts);
    if (snapshot !== null) toStore = { ...toStore, ...snapshot };
  } else {
    toStore = { ...toStore, import_account_id: null, import_amount_cents: null };
  }
  return ledger.replaceTransaction(id, toStore);
}

/**
 * Delete a transaction and its splits atomically.
 * @param ledger repository to write through
 * @param id transaction id
 * @returns `false` for an unknown id
 * @throws ReconciledTransactionError when a split is reconciled (`y`)
 * @throws StaleTransactionError when `options.expected` differs from the stored transaction
 */
export async function deleteTransaction(
  ledger: LedgerRepo,
  id: number,
  options: StaleGuardOptions = {},
): Promise<boolean> {
  return deleteChecked(ledger, id, options, false);
}

/**
 * {@link deleteTransaction} for investment transactions (holding splits allowed).
 * Internal to `investments.ts`; not re-exported from the core barrel.
 */
export async function deleteHoldingTransaction(
  ledger: LedgerRepo,
  id: number,
  options: StaleGuardOptions = {},
): Promise<boolean> {
  return deleteChecked(ledger, id, options, true);
}

async function deleteChecked(
  ledger: LedgerRepo,
  id: number,
  options: StaleGuardOptions,
  allowHoldings: boolean,
): Promise<boolean> {
  const existing = await ledger.getTransaction(id);
  if (existing === null) return false;
  if (!allowHoldings && touchesHoldings(existing.splits)) {
    throw new ValidationError(INVESTMENT_EDIT_REFUSAL);
  }
  assertNotStale(existing, options.expected);
  await assertNotReconciled(ledger, existing, "deleted");
  return ledger.deleteTransaction(id);
}

/** A transaction with its splits, or `null` when unknown. */
export async function getTransaction(ledger: LedgerRepo, id: number): Promise<Transaction | null> {
  return ledger.getTransaction(id);
}

/** Sum raw balances of `accountId` (and optionally its descendants). */
function sumWithin(
  accounts: LedgerAccount[],
  balances: Map<number, number>,
  rootId: number,
  includeDescendants: boolean,
): number {
  if (!includeDescendants) return balances.get(rootId) ?? 0;
  const childrenOf = new Map<number, number[]>();
  for (const account of accounts) {
    if (account.parent_id === null) continue;
    const list = childrenOf.get(account.parent_id) ?? [];
    list.push(account.id);
    childrenOf.set(account.parent_id, list);
  }
  let total = 0;
  const stack = [rootId];
  while (stack.length > 0) {
    const current = stack.pop() as number;
    total += balances.get(current) ?? 0;
    stack.push(...(childrenOf.get(current) ?? []));
  }
  return total;
}

/**
 * Raw (debit-positive) balance of an account on a date.
 * @param ledger repository to read through
 * @param accountId account id
 * @param asOf inclusive ISO date
 * @param options `includeDescendants` (default `false`)
 * @returns integer cents; apply `naturalBalance` for display sign
 * @throws ForeignKeyViolationError for an unknown account
 */
export async function balanceAsOf(
  ledger: LedgerRepo,
  accountId: number,
  asOf: string,
  { includeDescendants = false }: BalanceOptions = {},
): Promise<number> {
  assertIsoDate(asOf, "asOf");
  if ((await ledger.getAccount(accountId)) === null) {
    throw new ForeignKeyViolationError(`Account ${accountId} does not exist.`);
  }
  const sums = await ledger.sumSplitsByAccount(asOf);
  const balances = new Map(sums.map((row) => [row.account_id, row.balance_cents]));
  if (!includeDescendants) return balances.get(accountId) ?? 0;
  return sumWithin(await ledger.listAccounts(), balances, accountId, true);
}

/**
 * Register lines for one account with raw running balances, one row per
 * transaction, ordered by date then transaction id.
 * @param ledger repository to read through
 * @param accountId account whose splits to list
 * @param query inclusive `from`/`to` ISO dates; default: unbounded. The running
 *   balance starts from the account balance before `from`.
 * @throws ForeignKeyViolationError for an unknown account
 */
export async function getRegister(
  ledger: LedgerRepo,
  accountId: number,
  query: RegisterQuery = {},
): Promise<RegisterRow[]> {
  if (query.from !== undefined) assertIsoDate(query.from, "from");
  if (query.to !== undefined) assertIsoDate(query.to, "to");
  const registerAccount = await ledger.getAccount(accountId);
  if (registerAccount === null) {
    throw new ForeignKeyViolationError(`Account ${accountId} does not exist.`);
  }
  const holding = isHoldingAccount(registerAccount);
  let runningQuantity = 0;
  // Read from the beginning so the running balance includes everything before `from`.
  const splits = await ledger.listSplitsForAccount(
    accountId,
    query.to === undefined ? {} : { to: query.to },
  );
  const accountNames = new Map((await ledger.listAccounts()).map((a) => [a.id, a.name]));

  const grouped: { transaction_id: number; splits: typeof splits }[] = [];
  for (const split of splits) {
    const last = grouped[grouped.length - 1];
    if (last !== undefined && last.transaction_id === split.transaction_id) {
      last.splits.push(split);
    } else {
      grouped.push({ transaction_id: split.transaction_id, splits: [split] });
    }
  }

  const rows: RegisterRow[] = [];
  let running = 0;
  for (const group of grouped) {
    const first = group.splits[0];
    const amount = group.splits.reduce((sum, split) => sum + split.amount_cents, 0);
    running += amount;
    const before = query.from !== undefined && first.date < query.from;
    // Holding accounts read every earlier transaction too, for the running share balance.
    if (before && !holding) continue;
    const transaction = await ledger.getTransaction(group.transaction_id);
    if (transaction === null) continue;
    let quantity = 0;
    if (holding) {
      for (const split of transaction.splits) {
        if (split.account_id === accountId) quantity += split.quantity ?? 0;
      }
      runningQuantity += quantity;
    }
    if (before) continue;
    const others = transaction.splits.filter((split) => split.account_id !== accountId);
    const counterpart =
      others.length === 1
        ? (accountNames.get(others[0].account_id) ?? SPLIT_COUNTERPART_LABEL)
        : SPLIT_COUNTERPART_LABEL;
    const states = group.splits.map((split) => split.reconcile_state);
    rows.push({
      transaction,
      transaction_id: first.transaction_id,
      split_id: first.split_id,
      date: first.date,
      payee_id: first.payee_id,
      memo: first.transaction_memo,
      check_number: transaction.check_number,
      amount_cents: amount,
      reconcile_state: states.includes("y") ? "y" : states.includes("c") ? "c" : "n",
      counterpart,
      running_balance_cents: running,
      ...(holding ? { quantity, running_quantity: runningQuantity } : {}),
    });
  }
  return rows;
}

/**
 * Account tree in name order with raw own and rolled-up balances.
 * @param ledger repository to read through
 * @param options `asOf` (default: today, local date) and `includeArchived` (default `false`)
 */
export async function getAccountTree(
  ledger: LedgerRepo,
  { asOf = localToday(), includeArchived = false }: AccountTreeOptions = {},
): Promise<AccountTreeNode[]> {
  assertIsoDate(asOf, "asOf");
  const [accounts, sums] = await Promise.all([
    ledger.listAccounts(),
    ledger.sumSplitsByAccount(asOf),
  ]);
  const own = new Map(sums.map((row) => [row.account_id, row.balance_cents]));

  const byParent = new Map<number | null, LedgerAccount[]>();
  for (const account of accounts) {
    const list = byParent.get(account.parent_id) ?? [];
    list.push(account);
    byParent.set(account.parent_id, list);
  }
  const byName = (a: LedgerAccount, b: LedgerAccount): number =>
    a.name.localeCompare(b.name) || a.id - b.id;

  // Archived accounts are dropped from the output but their subtree is hoisted
  // to the nearest kept ancestor; balances were rolled up before filtering.
  function build(account: LedgerAccount): { nodes: AccountTreeNode[]; rolled: number } {
    const children = [...(byParent.get(account.id) ?? [])].sort(byName);
    let rolled = own.get(account.id) ?? 0;
    const childNodes: AccountTreeNode[] = [];
    for (const child of children) {
      const built = build(child);
      rolled += built.rolled;
      childNodes.push(...built.nodes);
    }
    childNodes.sort((a, b) => byName(a.account, b.account));
    if (account.archived && !includeArchived) return { nodes: childNodes, rolled };
    return {
      nodes: [
        {
          account,
          own_balance_cents: own.get(account.id) ?? 0,
          rolled_up_balance_cents: rolled,
          children: childNodes,
        },
      ],
      rolled,
    };
  }

  const roots = [...(byParent.get(null) ?? [])].sort(byName);
  return roots.flatMap((root) => build(root).nodes);
}

/**
 * Record a transfer as one balanced transaction: `from` gets `−amount`, `to` gets `+amount`.
 * @param ledger repository to write through
 * @param input transfer fields (`memo` and `payee_id` default to `null`)
 * @throws ValidationError for a non-positive amount or identical accounts
 */
export async function createTransfer(
  ledger: LedgerRepo,
  input: TransferInput,
): Promise<Transaction> {
  assertPositiveCents(input.amount_cents);
  if (input.fromAccountId === input.toAccountId) {
    throw new ValidationError("A transfer needs two different accounts.");
  }
  return postTransaction(ledger, {
    date: input.date,
    payee_id: input.payee_id ?? null,
    memo: input.memo ?? null,
    splits: [
      { account_id: input.fromAccountId, amount_cents: -input.amount_cents },
      { account_id: input.toAccountId, amount_cents: input.amount_cents },
    ],
  });
}

/**
 * Record income as one balanced transaction: deposit `+amount`, income `−amount`.
 * @param ledger repository to write through
 * @param input income fields (`memo` and `payee_id` default to `null`)
 * @throws ValidationError for a non-positive amount, a non-INCOME income account or a non-funding deposit account
 */
export async function createIncome(ledger: LedgerRepo, input: IncomeInput): Promise<Transaction> {
  assertPositiveCents(input.amount_cents);
  const [income, deposit] = await Promise.all([
    ledger.getAccount(input.incomeAccountId),
    ledger.getAccount(input.depositAccountId),
  ]);
  if (income === null) {
    throw new ForeignKeyViolationError(`Account ${input.incomeAccountId} does not exist.`);
  }
  if (deposit === null) {
    throw new ForeignKeyViolationError(`Account ${input.depositAccountId} does not exist.`);
  }
  if (income.type !== "INCOME") {
    throw new ValidationError(`Account "${income.name}" is not an INCOME account.`);
  }
  if (!isFundingType(deposit.type)) {
    throw new ValidationError(`Account "${deposit.name}" must be an ASSET or LIABILITY account.`);
  }
  return postTransaction(ledger, {
    date: input.date,
    payee_id: input.payee_id ?? null,
    memo: input.memo ?? null,
    splits: [
      { account_id: input.depositAccountId, amount_cents: input.amount_cents },
      { account_id: input.incomeAccountId, amount_cents: -input.amount_cents },
    ],
  });
}

/**
 * Set an account's opening balance against the Opening Balances equity account.
 * The opening-balance transaction is the one whose splits are exactly two: one
 * on `accountId`, one on the `opening_balances` account. A non-zero amount
 * creates it or replaces it (same id); `0` deletes it.
 * @param ledger repository to write through
 * @param accountId account receiving the opening balance
 * @param date ISO date `YYYY-MM-DD` of the opening balance
 * @param naturalAmountCents natural-sign integer cents (may be 0)
 * @returns the stored transaction, or `null` when the amount is 0
 * @throws ValidationError for placeholder, system and EQUITY accounts
 */
export async function setOpeningBalance(
  ledger: LedgerRepo,
  accountId: number,
  date: string,
  naturalAmountCents: number,
): Promise<Transaction | null> {
  assertIsoDate(date);
  if (!Number.isSafeInteger(naturalAmountCents)) {
    throw new ValidationError("The opening balance must be a safe integer number of cents.");
  }
  const account = await ledger.getAccount(accountId);
  if (account === null) {
    throw new ForeignKeyViolationError(`Account ${accountId} does not exist.`);
  }
  if (account.placeholder || account.system_role !== null || account.type === "EQUITY") {
    throw new ValidationError(
      `Account "${account.name}" cannot take an opening balance (placeholder, system or EQUITY).`,
    );
  }
  const opening = await ledger.getSystemAccount("opening_balances");
  if (opening === null) {
    throw new ValidationError("The Opening Balances account is missing.");
  }

  const candidates = new Set(
    (await ledger.listSplitsForAccount(accountId)).map((s) => s.transaction_id),
  );
  const existing: Transaction[] = [];
  for (const transactionId of [...candidates].sort((a, b) => a - b)) {
    const transaction = await ledger.getTransaction(transactionId);
    if (
      transaction !== null &&
      transaction.splits.length === 2 &&
      transaction.splits.some((split) => split.account_id === opening.id)
    ) {
      existing.push(transaction);
    }
  }

  // Refuse up front when ANY candidate is locked, so nothing is partially written.
  for (const transaction of existing) await assertNotReconciled(ledger, transaction, "replaced");
  const deleteIds = existing.map((transaction) => transaction.id);

  if (naturalAmountCents === 0) {
    if (deleteIds.length > 0) await ledger.rewriteTransactions({ deleteIds });
    return null;
  }

  const raw = naturalBalance(account.type, naturalAmountCents);
  const next: NewTransaction = {
    date,
    memo: "Opening balance",
    // A replaced opening balance never keeps an old check number.
    check_number: null,
    splits: [
      { account_id: accountId, amount_cents: raw },
      { account_id: opening.id, amount_cents: -raw },
    ],
  };
  validateShape(next);
  await validateReferences(ledger, next);
  // One batch: drop the extra candidates and replace (or insert) the survivor.
  const stored = await ledger.rewriteTransactions(
    existing.length === 0
      ? { deleteIds: [], insert: next }
      : {
          deleteIds: deleteIds.slice(1),
          replace: { id: existing[0].id, transaction: next },
        },
  );
  return stored;
}

/**
 * Convert between raw debit-positive cents and natural sign (an involution):
 * ASSET and EXPENSE keep the value, LIABILITY, INCOME and EQUITY negate it.
 * @param type account type
 * @param rawCents signed integer cents
 */
export function naturalBalance(type: AccountType, rawCents: number): number {
  const result = type === "ASSET" || type === "EXPENSE" ? rawCents : -rawCents;
  // Normalize -0 so zero balances compare equal under toBe/Object.is.
  return result === 0 ? 0 : result;
}
