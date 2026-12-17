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
  source: "override" | "category" | "account";
}

export interface TransactionBusinessInfo {
  transaction_id: number;
  /** undefined = no override (automatic); null = marked not business; number = chosen business. */
  override: number | null | undefined;
  /** Business by account only, ignoring the override. */
  account_business_id: number | null;
  effective_business_id: number | null;
  /** Splits the category rule would decide (expense splits under a rule), in split order, whatever the override. */
  category_lines: {
    split_id: number;
    account_id: number;
    account_name: string;
    business_id: number | null;
  }[];
}

/** "auto" = no rule, "never" = not a business, number = always that business. */
export type CategoryBusinessChoice = "auto" | "never" | number;

export interface CategoryBusinessRow {
  account_id: number;
  parent_id: number | null;
  name: string;
  path: string;
  depth: number;
  archived: boolean;
  /** The account's own rule. */
  choice: CategoryBusinessChoice;
  /** The nearest rule (own or an ancestor's), else "auto". */
  effective: CategoryBusinessChoice;
  /** The ancestor that supplied `effective`, else null. */
  inherited_from: number | null;
  /** Name has the word "business" and nothing above is suggested or has a rule. */
  suggested: boolean;
}

export interface CategoryRuleRow {
  account_id: number;
  /** null = never a business. */
  business_id: number | null;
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
  listCategoryRules(): Promise<CategoryRuleRow[]>;
  /** business_id undefined removes the rule; null = never; number = always that business. One batch. */
  setCategoryRules(
    changes: readonly { account_id: number; business_id: number | null | undefined }[],
  ): Promise<void>;
  /** True when a category rule points to this business. */
  hasCategoryRules(businessId: number): Promise<boolean>;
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
