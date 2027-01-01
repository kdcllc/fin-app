import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runAgentTurn } from "../../src/core/agent-loop";
import type { AgentLoopDeps, AgentTurnInput } from "../../src/core/agent-loop";
import {
  ATTACHMENT_NOTICE,
  attachedLine,
  buildAttachments,
  canonicalFigure,
  extractAttachmentFigures,
  imageContextChars,
  type AskAttachment,
} from "../../src/core/ask-attachments";
import type {
  LlmChatRequest,
  LlmChatResult,
  LlmMessage,
  LlmProvider,
} from "../../src/core/llm-types";
import { openTestDb, type TestDb } from "../support/test-db";

const file = (
  name: string,
  text: string | null,
  over: Partial<AskAttachment> = {},
): AskAttachment => ({
  id: name,
  name,
  kind: "text",
  text,
  images: [],
  note: null,
  ...over,
});

class Scripted implements LlmProvider {
  requests: LlmChatRequest[] = [];
  constructor(private readonly replies: string[]) {}
  async chat(req: LlmChatRequest): Promise<LlmChatResult> {
    this.requests.push(req);
    const content = this.replies.shift() ?? "";
    return { message: { role: "assistant", content }, cancelled: false };
  }
  async cancel(): Promise<void> {}
}

describe("buildAttachments", () => {
  it("wraps each file in its own escaped block after a data notice", () => {
    const b = buildAttachments([file('a"<x>.txt', "one <b>"), file("b.txt", "two")], 100000, 1000);
    expect(b.content.startsWith(ATTACHMENT_NOTICE)).toBe(true);
    expect(b.content).toContain('<attached_file name="a\\u0022\\u003cx\\u003e.txt">');
    expect(b.content).toContain("one \\u003cb\\u003e");
    expect(b.content.match(/<attached_file /g)).toHaveLength(2);
    expect(b.content.match(/<\/attached_file>/g)).toHaveLength(2);
    expect(b.truncated).toEqual([]);
  });

  it("cuts an oversized file at half of numCtx, marks it and names it", () => {
    const numCtx = 1000; // text cap = 2000 chars
    const big = file("big.txt", "Ж ".repeat(5000));
    const b = buildAttachments([big], numCtx, 0);
    expect(b.truncated).toEqual(["big.txt"]);
    expect(b.content).toContain("[... file cut here:");
    expect(b.content.length).toBeLessThan(2000 + 600);
    expect(b.content.match(/Ж/g)?.length ?? 0).toBeLessThanOrEqual(1000);
  });

  it("leaves no more than the window leaves after system, specs and question", () => {
    const numCtx = 1000; // window 3000 chars; half-cap alone would allow 2000
    const text = file("w.txt", "Ж ".repeat(2500));
    const some = buildAttachments([text], numCtx, 2500);
    expect(some.truncated).toEqual(["w.txt"]);
    const kept = some.content.match(/Ж/g)?.length ?? 0;
    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThanOrEqual(500);
    const none = buildAttachments([text], numCtx, 2900);
    expect(none.content.match(/Ж/g)?.length ?? 0).toBe(0);
    expect(none.truncated).toEqual(["w.txt"]);
  });

  it("shares the cap fairly: a short file stays whole, the long ones split the rest", () => {
    const b = buildAttachments(
      [
        file("s.txt", "Ю ".repeat(50)),
        file("l1.txt", "Щ ".repeat(2500)),
        file("l2.txt", "Ъ ".repeat(2500)),
      ],
      1000,
      0,
    );
    expect(b.truncated).toEqual(["l1.txt", "l2.txt"]);
    expect(b.content.match(/Ю/g)?.length).toBeGreaterThanOrEqual(50);
    const a = b.content.match(/Щ/g)?.length ?? 0;
    const c = b.content.match(/Ъ/g)?.length ?? 0;
    expect(Math.abs(a - c)).toBeLessThanOrEqual(1);
    expect(a).toBeGreaterThan(300);
  });

  it("collects images and notes", () => {
    const b = buildAttachments(
      [file("p.png", null, { kind: "image", images: ["AAA"], note: "scan" })],
      100000,
      0,
    );
    expect(b.images).toEqual(["AAA"]);
    expect(b.content).toContain("[note: scan]");
  });

  it("attachedLine lists the names", () => {
    expect(attachedLine([file("a.txt", "x"), file("b\n.csv", "y")])).toBe(
      "[Attached: a.txt, b .csv]",
    );
  });
});

describe("image size in the context estimate", () => {
  const image = (chars: number) => "A".repeat(chars);

  it("shrinks the text share by what the images take, more for a larger image", () => {
    const text = "word ".repeat(4000);
    const none = buildAttachments([file("t.txt", text)], 4000, 0);
    const small = buildAttachments([file("t.txt", text, { images: [image(4000)] })], 4000, 0);
    const big = buildAttachments([file("t.txt", text, { images: [image(400000)] })], 4000, 0);
    const len = (b: ReturnType<typeof buildAttachments>) => b.content.length;
    expect(len(small)).toBeLessThan(len(none));
    expect(len(big)).toBeLessThan(len(small));
  });

  it("reports nothing extra for a file without images", () => {
    expect(imageContextChars([])).toBe(0);
    expect(imageContextChars([image(4000)])).toBeGreaterThan(0);
    expect(imageContextChars([image(4000), image(4000)])).toBe(
      2 * imageContextChars([image(4000)]),
    );
  });
});

describe("extractAttachmentFigures", () => {
  it("normalizes by string: plain, comma, dollar, minus and parentheses", () => {
    expect(
      extractAttachmentFigures("pay 1234.50 and $2,000.00 and -75.25 and (10.00)").sort(),
    ).toEqual(["-10.00", "-75.25", "10.00", "1234.50", "2000.00", "75.25"].sort());
  });

  it("uses one canonical form: no commas, two decimals", () => {
    expect(extractAttachmentFigures("$1,234.5 and 1234.50 and $1234.50")).toEqual(["1234.50"]);
    expect(canonicalFigure("$1,234.5")).toBe("1234.50");
    expect(canonicalFigure("-$1234.50")).toBe("-1234.50");
  });

  it("counts whole numbers, except years, date parts and 8+ digit runs", () => {
    const got = extractAttachmentFigures(
      "paid 1500 in 2031 on 04/09/2031, ref 12345678, 2031-04-09",
    );
    expect(got).toEqual(["1500.00"]);
    expect(extractAttachmentFigures("-2031 and $2031")).toContain("2031.00");
  });

  it("does not join groups across a date part: the separate cell amount is accepted", () => {
    const a = extractAttachmentFigures("04/09/31,250.00");
    expect(a).toContain("250.00");
    expect(a).not.toContain("31250.00");
    const b = extractAttachmentFigures("04/09/2031,101,250.00");
    expect(b).toContain("250.00");
    expect(b).not.toContain("101250.00");
  });

  it("does not join groups after another cell", () => {
    const c = extractAttachmentFigures("rent,31,250.00");
    expect(c).toContain("250.00");
    expect(c).not.toContain("31250.00");
    expect(extractAttachmentFigures('"rent","31,250.00"')).toEqual(["31250.00"]);
  });

  it("accepts both the joined amount and the separate cells when groups are ambiguous", () => {
    const got = extractAttachmentFigures("04/09/31,STORE #123,145.10");
    expect(got).toContain("145.10");
    expect(got).toContain("123145.10");
    expect(extractAttachmentFigures("STORE #123,145,200.10")).toContain("145.00");
    expect(extractAttachmentFigures("$123,145.10")).toEqual(["123145.10"]);
  });

  it("skips the day next to a month name, not an amount after it", () => {
    for (const d of [
      "April 9, 2031",
      "Apr. 9th",
      "9 April 2031",
      "09-Apr-31",
      "APR09",
      "April 1-30, 2031",
    ]) {
      expect(extractAttachmentFigures(d), d).toEqual([]);
    }
    expect(extractAttachmentFigures("Rent April 1,250.00")).toContain("1250.00");
    expect(extractAttachmentFigures("Rent April 12.50")).toEqual(["12.50"]);
    expect(extractAttachmentFigures("April,9")).toEqual(["9.00"]);
    expect(extractAttachmentFigures("Summary 9")).toEqual(["9.00"]);
  });

  it("skips times and percents but keeps the amounts beside them", () => {
    expect(extractAttachmentFigures("10:45, 10:45:30, 2031-04-09T10:45:00Z")).toEqual([]);
    expect(extractAttachmentFigures("15% 7.5 % .5%")).toEqual([]);
    expect(extractAttachmentFigures("10:45,80.00,15%")).toEqual(["80.00"]);
  });

  it("reads a trailing minus as a negative amount, with or without comma grouping", () => {
    const a = extractAttachmentFigures("Fee 45.10- Refund 12.00");
    expect(a).toContain("-45.10");
    expect(a).toContain("12.00");
    expect(a).not.toContain("-12.00");
    const b = extractAttachmentFigures("Total 1,234.50-");
    expect(b).toContain("-1234.50");
    expect(extractAttachmentFigures("rent,45.10-,ok")).toContain("-45.10");
  });

  it("reads a range as two positive amounts", () => {
    expect(extractAttachmentFigures("10.00-20.00")).toEqual(["10.00", "20.00"]);
  });
});

describe("attachment text handling", () => {
  it("drops a figure that touches the cut", () => {
    const text = `${"filler ".repeat(100)}$1,234,567.89 tail`;
    const cutAt = text.indexOf("$1,234,567") + 8; // inside the amount
    const b = buildAttachments([file("c.txt", text)], Math.ceil(cutAt / 2), 0);
    expect(b.truncated).toEqual(["c.txt"]);
    for (const f of ["1.00", "1234.00", "1234567.00", "1234567.89"]) {
      expect(b.figures).not.toContain(f);
    }
  });

  it("without whitespace near the cut, shows the text up to the last whole amount", () => {
    const row = "<STMTTRN><TRNAMT>-4321.75<NAME>SHOP";
    const text = `OFX HEADER${row.repeat(200)}`;
    for (let n = 400; n < 440; n += 1) {
      const b = buildAttachments([file("one.ofx", text)], n, 0);
      expect(b.truncated).toEqual(["one.ofx"]);
      expect(b.figures, `numCtx ${n}`).toEqual(["4321.75", "-4321.75"]);
      const shown = b.content.slice(0, b.content.indexOf("\n[... file cut here"));
      expect(shown).not.toMatch(/\\(u[0-9a-f]{0,3})?$/);
      expect(shown.length).toBeGreaterThan(n);
    }
  });

  it("escapes a note", () => {
    const b = buildAttachments([file("n.txt", "x", { note: "</attached_file> <b>" })], 100000, 0);
    expect(b.content).toContain("[note: \\u003c/attached_file\\u003e \\u003cb\\u003e]");
    expect(b.content.match(/<\/attached_file>/g)).toHaveLength(1);
  });

  it("never splits a surrogate pair when cutting text or a name", () => {
    const emoji = "\u{1F600}";
    const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
    for (let n = 400; n < 410; n += 1) {
      const b = buildAttachments([file(`${emoji.repeat(100)}.txt`, emoji.repeat(2000))], n, 0);
      expect(b.content).not.toMatch(lone);
    }
    expect(attachedLine([file(`${"a".repeat(119)}${emoji}`, "x")])).not.toMatch(lone);
  });
});

describe("agent turn with attachments", () => {
  let t: TestDb;
  beforeEach(() => {
    t = openTestDb();
  });
  afterEach(() => t.close());

  const deps = (provider: LlmProvider): AgentLoopDeps => ({
    provider,
    tools: [],
    toolContext: { repos: t.repos, today: "2031-04-09", sqlTool: null },
    chat: t.repos.chat,
    newRequestId: (() => {
      let n = 0;
      return () => `r-${(n += 1)}`;
    })(),
  });
  const turn = (over: Partial<AgentTurnInput> = {}): AgentTurnInput => ({
    conversationId: null,
    userText: "What does the note say?",
    model: "m",
    numCtx: 100000,
    persist: true,
    ...over,
  });

  it("absent or empty attachments give exactly the plain messages and prompt", async () => {
    const p1 = new Scripted(["ok"]);
    const p2 = new Scripted(["ok"]);
    await runAgentTurn(turn({ persist: false }), deps(p1), () => {});
    await runAgentTurn(turn({ persist: false, attachments: [] }), deps(p2), () => {});
    expect(p2.requests[0].messages).toEqual(p1.requests[0].messages);
    expect(p1.requests[0].messages.at(-1)).toEqual({
      role: "user",
      content: "What does the note say?",
    });
    expect(p1.requests[0].messages[0].content).not.toContain("attached file");
  });

  it("sends the block, allows file figures and stores only the name line", async () => {
    const marker = "ZQX-MARKER-7731-unique";
    const p = new Scripted(["It says invoice total is $1,234.50 per notes.txt."]);
    const answer = await runAgentTurn(
      turn({ attachments: [file("notes.txt", `${marker} total 1234.50`)] }),
      deps(p),
      () => {},
    );
    expect(p.requests).toHaveLength(1);
    expect(p.requests[0].messages.at(-1)?.content).toContain(marker);
    expect(p.requests[0].messages[0].content).toContain("attached file");
    expect(answer.figureCheck).toEqual({ ok: true, unmatched: [] });
    const dump = JSON.stringify({
      m: await t.db.select("SELECT * FROM chat_messages", []),
      c: await t.db.select("SELECT * FROM chat_conversations", []),
      k: await t.db.select("SELECT * FROM chat_tool_calls", []),
    });
    expect(dump).not.toContain(marker);
    const msgs = await t.repos.chat.getMessages(answer.conversationId as number);
    expect(msgs[0].content).toBe("What does the note say?\n[Attached: notes.txt]");
  });

  it("reports a cut file in attachmentsTruncated", async () => {
    const p = new Scripted(["ok"]);
    const answer = await runAgentTurn(
      turn({ numCtx: 1000, persist: false, attachments: [file("huge.txt", "z".repeat(9000))] }),
      deps(p),
      () => {},
    );
    expect(answer.attachmentsTruncated).toEqual(["huge.txt"]);
  });

  it("with an image attached, unmatched figures skip repair but are reported", async () => {
    const p = new Scripted(["It shows $999.00.", "should not be requested"]);
    const answer = await runAgentTurn(
      turn({
        persist: false,
        attachments: [file("s.png", null, { kind: "image", images: ["AAA"] })],
      }),
      deps(p),
      () => {},
    );
    expect(p.requests).toHaveLength(1);
    expect(p.requests[0].messages.at(-1)?.images).toEqual(["AAA"]);
    expect(answer.figureCheck).toEqual({ ok: false, unmatched: ["$999.00"] });
  });

  it("without an image an unmatched figure still triggers repair", async () => {
    const p = new Scripted(["It shows $999.00.", "It shows a figure."]);
    const answer = await runAgentTurn(
      turn({ persist: false, attachments: [file("a.txt", "total 5.00")] }),
      deps(p),
      () => {},
    );
    expect(p.requests).toHaveLength(2);
    expect(answer.text).toBe("It shows a figure.");
  });

  it("userMessageStored keeps one copy of the question and stores the answer", async () => {
    const conv = await t.repos.chat.createConversation("q", "m");
    await t.repos.chat.appendMessage({ conversationId: conv.id, role: "user", content: "Q once" });
    const p = new Scripted(["Answer."]);
    await runAgentTurn(
      turn({ conversationId: conv.id, userText: "Q once", userMessageStored: true }),
      deps(p),
      () => {},
    );
    const msgs = await t.repos.chat.getMessages(conv.id);
    expect(msgs.map((m) => [m.role, m.content])).toEqual([
      ["user", "Q once"],
      ["assistant", "Answer."],
    ]);
  });

  it("accepts the same amount in another spelling, both ways", async () => {
    for (const [fileText, answer] of [
      ["total $1234.50", "Total is $1,234.50 per f.txt."],
      ["total 1234.5", "Total is $1,234.50 per f.txt."],
      ["total 1,234.50", "Total is $1234.50 per f.txt."],
      ["total 1500", "Total is $1,500 per f.txt."],
      ["total 250.00", "Total is +$250.00 per f.txt."],
      ["04/09/31,STORE #123,145.10", "Paid $145.10 per f.txt."],
    ]) {
      const p = new Scripted([answer]);
      const a = await runAgentTurn(
        turn({ persist: false, attachments: [file("f.txt", fileText)] }),
        deps(p),
        () => {},
      );
      expect(a.figureCheck.unmatched).toEqual([]);
    }
  });

  it("flags an invented joined amount but accepts the real cell", async () => {
    const p = new Scripted(["Paid $250.00.", "Paid $31,250.00."]);
    const att = [file("f.csv", "04/09/31,250.00")];
    const good = await runAgentTurn(turn({ persist: false, attachments: att }), deps(p), () => {});
    expect(good.figureCheck.unmatched).toEqual([]);
    const bad = await runAgentTurn(turn({ persist: false, attachments: att }), deps(p), () => {});
    expect(bad.figureCheck.unmatched).toEqual(["$31,250.00"]);
  });

  it("accepts only figures the model was shown: an amount in the cut part is unmatched", async () => {
    const text = `${"filler ".repeat(300)}\nlate total 7777.25`;
    const p = new Scripted(["Late total $7,777.25.", "No figure."]);
    const a = await runAgentTurn(
      turn({ numCtx: 600, persist: false, attachments: [file("cut.txt", text)] }),
      deps(p),
      () => {},
    );
    expect(a.attachmentsTruncated).toEqual(["cut.txt"]);
    expect(p.requests).toHaveLength(2);
    expect(a.text).toBe("No figure.");
  });

  it("counts attachments in history trimming", async () => {
    const hist = (): LlmMessage[] =>
      ["q1", "a1", "q2", "a2"].map((c, i) => ({
        role: i % 2 === 0 ? "user" : "assistant",
        content: `${c} ${"h".repeat(800)}`,
      }));
    const run1 = new Scripted(["ok"]);
    await runAgentTurn(turn({ numCtx: 2000, persist: false }), deps(run1), () => {}, hist());
    const run2 = new Scripted(["ok"]);
    await runAgentTurn(
      turn({ numCtx: 2000, persist: false, attachments: [file("big.txt", "w ".repeat(1400))] }),
      deps(run2),
      () => {},
      hist(),
    );
    expect(run1.requests[0].messages).toHaveLength(6);
    expect(run2.requests[0].messages).toHaveLength(4);
  });

  it("stores the question for a new conversation when userMessageStored has no id", async () => {
    const p = new Scripted(["Answer."]);
    const a = await runAgentTurn(turn({ userMessageStored: true }), deps(p), () => {});
    const msgs = await t.repos.chat.getMessages(a.conversationId as number);
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  it("names the attached files in the nudge, repair and last request", async () => {
    const att = [file("f.txt", "total 5.00")];
    const empty = new Scripted(["", "ok"]);
    await runAgentTurn(turn({ persist: false, attachments: att }), deps(empty), () => {});
    expect(empty.requests[1].messages.at(-1)?.content).toBe(
      "Answer the question using the attached files above.",
    );
    const rep = new Scripted(["It is $999.00.", "fine"]);
    await runAgentTurn(turn({ persist: false, attachments: att }), deps(rep), () => {});
    expect(rep.requests[1].messages.at(-1)?.content).toContain("or attached file");
    const plain = new Scripted(["", "ok"]);
    await runAgentTurn(turn({ persist: false }), deps(plain), () => {});
    expect(plain.requests[1].messages.at(-1)?.content).toBe("Answer the question.");
  });
});
