/**
 * Chat ledger action contract (create an account, add a transaction). Types only, no SQL.
 * Money is integer cents, dates ISO `YYYY-MM-DD`. The prepare tools resolve and validate
 * everything into a `LedgerAction`; nothing is written until the user confirms the card and
 * `executeLedgerAction` runs it.
 */
import type { AccountSubtype, AccountType } from "./entities";

export interface CreateAccountAction {
  kind: "create_account";
  name: string;
  parentId: number;
  /** The parent's full path, as shown on the card. */
  parentPath: string;
  type: AccountType;
  subtype: AccountSubtype | null;
  openingCents: number | null;
  date: string;
}

export interface AddTransactionAction {
  kind: "add_transaction";
  txKind: "payment" | "deposit" | "transfer";
  date: string;
  amountCents: number;
  payee: { id: number } | { newName: string } | null;
  /** Funding account (payment/deposit) or the account money leaves (transfer). */
  accountId: number;
  /** Transfer destination. */
  toAccountId: number | null;
  /** Expense category (payment) or income account (deposit); null = none. */
  categoryId: number | null;
  memo: string | null;
}

/**
 * The one place that says which account subtypes fit which kind of account (Assets hold
 * bank/cash/savings, Liabilities hold credit cards and loans). Other kinds take no subtype.
 */
export const ALLOWED_SUBTYPES: Partial<Record<AccountType, readonly AccountSubtype[]>> = {
  ASSET: ["bank", "cash", "savings"],
  LIABILITY: ["credit_card", "loan"],
};

export type LedgerAction = CreateAccountAction | AddTransactionAction;

/** Card content; `value` strings are pre-formatted. */
export interface LedgerActionSummary {
  title: string;
  lines: { label: string; value: string }[];
  warnings: string[];
}

export type LedgerActionOutcome =
  | { ok: true; message: string; accountId?: number; transactionId?: number }
  | { ok: false; message: string };
