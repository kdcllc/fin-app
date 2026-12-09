import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LlmStreamEvent } from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

const invokeMock = vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>();
const storeGetMock = vi.fn<(key: string) => Promise<unknown>>();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
  Channel: class {
    onmessage: (e: unknown) => void = () => {};
  },
}));

vi.mock("@tauri-apps/plugin-store", () => ({
  LazyStore: class {
    get = (key: string) => storeGetMock(key);
    set = vi.fn(async () => {});
    save = vi.fn(async () => {});
  },
}));

import { DEFAULT_AI_SETTINGS, loadAiSettings, validateAiSettings } from "../../src/ai-settings";
import { createOllamaProvider } from "../../src/llm-bridge";

describe("repositories wiring", () => {
  let t: TestDb;
  beforeEach(() => (t = openTestDb()));
  afterEach(() => t.close());

  it("exposes agentQueries, chat and taxLines, also inside withTransaction", async () => {
    for (const key of ["agentQueries", "chat", "taxLines"] as const) {
      expect(t.repos[key]).toBeDefined();
    }
    await t.repos.withTransaction(async (repos) => {
      for (const key of ["agentQueries", "chat", "taxLines"] as const) {
        expect(repos[key]).toBeDefined();
      }
    });
  });
});

describe("validateAiSettings", () => {
  const base = { ...DEFAULT_AI_SETTINGS };

  it.each(["http://127.0.0.1:11434", "http://localhost:11500", "http://[::1]:11434"])(
    "accepts %s",
    (baseUrl) => {
      expect(validateAiSettings({ ...base, baseUrl })).toEqual({ ok: true });
    },
  );

  it.each([
    "http://192.168.1.5:11434",
    "https://127.0.0.1:11434",
    "http://user:pw@127.0.0.1:11434",
    "http://127.0.0.1:11434/api",
  ])("rejects %s", (baseUrl) => {
    expect(validateAiSettings({ ...base, baseUrl }).ok).toBe(false);
  });

  it.each([2048, 4095, 8192.5, 65537, 70000])("rejects numCtx %s", (numCtx) => {
    expect(validateAiSettings({ ...base, numCtx }).ok).toBe(false);
  });

  it.each([4096, 65536])("accepts numCtx %i", (numCtx) => {
    expect(validateAiSettings({ ...base, numCtx })).toEqual({ ok: true });
  });
});

describe("loadAiSettings", () => {
  it("returns defaults when the store throws", async () => {
    storeGetMock.mockRejectedValueOnce(new Error("store down"));
    expect(await loadAiSettings()).toEqual(DEFAULT_AI_SETTINGS);
  });

  it("merges valid stored fields over defaults", async () => {
    storeGetMock.mockResolvedValueOnce({
      primaryModel: "qwen3:8b",
      numCtx: 1,
      sqlToolEnabled: true,
    });
    expect(await loadAiSettings()).toEqual({
      ...DEFAULT_AI_SETTINGS,
      primaryModel: "qwen3:8b",
      sqlToolEnabled: true,
    });
  });
});

describe("createOllamaProvider", () => {
  beforeEach(() => invokeMock.mockReset());

  it("forwards Channel events to onEvent", async () => {
    const events: LlmStreamEvent[] = [];
    invokeMock.mockImplementationOnce(async (_cmd, args) => {
      const channel = (args as { onEvent: { onmessage: (e: LlmStreamEvent) => void } }).onEvent;
      channel.onmessage({ kind: "token", text: "hi" });
      return { message: { role: "assistant", content: "hi" }, cancelled: false };
    });
    const result = await createOllamaProvider("http://127.0.0.1:11434").chat(
      {
        requestId: "r1",
        model: "m",
        messages: [],
        options: { numCtx: 4096, temperature: 0 },
      },
      (e) => events.push(e),
    );
    expect(invokeMock.mock.calls[0]?.[0]).toBe("llm_chat");
    expect(events).toEqual([{ kind: "token", text: "hi" }]);
    expect(result.cancelled).toBe(false);
  });

  it("maps a rejected invoke to an LlmError", async () => {
    invokeMock.mockRejectedValueOnce({ kind: "unreachable", message: "no daemon" });
    await expect(
      createOllamaProvider("http://127.0.0.1:11434").chat(
        { requestId: "r2", model: "m", messages: [], options: { numCtx: 4096, temperature: 0 } },
        () => {},
      ),
    ).rejects.toEqual({ kind: "unreachable", message: "no daemon" });
  });

  it("maps unknown rejection shapes to kind protocol", async () => {
    invokeMock.mockRejectedValueOnce("boom");
    await expect(createOllamaProvider("http://127.0.0.1:11434").cancel("r3")).rejects.toEqual({
      kind: "protocol",
      message: "boom",
    });
  });
});
