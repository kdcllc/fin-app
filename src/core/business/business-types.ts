/**
 * Business-invoicing types — mirrors of migration `0019_business_invoicing.sql`, domain
 * types, and the IPC types that cross `invoke` (see `invoice-files.ts` in the Business module folder).
 *
 * Conventions:
 * - Money is integer cents (`*_cents`), rates are integer basis points (`*_bp`, 1% = 100),
 *   quantities are integer thousandths (`quantity_milli`). Never floats.
 * - DB-mirroring and core domain types use snake_case fields (like `entities.ts`);
 *   IPC types use camelCase (the Rust structs use `rename_all = "camelCase"`).
 * - SQLite 0/1 flag columns surface as `boolean`; repositories convert at the row boundary.
 */

import type { RawCell, RawSheet, RawWorkbook } from "../workbook-types";

// ---------------------------------------------------------------- scalar unions

export type InvoiceKind = "invoice" | "credit_note";
export type InvoiceStoredStatus = "draft" | "sent" | "void";
export type InvoiceDisplayStatus = "draft" | "sent" | "partial" | "paid" | "overdue" | "void";
export type LineKind = "hourly" | "item" | "expense";
export type DiscountKind = "none" | "percent" | "amount";
/** The values the `invoices.credit_reason` column may hold (its CHECK). */
export type StoredCreditReason = "credit" | "write_off";
/**
 * Read-side reason: a credit note with an `invoice_donations` row reads as `"donation"` (it is
 * stored as `'credit'`). Never write this type to the database; writes use `StoredCreditReason`.
 */
export type CreditReason = StoredCreditReason | "donation";
/** Who gives a donated invoice: the owner personally, or one of the book's businesses. */
export type DonationGiver = "personal" | "business";
export type InvoiceSource = "app" | "tracker_import" | "manual_backfill";
export type PaymentRecordSource = "match" | "manual" | "tracker_import";
export type InvoiceDocumentKind = "pdf" | "xlsx" | "attachment";
export type EstimateStoredStatus = "draft" | "sent" | "accepted" | "declined";
export type EstimateDisplayStatus = EstimateStoredStatus | "expired";
export type RecurringFrequency = "weekly" | "biweekly" | "monthly";
export type LateFeeKind = "none" | "percent" | "flat";
export type ReminderChannel = "email";
export type EmailTemplateKind = "invoice" | "reminder" | "estimate";
export type EmailPlaceholder =
  "customer" | "number" | "total" | "balance" | "due_date" | "days_overdue" | "business";
export type RevenueGroupBy = "month" | "customer";

// ---------------------------------------------------------------- rows

export type LegalStructure =
  "sole_proprietor" | "single_member_llc" | "multi_member_llc" | "partnership" | "corporation";

export type TaxTreatment = "schedule_c" | "form_1065" | "form_1120s" | "form_1120";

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
  estimate_number_pattern: string;
  estimate_next_seq: number;
  estimate_seq_year: number | null;
  estimate_valid_days: number;
  invoice_email_subject: string | null;
  invoice_email_body: string | null;
  reminder_email_subject: string | null;
  reminder_email_body: string | null;
  estimate_email_subject: string | null;
  estimate_email_body: string | null;
  late_fee_kind: LateFeeKind;
  late_fee_value: number;
  late_fee_after_days: number;
  /** Invoice numbering scope: one counter per business, or one per customer (needs `{CUST}`). */
  seq_scope: "business" | "customer";
  /** Null = not set. */
  legal_structure: LegalStructure | null;
  /** Null = not set. */
  tax_treatment: TaxTreatment | null;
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
  late_fee_override: boolean;
  late_fee_kind: LateFeeKind | null;
  late_fee_value: number | null;
  late_fee_after_days: number | null;
  /** Next per-customer invoice sequence (used when the business `seq_scope` is 'customer'). */
  next_seq: number;
  /** Year of the per-customer counter (yearly reset); null until first used. */
  seq_year: number | null;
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
  recurring_schedule_id: number | null;
  late_fee_for_invoice_id: number | null;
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
  /** When the file went out in a real email (or the parent was already sent before tracking); null when never. */
  emailed_at: string | null;
  created_at: string;
}

export interface Estimate {
  id: number;
  business_id: number;
  customer_id: number;
  number: string | null;
  status: EstimateStoredStatus;
  issue_date: string | null;
  valid_until: string | null;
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
  converted_invoice_id: number | null;
  sent_at: string | null;
  accepted_at: string | null;
  declined_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface EstimateLine {
  id: number;
  estimate_id: number;
  sort_order: number;
  kind: LineKind;
  service_date: string | null;
  description: string;
  quantity_milli: number;
  unit_price_cents: number;
  amount_cents: number;
  taxable: boolean;
}

export interface EstimateCustomField {
  id: number;
  estimate_id: number;
  label: string;
  value: string;
  sort_order: number;
  print_on_invoice: boolean;
}

export interface EstimateDocument {
  id: number;
  estimate_id: number;
  kind: "pdf" | "xlsx";
  archived_path: string;
  sha256: string;
  version: number;
  spec_sha256: string | null;
  /** When the file went out in a real email (or the parent was already sent before tracking); null when never. */
  emailed_at: string | null;
  created_at: string;
}

export interface RecurringSchedule {
  id: number;
  business_id: number;
  customer_id: number;
  source_invoice_id: number;
  frequency: RecurringFrequency;
  next_run_date: string;
  active: boolean;
  last_generated_invoice_id: number | null;
  /** Day of the month a monthly schedule runs on (1-31); month ends clamp without drifting. */
  anchor_day: number | null;
  /** Why the schedule was paused automatically; `null` when running or paused by the owner. */
  paused_reason: RecurringPausedReason | null;
  created_at: string;
}

export type RecurringPausedReason = "source_voided";

export interface TimeEntry {
  id: number;
  business_id: number;
  customer_id: number;
  work_date: string;
  hours_milli: number;
  description: string;
  rate_cents: number | null;
  invoice_id: number | null;
  created_at: string;
}

export interface InvoiceReminder {
  id: number;
  invoice_id: number;
  reminded_at: string;
  channel: ReminderChannel;
  note: string | null;
  created_at: string;
}

export interface Customer1099 {
  customer_id: number;
  year: number;
  reported_cents: number;
  updated_at: string;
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
  estimate_number_pattern?: string;
  estimate_valid_days?: number;
  invoice_email_subject?: string | null;
  invoice_email_body?: string | null;
  reminder_email_subject?: string | null;
  reminder_email_body?: string | null;
  estimate_email_subject?: string | null;
  estimate_email_body?: string | null;
  late_fee_kind?: LateFeeKind;
  late_fee_value?: number;
  late_fee_after_days?: number;
  /** Numbering scope; default "business". */
  seq_scope?: "business" | "customer";
  /** Default null (not set). */
  legal_structure?: LegalStructure | null;
  /** Default null (not set). */
  tax_treatment?: TaxTreatment | null;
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
  late_fee_override?: boolean;
  late_fee_kind?: LateFeeKind | null;
  late_fee_value?: number | null;
  late_fee_after_days?: number | null;
  /** Next per-customer invoice sequence; default 1. */
  next_seq?: number;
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

export interface NewEstimate {
  business_id: number;
  customer_id: number;
  issue_date: string;
  valid_until?: string | null;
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

export type EstimatePatch = Partial<Omit<NewEstimate, "business_id">>;

export interface NewEstimateDocument {
  kind: "pdf" | "xlsx";
  archived_path: string;
  sha256: string;
  version: number;
  spec_sha256: string | null;
}

export interface NewRecurringSchedule {
  source_invoice_id: number;
  frequency: RecurringFrequency;
  next_run_date: string;
}

export interface RecurringSchedulePatch {
  frequency?: RecurringFrequency;
  next_run_date?: string;
  active?: boolean;
  /**
   * Resume only: a new source invoice (same customer, not void). The next draft is copied from
   * it, so the previously generated draft chain is dropped as the base.
   */
  source_invoice_id?: number;
}

export interface NewTimeEntry {
  business_id: number;
  customer_id: number;
  work_date: string;
  hours_milli: number;
  description?: string;
  rate_cents?: number | null;
}

export type TimeEntryPatch = Partial<Omit<NewTimeEntry, "business_id">>;

export interface TimeEntryFilter {
  business_id: number;
  customer_id?: number;
  billed?: boolean;
  from?: string | null;
  to?: string | null;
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
  /** Non-void credit notes on the invoice, donations included (0 on a credit note). */
  credited_cents: number;
  /** The part of `credited_cents` from non-void donation credit notes (0 on a credit note). */
  donated_cents: number;
  balance_cents: number;
  display_status: InvoiceDisplayStatus;
}

export interface InvoiceDetail extends InvoiceWithBalance {
  lines: InvoiceLine[];
  custom_fields: CustomField[];
  payments: InvoicePayment[];
  documents: InvoiceDocument[];
  credit_notes: CreditNoteRow[];
}

/** Donation details of a donation credit note. */
export interface DonationInfo {
  giver: DonationGiver;
  /** The giving business when `giver` is `"business"`, otherwise null. */
  giver_business_id: number | null;
}

/** A credit note on an invoice; `donation` is set when the note records donated services. */
export interface CreditNoteRow extends Invoice {
  donation: DonationInfo | null;
}

/** Input of `donateInvoice`. */
export interface DonateInvoiceInput {
  /** Integer cents, 1 up to the invoice balance. */
  amount_cents: number;
  giver: DonationGiver;
  /** Required for `giver: "business"`; must be null or absent for `"personal"`. */
  giver_business_id?: number | null;
  /** Credit-note line text; defaults to "Donated services". */
  description?: string;
  /** YYYY-MM-DD; defaults to the local today. */
  issue_date?: string;
}

/** An out-of-pocket ledger transaction linked to a donation. */
export interface DonationExpense {
  transaction_id: number;
  date: string;
  payee_name: string | null;
  memo: string | null;
  /** Outflow from the funding account(s), positive integer cents. */
  amount_cents: number;
}

/** One nonprofit customer's in-kind giving for a year. */
export interface InKindGivingRow {
  customer_id: number;
  customer_name: string;
  donation_count: number;
  donated_cents: number;
  /** Hourly-line quantities (thousandths of an hour) of the invoices donated to, each once. */
  hours_milli: number;
  personal_cents: number;
  business_cents: number;
  out_of_pocket_cents: number;
}

/** One donation credit note in the In-kind giving report. */
export interface InKindDonation {
  credit_note_id: number;
  credit_note_number: string | null;
  issue_date: string;
  invoice_id: number;
  invoice_number: string | null;
  customer_id: number;
  customer_name: string;
  giver: DonationGiver;
  giver_business_id: number | null;
  amount_cents: number;
  expense_count: number;
  out_of_pocket_cents: number;
}

/**
 * Donated services of one business for a calendar year, by nonprofit customer. Record only:
 * the value of donated services is not a deductible contribution (IRS Publication 526).
 */
export interface InKindGivingReport {
  business_id: number;
  year: number;
  rows: InKindGivingRow[];
  donations: InKindDonation[];
  totals: Omit<InKindGivingRow, "customer_id" | "customer_name">;
}

export interface DepositCandidate {
  transaction_id: number;
  date: string;
  account_id: number;
  account_name: string;
  payee_name: string | null;
  memo: string | null;
  check_number?: string | null;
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

/**
 * Options for `suggestMatches`; every field is optional and its default is applied by
 * `suggestMatches`: `window_days` 180, `max_combination_size` 8, `max_candidates_per_customer` 12,
 * `fee_tolerance_bp` 300, `allow_cross_customer` true, `max_cross_customer_candidates` 16.
 */
export interface MatchOptions {
  /** Days after an invoice's issue date within which a deposit may pay it (default 180). */
  window_days?: number;
  /** Most invoices one suggested deposit may cover (default 8). */
  max_combination_size?: number;
  /** Open invoices per customer considered for combinations (default 12). */
  max_candidates_per_customer?: number;
  /**
   * Largest shortfall, in basis points of the combined invoice balances, still suggested as a
   * processing-fee shortfall (default 300 = 3%); 0 disables fee-shortfall suggestions.
   */
  fee_tolerance_bp?: number;
  /** Whether combinations may span several customers, as a low-confidence fallback (default true). */
  allow_cross_customer?: boolean;
  /** Open invoices, across all customers, considered for cross-customer combinations (default 16). */
  max_cross_customer_candidates?: number;
}

/** A proposed link of one deposit to one or more invoices; amounts are integer cents. */
export interface MatchSuggestion {
  transaction_id: number;
  allocations: { invoice_id: number; amount_cents: number }[];
  rule: "exact" | "combination" | "fee_shortfall";
  confidence: "high" | "medium" | "low";
  /** Set when the allocations span two or more customers. */
  cross_customer?: true;
  /**
   * The shortfall written off as a "Processing fee" write-off credit note on `invoice_id` when the
   * suggestion is confirmed; that invoice's allocation plus `amount_cents` equals its balance.
   */
  fee_write_off?: { invoice_id: number; amount_cents: number };
}

/** One business's view of a deposit transaction, used to start linking it to invoices. */
export interface DepositContext {
  business_id: number;
  business_name: string;
  /** That business's deposit row for the transaction, ignored or fully spent included. */
  deposit: DepositCandidate;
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

// ---------------------------------------------------------------- extras domain

export interface EstimateFilter {
  business_id: number;
  customer_id?: number;
  statuses?: EstimateDisplayStatus[];
  year?: number | null;
  text?: string;
}

export interface EstimateWithStatus extends Estimate {
  customer_name: string;
  display_status: EstimateDisplayStatus;
}

export interface EstimateDetail extends EstimateWithStatus {
  lines: EstimateLine[];
  custom_fields: EstimateCustomField[];
  documents: EstimateDocument[];
}

export interface ConvertEstimateResult {
  estimate: EstimateDetail;
  invoice: InvoiceDetail;
}

export interface RecurringScheduleWithNames extends RecurringSchedule {
  customer_name: string;
  source_invoice_number: string | null;
}

export interface RecurringRunResult {
  created: { schedule_id: number; invoice_id: number; period_start: string | null }[];
  skipped: { schedule_id: number; reason: string }[];
}

export interface TimeEntryWithNames extends TimeEntry {
  customer_name: string;
  invoice_number: string | null;
  invoice_status: InvoiceStoredStatus | null;
}

export interface BillTimeResult {
  invoice: InvoiceDetail;
  billed_entry_ids: number[];
}

export interface LateFeeRule {
  kind: LateFeeKind;
  value: number;
  after_days: number;
  source: "business" | "customer";
}

export interface LateFeeSuggestion {
  invoice_id: number;
  invoice_number: string | null;
  customer_id: number;
  customer_name: string;
  due_date: string;
  days_overdue: number;
  balance_cents: number;
  fee_cents: number;
  rule: LateFeeRule;
}

export interface MailtoInput {
  to: string[];
  cc?: string[];
  subject: string;
  body: string;
}

export interface EmailTemplate {
  subject: string;
  body: string;
}

export type EmailPlaceholderValues = Partial<Record<EmailPlaceholder, string>>;

export interface EmailDraft {
  to: string[];
  cc: string[];
  subject: string;
  body: string;
  mailto: string;
}

export interface CustomerReminderEmail extends EmailDraft {
  invoice_ids: number[];
}

export interface RevenueRow {
  key: string;
  label: string;
  invoiced_cents: number;
  credited_cents: number;
  net_invoiced_cents: number;
  collected_cents: number;
}

export interface RevenueReport {
  business_id: number;
  year: number;
  group_by: RevenueGroupBy;
  rows: RevenueRow[];
  totals: {
    invoiced_cents: number;
    credited_cents: number;
    net_invoiced_cents: number;
    collected_cents: number;
  };
}

export interface Reconcile1099Row {
  customer_id: number;
  customer_name: string;
  reported_cents: number | null;
  collected_cents: number;
  difference_cents: number | null;
}

export interface Reconcile1099Report {
  business_id: number;
  year: number;
  rows: Reconcile1099Row[];
  totals: { reported_cents: number; collected_cents: number; difference_cents: number };
}

export interface YearEndIncomeSummary {
  business_id: number;
  year: number;
  rows: {
    customer_id: number;
    customer_name: string;
    collected_cents: number;
    payment_count: number;
  }[];
  total_cents: number;
}

export interface TrackerExportRow {
  invoice_date: string | null;
  amount_cents: number;
  number: string | null;
  paid_date: string | null;
  deposit_cents: number | null;
}

export interface TrackerExport {
  business_id: number;
  year: number;
  rows: TrackerExportRow[];
  total_invoiced_cents: number;
  total_deposited_cents: number;
  unpaid_cents: number;
}

/** 0-based, like `TrackerCell`. */
export interface InvoiceXlsxCellRef {
  row: number;
  col: number;
}

export interface InvoiceXlsxCellMap {
  business_name: InvoiceXlsxCellRef;
  issue_date: InvoiceXlsxCellRef;
  number: InvoiceXlsxCellRef;
  customer_external_id: InvoiceXlsxCellRef;
  bill_to_email: InvoiceXlsxCellRef;
  bill_to_company: InvoiceXlsxCellRef;
  bill_to_address: InvoiceXlsxCellRef[];
  bill_to_phone: InvoiceXlsxCellRef;
  period_start: InvoiceXlsxCellRef;
  period_end: InvoiceXlsxCellRef;
  rate: InvoiceXlsxCellRef;
  total: InvoiceXlsxCellRef;
  line_header_row: number;
  line_first_row: number;
  line_columns: { date: number; description: number; hours: number; amount: number };
}

export interface InvoiceXlsxLinePlan {
  row: number;
  service_date: string | null;
  description: string;
  quantity_milli: number | null;
  unit_price_cents: number | null;
  amount_cents: number | null;
  status: "ok" | "unparsed";
}

export interface InvoiceXlsxUnparsedCell {
  sheet: string;
  row: number;
  col: number;
  text: string;
  reason: string;
}

export interface InvoiceXlsxFilePlan {
  source_path: string;
  file_sha256: string;
  sheet: string;
  status: "new" | "duplicate" | "needs_customer" | "unparsed";
  number: string | null;
  issue_date: string | null;
  period_start: string | null;
  period_end: string | null;
  hourly_rate_cents: number | null;
  customer_external_id: string | null;
  bill_to: {
    email: string | null;
    company: string | null;
    address_lines: string[];
    phone: string | null;
  };
  customer_id: number | null;
  customer_match: "given" | "external_id" | "name" | "none";
  lines: InvoiceXlsxLinePlan[];
  total_cents: number | null;
  lines_total_cents: number;
  total_mismatch: boolean;
  fields: { label: string; row: number; col: number; text: string }[];
  unparsed_cells: InvoiceXlsxUnparsedCell[];
  warnings: string[];
}

export interface InvoiceXlsxCommitResult {
  created: { invoice_id: number; number: string; source_path: string }[];
  skipped: {
    source_path: string;
    number: string | null;
    reason: "duplicate_number" | "no_customer" | "unparsed";
    /** Present when the plan was skipped because of an error raised while writing it. */
    message?: string;
  }[];
  next_seq: number;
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

export type TrackerCell = RawCell;
export type TrackerSheet = RawSheet;
export type TrackerWorkbook = RawWorkbook;

export interface InvoiceRenderSpec {
  title: "Invoice" | "Credit Note" | "Estimate";
  /** Outlined status stamp; absent or null = no stamp. */
  status?: "draft" | "paid" | "void" | null;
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
    /** True only for an inserted date-only day row (nothing stored). */
    blank: boolean;
  }[];
  /** Sum of every real line's quantity thousandths. */
  totalQuantityMilli: number;
  customFields: { label: string; value: string }[];
  subtotalCents: number;
  discountCents: number;
  discountLabel: string | null;
  taxRateBp: number;
  taxCents: number;
  totalCents: number;
  paidCents: number;
  /** Donated services credited to the invoice; present only when > 0 (invoices only). */
  donatedCents?: number;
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

export interface StatementInvoiceRow {
  number: string | null;
  issueDate: string | null;
  dueDate: string | null;
  totalCents: number;
  paidCents: number;
  creditedCents: number;
  balanceCents: number;
  daysOverdue: number;
}

export interface StatementAgingBucket {
  label: string;
  amountCents: number;
}

export interface StatementPaymentRow {
  paidDate: string;
  invoiceNumber: string | null;
  amountCents: number;
}

export interface StatementRenderSpec {
  currency: string;
  asOf: string;
  business: InvoiceRenderSpec["business"];
  customer: InvoiceRenderSpec["customer"];
  openInvoices: StatementInvoiceRow[];
  aging: StatementAgingBucket[];
  recentPayments: StatementPaymentRow[];
  paymentsSince: string;
  totalDueCents: number;
  paymentInstructions: string | null;
  remitTo: string | null;
}
