/** Ledger chat assistant: confirmable actions that create an account or add a transaction. */
import {
  LEDGER_PROMPT,
  LEDGER_TOOL_PREFIX,
  createLedgerToolCatalog,
  executeLedgerAction,
  type LedgerAction,
} from "../../core";
import { PreparedActionCard } from "../../pages/chat/PreparedActionCard";
import { parsePreparedAction, preparedHistoryLine } from "../../pages/chat/prepared-action";
import type { ModuleAssistant } from "../types";

const KINDS = ["create_account", "add_transaction"] as const;
const parse = (json: string) => {
  for (const kind of KINDS) {
    const found = parsePreparedAction<LedgerAction>(json, kind);
    if (found !== null) return found;
  }
  return null;
};

export const ledgerAssistant: ModuleAssistant = {
  toolPrefix: LEDGER_TOOL_PREFIX,
  prompt: LEDGER_PROMPT,
  exampleHint: "Or “Create a credit card account” or “Add a $20 payment to Corner Store”.",
  createTools: createLedgerToolCatalog,
  isAvailable: async () => true,
  isAction: (resultJson) => parse(resultJson) !== null,
  historyLine: (call) => {
    const prepared = call.ok ? parse(call.resultJson) : null;
    return prepared === null
      ? null
      : preparedHistoryLine(prepared.action.kind, call.actionStatus, call.actionResultJson);
  },
  ActionCard: ({ repos, call, streaming, onOpenPage, onChange, onReload }) => {
    const prepared = call.ok ? parse(call.resultJson) : null;
    if (prepared === null) return null;
    const creates = prepared.action.kind === "create_account";
    return (
      <PreparedActionCard
        repos={repos}
        summary={prepared.summary}
        call={call}
        streaming={streaming}
        execute={() =>
          executeLedgerAction(
            repos,
            prepared.action,
            call.id === null ? undefined : `call-${call.id}`,
          )
        }
        openLabel={creates ? "Open Accounts" : "Open in Register"}
        onOpen={
          onOpenPage
            ? (outcome) =>
                creates
                  ? onOpenPage("accounts")
                  : onOpenPage("register", {
                      accountId: outcome.accountId,
                      transactionId: outcome.transactionId,
                    })
            : undefined
        }
        checkPlace={creates ? "Accounts" : "the account's register"}
        onChange={onChange}
        onReload={onReload}
      />
    );
  },
};
