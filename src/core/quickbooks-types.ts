/**
 * QuickBooks import contract (goal quickbooks-import, task 01): the parsed book, the
 * import plan, the user's decisions and the commit summary. Pure types and constants —
 * no SQL, no I/O. Money is integer cents everywhere.
 */
import type { RawWorkbook } from "./workbook-types";
import type { AccountSubtype, AccountType } from "./entities";

// ---------------------------------------------------------------- parsed book

/**
 * Where a parsed item came from. `row` is 1-based: the line number for IIF text, the
 * 1-based index among non-blank rows for CSV (as returned by `parseCsvTable`), the
 * 1-based sheet row for xlsx (`RawCell.row + 1`).
 */
export interface QuickbooksRowRef {
  file: string;
  sheet: string | null;
  row: number;
}

export type QuickbooksAccountType =
  | "bank"
  | "accounts_receivable"
  | "other_current_asset"
  | "fixed_asset"
  | "other_asset"
  | "accounts_payable"
  | "credit_card"
  | "other_current_liability"
  | "long_term_liability"
  | "equity"
  | "income"
  | "other_income"
  | "cost_of_goods_sold"
  | "expense"
  | "other_expense"
  | "non_posting"
  | "unknown";

export interface QuickbooksAccount {
  /** `"acct:" + full_name` with each colon-separated segment trimmed and lower-cased. */
  key: string;
  full_name: string;
  name: string;
  parent_key: string | null;
  number: string | null;
  qb_type: QuickbooksAccountType;
  qb_type_label: string;
  detail_type: string | null;
  description: string | null;
  /**
   * Balance in integer cents, NORMAL-SIDE POSITIVE (assets/expenses: debit balance
   * positive; liabilities/equity/income: credit balance positive). Report balances are
   * already shown this way; IIF `OBAMOUNT` (debit-positive) is converted by the parser.
   * For `unknown` type the IIF value is kept debit-positive and the plan treats the
   * account as having no QuickBooks balance to compare.
   */
  balance_cents: number | null;
  hidden: boolean;
  source: QuickbooksRowRef;
}

export interface QuickbooksLine {
  account_key: string;
  /** Debit-positive integer cents. */
  amount_cents: number;
  memo: string;
  source: QuickbooksRowRef;
}

export interface QuickbooksTransaction {
  key: string;
  /** `YYYY-MM-DD`. */
  date: string;
  txn_type: string;
  num: string;
  name: string;
  memo: string;
  lines: QuickbooksLine[];
  source: QuickbooksRowRef;
}

export interface QuickbooksUnparsed {
  source: QuickbooksRowRef;
  /** The row's non-empty cells joined by `" | "`. */
  text: string;
  reason: string;
}

export interface QuickbooksSkippedTransaction {
  key: string | null;
  source: QuickbooksRowRef;
  date: string | null;
  description: string;
  reason: string;
}

export interface QuickbooksSourceFile {
  name: string;
  detected: "iif" | "account_list" | "journal" | "unrecognized";
  sheet: string | null;
}

export const QUICKBOOKS_ROW_OUTCOMES = [
  "account",
  "line",
  "recognized",
  "skipped",
  "unparsed",
] as const;

export type QuickbooksRowOutcome = (typeof QUICKBOOKS_ROW_OUTCOMES)[number];

export interface QuickbooksRowRecord {
  source: QuickbooksRowRef;
  outcome: QuickbooksRowOutcome;
}

export interface QuickbooksBook {
  files: QuickbooksSourceFile[];
  accounts: QuickbooksAccount[];
  transactions: QuickbooksTransaction[];
  skipped_transactions: QuickbooksSkippedTransaction[];
  unparsed: QuickbooksUnparsed[];
  /**
   * Exactly one entry per non-blank input row of every file and sheet, in input order:
   * `account` for an account row (including one merged into an earlier row with the
   * same key), `line` for a row that became a transaction line (TRNS/SPL rows and
   * Journal line rows of imported transactions), `recognized` for headers, titles, `!`
   * header rows, `ENDTRNS`, total rows and footers, `skipped` for every row of a skipped
   * or repeated transaction, `unparsed` for a row listed in `unparsed`. Company-file
   * names throw before any row is read.
   */
  rows: QuickbooksRowRecord[];
}

export type QuickbooksFileInput =
  | { name: string; kind: "text"; text: string }
  | { name: string; kind: "workbook"; workbook: RawWorkbook };

/** QuickBooks account type → fin-app ledger type/subtype; `null` = not importable as an account. */
export const QUICKBOOKS_TYPE_MAP: Record<
  QuickbooksAccountType,
  { type: AccountType; subtype: AccountSubtype | null } | null
> = {
  bank: { type: "ASSET", subtype: "bank" },
  accounts_receivable: { type: "ASSET", subtype: null },
  other_current_asset: { type: "ASSET", subtype: null },
  fixed_asset: { type: "ASSET", subtype: null },
  other_asset: { type: "ASSET", subtype: null },
  accounts_payable: { type: "LIABILITY", subtype: null },
  credit_card: { type: "LIABILITY", subtype: "credit_card" },
  other_current_liability: { type: "LIABILITY", subtype: null },
  long_term_liability: { type: "LIABILITY", subtype: "loan" },
  equity: { type: "EQUITY", subtype: null },
  income: { type: "INCOME", subtype: null },
  other_income: { type: "INCOME", subtype: null },
  cost_of_goods_sold: { type: "EXPENSE", subtype: null },
  expense: { type: "EXPENSE", subtype: null },
  other_expense: { type: "EXPENSE", subtype: null },
  non_posting: null,
  unknown: null,
};

// ---------------------------------------------------------------- plan

export type QuickbooksImportMode = "full_history" | "opening_balances";

export interface QuickbooksImportOptions {
  mode: QuickbooksImportMode;
  openingBalanceDate?: string;
  /** Duplicate-detection date window in days; absent = 3. */
  dateWindowDays?: number;
}

export interface QuickbooksAccountPlan {
  key: string;
  full_name: string;
  qb_type: QuickbooksAccountType;
  qb_type_label: string;
  detail_type: string | null;
  action: "create" | "match" | "already_imported" | "skip";
  ledger_type: AccountType | null;
  subtype: AccountSubtype | null;
  ledger_account_id: number | null;
  parent_key: string | null;
  reason: string | null;
  match_candidates: { account_id: number; name: string; type: AccountType; archived: boolean }[];
  qb_balance_cents: number | null;
  computed_balance_cents: number | null;
  /**
   * QuickBooks hidden flag, for every action; the fin-app account's own flag is
   * `match_candidates[].archived`.
   */
  archived: boolean;
}

export interface QuickbooksTxnPlan {
  key: string;
  date: string;
  description: string;
  /** All-digit number of a check-type transaction; stored in `check_number`, not the memo. */
  check_number?: string | null;
  payee_name: string | null;
  /** Sum of the positive lines, integer cents. */
  total_cents: number;
  lines: { account_key: string; amount_cents: number; memo: string }[];
  source: QuickbooksRowRef;
}

export interface QuickbooksPlan {
  mode: QuickbooksImportMode;
  opening_balance_date: string | null;
  accounts: QuickbooksAccountPlan[];
  new_transactions: QuickbooksTxnPlan[];
  already_imported: { key: string; transaction_id: number }[];
  possible_duplicates: {
    txn: QuickbooksTxnPlan;
    existing_transaction_id: number;
    existing_date: string;
    existing_memo: string | null;
    existing_check_number: string | null;
    reason: string;
  }[];
  not_importable: QuickbooksSkippedTransaction[];
  unparsed: QuickbooksUnparsed[];
  payees: { name: string; action: "reuse" | "create"; payee_id: number | null }[];
  file_names: string[];
}

// ---------------------------------------------------------------- decisions & summary

export type QuickbooksAccountDecision =
  | { action: "create"; ledger_type: AccountType; subtype: AccountSubtype | null }
  | { action: "match"; account_id: number };

/** An absent key means the plan's default; duplicates default to `link`. */
export interface QuickbooksDecisions {
  accountActions: Record<string, QuickbooksAccountDecision>;
  duplicateActions: Record<string, "import" | "link">;
}

export interface QuickbooksImportSummary {
  import_id: number | null;
  accounts_created: number;
  accounts_matched: number;
  transactions_imported: number;
  transactions_linked: number;
  transactions_already_imported: number;
  not_importable: number;
  unparsed: number;
}
