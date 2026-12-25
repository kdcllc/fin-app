/**
 * AI business-action contract (design-brief D5). Types only, no SQL. Money is integer
 * cents, quantities and hours are integer thousandths ("milli"), dates are ISO
 * `YYYY-MM-DD`. A `prepare_*` agent tool validates and resolves everything, returns a
 * `PreparedBusinessAction`, and nothing is written until the user confirms the card and
 * `executeBusinessAction` runs the `BusinessAction`.
 */
import type { DiscountKind, DonationGiver, RecurringFrequency } from "./business-types";

/** The 19 action kinds the assistant can prepare. */
export type BusinessActionKind =
  | "donate_invoice"
  | "create_customer"
  | "update_customer"
  | "create_invoice"
  | "update_invoice_draft"
  | "issue_invoice"
  | "mark_invoice_sent"
  | "record_invoice_payment"
  | "void_invoice"
  | "delete_invoice"
  | "create_credit_note"
  | "write_off_invoice"
  | "create_estimate"
  | "convert_estimate"
  | "log_time"
  | "bill_unbilled_time"
  | "create_recurring_schedule"
  | "delete_recurring_schedule"
  | "log_reminder";

/** One resolved invoice/estimate line: hourly (`quantity_milli` = hours) or item. */
export interface BusinessActionLine {
  kind: "hourly" | "item" | "expense";
  description: string;
  quantity_milli: number;
  unit_price_cents: number;
  service_date?: string | null;
  /** Absent = the core default for new lines (taxable). Credit notes ignore it. */
  taxable?: boolean;
}

export type BusinessAction =
  | {
      kind: "create_customer";
      businessId: number;
      name: string;
      company?: string | null;
      billing_emails?: string | null;
      address?: string | null;
      default_rate_cents?: number | null;
      payment_terms_days?: number | null;
      external_id?: string | null;
    }
  | {
      kind: "update_customer";
      businessId: number;
      customerId: number;
      patch: {
        name?: string;
        company?: string | null;
        billing_emails?: string | null;
        address?: string | null;
        default_rate_cents?: number | null;
        payment_terms_days?: number | null;
        external_id?: string | null;
      };
    }
  | {
      kind: "create_invoice";
      businessId: number;
      customerId: number;
      period_start?: string | null;
      period_end?: string | null;
      lines: BusinessActionLine[];
      /** Bill the customer's unbilled time entries in the period instead of / besides `lines`. */
      fromUnbilledTime?: boolean;
      notes?: string | null;
      /** Issue right after creating (default false). */
      issue?: boolean;
    }
  | {
      kind: "update_invoice_draft";
      businessId: number;
      invoiceId: number;
      lines: BusinessActionLine[];
      notes?: string | null;
      period_start?: string | null;
      period_end?: string | null;
    }
  | { kind: "issue_invoice"; businessId: number; invoiceId: number; numberOverride?: string | null }
  | { kind: "mark_invoice_sent"; businessId: number; invoiceId: number }
  | {
      kind: "record_invoice_payment";
      businessId: number;
      invoiceId: number;
      amount_cents: number;
      paid_date: string;
      note?: string | null;
    }
  | { kind: "void_invoice"; businessId: number; invoiceId: number; reason: string }
  | { kind: "delete_invoice"; businessId: number; invoiceId: number }
  | {
      kind: "create_credit_note";
      businessId: number;
      invoiceId: number;
      lines?: BusinessActionLine[];
      reason?: string | null;
    }
  | { kind: "write_off_invoice"; businessId: number; invoiceId: number; reason?: string | null }
  | {
      kind: "create_estimate";
      businessId: number;
      customerId: number;
      lines: BusinessActionLine[];
      valid_until?: string | null;
      discount_kind?: DiscountKind;
      discount_value?: number;
      notes?: string | null;
    }
  | { kind: "convert_estimate"; businessId: number; estimateId: number }
  | {
      kind: "log_time";
      businessId: number;
      customerId: number;
      work_date: string;
      hours_milli: number;
      description?: string;
      rate_cents?: number | null;
    }
  | {
      kind: "bill_unbilled_time";
      businessId: number;
      customerId: number;
      from?: string | null;
      to?: string | null;
    }
  | {
      kind: "create_recurring_schedule";
      businessId: number;
      sourceInvoiceId: number;
      frequency: RecurringFrequency;
      next_run_date: string;
    }
  | { kind: "delete_recurring_schedule"; businessId: number; scheduleId: number }
  | { kind: "log_reminder"; businessId: number; invoiceId: number; note?: string | null }
  | {
      kind: "donate_invoice";
      businessId: number;
      invoiceId: number;
      amount_cents: number;
      giver: DonationGiver;
      /** The giving business for `giver: "business"`; null for a personal donation. */
      giverBusinessId: number | null;
      description?: string | null;
      /** Out-of-pocket ledger transactions to link to the donation. */
      expenseTransactionIds: number[];
    };

/** Human-readable card content; `value` strings are pre-formatted (Money `display`). */
export interface BusinessActionSummary {
  title: string;
  lines: { label: string; value: string }[];
  warnings: string[];
}

export interface PreparedBusinessAction {
  action: BusinessAction;
  summary: BusinessActionSummary;
}

export type BusinessActionOutcome =
  | {
      ok: true;
      message: string;
      invoiceId?: number;
      customerId?: number;
      estimateId?: number;
      /** Archived files of a deleted invoice; the card calls `deleteInvoiceFiles` for them. */
      deletedDocumentPaths?: string[];
    }
  | { ok: false; message: string };
