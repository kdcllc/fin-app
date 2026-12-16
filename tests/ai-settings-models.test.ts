import { beforeEach, describe, expect, it, vi } from "vitest";

const { storeGet, storeSet } = vi.hoisted(() => ({ storeGet: vi.fn(), storeSet: vi.fn() }));

vi.mock("@tauri-apps/plugin-store", () => ({
  LazyStore: vi.fn(function LazyStoreMock() {
    return { get: storeGet, set: storeSet, save: vi.fn() };
  }),
}));

import {
  DEFAULT_AI_SETTINGS,
  loadAiSettings,
  saveAiSettings,
  resolveAskModel,
  resolveClarifyModel,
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

describe("clarifyModel persistence and resolve", () => {
  beforeEach(() => storeGet.mockReset());

  it("is absent by default", async () => {
    storeGet.mockResolvedValue(undefined);
    expect((await loadAiSettings()).clarifyModel).toBeUndefined();
    expect(DEFAULT_AI_SETTINGS.clarifyModel).toBeUndefined();
  });

  it("merges a stored string or null and ignores other types", async () => {
    storeGet.mockResolvedValue({ clarifyModel: "tiny:1b" });
    expect((await loadAiSettings()).clarifyModel).toBe("tiny:1b");
    storeGet.mockResolvedValue({ clarifyModel: null });
    expect((await loadAiSettings()).clarifyModel).toBeNull();
    storeGet.mockResolvedValue({ clarifyModel: 7 });
    expect((await loadAiSettings()).clarifyModel).toBeUndefined();
  });

  it("resolveClarifyModel returns the value or null, never another model", () => {
    expect(resolveClarifyModel(base({ clarifyModel: "tiny:1b", primaryModel: "p" }))).toBe(
      "tiny:1b",
    );
    expect(resolveClarifyModel(base({ clarifyModel: "", primaryModel: "p" }))).toBeNull();
    expect(
      resolveClarifyModel(base({ clarifyModel: null, primaryModel: "p", statementsModel: "s" })),
    ).toBeNull();
    expect(resolveClarifyModel(base({ primaryModel: "p" }))).toBeNull();
  });

  it("round-trips a saved model name and null through save and load", async () => {
    let kept: unknown;
    storeSet.mockImplementation(async (_k: string, v: unknown) => {
      kept = v;
    });
    storeGet.mockImplementation(async () => kept);
    await saveAiSettings(base({ clarifyModel: "tiny:1b" }));
    expect((await loadAiSettings()).clarifyModel).toBe("tiny:1b");
    await saveAiSettings(base({ clarifyModel: null }));
    expect((await loadAiSettings()).clarifyModel).toBeNull();
  });
});
