import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

interface Rule {
  selectors: string[];
  body: string;
}

function rules(): Rule[] {
  const css = readFileSync("src/styles/pages/chat.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const out: Rule[] = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  for (const m of css.matchAll(re)) {
    out.push({ selectors: m[1].split(",").map((s) => s.trim()), body: m[2] });
  }
  return out;
}

describe("chat composer layout", () => {
  it("no .chat-hint rule limits its width, so the textarea keeps the row", () => {
    const hintRules = rules().filter((r) => r.selectors.includes(".chat-hint"));
    expect(hintRules.length).toBeGreaterThan(0);
    for (const rule of hintRules) {
      expect(rule.body).not.toMatch(/(^|[\s;])(max-width|max-inline-size|width|inline-size)\s*:/);
    }
  });

  it("the hint keeps its full-row basis below the input", () => {
    const hintRules = rules().filter((r) => r.selectors.includes(".chat-hint"));
    expect(hintRules.some((r) => /flex:\s*1\s+0\s+100%/.test(r.body))).toBe(true);
  });

  it(".chat-muted keeps its 70ch cap", () => {
    const muted = rules().filter((r) => r.selectors.includes(".chat-muted"));
    expect(muted.some((r) => /max-inline-size:\s*70ch/.test(r.body))).toBe(true);
  });
});
