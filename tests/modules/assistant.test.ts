// @vitest-environment jsdom
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type {
  AgentTool,
  LlmChatRequest,
  LlmChatResult,
  LlmProvider,
  LlmStreamEvent,
  LlmToolCall,
} from "../../src/core";
import { createAgentToolCatalog } from "../../src/core/agent-tools";
import { runAgentTurn, type AgentLoopDeps } from "../../src/core/agent-loop";
import type { AiSettings } from "../../src/ai-settings";
import type { AppModule, ModuleAssistant } from "../../src/modules/types";
import { openTestDb, type TestDb } from "../support/test-db";

const SETTINGS: AiSettings = {
  baseUrl: "http://127.0.0.1:11434",
  primaryModel: "qwen3.5:9b",
  numCtx: 16384,
  sqlToolEnabled: false,
};

class Scripted implements LlmProvider {
  requests: LlmChatRequest[] = [];
  constructor(private readonly rounds: LlmToolCall[][] = []) {}
  async chat(req: LlmChatRequest, onEvent?: (e: LlmStreamEvent) => void): Promise<LlmChatResult> {
    this.requests.push(req);
    const round = this.rounds[this.requests.length - 1];
    if (round !== undefined) {
      return { message: { role: "assistant", content: "", toolCalls: round }, cancelled: false };
    }
    onEvent?.({ kind: "token", text: "done" });
    return { message: { role: "assistant", content: "done" }, cancelled: false };
  }
  async cancel(): Promise<void> {}
}

const chatMock = vi.hoisted(() => ({ provider: null as unknown as LlmProvider }));
vi.mock("../../src/llm-bridge", () => ({
  llmStatus: async () => ({
    reachable: true,
    version: "0.9.1",
    baseUrl: "http://127.0.0.1:11434",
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
  createOllamaProvider: () => chatMock.provider,
  createReadonlySqlPort: () => null,
}));
vi.mock("../../src/ai-settings", async () => {
  const actual =
    await vi.importActual<typeof import("../../src/ai-settings")>("../../src/ai-settings");
  return { ...actual, loadAiSettings: async () => ({ ...SETTINGS }) };
});

import { ChatPage } from "../../src/pages/ChatPage";
import { forgetChat, rememberChat } from "../../src/pages/chat-session";

let t: TestDb;
beforeEach(() => {
  t = openTestDb();
  forgetChat();
});
afterEach(() => {
  cleanup();
  t.close();
});

const TODAY = "2026-03-15";

function tool(name: string): AgentTool {
  return {
    spec: { name, description: name, parameters: { type: "object", properties: {} } },
    run: async () => ({
      ok: true,
      data: { done: name },
      truncated: false,
      nextCursor: null,
      provenance: { transactionIds: [], splitIds: [], provenanceTruncated: false, query: {} },
    }),
  };
}

function assistant(prefix: string, over: Partial<ModuleAssistant> = {}): ModuleAssistant {
  return {
    toolPrefix: prefix,
    prompt: `PROMPT-${prefix}`,
    exampleHint: `HINT-${prefix}`,
    createTools: () => [tool(`${prefix}do`)],
    isAvailable: async () => true,
    isAction: () => true,
    historyLine: () => null,
    ActionCard: ({ call }) => createElement("div", { "data-testid": `card-${call.name}` }, "card"),
    ...over,
  };
}

function moduleOf(id: string, a: ModuleAssistant): AppModule {
  return {
    id,
    navGroup: { label: id, after: "Data" },
    pages: [],
    isActive: async () => true,
    assistant: a,
  };
}

function depsFor(
  provider: LlmProvider,
  tools: AgentTool[],
  actionTools?: AgentLoopDeps["actionTools"],
): AgentLoopDeps {
  let n = 0;
  return {
    provider,
    tools,
    toolContext: { repos: t.repos, today: TODAY, sqlTool: null },
    chat: t.repos.chat,
    newRequestId: () => `req-${(n += 1)}`,
    ...(actionTools === undefined ? {} : { actionTools }),
  };
}
const turn = { conversationId: null, userText: "go", model: "scripted", numCtx: 16384 };
const call = (id: string, name: string): LlmToolCall => ({ id, name, arguments: {} });

async function storedStatuses(): Promise<[string, string | null][]> {
  const convs = await t.repos.chat.listConversations();
  const msgs = await t.repos.chat.getMessages(convs[0].id);
  const assistantMsg = msgs.find((m) => m.role === "assistant");
  if (assistantMsg === undefined) throw new Error("no assistant message");
  const calls = await t.repos.chat.listToolCalls(assistantMsg.id);
  return calls.map((c) => [c.toolName, c.actionStatus]);
}

describe("catalog", () => {
  const names = (l: readonly AgentTool[]): string[] => l.map((x) => x.spec.name);

  it("is unchanged by default and by an empty list, and module tools come last", () => {
    const base = createAgentToolCatalog({ sqlToolEnabled: false, proposalsEnabled: true });
    expect(
      names(
        createAgentToolCatalog({ sqlToolEnabled: false, proposalsEnabled: true, moduleTools: [] }),
      ),
    ).toEqual(names(base));
    const withMods = createAgentToolCatalog({
      sqlToolEnabled: false,
      proposalsEnabled: true,
      moduleTools: [tool("alpha_do"), tool("beta_do")],
    });
    expect(names(withMods)).toEqual([...names(base), "alpha_do", "beta_do"]);
  });
});

describe("agent loop action tools", () => {
  it("by default stores a prepare_* call with null status and sends no module prompt", async () => {
    const p = new Scripted([[call("c1", "prepare_thing")]]);
    await runAgentTurn({ ...turn, persist: true }, depsFor(p, [tool("prepare_thing")]), () => {});
    expect(await storedStatuses()).toEqual([["prepare_thing", null]]);
    expect(p.requests[0].messages[0].content).toBe(
      `${(await import("../../src/core/agent-loop")).AGENT_SYSTEM_PROMPT}\nToday's date is ${TODAY}.`,
    );
  });

  it("handles two prefixes: own prompt only when offered, pending only for listed prefixes", async () => {
    const actionTools = [
      { prefix: "alpha_", prompt: "PROMPT-alpha_" },
      { prefix: "beta_", prompt: "PROMPT-beta_" },
    ];
    const p = new Scripted([
      [call("c1", "alpha_do"), call("c2", "beta_do"), call("c3", "plain_core")],
    ]);
    await runAgentTurn(
      { ...turn, persist: true },
      depsFor(p, [tool("alpha_do"), tool("beta_do"), tool("plain_core")], actionTools),
      () => {},
    );
    expect(await storedStatuses()).toEqual([
      ["alpha_do", "pending"],
      ["beta_do", "pending"],
      ["plain_core", null],
    ]);
    const sys = p.requests[0].messages[0].content;
    expect(sys).toContain("PROMPT-alpha_");
    expect(sys).toContain("PROMPT-beta_");

    const only = new Scripted();
    await runAgentTurn(
      { ...turn, persist: false },
      depsFor(only, [tool("beta_do"), tool("plain_core")], actionTools),
      () => {},
    );
    const sys2 = only.requests[0].messages[0].content;
    expect(sys2).toContain("PROMPT-beta_");
    expect(sys2).not.toContain("PROMPT-alpha_");
  });
});

async function openChat(modules: AppModule[]) {
  const user = userEvent.setup();
  const view = render(createElement(ChatPage, { repos: t.repos, modules }));
  const root = within(view.container);
  const input = (await root.findByRole("textbox", {
    name: "Your question",
  })) as HTMLTextAreaElement;
  await waitFor(() => expect(input.disabled).toBe(false));
  return { user, root, input };
}

describe("ChatPage assistants", () => {
  it("offers only available assistants; a failing check makes that one unavailable", async () => {
    const provider = new Scripted();
    chatMock.provider = provider;
    const good = assistant("alpha_");
    const bad = assistant("beta_", {
      isAvailable: async () => {
        throw new Error("check failed");
      },
    });
    const { user, root, input } = await openChat([moduleOf("a", good), moduleOf("b", bad)]);
    await waitFor(() => expect(root.getByText("HINT-alpha_")).toBeTruthy());
    expect(root.queryByText(/HINT-beta_/)).toBeNull();
    await user.type(input, "hello");
    await user.click(root.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(provider.requests.length).toBeGreaterThan(0));
    const req = provider.requests[0];
    const toolNames = (req.tools ?? []).map((x) => x.name);
    expect(toolNames).toContain("alpha_do");
    expect(toolNames).not.toContain("beta_do");
    expect(req.messages[0].content).toContain("PROMPT-alpha_");
    expect(req.messages[0].content).not.toContain("PROMPT-beta_");
  });

  it("offers no module tools or hint when no assistant is installed", async () => {
    const provider = new Scripted();
    chatMock.provider = provider;
    const { user, root, input } = await openChat([]);
    await root.findByText(/How much did I spend on groceries last year/);
    await user.type(input, "hello");
    await user.click(root.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(provider.requests.length).toBeGreaterThan(0));
    expect((provider.requests[0].tools ?? []).some((x) => x.name.endsWith("_do"))).toBe(false);
  });

  async function seedConversation(
    calls: { name: string; ok: boolean; result: unknown }[],
  ): Promise<void> {
    const conv = await t.repos.chat.createConversation("saved", "m");
    await t.repos.chat.appendMessage({ conversationId: conv.id, role: "user", content: "q" });
    const msg = await t.repos.chat.appendMessage({
      conversationId: conv.id,
      role: "assistant",
      content: "a",
    });
    for (const c of calls) {
      await t.repos.chat.appendToolCall({
        messageId: msg.id,
        toolName: c.name,
        args: {},
        result: c.result,
        ok: c.ok,
        transactionIds: [],
        actionStatus: c.ok ? "pending" : null,
      });
    }
    rememberChat(t.repos, { conversationId: conv.id, draft: "", inFlight: false });
  }

  it("shows the card of an installed assistant even when it is unavailable", async () => {
    chatMock.provider = new Scripted();
    await seedConversation([
      {
        name: "alpha_do",
        ok: true,
        result: { ok: true, data: {}, provenance: { transactionIds: [] } },
      },
    ]);
    const a = assistant("alpha_", { isAvailable: async () => false });
    const { root } = await openChat([moduleOf("a", a)]);
    expect(await root.findByTestId("card-alpha_do")).toBeTruthy();
  });

  it("shows an inline alert for a failed call with a matching prefix and none otherwise", async () => {
    chatMock.provider = new Scripted();
    const failure = (message: string) => ({ ok: false, error: { code: "x", message } });
    await seedConversation([
      { name: "alpha_do", ok: false, result: failure("Alpha broke") },
      { name: "plain_core", ok: false, result: failure("Core broke") },
    ]);
    const { root } = await openChat([moduleOf("a", assistant("alpha_"))]);
    expect(await root.findByText("Alpha broke")).toBeTruthy();
    expect(root.queryByText("Core broke")).toBeNull();
  });

  it("renders a live card while the turn runs and the stored card after it", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let n = 0;
    const gated: LlmProvider = {
      async chat(): Promise<LlmChatResult> {
        n += 1;
        if (n === 1) {
          return {
            message: { role: "assistant", content: "", toolCalls: [call("c1", "alpha_do")] },
            cancelled: false,
          };
        }
        await gate;
        return { message: { role: "assistant", content: "done" }, cancelled: false };
      },
      async cancel(): Promise<void> {},
    };
    chatMock.provider = gated;
    const a = assistant("alpha_", {
      ActionCard: ({ call: c, streaming }) =>
        createElement(
          "div",
          { "data-testid": "live-card" },
          `${streaming}:${c.id === null}:${c.actionStatus}`,
        ),
    });
    const { user, root, input } = await openChat([moduleOf("a", a)]);
    await user.type(input, "go");
    await user.click(root.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(root.getByTestId("live-card").textContent).toMatch(/^true:true/));
    release();
    await waitFor(() =>
      expect(root.getByTestId("live-card").textContent).toBe("false:false:pending"),
    );
  });

  it("adds the history line of an installed but unavailable assistant", async () => {
    const provider = new Scripted();
    chatMock.provider = provider;
    await seedConversation([
      {
        name: "alpha_do",
        ok: true,
        result: { ok: true, data: {}, provenance: { transactionIds: [] } },
      },
    ]);
    const a = assistant("alpha_", {
      isAvailable: async () => false,
      historyLine: (c) => `LINE ${c.name} ${c.actionStatus}`,
    });
    const { user, root, input } = await openChat([moduleOf("a", a)]);
    await user.type(input, "next");
    await user.click(root.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(provider.requests.length).toBeGreaterThan(0));
    const req = provider.requests[0];
    expect(req.messages.some((m) => m.content.includes("LINE alpha_do pending"))).toBe(true);
    expect(req.messages[0].content).not.toContain("PROMPT-alpha_");
    expect((req.tools ?? []).some((x) => x.name === "alpha_do")).toBe(false);
  });
});
