/**
 * Transactions associated with one payee, category or account, for the Managed
 * Entities detail pane. Validation and defaults live here; all SQL lives in
 * `repositories/entity-transactions.ts`. Money is integer cents.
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
  split_id: number;
  date: string;
  account_id: number;
  account_name: string;
  payee_id: number | null;
  payee_name: string | null;
  category_name: string;
  memo: string;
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
  return repos.entityTransactions.query(ref, {
    from: opts.from,
    to: opts.to,
    limit: Math.min(limit, ENTITY_TRANSACTIONS_MAX_LIMIT),
  });
}
