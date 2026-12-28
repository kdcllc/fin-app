/**
 * Frozen contract for pushing fin-app transactions into a SQLite GnuCash book.
 *
 * Mirrors `src-tauri/src/gnucash_writer.rs` field for field (serde camelCase on the structs,
 * snake_case on the refusal `code`). Money is exact GnuCash rationals (num/denom integers);
 * the planner derives them from integer cents.
 */

/**
 * One split of a pushed transaction. `valueDenom` is the transaction currency's fraction
 * (100 for USD; value is integer cents); `quantityDenom` is the account commodity's SCU.
 */
export interface PushSplit {
  accountGuid: string;
  valueNum: number;
  valueDenom: number;
  quantityNum: number;
  quantityDenom: number;
  memo: string;
}

/** One transaction to write. */
export interface PushTransaction {
  /** fin-app `transactions.id`. */
  localId: number;
  /** 32 lowercase hex characters. */
  txnGuid: string;
  /** ISO 4217 code, e.g. "USD"; the writer resolves the GUID with `namespace IN ('CURRENCY','ISO4217')`. */
  currencyMnemonic: string;
  /** GnuCash 5.x "YYYY-MM-DD HH:MM:SS", exactly as the book stores it. */
  postDate: string;
  /** The push time, same format. */
  enterDate: string;
  description: string;
  num: string;
  splits: PushSplit[];
}

/** What the writer receives. */
export interface PushPayload {
  /**
   * When set and different from the book's `Gnucash` table_version, the writer refuses
   * with `unknown_schema`.
   */
  expectedSchemaVersion?: number;
  transactions: PushTransaction[];
}

/** One transaction the writer wrote. */
export interface PushWritten {
  localId: number;
  txnGuid: string;
}

/** A successful push. */
export interface PushResult {
  backupPath: string;
  written: PushWritten[];
  verified: boolean;
}

export type PushRefusalCode =
  | "locked"
  | "unknown_schema"
  | "not_sqlite"
  | "invalid_payload"
  | "backup_failed"
  | "changed_during_push"
  | "verify_failed"
  | "write_failed";

/** A refused or failed push (the Tauri command rejects with this). */
export interface PushRefusal {
  code: PushRefusalCode;
  message: string;
  /** Set only for `verify_failed`, after the book was replaced. */
  written?: PushWritten[];
}

export type PushCandidateStatus = "ready" | "possible_duplicate" | "changed_since_push" | "skipped";

/** One row of the push review. */
export interface PushCandidate {
  transactionId: number;
  /** ISO date `YYYY-MM-DD`. */
  date: string;
  description: string;
  amountCents: number;
  accounts: string[];
  status: PushCandidateStatus;
  reason?: string;
}
