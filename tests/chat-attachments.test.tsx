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
import { forgetChat, recallChat } from "../src/pages/chat-session";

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

const fileName = (path: string) => path.split("/").pop()!;
const textFile = (path: string, text: string, note: string | null = null): ReadAskFileResult => ({
  ok: true,
  attachment: { id: path, name: fileName(path), kind: "text", text, images: [], note },
});
const imageFile = (path: string): ReadAskFileResult => ({
  ok: true,
  attachment: {
    id: path,
    name: fileName(path),
    kind: "image",
    text: null,
    images: ["aW1n"],
    note: null,
  },
});
/** Attach through the button; the fake reader answers from `files`. */
async function attach(
  user: ReturnType<typeof userEvent.setup>,
  files: Record<string, ReadAskFileResult | Promise<ReadAskFileResult>>,
) {
  pick.mockResolvedValueOnce(Object.keys(files));
  read.mockImplementation(async (path) => files[path]);
  await user.click(button("Attach files"));
}

describe("page error", () => {
  it("can be closed with its Dismiss button", async () => {
    const { user } = await renderPage();
    provider.steps = [new Error("The kite model stopped.")];
    await ask(user, "one");
    const alert = (await screen.findByText(/The kite model stopped\./)).closest(
      '[role="alert"]',
    ) as HTMLElement;
    await user.click(within(alert).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText(/The kite model stopped\./)).toBeNull();
  });
});

describe("attaching files", () => {
  it("shows the name, note and a remove button, and sends the content with each question", async () => {
    const { user } = await renderPage();
    expect(
      screen.getByText(
        "Files are read on this computer. Only their names are saved with the chat.",
      ),
    ).toBeTruthy();
    await attach(user, {
      "/x/kite.csv": textFile("/x/kite.csv", "kite-marker", "Only 2 of 3 pages were read."),
    });
    expect(await screen.findByText("kite.csv")).toBeTruthy();
    expect(await screen.findByText("Only 2 of 3 pages were read.")).toBeTruthy();
    provider.steps = ["First.", "Second.", "Third."];
    await ask(user, "one");
    await screen.findByText("First.");
    await ask(user, "two");
    await screen.findByText("Second.");
    expect(lastUser(0).content).toContain("kite-marker");
    expect(lastUser(1).content).toContain("kite-marker");

    await user.click(button("Remove kite.csv"));
    expect(screen.queryByRole("button", { name: "Remove kite.csv" })).toBeNull();
    expect(document.activeElement).toBe(button("Attach files"));
    await ask(user, "three");
    await screen.findByText("Third.");
    expect(lastUser(2).content).toBe("three");
  });

  it("shows a failed file's message without blocking the others or sending", async () => {
    const { user } = await renderPage();
    await attach(user, {
      "/x/bad.csv": { ok: false, name: "bad.csv", message: "bad.csv is empty." },
      "/x/good.csv": textFile("/x/good.csv", "good-marker"),
    });
    expect(await screen.findByText("bad.csv is empty.")).toBeTruthy();
    expect(button("Remove bad.csv")).toBeTruthy();
    provider.steps = ["Done."];
    await ask(user, "go");
    await screen.findByText("Done.");
    expect(lastUser(0).content).toContain("good-marker");
    expect(lastUser(0).content).not.toContain("bad.csv");
  });

  it("holds Send while a file is being read and says so", async () => {
    let finish: (r: ReadAskFileResult) => void = () => {};
    const { user } = await renderPage();
    await attach(user, { "/x/slow.txt": new Promise((r) => (finish = r)) });
    expect(await screen.findByText("Reading…")).toBeTruthy();
    const send = button("Send");
    expect(send.disabled).toBe(true);
    expect(document.getElementById(send.getAttribute("aria-describedby")!)!.textContent).toBe(
      "You can send when the attached files have been read.",
    );
    await user.type(composer(), "early{Enter}");
    expect(provider.requests).toHaveLength(0);
    expect(composer().value).toBe("early");
    finish(textFile("/x/slow.txt", "slow-marker"));
    await waitFor(() => expect(send.disabled).toBe(false));
    provider.steps = ["Ok."];
    await user.click(send);
    await screen.findByText("Ok.");
    expect(lastUser(0).content).toContain("slow-marker");
  });

  it("New chat and opening another chat drop the files, also one still being read", async () => {
    const other = await t.repos.chat.createConversation("Other chat", ASK);
    await t.repos.chat.appendMessage({ conversationId: other.id, role: "user", content: "old" });
    let finish: (r: ReadAskFileResult) => void = () => {};
    const { user } = await renderPage();
    await attach(user, { "/x/slow.txt": new Promise((r) => (finish = r)) });
    await screen.findByText("slow.txt");
    await user.click(button("New chat"));
    finish(textFile("/x/slow.txt", "slow"));
    await new Promise((r) => setTimeout(r, 10));
    expect(screen.queryByText("slow.txt")).toBeNull();
    expect(button("Send").disabled).toBe(false);

    await attach(user, { "/x/kite.csv": textFile("/x/kite.csv", "kite") });
    await screen.findByText("kite.csv");
    await user.click(button("Other chat"));
    await screen.findByText("old");
    expect(screen.queryByText("kite.csv")).toBeNull();
  });

  it("unmounting drops the files and chat memory never holds them", async () => {
    const { user, view } = await renderPage();
    await attach(user, { "/x/kite.csv": textFile("/x/kite.csv", "kite-marker") });
    await screen.findByText("kite.csv");
    await user.type(composer(), "draft");
    expect(recallChat(t.repos)?.draft).toBe("draft");
    expect(JSON.stringify(recallChat(t.repos))).not.toContain("kite");
    view.unmount();
    await renderPage();
    expect(composer().value).toBe("draft");
    expect(screen.queryByText("kite.csv")).toBeNull();
  });

  it("adds at most five files and names the limit", async () => {
    const { user } = await renderPage();
    const files = Object.fromEntries(
      [1, 2, 3, 4, 5, 6].map((n) => [`/x/f${n}.txt`, textFile(`/x/f${n}.txt`, "x")]),
    );
    await attach(user, files);
    await screen.findByText("f5.txt");
    expect(screen.queryByText("f6.txt")).toBeNull();
    expect(screen.getByText("Up to 5 files can be attached. Not added: 1.")).toBeTruthy();
  });

  it("says when the file picker cannot open, without the raw error", async () => {
    const { user } = await renderPage();
    pick.mockRejectedValueOnce(new Error("/secret/path"));
    await user.click(button("Attach files"));
    expect(await screen.findByText("The file picker could not be opened.")).toBeTruthy();
    expect(document.body.textContent).not.toContain("/secret/path");
  });

  it.each([
    [["completion", "tools"], false],
    [["completion", "tools", "vision"], true],
  ])("reads files with the Ask model's vision ability %j", async (caps, vision) => {
    models = [model(ASK, caps), model(SMALL, ["completion", "vision"])];
    const { user } = await renderPage();
    await attach(user, { "/x/a.txt": textFile("/x/a.txt", "x") });
    await waitFor(() => expect(read).toHaveBeenCalled());
    expect(read.mock.calls[0][1].visionAvailable).toBe(vision);
  });
});

describe("a file with images and a model that cannot read them", () => {
  const scanned: ReadAskFileResult = {
    ok: true,
    attachment: {
      id: "s",
      name: "scan.pdf",
      kind: "image",
      text: null,
      images: ["cDE=", "cDI="],
      note: "Only 2 of 4 pages were attached.",
    },
  };
  const CHIP = "The current model cannot read images.";
  const REASON =
    "The current model cannot read images. Remove the marked files, or choose a model that reads images in Settings.";
  const described = (b: HTMLElement) =>
    document.getElementById(b.getAttribute("aria-describedby") ?? "")?.textContent;
  /** Change the Ask model's abilities in Settings while the page is hidden. */
  async function switchVision(view: ReturnType<typeof render>, on: boolean) {
    view.rerender(<ChatPage repos={t.repos} active={false} />);
    models = [model(ASK, ["completion", "tools", ...(on ? ["vision"] : [])]), model(SMALL, [])];
    view.rerender(<ChatPage repos={t.repos} active={true} />);
    if (on) await waitFor(() => expect(screen.queryByText(CHIP)).toBeNull());
    else await screen.findAllByText(CHIP);
  }
  beforeEach(() => {
    models = [model(ASK, ["completion", "tools", "vision"])];
  });

  it.each([
    ["pic.png", imageFile("/x/pic.png")],
    ["scan.pdf", scanned],
  ])("holds Send with a reason until the model reads images again (%s)", async (name, file) => {
    const { user, view } = await renderPage();
    await attach(user, { [`/x/${name}`]: file, "/x/a.txt": textFile("/x/a.txt", "a-marker") });
    await screen.findByText("a.txt");
    await switchVision(view, false);
    expect(screen.getAllByText(CHIP)).toHaveLength(1); // the text file is not marked
    expect(button("Send").disabled).toBe(true);
    expect(described(button("Send"))).toBe(REASON);
    await user.type(composer(), "total?{Enter}");
    expect(provider.requests).toHaveLength(0);
    expect(composer().value).toBe("total?");

    await switchVision(view, true);
    expect(button("Send").disabled).toBe(false);
    expect(described(button("Send"))).toBe("");
    provider.steps = ["Seen."];
    await user.click(button("Send"));
    await screen.findByText("Seen.");
    expect(lastUser(0).images?.length).toBeGreaterThan(0);
  });

  it("removing the file lets the question go without it", async () => {
    const { user, view } = await renderPage();
    await attach(user, {
      "/x/pic.png": imageFile("/x/pic.png"),
      "/x/a.txt": textFile("/x/a.txt", "a-marker"),
    });
    await screen.findByText("pic.png");
    await switchVision(view, false);
    await user.click(button("Remove pic.png"));
    provider.steps = ["Done."];
    await ask(user, "total?");
    await screen.findByText("Done.");
    expect(lastUser(0).images).toBeUndefined();
    expect(lastUser(0).content).toContain("a-marker");
  });

  it("holds a file whose reading ends after the switch", async () => {
    let finish: (r: ReadAskFileResult) => void = () => {};
    const { user, view } = await renderPage();
    await attach(user, {
      "/x/pic.png": imageFile("/x/pic.png"),
      "/x/scan.pdf": new Promise((r) => (finish = r)),
    });
    await screen.findByText("Reading…");
    await switchVision(view, false);
    finish(scanned);
    await waitFor(() => expect(screen.getAllByText(CHIP)).toHaveLength(2));
    expect(button("Send").disabled).toBe(true);
  });

  it("holds Try again with the same reason", async () => {
    const { user, view } = await renderPage();
    await attach(user, { "/x/pic.png": imageFile("/x/pic.png") });
    await screen.findByText("pic.png");
    provider.steps = [new Error("gone"), "Seen."];
    await ask(user, "total?");
    await screen.findByRole("button", { name: "Try again" });
    await switchVision(view, false);
    expect(button("Try again").disabled).toBe(true);
    expect(described(button("Try again"))).toBe(REASON);
    await user.click(button("Try again"));
    expect(provider.requests).toHaveLength(1);
    await switchVision(view, true);
    await user.click(button("Try again"));
    await screen.findByText("Seen.");
    expect(lastUser(1).images).toEqual(["aW1n"]);
  });
});

describe("notes under an answer", () => {
  it("names the files that were cut", async () => {
    settings.numCtx = 8192;
    const { user } = await renderPage();
    await attach(user, {
      "/x/long.txt": textFile("/x/long.txt", "word ".repeat(20000)),
      "/x/short.txt": textFile("/x/short.txt", "x"),
    });
    await screen.findByText("short.txt");
    provider.steps = ["Summary."];
    await ask(user, "sum up");
    await screen.findByText("Summary.");
    expect(screen.getByText("Only the start of these files was used: long.txt")).toBeTruthy();
  });

  it("says amounts read from an image cannot be checked", async () => {
    models = [model(ASK, ["completion", "tools", "vision"])];
    const { user } = await renderPage();
    await attach(user, { "/x/pic.png": imageFile("/x/pic.png") });
    await screen.findByText("pic.png");
    provider.steps = ["The total is $12.34."];
    await ask(user, "total?");
    expect(
      await screen.findByText(
        "Amounts read from an image cannot be checked against your books: $12.34",
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/did not come from your records/)).toBeNull();
  });

  it("marks a partial answer and keeps the note after the next question", async () => {
    const { user } = await renderPage();
    const call = { id: "c", name: "no_such_tool", arguments: {} };
    const chat = provider.chat.bind(provider);
    let n = 0;
    provider.chat = async (req, onEvent) => {
      n += 1;
      if (n > 9) return chat(req, onEvent);
      return { message: { role: "assistant", content: "", toolCalls: [call] }, cancelled: false };
    };
    provider.steps = ["Some of it.", "Next."];
    await ask(user, "big one");
    await screen.findByText("Some of it.");
    expect(screen.getByText("This answer may be incomplete.")).toBeTruthy();
    await ask(user, "more");
    await screen.findByText("Next.");
    expect(screen.getAllByText("This answer may be incomplete.")).toHaveLength(1);
  });
});

describe("Try again", () => {
  it("after an empty answer resends question and files, and stores the question once", async () => {
    const { user } = await renderPage();
    await attach(user, { "/x/kite.csv": textFile("/x/kite.csv", "kite-marker") });
    await screen.findByText("kite.csv");
    provider.steps = ["", "", "", "Got it."];
    await ask(user, "what is this?");
    await user.click(await screen.findByRole("button", { name: "Try again" }));
    await screen.findByText("Got it.");
    const request = provider.requests[3];
    expect(request.messages.map((m) => m.role)).toEqual(["system", "user"]);
    expect(request.messages[1].content).toContain("what is this?");
    expect(request.messages[1].content).toContain("kite-marker");
    expect((await storedRows()).filter((r) => r.role === "user")).toHaveLength(1);
    expect(document.querySelectorAll(".chat-user-text")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("after a failed turn keeps the earlier chat and stores the question once", async () => {
    const { user } = await renderPage();
    provider.steps = ["Hello.", new Error("gone"), "Back."];
    await ask(user, "first");
    await screen.findByText("Hello.");
    await ask(user, "second");
    await user.click(await screen.findByRole("button", { name: "Try again" }));
    await screen.findByText("Back.");
    expect(screen.queryByText("gone")).toBeNull();
    expect(provider.requests[2].messages.slice(1).map((m) => m.content)).toEqual([
      "first",
      "Hello.",
      "second",
    ]);
    expect((await storedRows()).map((r) => r.content)).toEqual([
      "first",
      "Hello.",
      "second",
      "Back.",
    ]);
  });

  it("does not store the question again when only the answer could not be stored", async () => {
    let failing = true;
    const repos: Repositories = {
      ...t.repos,
      chat: {
        ...t.repos.chat,
        appendMessage: async (m) => {
          if (failing && m.role === "assistant") throw new Error("busy");
          return t.repos.chat.appendMessage(m);
        },
      },
    };
    const { user } = await renderPage(repos);
    provider.steps = ["", "", "", "Saved now."];
    await ask(user, "once only");
    const again = await screen.findByRole("button", { name: "Try again" });
    failing = false;
    await user.click(again);
    await screen.findByText("Saved now.");
    expect((await storedRows()).map((r) => r.content)).toEqual(["once only", "Saved now."]);
  });

  it("stores the question on the retry when it could not be stored before", async () => {
    let failing = true;
    const repos: Repositories = {
      ...t.repos,
      chat: {
        ...t.repos.chat,
        appendMessage: async (m) => {
          if (failing) throw new Error("busy");
          return t.repos.chat.appendMessage(m);
        },
      },
    };
    const { user } = await renderPage(repos);
    provider.steps = [new Error("gone"), "Saved now."];
    await ask(user, "late save");
    const again = await screen.findByRole("button", { name: "Try again" });
    expect(document.querySelectorAll(".chat-user-text")).toHaveLength(1);
    failing = false;
    await user.click(again);
    await screen.findByText("Saved now.");
    expect((await storedRows()).map((r) => r.content)).toEqual(["late save", "Saved now."]);
    expect(await t.repos.chat.listConversations()).toHaveLength(1);
  });

  it("is not offered once a file of that question was removed", async () => {
    const { user } = await renderPage();
    await attach(user, {
      "/x/kite.csv": textFile("/x/kite.csv", "kite-marker"),
      "/x/bad.csv": { ok: false, name: "bad.csv", message: "bad.csv is empty." },
    });
    await screen.findByText("bad.csv is empty.");
    provider.steps = [new Error("gone")];
    await ask(user, "what is this?");
    await screen.findByRole("button", { name: "Try again" });
    await user.click(button("Remove bad.csv")); // was never part of the question
    expect(button("Try again")).toBeTruthy();
    await user.click(button("Remove kite.csv"));
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it.each(["what is this?", "what can I deduct?"])(
    "never sends the text of an empty answer as history, also after a reload (%s)",
    async (question) => {
      const { user, view } = await renderPage();
      provider.steps = ["", "", "", "Got it.", "Next.", "Last."];
      await ask(user, question);
      await user.click(await screen.findByRole("button", { name: "Try again" }));
      await screen.findByText("Got it.");
      const texts = (i: number) => provider.requests[i].messages.slice(1).map((m) => m.content);
      const got = (await storedRows()).at(-1)!.content;
      expect((await storedRows())[1].content).toMatch(/^No answer was produced\./);
      await ask(user, "more");
      await screen.findByText("Next.");
      expect(texts(4)).toEqual([question, got, "more"]);
      view.unmount();
      forgetChat();
      const again = await renderPage();
      await again.user.click(await screen.findByRole("button", { name: question }));
      await screen.findByText("Next.");
      await ask(again.user, "end");
      await screen.findByText("Last.");
      expect(texts(5)).toEqual([question, got, "more", "Next.", "end"]);
    },
  );

  it("cannot be used while no model is available", async () => {
    const { user, view } = await renderPage();
    provider.steps = [new Error("gone"), "Back."];
    await ask(user, "food?");
    await screen.findByRole("button", { name: "Try again" });
    const installed = models;
    view.rerender(<ChatPage repos={t.repos} active={false} />);
    models = [];
    view.rerender(<ChatPage repos={t.repos} active={true} />);
    await waitFor(() => expect(button("Try again").disabled).toBe(true));
    await user.click(button("Try again"));
    expect(provider.requests).toHaveLength(1);
    view.rerender(<ChatPage repos={t.repos} active={false} />);
    models = installed;
    view.rerender(<ChatPage repos={t.repos} active={true} />);
    await waitFor(() => expect(button("Try again").disabled).toBe(false));
    await user.click(button("Try again"));
    await screen.findByText("Back.");
  });

  it("is not offered after a normal answer, and New chat removes it", async () => {
    const { user } = await renderPage();
    provider.steps = ["Fine.", new Error("gone")];
    await ask(user, "a");
    await screen.findByText("Fine.");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    await ask(user, "b");
    await screen.findByRole("button", { name: "Try again" });
    await user.click(button("New chat"));
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  describe("ledger write tools and the attachment budget", () => {
    const WINDOW_CHARS = Math.floor(16384 * 0.75 * 4); // default numCtx; same window as the loop
    const requestChars = (i: number) =>
      JSON.stringify(provider.requests[i].messages).length +
      JSON.stringify(provider.requests[i].tools ?? []).length;
    const ledgerTools = (i: number) =>
      (provider.requests[i].tools ?? []).filter((x) => x.name.startsWith("ledger_prepare_"));

    it("leaves clear headroom for a read-only question and still offers the tools to a write request", async () => {
      expect(settings.numCtx).toBe(16384);
      const file = { "/x/eight.txt": textFile("/x/eight.txt", "word ".repeat(1600)) }; // 8000 chars
      const turn = async (question: string, request: number) => {
        forgetChat();
        const { user } = await renderPage();
        await attach(user, file);
        await screen.findByText("eight.txt");
        provider.steps = ["Done."];
        await ask(user, question);
        await screen.findByText("Done.");
        expect(provider.requests).toHaveLength(request + 1);
        expect(JSON.stringify(provider.requests[request].messages)).not.toContain("file cut here");
        cleanup();
      };
      await turn("what is in this file?", 0);
      await turn("please add a $20 payment to Corner Store", 1);
      expect(ledgerTools(0)).toEqual([]);
      expect(ledgerTools(1).map((x) => x.name)).toEqual([
        "ledger_prepare_create_account",
        "ledger_prepare_add_transaction",
      ]);
      const readOnlyRoom = WINDOW_CHARS - requestChars(0);
      const writeRoom = WINDOW_CHARS - requestChars(1);
      // Measured at numCtx 16384: about 18000 chars of room left, 1500 more than with the tools.
      expect(readOnlyRoom).toBeGreaterThan(17000);
      expect(readOnlyRoom - writeRoom).toBeGreaterThan(1000);
    });
  });
});
