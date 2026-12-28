/**
 * Frozen IPC payload types for GnuCash file access.
 *
 * Money is integer cents; dates are `YYYY-MM-DD` strings.
 */

/** GnuCash 2.6–5.x SQL books carry this `versions` table value for `Gnucash-Resave`. */
export const SUPPORTED_GNUCASH_RESAVE = 19920;

/**
 * Result of {@link gnucash_probe_book} (`gnucash_probe_book(path)`).
 *
 * A book is `ok` only when its `versions` table has key `Gnucash-Resave` with value
 * exactly {@link SUPPORTED_GNUCASH_RESAVE} (`19920`); any other value maps to
 * `unknown-schema` with the found value in `detail`. The `ok` variant's
 * `schemaVersion` is display-only (the `versions` table `Gnucash` key value); the
 * compatibility gate is `Gnucash-Resave` alone.
 */
export type GnucashBookProbe =
  | { status: "ok"; schemaVersion: number }
  | { status: "xml" }
  | { status: "unknown-schema"; detail: string }
  | { status: "missing" }
  | { status: "unreadable"; detail: string };

/** GnuCash account type as returned by the reader (piecash / GnuCash schema). */
export type GnucashAccountType =
  "BANK" | "CASH" | "CREDIT" | "LIABILITY" | "INCOME" | "EXPENSE" | "EQUITY" | "ROOT";

/**
 * One GnuCash account row.
 *
 * Produced by {@link gnucash_list_accounts} (`gnucash_list_accounts(path)`).
 */
export interface GnucashAccount {
  guid: string;
  name: string;
  account_type: GnucashAccountType;
  parent_guid: string | null;
  placeholder: boolean;
  commodity_mnemonic: string;
  commodity_fraction: number;
  /** Colon-joined path, e.g. `Expenses:Utilities:Electric`. */
  full_path: string;
}

/** One split on a GnuCash transaction (integer cents at the IPC boundary). */
export interface GnucashSplit {
  split_guid: string;
  account_guid: string;
  memo: string;
  /** Integer cents — converted from rational at the Rust boundary. */
  value_cents: number;
}

/**
 * One GnuCash transaction.
 *
 * Listed by {@link gnucash_list_transactions}
 * (`gnucash_list_transactions(path, account_guids, from, to)`).
 */
export interface GnucashTransaction {
  txn_guid: string;
  /** ISO date `YYYY-MM-DD`. */
  post_date: string;
  description: string;
  splits: GnucashSplit[];
}

/** A transaction the reader cannot represent — surfaced, never dropped. */
export interface GnucashTransactionError {
  txn_guid: string;
  post_date: string | null;
  description: string | null;
  reason: string;
}

/**
 * Result of {@link gnucash_list_transactions}
 * (`gnucash_list_transactions(path, account_guids, from, to)`).
 */
export interface GnucashTransactionList {
  transactions: GnucashTransaction[];
  errors: GnucashTransactionError[];
}

// ---------------------------------------------------------------------------
// Whole-book payload — mirrors `src-tauri/src/gnucash_book.rs` field-for-field
// (`gnucash_read_book(path)`).
// ---------------------------------------------------------------------------

/** One GnuCash account of the whole-book read (ROOT included, templates excluded). */
export interface GnucashBookAccount {
  guid: string;
  name: string;
  /** Raw GnuCash account type string (e.g. `BANK`, `ROOT`). */
  account_type: string;
  parent_guid: string | null;
  placeholder: boolean;
  hidden: boolean;
  description: string;
  commodity_namespace: string;
  commodity_mnemonic: string;
  /** The account's smallest commodity unit (`commodity_scu`). */
  commodity_fraction: number;
  /** Colon-joined path, excluding ROOT. */
  full_path: string;
  /** CUSIP / exchange code of a security commodity; null for currencies or when unset. Always sent by the reader. */
  commodity_cusip?: string | null;
  /** Full name of a security commodity; "" for currencies. Always sent by the reader. */
  commodity_fullname?: string;
}

/** One split of a whole-book transaction. */
export interface GnucashBookSplit {
  split_guid: string;
  account_guid: string;
  memo: string;
  action: string;
  /** Exact integer cents, debit-positive. */
  value_cents: number;
  /** Raw GnuCash reconcile state (`n|c|y|f|v`). */
  reconcile_state: string;
  /** Split quantity numerator, in the account commodity's units (shares for a stock). Always sent by the reader. */
  quantity_num?: number;
  /** Split quantity denominator (the commodity fraction). Always sent by the reader. */
  quantity_denom?: number;
}

/** One row of the price database: `commodity` priced in `currency` (mnemonics). */
export interface GnucashPrice {
  commodity: string;
  currency: string;
  /** ISO date `YYYY-MM-DD`. */
  date: string;
  value_num: number;
  value_denom: number;
  source: string;
}

/** One transaction of the whole-book read (at least two splits). */
export interface GnucashBookTransaction {
  txn_guid: string;
  /** ISO date `YYYY-MM-DD`. */
  post_date: string;
  num: string;
  description: string;
  currency_mnemonic: string;
  splits: GnucashBookSplit[];
}

/** An item the reader could not represent — surfaced, never dropped. */
export interface GnucashSkippedItem {
  kind: "transaction" | "template_transaction" | "price" | "scheduled_transaction" | "budget";
  guid: string | null;
  description: string;
  reason: string;
}

/** Counts in the book before skipping. */
export interface GnucashBookCounts {
  accounts: number;
  transactions: number;
  prices: number;
  scheduled_transactions: number;
  budgets: number;
}

/** Result of `gnucash_read_book`. */
export interface GnucashBook {
  format: "sqlite" | "xml-gzip" | "xml";
  root_guid: string;
  accounts: GnucashBookAccount[];
  transactions: GnucashBookTransaction[];
  skipped: GnucashSkippedItem[];
  counts: GnucashBookCounts;
  /** The price database; `counts.prices` still counts every row. Always sent by the reader. */
  prices?: GnucashPrice[];
}
