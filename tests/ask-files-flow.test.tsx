// @vitest-environment jsdom
/**
 * Ask page flows with attached files over a real temp book and a fake model provider, plus the
 * Clarify-model "(not installed)" mark in the AI settings. Every value is invented.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type {
  LlmChatRequest,
  LlmChatResult,
  LlmModelInfo,
  LlmProvider,
  LlmStreamEvent,
} from "../src/core";
import type { AiSettings } from "../src/ai-settings";
import type { AskFileDeps, AskFileOptions } from "../src/ask-files";
import { openTestDb, type TestDb } from "./support/test-db";

type Step = string | Error;

class FakeProvider implements LlmProvider {
  requests: LlmChatRequest[] = [];
  steps: Step[] = [];
  async chat(req: LlmChatRequest, onEvent: (e: LlmStreamEvent) => void): Promise<LlmChatResult> {
    void onEvent;
    this.requests.push(req);
    const step = this.steps.shift();
    if (step === undefined) throw new Error("fake provider script exhausted");
    if (step instanceof Error) throw step;
    return { message: { role: "assistant", content: step }, cancelled: false };
  }
  async cancel(): Promise<void> {}
}

const ASK = "ask-model:9b";
const SMALL = "small-model:1b";
const model = (name: string, capabilities: string[]): LlmModelInfo => ({
  name,
  digest: name,
  sizeBytes: 1e9,
  capabilities,
  contextLength: null,
  parameterSize: null,
  quantization: null,
  family: null,
  license: null,
  remote: false,
});

let settings: AiSettings;
let models: LlmModelInfo[];
let provider: FakeProvider;
let t: TestDb;
const pick = vi.fn<() => Promise<string[]>>();
const files = new Map<string, string>();
/** The real reader runs; only the bytes come from here. */
function fileDeps(): AskFileDeps {
  return {
    readBytes: async (path) => new TextEncoder().encode(files.get(path) ?? ""),
    readWorkbook: async () => {
      throw new Error("no workbook here");
    },
    pdf: {} as AskFileDeps["pdf"],
  };
}
const listModels = vi.fn<(url: string) => Promise<LlmModelInfo[]>>();

vi.mock("../src/llm-bridge", () => ({
  llmStatus: async () => ({
    reachable: true,
    version: "0",
    baseUrl: "",
    localOnly: "on",
    error: null,
  }),
  llmListModels: (url: string) => listModels(url),
  llmLoadedModels: async () => [],
  hardwareProfile: async () => ({}),
  createOllamaProvider: () => provider,
  createReadonlySqlPort: () => null,
}));
vi.mock("../src/ai-settings", async () => ({
  ...(await vi.importActual<typeof import("../src/ai-settings")>("../src/ai-settings")),
  loadAiSettings: async () => settings,
}));
vi.mock("../src/ask-files", async () => ({
  ...(await vi.importActual<typeof import("../src/ask-files")>("../src/ask-files")),
  pickAskFiles: () => pick(),
  readAskFile: async (path: string, o: AskFileOptions) =>
    (await vi.importActual<typeof import("../src/ask-files")>("../src/ask-files")).readAskFile(
      path,
      { ...o, deps: fileDeps() },
    ),
}));

import { AiSettingsSection } from "../src/pages/AiSettingsSection";
import { ChatPage } from "../src/pages/ChatPage";
import { forgetChat } from "../src/pages/chat-session";

beforeEach(() => {
  forgetChat();
  t = openTestDb();
  provider = new FakeProvider();
  models = [model(ASK, ["completion", "tools"]), model(SMALL, ["completion"])];
  listModels.mockReset();
  listModels.mockImplementation(async () => models);
  settings = {
    baseUrl: "http://127.0.0.1:11434",
    primaryModel: ASK,
    numCtx: 16384,
    sqlToolEnabled: false,
    clarifyModel: SMALL,
  };
  pick.mockReset();
  files.clear();
});
afterEach(() => {
  cleanup();
  t.close();
});

const composer = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Your question" });
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });

describe("Ask with an attached file", () => {
  const MARKER = "zq-marker-7731";
  const FILE_TEXT = `Date,Item,Amount\n2031-05-01,Fern Cafe,45.10\n2031-05-02,Moss Market,12.00\n${MARKER}\n`;
  const PROMPT = "Which item do you mean?";
  const ASKS = JSON.stringify({
    action: "ask",
    prompt: PROMPT,
    choices: ["Fern Cafe", "Moss Market"],
  });

  it("clarifies with a choice, survives an empty first reply, answers from the file and stores only names", async () => {
    const user = userEvent.setup();
    render(<ChatPage repos={t.repos} />);
    await waitFor(() => expect(composer().disabled).toBe(false));
    pick.mockResolvedValueOnce(["/x/may-items.csv"]);
    files.set("/x/may-items.csv", FILE_TEXT);
    await user.click(button("Attach files"));
    await screen.findByText("may-items.csv");

    // Clarify asks, the Ask model's first reply is empty, the second one answers.
    provider.steps = [ASKS, "", "You spent $45.10 at Fern Cafe on 2031-05-01."];
    await user.type(composer(), "what did I pay there?");
    await user.click(button("Send"));
    await user.click(
      await within(await screen.findByRole("group", { name: PROMPT })).findByRole("button", {
        name: "Fern Cafe",
      }),
    );
    await screen.findByText("You spent $45.10 at Fern Cafe on 2031-05-01.");

    // Precondition: the empty reply really happened and the file went to the model, not the clarify step.
    const askRequests = provider.requests.filter((r) => r.model === ASK);
    expect(askRequests).toHaveLength(2);
    expect(askRequests[0].messages.at(-1)!.content).toContain("45.10");
    expect(provider.requests[0].model).toBe(SMALL);
    expect(provider.requests[0].messages.map((m) => m.content).join("\n")).not.toContain("45.10");
    // The figure comes from the file, so there is no warning.
    expect(screen.queryByText(/did not come from your records/)).toBeNull();
    expect(screen.queryByText(/cannot be checked against your books/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();

    // Stored chat: the question, the file name and the answer.
    const [conv] = await t.repos.chat.listConversations();
    const rows = await t.repos.chat.getMessages(conv.id);
    expect(rows.map((r) => r.role)).toEqual(["user", "assistant"]);
    expect(rows[0].content).toContain("what did I pay there?");
    expect(rows[0].content).toContain("may-items.csv");
    expect(rows[1].content).toBe("You spent $45.10 at Fern Cafe on 2031-05-01.");

    // The marker the model did not repeat is in no table at all.
    const tables = await t.db.select<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
      [],
    );
    expect(tables.length).toBeGreaterThan(5);
    for (const { name } of tables) {
      const dump = JSON.stringify(await t.db.select(`SELECT * FROM "${name}"`, []));
      expect(dump, `table ${name}`).not.toContain(MARKER);
      expect(dump, `table ${name}`).not.toContain("Moss Market");
    }
  });
});

describe("Clarify model marked (not installed)", () => {
  beforeEach(() => {
    settings = { ...settings, clarifyModel: "gone:3b" };
  });
  const clarifySelect = () => screen.getByLabelText("Clarify model") as HTMLSelectElement;
  const selectedText = () => clarifySelect().selectedOptions[0]!.textContent;

  it("is absent while a probe runs and after a model-list error, and present once the list is known", async () => {
    const user = userEvent.setup();
    render(<AiSettingsSection />);
    await screen.findByLabelText("Clarify model");
    await waitFor(() => expect(selectedText()).toBe("gone:3b (not installed)"));

    // A new probe: the list is cleared and pending, so the mark goes away.
    let finish: (m: LlmModelInfo[]) => void = () => {};
    listModels.mockImplementationOnce(() => new Promise((r) => (finish = r)));
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    await screen.findByRole("button", { name: "Checking…" });
    expect(clarifySelect().value).toBe("gone:3b");
    expect(selectedText()).toBe("gone:3b");
    finish(models);
    await waitFor(() => expect(selectedText()).toBe("gone:3b (not installed)"));

    // A failing list: the model's absence is unknown, so the mark stays away.
    listModels.mockRejectedValueOnce(new Error("list failed"));
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    await screen.findByText("list failed");
    expect(clarifySelect().value).toBe("gone:3b");
    expect(selectedText()).toBe("gone:3b");
  });
});
