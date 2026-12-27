// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useState } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createLedgerToolCatalog } from "../src/core";
import { ledgerAssistant } from "../src/modules/ledger-assistant/assistant";
import type { ModuleActionCall } from "../src/modules/types";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;
beforeEach(() => {
  t = openTestDb();
});
afterEach(() => {
  cleanup();
  t.close();
});

async function pendingCall(withId = true): Promise<ModuleActionCall> {
  const tool = createLedgerToolCatalog()[0];
  const result = await tool.run(
    { name: "Travel Card", parent: "Liabilities", subtype: "credit card", opening_balance: 250 },
    { repos: t.repos, today: "2026-03-15", sqlTool: null },
  );
  const conv = await t.repos.chat.createConversation("Invented chat", null);
  const msg = await t.repos.chat.appendMessage({
    conversationId: conv.id,
    role: "assistant",
    content: "a",
  });
  const row = await t.repos.chat.appendToolCall({
    messageId: msg.id,
    toolName: tool.spec.name,
    args: {},
    result,
    ok: result.ok,
    transactionIds: [],
    actionStatus: "pending",
  });
  return {
    id: withId ? row.id : null,
    name: tool.spec.name,
    ok: true,
    resultJson: JSON.stringify(result),
    actionStatus: withId ? "pending" : null,
    actionResultJson: null,
  };
}

function view(initial: ModuleActionCall) {
  const Card = ledgerAssistant.ActionCard;
  function Harness() {
    const [call, setCall] = useState(initial);
    return (
      <Card
        repos={t.repos}
        call={call}
        streaming={false}
        today="2026-03-15"
        onChange={(_id, status, json) =>
          setCall((c) => ({ ...c, actionStatus: status, actionResultJson: json }))
        }
        onReload={async () => undefined}
      />
    );
  }
  return render(<Harness />);
}
const accountCount = async () =>
  (await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM accounts"))[0].n;

describe("ledger assistant card", () => {
  it("shows the details, writes nothing until Confirm, then creates the account", async () => {
    const call = await pendingCall();
    expect(ledgerAssistant.isAction(call.resultJson)).toBe(true);
    const before = await accountCount();
    view(call);
    expect(screen.getByText("Liabilities:Travel Card")).toBeTruthy();
    expect(screen.getByText("$250.00")).toBeTruthy();
    expect(await accountCount()).toBe(before);
    await userEvent.click(screen.getByRole("button", { name: /Confirm/ }));
    expect(await screen.findByText(/Created account Liabilities:Travel Card/)).toBeTruthy();
    expect(await accountCount()).toBe(before + 1);
  });

  it("Cancel writes nothing", async () => {
    const call = await pendingCall();
    const before = await accountCount();
    view(call);
    await userEvent.click(screen.getByRole("button", { name: /Cancel/ }));
    expect(await screen.findByText(/nothing was changed/i)).toBeTruthy();
    expect(await accountCount()).toBe(before);
  });

  it("a claim lost to another window never writes", async () => {
    const call = await pendingCall();
    await t.repos.chat.setToolCallAction(call.id as number, "cancelled", null);
    const before = await accountCount();
    view(call);
    await userEvent.click(screen.getByRole("button", { name: /Confirm/ }));
    await new Promise((r) => setTimeout(r, 50));
    expect(await accountCount()).toBe(before);
  });

  it("has no Confirm when the chat was not saved (read-only book), with a reason", async () => {
    view(await pendingCall(false));
    expect(screen.queryByRole("button", { name: /^Confirm/ })).toBeNull();
    expect(
      screen.getByText(/can't be confirmed because the conversation wasn't saved/),
    ).toBeTruthy();
  });

  it("gives the history line for a declined action", async () => {
    const call = { ...(await pendingCall()), actionStatus: "cancelled" as const };
    expect(ledgerAssistant.historyLine(call)).toContain("cancelled");
  });
});
