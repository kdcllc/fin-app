// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTaking } from "./support/typed-mock";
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
import type { AppSettings } from "../src/settings";
import { forgetChat } from "../src/pages/chat-session";
import { openTestDb, type TestDb } from "./support/test-db";

type Gate = { release: (answer: string) => void };

/** Scripted provider: every chat call waits until the test releases it. */
class GatedProvider implements LlmProvider {
  calls = 0;
  gates: Gate[] = [];
  async chat(_req: LlmChatRequest, onEvent: (e: LlmStreamEvent) => void): Promise<LlmChatResult> {
    this.calls += 1;
    const answer = await new Promise<string>((resolve) => {
      this.gates.push({ release: resolve });
    });
    onEvent({ kind: "token", text: answer });
    return { message: { role: "assistant", content: answer }, cancelled: false };
  }
  cancelled: string[] = [];
  async cancel(requestId: string): Promise<void> {
    this.cancelled.push(requestId);
  }
}

const DEFAULTS: AiSettings = {
  baseUrl: "http://127.0.0.1:11434",
  primaryModel: "qwen3.5:9b",
  numCtx: 16384,
  sqlToolEnabled: false,
};
const MODEL: LlmModelInfo = {
  name: "qwen3.5:9b",
  digest: "d",
  sizeBytes: 6e9,
  capabilities: ["completion", "tools"],
  contextLength: null,
  parameterSize: "9B",
  quantization: "Q4_K_M",
  family: null,
  license: null,
  remote: false,
};

let t: TestDb;
let provider: GatedProvider;
let repos: Repositories;
const dbStub = { marker: "db" };
const openBookMock = mockTaking<[string]>()(async () => ({ db: dbStub, repos }));
let persistedSettings: AppSettings;

vi.mock("../src/book", () => ({ openBook: (path: string) => openBookMock(path) }));
vi.mock("../src/backup", () => ({ runScheduledBackupIfDue: async () => ({ status: "skipped" }) }));
vi.mock("../src/updater", () => ({ checkForUpdate: async () => ({ status: "none" }) }));
vi.mock("../src/settings", () => ({
  loadSettings: async () => ({ ...persistedSettings }),
  updateSettings: async (patch: Partial<AppSettings>) => {
    persistedSettings = { ...persistedSettings, ...patch };
    return { ...persistedSettings };
  },
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onCloseRequested: async () => () => {}, destroy: async () => {} }),
}));
vi.mock("../src/llm-bridge", () => ({
  llmStatus: async () => ({
    reachable: true,
    version: "0",
    baseUrl: "",
    localOnly: "on",
    error: null,
  }),
  llmListModels: async () => [MODEL],
  hardwareProfile: async () => ({}),
  createOllamaProvider: () => provider,
  createReadonlySqlPort: () => null,
}));
vi.mock("../src/ai-settings", async () => {
  const actual = await vi.importActual<typeof import("../src/ai-settings")>("../src/ai-settings");
  return { ...actual, loadAiSettings: async () => ({ ...DEFAULTS }) };
});
vi.mock("../src/ask-files", async () => ({
  ...(await vi.importActual<typeof import("../src/ask-files")>("../src/ask-files")),
  pickAskFiles: async () => ["/x/kite.csv"],
  readAskFile: async () => ({
    ok: true,
    attachment: {
      id: "k",
      name: "kite.csv",
      kind: "text",
      text: "kite-marker-771",
      images: [],
      note: null,
    },
  }),
}));
vi.mock("../src/pages/DashboardPage", () => ({
  DashboardPage: () => (
    <section>
      <h1>Dashboard</h1>
    </section>
  ),
}));

import App from "../src/App";
import { ChatPage } from "../src/pages/ChatPage";

beforeEach(() => {
  forgetChat();
  t = openTestDb();
  repos = t.repos;
  provider = new GatedProvider();
  persistedSettings = {
    bookPath: "/tmp/fin-app/fin-app.db",
    bookMode: "local",
    defaultYear: null,
    backups: { enabled: false, retention: 20, intervalDays: 7, lastBackupAt: null },
  } as AppSettings;
});

afterEach(() => {
  cleanup();
  t.close();
});

const nav = () => screen.getByRole("navigation", { name: "Main" });
const go = (user: ReturnType<typeof userEvent.setup>, name: string) =>
  user.click(within(nav()).getByRole("button", { name }));
const composer = () => screen.getByLabelText("Your question") as HTMLTextAreaElement;

async function openAsk(user: ReturnType<typeof userEvent.setup>) {
  await screen.findByRole("heading", { level: 1, name: "Dashboard" });
  await go(user, "Ask");
  await waitFor(() => expect(composer().disabled).toBe(false));
}

describe("Ask keeps its in-flight request across navigation", () => {
  it("finishes in the background and shows the answer on return, calling the provider once", async () => {
    const user = userEvent.setup();
    render(<App />);
    await openAsk(user);
    await user.type(composer(), "How much on groceries?");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(provider.calls).toBe(1));
    expect(screen.getAllByRole("status").some((s) => s.textContent?.includes("answering"))).toBe(
      true,
    );

    await go(user, "Dashboard");
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    provider.gates[0]?.release("You spent a little on groceries.");
    await waitFor(async () => {
      const msgs = await repos.chat.listConversations();
      expect(msgs).toHaveLength(1);
    });
    // Hidden page must not steal focus when its turn ends.
    await new Promise((r) => setTimeout(r, 20));
    expect(document.activeElement).not.toBe(document.querySelector("textarea"));

    await go(user, "Ask");
    expect(await screen.findByText("You spent a little on groceries.")).toBeTruthy();
    expect(provider.calls).toBe(1);
    expect(
      within(screen.getByRole("log", { name: "Conversation" })).getAllByText(
        "How much on groceries?",
      ),
    ).toHaveLength(1);
  });
});

describe("Ask restores the last conversation and draft", () => {
  async function answeredChat() {
    const user = userEvent.setup();
    const first = render(<ChatPage repos={repos} />);
    await waitFor(() => expect(composer().disabled).toBe(false));
    await user.type(composer(), "Question one");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(provider.calls).toBe(1));
    provider.gates[0]?.release("Answer one");
    expect(await screen.findByText("Answer one")).toBeTruthy();
    await waitFor(() => expect(composer().disabled).toBe(false));
    await user.type(composer(), "half-typed");
    first.unmount();
    return user;
  }

  it("restores conversation and draft for the same repos", async () => {
    await answeredChat();
    render(<ChatPage repos={repos} />);
    expect(await screen.findByText("Answer one")).toBeTruthy();
    expect(composer().value).toBe("half-typed");
  });

  it("does not restore for a different repos object", async () => {
    await answeredChat();
    const other = { ...repos } as Repositories;
    render(<ChatPage repos={other} />);
    await waitFor(() => expect(composer().disabled).toBe(false));
    expect(composer().value).toBe("");
    expect(screen.queryByText("Answer one")).toBeNull();
  });

  it("shows the interrupted notice when the tab closed mid-turn", async () => {
    const user = userEvent.setup();
    const view = render(<ChatPage repos={repos} />);
    await waitFor(() => expect(composer().disabled).toBe(false));
    await user.type(composer(), "Never answered");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(provider.calls).toBe(1));
    view.unmount();
    render(<ChatPage repos={repos} />);
    expect(
      await screen.findByText("The previous request was interrupted — ask again."),
    ).toBeTruthy();
  });
});

describe("a new chat closed mid-turn", () => {
  it("cancels the running request and restores the chat with no interrupted notice (UXP-B18)", async () => {
    const user = userEvent.setup();
    const view = render(<ChatPage repos={repos} />);
    await waitFor(() => expect(composer().disabled).toBe(false));
    await user.type(composer(), "Brand new question");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(provider.calls).toBe(1));
    view.unmount();
    // Closing the page cancels its request instead of letting it run on beside a later turn.
    await waitFor(() => expect(provider.cancelled).toHaveLength(1));
    provider.gates[0]?.release("Background answer");
    await waitFor(async () => {
      const [conv] = await repos.chat.listConversations();
      expect(conv).toBeTruthy();
      expect((await repos.chat.getMessages(conv!.id)).length).toBe(1);
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(provider.calls).toBe(1); // no further request after the cancel
    render(<ChatPage repos={repos} />);
    expect((await screen.findAllByText("Brand new question")).length).toBeGreaterThan(0);
    expect(screen.queryByText("The previous request was interrupted — ask again.")).toBeNull();
  });
});

describe("chat memory follows the book", () => {
  it("UXP-B19: a page handed another book's repositories does not file its draft under it", async () => {
    const user = userEvent.setup();
    const other = { ...repos } as Repositories;
    const view = render(<ChatPage repos={repos} />);
    await waitFor(() => expect(composer().disabled).toBe(false));
    await user.type(composer(), "Draft of the first book");
    view.rerender(<ChatPage repos={other} />);
    view.unmount();
    // The second book's tab opens with nothing carried over from the first.
    render(<ChatPage repos={other} />);
    await waitFor(() => expect(composer().disabled).toBe(false));
    expect(composer().value).toBe("");
  });

  it("keeps the draft for the same book", async () => {
    const user = userEvent.setup();
    const view = render(<ChatPage repos={repos} />);
    await waitFor(() => expect(composer().disabled).toBe(false));
    await user.type(composer(), "Same book draft");
    view.unmount();
    render(<ChatPage repos={repos} />);
    await waitFor(() => expect(composer().value).toBe("Same book draft"));
  });
});

describe("attached files are not stored", () => {
  it("keeps only the file name in the chat tables, also after a reload", async () => {
    const user = userEvent.setup();
    const seen: string[] = [];
    const chat = provider.chat.bind(provider);
    provider.chat = (req, onEvent) => {
      seen.push(req.messages.map((m) => m.content).join("\n"));
      return chat(req, onEvent);
    };
    const view = render(<ChatPage repos={repos} />);
    await waitFor(() => expect(composer().disabled).toBe(false));
    await user.click(screen.getByRole("button", { name: "Attach files" }));
    await screen.findByText("kite.csv");
    await user.type(composer(), "What is in it?");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(provider.calls).toBe(1));
    provider.gates[0]?.release("A list.");
    await screen.findByText("A list.");
    expect(seen[0]).toContain("kite-marker-771"); // the model did get the file
    view.unmount();

    render(<ChatPage repos={repos} />);
    await screen.findByText("A list.");
    expect(screen.getByText(/\[Attached: kite\.csv\]/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Remove kite.csv" })).toBeNull();
    const rows: unknown[] = [];
    for (const table of ["chat_conversations", "chat_messages", "chat_tool_calls"]) {
      rows.push(...(await t.db.select(`SELECT * FROM ${table}`)));
    }
    expect(JSON.stringify(rows)).toContain("[Attached: kite.csv]");
    expect(JSON.stringify(rows)).not.toContain("kite-marker-771");
  });
});

describe("hidden ChatPage", () => {
  it("does not take focus when inactive and its turn ends", async () => {
    const user = userEvent.setup();
    const view = render(<ChatPage repos={repos} active />);
    await waitFor(() => expect(composer().disabled).toBe(false));
    await user.type(composer(), "Hi");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(provider.calls).toBe(1));
    view.rerender(<ChatPage repos={repos} active={false} />);
    provider.gates[0]?.release("Hello");
    await screen.findByText("Hello");
    await waitFor(() => expect(composer().disabled).toBe(false));
    expect(document.activeElement).not.toBe(composer());
    view.rerender(<ChatPage repos={repos} active />);
  });
});

void React;
