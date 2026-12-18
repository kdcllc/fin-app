/** Bills chat assistant: three read-only tools, no action tools and no action card. */
import { BILLS_PROMPT, BILLS_TOOL_PREFIX, createBillToolCatalog } from "../../core";
import type { ModuleAssistant } from "../types";

export const billsAssistant: ModuleAssistant = {
  toolPrefix: BILLS_TOOL_PREFIX,
  prompt: BILLS_PROMPT,
  exampleHint:
    "For example “What bills are overdue?” or “Does my home policy cover water damage?”.",
  createTools: createBillToolCatalog,
  isAvailable: async (repos) => repos.bills !== undefined && repos.insurance !== undefined,
  isAction: () => false,
  historyLine: () => null,
  ActionCard: () => null,
};
