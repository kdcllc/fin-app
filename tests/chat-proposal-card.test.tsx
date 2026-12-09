// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type {
  LlmChatRequest,
  LlmChatResult,
  LlmProvider,
  LlmStreamEvent,
  LlmToolCall,
} from "../src/core";
import type { AiSettings } from "../src/ai-settings";
import { buildAgentLedger, type AgentLedger } from "./support/agent-ledger-fixture";
import { openTestDb, type TestDb } from "./support/test-db";

type Step = { events?: LlmStreamEvent[]; content?: string; toolCalls?: LlmToolCall[] };

class FakeProvider implements LlmProvider {
  requests: LlmChatRequest[] = [];
  constructor(public steps: Step[]) {}
  async chat(req: LlmChatRequest, onEvent: (e: LlmStreamEvent) => void): Promise<LlmChatResult> {
    this.requests.push(req);
    const step = this.steps.shift();
    if (!step) throw new Error("fake provider script exhausted");
    for (const e of step.events ?? []) onEvent(e);
    return {
      message: { role: "assistant", content: step.content ?? "", toolCalls: step.toolCalls },
      cancelled: false,
    };
  }
  async cancel(): Promise<void> {}
}

const SETTINGS: AiSettings = {
  baseUrl: "http://127.0.0.1:11434",
  primaryModel: "qwen3.5:9b",
  numCtx: 16384,
  sqlToolEnabled: false,
};

vi.mock("../src/llm-bridge", () => ({
  llmStatus: async () => ({
    reachable: true,
    version: "0.9.1",
    baseUrl: SETTINGS.baseUrl,
    localOnly: "on",
    error: null,
  }),
  llmListModels: async () => [
    {
      name: "qwen3.5:9b",
      digest: "x",
      sizeBytes: 6e9,
      capabilities: ["completion", "tools"],
      contextLength: null,
      parameterSize: "9B",
      quantization: "Q4_K_M",
      family: null,
      license: null,
      remote: false,
    },
  ],
  hardwareProfile: async () => ({}),
  createOllamaProvider: () => provider,
  createReadonlySqlPort: () => null,
}));
vi.mock("../src/ai-settings", async () => {
  const actual = await vi.importActual<typeof import("../src/ai-settings")>("../src/ai-settings");
  return { ...actual, loadAiSettings: async () => ({ ...SETTINGS }) };
});

import { ChatPage } from "../src/pages/ChatPage";

let t: TestDb;
let ledger: AgentLedger;
let provider: FakeProvider;

beforeEach(async () => {
  t = openTestDb();
  ledger = await buildAgentLedger(t);
});
afterEach(() => {
  cleanup();
  t.close();
});

const proposeCall = (transactionId: number, memo: string): LlmToolCall => ({
  id: "c1",
  name: "propose_edit_memos",
  arguments: { title: "Tidy <b>memos</b>", items: [{ transaction_id: transactionId, memo }] },
});

async function ask(onOpen?: (id: number) => void) {
  const user = userEvent.setup();
  const view = render(<ChatPage repos={t.repos} onOpenProposals={onOpen} />);
  const root = within(view.container);
  const input = (await root.findByRole("textbox", {
    name: "Your question",
  })) as HTMLTextAreaElement;
  await waitFor(() => expect(input.disabled).toBe(false));
  await user.type(input, "tidy up");
  await user.click(root.getByRole("button", { name: "Send" }));
  return { user, root };
}

describe("chat proposal card", () => {
  it("renders a card for a staged result and Review calls back with the set id", async () => {
    provider = new FakeProvider([
      { toolCalls: [proposeCall(ledger.outlierTxId, "New memo")] },
      { events: [{ kind: "token", text: "Staged." }], content: "Staged." },
    ]);
    const onOpen = vi.fn();
    const { user, root } = await ask(onOpen);
    const card = await root.findByRole("region", { name: /Proposal:/ });
    expect(card.textContent).toContain("1 change staged — not applied yet");
    expect(card.textContent).toContain("Edit transaction memo");
    expect(card.textContent).toContain("→");
    // Model text is plain text, never HTML.
    expect(card.querySelector("b")).toBeNull();
    expect(card.textContent).toContain("Tidy <b>memos</b>");
    const sets = await t.repos.changeSets.list();
    expect(sets).toHaveLength(1);
    expect(sets[0].status).toBe("staged");
    await user.click(within(card).getByRole("button", { name: /Review/ }));
    expect(onOpen).toHaveBeenCalledWith(sets[0].id);
  });

  it("shows the error inline for a failed propose result and no card", async () => {
    provider = new FakeProvider([
      { toolCalls: [proposeCall(999_999, "x")] },
      { events: [{ kind: "token", text: "Sorry." }], content: "Sorry." },
    ]);
    const { root } = await ask(vi.fn());
    await root.findByText("Sorry.");
    const alert = await root.findByRole("alert");
    expect(alert.textContent?.length ?? 0).toBeGreaterThan(0);
    expect(root.queryByRole("region", { name: /Proposal:/ })).toBeNull();
    expect(await t.repos.changeSets.list()).toHaveLength(0);
  });

  it("offers the propose tools to the model", async () => {
    provider = new FakeProvider([{ events: [{ kind: "token", text: "ok" }], content: "ok" }]);
    const { root } = await ask();
    await root.findByText("ok");
    const names = (provider.requests[0].tools ?? []).map((x) => x.name);
    expect(names).toContain("propose_edit_memos");
  });
});
