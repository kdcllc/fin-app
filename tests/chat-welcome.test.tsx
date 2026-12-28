// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ChatPage } from "../src/pages/ChatPage";
import { forgetChat } from "../src/pages/chat-session";
import { openTestDb } from "./support/test-db";
import { ChatWelcome, type WelcomeState } from "../src/pages/chat/ChatWelcome";
import { EXAMPLE_QUESTIONS } from "../src/pages/chat/chat-view";
import type { ModuleAssistant } from "../src/modules/types";

vi.mock("../src/llm-bridge", () => ({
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
      digest: "d",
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
  hardwareProfile: async () => ({
    os: "linux",
    arch: "x86_64",
    cpuModel: "Test CPU",
    physicalCores: 8,
    logicalCores: 16,
    totalRamBytes: 62 * 2 ** 30,
    cpuFeatures: [],
    gpus: [],
    primaryGpu: null,
  }),
  createOllamaProvider: () => ({
    chat: async () => {
      throw new Error("no model call expected");
    },
    cancel: async () => {},
  }),
  createReadonlySqlPort: () => ({ query: async () => [] }),
}));
vi.mock("../src/ai-settings", async () => {
  const actual = await vi.importActual<typeof import("../src/ai-settings")>("../src/ai-settings");
  return {
    ...actual,
    loadAiSettings: async () => ({
      baseUrl: "http://127.0.0.1:11434",
      primaryModel: "qwen3.5:9b",
      numCtx: 16384,
      sqlToolEnabled: false,
    }),
  };
});

afterEach(cleanup);

function setup(state: WelcomeState, available: ModuleAssistant[] = []) {
  const props = {
    onExample: vi.fn(),
    onHelpTopic: vi.fn(),
    onAllTopics: vi.fn(),
    onOpenSettings: vi.fn(),
  };
  const user = userEvent.setup();
  render(
    <ChatWelcome
      state={state}
      available={available}
      setupNotice="Invented setup sentence."
      {...props}
    />,
  );
  return { user, ...props };
}

describe("ChatWelcome", () => {
  it("ready: heading, caution line, examples and the assistant hint unchanged", async () => {
    const hint: ModuleAssistant = {
      exampleHint: "Try “Invent a widget invoice”.",
    } as ModuleAssistant;
    const { user, onExample } = setup("ready", [hint]);
    expect(screen.getByRole("heading", { name: "Ask a question about your books" })).toBeTruthy();
    expect(screen.getByText(/can be wrong/)).toBeTruthy();
    expect(screen.getByText("Try “Invent a widget invoice”.")).toBeTruthy();
    for (const q of EXAMPLE_QUESTIONS) expect(screen.getByRole("button", { name: q })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: EXAMPLE_QUESTIONS[3] }));
    expect(onExample).toHaveBeenCalledWith(EXAMPLE_QUESTIONS[3]);
  });

  it("offers three help topics and all topics without a model", async () => {
    const { user, onHelpTopic, onAllTopics } = setup("ready");
    await user.click(screen.getByRole("button", { name: "Import a bank statement" }));
    expect(onHelpTopic).toHaveBeenCalledWith("import-statement");
    expect(screen.getByRole("button", { name: "Importing your data" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Ask about your money" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "All help topics" }));
    expect(onAllTopics).toHaveBeenCalled();
  });

  it("needs setup: plain steps, Open Settings and how to set up Ask; no examples", async () => {
    const { user, onOpenSettings, onHelpTopic } = setup("needs-setup");
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
    expect(screen.getByText("Invented setup sentence.")).toBeTruthy();
    // The three topics work without a model too.
    for (const name of ["Importing your data", "Import a bank statement", "Ask about your money"]) {
      expect(screen.getByRole("button", { name })).toBeTruthy();
    }
    expect(screen.queryByRole("button", { name: EXAMPLE_QUESTIONS[0] })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Open Settings" }));
    expect(onOpenSettings).toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "How to set up Ask" }));
    expect(onHelpTopic).toHaveBeenCalledWith("ask-setup");
  });

  it("loading: no examples yet, help topics already work", async () => {
    const { user, onHelpTopic } = setup("loading");
    expect(screen.queryByRole("button", { name: EXAMPLE_QUESTIONS[0] })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Importing your data" }));
    expect(onHelpTopic).toHaveBeenCalled();
  });
});

describe("ChatWelcome wiring in ChatPage", () => {
  it("clicking an example question fills the composer, focuses it and sends nothing", async () => {
    forgetChat();
    const t = openTestDb();
    try {
      const user = userEvent.setup();
      render(<ChatPage repos={t.repos} />);
      const input = (await screen.findByRole("textbox", {
        name: "Your question",
      })) as HTMLTextAreaElement;
      await waitFor(() => expect(input.disabled).toBe(false));
      expect(input.value).toBe("");
      await user.click(await screen.findByRole("button", { name: EXAMPLE_QUESTIONS[1] }));
      expect(input.value).toBe(EXAMPLE_QUESTIONS[1]);
      await waitFor(() => expect(document.activeElement).toBe(input));
      // Filling is not sending: the welcome (and its examples) is still on screen.
      expect(screen.getByRole("button", { name: EXAMPLE_QUESTIONS[2] })).toBeTruthy();
    } finally {
      cleanup();
      t.close();
    }
  });
});
