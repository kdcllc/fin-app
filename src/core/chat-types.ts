/** Persisted chat and tax-line contracts. Ids/counts are numbers; money is integer cents. */

export interface ChatConversation {
  id: number;
  title: string;
  model: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ChatMessageRecord {
  id: number;
  conversationId: number;
  seq: number;
  role: "user" | "assistant";
  content: string;
  figureCheckOk: boolean | null;
  createdAt: string;
}

/** `figureCheckOk` defaults to null when omitted. */
export interface NewChatMessage {
  conversationId: number;
  role: "user" | "assistant";
  content: string;
  figureCheckOk?: boolean | null;
}

export interface ChatToolCallRecord {
  id: number;
  messageId: number;
  seq: number;
  toolName: string;
  argsJson: string;
  resultJson: string;
  ok: boolean;
  transactionIds: number[];
  createdAt: string;
  /** AI business-action state (design-brief D5); null for ordinary tool calls. */
  actionStatus: "pending" | "confirmed" | "cancelled" | "failed" | null;
  actionResultJson: string | null;
  actionUpdatedAt: string | null;
}

export interface NewChatToolCall {
  messageId: number;
  toolName: string;
  args: unknown;
  result: unknown;
  ok: boolean;
  transactionIds: number[];
  /** Initial action state; default null (not an action). */
  actionStatus?: "pending" | null;
}

export type TaxLineKind = "deduction" | "income" | "business_expense" | "business_income" | "info";

export interface TaxLine {
  id: number;
  code: string;
  form: string;
  line: string | null;
  label: string;
  txfCode: string | null;
  kind: TaxLineKind;
  sortOrder: number;
  archived: boolean;
}

export interface AccountTaxLineMapping {
  accountId: number;
  taxLineId: number;
}
