import { beforeEach, describe, expect, it, vi } from "vitest";

const storeMocks = vi.hoisted(() => ({
  get: vi.fn<(key: string) => Promise<unknown>>(),
  set: vi.fn(),
  delete: vi.fn(),
  save: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-store", () => ({
  LazyStore: vi.fn(function LazyStoreMock() {
    return storeMocks;
  }),
}));

import { loadSettings } from "../src/settings";

async function loadWithYear(value: unknown) {
  storeMocks.get.mockImplementation(async (key: string) => (key === "defaultYear" ? value : null));
  return (await loadSettings()).defaultYear;
}

describe("loadSettings defaultYear sanitizing", () => {
  beforeEach(() => {
    storeMocks.get.mockReset();
  });

  it.each([0, -5, 2026.5, "2026", 3000, 1899, 2201, null, undefined])(
    "maps %j to null",
    async (value) => {
      expect(await loadWithYear(value)).toBeNull();
    },
  );

  it.each([2026, 1900, 2200])("keeps %j", async (value) => {
    expect(await loadWithYear(value)).toBe(value);
  });
});
