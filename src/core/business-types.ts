/**
 * Business-invoicing types — mirrors of migration `0019_business_invoicing.sql`, domain
 * types, and the IPC types that cross `invoke` (see `src/invoice-files.ts`).
 *
 * Conventions:
 * - Money is integer cents (`*_cents`), rates are integer basis points (`*_bp`, 1% = 100),
 *   quantities are integer thousandths (`quantity_milli`). Never floats.
 * - DB-mirroring and core domain types use snake_case fields (like `entities.ts`);
 *   IPC types use camelCase (the Rust structs use `rename_all = "camelCase"`).
 * - SQLite 0/1 flag columns surface as `boolean`; repositories convert at the row boundary.
 */

// ---------------------------------------------------------------- scalar unions

export type InvoiceKind = "invoice" | "credit_note";
export type InvoiceStoredStatus = "draft" | "sent" | "void";
export type InvoiceDisplayStatus = "draft" | "sent" | "partial" | "paid" | "overdue" | "void";
export type LineKind = "hourly" | "item" | "expense";
export type DiscountKind = "none" | "percent" | "amount";
export type CreditReason = "credit" | "write_off";
export type InvoiceSource = "app" | "tracker_import" | "manual_backfill";
export type PaymentRecordSource = "match" | "manual" | "tracker_import";
export type InvoiceDocumentKind = "pdf" | "xlsx" | "attachment";

// ---------------------------------------------------------------- rows

export interface Business {
  id: number;
  name: string;
  legal_name: string | null;
  address: string | null;
  email: string | null;
  phone: string | null;
  website: string | null;
  tax_id: string | null;
  slogan: string | null;
  logo_png_base64: string | null;
  payment_terms_days: number;
  payment_instructions: string | null;
  remit_to: string | null;
  default_notes: string | null;
  thank_you_message: string | null;
  number_pattern: string;
  next_seq: number;
  seq_reset_yearly: boolean;
  seq_year: number | null;
  credit_number_pattern: string;
  credit_next_seq: number;
  credit_seq_year: number | null;
  default_tax_rate_bp: number;
  currency: string;
  is_default: boolean;
  archived: boolean;
  created_at: string;
  updated_at: string;
}

export interface Customer {
  id: number;
  business_id: number;
  name: string;
  company: string | null;
  billing_emails: string | null;
  address: string | null;
  phone: string | null;
  external_id: string | null;
  default_rate_cents: number | null;
  payment_terms_days: number | null;
  line_prefix: string | null;
  payer_match: string | null;
  notes: string | null;
  archived: boolean;
  created_at: string;
  updated_at: string;
}

export interface CustomField {
  id: number;
  business_id: number | null;
  customer_id: number | null;
  invoice_id: number | null;
  label: string;
  value: string;
  sort_order: number;
  print_on_invoice: boolean;
}

export interface Invoice {
  id: number;
  business_id: number;
  customer_id: number;
  kind: InvoiceKind;
  number: string | null;
  status: InvoiceStoredStatus;
  issue_date: string | null;
  due_date: string | null;
  period_start: string | null;
  period_end: string | null;
  hourly_rate_cents: number | null;
  tax_rate_bp: number;
  discount_kind: DiscountKind;
  discount_value: number;
  subtotal_cents: number;
  discount_cents: number;
  tax_cents: number;
  total_cents: number;
  notes: string | null;
  terms_text: string | null;
  credits_invoice_id: number | null;
  credit_reason: CreditReason | null;
  source: InvoiceSource;
  source_ref: string | null;
  sent_at: string | null;
  voided_at: string | null;
  void_reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface InvoiceLine {
  id: number;
  invoice_id: number;
  sort_order: number;
  kind: LineKind;
  service_date: string | null;
  description: string;
  quantity_milli: number;
  unit_price_cents: number;
  amount_cents: number;
  taxable: boolean;
}

export interface InvoicePayment {
  id: number;
  invoice_id: number;
  transaction_id: number | null;
  amount_cents: number;
  paid_date: string;
  source: PaymentRecordSource;
  note: string | null;
  created_at: string;
}

export interface InvoiceDocument {
  id: number;
  invoice_id: number;
  kind: InvoiceDocumentKind;
  archived_path: string;
  sha256: string;
  version: number;
  original_name: string | null;
  spec_sha256: string | null;
  created_at: string;
}

// ---------------------------------------------------------------- inputs

/** Omitted optional fields take the column default / NULL. */
export interface NewBusiness {
  name: string;
  legal_name?: string | null;
  address?: string | null;
  email?: string | null;
  phone?: string | null;
  website?: string | null;
  tax_id?: string | null;
  slogan?: string | null;
  logo_png_base64?: string | null;
  payment_terms_days?: number;
  payment_instructions?: string | null;
  remit_to?: string | null;
  default_notes?: string | null;
  thank_you_message?: string | null;
  number_pattern?: string;
  seq_reset_yearly?: boolean;
  credit_number_pattern?: string;
  default_tax_rate_bp?: number;
  currency?: string;
}

export type BusinessPatch = Partial<NewBusiness>;

export interface NewCustomer {
  business_id: number;
  name: string;
  company?: string | null;
  billing_emails?: string | null;
  address?: string | null;
  phone?: string | null;
  external_id?: string | null;
  default_rate_cents?: number | null;
  payment_terms_days?: number | null;
  line_prefix?: string | null;
  payer_match?: string | null;
  notes?: string | null;
}

export type CustomerPatch = Partial<Omit<NewCustomer, "business_id">>;

export interface NewCustomField {
  label: string;
  value: string;
  sort_order?: number;
  print_on_invoice?: boolean;
}

export type CustomFieldOwner =
  { business_id: number } | { customer_id: number } | { invoice_id: number };

export interface NewInvoiceLine {
  kind: LineKind;
  service_date?: string | null;
  description: string;
  quantity_milli: number;
  unit_price_cents: number;
  taxable?: boolean;
}

export interface NewInvoiceDraft {
  business_id: number;
  customer_id: number;
  issue_date?: string | null;
  due_date?: string | null;
  period_start?: string | null;
  period_end?: string | null;
  hourly_rate_cents?: number | null;
  tax_rate_bp?: number;
  discount_kind?: DiscountKind;
  discount_value?: number;
  notes?: string | null;
  terms_text?: string | null;
  lines?: NewInvoiceLine[];
  custom_fields?: NewCustomField[];
  /** Default `'app'`. */
  source?: "app" | "manual_backfill";
  /** Manual backfill: the already-assigned invoice number. */
  number?: string | null;
}

export interface InvoiceDraftPatch {
  customer_id?: number;
  issue_date?: string | null;
  due_date?: string | null;
  period_start?: string | null;
  period_end?: string | null;
  hourly_rate_cents?: number | null;
  tax_rate_bp?: number;
  discount_kind?: DiscountKind;
  discount_value?: number;
  notes?: string | null;
  terms_text?: string | null;
  lines?: NewInvoiceLine[];
  custom_fields?: NewCustomField[];
}

export interface NewInvoiceDocument {
  kind: InvoiceDocumentKind;
  archived_path: string;
  sha256: string;
  version: number;
  original_name: string | null;
  spec_sha256: string | null;
}

export interface ImportedInvoiceInput {
  business_id: number;
  customer_id: number;
  number: string;
  issue_date: string;
  due_date: string;
  sent_at: string;
  amount_cents: number;
  line_description: string;
  source_ref: string;
}

// ---------------------------------------------------------------- domain

export interface InvoiceTotals {
  subtotal_cents: number;
  discount_cents: number;
  tax_cents: number;
  total_cents: number;
}

export interface InvoiceFilter {
  business_id: number;
  customer_id?: number;
  statuses?: InvoiceDisplayStatus[];
  year?: number | null;
  text?: string;
}

export interface InvoiceWithBalance extends Invoice {
  customer_name: string;
  paid_cents: number;
  credited_cents: number;
  balance_cents: number;
  display_status: InvoiceDisplayStatus;
}

export interface InvoiceDetail extends InvoiceWithBalance {
  lines: InvoiceLine[];
  custom_fields: CustomField[];
  payments: InvoicePayment[];
  documents: InvoiceDocument[];
  credit_notes: Invoice[];
}

export interface DepositCandidate {
  transaction_id: number;
  date: string;
  account_id: number;
  account_name: string;
  payee_name: string | null;
  memo: string | null;
  amount_cents: number;
  remaining_cents: number;
  ignored: boolean;
}

export interface OpenInvoiceForMatch {
  invoice_id: number;
  customer_id: number;
  number: string | null;
  issue_date: string | null;
  due_date: string | null;
  balance_cents: number;
}

/** Defaults 180 / 4 / 12 are applied by `suggestMatches`. */
export interface MatchOptions {
  window_days?: number;
  max_combination_size?: number;
  max_candidates_per_customer?: number;
}

export interface MatchSuggestion {
  transaction_id: number;
  allocations: { invoice_id: number; amount_cents: number }[];
  rule: "exact" | "combination";
  confidence: "high" | "medium";
}

export interface UnlinkedPayment {
  payment_id: number;
  invoice_id: number;
  invoice_number: string | null;
  customer_id: number;
  customer_name: string;
  amount_cents: number;
  paid_date: string;
  source: PaymentRecordSource;
  note: string | null;
}

export type AgingBucket = "current" | "1-30" | "31-60" | "61-90" | "90+";

export interface AgingReport {
  totals: Record<AgingBucket, number>;
  customers: {
    customer_id: number;
    customer_name: string;
    buckets: Record<AgingBucket, number>;
    total_cents: number;
  }[];
}

export interface CustomerBalance {
  customer_id: number;
  customer_name: string;
  invoiced_cents: number;
  credited_cents: number;
  paid_cents: number;
  open_cents: number;
  overdue_cents: number;
  oldest_open_issue_date: string | null;
}

export interface ReceivablesSummary {
  open_count: number;
  open_cents: number;
  overdue_count: number;
  overdue_cents: number;
  unmatched_deposit_count: number;
  unmatched_deposit_cents: number;
  unlinked_payment_count: number;
  unlinked_payment_cents: number;
}

// ---------------------------------------------------------------- tracker (core, snake_case)

/** 0-based columns. */
export interface TrackerColumnMap {
  invoice_date: number;
  amount: number;
  number: number;
  paid_date: number | null;
  deposit_amount: number | null;
}

export interface TrackerSheetScore {
  name: string;
  score: number;
  candidate_rows: number;
  non_empty_cells: number;
}

export interface TrackerImportOptions {
  business_id: number;
  customer_id: number;
  sheets?: { name: string; column_map?: TrackerColumnMap }[];
  year?: number | null;
}

export interface TrackerRowPlan {
  sheet: string;
  row: number;
  status: "new" | "duplicate" | "excluded_year" | "unparsed";
  invoice_date: string | null;
  amount_cents: number | null;
  number: string | null;
  paid_date: string | null;
  deposit_cents: number | null;
  group_id: string | null;
  duplicate_of?: number;
}

export interface TrackerUnparsedCell {
  sheet: string;
  row: number;
  col: number;
  text: string;
  reason: string;
}

export interface TrackerDepositGroup {
  id: string;
  paid_date: string | null;
  row_refs: { sheet: string; row: number }[];
  invoices_sum_cents: number;
  deposit_cents: number;
  mismatch: boolean;
  proposed_transaction_id: number | null;
  candidate_transaction_ids: number[];
}

export interface TrackerImportPlan {
  rows: TrackerRowPlan[];
  groups: TrackerDepositGroup[];
  unparsed_cells: TrackerUnparsedCell[];
  header_cells: TrackerUnparsedCell[];
  warnings: string[];
}

export interface TrackerCommitResult {
  imported: number;
  duplicates: number;
  payments_linked: number;
  payments_unlinked: number;
  next_seq: number;
}

// ---------------------------------------------------------------- IPC (camelCase)

export interface TrackerCell {
  row: number;
  col: number;
  kind: "number" | "date" | "string" | "bool" | "error";
  text: string;
  isoDate: string | null;
  formula: string | null;
}

export interface TrackerSheet {
  name: string;
  cells: TrackerCell[];
}

export interface TrackerWorkbook {
  fileSha256: string;
  sheets: TrackerSheet[];
}

export interface InvoiceRenderSpec {
  title: "Invoice" | "Credit Note";
  currency: string;
  business: {
    name: string;
    addressLines: string[];
    email: string | null;
    phone: string | null;
    website: string | null;
    taxId: string | null;
    slogan: string | null;
    logoPngBase64: string | null;
  };
  number: string | null;
  issueDate: string | null;
  dueDate: string | null;
  customer: {
    name: string;
    company: string | null;
    addressLines: string[];
    emails: string[];
    phone: string | null;
    externalId: string | null;
  };
  periodStart: string | null;
  periodEnd: string | null;
  hourlyRateCents: number | null;
  lines: {
    kind: LineKind;
    date: string | null;
    description: string;
    quantityMilli: number;
    unitPriceCents: number;
    amountCents: number;
  }[];
  customFields: { label: string; value: string }[];
  subtotalCents: number;
  discountCents: number;
  discountLabel: string | null;
  taxRateBp: number;
  taxCents: number;
  totalCents: number;
  paidCents: number;
  balanceCents: number;
  paymentInstructions: string | null;
  remitTo: string | null;
  notes: string | null;
  termsText: string | null;
  thankYouMessage: string | null;
}

export type InvoiceFileFormat = "pdf" | "xlsx";

export interface ArchivedInvoiceFile {
  kind: "pdf" | "xlsx" | "attachment";
  archivedPath: string;
  sha256: string;
  version: number;
  deduplicated: boolean;
  specSha256: string | null;
}

export interface ExistingInvoiceDocument {
  kind: "pdf" | "xlsx";
  specSha256: string | null;
  archivedPath: string;
}

export type InvoiceArchiveError =
  | { kind: "no_book_open" }
  | { kind: "io"; message: string }
  | { kind: "render"; message: string }
  | { kind: "invalid_logo" }
  | { kind: "not_implemented" };

export type TrackerReadError =
  | { kind: "missing_file"; path: string }
  | { kind: "non_xlsx"; path: string }
  | { kind: "open_failed"; path: string; message: string }
  | { kind: "read_failed"; path: string; sheetName: string; message: string }
  | { kind: "not_implemented" };
