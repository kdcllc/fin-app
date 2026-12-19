/**
 * AI receipt action contract. Types only, no SQL. Money is integer cents, dates ISO
 * `YYYY-MM-DD`. `receipts_prepare_record` resolves a receipt into category splits and either an
 * existing ledger transaction to re-split or a new one to create; nothing is written until the
 * user confirms the card and `executeReceiptAction` runs it.
 */
import type { BillActionPayee } from "./bill-action-types";

export interface ReceiptActionSplit {
  /** Expense category (ledger account id); null = Uncategorized. */
  categoryId: number | null;
  amountCents: number;
  memo: string | null;
}

export type ReceiptActionTarget =
  /** Re-split this transaction; its funding side must still total `totalCents`. */
  | { existingTransactionId: number }
  /** Create a transaction paid from this funding account. */
  | { create: { accountId: number } };

export interface ReceiptAction {
  kind: "record_receipt";
  payee: BillActionPayee;
  date: string;
  totalCents: number;
  memo: string | null;
  /** Positive amounts adding up to `totalCents`. */
  splits: ReceiptActionSplit[];
  target: ReceiptActionTarget;
  /** A Receipts-page receipt to link to the transaction; null when none. Absent on older cards. */
  receiptId?: number | null;
}

export interface PreparedReceiptAction {
  action: ReceiptAction;
  summary: { title: string; lines: { label: string; value: string }[]; warnings: string[] };
}

export type ReceiptActionOutcome =
  | {
      ok: true;
      message: string;
      transactionId: number;
      /** The paying (funding) account, for opening its register. */
      accountId: number;
      createdTransaction: boolean;
    }
  | { ok: false; message: string };
