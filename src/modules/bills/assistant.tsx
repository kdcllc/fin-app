/** Bills chat assistant: read-only bill and document tools plus one confirmable payment action. */
import {
  BILLS_PROMPT,
  BILLS_TOOL_PREFIX,
  createBillToolCatalog,
  executeBillAction,
  type BillAction,
} from "../../core";
import { PreparedActionCard } from "../../pages/chat/PreparedActionCard";
import { parsePreparedAction, preparedHistoryLine } from "../../pages/chat/prepared-action";
import type { ModuleAssistant } from "../types";

const KIND = "record_bill_payment";
const parse = (json: string) => parsePreparedAction<BillAction>(json, KIND);

export const billsAssistant: ModuleAssistant = {
  toolPrefix: BILLS_TOOL_PREFIX,
  prompt: BILLS_PROMPT,
  exampleHint:
    "For example “What bills are overdue?”, “Does my home policy cover water damage?” or attach a payment receipt and ask “Record this bill payment”.",
  createTools: createBillToolCatalog,
  isAvailable: async (repos) => repos.bills !== undefined && repos.insurance !== undefined,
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
        execute={() => executeBillAction(repos, prepared.action)}
        openLabel="Open Bills Grid"
        onOpen={onOpenPage ? () => onOpenPage("bills") : undefined}
        checkPlace="the Bills Grid"
        onChange={onChange}
        onReload={onReload}
      />
    );
  },
};
