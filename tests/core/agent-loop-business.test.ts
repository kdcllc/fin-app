import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAgentToolCatalog } from "../../src/core/agent-tools";
import {
  AGENT_SYSTEM_PROMPT,
  MAX_TOOL_ROUNDS,
  runAgentTurn,
  type AgentLoopDeps,
} from "../../src/core/agent-loop";
import {
  BUSINESS_PROMPT,
  BUSINESS_TOOL_PREFIX,
  createBusinessToolCatalog,
} from "../../src/core/business/agent-business-tools";
import type { AgentTool } from "../../src/core/agent-tool-types";
import type {
  LlmChatRequest,
  LlmChatResult,
  LlmMessage,
  LlmProvider,
  LlmToolCall,
} from "../../src/core/llm-types";
import { createBusiness, createCustomer } from "../../src/core/business/businesses";
import { openTestDb, type TestDb } from "../support/test-db";

const TODAY = "2026-03-15";
let t: TestDb;

beforeEach(async () => {
  t = openTestDb();
  const biz = await createBusiness(t.repos, { name: "Acme" });
  await createCustomer(t.repos, {
    business_id: biz.id,
    name: "Alpha Corp",
    external_id: "ALP",
    default_rate_cents: 8500,
  });
});
afterEach(() => t.close());

/** Plays `rounds` of tool calls, then a final text answer. */
class Scripted implements LlmProvider {
  requests: LlmChatRequest[] = [];
  constructor(
    private readonly rounds: LlmToolCall[][],
    private readonly answer: string,
  ) {}
  async chat(req: LlmChatRequest): Promise<LlmChatResult> {
    this.requests.push(req);
    const round = this.rounds[this.requests.length - 1];
    if (round !== undefined) {
      return { message: { role: "assistant", content: "", toolCalls: round }, cancelled: false };
    }
    return { message: { role: "assistant", content: this.answer }, cancelled: false };
  }
  async cancel(): Promise<void> {}
}

const turn = { conversationId: null, userText: "bill alpha", model: "scripted", numCtx: 16384 };
function depsFor(provider: LlmProvider, catalog: AgentTool[]): AgentLoopDeps {
  let n = 0;
  return {
    provider,
    tools: catalog,
    toolContext: { repos: t.repos, today: TODAY, sqlTool: null },
    chat: t.repos.chat,
    newRequestId: () => `req-${(n += 1)}`,
    actionTools: [{ prefix: BUSINESS_TOOL_PREFIX, prompt: BUSINESS_PROMPT }],
  };
}
const business = () =>
  createAgentToolCatalog({ sqlToolEnabled: false, moduleTools: createBusinessToolCatalog() });
const invoiceArgs = {
  customer: "Alpha",
  period_start: "2026-03-01",
  period_end: "2026-03-14",
  lines: [{ description: "Design", hours: 7.5 }],
};

async function storedCalls(conversationId: number) {
  const messages = await t.repos.chat.getMessages(conversationId);
  const assistant = messages.filter((m) => m.role === "assistant");
  const out = [];
  for (const m of assistant) out.push(...(await t.repos.chat.listToolCalls(m.id)));
  return out;
}

describe("business agent loop", () => {
  it("persists a successful prepare call as pending and leaves read and failed calls null", async () => {
    const provider = new Scripted(
      [
        [
          { id: "c1", name: "list_customers", arguments: {} },
          { id: "c2", name: "prepare_create_invoice", arguments: invoiceArgs },
          { id: "c3", name: "prepare_create_invoice", arguments: { customer: "Alpha" } },
        ],
      ],
      "Prepared; please review and confirm the card. Total $637.50.",
    );
    const answer = await runAgentTurn(
      { ...turn, persist: true },
      depsFor(provider, business()),
      () => {},
    );
    expect(answer.persisted).toBe(true);
    const calls = await storedCalls(answer.conversationId as number);
    expect(calls.map((c) => [c.toolName, c.ok, c.actionStatus])).toEqual([
      ["list_customers", true, null],
      ["prepare_create_invoice", true, "pending"],
      ["prepare_create_invoice", false, null],
    ]);
    expect(calls[1].actionResultJson).toBeNull();
    const prepared = await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM invoices");
    expect(prepared[0].n).toBe(0);
  });

  it("accepts figures that appear only in the prepared summary", async () => {
    const ok = new Scripted(
      [[{ id: "c1", name: "prepare_create_invoice", arguments: invoiceArgs }]],
      "Draft total is $637.50 at $85.00 per hour.",
    );
    const a = await runAgentTurn({ ...turn, persist: false }, depsFor(ok, business()), () => {});
    expect(a.figureCheck).toEqual({ ok: true, unmatched: [] });

    const wrong = new Scripted(
      [[{ id: "c1", name: "prepare_create_invoice", arguments: invoiceArgs }]],
      "Draft total is $999.99.",
    );
    const b = await runAgentTurn({ ...turn, persist: false }, depsFor(wrong, business()), () => {});
    expect(b.figureCheck.unmatched).toContain("$999.99");
  });

  it("adds the business prompt only when prepare tools are present", async () => {
    const on = new Scripted([], "hi");
    await runAgentTurn({ ...turn, persist: false }, depsFor(on, business()), () => {});
    const sys = on.requests[0].messages[0].content;
    expect(sys).toContain(BUSINESS_PROMPT);
    expect(sys).toMatch(/review and confirm the card/);
    expect(sys).toMatch(/one short question at a time/);
    expect(sys).toMatch(/YYYY-MM-DD/);

    const off = new Scripted([], "hi");
    await runAgentTurn(
      { ...turn, persist: false },
      depsFor(off, createAgentToolCatalog({ sqlToolEnabled: false })),
      () => {},
    );
    expect(off.requests[0].messages[0].content).toBe(
      `${AGENT_SYSTEM_PROMPT}\nToday's date is ${TODAY}.`,
    );
  });

  describe("history budget with the ChatPage catalog at the default window", () => {
    const NUM_CTX = 16384; // src/ai-settings.ts default
    const chatPage = () =>
      createAgentToolCatalog({
        sqlToolEnabled: false,
        proposalsEnabled: true,
        moduleTools: createBusinessToolCatalog(),
      });
    const lengthOf = (m: LlmMessage): number => m.content.length;
    const sentWith = async (
      history: LlmMessage[],
      numCtx: number,
    ): Promise<{ messages: LlmMessage[]; fixed: number }> => {
      const probe = new Scripted([], "ok");
      await runAgentTurn({ ...turn, numCtx, persist: false }, depsFor(probe, chatPage()), () => {});
      const req = probe.requests[0];
      const fixed =
        req.messages[0].content.length + turn.userText.length + JSON.stringify(req.tools).length;
      const p = new Scripted([], "ok");
      await runAgentTurn(
        { ...turn, numCtx, persist: false },
        depsFor(p, chatPage()),
        () => {},
        history,
      );
      return { messages: p.requests[0].messages, fixed };
    };

    it("keeps at least the last 8 prior messages (the old numCtx/2 budget kept none)", async () => {
      const history: LlmMessage[] = Array.from({ length: 10 }, (_, i) => ({
        role: i % 2 === 0 ? "user" : "assistant",
        content: `m${i} `.padEnd(1000, "."),
      }));
      const { messages, fixed } = await sentWith(history, NUM_CTX);
      const last8 = history.slice(-8);
      const last8Chars = last8.reduce((n, m) => n + lengthOf(m), 0);
      const allChars = history.reduce((n, m) => n + lengthOf(m), 0);
      // precondition: the old budget could not hold the last 8, the new one holds all 10
      expect(fixed + last8Chars).toBeGreaterThan((NUM_CTX / 2) * 4);
      expect(fixed + allChars).toBeLessThanOrEqual(NUM_CTX * 0.75 * 4);
      const prior = messages.slice(1, -1);
      expect(prior.length).toBeGreaterThanOrEqual(8);
      expect(prior.slice(-8).map(lengthOf)).toEqual(last8.map(lengthOf));
      expect(prior.slice(-8).map((m) => m.content)).toEqual(last8.map((m) => m.content));
    });

    it("keeps the last exchange when even it exceeds the 0.75 budget but fits 0.9", async () => {
      const exchange: LlmMessage[] = [
        { role: "user", content: "Which invoices are overdue? ".padEnd(100, ".") },
        { role: "assistant", content: "[action done] answered ".padEnd(100, ".") },
      ];
      const history: LlmMessage[] = [
        { role: "user", content: "older question ".padEnd(500, ".") },
        { role: "assistant", content: "older answer ".padEnd(500, ".") },
        ...exchange,
      ];
      const { fixed } = await sentWith([], NUM_CTX);
      const exchangeChars = exchange.reduce((n, m) => n + lengthOf(m), 0);
      const numCtx = Math.ceil((fixed + exchangeChars) / 3.6);
      console.info(`keep-last-exchange numCtx: ${numCtx}`);
      const { messages } = await sentWith(history, numCtx);
      // both conditions hold by construction: the 0.75 budget alone would drop everything
      expect(fixed).toBeGreaterThan(numCtx * 0.75 * 4);
      expect(fixed + exchangeChars).toBeLessThanOrEqual(numCtx * 0.9 * 4);
      expect(messages.slice(1, -1).map((m) => m.content)).toEqual(exchange.map((m) => m.content));
    });

    it("still drops everything when even the last exchange would exceed 0.9 of the window", async () => {
      const history: LlmMessage[] = [
        { role: "user", content: "q ".padEnd(100, ".") },
        { role: "assistant", content: "a ".padEnd(100, ".") },
      ];
      const { fixed } = await sentWith([], NUM_CTX);
      const numCtx = Math.floor(fixed / 4 / 0.9) - 1; // fixed alone is already over 0.9
      const { messages } = await sentWith(history, numCtx);
      expect(fixed).toBeGreaterThan(numCtx * 0.9 * 4);
      expect(messages).toHaveLength(2);
    });
  });

  it("keeps the tool round limit", () => {
    expect(MAX_TOOL_ROUNDS).toBe(8);
  });
});
