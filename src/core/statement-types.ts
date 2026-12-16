/**
 * Shared types for bank statement import (OFX / CSV). Money is integer cents.
 * Pure types and error classes only; no SQL and no I/O.
 */
import type { PdfExtractionMethod, PdfGateResult } from "./pdf-types";
import type { PayeeMatch } from "./payee-match";

export type StatementFormat = "ofx" | "csv" | "pdf";
export interface StatementLine {
  line_key: string;
  date: string /* YYYY-MM-DD */;
  amount_cents: number /* signed, OFX convention */;
  payee: string | null;
  memo: string | null;
  check_number: string | null;
  raw: string;
  /** The file does not say clearly whether money came in or went out. Absent = false. */
  direction_uncertain?: boolean;
  /**
   * The key this line had before section headings decided directions, when it differs from
   * `line_key`. Planning uses it to recognise lines imported under the old key.
   */
  previous_line_key?: string;
}
export interface UnparsedLine {
  raw: string;
  reason: string;
  location: string; /* e.g. "STMTTRN #4" or "row 7" */
}
export interface StatementAccountKey {
  statement_key: string;
  bank_id: string | null;
  acct_id: string;
  acct_type: string; /* OFX ACCTTYPE or "CREDITCARD" */
}
export interface AccountStatement {
  key: StatementAccountKey | null /* null for CSV */;
  currency: string | null;
  period_start: string | null;
  period_end: string | null;
  ledger_balance: { amount_cents: number; date: string } | null;
  /** Absent = unknown (OFX/CSV parsers never set it). */
  opening_balance?: { amount_cents: number; date: string } | null;
  lines: StatementLine[];
  unparsed: UnparsedLine[];
}
export interface ParsedStatementFile {
  format: StatementFormat;
  statements: AccountStatement[];
  file_unparsed: UnparsedLine[];
}
export type CsvDateFormat = "YYYY-MM-DD" | "MM/DD/YYYY" | "DD/MM/YYYY" | "M/D/YY" | "D/M/YY";
export type CsvAmountMapping =
  | { kind: "signed"; column: number }
  | { kind: "debit_credit"; debit_column: number; credit_column: number };
export interface CsvMapping {
  delimiter: "," | ";" | "\t";
  has_header: boolean;
  date_column: number;
  date_format: CsvDateFormat;
  description_column: number;
  memo_column: number | null;
  /**
   * The column holding the check number. Absent and null both mean none, so mappings saved before
   * the field existed keep working. Not needed for a row to be read.
   */
  check_column?: number | null;
  amount: CsvAmountMapping;
  invert_sign: boolean;
}
export interface CsvTable {
  delimiter: "," | ";" | "\t";
  rows: string[][];
  header_signature: string; /* from row 0 */
}
export type PlanLineStatus = "new" | "match" | "already_imported" | "ignored_before";
export interface PlanMatch {
  transaction_id: number;
  date: string;
  payee_name: string | null;
  memo: string | null;
  reconcile_state: "n" | "c";
}
export interface PlanSuggestion {
  account_id: number;
  source: "payee_default" | "payee_history" | "uncategorized";
}
export interface StatementPlanLine extends StatementLine {
  status: PlanLineStatus;
  match: PlanMatch | null;
  payee_id: number | null;
  /** How the statement text matched an existing payee; `payee` keeps the cleaned text. */
  payee_match: PayeeMatch;
  suggestion: PlanSuggestion;
}
export interface StatementImportPlan {
  account_id: number;
  format: StatementFormat;
  source_file: string;
  content_hash: string;
  statement_key: string | null;
  csv_profile: { header_signature: string; mapping: CsvMapping } | null;
  period_start: string | null;
  period_end: string | null;
  ledger_balance: { amount_cents: number; date: string } | null;
  lines: StatementPlanLine[];
  unparsed: UnparsedLine[];
  /** Already imported lines that were imported with the opposite sign. Absent = 0. */
  opposite_direction_count?: number;
  /** Absent for OFX/CSV. */
  pdf?: PdfImportMeta;
}
export interface PdfImportMeta {
  method: PdfExtractionMethod;
  /** Opening balance in integer cents; null when the PDF showed none (stored as NULL). */
  opening_balance_cents: number | null;
  /** Date (YYYY-MM-DD) of the opening balance; null when the PDF showed none. */
  opening_balance_date: string | null;
  checks: PdfGateResult;
  /**
   * The user ticked "I checked these lines against my statement" for a PDF whose balance
   * equation failed or whose balance was missing. Absent = false.
   */
  confirmed_by_user?: boolean;
}
export type LineDecision =
  | {
      action: "import";
      counterpart_account_id: number;
      payee_name: string | null;
      /** The user chose this line's payee; only then is the statement name remembered. Absent = false. */
      payee_set_by_user?: boolean;
    }
  | { action: "link" }
  | { action: "ignore" };
export interface StatementImportDecisions {
  lines: Record<
    string /* line_key */,
    LineDecision
  >; /* missing key = default: match → link; new → import with suggestion + plan payee */
}
export interface StatementImportResult {
  import_id: number;
  created_count: number;
  linked_count: number;
  ignored_count: number;
  skipped_count: number;
  unparsed_count: number;
}
export interface StatementImportSummary {
  id: number;
  account_id: number;
  account_name: string;
  format: StatementFormat;
  source_file: string;
  period_start: string | null;
  period_end: string | null;
  created_count: number;
  linked_count: number;
  ignored_count: number;
  skipped_count: number;
  unparsed_count: number;
  imported_at: string;
  undone_at: string | null;
  undoable: boolean;
  opening_balance_cents: number | null;
  opening_balance_date: string | null;
  extraction_method: PdfExtractionMethod | null;
  checks_json: string | null;
  archived_path: string | null;
  archived_sha256: string | null;
}
/** Thrown when a whole statement file is refused (unreadable, unsupported, or malformed). */
export class StatementParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StatementParseError";
  }
}
/** Thrown when a plan, commit or undo is refused (bad account, reconciled, stale plan). */
export class StatementImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StatementImportError";
  }
}
/** Default +/- day window for matching a statement line to an existing transaction. */
export const DEFAULT_MATCH_WINDOW_DAYS = 3;
