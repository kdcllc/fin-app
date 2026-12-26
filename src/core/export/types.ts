/**
 * Format-independent types of the export core (QIF, IIF, CSV writers and the Export page).
 * Money is integer cents; dates are ISO `YYYY-MM-DD`.
 */

/** The file formats the export writes. */
export type ExportFormat = "qif" | "iif" | "csv";

/** What to export. Dates are inclusive. */
export interface ExportRequest {
  from: string;
  to: string;
  /**
   * The accounts whose transactions are exported: a transaction is exported when one of its
   * splits is on a chosen account. `"all"` means every account (no account filter).
   */
  accountIds: number[] | "all";
}

/**
 * How a writer types an account. Derived from `accounts.type` and `accounts.subtype`:
 *
 * - ASSET: subtype `bank` or `savings` -> `bank`; `cash` -> `cash`; no subtype -> `other_asset`
 * - LIABILITY: `credit_card` -> `credit_card`; `loan` or no subtype -> `other_liability`
 * - INCOME -> `income`, EXPENSE -> `expense`, EQUITY -> `equity`
 */
export type ExportAccountKind =
  | "bank"
  | "cash"
  | "other_asset"
  | "credit_card"
  | "other_liability"
  | "income"
  | "expense"
  | "equity";

export interface ExportAccount {
  id: number;
  /** Full path with ":" separators, root account left out (e.g. `Expenses:Food:Groceries`). */
  name: string;
  type: "ASSET" | "LIABILITY" | "INCOME" | "EXPENSE" | "EQUITY";
  kind: ExportAccountKind;
  archived: boolean;
}

export interface ExportSplit {
  accountId: number;
  /** Signed integer cents, debit-positive (fin-app's ledger convention). */
  amountCents: number;
  memo: string | null;
}

export interface ExportTransaction {
  id: number;
  /** ISO `YYYY-MM-DD`. */
  date: string;
  /** Payee name; empty string when the transaction has none. */
  payee: string;
  memo: string | null;
  checkNumber: string | null;
  splits: ExportSplit[];
}

/**
 * Something left out of the export, listed for the user. Core emits one summary entry per skipped
 * account (`kind: "account"`, `count` = the number of transactions left out because they touch
 * it); it emits no per-transaction entries (`"transaction"` is for writers that skip a single
 * transaction they cannot express).
 */
export interface ExportSkip {
  kind: "account" | "transaction";
  id: number;
  name: string;
  reason: string;
  count?: number;
}

/** An account a module asks to leave out of the export. */
export interface ExportAccountSkip {
  id: number;
  reason: string;
}

export interface ExportSelection {
  /**
   * Every account referenced by an exported split (archived ones included), ordered by name.
   * Parent and placeholder accounts appear only as path prefixes of these names.
   */
  accounts: ExportAccount[];
  /** Ordered by date, then id. A transfer between two chosen accounts appears once. */
  transactions: ExportTransaction[];
  skipped: ExportSkip[];
}

/** One list section of an IIF file, such as `!CUST` with its rows. */
export interface IifListBlock {
  header: string[];
  rows: string[][];
}

/**
 * Extra blocks a module adds to an export: list sections (`!CUST` ...) the IIF writer serializes
 * after the accounts, and notes the page shows to the user.
 */
export interface IifExtraBlocks {
  lists: IifListBlock[];
  notes: string[];
}

/** Holding accounts (shares, metals) are never exported, whether or not Investments is installed. */
export const HOLDING_ACCOUNT_SKIP_REASON = "Holding account (shares or metals, not exported)";
