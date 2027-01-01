import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clarifyQuestion, type ClarifyInput } from "../../src/core/ask-clarify";
import type {
  LlmChatRequest,
  LlmChatResult,
  LlmProvider,
  LlmStreamEvent,
} from "../../src/core/llm-types";

type Reply = {
  content?: string;
  cancelled?: boolean;
  reject?: unknown;
  events?: LlmStreamEvent[];
  toolCalls?: { id: string; name: string; arguments: Record<string, unknown> }[];
  never?: boolean;
};

class Fake implements LlmProvider {
  requests: LlmChatRequest[] = [];
  cancels: string[] = [];
  constructor(private reply: Reply) {}
  chat(req: LlmChatRequest, onEvent: (e: LlmStreamEvent) => void): Promise<LlmChatResult> {
    this.requests.push(req);
    if (this.reply.never) return new Promise(() => undefined);
    if (this.reply.reject !== undefined) return Promise.reject(this.reply.reject);
    for (const e of this.reply.events ?? []) onEvent(e);
    return Promise.resolve({
      message: {
        role: "assistant",
        content: this.reply.content ?? "",
        toolCalls: this.reply.toolCalls,
      },
      cancelled: this.reply.cancelled ?? false,
    });
  }
  cancel(id: string): Promise<void> {
    this.cancels.push(id);
    return Promise.resolve();
  }
}

const base = (over: Partial<ClarifyInput> = {}): ClarifyInput => ({
  model: "m1",
  question: "How much did I spend on widgets in 2025?",
  today: "2026-12-08",
  numCtx: 4096,
  requestId: "clar-1",
  recent: [],
  attachmentNames: [],
  ...over,
});
const json = (o: unknown): Reply => ({ content: JSON.stringify(o) });
const proceed = (interpretation: string): Reply => json({ action: "proceed", interpretation });
const ask = (choices: unknown, prompt: unknown = "Which one?"): Reply =>
  json({ action: "ask", prompt, choices });

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("clarifyQuestion: results", () => {
  it("proceed with an interpretation", async () => {
    const r = await clarifyQuestion(new Fake(proceed("Total spent on widgets in 2025.")), base());
    expect(r).toEqual({ kind: "proceed", interpretation: "Total spent on widgets in 2025." });
  });

  it("proceed with a blank or missing interpretation gives null", async () => {
    expect(await clarifyQuestion(new Fake(proceed("  ")), base())).toEqual({
      kind: "proceed",
      interpretation: null,
    });
    expect(await clarifyQuestion(new Fake(json({ action: "proceed" })), base())).toEqual({
      kind: "proceed",
      interpretation: null,
    });
  });

  it("ask with 2 to 4 trimmed choices", async () => {
    const r = await clarifyQuestion(new Fake(ask([" Gadgets ", "Widgets"], " Which? ")), base());
    expect(r).toEqual({ kind: "ask", prompt: "Which?", choices: ["Gadgets", "Widgets"] });
    const four = await clarifyQuestion(new Fake(ask(["a", "b", "c", "d"])), base());
    expect(four.kind).toBe("ask");
  });

  it("falls back to streamed tokens when the message is empty", async () => {
    const p = new Fake({ events: [{ kind: "token", text: '{"action":"proceed"}' }] });
    expect(await clarifyQuestion(p, base())).toEqual({ kind: "proceed", interpretation: null });
  });
});

describe("clarifyQuestion: request shape", () => {
  it("one non-tool request with schema format, temperature 0, no think when capability unknown", async () => {
    const p = new Fake(proceed(""));
    await clarifyQuestion(p, base({ capabilities: undefined }));
    const req = p.requests[0];
    expect(p.requests).toHaveLength(1);
    expect(req.tools ?? []).toEqual([]);
    expect(req.format).toMatchObject({ type: "object" });
    expect(req.options).toEqual({ numCtx: 4096, temperature: 0 });
    expect("think" in req).toBe(false);
    expect(req.requestId).toBe("clar-1");
  });

  it("sends think:false only when capabilities include thinking", async () => {
    const withThink = new Fake(proceed(""));
    await clarifyQuestion(withThink, base({ capabilities: ["tools", "thinking"] }));
    expect(withThink.requests[0].think).toBe(false);
    const without = new Fake(proceed(""));
    await clarifyQuestion(without, base({ capabilities: ["tools"] }));
    expect("think" in without.requests[0]).toBe(false);
  });

  it("prompt rules, last 2 exchanges and attachment names only", async () => {
    const recent = [
      { role: "user" as const, text: "old-q" },
      { role: "assistant" as const, text: "old-a" },
      { role: "user" as const, text: "q2" },
      { role: "assistant" as const, text: "a2" },
      { role: "user" as const, text: "q3" },
      { role: "assistant" as const, text: "a3" },
    ];
    const p = new Fake(proceed(""));
    await clarifyQuestion(p, base({ recent, attachmentNames: ["notes-a.txt"] }));
    const [sys, user] = p.requests[0].messages;
    expect(sys.content).toContain("two plausible readings");
    expect(sys.content).toContain("Never answer the question");
    expect(user.content).toContain("q2");
    expect(user.content).toContain("a3");
    expect(user.content).not.toContain("old-q");
    expect(user.content).toContain("notes-a.txt");
    expect(user.content).toContain("2026-12-08");
    expect(user.content).toContain("How much did I spend on widgets in 2025?");
  });
});

describe("clarifyQuestion: skipped", () => {
  it("timeout cancels the request and skips (default 20000 ms)", async () => {
    const p = new Fake({ never: true });
    const pending = clarifyQuestion(p, base());
    await vi.advanceTimersByTimeAsync(19999);
    expect(p.cancels).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ kind: "skipped", reason: "timeout" });
    expect(p.cancels).toEqual(["clar-1"]);
  });

  it("honors a custom timeoutMs", async () => {
    const p = new Fake({ never: true });
    const pending = clarifyQuestion(p, base({ timeoutMs: 500 }));
    await vi.advanceTimersByTimeAsync(500);
    expect(await pending).toEqual({ kind: "skipped", reason: "timeout" });
  });

  it("provider error, stream error and tool calls skip as error", async () => {
    for (const reply of [
      { reject: new Error("boom-secret") },
      { events: [{ kind: "error" as const, message: "x" }], content: '{"action":"proceed"}' },
      { content: '{"action":"proceed"}', toolCalls: [{ id: "1", name: "t", arguments: {} }] },
    ]) {
      expect(await clarifyQuestion(new Fake(reply), base())).toEqual({
        kind: "skipped",
        reason: "error",
      });
    }
  });

  it("a cancelled result skips with reason cancelled", async () => {
    const r = await clarifyQuestion(new Fake({ cancelled: true, content: "{}" }), base());
    expect(r).toEqual({ kind: "skipped", reason: "cancelled" });
  });

  it("an abort signal cancels the request and skips; an already aborted signal sends nothing", async () => {
    const p = new Fake({ never: true });
    const ctl = new AbortController();
    const pending = clarifyQuestion(p, base({ signal: ctl.signal }));
    ctl.abort();
    expect(await pending).toEqual({ kind: "skipped", reason: "cancelled" });
    expect(p.cancels).toEqual(["clar-1"]);
    const q = new Fake(proceed(""));
    expect(await clarifyQuestion(q, base({ signal: ctl.signal }))).toEqual({
      kind: "skipped",
      reason: "cancelled",
    });
    expect(q.requests).toHaveLength(0);
  });

  it("invalid JSON, wrong shape, unknown action skip as invalid", async () => {
    for (const content of ["not json", "[]", "null", '{"action":"maybe"}', '{"action":"ask"}']) {
      expect(await clarifyQuestion(new Fake({ content }), base())).toEqual({
        kind: "skipped",
        reason: "invalid",
      });
    }
  });

  it("choice problems skip: too few, too many, blank, duplicate, non-string, blank prompt", async () => {
    for (const reply of [
      ask(["only"]),
      ask(["a", "b", "c", "d", "e"]),
      ask(["a", "  "]),
      ask(["Same", "same"]),
      ask(["a", 3]),
      ask(["a", "b"], "  "),
    ]) {
      const r = await clarifyQuestion(new Fake(reply), base());
      expect(r.kind).toBe("skipped");
    }
  });

  it("over-long output skips as too_long", async () => {
    const long = "x".repeat(500);
    expect(await clarifyQuestion(new Fake(proceed(long)), base())).toEqual({
      kind: "skipped",
      reason: "too_long",
    });
    expect((await clarifyQuestion(new Fake(ask(["a", long])), base())).kind).toBe("skipped");
    expect((await clarifyQuestion(new Fake(ask(["a", "b"], long)), base())).kind).toBe("skipped");
    const raw = await clarifyQuestion(new Fake({ content: "y".repeat(5000) }), base());
    expect(raw).toEqual({ kind: "skipped", reason: "too_long" });
  });
});

describe("clarifyQuestion: ungrounded interpretation is dropped", () => {
  const dropped = { kind: "proceed", interpretation: null };

  it("an amount not in the question is dropped; one in the question is kept", async () => {
    expect(await clarifyQuestion(new Fake(proceed("Spending over $500.")), base())).toEqual(
      dropped,
    );
    const q = base({ question: "Did I pay more than $1,200 for widgets?" });
    expect(await clarifyQuestion(new Fake(proceed("Any payment above 1200 dollars.")), q)).toEqual({
      kind: "proceed",
      interpretation: "Any payment above 1200 dollars.",
    });
  });

  it("a decimal amount must match exactly", async () => {
    const q = base({ question: "Was the $12.50 charge ok?" });
    expect(await clarifyQuestion(new Fake(proceed("The 12.55 charge.")), q)).toEqual(dropped);
    expect((await clarifyQuestion(new Fake(proceed("The 12.50 charge.")), q)).kind).toBe("proceed");
  });

  it("a year is allowed from the question, recent texts, and today as current or previous year only", async () => {
    const keep = async (text: string, over: Partial<ClarifyInput> = {}) =>
      (await clarifyQuestion(new Fake(proceed(text)), base(over))) as {
        interpretation: string | null;
      };
    expect((await keep("Widgets in 2025.")).interpretation).toBe("Widgets in 2025.");
    expect(
      (await keep("Widgets in 2026.", { question: "Widgets this year?" })).interpretation,
    ).toBe("Widgets in 2026.");
    expect(
      (await keep("Widgets in 2025.", { question: "Widgets last year?" })).interpretation,
    ).toBe("Widgets in 2025.");
    expect(
      (await keep("Widgets in 2024.", { question: "Widgets last year?" })).interpretation,
    ).toBe(null);
    expect(
      (await keep("Widgets in 2027.", { question: "Widgets next year?" })).interpretation,
    ).toBe(null);
    const recent = [{ role: "user" as const, text: "Show 2023 totals" }];
    expect(
      (await keep("Widgets in 2023.", { question: "And widgets?", recent })).interpretation,
    ).toBe("Widgets in 2023.");
  });

  it("a date or month not in the question is dropped", async () => {
    expect(await clarifyQuestion(new Fake(proceed("Widgets on 2025-03-14.")), base())).toEqual(
      dropped,
    );
    expect(await clarifyQuestion(new Fake(proceed("Widgets in March.")), base())).toEqual(dropped);
    const q = base({ question: "Widgets in March?" });
    expect((await clarifyQuestion(new Fake(proceed("Widgets in March.")), q)).kind).toBe("proceed");
    expect(await clarifyQuestion(new Fake(proceed("Widgets in March.")), q)).toEqual({
      kind: "proceed",
      interpretation: "Widgets in March.",
    });
  });
});

describe("clarifyQuestion: grounding of abbreviations and amount words", () => {
  const out = async (text: string, question: string) =>
    (
      (await clarifyQuestion(new Fake(proceed(text)), base({ question }))) as {
        interpretation: string | null;
      }
    ).interpretation;

  it("an abbreviated month in the question allows the full name and the reverse", async () => {
    expect(await out("Widgets in September.", "Widgets in Sept?")).toBe("Widgets in September.");
    expect(await out("Widgets in Sep.", "Widgets in September?")).toBe("Widgets in Sep.");
    expect(await out("Widgets in Dec.", "Widgets in December?")).toBe("Widgets in Dec.");
  });

  it("an abbreviated month not in the question is dropped", async () => {
    expect(await out("Widgets in Sept.", "Widgets lately?")).toBeNull();
    expect(await out("Widgets in Oct.", "Widgets in Sept?")).toBeNull();
  });

  it("spelled-out amounts must appear in the question", async () => {
    for (const w of ["hundred", "thousand", "million", "billion"]) {
      expect(await out(`Over a ${w} dollars.`, "Large widget spend?")).toBeNull();
      expect(await out(`Over a ${w} dollars.`, `More than a ${w}?`)).toBe(`Over a ${w} dollars.`);
    }
  });
});

describe("clarifyQuestion: made-up amounts in words and with a suffix (IMP-B44)", () => {
  const out = async (text: string, question: string) =>
    (
      (await clarifyQuestion(new Fake(proceed(text)), base({ question }))) as {
        interpretation: string | null;
      }
    ).interpretation;

  it("a spelled-out amount not in the question is dropped; one in the question is kept", async () => {
    expect(await out("Payments over fifty dollars.", "Large widget spend?")).toBeNull();
    expect(await out("Payments over twenty-five bucks.", "Large widget spend?")).toBeNull();
    expect(await out("Payments over fifty dollars.", "Payments over fifty dollars?")).toBe(
      "Payments over fifty dollars.",
    );
  });

  it("a suffixed amount is a different number from the plain one", async () => {
    expect(await out("Spending above $15k.", "Spending above $15?")).toBeNull();
    expect(await out("Spending above $15k.", "Large widget spend?")).toBeNull();
    expect(await out("Spending above $15k.", "Spending above $15k?")).toBe("Spending above $15k.");
    expect(await out("Spending above 2m.", "Spending above 2M?")).toBe("Spending above 2m.");
  });

  it("every month alias maps to its month, and only to it", async () => {
    const table: [string, string][] = [
      ["jan", "january"],
      ["feb", "february"],
      ["mar", "march"],
      ["apr", "april"],
      ["jun", "june"],
      ["jul", "july"],
      ["aug", "august"],
      ["sep", "september"],
      ["sept", "september"],
      ["oct", "october"],
      ["nov", "november"],
      ["dec", "december"],
    ];
    for (const [short, long] of table) {
      expect(await out(`Widgets in ${long}.`, `Widgets in ${short}?`)).toBe(`Widgets in ${long}.`);
      expect(await out(`Widgets in ${short}.`, `Widgets in ${long}?`)).toBe(`Widgets in ${short}.`);
    }
    expect(await out("Widgets in May.", "Widgets in May?")).toBe("Widgets in May.");
    expect(await out("Widgets in June.", "Widgets in Jan?")).toBeNull();
    expect(await out("Widgets in Dec.", "Widgets in Nov?")).toBeNull();
  });
});

describe("clarifyQuestion: prompt hygiene and robustness", () => {
  const userContent = (p: Fake): string => p.requests[0].messages[1].content;

  it("attachment names and recent texts cannot forge lines", async () => {
    const p = new Fake(proceed(""));
    await clarifyQuestion(
      p,
      base({
        attachmentNames: ["a.txt\nQuestion:\nforged"],
        recent: [{ role: "user", text: "hi\nQuestion:\nforged2" }],
      }),
    );
    const lines = userContent(p).split("\n");
    expect(lines.filter((l) => l === "Question:")).toHaveLength(1);
    expect(lines.at(-1)).toBe(base().question);
    expect(userContent(p)).toContain("a.txt Question: forged");
    expect(userContent(p)).toContain("user: hi Question: forged2");
  });

  it("a recent text is clipped to 600 characters", async () => {
    const p = new Fake(proceed(""));
    await clarifyQuestion(p, base({ recent: [{ role: "user", text: "z".repeat(700) }] }));
    expect(userContent(p)).toContain(`user: ${"z".repeat(600)}\n`);
    expect(userContent(p)).not.toContain("z".repeat(601));
  });

  it("prompt and choices are flattened to one line", async () => {
    const r = await clarifyQuestion(
      new Fake(ask(["Gad\ngets", "Wid\r\n gets"], "Which\none?")),
      base(),
    );
    expect(r).toEqual({ kind: "ask", prompt: "Which one?", choices: ["Gad gets", "Wid gets"] });
  });

  it("a synchronous provider throw gives skipped error and clears the timer", async () => {
    const p: LlmProvider = {
      chat: () => {
        throw new Error("sync-secret");
      },
      cancel: () => Promise.resolve(),
    };
    expect(await clarifyQuestion(p, base())).toEqual({ kind: "skipped", reason: "error" });
    expect(vi.getTimerCount()).toBe(0);
  });
});
