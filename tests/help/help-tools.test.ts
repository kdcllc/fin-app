import { describe, expect, it } from "vitest";
import type { AgentToolContext } from "../../src/core";
import {
  HELP_PROMPT,
  HELP_TOOL_NAME,
  HELP_TOPICS,
  createHelpTools,
  helpTopic,
  searchHelp,
  helpTopicsFromToolResult,
} from "../../src/help";

const ctx = {} as AgentToolContext;
const [tool] = createHelpTools();

async function run(args: unknown) {
  return tool.run(args, ctx);
}

describe("search_help tool", () => {
  it("is one read-only tool taking a query", () => {
    expect(createHelpTools()).toHaveLength(1);
    expect(HELP_TOOL_NAME).toBe("search_help");
    expect(tool.spec.name).toBe("search_help");
    expect(tool.spec.parameters).toMatchObject({ required: ["query"] });
  });

  it("returns at most 3 plain topics with empty provenance", async () => {
    const r = await run({ query: "import" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const topics = (r.data as { topics: { id: string; title: string; text: string }[] }).topics;
    expect(topics.length).toBe(3);
    for (const t of topics) {
      expect(Object.keys(t).sort()).toEqual(["id", "text", "title"]);
      expect(t.text).not.toContain("**");
    }
    expect(r.provenance).toEqual({
      transactionIds: [],
      splitIds: [],
      provenanceTruncated: false,
      query: {},
    });
    expect(r.truncated).toBe(false);
  });

  it("returns no topics when nothing matches", async () => {
    const r = await run({ query: "zzzunknown" });
    expect(r).toMatchObject({ ok: true, data: { topics: [] } });
  });

  it("strips bold markers and keeps the total within 6000 characters", async () => {
    const original = HELP_TOPICS.map((t) => t.body);
    const big = "word ".repeat(300).trim();
    const marked = HELP_TOPICS.map((t) => t);
    try {
      for (const t of marked) {
        (t as { body: unknown }).body = [
          { kind: "text", text: `**Bold** ${big}` },
          { kind: "text", text: big },
          { kind: "text", text: big },
          { kind: "text", text: big },
          { kind: "text", text: big },
        ];
      }
      const r = await run({ query: "import" });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      const topics = (r.data as { topics: { text: string }[] }).topics;
      const total = topics.reduce((n, t) => n + t.text.length, 0);
      expect(total).toBeLessThanOrEqual(6000);
      expect(r.truncated).toBe(true);
      expect(topics[0].text).toContain("Bold word");
      expect(topics[0].text).not.toContain("**");
      // the first topic is cut at a block end
      expect(topics[0].text.endsWith("word")).toBe(true);
    } finally {
      marked.forEach((t, i) => {
        (t as { body: unknown }).body = original[i];
      });
    }
  });

  it("never returns a topic without text when the first nearly fills the budget", async () => {
    const [first] = searchHelp("import", 3);
    const original = first.body;
    try {
      const room = 6000 - 5 - (first.title.length + first.summary.length + 4);
      (first as { body: unknown }).body = [{ kind: "text", text: "w".repeat(room) }];
      const r = await run({ query: "import" });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      const topics = (r.data as { topics: { text: string }[] }).topics;
      expect(topics.length).toBeGreaterThanOrEqual(1);
      for (const t of topics) expect(t.text).not.toBe("");
      expect(r.truncated).toBe(true);
    } finally {
      (first as { body: unknown }).body = original;
    }
  });

  it("numbers the steps in the tool text", async () => {
    const topic = helpTopic("register");
    const original = topic.body;
    try {
      (topic as { body: unknown }).body = [
        { kind: "steps", items: ["Press **Save**", "Check it"] },
      ];
      const r = await run({ query: "register" });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      const text = (r.data as { topics: { text: string }[] }).topics[0].text;
      expect(text).toContain("1. Press Save\n2. Check it");
    } finally {
      (topic as { body: unknown }).body = original;
    }
  });

  it("gives the error shape for a missing or invalid query", async () => {
    for (const args of [{}, { query: "" }, { query: "  " }, { query: 5 }, null, "x"]) {
      const r = await run(args);
      expect(r).toMatchObject({ ok: false, error: { code: "bad_args" } });
      if (!r.ok) expect(typeof r.error.message).toBe("string");
    }
  });
});

describe("HELP_PROMPT", () => {
  it("names the tool, short steps, the figures exclusion and the no-answer case", () => {
    expect(HELP_PROMPT).toContain("search_help");
    expect(HELP_PROMPT).toMatch(/how-to/);
    expect(HELP_PROMPT).toMatch(/short steps/);
    expect(HELP_PROMPT).toMatch(/figures/);
    expect(HELP_PROMPT).toMatch(/does not cover/);
  });
});

describe("helpTopicsFromToolResult", () => {
  it("reads ids from a stored result", async () => {
    const r = await run({ query: "register" });
    expect(helpTopicsFromToolResult(JSON.stringify(r))[0]).toBe("register");
  });

  it("ignores unknown ids, duplicates and malformed entries", () => {
    const json = JSON.stringify({
      ok: true,
      data: {
        topics: [{ id: "reports" }, { id: "nope" }, { id: 4 }, null, "x", { id: "reports" }],
      },
    });
    expect(helpTopicsFromToolResult(json)).toEqual(["reports"]);
  });

  it("returns nothing for malformed results", () => {
    for (const s of [
      "",
      "not json",
      "null",
      "[]",
      "{}",
      '{"data":null}',
      '{"data":{"topics":"x"}}',
      '{"ok":false,"error":{"code":"x","message":"y"}}',
    ]) {
      expect(helpTopicsFromToolResult(s)).toEqual([]);
    }
  });
});
