import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

interface WindowConfig {
  width: number;
  height: number;
  minWidth: number;
  minHeight: number;
}

const conf = JSON.parse(
  readFileSync(resolve(__dirname, "../src-tauri/tauri.conf.json"), "utf8"),
) as { app: { windows: WindowConfig[] } };

describe("tauri.conf.json window defaults", () => {
  it.each(conf.app.windows.map((w, i) => [i, w] as const))(
    "window %i default size is at least its minimum size",
    (_i, w) => {
      expect(w.width).toBeGreaterThanOrEqual(w.minWidth);
      expect(w.height).toBeGreaterThanOrEqual(w.minHeight);
    },
  );
});
