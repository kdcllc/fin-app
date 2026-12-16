/**
 * Transactions associated with one payee, category or account, for the Managed
 * Entities detail pane. Validation and defaults live here; all SQL lives in
 * `repositories/entity-transactions.ts`. Money is integer cents.
 *
 * Deliberately does not reuse `agentQueries.listSplits`: that API pages by
 * offset and reports one row per split for agent tools, while this pane needs
 * one funding-split row per payee transaction, counterpart labels
 * ("Split (n)") and an all-rows total in a constant number of queries.
 */
import { ValidationError } from "./errors";
import type { Repositories } from "./index";

export type EntityKind = "payee" | "category" | "account";

export interface EntityRef {
  kind: EntityKind;
  id: number;
}

export interface EntityTransactionOptions {
  /** Inclusive lower date bound (YYYY-MM-DD); absent = unbounded. */
  from?: string;
  /** Inclusive upper date bound (YYYY-MM-DD); absent = unbounded. */
  to?: string;
  /** Page size, default 500, max 5000. */
  limit?: number;
}

export interface EntityTransactionRow {
  transaction_id: number;
  /** Null only for a payee transaction that has no splits. */
  split_id: number | null;
  date: string;
  /** Null only for a payee transaction that has no splits. */
  account_id: number | null;
  /** Empty only for a payee transaction that has no splits. */
  account_name: string;
  payee_id: number | null;
  payee_name: string | null;
  category_name: string;
  memo: string;
  check_number: string | null;
  amount_cents: number;
}

export interface EntityTransactions {
  rows: EntityTransactionRow[];
  /** Sum over ALL matching rows, not only the returned page. */
  total_cents: number;
  /** Number of ALL matching rows. */
  count: number;
  truncated: boolean;
}

export const ENTITY_TRANSACTIONS_DEFAULT_LIMIT = 500;
export const ENTITY_TRANSACTIONS_MAX_LIMIT = 5000;

const KINDS: readonly string[] = ["payee", "category", "account"];
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function validateDate(value: string | undefined, name: string): void {
  if (value === undefined) return;
  const m = typeof value === "string" ? ISO_DATE.exec(value) : null;
  if (m) {
    const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const d = new Date(Date.UTC(year, month - 1, day));
    if (d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day) {
      return;
    }
  }
  throw new ValidationError(`${name} must be a valid date (YYYY-MM-DD)`);
}

/**
 * @throws ValidationError on an unknown kind, non-integer id, bad limit, a
 *   from/to that is not a real YYYY-MM-DD date, or when a `category` ref names a
 *   non-INCOME/EXPENSE account or an `account` ref names an INCOME/EXPENSE one.
 *   An id that matches no row yields an empty result.
 */
export async function listEntityTransactions(
  repos: Repositories,
  ref: EntityRef,
  opts: EntityTransactionOptions = {},
): Promise<EntityTransactions> {
  if (!KINDS.includes(ref.kind)) {
    throw new ValidationError(`Invalid entity kind: ${String(ref.kind)}`);
  }
  if (!Number.isInteger(ref.id)) {
    throw new ValidationError("Entity id must be an integer");
  }
  const limit = opts.limit ?? ENTITY_TRANSACTIONS_DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new ValidationError("limit must be a positive integer");
  }
  validateDate(opts.from, "from");
  validateDate(opts.to, "to");
  return repos.entityTransactions.query(ref, {
    from: opts.from,
    to: opts.to,
    limit: Math.min(limit, ENTITY_TRANSACTIONS_MAX_LIMIT),
  });
}
