/**
 * QuickBooks file parser (goal quickbooks-import). Turns IIF text and QuickBooks report
 * workbooks/CSVs into a `QuickbooksBook`. No SQL, no I/O.
 *
 * Task 01 ships `normalizeQuickbooksType` (shared by the parser and the planner) and the
 * `parseQuickbooksFiles` signature; the parser body lands in task 02.
 */
import type {
  QuickbooksAccountType,
  QuickbooksBook,
  QuickbooksFileInput,
} from "./quickbooks-types";

/** Normalized label (lower-cased, trimmed, internal whitespace collapsed) → account type. */
const TYPE_LABELS: ReadonlyMap<string, QuickbooksAccountType> = new Map<
  string,
  QuickbooksAccountType
>([
  ["bank", "bank"],
  ["accounts receivable", "accounts_receivable"],
  ["accounts receivable (a/r)", "accounts_receivable"],
  ["ar", "accounts_receivable"],
  ["other current asset", "other_current_asset"],
  ["other current assets", "other_current_asset"],
  ["ocasset", "other_current_asset"],
  ["fixed asset", "fixed_asset"],
  ["fixed assets", "fixed_asset"],
  ["fixasset", "fixed_asset"],
  ["other asset", "other_asset"],
  ["other assets", "other_asset"],
  ["oasset", "other_asset"],
  ["accounts payable", "accounts_payable"],
  ["accounts payable (a/p)", "accounts_payable"],
  ["ap", "accounts_payable"],
  ["credit card", "credit_card"],
  ["ccard", "credit_card"],
  ["other current liability", "other_current_liability"],
  ["other current liabilities", "other_current_liability"],
  ["ocliab", "other_current_liability"],
  ["long term liability", "long_term_liability"],
  ["long term liabilities", "long_term_liability"],
  ["long-term liabilities", "long_term_liability"],
  ["ltliab", "long_term_liability"],
  ["equity", "equity"],
  ["income", "income"],
  ["inc", "income"],
  ["other income", "other_income"],
  ["exinc", "other_income"],
  ["cost of goods sold", "cost_of_goods_sold"],
  ["cogs", "cost_of_goods_sold"],
  ["expense", "expense"],
  ["expenses", "expense"],
  ["exp", "expense"],
  ["other expense", "other_expense"],
  ["other expenses", "other_expense"],
  ["exexp", "other_expense"],
  ["non-posting", "non_posting"],
  ["nonposting", "non_posting"],
]);

/**
 * Map a QuickBooks account-type label (report wording such as "Other Current Asset" or
 * an IIF code such as "OCASSET") to a `QuickbooksAccountType`. Case-insensitive, trimmed,
 * internal whitespace collapsed; an unrecognized label is `"unknown"`.
 */
export function normalizeQuickbooksType(label: string): QuickbooksAccountType {
  const normalized = label.trim().replace(/\s+/g, " ").toLowerCase();
  return TYPE_LABELS.get(normalized) ?? "unknown";
}

/** Parse QuickBooks export files into one book (implemented in task 02). */
export function parseQuickbooksFiles(files: QuickbooksFileInput[]): QuickbooksBook {
  void files;
  throw new Error("not implemented");
}
