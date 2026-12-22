/**
 * Types for bills, insurance documents and their IPC contract (type-only module: no runtime
 * imports). Money is integer cents; file paths are relative to the book folder with forward
 * slashes; dates are ISO `YYYY-MM-DD`, periods `YYYY-MM`.
 */

export type BillDocumentKind = "statement" | "payment" | "other";
export type BillDocumentSource = "upload" | "backfill" | "sync";
export type InsuranceDocumentKind = "declarations" | "policy" | "endorsement" | "other";
export type InsuranceDocumentSource = "upload" | "sync";
export type DocumentOwner = "bill" | "insurance";
export type BillLinkSource = "match" | "manual";

/** One bill per payee and month. */
export interface Bill {
  id: number;
  payee_id: number;
  /** `YYYY-MM`. */
  period: string;
  amount_due_cents: number | null;
  due_date: string | null;
  statement_date: string | null;
  insurance_policy_id: number | null;
  /** True once the user confirmed the extracted fields in the review form. */
  fields_reviewed: boolean;
  notes: string | null;
  created_at: string;
}

export interface BillDocument {
  id: number;
  bill_id: number;
  kind: BillDocumentKind;
  /** Relative to the book folder, forward slashes (e.g. `bills/<payee>/<year>/MM-YYYY-statement.pdf`). */
  archived_path: string;
  sha256: string;
  original_name: string;
  source: BillDocumentSource;
  /** Paid amount, for payment files. */
  amount_cents: number | null;
  doc_date: string | null;
  page_count: number | null;
  /** Pages whose text could not be read; shown to the user, never dropped silently. */
  pages_unread: number;
  created_at: string;
}

export interface BillPaymentLink {
  id: number;
  bill_id: number;
  transaction_id: number;
  amount_cents: number;
  source: BillLinkSource;
  created_at: string;
}

/** Whom a policy covers: the household or a business. */
export type PolicyOwner = "personal" | "business";

export interface InsurancePolicy {
  id: number;
  owner: PolicyOwner;
  insurer: string;
  payee_id: number | null;
  label: string;
  policy_number: string | null;
  term_start: string | null;
  term_end: string | null;
  notes: string | null;
  created_at: string;
}

export interface InsuranceDocument {
  id: number;
  policy_id: number;
  kind: InsuranceDocumentKind;
  archived_path: string;
  sha256: string;
  original_name: string;
  source: InsuranceDocumentSource;
  page_count: number | null;
  pages_unread: number;
  created_at: string;
}

/** One page of extracted text handed to a repository (1-based page number). */
export interface DocumentPageText {
  page_no: number;
  text: string;
}

/** A full-text hit over stored page text. */
export interface DocumentPageHit {
  owner: DocumentOwner;
  document_id: number;
  /** Owner row: the bill id or the insurance policy id. */
  parent_id: number;
  archived_path: string;
  original_name: string;
  page_no: number;
  snippet: string;
}

// ---------------------------------------------------------------------------
// Repository inputs and read models

export interface NewBillDocument {
  kind: BillDocumentKind;
  archived_path: string;
  sha256: string;
  original_name: string;
  source: BillDocumentSource;
  amount_cents?: number | null;
  doc_date?: string | null;
  page_count?: number | null;
  pages_unread?: number;
  pages?: DocumentPageText[];
}

export interface NewInsuranceDocument {
  kind: InsuranceDocumentKind;
  archived_path: string;
  sha256: string;
  original_name: string;
  source: InsuranceDocumentSource;
  page_count?: number | null;
  pages_unread?: number;
  pages?: DocumentPageText[];
}

export interface BillFieldsUpdate {
  amount_due_cents?: number | null;
  due_date?: string | null;
  statement_date?: string | null;
  notes?: string | null;
  /** Required: backfill saves regex fields with `false`, the review form with `true`. */
  reviewed: boolean;
}

export interface NewInsurancePolicy {
  insurer: string;
  /** Default `"personal"`. */
  owner?: PolicyOwner;
  label: string;
  payee_id?: number | null;
  policy_number?: string | null;
  term_start?: string | null;
  term_end?: string | null;
  notes?: string | null;
}

export type InsurancePolicyPatch = Partial<NewInsurancePolicy>;

/** A bill with its documents and linked payments (month panel / list). */
export interface BillWithDetails extends Bill {
  payee_name: string;
  documents: BillDocument[];
  links: BillPaymentLink[];
  paid_cents: number;
}

/** One bill of a payee's month as the document-placement rule sees it. */
export interface BillMonthEntry {
  bill: Bill;
  /** The bill has a statement document or a statement date. */
  hasStatement: boolean;
  paidCents: number;
  /** sha256 of every document already on the bill. */
  sha256s: string[];
}

/** What is being filed, for `chooseBillForDocument`. */
export interface BillDocumentTarget {
  kind: BillDocumentKind;
  /** Statement date of a statement file (`YYYY-MM-DD`) when known. */
  statementDate?: string | null;
  /** Amount of a payment file, integer cents, when known. */
  amountCents?: number | null;
  /** The bill the caller chose; wins when it belongs to the month. */
  billId?: number | null;
  /** sha256 of the file; a bill that already holds it is chosen. */
  sha256?: string | null;
  /** The user asked for a separate bill: always a new one (an identical file still wins). */
  newBill?: boolean;
}

export type BillChoiceReason =
  | "explicit"
  | "same-file"
  | "statement-date"
  | "no-statement-yet"
  | "only-bill"
  | "amount"
  | "earliest"
  | "new";

/** `billId: null` means "create a new bill for the month". */
export interface BillChoice {
  billId: number | null;
  reason: BillChoiceReason;
}

export type BillStatus = "none" | "due" | "paid" | "partial" | "overdue";

export interface BillDocumentCounts {
  statement: number;
  payment: number;
  other: number;
}

export interface BillMonthStatus {
  bill_id: number | null;
  payee_id: number;
  /** `YYYY-MM`. */
  period: string;
  amountDueCents: number | null;
  /** Statement date of this bill; tells apart two bills of one payee and month. */
  statementDate?: string | null;
  paidCents: number;
  status: BillStatus;
  documentCounts: BillDocumentCounts;
}

/** A bill due in a date window (dashboard card, chat tool). */
export interface DueBill {
  bill_id: number;
  payee_id: number;
  payee_name: string;
  period: string;
  amount_due_cents: number | null;
  due_date: string;
  paid_cents: number;
  status: BillStatus;
}

/** A ledger outflow that may have paid a bill. */
export interface BillTxnCandidate {
  transaction_id: number;
  date: string;
  payee_id: number | null;
  payee_name: string | null;
  memo: string | null;
  /** Positive outflow, integer cents. */
  amount_cents: number;
}

export interface BillCandidateQuery {
  from: string;
  to: string;
}

/** A bill as the matcher sees it. */
export interface BillForMatch {
  bill_id: number;
  payee_id: number;
  payee_name: string;
  amount_due_cents: number | null;
  due_date: string | null;
  statement_date: string | null;
  /** From the payment document, when present: preferred target. */
  payment_amount_cents?: number | null;
  payment_date?: string | null;
  /** The bill's month `YYYY-MM`: the date window when the bill has no dates of its own. */
  period?: string | null;
}

export interface BillMatchSuggestion {
  bill_id: number;
  transaction_id: number;
  confidence: "high" | "low";
  reason: string;
  amount_cents: number;
}

export interface BillMatchResult {
  bill_id: number;
  /** Ranked best first. */
  suggestions: BillMatchSuggestion[];
}

export interface BillIgnorePair {
  bill_id: number;
  transaction_id: number;
}

/** One row of `bills/index.csv`. */
export interface BillsIndexRow {
  payee: string;
  period: string;
  kind: BillDocumentKind;
  path: string;
  sha256: string;
  amount_due_cents: number | null;
  paid_cents: number;
  due_date: string | null;
  statement_date: string | null;
  original_name: string;
}

/** One row of `insurance/index.csv`. */
export interface InsuranceIndexRow {
  insurer: string;
  policy: string;
  policy_number: string | null;
  term_start: string | null;
  term_end: string | null;
  kind: InsuranceDocumentKind;
  path: string;
  sha256: string;
  page_count: number | null;
  pages_unread: number;
}

// ---------------------------------------------------------------------------
// IPC contract implemented by the Rust commands (task 02). All paths are checked on the Rust
// side; `folder` labels are sanitised there too (reusing `sanitize_component`).

export const BILLS_COMMANDS = {
  archiveFile: "bills_archive_file",
  scanSource: "bills_scan_source",
  scanLibrary: "bills_scan_library",
  writeIndex: "bills_write_index",
  openFile: "bills_open_file",
  revealFile: "bills_reveal_file",
  renameFile: "bills_rename_file",
  deleteFile: "bills_delete_file",
} as const;

/** `bills_archive_file` request: copy a file into the book folder under a chosen name. */
export interface BillArchiveRequest {
  /** Exactly one of `path` (an existing file, read only) or `base64` (uploaded bytes). */
  source: { path: string } | { base64: string };
  /** Top-level folder inside the book folder. */
  area: "bills" | "insurance" | "receipts";
  /** Sub-folder labels below the area (payee/year, insurer/policy-term), sanitised by Rust. */
  folder: string[];
  /** Canonical file name; Rust adds a ` (n)` suffix on collision and never overwrites. */
  targetName: string;
}

/** `bills_rename_file` request: move a library file to a new name and folder in its area. */
export interface BillRenameRequest {
  /** The file now, relative to the book folder. */
  relativePath: string;
  area: "bills" | "insurance" | "receipts";
  folder: string[];
  targetName: string;
}

export interface BillRenameResult {
  relativePath: string;
  absolutePath: string;
  /** False when the file already had this name and folder. */
  renamed: boolean;
}

export interface BillArchiveResult {
  /** Relative to the book folder, forward slashes. */
  relativePath: string;
  absolutePath: string;
  sha256: string;
  /** True when identical bytes were already stored and nothing new was written. */
  deduplicated: boolean;
}

/** `bills_scan_source` entry: one file under a backfill root, relative to that root. */
export interface SourceScanEntry {
  relativeSegments: string[];
  absolutePath: string;
  size: number;
  /** Present when the file cannot be imported; `system` = hidden files and OS junk. */
  skippedReason?: "symlink" | "unreadable" | "too_deep" | "system";
}

/** `bills_scan_library` entry: one file found under the book's bills/ or insurance/ folder. */
export interface LibraryScanEntry {
  area: "bills" | "insurance" | "receipts";
  relativePath: string;
  sha256: string;
}
