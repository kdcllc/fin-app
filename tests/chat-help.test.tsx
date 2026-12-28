// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type {
  HardwareProfile,
  LlmChatRequest,
  LlmChatResult,
  LlmModelInfo,
  LlmProvider,
  LlmStreamEvent,
  LlmToolCall,
  OllamaStatus,
  ReadonlySqlPort,
  Repositories,
} from "../src/core";
import type { AiSettings } from "../src/ai-settings";
import { openTestDb, type TestDb } from "./support/test-db";

// ---------- scripted provider + bridge/settings mocks ----------

type Step =
  | { events?: LlmStreamEvent[]; content?: string; toolCalls?: LlmToolCall[] }
  | { reject: unknown }
  | ((req: LlmChatRequest, onEvent: (e: LlmStreamEvent) => void) => Promise<LlmChatResult>);

class FakeProvider implements LlmProvider {
  requests: LlmChatRequest[] = [];
  cancels: string[] = [];
  constructor(public steps: Step[]) {}
  async chat(req: LlmChatRequest, onEvent: (e: LlmStreamEvent) => void): Promise<LlmChatResult> {
    this.requests.push(req);
    const step = this.steps.shift();
    if (!step) throw new Error("fake provider script exhausted");
    if (typeof step === "function") return step(req, onEvent);
    if ("reject" in step) throw step.reject;
    for (const e of step.events ?? []) onEvent(e);
    return {
      message: { role: "assistant", content: step.content ?? "", toolCalls: step.toolCalls },
      cancelled: false,
    };
  }
  async cancel(requestId: string): Promise<void> {
    this.cancels.push(requestId);
  }
}

const llmStatusMock = vi.fn<(u: string) => Promise<OllamaStatus>>();
const llmListModelsMock = vi.fn<(u: string) => Promise<LlmModelInfo[]>>();
const hardwareProfileMock = vi.fn<() => Promise<HardwareProfile>>();
const loadAiSettingsMock = vi.fn<() => Promise<AiSettings>>();
const createOllamaProviderMock = vi.fn<(u: string) => LlmProvider>();
const createReadonlySqlPortMock = vi.fn<() => ReadonlySqlPort>();

vi.mock("../src/llm-bridge", () => ({
  llmStatus: (u: string) => llmStatusMock(u),
  llmListModels: (u: string) => llmListModelsMock(u),
  hardwareProfile: () => hardwareProfileMock(),
  createOllamaProvider: (u: string) => createOllamaProviderMock(u),
  createReadonlySqlPort: () => createReadonlySqlPortMock(),
}));

vi.mock("../src/ai-settings", async () => {
  const actual = await vi.importActual<typeof import("../src/ai-settings")>("../src/ai-settings");
  return { ...actual, loadAiSettings: () => loadAiSettingsMock() };
});

import { ChatPage } from "../src/pages/ChatPage";
import { forgetChat } from "../src/pages/chat-session";

const GIB = 2 ** 30;
const DEFAULTS: AiSettings = {
  baseUrl: "http://127.0.0.1:11434",
  primaryModel: "qwen3.5:9b",
  numCtx: 16384,
  sqlToolEnabled: false,
};
const HARDWARE: HardwareProfile = {
  os: "linux",
  arch: "x86_64",
  cpuModel: "Test CPU",
  physicalCores: 8,
  logicalCores: 16,
  totalRamBytes: 62 * GIB,
  cpuFeatures: [],
  gpus: [],
  primaryGpu: null,
};
const model = (name: string, caps: string[], remote = false): LlmModelInfo => ({
  name,
  digest: name,
  sizeBytes: 6e9,
  capabilities: caps,
  contextLength: null,
  parameterSize: "9B",
  quantization: "Q4_K_M",
  family: null,
  license: null,
  remote,
});
const MODELS = [model("qwen3.5:9b", ["completion", "tools"]), model("tiny:1b", ["completion"])];

let t: TestDb;
let provider: FakeProvider;

beforeEach(async () => {
  forgetChat();
  t = openTestDb();
  provider = new FakeProvider([]);
  for (const m of [
    llmStatusMock,
    llmListModelsMock,
    hardwareProfileMock,
    loadAiSettingsMock,
    createOllamaProviderMock,
    createReadonlySqlPortMock,
  ]) {
    m.mockReset();
  }
  loadAiSettingsMock.mockResolvedValue({ ...DEFAULTS });
  llmStatusMock.mockResolvedValue({
    reachable: true,
    version: "0.9.1",
    baseUrl: DEFAULTS.baseUrl,
    localOnly: "on",
    error: null,
  });
  llmListModelsMock.mockResolvedValue(MODELS);
  hardwareProfileMock.mockResolvedValue(HARDWARE);
  createOllamaProviderMock.mockImplementation(() => provider);
});

afterEach(() => {
  cleanup();
  t.close();
  vi.restoreAllMocks();
});

async function renderPage(repos: Repositories = t.repos) {
  const user = userEvent.setup();
  const view = render(<ChatPage repos={repos} />);
  const input = (await screen.findByRole("textbox", {
    name: "Your question",
  })) as HTMLTextAreaElement;
  await waitFor(() => expect(input.disabled).toBe(false));
  return { user, view, input };
}

async function ask(
  ctx: { user: ReturnType<typeof userEvent.setup>; input: HTMLTextAreaElement },
  text: string,
) {
  await ctx.user.type(ctx.input, text);
  await ctx.user.click(screen.getByRole("button", { name: "Send" }));
}

/** Repos whose chat repo can be overridden per method (the rest stays real). */
function withChat(over: Partial<Repositories["chat"]>): Repositories {
  return { ...t.repos, chat: { ...t.repos.chat, ...over } };
}

const searchHelpCall = (id = "call-help"): LlmToolCall => ({
  id,
  name: "search_help",
  arguments: { query: "import a bank statement" },
});

describe("Ask help", () => {
  it("shows From help buttons for an answer that used search_help and opens the topic", async () => {
    provider.steps = [
      { toolCalls: [searchHelpCall()] },
      { content: "Open Import and choose your statement." },
    ];
    const ctx = await renderPage();
    await ask(ctx, "How do I import a bank statement?");
    await screen.findByText("Open Import and choose your statement.");
    const group = await screen.findByRole("group", { name: "From help" });
    expect(screen.getByText("From help:")).toBeTruthy();
    const buttons = within(group).getAllByRole("button");
    expect(buttons.length).toBeGreaterThan(0);
    await ctx.user.click(buttons[0]);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("button", { name: "Close" })).toBeTruthy();
    await ctx.user.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(buttons[0]);
    // The raw search_help result is listed under How I got this, not shown as figures.
    const how = screen.getByText("How I got this").closest("details") as HTMLElement;
    expect(within(how).getByText("search_help")).toBeTruthy();
  });

  it("sends the help prompt with the help tool and stores the call as a plain call", async () => {
    provider.steps = [{ toolCalls: [searchHelpCall()] }, { content: "Done." }];
    const ctx = await renderPage();
    await ask(ctx, "How do I import a bank statement?");
    await screen.findByText("Done.");
    const req = provider.requests[0];
    expect((req.tools ?? []).map((x) => x.name)).toContain("search_help");
    expect(req.messages[0].content).toContain("call search_help");
    const [conv] = await t.repos.chat.listConversations();
    const messages = await t.repos.chat.getMessages(conv.id);
    const assistant = messages.filter((m) => m.role === "assistant").at(-1);
    const calls = await t.repos.chat.listToolCalls((assistant as { id: number }).id);
    expect(calls.map((c) => [c.toolName, c.actionStatus])).toEqual([["search_help", null]]);
  });

  it("shows From help again when the chat is reopened later", async () => {
    provider.steps = [{ toolCalls: [searchHelpCall()] }, { content: "Steps are in help." }];
    const ctx = await renderPage();
    await ask(ctx, "Where is the statement import button?");
    await screen.findByRole("group", { name: "From help" });
    await ctx.user.click(screen.getByRole("button", { name: "New chat" }));
    await waitFor(() => expect(screen.queryByRole("group", { name: "From help" })).toBeNull());
    const [conv] = await t.repos.chat.listConversations();
    await ctx.user.click(await screen.findByRole("button", { name: conv.title }));
    expect(await screen.findByRole("group", { name: "From help" })).toBeTruthy();
  });

  it("shows From help for an unsaved chat on a read-only book", async () => {
    const repos = withChat({
      createConversation: async () => {
        throw new Error("read-only");
      },
    });
    provider.steps = [{ toolCalls: [searchHelpCall()] }, { content: "Steps are in help." }];
    const ctx = await renderPage(repos);
    await ask(ctx, "How do I import a bank statement?");
    expect(await screen.findByRole("group", { name: "From help" })).toBeTruthy();
  });

  it("opens help topics with no model", async () => {
    llmStatusMock.mockResolvedValue({
      reachable: false,
      version: null,
      baseUrl: DEFAULTS.baseUrl,
      localOnly: "unknown",
      error: "refused",
    });
    const user = userEvent.setup();
    render(<ChatPage repos={t.repos} />);
    await user.click(await screen.findByRole("button", { name: "How to set up Ask" }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
  });

  it("opens help topics while the page is still checking the assistant", async () => {
    llmStatusMock.mockReturnValue(new Promise(() => {})); // readiness never arrives
    const user = userEvent.setup();
    render(<ChatPage repos={t.repos} />);
    await user.click(await screen.findByRole("button", { name: "Importing your data" }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
  });

  it("keeps the Help button usable during a running turn", async () => {
    let release: (r: LlmChatResult) => void = () => {};
    provider.steps = [
      () =>
        new Promise<LlmChatResult>((resolve) => {
          release = resolve;
        }),
    ];
    const ctx = await renderPage();
    await ask(ctx, "hello");
    await screen.findByRole("button", { name: "Stop" });
    const help = screen.getByRole("button", { name: /^Help:/ }) as HTMLButtonElement;
    expect(help.disabled).toBe(false);
    await ctx.user.click(help);
    expect(await screen.findByRole("dialog")).toBeTruthy();
    await ctx.user.click(screen.getByRole("button", { name: "Close" }));
    release({ message: { role: "assistant", content: "ok" }, cancelled: false });
    await screen.findByText("ok");
  });
});

describe("help text on chat-added payments", () => {
  it("says a payment added in chat is not linked to a specific bill", async () => {
    const { ASK_TOPICS } = await import("../src/help/topics/ask");
    const { START_TOPICS } = await import("../src/help/topics/start");
    const text = JSON.stringify([ASK_TOPICS, START_TOPICS]);
    expect(text.match(/A payment added in chat is not linked to a specific bill/g)).toHaveLength(2);
    expect(text).not.toContain("Ask Ask");
  });
});
