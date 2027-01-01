// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type {
  LlmChatRequest,
  LlmChatResult,
  LlmModelInfo,
  LlmProvider,
  LlmStreamEvent,
  Repositories,
} from "../src/core";
import type { AiSettings } from "../src/ai-settings";
import type { AskFileOptions, ReadAskFileResult } from "../src/ask-files";
import { openTestDb, type TestDb } from "./support/test-db";

type Step = string | Error | ((req: LlmChatRequest) => Promise<string>);

/** Scripted provider; clarify requests are the ones with a JSON `format`. */
class FakeProvider implements LlmProvider {
  requests: LlmChatRequest[] = [];
  cancels: string[] = [];
  steps: Step[] = [];
  async chat(req: LlmChatRequest, onEvent: (e: LlmStreamEvent) => void): Promise<LlmChatResult> {
    void onEvent;
    this.requests.push(req);
    const step = this.steps.shift();
    if (step === undefined) throw new Error("fake provider script exhausted");
    if (step instanceof Error) throw step;
    const content = typeof step === "string" ? step : await step(req);
    return { message: { role: "assistant", content }, cancelled: false };
  }
  async cancel(id: string): Promise<void> {
    this.cancels.push(id);
  }
}

const ASK = "ask-model:9b";
const SMALL = "small-model:1b";
const model = (name: string, capabilities: string[], remote = false): LlmModelInfo => ({
  name,
  digest: name,
  sizeBytes: 1e9,
  capabilities,
  contextLength: null,
  parameterSize: null,
  quantization: null,
  family: null,
  license: null,
  remote,
});

let settings: AiSettings;
let models: LlmModelInfo[];
let provider: FakeProvider;
let t: TestDb;
const pick = vi.fn<() => Promise<string[]>>();
const read = vi.fn<(path: string, o: AskFileOptions) => Promise<ReadAskFileResult>>();

vi.mock("../src/llm-bridge", () => ({
  llmStatus: async () => ({
    reachable: true,
    version: "0",
    baseUrl: "",
    localOnly: "on",
    error: null,
  }),
  llmListModels: async () => models,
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
  readAskFile: (path: string, o: AskFileOptions) => read(path, o),
}));

import { ChatPage } from "../src/pages/ChatPage";
import { forgetChat } from "../src/pages/chat-session";

beforeEach(() => {
  forgetChat();
  t = openTestDb();
  provider = new FakeProvider();
  models = [model(ASK, ["completion", "tools"]), model(SMALL, ["completion", "thinking"])];
  settings = {
    baseUrl: "http://127.0.0.1:11434",
    primaryModel: ASK,
    numCtx: 16384,
    sqlToolEnabled: false,
  };
  pick.mockReset();
  read.mockReset();
});
afterEach(() => {
  cleanup();
  t.close();
  vi.restoreAllMocks();
});

const composer = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Your question" });
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
const lastUser = (i: number) => provider.requests[i].messages.at(-1)!;

async function renderPage(repos: Repositories = t.repos) {
  const user = userEvent.setup();
  const view = render(<ChatPage repos={repos} />);
  await waitFor(() => expect(composer().disabled).toBe(false));
  return { user, view };
}
async function ask(user: ReturnType<typeof userEvent.setup>, text: string) {
  await user.type(composer(), text);
  await user.click(button("Send"));
}
async function storedRows() {
  const [conv] = await t.repos.chat.listConversations();
  return conv ? t.repos.chat.getMessages(conv.id) : [];
}

const PROMPT = "Which year do you mean?";
const ASKS = JSON.stringify({ action: "ask", prompt: PROMPT, choices: ["This year", "Last year"] });
const proceeds = (interpretation: string) => JSON.stringify({ action: "proceed", interpretation });
const isClarify = (r: LlmChatRequest) => r.format !== undefined;

describe("without a clarify model", () => {
  it.each([undefined, null, ""])("sends only the plain question (%j)", async (clarifyModel) => {
    settings.clarifyModel = clarifyModel;
    const { user } = await renderPage();
    provider.steps = ["Answer."];
    await ask(user, "how much?");
    await screen.findByText("Answer.");
    expect(provider.requests).toHaveLength(1);
    expect(isClarify(provider.requests[0])).toBe(false);
    expect(lastUser(0).content).toBe("how much?");
    expect(screen.queryByText(/Understood as/)).toBeNull();
  });

  it("never sends the question to a model that is not on this computer", async () => {
    settings.clarifyModel = SMALL;
    models = [model(ASK, ["completion", "tools"]), model(SMALL, ["completion"], true)];
    const { user } = await renderPage();
    provider.steps = ["Answer."];
    await ask(user, "how much?");
    await screen.findByText("Answer.");
    expect(provider.requests.map((r) => r.model)).toEqual([ASK]);
  });
});

describe("with a clarify model", () => {
  beforeEach(() => {
    settings.clarifyModel = SMALL;
  });

  it("proceeds with a one-line interpretation shown above the answer", async () => {
    let release: (s: string) => void = () => {};
    const { user } = await renderPage();
    provider.steps = [() => new Promise((r) => (release = r)), "Answer."];
    await ask(user, "food?");
    expect(await screen.findByText("Understanding your question…")).toBeTruthy();
    expect(provider.requests[0].model).toBe(SMALL);
    expect(provider.requests[0].think).toBe(false); // the clarify model's own capabilities
    release(proceeds("Total food\n<b>spending</b>"));
    const answer = await screen.findByText("Answer.");
    const note = screen.getByText("Understood as: Total food <b>spending</b>");
    expect(note.textContent).not.toContain("\n");
    expect(note.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(provider.requests[1].model).toBe(ASK);
    expect(lastUser(1).content).toContain("Interpretation of the question: Total food");
    expect((await storedRows())[0].content).toBe("food?");
  });

  it("gives the clarify model recent messages and file names, never file content", async () => {
    const { user } = await renderPage();
    pick.mockResolvedValueOnce(["/x/kite.csv"]);
    read.mockResolvedValue({
      ok: true,
      attachment: {
        id: "k",
        name: "kite.csv",
        kind: "text",
        text: "kite-marker",
        images: [],
        note: null,
      },
    });
    await user.click(button("Attach files"));
    await screen.findByText("kite.csv");
    provider.steps = [proceeds(""), "One.", proceeds(""), "Two."];
    await ask(user, "first");
    await screen.findByText("One.");
    await ask(user, "second");
    await screen.findByText("Two.");
    const content = lastUser(2).content;
    expect(content).toContain("user: first");
    expect(content).toContain("assistant: One.");
    expect(content).toContain("kite.csv");
    expect(content).not.toContain("kite-marker");
    expect(content.match(/second/g)).toHaveLength(1);
    expect(lastUser(3).content).toContain("kite-marker");
  });

  it.each([["not json"], [new Error("no such model")]])(
    "continues silently when the step is skipped (%s)",
    async (step) => {
      const { user } = await renderPage();
      provider.steps = [step, "Answer."];
      await ask(user, "food?");
      await screen.findByText("Answer.");
      expect(lastUser(1).content).toBe("food?");
      expect(screen.queryByText(/Understood as/)).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
    },
  );

  it("asks with one button per choice, focuses the first and uses the chosen text", async () => {
    const { user } = await renderPage();
    provider.steps = [ASKS, "Answer."];
    await ask(user, "food?");
    const card = await screen.findByRole("group", { name: PROMPT });
    expect(
      within(card)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["This year", "Last year", "Use my question as written"]);
    await waitFor(() => expect(document.activeElement).toBe(button("This year")));
    expect(screen.getByText("The assistant has a question for you.").getAttribute("role")).toBe(
      "status",
    );
    expect(provider.requests).toHaveLength(1);
    await user.click(button("Last year"));
    await screen.findByText("Answer.");
    expect(screen.getByText("Understood as: Last year")).toBeTruthy();
    expect(screen.queryByRole("group", { name: PROMPT })).toBeNull();
    expect(lastUser(1).content).toBe("food?\nInterpretation of the question: Last year");
    expect(provider.requests.filter(isClarify)).toHaveLength(1);
    expect((await storedRows()).map((r) => r.content)).toEqual(["food?", "Answer."]);
  });

  it("IMP-B47: choosing a card answer clears text typed in the question box", async () => {
    const { user } = await renderPage();
    provider.steps = [ASKS, "Answer."];
    await ask(user, "food?");
    await screen.findByRole("group", { name: PROMPT });
    await user.type(composer(), "half-typed words");
    await user.click(button("Last year"));
    await screen.findByText("Answer.");
    expect(composer().value).toBe("");
  });

  it("uses the question as written", async () => {
    const { user } = await renderPage();
    provider.steps = [ASKS, "Answer."];
    await ask(user, "food?");
    await user.click(await screen.findByRole("button", { name: "Use my question as written" }));
    await screen.findByText("Answer.");
    expect(lastUser(1).content).toBe("food?");
    expect(screen.queryByText(/Understood as/)).toBeNull();
  });

  it("accepts an answer typed in the composer", async () => {
    const { user } = await renderPage();
    provider.steps = [ASKS, "Answer."];
    await ask(user, "food?");
    await screen.findByRole("group", { name: PROMPT });
    await ask(user, "since March");
    await screen.findByText("Answer.");
    expect(lastUser(1).content).toBe("food?\nInterpretation of the question: since March");
    expect(document.querySelectorAll(".chat-user-text")).toHaveLength(1);
    expect(provider.requests.filter(isClarify)).toHaveLength(1);
  });

  it("Try again keeps the interpretation and does not clarify again", async () => {
    const { user } = await renderPage();
    provider.steps = [ASKS, new Error("gone"), "Answer."];
    await ask(user, "food?");
    await user.click(await screen.findByRole("button", { name: "Last year" }));
    await user.click(await screen.findByRole("button", { name: "Try again" }));
    await screen.findByText("Answer.");
    expect(provider.requests.filter(isClarify)).toHaveLength(1);
    expect(lastUser(2).content).toContain("Interpretation of the question: Last year");
  });

  it("Stop while clarifying cancels it and gives the question back", async () => {
    const { user } = await renderPage();
    provider.steps = [() => new Promise(() => {}), "SHOULD NOT RUN"];
    await ask(user, "food?");
    await screen.findByText("Understanding your question…");
    await user.click(button("Stop"));
    await screen.findByText("Stopped.");
    expect(provider.cancels).toEqual([provider.requests[0].requestId]);
    expect(provider.requests).toHaveLength(1);
    expect(composer().value).toBe("food?");
    expect(document.querySelectorAll(".chat-user-text")).toHaveLength(0);
    expect(await storedRows()).toEqual([]);
  });

  it("New chat closes an open card and gives the question back", async () => {
    const { user } = await renderPage();
    provider.steps = [ASKS, proceeds(""), "Answer."];
    await ask(user, "food?");
    await screen.findByRole("group", { name: PROMPT });
    await user.click(button("New chat"));
    expect(screen.queryByRole("group", { name: PROMPT })).toBeNull();
    expect(document.querySelectorAll(".chat-user-text")).toHaveLength(0);
    expect(composer().value).toBe("food?");
    await user.click(button("Send"));
    await screen.findByText("Answer.");
    expect(lastUser(2).content).toBe("food?");
  });

  it.each(["Other chat", "first"])(
    "opening a chat (%s) with the card open gives the question back",
    async (target) => {
      const other = await t.repos.chat.createConversation("Other chat", ASK);
      await t.repos.chat.appendMessage({ conversationId: other.id, role: "user", content: "old" });
      const { user } = await renderPage();
      provider.steps = [proceeds(""), "One.", ASKS];
      await ask(user, "first");
      await screen.findByText("One.");
      await ask(user, "food?");
      await screen.findByRole("group", { name: PROMPT });
      await user.click(button(target));
      await screen.findByText(target === "first" ? "One." : "old");
      expect(screen.queryByRole("group", { name: PROMPT })).toBeNull();
      expect(composer().value).toBe("food?");
    },
  );

  it("puts the question back in the composer when the page closes with the card open", async () => {
    const { user, view } = await renderPage();
    provider.steps = [proceeds(""), "One.", ASKS];
    await ask(user, "first");
    await screen.findByText("One.");
    await ask(user, "second question");
    await screen.findByRole("group", { name: PROMPT });
    view.unmount();
    await renderPage();
    await screen.findByText("One.");
    expect(composer().value).toBe("second question");
  });

  it("New chat keeps text typed while the card is open, after the question", async () => {
    const { user } = await renderPage();
    provider.steps = [ASKS];
    await ask(user, "food?");
    await screen.findByRole("group", { name: PROMPT });
    await user.type(composer(), "since March");
    await user.click(button("New chat"));
    expect(composer().value).toBe("food?\nsince March");
    await user.click(button("New chat")); // no card any more: nothing is added twice
    expect(composer().value).toBe("food?\nsince March");
  });

  it("closing the page keeps text typed while the card is open", async () => {
    const { user, view } = await renderPage();
    provider.steps = [ASKS];
    await ask(user, "food?");
    await screen.findByRole("group", { name: PROMPT });
    await user.type(composer(), "since March");
    view.unmount();
    await renderPage();
    expect(composer().value).toBe("food?\nsince March");
  });

  it("never gives the clarify model the text of an empty answer", async () => {
    const { user } = await renderPage();
    provider.steps = [proceeds(""), "", "", "", proceeds(""), "Answer."];
    await ask(user, "first");
    await screen.findByText(/No answer was produced/);
    await ask(user, "second");
    await screen.findByText("Answer.");
    expect(isClarify(provider.requests[4])).toBe(true);
    expect(lastUser(4).content).toContain("user: first");
    expect(lastUser(4).content).not.toContain("No answer was produced");
  });

  it("holds the card while the model cannot read an attached image, then focuses it", async () => {
    const vision = [model(ASK, ["completion", "tools", "vision"]), model(SMALL, ["completion"])];
    models = vision;
    const { user, view } = await renderPage();
    pick.mockResolvedValueOnce(["/x/pic.png"]);
    read.mockResolvedValue({
      ok: true,
      attachment: {
        id: "p",
        name: "pic.png",
        kind: "image",
        text: null,
        images: ["aW1n"],
        note: null,
      },
    });
    await user.click(button("Attach files"));
    await screen.findByText("pic.png");
    let release: (s: string) => void = () => {};
    provider.steps = [() => new Promise((r) => (release = r)), "Answer."];
    await ask(user, "food?");
    await screen.findByText("Understanding your question…");
    view.rerender(<ChatPage repos={t.repos} active={false} />);
    models = [model(ASK, ["completion", "tools"]), model(SMALL, ["completion"])];
    view.rerender(<ChatPage repos={t.repos} active={true} />);
    await screen.findByText("The current model cannot read images.");
    release(ASKS);
    const card = await screen.findByRole("group", { name: PROMPT });
    for (const b of within(card).getAllByRole<HTMLButtonElement>("button")) {
      expect(b.disabled).toBe(true);
      expect(document.getElementById(b.getAttribute("aria-describedby")!)!.textContent).toContain(
        "Remove the marked files, or choose a model that reads images in Settings.",
      );
    }
    await user.type(composer(), "since March{Enter}");
    expect(provider.requests).toHaveLength(1);
    expect(composer().value).toBe("since March");
    view.rerender(<ChatPage repos={t.repos} active={false} />);
    models = vision;
    view.rerender(<ChatPage repos={t.repos} active={true} />);
    await waitFor(() => expect(document.activeElement).toBe(button("This year")));
    await user.click(button("Last year"));
    await screen.findByText("Answer.");
    expect(lastUser(1).images).toEqual(["aW1n"]);
  });

  it("stops the turn when the page closes while clarifying (UXP-B18)", async () => {
    let release: (s: string) => void = () => {};
    const { user, view } = await renderPage();
    provider.steps = [() => new Promise((r) => (release = r)), "Background answer."];
    await ask(user, "food?");
    await screen.findByText("Understanding your question…");
    view.unmount();
    release(ASKS);
    await new Promise((r) => setTimeout(r, 50));
    // Nobody is watching: the question is not answered in the background, and nothing is stored.
    expect(provider.requests).toHaveLength(1);
    expect(await storedRows()).toEqual([]);
  });
});

describe("model capabilities", () => {
  it("gives the Ask model's own capabilities to the turn", async () => {
    models = [model(ASK, ["completion", "tools", "thinking"]), model(SMALL, ["completion"])];
    settings.clarifyModel = SMALL;
    const { user } = await renderPage();
    provider.steps = [proceeds(""), "", "Answer."];
    await ask(user, "food?");
    await screen.findByText("Answer.");
    expect(provider.requests[0].think).toBeUndefined();
    expect(provider.requests[2].think).toBe(false); // retry after an empty reply
  });
});

describe("settings changed in another tab", () => {
  const page = (active: boolean) => <ChatPage repos={t.repos} active={active} />;
  const turnOnClarifyAndVision = () => {
    settings = { ...settings, clarifyModel: SMALL };
    models = [model(ASK, ["completion", "tools", "vision"]), model(SMALL, ["completion"])];
  };

  it("are read again when the page becomes active", async () => {
    const { user, view } = await renderPage();
    view.rerender(page(false));
    turnOnClarifyAndVision();
    view.rerender(page(true));
    pick.mockResolvedValue(["/x/a.txt"]);
    read.mockResolvedValue({ ok: false, name: "a.txt", message: "a.txt is empty." });
    await waitFor(async () => {
      await user.click(button("Attach files"));
      expect(read.mock.lastCall?.[1].visionAvailable).toBe(true);
    });
    provider.steps = [proceeds("Food total"), "Answer."];
    await ask(user, "food?");
    await screen.findByText("Answer.");
    expect(provider.requests.map((r) => r.model)).toEqual([SMALL, ASK]);
  });

  it("keep an open card, but unusable, while no model is available", async () => {
    settings.clarifyModel = SMALL;
    const { user, view } = await renderPage();
    provider.steps = [ASKS, "Answer."];
    await ask(user, "food?");
    await screen.findByRole("group", { name: PROMPT });
    const installed = models;
    view.rerender(page(false));
    models = [];
    view.rerender(page(true));
    await waitFor(() => expect(button("Last year").disabled).toBe(true));
    view.rerender(page(false));
    models = installed;
    view.rerender(page(true));
    await waitFor(() => expect(button("Last year").disabled).toBe(false));
    await user.click(button("Last year"));
    await screen.findByText("Answer.");
  });

  it("do not change a question that is already running", async () => {
    settings.clarifyModel = SMALL;
    const { user, view } = await renderPage();
    let release: (s: string) => void = () => {};
    provider.steps = [() => new Promise((r) => (release = r)), "Answer.", "Later."];
    await ask(user, "food?");
    await screen.findByText("Understanding your question…");
    view.rerender(page(false));
    settings = { ...settings, primaryModel: "new-model:9b", clarifyModel: null, numCtx: 8192 };
    models = [model("new-model:9b", ["completion", "tools"])];
    view.rerender(page(true));
    await screen.findByText(/Local · new-model:9b/);
    release(proceeds(""));
    await screen.findByText("Answer.");
    expect(provider.requests[1].model).toBe(ASK);
    expect(provider.requests[1].options.numCtx).toBe(16384);
    await ask(user, "next");
    await screen.findByText("Later.");
    expect(provider.requests[2].model).toBe("new-model:9b");
  });
});
