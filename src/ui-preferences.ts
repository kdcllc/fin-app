/**
 * UI appearance preferences (theme + density). Applied as `data-theme` /
 * `data-density` attributes on <html>; the CSS tokens in src/styles/tokens.css
 * react to them. No SQL, no persistence here — see src/settings.ts.
 */
import { useEffect, useState } from "react";

export type ThemePreference = "system" | "light" | "dark";
export type Density = "comfortable" | "compact";

export interface UiPreferences {
  theme: ThemePreference;
  density: Density;
}

export const DEFAULT_UI_PREFERENCES: UiPreferences = { theme: "system", density: "comfortable" };

const DARK_QUERY = "(prefers-color-scheme: dark)";

/** Coerce arbitrary stored data into valid preferences; invalid members fall back to defaults. */
export function normalizeUiPreferences(raw: unknown): UiPreferences {
  const obj = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const theme: ThemePreference =
    obj.theme === "light" || obj.theme === "dark" || obj.theme === "system"
      ? obj.theme
      : DEFAULT_UI_PREFERENCES.theme;
  const density: Density =
    obj.density === "compact" || obj.density === "comfortable"
      ? obj.density
      : DEFAULT_UI_PREFERENCES.density;
  return { theme, density };
}

/** Set or remove `data-theme` / `data-density` on the root element. */
export function applyUiPreferences(
  prefs: UiPreferences,
  root: HTMLElement = document.documentElement,
): void {
  if (prefs.theme === "light" || prefs.theme === "dark") {
    root.setAttribute("data-theme", prefs.theme);
  } else {
    root.removeAttribute("data-theme");
  }
  if (prefs.density === "compact") {
    root.setAttribute("data-density", "compact");
  } else {
    root.removeAttribute("data-density");
  }
}

function osPrefersDark(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia(DARK_QUERY).matches;
}

/** Resolve a preference to the theme actually shown. */
export function resolveTheme(pref: ThemePreference): "light" | "dark" {
  if (pref === "light" || pref === "dark") {
    return pref;
  }
  return osPrefersDark() ? "dark" : "light";
}

function currentTheme(): "light" | "dark" {
  const attr = document.documentElement.getAttribute("data-theme");
  return resolveTheme(attr === "light" || attr === "dark" ? attr : "system");
}

/** Theme currently in effect; re-renders on OS scheme changes and `data-theme` changes. */
export function useResolvedTheme(): "light" | "dark" {
  const [theme, setTheme] = useState<"light" | "dark">(currentTheme);

  useEffect(() => {
    const update = () => setTheme(currentTheme());
    const mql = typeof window.matchMedia === "function" ? window.matchMedia(DARK_QUERY) : null;
    mql?.addEventListener("change", update);
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    update();
    return () => {
      mql?.removeEventListener("change", update);
      observer.disconnect();
    };
  }, []);

  return theme;
}
