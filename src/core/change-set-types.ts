/** Types for reviewable change sets (staged proposals). Pure types and error classes. */

export type ChangeItemKind =
  | "recategorize_split"
  | "edit_transaction_memo"
  | "edit_split_memo"
  | "set_payee"
  | "assign_tax_line"
  | "reconcile_mark";

/** The transaction's split count and the split's amount at staging; an item never changes them. */
export interface SplitGuard {
  split_count: number;
  amount_cents: number;
}

export interface RecategorizeSplitPayload {
  account_id: number;
  guard: SplitGuard;
}
export interface EditTransactionMemoPayload {
  memo: string | null;
  /** The book's memo saved when the set was committed; absent means no saved memo. */
  restore_memo?: string | null;
}
export interface EditSplitMemoPayload {
  memo: string | null;
  guard: SplitGuard;
}
/** `after` may carry `payee_id: null` plus `payee_name` for a new payee. */
export interface SetPayeePayload {
  payee_id: number | null;
  payee_name: string | null;
}
export interface AssignTaxLinePayload {
  tax_line_id: number | null;
}
export interface ReconcileMarkPayload {
  reconcile_state: "n" | "c";
  guard: SplitGuard;
}

export interface ChangePayloadByKind {
  recategorize_split: RecategorizeSplitPayload;
  edit_transaction_memo: EditTransactionMemoPayload;
  edit_split_memo: EditSplitMemoPayload;
  set_payee: SetPayeePayload;
  assign_tax_line: AssignTaxLinePayload;
  reconcile_mark: ReconcileMarkPayload;
}

export type ChangePayload = ChangePayloadByKind[ChangeItemKind];
export type ChangeDecision = "pending" | "accepted" | "rejected";
export type ChangeSetStatus = "staged" | "committed" | "rejected" | "undone";

export interface ChangeItem {
  id: number;
  change_set_id: number;
  seq: number;
  kind: ChangeItemKind;
  transaction_id: number | null;
  /** 0-based position among the transaction's splits by split id ascending; null for transaction-level kinds. */
  split_index: number | null;
  account_id: number | null;
  before: ChangePayload;
  after: ChangePayload;
  decision: ChangeDecision;
  applied: boolean;
  note: string | null;
}

export interface ChangeSet {
  id: number;
  conversation_id: number | null;
  title: string;
  origin: "agent" | "user";
  status: ChangeSetStatus;
  created_at: string;
  committed_at: string | null;
  undone_at: string | null;
  items: ChangeItem[];
}

/** No id / change_set_id / seq / decision / applied: the repository assigns seq 1..n from array order. */
export interface NewChangeItem {
  kind: ChangeItemKind;
  transaction_id: number | null;
  split_index: number | null;
  account_id: number | null;
  before: ChangePayload;
  after: ChangePayload;
  note?: string | null;
}

/** Thrown when items changed since staging; lists the stale item ids. */
export class StaleChangeError extends Error {
  readonly itemIds: number[];
  constructor(itemIds: number[], message?: string) {
    super(message ?? `These proposed changes are out of date: item ${itemIds.join(", ")}.`);
    this.name = "StaleChangeError";
    this.itemIds = itemIds;
  }
}

/** Thrown for an illegal change-set status transition. */
export class ChangeSetStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChangeSetStateError";
  }
}

/** Thrown when a proposed change fails validation at staging. */
export class ProposalValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProposalValidationError";
  }
}
