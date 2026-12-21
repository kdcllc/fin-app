/**
 * AI bill-payment action contract. Types only, no SQL. Money is integer cents, dates ISO
 * `YYYY-MM-DD`, periods `YYYY-MM`. `bills_prepare_record_payment` resolves and validates
 * everything into a `PreparedBillAction`; nothing is written until the user confirms the card and
 * `executeBillAction` runs it.
 */

export type BillActionKind = "record_bill_payment";

export type BillActionPayee = { id: number } | { newName: string };

export type BillActionPayment =
  /** Link a ledger transaction that is already in the book. */
  | { existingTransactionId: number }
  /** Create a payment (posts a ledger transaction) from the funding account. */
  | { create: { accountId: number; categoryId: number | null; memo: string | null } };

export interface BillAction {
  kind: "record_bill_payment";
  payee: BillActionPayee;
  /** Bill month, `YYYY-MM`; the bill is created when the payee has none for it. */
  period: string;
  /**
   * The bill chosen when the card was prepared (a month can hold several); null = the month's
   * only bill, or a new one. Re-chosen by `chooseBillForDocument` when it is gone.
   */
  billId?: number | null;
  /** Filled only where the bill has no value yet. */
  amountDueCents: number | null;
  dueDate: string | null;
  amountCents: number;
  paidDate: string;
  payment: BillActionPayment;
}

/** Card content; `value` strings are pre-formatted. */
export interface BillActionSummary {
  title: string;
  lines: { label: string; value: string }[];
  warnings: string[];
}

export interface PreparedBillAction {
  action: BillAction;
  summary: BillActionSummary;
}

export type BillActionOutcome =
  | {
      ok: true;
      message: string;
      billId: number;
      transactionId: number;
      createdTransaction: boolean;
    }
  | { ok: false; message: string };
