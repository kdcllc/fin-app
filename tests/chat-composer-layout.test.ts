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

  it("no selector containing .chat-hint caps the width", () => {
    const hintRules = rules().filter((r) => r.selectors.some((s) => s.includes(".chat-hint")));
    expect(hintRules.length).toBeGreaterThan(0);
    for (const rule of hintRules) {
      expect(rule.body).not.toMatch(/(^|[\s;])(max-width|max-inline-size|width|inline-size)\s*:/);
    }
  });

  it("no later .chat-hint rule overrides the full-row flex basis", () => {
    const hintRules = rules().filter((r) => r.selectors.some((s) => s.includes(".chat-hint")));
    const baseIndex = hintRules.findIndex((r) => /flex:\s*1\s+0\s+100%/.test(r.body));
    expect(baseIndex).toBeGreaterThanOrEqual(0);
    for (const rule of hintRules.slice(baseIndex + 1)) {
      expect(rule.body).not.toMatch(/(^|[\s;])(flex|flex-basis|flex-shrink)\s*:/);
    }
  });

  it(".chat-muted keeps its 70ch cap", () => {
    const muted = rules().filter((r) => r.selectors.includes(".chat-muted"));
    expect(muted.some((r) => /max-inline-size:\s*70ch/.test(r.body))).toBe(true);
  });
});

describe("chat composer hint id", () => {
  it("two composers render distinct hint ids that their inputs point to", async () => {
    const { createElement, createRef } = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { ChatComposer } = await import("../src/pages/chat/ChatComposer");
    const props = {
      value: "",
      onChange: () => undefined,
      inputRef: createRef<HTMLTextAreaElement>(),
      ready: true,
      busy: false,
      held: false,
      heldReason: null,
      reasonId: "reason",
      cardOpen: false,
      files: [],
      unreadable: [],
      fileNotice: null,
      onAttach: () => undefined,
      onRemoveFile: () => undefined,
      onSend: () => undefined,
      onStop: () => undefined,
    };
    const html = renderToStaticMarkup(
      createElement(
        "div",
        null,
        createElement(ChatComposer, props),
        createElement(ChatComposer, props),
      ),
    );
    const described = [...html.matchAll(/<textarea[^>]*aria-describedby="([^"]+)"/g)].map(
      (m) => m[1],
    );
    expect(described).toHaveLength(2);
    expect(new Set(described).size).toBe(2);
    for (const id of described) {
      expect(
        html.match(
          new RegExp(`<span id="${id.replace(/[.*+?^${}()|[\]\\:]/g, "\\$&")}"[^>]*chat-hint`),
        ),
      ).not.toBeNull();
    }
  });
});
