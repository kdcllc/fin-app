/** Agent tool contracts. Types only; money is integer cents. */
import type { Repositories } from "./index";
import type { LlmToolSpec, ReadonlySqlResult } from "./llm-types";

export interface Money {
  cents: number;
  display: string;
  currency: "USD";
}

export interface Provenance {
  transactionIds: number[];
  splitIds: number[];
  provenanceTruncated: boolean;
  query: Record<string, unknown>;
}

export type ToolResult<T = unknown> =
  | {
      ok: true;
      data: T;
      truncated: boolean;
      nextCursor: string | null;
      provenance: Provenance;
    }
  | { ok: false; error: { code: string; message: string } };

export type DatePreset =
  "tax_year" | "last_year" | "this_year" | "ytd" | "last_month" | "this_month";

export interface DateRangeArg {
  from?: string;
  to?: string;
  preset?: DatePreset;
  year?: number;
}

export interface ReadonlySqlPort {
  query(sql: string, maxRows: number): Promise<ReadonlySqlResult>;
}

export interface AgentToolContext {
  repos: Repositories;
  today: string;
  sqlTool: ReadonlySqlPort | null;
  /** Conversation the turn belongs to (absent = null); proposal tools stamp it on staged sets. */
  conversationId?: number | null;
}

export interface AgentTool {
  spec: LlmToolSpec;
  run(args: unknown, ctx: AgentToolContext): Promise<ToolResult>;
}

export type SplitAccountType = "ASSET" | "LIABILITY" | "INCOME" | "EXPENSE" | "EQUITY";

export interface SplitFilter {
  from?: string;
  to?: string;
  accountIds?: number[];
  includeSubaccounts?: boolean;
  accountTypes?: SplitAccountType[];
  payeeIds?: number[];
  taxLineIds?: number[];
  reconcileStates?: ("n" | "c" | "y")[];
  textQuery?: string;
}

export type SplitGroupBy = "account" | "payee" | "month" | "tax_line" | "none";

export interface SplitAggregateRow {
  key: string;
  label: string;
  totalCents: number;
  count: number;
  transactionIds: number[];
  splitIds: number[];
}

export interface SplitDetailRow {
  splitId: number;
  transactionId: number;
  date: string;
  payeeId: number | null;
  payeeName: string | null;
  memo: string | null;
  checkNumber: string | null;
  accountId: number;
  accountPath: string;
  accountType: SplitAccountType;
  amountCents: number;
  reconcileState: "n" | "c" | "y";
}

export interface AccountNode {
  id: number;
  name: string;
  path: string;
  type: SplitAccountType;
  parentId: number | null;
  placeholder: boolean;
  archived: boolean;
  taxLineId: number | null;
  effectiveTaxLineId: number | null;
}
