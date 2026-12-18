/**
 * Book-wide transaction search: every transaction (any shape — payments,
 * deposits, transfers, splits, no payee) matching a text query and filters,
 * newest first, one row per transaction. Validation, matching rules and the
 * row shape live here; all SQL lives in `repositories/transaction-search.ts`.
 * Money is integer cents.
 *
 * Text matching runs in TypeScript over the candidate rows so it can be
 * accent- and case-insensitive; the repository keeps the query count constant.
 */
import { ValidationError } from "./errors";
import type { Repositories } from "./index";
import { SEARCH_MEMO_SEPARATOR, type SearchCandidateRow } from "./repositories/transaction-search";

export type TransactionSearchStatus = "n" | "c" | "y";

export interface TransactionSearchQuery {
  /** Words to find; absent or blank = no text condition. */
  text?: string;
  /** Inclusive lower date bound (YYYY-MM-DD); absent = unbounded. */
  from?: string;
  /** Inclusive upper date bound (YYYY-MM-DD); absent = unbounded. */
  to?: string;
  /** Transaction has a split on this account or category; null/absent = any. */
  accountId?: number | null;
  /** Reconcile state of the row split; null/absent = any. */
  status?: TransactionSearchStatus | null;
  /** Inclusive lower bound on |amount_cents| of the row; null/absent = none. */
  minCents?: number | null;
  /** Inclusive upper bound on |amount_cents| of the row; null/absent = none. */
  maxCents?: number | null;
  /** Rows to return, default 500, max 5000. */
  limit?: number;
}

export interface TransactionSearchRow {
  transaction_id: number;
  date: string;
  payee_id: number | null;
  payee_name: string | null;
  /** Null only when the transaction has no splits. */
  account_id: number | null;
  /** Empty only when the transaction has no splits. */
  account_name: string;
  /** The one other split's account, `Split (n)` for n >= 2 others, "" for none. */
  category_name: string;
  memo: string;
  check_number: string | null;
  amount_cents: number;
  reconcile_state: TransactionSearchStatus;
}

export interface TransactionSearchResult {
  /** The first `limit` matches. */
  rows: TransactionSearchRow[];
  /** Number of ALL matches. */
  count: number;
  truncated: boolean;
}

export const TRANSACTION_SEARCH_DEFAULT_LIMIT = 500;
export const TRANSACTION_SEARCH_MAX_LIMIT = 5000;

const STATUSES: readonly string[] = ["n", "c", "y"];
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const AMOUNT = /^(?:-\$?|\$-?)?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?$/;

/** Lower case, accents removed (NFD + combining marks stripped), whitespace collapsed. */
export function normalizeSearchText(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * True when every word of the normalized query is a substring of at least one
 * normalized field (words may match different fields). A blank query matches.
 */
export function matchesSearchWords(
  query: string,
  fields: ReadonlyArray<string | null | undefined>,
): boolean {
  const normalized = normalizeSearchText(query);
  if (normalized === "") return true;
  const haystack = fields
    .filter((field): field is string => field != null && field !== "")
    .map(normalizeSearchText);
  return normalized.split(" ").every((word) => haystack.some((field) => field.includes(word)));
}

/**
 * Integer cents when the whole trimmed text is an amount (optional leading `$`
 * or `-`, thousands commas, at most two decimals), else null. Parses digits as
 * integers — never a float.
 */
export function parseSearchAmount(text: string): number | null {
  const trimmed = text.trim();
  const m = AMOUNT.exec(trimmed);
  if (m === null) return null;
  const whole = Number(m[1].replace(/,/g, ""));
  const fraction = m[2] === undefined ? 0 : Number(m[2].padEnd(2, "0"));
  const cents = whole * 100 + fraction;
  if (!Number.isSafeInteger(cents)) return null;
  return trimmed.includes("-") && cents !== 0 ? -cents : cents;
}

function isBlank(value: string | undefined): boolean {
  return value === undefined || value.trim() === "";
}

/** True when the text is non-blank or any filter (date bound, account, status, min, max) is set. */
export function hasSearchCriteria(query: TransactionSearchQuery): boolean {
  return (
    !isBlank(query.text) ||
    !isBlank(query.from) ||
    !isBlank(query.to) ||
    query.accountId != null ||
    query.status != null ||
    query.minCents != null ||
    query.maxCents != null
  );
}

function validateDate(value: string | undefined, name: string): string | undefined {
  if (value === undefined || value === "") return undefined;
  const m = typeof value === "string" ? ISO_DATE.exec(value) : null;
  if (m) {
    const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const d = new Date(Date.UTC(year, month - 1, day));
    if (d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day) {
      return value;
    }
  }
  throw new ValidationError(`${name} must be a valid date (YYYY-MM-DD)`);
}

function validateCents(value: number | null | undefined, name: string): number | null {
  if (value == null) return null;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ValidationError(`${name} must be a whole number of cents, zero or more`);
  }
  return value;
}

/** Full path ("Parent:Child") of every account, from one accounts list. */
function buildPaths(
  accounts: ReadonlyArray<{ id: number; name: string; parent_id: number | null }>,
): Map<number, string> {
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const paths = new Map<number, string>();
  for (const account of accounts) {
    const names: string[] = [];
    const seen = new Set<number>();
    let current: (typeof accounts)[number] | undefined = account;
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      names.unshift(current.name);
      current = current.parent_id === null ? undefined : byId.get(current.parent_id);
    }
    paths.set(account.id, names.join(":"));
  }
  return paths;
}

function splitList(value: string | null, separator: string): string[] {
  return value === null || value === "" ? [] : value.split(separator);
}

function toRow(c: SearchCandidateRow): TransactionSearchRow {
  return {
    transaction_id: c.transaction_id,
    date: c.date,
    payee_id: c.payee_id,
    payee_name: c.payee_name,
    account_id: c.account_id,
    account_name: c.account_name ?? "",
    category_name: c.other_count > 1 ? `Split (${c.other_count})` : (c.other_name ?? ""),
    memo: c.memo ?? "",
    check_number: c.check_number,
    amount_cents: c.amount_cents ?? 0,
    reconcile_state: c.reconcile_state ?? "n",
  };
}

/**
 * Search the whole book. With no criteria every transaction is returned.
 *
 * @throws ValidationError when a date is not a real YYYY-MM-DD date, from > to,
 *   min/max is not a non-negative integer, min > max, accountId is not an
 *   integer, status is not n/c/y, or limit is not an integer from 1 to 5000.
 */
export async function searchTransactions(
  repos: Repositories,
  query: TransactionSearchQuery,
): Promise<TransactionSearchResult> {
  const from = validateDate(query.from, "from");
  const to = validateDate(query.to, "to");
  if (from !== undefined && to !== undefined && from > to) {
    throw new ValidationError("from must not be after to");
  }
  const minCents = validateCents(query.minCents, "minCents");
  const maxCents = validateCents(query.maxCents, "maxCents");
  if (minCents !== null && maxCents !== null && minCents > maxCents) {
    throw new ValidationError("minCents must not be more than maxCents");
  }
  const limit = query.limit ?? TRANSACTION_SEARCH_DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > TRANSACTION_SEARCH_MAX_LIMIT) {
    throw new ValidationError(
      `limit must be a whole number from 1 to ${TRANSACTION_SEARCH_MAX_LIMIT}`,
    );
  }
  const accountId = query.accountId ?? null;
  if (accountId !== null && !Number.isInteger(accountId)) {
    throw new ValidationError("accountId must be an integer");
  }
  const status = query.status ?? null;
  if (status !== null && !STATUSES.includes(status)) {
    throw new ValidationError("status must be n, c or y");
  }
  const text = query.text ?? "";
  const hasText = text.trim() !== "";
  const amount = hasText ? parseSearchAmount(text) : null;
  const amountAbs = amount === null ? null : String(Math.abs(amount));

  const [accounts, candidates] = await Promise.all([
    hasText ? repos.transactionSearch.listAccounts() : Promise.resolve([]),
    repos.transactionSearch.listCandidates({
      from,
      to,
      accountId: accountId ?? undefined,
    }),
  ]);
  const names = new Map(accounts.map((a) => [a.id, a.name]));
  const paths = buildPaths(accounts);

  const matches: TransactionSearchRow[] = [];
  for (const candidate of candidates) {
    const row = toRow(candidate);
    if (status !== null && row.reconcile_state !== status) continue;
    const abs = Math.abs(row.amount_cents);
    if (minCents !== null && abs < minCents) continue;
    if (maxCents !== null && abs > maxCents) continue;
    if (hasText && !matchesText(candidate, text, amountAbs, names, paths)) continue;
    matches.push(row);
  }
  const rows = matches.slice(0, limit);
  return { rows, count: matches.length, truncated: matches.length > rows.length };
}

function matchesText(
  c: SearchCandidateRow,
  text: string,
  amountAbs: string | null,
  names: ReadonlyMap<number, string>,
  paths: ReadonlyMap<number, string>,
): boolean {
  if (amountAbs !== null && splitList(c.split_abs_amounts, ",").includes(amountAbs)) {
    return true;
  }
  const fields: Array<string | null> = [
    c.payee_name,
    c.memo,
    c.check_number,
    ...splitList(c.split_memos, SEARCH_MEMO_SEPARATOR),
  ];
  for (const id of splitList(c.split_account_ids, ",")) {
    const accountId = Number(id);
    fields.push(names.get(accountId) ?? null, paths.get(accountId) ?? null);
  }
  return matchesSearchWords(text, fields);
}
