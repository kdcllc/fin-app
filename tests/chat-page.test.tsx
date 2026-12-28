// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
import { buildAgentLedger, type AgentLedger } from "./support/agent-ledger-fixture";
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

const GROCERIES_DISPLAY = "$7,425.00";
const sumByCall = (ledger: AgentLedger): LlmToolCall => ({
  id: "call-1",
  name: "sum_by",
  arguments: {
    group: "none",
    date_range: { year: 2025 },
    account_ids: [ledger.accounts.groceries],
  },
});
const groceriesTurn = (ledger: AgentLedger, answer: string): Step[] => [
  { toolCalls: [sumByCall(ledger)] },
  { events: [{ kind: "token", text: answer }], content: answer },
];

let t: TestDb;
let ledger: AgentLedger;
let provider: FakeProvider;

beforeEach(async () => {
  forgetChat();
  t = openTestDb();
  ledger = await buildAgentLedger(t);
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

describe("ChatPage", () => {
  it("shows the setup notice and disables input when Ollama is unreachable", async () => {
    llmStatusMock.mockResolvedValue({
      reachable: false,
      version: null,
      baseUrl: DEFAULTS.baseUrl,
      localOnly: "unknown",
      error: "refused",
    });
    render(<ChatPage repos={t.repos} />);
    expect(
      await screen.findByText(
        "The assistant needs a local Ollama model. Open Settings → AI assistant to set it up.",
      ),
    ).toBeTruthy();
    const input = screen.getByRole("textbox", { name: "Your question" }) as HTMLTextAreaElement;
    expect(input.disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows the configured host and port in the badge even when Ollama is unreachable", async () => {
    loadAiSettingsMock.mockResolvedValue({ ...DEFAULTS, baseUrl: "http://127.0.0.1:12345" });
    llmStatusMock.mockResolvedValue({
      reachable: false,
      version: null,
      baseUrl: "http://127.0.0.1:12345",
      localOnly: "unknown",
      error: "refused",
    });
    render(<ChatPage repos={t.repos} />);
    await screen.findByText(/needs a local Ollama model/);
    expect(screen.getByText(/Local · no model · 127\.0\.0\.1:12345/)).toBeTruthy();
    expect(llmStatusMock).toHaveBeenCalledWith("http://127.0.0.1:12345");
  });

  it("shows the setup notice when the saved model is not an installed tool-capable model", async () => {
    loadAiSettingsMock.mockResolvedValue({ ...DEFAULTS, primaryModel: "tiny:1b" });
    render(<ChatPage repos={t.repos} />);
    await screen.findByText(/needs a local Ollama model/);
    expect(
      (screen.getByRole("textbox", { name: "Your question" }) as HTMLTextAreaElement).disabled,
    ).toBe(true);
  });

  it("falls back to the recommended installed model when none is saved", async () => {
    loadAiSettingsMock.mockResolvedValue({ ...DEFAULTS, primaryModel: null });
    provider.steps = [{ content: "Hello." }];
    const ctx = await renderPage();
    expect(screen.getByText(/Local · qwen3\.5:9b · 127\.0\.0\.1:11434/)).toBeTruthy();
    await ask(ctx, "hi");
    await screen.findByText("Hello.");
    expect(provider.requests[0].model).toBe("qwen3.5:9b");
    expect(provider.requests[0].options.numCtx).toBe(16384);
  });

  it("shows the privacy badge with the actual host and port", async () => {
    loadAiSettingsMock.mockResolvedValue({ ...DEFAULTS, baseUrl: "http://127.0.0.1:12345" });
    await renderPage();
    expect(screen.getByText("Local · qwen3.5:9b · 127.0.0.1:12345")).toBeTruthy();
  });

  it("runs a full turn: streams, shows progress, exact amount, provenance and sources", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const answer = `You spent **${GROCERIES_DISPLAY}** on groceries in 2025.`;
    provider.steps = [
      { toolCalls: [sumByCall(ledger)] },
      async (_req, onEvent) => {
        onEvent({ kind: "token", text: "You spent " });
        await gate;
        return { message: { role: "assistant", content: answer }, cancelled: false };
      },
    ];
    const ctx = await renderPage();
    await ask(ctx, "How much did I spend on groceries in 2025?");

    // Mid-stream: progress line for the tool and the partial text are visible.
    await screen.findByText("Looking up: sum_by");
    await screen.findByText(/You spent/);
    release();

    const strong = await screen.findByText(GROCERIES_DISPLAY, { selector: "strong" });
    expect(strong.closest(".chat-text")?.textContent).toBe(
      `You spent ${GROCERIES_DISPLAY} on groceries in 2025.`,
    );
    expect(screen.queryByText(/did not come from your records/)).toBeNull();
    expect(screen.queryByText("Looking up: sum_by")).toBeNull();

    // Distinct UUID request ids per provider round.
    const ids = provider.requests.map((r) => r.requestId);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f-]{36}$/);

    // How I got this: tool name, ok, and resolved arguments from provenance.query.
    const how = screen.getByText("How I got this").closest("details") as HTMLElement;
    expect(within(how).getByText("sum_by")).toBeTruthy();
    expect(within(how).getByText("ok")).toBeTruthy();
    expect(within(how).getByText("group: none")).toBeTruthy();
    expect(within(how).getByText(/account_paths: .*Groceries/)).toBeTruthy();

    // Sources: 13 grocery transactions (12 monthly + outlier), loaded through the repo.
    await ctx.user.click(screen.getByRole("button", { name: "Sources (13)" }));
    const panel = await screen.findByRole("region", { name: "Sources" });
    await within(panel).findAllByText("2025-12-28");
    expect(within(panel).getAllByText("Corner Market").length).toBeGreaterThanOrEqual(13);
    expect(within(panel).getAllByText("$1,800.00").length).toBeGreaterThan(0);
    expect(within(panel).getAllByText("Expenses:Groceries").length).toBe(13);

    // Persisted: the conversation appears in the sidebar.
    const list = await t.repos.chat.listConversations();
    expect(list).toHaveLength(1);
    expect(await screen.findByRole("button", { name: list[0].title })).toBeTruthy();
  });

  it("warns when an answer contains an amount that did not come from the records", async () => {
    provider.steps = groceriesTurn(ledger, `You spent ${GROCERIES_DISPLAY} plus a fee of $999.00.`);
    const ctx = await renderPage();
    await ask(ctx, "groceries 2025?");
    const alert = await screen.findByText(/did not come from your records/);
    expect(alert.textContent).toBe(
      "Some amounts in this answer did not come from your records: $999.00",
    );
  });

  it("shows the tax disclaimer that is part of the answer", async () => {
    provider.steps = [{ content: "You paid some of it." }];
    const ctx = await renderPage();
    await ask(ctx, "what can I deduct for taxes?");
    expect(await screen.findByText(/It is not tax advice/)).toBeTruthy();
  });

  it("labels the log, describes the composer and returns focus to it after a turn", async () => {
    provider.steps = [{ content: "Done." }];
    const ctx = await renderPage();
    const log = screen.getByRole("log", { name: "Conversation" });
    expect(log.getAttribute("aria-live")).toBe("polite");
    const hint = document.getElementById(ctx.input.getAttribute("aria-describedby") ?? "");
    expect(hint?.textContent).toMatch(/Enter sends/);
    // Send stays enabled when ready; an empty submit just returns focus to the field.
    const send = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
    expect(send.disabled).toBe(false);
    ctx.input.blur();
    await ctx.user.click(send);
    expect(document.activeElement).toBe(ctx.input);
    expect(ctx.input.placeholder).toMatch(/…$/);
    await ask(ctx, "hello");
    await screen.findByText("Done.");
    await waitFor(() => expect(document.activeElement).toBe(ctx.input));
    expect(log.getAttribute("aria-busy")).toBe("false");
  });

  it("Stop cancels the active request id and no further provider round runs", async () => {
    let seen: string | null = null;
    let release: (r: LlmChatResult) => void = () => {};
    provider.steps = [
      (req) =>
        new Promise<LlmChatResult>((resolve) => {
          seen = req.requestId;
          release = resolve;
        }),
      { content: "SHOULD NOT RUN" },
    ];
    const ctx = await renderPage();
    await ask(ctx, "groceries 2025?");
    const stop = await screen.findByRole("button", { name: "Stop" });
    await waitFor(() => expect(seen).not.toBeNull());
    // audit 10#7: the log is keyboard-scrollable and reports busy while a turn streams
    const log = screen.getByRole("log", { name: "Conversation" });
    expect(log.tabIndex).toBe(0);
    expect(log.getAttribute("aria-busy")).toBe("true");
    await ctx.user.click(stop);
    await waitFor(() => expect(provider.cancels).toEqual([seen]));
    release({
      message: { role: "assistant", content: "partial", toolCalls: [sumByCall(ledger)] },
      cancelled: true,
    });
    await screen.findByText("Stopped.");
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop" })).toBeNull());
    expect(provider.requests).toHaveLength(1);
    // Only the user's row was persisted; the partial text is not shown as an answer.
    const [conv] = await t.repos.chat.listConversations();
    const rows = await t.repos.chat.getMessages(conv.id);
    expect(rows.map((r) => r.role)).toEqual(["user"]);
    expect(screen.queryByText("partial")).toBeNull();
  });

  it("Stop before the first request id exists is a no-op", async () => {
    let releaseCreate: () => void = () => {};
    const gate = new Promise<void>((r) => {
      releaseCreate = r;
    });
    const repos = withChat({
      createConversation: async (title, m) => {
        await gate;
        return t.repos.chat.createConversation(title, m);
      },
    });
    provider.steps = [{ content: "Fine." }];
    const ctx = await renderPage(repos);
    await ask(ctx, "hello");
    await ctx.user.click(await screen.findByRole("button", { name: "Stop" }));
    expect(provider.cancels).toEqual([]);
    releaseCreate();
    await screen.findByText("Fine.");
    expect(provider.cancels).toEqual([]);
  });

  it("shows a failed turn's error once and leaves only the user's row", async () => {
    provider.steps = [{ reject: { kind: "unreachable", message: "connection refused" } }];
    const ctx = await renderPage();
    await ask(ctx, "anything");
    await screen.findByText("connection refused");
    expect(screen.getAllByText(/connection refused/)).toHaveLength(1);
    expect(screen.queryByText(/The model could not be reached/)).toBeNull();
    const [conv] = await t.repos.chat.listConversations();
    expect((await t.repos.chat.getMessages(conv.id)).map((r) => r.role)).toEqual(["user"]);
    expect(screen.queryByText("Assistant", { selector: "h2" })).toBeNull();
  });

  it("falls back to a generic message when the error carries no text", async () => {
    provider.steps = [{ reject: new Error("") }];
    const ctx = await renderPage();
    await ask(ctx, "anything");
    expect(await screen.findByText("The assistant could not answer.")).toBeTruthy();
  });

  it("a follow-up that restates an earlier figure passes the figure check", async () => {
    provider.steps = [
      ...groceriesTurn(ledger, `Groceries 2025 were ${GROCERIES_DISPLAY}.`),
      { content: `As I said, ${GROCERIES_DISPLAY} in total.` },
    ];
    const ctx = await renderPage();
    await ask(ctx, "groceries 2025?");
    await screen.findByText(`Groceries 2025 were ${GROCERIES_DISPLAY}.`);
    await ask(ctx, "repeat that");
    await screen.findByText(`As I said, ${GROCERIES_DISPLAY} in total.`);
    expect(screen.queryByText(/did not come from your records/)).toBeNull();

    // History was rebuilt in order user -> tool -> assistant -> (new user).
    const followUp = provider.requests[2].messages;
    expect(followUp.map((m) => m.role)).toEqual(["system", "user", "tool", "assistant", "user"]);
    expect(followUp[2].toolName).toBe("sum_by");
    expect(followUp[2].content).toContain(GROCERIES_DISPLAY);
    expect(followUp[2].content.startsWith('<tool_result name="sum_by">')).toBe(true);
  });

  it("shows a dismissible notice when the book is read-only and keeps the answer in memory", async () => {
    const repos = withChat({
      createConversation: async () => {
        throw new Error("read-only");
      },
    });
    provider.steps = [{ content: "Answer without saving." }];
    const ctx = await renderPage(repos);
    await ask(ctx, "hello");
    expect(
      await screen.findByText(/This chat isn't being saved \(book is read-only\)\./),
    ).toBeTruthy();
    await screen.findByText("Answer without saving.");
    await ctx.user.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText(/This chat isn't being saved/)).toBeNull();
    expect(await t.repos.chat.listConversations()).toEqual([]);
  });

  it("reloads a persisted conversation with its answer, tool calls and sources", async () => {
    provider.steps = groceriesTurn(ledger, `Groceries were ${GROCERIES_DISPLAY}.`);
    const first = await renderPage();
    await ask(first, "groceries 2025?");
    await screen.findByText(`Groceries were ${GROCERIES_DISPLAY}.`);
    cleanup();
    forgetChat(); // a fresh session: pick the conversation from the list rather than auto-restore

    const ctx = await renderPage();
    expect(screen.queryByText(`Groceries were ${GROCERIES_DISPLAY}.`)).toBeNull();
    const [conv] = await t.repos.chat.listConversations();
    await ctx.user.click(await screen.findByRole("button", { name: conv.title }));
    await screen.findByText(`Groceries were ${GROCERIES_DISPLAY}.`);
    expect(screen.getByText("groceries 2025?", { selector: ".chat-user-text" })).toBeTruthy();
    expect(screen.getByText("How I got this")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sources (13)" })).toBeTruthy();
  });

  it("shows natural-sign amounts in Sources for income and liability splits", async () => {
    const conv = await t.repos.chat.createConversation("Natural sign", "qwen3.5:9b");
    await t.repos.chat.appendMessage({ conversationId: conv.id, role: "user", content: "q" });
    const msg = await t.repos.chat.appendMessage({
      conversationId: conv.id,
      role: "assistant",
      content: "a",
    });
    // First salary deposit (checking +5,000.00 / salary -5,000.00 raw) and the first mortgage payment.
    const salaryTx = (
      await t.db.select<{ transaction_id: number }>(
        "SELECT transaction_id FROM splits WHERE account_id = ? ORDER BY id LIMIT 1",
        [ledger.accounts.salary],
      )
    )[0].transaction_id;
    await t.repos.chat.appendToolCall({
      messageId: msg.id,
      toolName: "list_splits",
      args: {},
      result: { ok: true },
      ok: true,
      transactionIds: [salaryTx, ledger.mortgageTxIds[0]],
    });
    const ctx = await renderPage();
    await ctx.user.click(await screen.findByRole("button", { name: "Natural sign" }));
    await ctx.user.click(await screen.findByRole("button", { name: "Sources (2)" }));
    const panel = await screen.findByRole("region", { name: "Sources" });
    await within(panel).findAllByText("Acme Corp");
    const rowFor = (account: string, payee: string): HTMLElement =>
      within(panel)
        .getAllByText(account)
        .map((c) => c.closest("tr") as HTMLElement)
        .find((r) => within(r).queryByText(payee) !== null) as HTMLElement;
    // INCOME salary split is stored -500000 raw; natural sign shows it positive.
    expect(within(rowFor("Income:Salary", "Acme Corp")).getByText("$5,000.00")).toBeTruthy();
    expect(within(rowFor("Assets:Checking", "Acme Corp")).getByText("$5,000.00")).toBeTruthy();
    // LIABILITY mortgage split is stored +150000 raw; natural sign shows it negative.
    expect(
      within(rowFor("Liabilities:Mortgage", "Mortgage Co")).getByText("-$1,500.00"),
    ).toBeTruthy();
    expect(within(panel).queryByText("-$5,000.00")).toBeNull();
  });

  it("deletes a conversation only after an in-page confirmation", async () => {
    const confirmSpy = vi.fn(() => true);
    vi.stubGlobal("confirm", confirmSpy);
    provider.steps = [{ content: "Hi there." }];
    const ctx = await renderPage();
    await ask(ctx, "hello");
    await screen.findByText("Hi there.");
    const [conv] = await t.repos.chat.listConversations();

    await ctx.user.click(await screen.findByRole("button", { name: `Actions for ${conv.title}` }));
    await ctx.user.click(screen.getByRole("menuitem", { name: "Delete" }));
    await ctx.user.click(screen.getByRole("button", { name: "Keep" }));
    expect(await t.repos.chat.listConversations()).toHaveLength(1);
    // The dialog closed: focus is back on the chat's menu, not on the page body.
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: `Actions for ${conv.title}` }),
      ),
    );

    await ctx.user.click(screen.getByRole("button", { name: `Actions for ${conv.title}` }));
    await ctx.user.click(screen.getByRole("menuitem", { name: "Delete" }));
    await ctx.user.click(screen.getByRole("button", { name: "Confirm delete" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: conv.title })).toBeNull());
    expect(await t.repos.chat.listConversations()).toEqual([]);
    expect(screen.queryByText("Hi there.")).toBeNull();
    expect(confirmSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("shows a notice and an empty list when conversations cannot be loaded", async () => {
    const repos = withChat({
      listConversations: async () => {
        throw new Error("db gone");
      },
    });
    await renderPage(repos);
    expect(await screen.findByText("Could not load your conversations.")).toBeTruthy();
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);
  });

  it("caps the Sources panel at 50 transactions with an 'and K more' line", async () => {
    const conv = await t.repos.chat.createConversation("Many sources", "qwen3.5:9b");
    await t.repos.chat.appendMessage({ conversationId: conv.id, role: "user", content: "q" });
    const msg = await t.repos.chat.appendMessage({
      conversationId: conv.id,
      role: "assistant",
      content: "a",
    });
    const ids = Array.from({ length: 60 }, (_, i) => i + 1);
    await t.repos.chat.appendToolCall({
      messageId: msg.id,
      toolName: "list_splits",
      args: {},
      result: { ok: true },
      ok: true,
      transactionIds: ids,
    });
    const spy = vi.spyOn(t.repos.agentQueries, "transactionSplits");
    const ctx = await renderPage();
    await ctx.user.click(await screen.findByRole("button", { name: "Many sources" }));
    await ctx.user.click(await screen.findByRole("button", { name: "Sources (60)" }));
    const panel = await screen.findByRole("region", { name: "Sources" });
    expect(within(panel).getByText("and 10 more")).toBeTruthy();
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(50));
  });

  it("shows run_readonly_sql's SQL and at most 50 result rows inside How I got this", async () => {
    loadAiSettingsMock.mockResolvedValue({ ...DEFAULTS, sqlToolEnabled: true });
    const rows = Array.from({ length: 60 }, (_, i) => [i]);
    createReadonlySqlPortMock.mockReturnValue({
      query: async () => ({ columns: ["n"], rows, truncated: false }),
    });
    const sql = "SELECT n FROM v_ai_splits";
    provider.steps = [
      {
        toolCalls: [{ id: "s1", name: "run_readonly_sql", arguments: { sql, max_rows: 60 } }],
      },
      { content: "Done." },
    ];
    const ctx = await renderPage();
    await ask(ctx, "run sql");
    await screen.findByText("Done.");
    const how = screen.getByText("How I got this").closest("details") as HTMLElement;
    expect(within(how).getByText(sql)).toBeTruthy();
    expect(within(how).getAllByRole("row")).toHaveLength(51); // header + 50 body rows
    expect(within(how).getByText("and 10 more rows")).toBeTruthy();
    expect(createReadonlySqlPortMock).toHaveBeenCalled();
  });

  it("never renders model text as markup", async () => {
    provider.steps = [{ content: '<img src=x onerror="alert(1)"> [x](http://evil.example)' }];
    const ctx = await renderPage();
    await ask(ctx, "hello");
    await screen.findByText(/http:\/\/evil\.example/);
    expect(document.querySelector("img")).toBeNull();
    expect(document.querySelector(".chat-text a")).toBeNull();
  });
});

describe("Ask redesign", () => {
  it("an example fills the composer and focuses it without sending", async () => {
    const ctx = await renderPage();
    await ctx.user.click(screen.getByRole("button", { name: "How do I import a bank statement?" }));
    expect(ctx.input.value).toBe("How do I import a bank statement?");
    expect(document.activeElement).toBe(ctx.input);
    expect(provider.requests).toHaveLength(0);
  });

  it("an Enter that confirms IME text does not send; a plain Enter does", async () => {
    provider.steps = [{ content: "Sent." }];
    const ctx = await renderPage();
    await ctx.user.type(ctx.input, "hello");
    fireEvent.keyDown(ctx.input, { key: "Enter", isComposing: true });
    fireEvent.keyDown(ctx.input, { key: "Enter", keyCode: 229 });
    // A send clears the field at once, so the text still being there means nothing was sent.
    expect(ctx.input.value).toBe("hello");
    fireEvent.keyDown(ctx.input, { key: "Enter", shiftKey: true });
    expect(ctx.input.value).toBe("hello");
    expect(provider.requests).toHaveLength(0);
    await ctx.user.keyboard("{Enter}");
    await screen.findByText("Sent.");
    expect(provider.requests).toHaveLength(1);
  });

  it("the chat list is closed behind Chats on narrow windows and Escape returns focus", async () => {
    provider.steps = [{ content: "Hi." }];
    const ctx = await renderPage();
    await ask(ctx, "hello");
    await screen.findByText("Hi.");
    const toggle = screen.getByRole("button", { name: "Chats" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    const panelId = toggle.getAttribute("aria-controls") as string;
    expect(document.getElementById(panelId)?.className).not.toContain("chat-sidebar-open");
    await ctx.user.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(document.getElementById(panelId)?.className).toContain("chat-sidebar-open");
    await ctx.user.click(screen.getByRole("button", { name: "New chat" }));
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(ctx.input);

    await ctx.user.click(toggle);
    await ctx.user.click(screen.getByRole("searchbox", { name: "Search chats" }));
    await ctx.user.keyboard("{Escape}");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggle);
  });

  it("renames a chat through the repository; a failure keeps the title", async () => {
    provider.steps = [{ content: "Hi." }];
    const ctx = await renderPage();
    await ask(ctx, "hello");
    await screen.findByText("Hi.");
    await ctx.user.click(await screen.findByRole("button", { name: "Actions for hello" }));
    await ctx.user.click(screen.getByRole("menuitem", { name: "Rename" }));
    const field = screen.getByRole("textbox", { name: "Chat name" });
    await ctx.user.clear(field);
    await ctx.user.type(field, "Greeting{Enter}");
    expect(await screen.findByRole("button", { name: "Greeting" })).toBeTruthy();
    const [conv] = await t.repos.chat.listConversations();
    expect(conv.title).toBe("Greeting");

    vi.spyOn(t.repos.chat, "renameConversation").mockRejectedValue(new Error("read-only"));
    await ctx.user.click(screen.getByRole("button", { name: "Actions for Greeting" }));
    await ctx.user.click(screen.getByRole("menuitem", { name: "Rename" }));
    await ctx.user.type(screen.getByRole("textbox", { name: "Chat name" }), " again{Enter}");
    expect(await screen.findByText("Could not rename the chat.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Greeting" })).toBeTruthy();
  });

  /** A log whose scroll metrics are scripted: jsdom has no layout. */
  function scriptLog(log: HTMLElement) {
    const state = { top: 0 };
    Object.defineProperty(log, "scrollHeight", { configurable: true, get: () => 1000 });
    Object.defineProperty(log, "clientHeight", { configurable: true, get: () => 200 });
    Object.defineProperty(log, "scrollTop", {
      configurable: true,
      get: () => state.top,
      set: (v: number) => {
        state.top = v;
      },
    });
    return state;
  }

  it("follows new text at the bottom, stays put when scrolled up and jumps on request", async () => {
    let release: (r: LlmChatResult) => void = () => {};
    provider.steps = [
      { content: "First." },
      () =>
        new Promise<LlmChatResult>((resolve) => {
          release = resolve;
        }),
    ];
    const ctx = await renderPage();
    const log = screen.getByRole("log", { name: "Conversation" });
    const scroll = scriptLog(log);
    await ask(ctx, "one");
    await screen.findByText("First.");
    expect(scroll.top).toBe(1000); // at the bottom: followed
    expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();

    await ask(ctx, "two");
    await screen.findByRole("button", { name: "Stop" });
    scroll.top = 100; // the reader scrolls up while the answer is coming
    fireEvent.scroll(log);
    release({ message: { role: "assistant", content: "Second." }, cancelled: false });
    await screen.findByText("Second.");
    expect(scroll.top).toBe(100); // the reader was not moved
    const jump = await screen.findByRole("button", { name: "Jump to latest" });
    await ctx.user.click(jump);
    expect(scroll.top).toBe(1000);
    expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();
  });

  it("sending brings your own question into view", async () => {
    provider.steps = [{ content: "First." }, { content: "Second." }];
    const ctx = await renderPage();
    const log = screen.getByRole("log", { name: "Conversation" });
    const scroll = scriptLog(log);
    await ask(ctx, "one");
    await screen.findByText("First.");
    scroll.top = 100;
    fireEvent.scroll(log);
    await screen.findByRole("button", { name: "Jump to latest" });
    await ctx.user.type(ctx.input, "two");
    scroll.top = 100;
    await ctx.user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(scroll.top).toBe(1000));
    await screen.findByText("Second.");
    expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();
  });

  it("a first answer that gets a stored id does not move a reader who scrolled up", async () => {
    let release: (r: LlmChatResult) => void = () => {};
    provider.steps = [
      () =>
        new Promise<LlmChatResult>((resolve) => {
          release = resolve;
        }),
    ];
    const ctx = await renderPage();
    const log = screen.getByRole("log", { name: "Conversation" });
    const scroll = scriptLog(log);
    await ask(ctx, "first question");
    await screen.findByRole("button", { name: "Stop" });
    scroll.top = 100;
    fireEvent.scroll(log);
    release({ message: { role: "assistant", content: "Stored answer." }, cancelled: false });
    await screen.findByText("Stored answer.");
    await screen.findByRole("button", { name: "first question" }); // the chat now has an id
    expect(scroll.top).toBe(100);
  });

  it("the welcome starts at its top, also after New chat", async () => {
    provider.steps = [{ content: "Hi." }];
    const ctx = await renderPage();
    const log = screen.getByRole("log", { name: "Conversation" });
    const scroll = scriptLog(log);
    await ask(ctx, "hello");
    await screen.findByText("Hi.");
    expect(scroll.top).toBe(1000);
    await ctx.user.click(screen.getByRole("button", { name: "New chat" }));
    await screen.findByRole("heading", { name: "Ask a question about your books" });
    expect(scroll.top).toBe(0);
  });

  it("shows the setup sentence once: inside the welcome, as a banner once a chat is open", async () => {
    llmStatusMock.mockResolvedValue({
      reachable: false,
      version: null,
      baseUrl: DEFAULTS.baseUrl,
      localOnly: "unknown",
      error: "refused",
    });
    render(<ChatPage repos={t.repos} />);
    const sentence = /The assistant needs a local Ollama model/;
    expect(await screen.findAllByText(sentence)).toHaveLength(1);
    expect(screen.getByRole("heading", { name: "Set up Ask" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Importing your data" })).toBeTruthy();
  });

  it("shows the setup sentence as a banner when a chat is open", async () => {
    const repos = t.repos;
    llmStatusMock.mockResolvedValue({
      reachable: false,
      version: null,
      baseUrl: DEFAULTS.baseUrl,
      localOnly: "unknown",
      error: "refused",
    });
    const msg = await repos.chat.createConversation("Has messages", null);
    await repos.chat.appendMessage({ conversationId: msg.id, role: "user", content: "hi" });
    render(<ChatPage repos={repos} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Has messages" }));
    await screen.findByText("hi");
    expect(screen.getAllByText(/The assistant needs a local Ollama model/)).toHaveLength(1);
    expect(screen.queryByRole("heading", { name: "Set up Ask" })).toBeNull();
  });

  it("closes the narrow chat list with Escape on the Chats button and with an outside click", async () => {
    const ctx = await renderPage();
    const toggle = screen.getByRole("button", { name: "Chats" });
    await ctx.user.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(toggle);
    await ctx.user.keyboard("{Escape}");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    await ctx.user.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    await ctx.user.click(ctx.input);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    await ctx.user.click(toggle);
    await ctx.user.click(screen.getByRole("button", { name: "New chat" }));
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("keeping a delete does not count as a click outside the narrow list", async () => {
    provider.steps = [{ content: "Hi." }];
    const ctx = await renderPage();
    await ask(ctx, "hello");
    await screen.findByText("Hi.");
    const [conv] = await t.repos.chat.listConversations();
    const toggle = screen.getByRole("button", { name: "Chats" });
    await ctx.user.click(toggle);
    await ctx.user.click(await screen.findByRole("button", { name: `Actions for ${conv.title}` }));
    await ctx.user.click(screen.getByRole("menuitem", { name: "Delete" }));
    await ctx.user.click(screen.getByRole("button", { name: "Keep" }));
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
  });

  it("confirming a delete of another chat keeps the narrow list open and focuses New chat", async () => {
    provider.steps = [{ content: "First reply." }, { content: "Second reply." }];
    const ctx = await renderPage();
    await ask(ctx, "first question");
    await screen.findByText("First reply.");
    await ctx.user.click(screen.getByRole("button", { name: "New chat" }));
    await ask(ctx, "second question");
    await screen.findByText("Second reply.");
    const other = (await t.repos.chat.listConversations()).find((c) => c.title.includes("first"));
    expect(other).toBeTruthy();
    const toggle = screen.getByRole("button", { name: "Chats" });
    await ctx.user.click(toggle);
    await ctx.user.click(
      await screen.findByRole("button", { name: `Actions for ${other!.title}` }),
    );
    await ctx.user.click(screen.getByRole("menuitem", { name: "Delete" }));
    await ctx.user.click(screen.getByRole("button", { name: "Confirm delete" }));
    await waitFor(async () => expect(await t.repos.chat.listConversations()).toHaveLength(1));
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "New chat" })),
    );
  });

  it("opening a chat from the narrow list leaves focus on the composer", async () => {
    provider.steps = [{ content: "Hi." }];
    const ctx = await renderPage();
    await ask(ctx, "hello");
    await screen.findByText("Hi.");
    await ctx.user.click(screen.getByRole("button", { name: "New chat" }));
    await ctx.user.click(screen.getByRole("button", { name: "Chats" }));
    await ctx.user.click(await screen.findByRole("button", { name: "hello" }));
    await screen.findByText("Hi.");
    await waitFor(() => expect(document.activeElement).toBe(ctx.input));
  });

  describe("ledger write tools per turn", () => {
    const ledgerNames = (i: number) =>
      (provider.requests[i].tools ?? [])
        .map((x) => x.name)
        .filter((n) => n.startsWith("ledger_prepare_"));

    it("offers none for a read-only question and both for a write request", async () => {
      provider.steps = [{ content: "Here." }, { content: "Ok." }];
      const ctx = await renderPage();
      await ask(ctx, "What did I spend on groceries last year?");
      await screen.findByText("Here.");
      expect(ledgerNames(0)).toEqual([]);
      expect((provider.requests[0].tools ?? []).length).toBeGreaterThan(5);
      await ask(ctx, "Please add a $20 payment to Corner Store");
      await screen.findByText("Ok.");
      expect(ledgerNames(1)).toEqual([
        "ledger_prepare_create_account",
        "ledger_prepare_add_transaction",
      ]);
    });
  });
});
