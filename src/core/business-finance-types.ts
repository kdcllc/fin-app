/** Frozen contract for business attribution and tax reporting (goal business-tax-and-settings). */

export type AccountingBasis = "cash" | "accrual";

export interface AttributedSplitRow {
  transaction_id: number;
  split_id: number;
  /** YYYY-MM-DD */
  date: string;
  payee_id: number | null;
  payee_name: string | null;
  memo: string | null;
  check_number: string | null;
  account_id: number;
  account_type: "INCOME" | "EXPENSE";
  is_uncategorized: boolean;
  /** Debit-positive integer cents. */
  amount_cents: number;
  linked_invoice_cents: number;
  source: "override" | "account";
}

export interface TransactionBusinessInfo {
  transaction_id: number;
  /** undefined = no override (automatic); null = marked not business; number = chosen business. */
  override: number | null | undefined;
  /** Business by account only, ignoring the override. */
  account_business_id: number | null;
  effective_business_id: number | null;
}

export interface InvoiceMonthRow {
  month: string;
  total_cents: number;
  tax_cents: number;
}

export interface BusinessTaxLineMapping {
  account_id: number;
  line_key: string;
}

export interface BusinessFinanceRepo {
  listBusinessAccounts(businessId: number): Promise<number[]>;
  listAllBusinessAccounts(): Promise<{ account_id: number; business_id: number }[]>;
  setBusinessAccounts(businessId: number, accountIds: number[]): Promise<void>;
  getTransactionBusiness(transactionId: number): Promise<TransactionBusinessInfo | null>;
  /** undefined removes the override. */
  setTransactionOverride(
    transactionId: number,
    businessId: number | null | undefined,
  ): Promise<void>;
  listAttributedSplits(businessId: number, year: number): Promise<AttributedSplitRow[]>;
  /** Years with attributed splits, payments or issued invoices, newest first. */
  listActivityYears(businessId: number): Promise<number[]>;
  /** Invoice payments by paid month; tax_cents = the payment's share of the invoice tax. */
  listCollectedByMonth(businessId: number, year: number): Promise<InvoiceMonthRow[]>;
  /** Sent invoices minus sent credit notes by issue month. */
  listInvoicedByMonth(businessId: number, year: number): Promise<InvoiceMonthRow[]>;
  /** Payments in the year with no linked deposit transaction. */
  countUnlinkedPayments(
    businessId: number,
    year: number,
  ): Promise<{ count: number; total_cents: number }>;
  listTaxLineMappings(businessId: number): Promise<BusinessTaxLineMapping[]>;
  setTaxLineMapping(businessId: number, accountId: number, lineKey: string | null): Promise<void>;
}
