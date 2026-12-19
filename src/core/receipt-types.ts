/**
 * Receipt library types (type-only module). Money is integer cents; dates ISO `YYYY-MM-DD`;
 * `archived_path` is relative to the book folder with forward slashes.
 */

export interface Receipt {
  id: number;
  /** The business the expense belongs to; null = personal. */
  business_id: number | null;
  payee_id: number | null;
  /** Merchant text as read or typed (the payee name is preferred when a payee is set). */
  merchant: string | null;
  receipt_date: string | null;
  total_cents: number | null;
  /** The ledger transaction this receipt documents; null = not linked yet. */
  transaction_id: number | null;
  archived_path: string;
  sha256: string;
  original_name: string;
  /** Text read from the file (PDF text or OCR); empty when nothing could be read. */
  text: string;
  page_count: number | null;
  pages_unread: number;
  notes: string | null;
  created_at: string;
}

/** A receipt with display names (list and detail). */
export interface ReceiptRow extends Receipt {
  payee_name: string | null;
  business_name: string | null;
  /** Linked transaction summary, when linked. */
  transaction_date: string | null;
}

export interface NewReceipt {
  business_id: number | null;
  payee_id?: number | null;
  merchant?: string | null;
  receipt_date?: string | null;
  total_cents?: number | null;
  transaction_id?: number | null;
  archived_path: string;
  sha256: string;
  original_name: string;
  text?: string;
  page_count?: number | null;
  pages_unread?: number;
  notes?: string | null;
}

export type ReceiptPatch = Partial<
  Pick<Receipt, "business_id" | "payee_id" | "merchant" | "receipt_date" | "total_cents" | "notes">
>;

export interface ReceiptFilter {
  /** Omit for every receipt; null for personal receipts only. */
  businessId?: number | null;
  /** Calendar year of the receipt date (receipts without a date are listed in every year). */
  year?: number;
  /** Case-insensitive text found in the merchant, payee, notes, file name or receipt text. */
  search?: string;
  /** Only linked (true) or unlinked (false) receipts. */
  linked?: boolean;
}

/** Fields read from receipt text; any may be null when not found. */
export interface ExtractedReceiptFields {
  merchant: string | null;
  date: string | null;
  totalCents: number | null;
}

/** A transaction that may be the one a receipt documents. */
export interface ReceiptTxnCandidate {
  transaction_id: number;
  date: string;
  payee_name: string | null;
  memo: string | null;
  amount_cents: number;
  /** Days between the receipt date and the transaction date. */
  day_gap: number;
}

/** A business expense transaction with no receipt linked. */
export interface MissingReceiptRow {
  transaction_id: number;
  date: string;
  payee_label: string;
  category_label: string;
  memo: string | null;
  /** The transaction's business expense total (all its business expense splits). */
  amount_cents: number;
}
