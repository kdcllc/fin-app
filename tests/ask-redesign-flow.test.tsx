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
import { HELP_TOPICS, HELP_TOOL_NAME, helpTopic } from "../src/help";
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

const searchHelpCall = (id = "call-help"): LlmToolCall => ({
  id,
  name: "search_help",
  arguments: { query: "import a bank statement" },
});

const titles = new Set(HELP_TOPICS.map((x) => x.title));

describe("Ask with help, end to end", () => {
  it("answers a how-to question through search_help, opens the topic, and keeps the button when the chat is reopened", async () => {
    provider.steps = [
      { toolCalls: [searchHelpCall()] },
      { content: "Open Import and choose your statement." },
    ];
    const ctx = await renderPage();
    await ask(ctx, "How do I import a bank statement?");
    await screen.findByText("Open Import and choose your statement.");

    // The model was offered the help tool and called it.
    expect((provider.requests[0].tools ?? []).map((x) => x.name)).toContain(HELP_TOOL_NAME);
    expect(provider.requests).toHaveLength(2);
    // The tool result went back to the model with real topics.
    const toolMessage = provider.requests[1].messages.find((m) => m.role === "tool");
    expect(toolMessage).toBeTruthy();

    // The answer shows topic buttons, named after real help topics.
    const group = await screen.findByRole("group", { name: "From help" });
    const names = within(group)
      .getAllByRole("button")
      .map((b) => b.textContent ?? "");
    expect(names.length).toBeGreaterThan(0);
    for (const n of names) expect(titles.has(n)).toBe(true);

    // A button opens the topic dialog with that topic.
    await ctx.user.click(within(group).getByRole("button", { name: names[0] }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(names[0])).toBeTruthy();
    await ctx.user.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Leave the chat and open it again from the list: the buttons are still there.
    await ctx.user.click(screen.getByRole("button", { name: "New chat" }));
    await waitFor(() => expect(screen.queryByRole("group", { name: "From help" })).toBeNull());
    const [conv] = await t.repos.chat.listConversations();
    // The welcome offers the same words as an example question, so look only in the chat list.
    const chats = screen.getByRole("complementary", { name: "Conversations" });
    await ctx.user.click(await within(chats).findByRole("button", { name: conv.title }));
    const again = await screen.findByRole("group", { name: "From help" });
    expect(
      within(again)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(names);
    await ctx.user.click(within(again).getByRole("button", { name: names[0] }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
  });

  it("shows no help buttons for an answer that did not use help", async () => {
    provider.steps = [{ content: "Hello there." }];
    const ctx = await renderPage();
    await ask(ctx, "hi");
    await screen.findByText("Hello there.");
    expect(screen.queryByRole("group", { name: "From help" })).toBeNull();
  });

  it("opens the help topics with no model at all", async () => {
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
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(helpTopic("ask-setup")!.title)).toBeTruthy();
    expect(provider.requests).toHaveLength(0);
  });
});
