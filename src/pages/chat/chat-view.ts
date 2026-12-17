/** Types and pure helpers shared by the Ask page and its parts. No database access. */
import { assistantForTool } from "../../modules/registry";
import type { AppModule } from "../../modules/types";
import {
  attachedLine,
  isNoAnswerText,
  toolResultMessage,
  type AskAttachment,
  type ChatMessageRecord,
  type LlmMessage,
  type Repositories,
  type ToolResult,
} from "../../core";
import type { AiSettings } from "../../ai-settings";
import { HELP_TOOL_NAME, helpTopicsFromToolResult, type HelpTopicId } from "../../help";
import type { KeyboardEvent } from "react";

export type ActionStatus = "pending" | "confirmed" | "cancelled" | "failed";

export interface ToolCallView {
  /** Persisted tool-call id; null for live (not yet stored) and unsaved calls. */
  id: number | null;
  actionStatus: ActionStatus | null;
  actionResultJson: string | null;
  name: string;
  args: unknown;
  ok: boolean;
  resultJson: string;
  transactionIds: number[];
}

/** What this session knows about how an answer was made; not stored with the chat. */
export interface AnswerNotes {
  interpretation: string | null;
  partial: boolean;
  /** Names of attached files that were cut to fit. */
  truncated: string[];
  hasImages: boolean;
}

export interface MessageView {
  key: string;
  role: "user" | "assistant";
  content: string;
  /** Persisted record id (assistant messages loaded from or reloaded after persistence). */
  recordId: number | null;
  figureCheckOk: boolean | null;
  unmatched: string[];
  toolCalls: ToolCallView[];
  notes?: AnswerNotes;
}

export type Readiness =
  | { kind: "loading" }
  | { kind: "needs-setup" }
  | {
      kind: "ready";
      settings: AiSettings;
      model: string;
      capabilities: string[];
      /** The optional clarify step; null = off. Capabilities are unknown when not installed. */
      clarify: { model: string; capabilities: string[] | undefined } | null;
    };

/** One question on its way to the Ask model. */
export interface Question {
  text: string;
  attachments: AskAttachment[];
  interpretation: string | null;
  conversationId: number | null;
  /** True when the chat already holds the user message (only after a first try). */
  stored: boolean;
}

export interface PendingTurn {
  clarifying: boolean;
  interpretation: string | null;
  text: string;
  progress: string[];
  /** Successful prepare calls seen so far (cards stay disabled until the turn is stored). */
  actions: ToolCallView[];
}

export function errorText(e: unknown, fallback: string): string {
  if (e instanceof Error && e.message !== "") return e.message;
  if (typeof e === "object" && e !== null) {
    const m = (e as { message?: unknown }).message;
    if (typeof m === "string" && m !== "") return m;
  }
  if (typeof e === "string" && e !== "") return e;
  return fallback;
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The arguments to show: the resolved query from provenance when present, else the raw args. */
export function resolvedArguments(call: ToolCallView): Record<string, unknown> {
  const result = parseJson(call.resultJson);
  if (isRecord(result) && isRecord(result.provenance) && isRecord(result.provenance.query)) {
    const query = result.provenance.query;
    if (Object.keys(query).length > 0) return query;
  }
  return isRecord(call.args) ? call.args : {};
}

export function formatArgValue(v: unknown): string {
  return typeof v === "string" ? v : (JSON.stringify(v) ?? "");
}

export function toolCallFromRecord(r: {
  id: number;
  actionStatus: ActionStatus | null;
  actionResultJson: string | null;
  toolName: string;
  argsJson: string;
  resultJson: string;
  ok: boolean;
  transactionIds: number[];
}): ToolCallView {
  return {
    id: r.id,
    actionStatus: r.actionStatus,
    actionResultJson: r.actionResultJson,
    name: r.toolName,
    args: parseJson(r.argsJson),
    ok: r.ok,
    resultJson: r.resultJson,
    transactionIds: r.transactionIds,
  };
}

export function toolCallFromResult(name: string, args: unknown, result: ToolResult): ToolCallView {
  return {
    id: null,
    actionStatus: null,
    actionResultJson: null,
    name,
    args,
    ok: result.ok,
    resultJson: JSON.stringify(result) ?? "null",
    transactionIds: result.ok ? result.provenance.transactionIds : [],
  };
}

/** One line of plain text: model text may hold newlines and control characters. */
export function oneLine(text: string): string {
  return text.replace(/[\p{Cc}\s]+/gu, " ").trim();
}

/** The user message as the chat stores it: the question plus the attached file names. */
export function userContent(text: string, attachments: readonly AskAttachment[]): string {
  return attachments.length === 0 ? text : `${text}\n${attachedLine(attachments)}`;
}

/** The messages before the last question. */
export function beforeLastQuestion(messages: MessageView[]): MessageView[] {
  const i = messages.map((m) => m.role).lastIndexOf("user");
  return i < 0 ? messages : messages.slice(0, i);
}

/** An open card's question followed by what was typed since: what goes back to the composer. */
export function joinDraft(question: string, typed: string): string {
  return [question, typed].filter((t) => t.trim() !== "").join("\n");
}

/** Reloaded rows keep the notes this session has for them. */
export function withNotes(views: MessageView[], shown: readonly MessageView[]): MessageView[] {
  const notes = new Map(shown.map((m) => [m.recordId, m.notes]));
  return views.map((v) => ({ ...v, notes: notes.get(v.recordId) }));
}

/** False for an assistant message that only says there was no answer; models never see those. */
export function hasContent(m: MessageView): boolean {
  return m.role === "user" || !isNoAnswerText(m.content);
}

/** History as user → (tool messages) → assistant so earlier figures stay verifiable. */
export function buildHistory(messages: MessageView[], modules: readonly AppModule[]): LlmMessage[] {
  const out: LlmMessage[] = [];
  for (const m of messages) {
    if (m.role === "assistant") {
      for (const c of m.toolCalls) {
        const line = c.ok ? (assistantForTool(modules, c.name)?.historyLine(c) ?? null) : null;
        const resultJson = line === null ? c.resultJson : `${c.resultJson}\n${line}`;
        out.push(toolResultMessage(c.name, resultJson));
      }
    }
    if (hasContent(m)) out.push({ role: m.role, content: m.content });
  }
  return out;
}

export async function toMessageViews(
  repos: Repositories,
  records: ChatMessageRecord[],
): Promise<MessageView[]> {
  return Promise.all(
    records.map(async (r) => {
      const calls = r.role === "assistant" ? await repos.chat.listToolCalls(r.id) : [];
      return {
        key: `rec-${r.id}`,
        role: r.role,
        content: r.content,
        recordId: r.id,
        figureCheckOk: r.figureCheckOk,
        unmatched: [],
        toolCalls: calls.map(toolCallFromRecord),
      };
    }),
  );
}

export function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

/** Topics named by the help calls of one answer, each once, in the order they came. */
export function helpTopicsOf(calls: readonly ToolCallView[]): HelpTopicId[] {
  const ids: HelpTopicId[] = [];
  for (const call of calls) {
    if (call.name !== HELP_TOOL_NAME || !call.ok) continue;
    for (const id of helpTopicsFromToolResult(call.resultJson)) {
      if (!ids.includes(id)) ids.push(id);
    }
  }
  return ids;
}

/** An Enter that confirms IME text must not send. */
export function isImeEnter(e: KeyboardEvent): boolean {
  return e.nativeEvent.isComposing || e.keyCode === 229;
}

export const EXAMPLE_QUESTIONS: readonly string[] = [
  "How much did I spend on groceries last year?",
  "Compare my spending this month with last month.",
  "Find my last payment to the electric company.",
  "How do I import a bank statement?",
];
