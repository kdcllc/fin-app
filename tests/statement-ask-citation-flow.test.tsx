// @vitest-environment jsdom
/**
 * Ask turn over a real temp book and a scripted provider: the model calls search_statements,
 * answers with the citation token, and the token becomes a button that opens the cited page.
 * Every name and value is invented.
 */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { LlmChatRequest, LlmChatResult, LlmProvider, LlmToolCall } from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";

const ask = vi.hoisted(() => ({ provider: null as unknown }));
const render_ = vi.hoisted(() => ({ renderPage: vi.fn() }));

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
  llmLoadedModels: async () => [],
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
  createOllamaProvider: () => ask.provider,
  createOllamaEmbedPort: () => ({
    embed: async (_m: string, inputs: string[]) => inputs.map(() => [1, 0]),
  }),
  createReadonlySqlPort: () => null,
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
      embedModel: "embed-x",
    }),
  };
});
vi.mock("../src/pdf-file", () => ({ tauriPdfPort: { renderPage: render_.renderPage } }));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn() }));

import { ChatPage } from "../src/pages/ChatPage";
import { forgetChat } from "../src/pages/chat-session";

let t: TestDb;

class ScriptedProvider implements LlmProvider {
  requests: LlmChatRequest[] = [];
  constructor(private steps: ((req: LlmChatRequest) => LlmChatResult)[]) {}
  async chat(req: LlmChatRequest): Promise<LlmChatResult> {
    this.requests.push(JSON.parse(JSON.stringify(req)) as LlmChatRequest);
    const step = this.steps.shift();
    if (!step) throw new Error("script exhausted");
    return step(req);
  }
  async cancel(): Promise<void> {}
}

beforeEach(() => {
  forgetChat();
  render_.renderPage.mockReset();
  t = openTestDb();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  t.close();
});

describe("Ask: search_statements -> citation -> preview", () => {
  it("opens the preview at the cited page from the answer's citation button", async () => {
    const root = await t.repos.ledger.getSystemAccount("root_asset");
    const acct = await t.repos.ledger.insertAccount({
      name: "Example Checking",
      type: "ASSET",
      subtype: "bank",
      parent_id: root.id,
    });
    const file = (
      await t.repos.statementLibrary.add({
        accountId: acct.id,
        periodMonth: "2025-03",
        archivedPath: "/invented/archive/example-mar.pdf",
        sha256: "a".repeat(64),
        originalName: "example-mar.pdf",
        source: "upload",
      })
    ).file;
    await t.repos.statementLibrary.replaceChunks(
      file.id,
      "embed-x",
      [
        { page: 1, ordinal: 0, text: "opening balance", embedding: Float32Array.from([0, 1]) },
        {
          page: 3,
          ordinal: 1,
          text: "Rent payment to Sample Landlord 900.00",
          embedding: Float32Array.from([1, 0]),
        },
      ],
      3,
    );
    const citation = `[statement:${file.id}#p3]`;
    const call: LlmToolCall = {
      id: "c1",
      name: "search_statements",
      arguments: { query: "rent payment", account: "Example Checking" },
    };
    const provider = new ScriptedProvider([
      () => ({ message: { role: "assistant", content: "", toolCalls: [call] }, cancelled: false }),
      () => ({
        message: { role: "assistant", content: `You paid rent, see ${citation}.` },
        cancelled: false,
      }),
    ]);
    ask.provider = provider;
    render_.renderPage.mockResolvedValue(new Uint8Array([1]));
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:invented");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    const user = userEvent.setup();
    render(<ChatPage repos={t.repos} />);
    const input = (await screen.findByRole("textbox", {
      name: "Your question",
    })) as HTMLTextAreaElement;
    await waitFor(() => expect(input.disabled).toBe(false));
    await user.type(input, "Where did I pay rent?");
    await user.click(screen.getByRole("button", { name: "Send" }));

    const button = await screen.findByRole("button", { name: "Open example-mar.pdf, page 3" });
    expect(button.textContent).toBe("example-mar.pdf, p. 3");

    // The tool result the model saw carried the top hit with its citation token.
    const toolMsg = provider.requests[1].messages.find((m) => m.role === "tool");
    expect(toolMsg?.content).toContain(citation);
    expect(toolMsg?.content).toContain("Rent payment to Sample Landlord");

    await user.click(button);
    await waitFor(() =>
      expect(render_.renderPage).toHaveBeenCalledWith("/invented/archive/example-mar.pdf", 2, 110),
    );
  });
});
