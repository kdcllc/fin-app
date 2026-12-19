/** Receipts chat assistant: one confirmable action that records a receipt as category splits. */
import {
  RECEIPTS_PROMPT,
  RECEIPTS_TOOL_PREFIX,
  createReceiptToolCatalog,
  executeReceiptAction,
  type ReceiptAction,
} from "../../core";
import { PreparedActionCard } from "../../pages/chat/PreparedActionCard";
import { parsePreparedAction, preparedHistoryLine } from "../../pages/chat/prepared-action";
import type { ModuleAssistant } from "../types";

const KIND = "record_receipt";
const parse = (json: string) => parsePreparedAction<ReceiptAction>(json, KIND);

export const receiptsAssistant: ModuleAssistant = {
  toolPrefix: RECEIPTS_TOOL_PREFIX,
  prompt: RECEIPTS_PROMPT,
  exampleHint: "Or attach a store receipt and ask “Record this receipt and split it by category”.",
  createTools: createReceiptToolCatalog,
  isAvailable: async (repos) => (await repos.accounts.list()).length > 0,
  isAction: (resultJson) => parse(resultJson) !== null,
  historyLine: (call) =>
    call.ok && parse(call.resultJson) !== null
      ? preparedHistoryLine(KIND, call.actionStatus, call.actionResultJson)
      : null,
  ActionCard: ({ repos, call, streaming, onOpenPage, onChange, onReload }) => {
    const prepared = call.ok ? parse(call.resultJson) : null;
    if (prepared === null) return null;
    return (
      <PreparedActionCard
        repos={repos}
        summary={prepared.summary}
        call={call}
        streaming={streaming}
        execute={() => executeReceiptAction(repos, prepared.action)}
        openLabel="Open in Register"
        onOpen={
          onOpenPage
            ? (outcome) =>
                onOpenPage("register", {
                  accountId: outcome.accountId,
                  transactionId: outcome.transactionId,
                })
            : undefined
        }
        checkPlace="the paying account's register"
        onChange={onChange}
        onReload={onReload}
      />
    );
  },
};
