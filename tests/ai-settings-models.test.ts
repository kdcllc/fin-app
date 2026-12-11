import { beforeEach, describe, expect, it, vi } from "vitest";

const { storeGet } = vi.hoisted(() => ({ storeGet: vi.fn() }));

vi.mock("@tauri-apps/plugin-store", () => ({
  LazyStore: vi.fn(function LazyStoreMock() {
    return { get: storeGet, set: vi.fn(), save: vi.fn() };
  }),
}));

import {
  DEFAULT_AI_SETTINGS,
  loadAiSettings,
  resolveAskModel,
  resolveStatementsModel,
  type AiSettings,
} from "../src/ai-settings";

const base = (extra: Partial<AiSettings>): AiSettings => ({ ...DEFAULT_AI_SETTINGS, ...extra });

describe("statementsModel persistence", () => {
  beforeEach(() => storeGet.mockReset());

  it("is absent by default", async () => {
    storeGet.mockResolvedValue(undefined);
    expect((await loadAiSettings()).statementsModel).toBeUndefined();
  });

  it("merges a stored string or null", async () => {
    storeGet.mockResolvedValue({ statementsModel: "llama3" });
    expect((await loadAiSettings()).statementsModel).toBe("llama3");
    storeGet.mockResolvedValue({ statementsModel: null });
    expect((await loadAiSettings()).statementsModel).toBeNull();
  });

  it("ignores other types", async () => {
    storeGet.mockResolvedValue({ statementsModel: 42 });
    expect((await loadAiSettings()).statementsModel).toBeUndefined();
  });
});

describe("resolveStatementsModel / resolveAskModel", () => {
  it("prefers statementsModel, then primaryModel, then null", () => {
    expect(resolveStatementsModel(base({ statementsModel: "s", primaryModel: "p" }))).toBe("s");
    expect(resolveStatementsModel(base({ statementsModel: "", primaryModel: "p" }))).toBe("p");
    expect(resolveStatementsModel(base({ statementsModel: null, primaryModel: "p" }))).toBe("p");
    expect(resolveStatementsModel(base({ primaryModel: "p" }))).toBe("p");
    expect(resolveStatementsModel(base({ statementsModel: "", primaryModel: "" }))).toBeNull();
    expect(resolveStatementsModel(base({ primaryModel: null }))).toBeNull();
  });

  it("resolveAskModel returns primaryModel or null, ignoring statementsModel", () => {
    expect(resolveAskModel(base({ primaryModel: "p", statementsModel: "s" }))).toBe("p");
    expect(resolveAskModel(base({ primaryModel: "" }))).toBeNull();
    expect(resolveAskModel(base({ primaryModel: null, statementsModel: "s" }))).toBeNull();
  });
});
