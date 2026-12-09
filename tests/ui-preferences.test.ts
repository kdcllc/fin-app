// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";

const storeData = vi.hoisted(() => new Map<string, unknown>());
const storeMocks = vi.hoisted(() => ({
  get: vi.fn(async (key: string) => storeData.get(key)),
  set: vi.fn(async (key: string, value: unknown) => {
    storeData.set(key, value);
  }),
  delete: vi.fn(async (key: string) => {
    storeData.delete(key);
  }),
  save: vi.fn(async () => {}),
}));

vi.mock("@tauri-apps/plugin-store", () => ({
  LazyStore: vi.fn(function LazyStoreMock() {
    return storeMocks;
  }),
}));

import {
  DEFAULT_UI_PREFERENCES,
  applyUiPreferences,
  normalizeUiPreferences,
  resolveTheme,
  useResolvedTheme,
} from "../src/ui-preferences";
import { loadSettings, updateSettings } from "../src/settings";

type Listener = () => void;

function mockMatchMedia(dark: boolean) {
  const listeners = new Set<Listener>();
  const mql = {
    matches: dark,
    addEventListener: vi.fn((_t: string, l: Listener) => listeners.add(l)),
    removeEventListener: vi.fn((_t: string, l: Listener) => listeners.delete(l)),
  };
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => mql),
  );
  return {
    mql,
    listeners,
    setDark(next: boolean) {
      mql.matches = next;
      listeners.forEach((l) => l());
    },
  };
}

beforeEach(() => {
  storeData.clear();
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-density");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("normalizeUiPreferences", () => {
  it("returns defaults for missing or non-object input", () => {
    expect(normalizeUiPreferences(undefined)).toEqual(DEFAULT_UI_PREFERENCES);
    expect(normalizeUiPreferences(null)).toEqual(DEFAULT_UI_PREFERENCES);
    expect(normalizeUiPreferences("dark")).toEqual(DEFAULT_UI_PREFERENCES);
  });

  it("keeps valid members and defaults invalid ones independently", () => {
    expect(normalizeUiPreferences({ theme: "dark", density: "compact" })).toEqual({
      theme: "dark",
      density: "compact",
    });
    expect(normalizeUiPreferences({ theme: "neon", density: "compact" })).toEqual({
      theme: "system",
      density: "compact",
    });
    expect(normalizeUiPreferences({ theme: "light", density: 3 })).toEqual({
      theme: "light",
      density: "comfortable",
    });
  });
});

describe("applyUiPreferences", () => {
  it("sets and removes attributes on the default root", () => {
    const root = document.documentElement;
    applyUiPreferences({ theme: "dark", density: "compact" });
    expect(root.getAttribute("data-theme")).toBe("dark");
    expect(root.getAttribute("data-density")).toBe("compact");
    applyUiPreferences({ theme: "system", density: "comfortable" });
    expect(root.hasAttribute("data-theme")).toBe(false);
    expect(root.hasAttribute("data-density")).toBe(false);
  });

  it("supports a custom root and light theme", () => {
    const el = document.createElement("div");
    applyUiPreferences({ theme: "light", density: "comfortable" }, el);
    expect(el.getAttribute("data-theme")).toBe("light");
    expect(el.hasAttribute("data-density")).toBe(false);
  });
});

describe("resolveTheme", () => {
  it("returns forced themes unchanged", () => {
    expect(resolveTheme("light")).toBe("light");
    expect(resolveTheme("dark")).toBe("dark");
  });

  it("follows matchMedia for system", () => {
    mockMatchMedia(true);
    expect(resolveTheme("system")).toBe("dark");
    mockMatchMedia(false);
    expect(resolveTheme("system")).toBe("light");
  });

  it("falls back to light when matchMedia is unavailable", () => {
    vi.stubGlobal("matchMedia", undefined);
    expect(resolveTheme("system")).toBe("light");
  });
});

describe("useResolvedTheme", () => {
  function Probe() {
    return React.createElement("p", { "data-testid": "theme" }, useResolvedTheme());
  }

  it("updates on data-theme changes and OS scheme changes, and cleans up", async () => {
    const media = mockMatchMedia(false);
    const { unmount } = render(React.createElement(Probe));
    expect(screen.getByTestId("theme").textContent).toBe("light");

    await act(async () => {
      document.documentElement.setAttribute("data-theme", "dark");
      await Promise.resolve();
    });
    expect(screen.getByTestId("theme").textContent).toBe("dark");

    await act(async () => {
      document.documentElement.removeAttribute("data-theme");
      await Promise.resolve();
    });
    expect(screen.getByTestId("theme").textContent).toBe("light");

    act(() => media.setDark(true));
    expect(screen.getByTestId("theme").textContent).toBe("dark");

    unmount();
    expect(media.listeners.size).toBe(0);
    expect(media.mql.removeEventListener).toHaveBeenCalled();
  });
});

describe("settings ui round-trip", () => {
  it("defaults ui when absent or invalid", async () => {
    expect((await loadSettings()).ui).toEqual(DEFAULT_UI_PREFERENCES);
    storeData.set("ui", { theme: "bogus" });
    expect((await loadSettings()).ui).toEqual(DEFAULT_UI_PREFERENCES);
  });

  it("persists a normalized ui patch and reads it back", async () => {
    const saved = await updateSettings({ ui: { theme: "dark", density: "compact" } });
    expect(storeData.get("ui")).toEqual({ theme: "dark", density: "compact" });
    expect(saved.ui).toEqual({ theme: "dark", density: "compact" });
  });

  it("does not touch the ui key when the patch omits it", async () => {
    await updateSettings({ defaultYear: 2026 });
    expect(storeData.has("ui")).toBe(false);
  });
});
