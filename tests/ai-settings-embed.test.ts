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
  resolveEmbedModel,
  saveAiSettings,
} from "../src/ai-settings";

describe("embedModel", () => {
  beforeEach(() => {
    storeGet.mockReset();
    storeSet.mockReset();
  });

  it("is absent by default, so embedding is off", async () => {
    storeGet.mockResolvedValue(undefined);
    expect(DEFAULT_AI_SETTINGS.embedModel).toBeUndefined();
    expect(resolveEmbedModel(await loadAiSettings())).toBeNull();
  });

  it("round-trips a stored string or null and ignores other types", async () => {
    storeGet.mockResolvedValue({ embedModel: "embed-x" });
    expect((await loadAiSettings()).embedModel).toBe("embed-x");
    storeGet.mockResolvedValue({ embedModel: null });
    expect((await loadAiSettings()).embedModel).toBeNull();
    storeGet.mockResolvedValue({ embedModel: 7 });
    expect((await loadAiSettings()).embedModel).toBeUndefined();
  });

  it("saves the value as given", async () => {
    await saveAiSettings({ ...DEFAULT_AI_SETTINGS, embedModel: "embed-x" });
    expect(storeSet).toHaveBeenCalledWith("ai", expect.objectContaining({ embedModel: "embed-x" }));
  });

  it("resolveEmbedModel gives null for empty and the name otherwise", () => {
    expect(resolveEmbedModel({ ...DEFAULT_AI_SETTINGS, embedModel: "" })).toBeNull();
    expect(resolveEmbedModel({ ...DEFAULT_AI_SETTINGS, embedModel: null })).toBeNull();
    expect(resolveEmbedModel({ ...DEFAULT_AI_SETTINGS, embedModel: "m" })).toBe("m");
  });
});
