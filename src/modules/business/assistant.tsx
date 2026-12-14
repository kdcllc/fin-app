/** Business chat assistant: prepare_* tools, prompt, history lines and the confirm card. */
import {
  BUSINESS_PROMPT,
  BUSINESS_TOOL_PREFIX,
  createBusinessToolCatalog,
  listBusinesses,
  type PreparedBusinessAction,
} from "../../core";
import { BusinessActionCard } from "../../pages/chat/BusinessActionCard";
import type { ModuleActionCall, ModuleAssistant } from "../types";

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** The prepared action inside a successful `prepare_*` tool result JSON, or null. */
function parsePreparedAction(resultJson: string): PreparedBusinessAction | null {
  const parsed = parseJson(resultJson);
  if (!isRecord(parsed) || parsed.ok !== true || !isRecord(parsed.data)) return null;
  const { action, summary } = parsed.data;
  if (!isRecord(action) || typeof action.kind !== "string" || !isRecord(summary)) return null;
  if (typeof summary.title !== "string" || !Array.isArray(summary.lines)) return null;
  return parsed.data as unknown as PreparedBusinessAction;
}

/** The persisted outcome message, or null when absent or malformed. */
function outcomeMessage(json: string | null): string | null {
  if (json === null) return null;
  const v = parseJson(json);
  return isRecord(v) && typeof v.message === "string" ? v.message : null;
}

/** The sentence appended to the model-visible tool result for a prepare call. */
function actionHistoryLine(prepared: PreparedBusinessAction, call: ModuleActionCall): string {
  const kind = prepared.action.kind;
  switch (call.actionStatus) {
    case "confirmed":
    case "failed": {
      const message = outcomeMessage(call.actionResultJson) ?? "outcome not recorded";
      return `[action ${kind}: ${call.actionStatus}; ${message}]`;
    }
    case "cancelled":
      return `[action ${kind}: cancelled; cancelled by the user]`;
    default:
      return `[action ${kind}: awaiting user confirmation]`;
  }
}

export const businessAssistant: ModuleAssistant = {
  toolPrefix: BUSINESS_TOOL_PREFIX,
  prompt: BUSINESS_PROMPT,
  exampleHint:
    "For example “How much did I spend on groceries last year?”, “Create an invoice for Acme for Dec 1–15, 32 hours of API work”, or “Mark INV-2026-014 as paid today”.",
  createTools: createBusinessToolCatalog,
  isAvailable: async (repos) => (await listBusinesses(repos)).length > 0,
  isAction: (resultJson) => parsePreparedAction(resultJson) !== null,
  historyLine: (call) => {
    const prepared = call.ok ? parsePreparedAction(call.resultJson) : null;
    return prepared === null ? null : actionHistoryLine(prepared, call);
  },
  ActionCard: ({ repos, call, streaming, today, onOpenPage, onChange, onReload }) => {
    const prepared = call.ok ? parsePreparedAction(call.resultJson) : null;
    if (prepared === null) return null;
    return (
      <BusinessActionCard
        repos={repos}
        prepared={prepared}
        call={call}
        streaming={streaming}
        today={today}
        onOpenPage={onOpenPage ? (id, opts) => onOpenPage(id, opts) : undefined}
        onChange={onChange}
        onReload={onReload}
      />
    );
  },
};
