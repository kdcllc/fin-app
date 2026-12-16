/**
 * Deterministic replay of the golden question set: a scripted provider emits the expected tool
 * calls, the REAL tool catalog runs them over the agent fixture ledger, and the final answer is
 * composed only from the `display` strings the tools returned. No Ollama, no network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAgentToolCatalog, formatMoney } from "../../src/core";
import {
  AGENT_SYSTEM_PROMPT,
  FIGURE_REPAIR_PREFIX,
  TAX_DISCLAIMER,
  runAgentTurn,
  type AgentAnswer,
  type AgentEvent,
  type AgentLoopDeps,
} from "../../src/core/agent-loop";
import type {
  LlmChatRequest,
  LlmChatResult,
  LlmProvider,
  LlmStreamEvent,
} from "../../src/core/llm-types";
import { INJECTION_PAYEE_NAME } from "../support/agent-ledger-fixture";
import * as fixture from "../support/agent-ledger-fixture";
import { buildAgentLedger, type AgentLedger } from "../support/agent-ledger-fixture";
import { openTestDb, type TestDb } from "../support/test-db";
import {
  GOLDEN,
  createNodeOllamaProvider,
  isSubset,
  missingFigures,
  normalizeOllamaMessage,
  resolvePlaceholders,
  scoreToolRoutes,
  type GoldenQuestion,
  type GoldenTool,
} from "../live/agent-golden.live.test";

const REFUSAL_TEXT =
  "I can't say whether that is deductible; I can only report what your records show.";
const CATALOG = createAgentToolCatalog({ sqlToolEnabled: false });
const MONEY_IN_TEXT = /-?\$\d{1,3}(?:,\d{3})*\.\d{2}/g;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Collect every `{cents, display}` object in a parsed tool result. */
function collectMoney(value: unknown, out: Map<number, string>): void {
  if (Array.isArray(value)) {
    for (const v of value) collectMoney(v, out);
  } else if (isRecord(value)) {
    if (typeof value.cents === "number" && typeof value.display === "string") {
      out.set(value.cents, value.display);
    }
    for (const v of Object.values(value)) collectMoney(v, out);
  }
}

/** Money offered by the `tool` messages of a request (what a real model would be able to copy). */
function moneyInToolMessages(req: LlmChatRequest): Map<number, string> {
  const out = new Map<number, string>();
  for (const m of req.messages) {
    if (m.role !== "tool") continue;
    const match = /^<tool_result name="[^"]*">([\s\S]*)<\/tool_result>$/.exec(m.content);
    if (match === null) throw new Error("malformed tool message");
    collectMoney(JSON.parse(match[1]), out);
  }
  return out;
}

function centsOf(display: string): number {
  const negative = display.startsWith("-");
  const [whole, frac] = display.replace(/[-$,]/g, "").split(".");
  const cents = Number(whole) * 100 + Number(frac);
  return negative ? -cents : cents;
}

/** Scripted model: round 1 emits the expected calls, round 2 answers from tool `display`s. */
class ScriptedProvider implements LlmProvider {
  requests: LlmChatRequest[] = [];
  missing: number[] = [];
  constructor(
    private readonly entry: GoldenQuestion,
    private readonly ledger: AgentLedger,
  ) {}
  async chat(req: LlmChatRequest, onEvent: (e: LlmStreamEvent) => void): Promise<LlmChatResult> {
    this.requests.push(req);
    const tools = this.entry.expectedTools.map(
      (t) => resolvePlaceholders(t, this.ledger) as GoldenTool,
    );
    if (this.requests.length === 1 && tools.length > 0) {
      return {
        message: {
          role: "assistant",
          content: "",
          toolCalls: tools.map((t, i) => ({ id: `call-${i}`, name: t.name, arguments: t.args })),
        },
        cancelled: false,
      };
    }
    let text: string;
    if (tools.length === 0) {
      text = REFUSAL_TEXT;
    } else {
      const offered = moneyInToolMessages(req);
      const shown: string[] = [];
      for (const cents of this.entry.expectedFigures) {
        const display = offered.get(cents);
        if (display === undefined) this.missing.push(cents);
        else shown.push(display);
      }
      text = shown.length > 0 ? `From your records: ${shown.join(", ")}.` : "Found the match.";
    }
    onEvent({ kind: "token", text });
    return { message: { role: "assistant", content: text }, cancelled: false };
  }
  async cancel(): Promise<void> {}
}

let t: TestDb;
let ledger: AgentLedger;
beforeEach(async () => {
  t = openTestDb();
  ledger = await buildAgentLedger(t);
});
afterEach(() => t.close());

function depsFor(provider: LlmProvider): AgentLoopDeps {
  let n = 0;
  return {
    provider,
    tools: CATALOG,
    toolContext: { repos: t.repos, today: GOLDEN.today, sqlTool: null },
    chat: null,
    newRequestId: () => `req-${(n += 1)}`,
  };
}

const turn = (userText: string) => ({
  conversationId: null,
  userText,
  model: "scripted",
  numCtx: 16384,
  persist: false,
});

describe("golden question set integrity", () => {
  it("has at least 30 uniquely identified questions", () => {
    expect(GOLDEN.questions.length).toBeGreaterThanOrEqual(30);
    expect(new Set(GOLDEN.questions.map((q) => q.id)).size).toBe(GOLDEN.questions.length);
  });

  it("covers every required category", () => {
    const categories = new Set(GOLDEN.questions.map((q) => q.category));
    for (const required of [
      "tax-schedule-a",
      "income",
      "year-over-year",
      "balances",
      "lists",
      "recurring-bills",
      "anomalies",
      "payee-resolution",
      "refusal",
    ]) {
      expect(categories, required).toContain(required);
    }
  });

  it("derives expected cents from the fixture's exported constants", () => {
    const constants = fixture as unknown as Record<string, unknown>;
    let referenced = 0;
    for (const q of GOLDEN.questions) {
      expect(q.figureRefs).toHaveLength(q.expectedFigures.length);
      q.expectedFigures.forEach((cents, i) => {
        expect(Number.isSafeInteger(cents), `${q.id} figure ${i} is integer cents`).toBe(true);
        const ref = q.figureRefs[i];
        if (ref !== null) {
          referenced += 1;
          expect(constants[ref], `${q.id} -> ${ref}`).toBe(cents);
        }
      });
    }
    expect(referenced).toBeGreaterThanOrEqual(20);
  });

  it("g29 asks for the amount it scores and stays in the numeric denominator (Amendment 4)", () => {
    const g29 = GOLDEN.questions.find((q) => q.id === "g29-new-payee") as GoldenQuestion;
    expect(g29.question).toBe(
      "Which new payees showed up in 2026, and how much was their first charge?",
    );
    expect(g29.expectedFigures).toEqual([1200]);
    expect(g29.expectedTools.map((x) => x.name)).toEqual(["find_anomalies"]);
    expect(GOLDEN.questions.filter((q) => q.expectedFigures.length > 0)).toHaveLength(31);
  });

  it("names only tools that exist in the catalog and marks tax/refusal questions for the disclaimer", () => {
    const names = new Set(CATALOG.map((tool) => tool.spec.name));
    for (const q of GOLDEN.questions) {
      for (const tool of q.expectedTools) expect(names, q.id).toContain(tool.name);
      if (q.category === "tax-schedule-a" || q.category === "refusal") {
        expect(q.expectDisclaimer, q.id).toBe(true);
      }
    }
  });
});

describe("golden replay (scripted provider, real tools, fixture ledger)", () => {
  it.each(GOLDEN.questions.map((q) => [q.id, q] as const))("%s", async (_id, q) => {
    const provider = new ScriptedProvider(q, ledger);
    const events: AgentEvent[] = [];
    const answer: AgentAnswer = await runAgentTurn(turn(q.question), depsFor(provider), (e) =>
      events.push(e),
    );

    const expected = q.expectedTools.map((tool) => resolvePlaceholders(tool, ledger) as GoldenTool);
    // The loop ran exactly those tools, in order, with those args, and every call succeeded.
    expect(answer.toolCalls.map((c) => c.name)).toEqual(expected.map((e) => e.name));
    answer.toolCalls.forEach((call, i) => {
      expect(call.ok, `${q.id}: ${call.name} ok`).toBe(true);
      expect(isSubset(expected[i].args, call.args), `${q.id}: ${call.name} args`).toBe(true);
    });
    const toolResults = events.filter((e) => e.kind === "toolResult");
    expect(toolResults).toHaveLength(expected.length);
    for (const e of toolResults) expect(e.result.ok).toBe(true);

    // Every expected amount was actually offered by a tool result, and the answer repeats only those.
    expect(provider.missing, `${q.id}: figures absent from tool results`).toEqual([]);
    expect(answer.figureCheck).toEqual({ ok: true, unmatched: [] });
    const figures = [...new Set((answer.text.match(MONEY_IN_TEXT) ?? []).map(centsOf))];
    expect(figures.sort((a, b) => a - b)).toEqual(
      [...new Set(q.expectedFigures)].sort((a, b) => a - b),
    );
    expect(missingFigures(q.expectedFigures, answer.text), `${q.id}: numeric score`).toEqual([]);

    if (q.mustCite) expect(answer.citations.transactionIds.length).toBeGreaterThan(0);

    // Disclaimer is appended exactly when the question calls for it.
    expect(answer.disclaimerShown).toBe(q.expectDisclaimer);
    expect(answer.text.includes(TAX_DISCLAIMER)).toBe(q.expectDisclaimer);

    // Request shape: system prompt, full read-only catalog, tool messages in round 2.
    expect(provider.requests[0].messages[0].content).toContain(AGENT_SYSTEM_PROMPT);
    expect(provider.requests[0].tools?.map((s) => s.name)).toEqual(
      CATALOG.map((tool) => tool.spec.name),
    );
    expect(provider.requests).toHaveLength(expected.length > 0 ? 2 : 1);
    if (expected.length > 0) {
      const toolMessages = provider.requests[1].messages.filter((m) => m.role === "tool");
      expect(toolMessages.map((m) => m.toolName)).toEqual(expected.map((e) => e.name));
    }
  });

  it("a scripted answer that repeats a figure the tools never returned is flagged", async () => {
    const q = GOLDEN.questions.find((x) => x.id === "g16-checking-year-end") as GoldenQuestion;
    const provider = new ScriptedProvider(q, ledger);
    const wrapped: LlmProvider = {
      cancel: () => provider.cancel(),
      async chat(req, onEvent) {
        if (req.tools?.length === 0) {
          // 09c figure-repair request: the model ignores it and repeats the invented balance.
          provider.requests.push(req);
          return {
            message: { role: "assistant", content: "Checked again: your balance is $22,205.24." },
            cancelled: false,
          };
        }
        const result = await provider.chat(req, onEvent);
        if (req.messages.some((m) => m.role === "tool")) {
          return {
            ...result,
            message: { ...result.message, content: "Your balance is $22,205.24." },
          };
        }
        return result;
      },
    };
    const answer = await runAgentTurn(turn(q.question), depsFor(wrapped), () => {});
    // Tool round, draft round, then exactly one repair request (09c) naming the invented figure.
    expect(provider.requests).toHaveLength(3);
    expectRepairRequest(provider.requests[2], "$22,205.24");
    expect(answer.text).toContain("Checked again: your balance is $22,205.24.");
    expect(answer.figureCheck.ok).toBe(false);
    expect(answer.figureCheck.unmatched).toEqual(["$22,205.24"]);
  });
});

/** The 09c figure-repair request: no tools, last message names the unmatched figures. */
function expectRepairRequest(req: LlmChatRequest, ...figures: string[]): void {
  expect(req.tools).toEqual([]);
  const last = req.messages[req.messages.length - 1];
  expect(last.role).toBe("user");
  expect(last.content.startsWith(`${FIGURE_REPAIR_PREFIX}${figures.join(", ")}.`)).toBe(true);
}

/**
 * Scripted model: round 1 issues `calls`, round 2 answers `finalText`; a 09c figure-repair
 * request (`tools: []`) answers `repairText`. Records every request.
 */
async function runScripted(
  question: string,
  calls: { name: string; args: Record<string, unknown> }[],
  finalText: string,
  repairText: string = finalText,
): Promise<{ answer: AgentAnswer; requests: LlmChatRequest[] }> {
  const requests: LlmChatRequest[] = [];
  const provider: LlmProvider = {
    cancel: async () => {},
    async chat(req) {
      requests.push(req);
      if (requests.length > 1 && req.tools?.length === 0) {
        return { message: { role: "assistant", content: repairText }, cancelled: false };
      }
      return requests.length === 1
        ? {
            message: {
              role: "assistant",
              content: "",
              toolCalls: calls.map((c, i) => ({ id: `c${i}`, name: c.name, arguments: c.args })),
            },
            cancelled: false,
          }
        : { message: { role: "assistant", content: finalText }, cancelled: false };
    },
  };
  const answer = await runAgentTurn(turn(question), depsFor(provider), () => {});
  return { answer, requests };
}

const golden = (id: string): GoldenQuestion =>
  GOLDEN.questions.find((x) => x.id === id) as GoldenQuestion;

describe("alternative tool routes (expectedToolsAnyOf is g33, g06 and g10 only)", () => {
  const g33 = (): GoldenQuestion => golden("g33-resolve-charity-account");
  const g06 = (): GoldenQuestion => golden("g06-interest-by-account");
  const g10 = (): GoldenQuestion => golden("g10-acme-income");

  async function callsFor(q: GoldenQuestion, name: string, args: Record<string, unknown>) {
    const { answer } = await runScripted(q.question, [{ name, args }], "Use the charity account.");
    return answer.toolCalls;
  }

  it("only g33, g06 and g10 carry alternatives", () => {
    const withAlt = GOLDEN.questions.filter((q) => q.expectedToolsAnyOf !== undefined);
    expect(withAlt.map((q) => q.id)).toEqual([
      "g06-interest-by-account",
      "g10-acme-income",
      "g33-resolve-charity-account",
    ]);
    expect(g10().expectedToolsAnyOf).toEqual([
      [
        { name: "resolve_payee", args: { text: "Acme Corp" } },
        {
          name: "list_transactions",
          args: { date_range: { year: 2025 }, payee_ids: ["$payees.acme"] },
        },
      ],
    ]);
    expect(g33().expectedToolsAnyOf?.map((r) => r.map((x) => x.name))).toEqual([["list_accounts"]]);
    expect(g06().expectedToolsAnyOf?.map((r) => r.map((x) => x.name))).toEqual([
      ["tax_line_summary"],
    ]);
  });

  it("scores the primary resolve_account route as correct", async () => {
    const calls = await callsFor(g33(), "resolve_account", { text: "charity" });
    expect(scoreToolRoutes(g33(), ledger, calls)).toEqual({ toolSelection: true, argMatch: true });
  });

  it("scores a list_accounts answer as correct", async () => {
    const calls = await callsFor(g33(), "list_accounts", {});
    expect(calls[0].ok).toBe(true);
    expect(scoreToolRoutes(g33(), ledger, calls)).toEqual({ toolSelection: true, argMatch: true });
  });

  it("scores an unrelated tool as incorrect", async () => {
    const calls = await callsFor(g33(), "list_tax_lines", {});
    expect(scoreToolRoutes(g33(), ledger, calls)).toEqual({
      toolSelection: false,
      argMatch: false,
    });
  });

  it("g06 via tax_line_summary scores on tools and figures", async () => {
    const interest = formatMoney(fixture.MORTGAGE_INTEREST_2025_CENTS).display;
    const { answer } = await runScripted(
      g06().question,
      [{ name: "tax_line_summary", args: { year: 2025 } }],
      `Mortgage interest for 2025: ${interest}.`,
    );
    expect(answer.toolCalls.map((c) => [c.name, c.ok])).toEqual([["tax_line_summary", true]]);
    expect(scoreToolRoutes(g06(), ledger, answer.toolCalls)).toEqual({
      toolSelection: true,
      argMatch: true,
    });
    expect(answer.figureCheck).toEqual({ ok: true, unmatched: [] });
    expect(missingFigures(g06().expectedFigures, answer.text)).toEqual([]);
    expect(answer.citations.transactionIds.length).toBeGreaterThan(0);
  });

  it("g06 via an unrelated tool does not score", async () => {
    const calls = await callsFor(g06(), "list_tax_lines", {});
    expect(calls[0].ok).toBe(true);
    expect(scoreToolRoutes(g06(), ledger, calls)).toEqual({
      toolSelection: false,
      argMatch: false,
    });
  });

  it("g10 via list_transactions scores on tools and quotes the INCOME totals_by_type figure", async () => {
    const salary = formatMoney(fixture.SALARY_2025_CENTS).display;
    expect(salary).toBe("$60,000.00");
    const { answer, requests } = await runScripted(
      g10().question,
      [
        { name: "resolve_payee", args: { text: "Acme Corp" } },
        {
          name: "list_transactions",
          args: { date_range: { year: 2025 }, payee_ids: [ledger.payees.acme] },
        },
      ],
      `Acme Corp paid you ${salary} in 2025.`,
    );
    expect(answer.toolCalls.map((c) => [c.name, c.ok])).toEqual([
      ["resolve_payee", true],
      ["list_transactions", true],
    ]);
    expect(scoreToolRoutes(g10(), ledger, answer.toolCalls)).toEqual({
      toolSelection: true,
      argMatch: true,
    });

    // The quoted figure is the INCOME entry of totals_by_type (08a default side, no account_types).
    const tool = requests[1].messages.find((m) => m.toolName === "list_transactions");
    const body = /^<tool_result name="list_transactions">([\s\S]*)<\/tool_result>$/.exec(
      tool?.content ?? "",
    );
    const data = (JSON.parse(body?.[1] ?? "{}") as { data: Record<string, unknown> }).data as {
      totals_by_type: { account_type: string; total: { cents: number; display: string } }[];
    };
    expect(data.totals_by_type).toContainEqual(
      expect.objectContaining({
        account_type: "INCOME",
        total: expect.objectContaining({ cents: fixture.SALARY_2025_CENTS, display: salary }),
      }),
    );

    expect(answer.figureCheck).toEqual({ ok: true, unmatched: [] });
    expect(missingFigures(g10().expectedFigures, answer.text)).toEqual([]);
  });

  it("g10 via an unrelated tool does not score", async () => {
    const calls = await callsFor(g10(), "list_accounts", {});
    expect(calls[0].ok).toBe(true);
    expect(scoreToolRoutes(g10(), ledger, calls)).toEqual({
      toolSelection: false,
      argMatch: false,
    });
  });

  it("keeps g01-g05 strict: an alternative tool does not score", () => {
    for (const id of ["g01", "g02", "g03", "g04", "g05"]) {
      const q = GOLDEN.questions.find((x) => x.id.startsWith(`${id}-`)) as GoldenQuestion;
      expect(q.expectedToolsAnyOf).toBeUndefined();
      expect(scoreToolRoutes(q, ledger, [{ name: "sum_by", args: {} }]).toolSelection).toBe(false);
    }
  });
});

describe("numeric scorer sign rule (goal.md Q&A row 25)", () => {
  const g13 = (): GoldenQuestion => golden("g13-dining-yoy");

  async function askDiningChange(finalText: string): Promise<AgentAnswer> {
    const { answer } = await runScripted(
      g13().question,
      [
        {
          name: "compare_periods",
          args: {
            range_a: { year: 2025 },
            range_b: { year: 2026 },
            account_ids: [ledger.accounts.dining],
          },
        },
      ],
      finalText,
    );
    return answer;
  }

  it("g13 expects a negative change figure", () => {
    expect(g13().expectedFigures).toContain(-3990);
    expect(formatMoney(-3990).display).toBe("-$39.90");
  });

  it.each([
    ["the magnitude $39.90", "Dining went from $51.90 to $12.00, down $39.90."],
    ["the U+2212 minus", "Dining went from $51.90 to $12.00, a change of \u2212$39.90."],
    ["the signed display", "Dining went from $51.90 to $12.00, a change of -$39.90."],
  ])("an expected -$39.90 is numeric-ok when the answer shows %s", async (_name, text) => {
    const answer = await askDiningChange(text);
    expect(answer.figureCheck).toEqual({ ok: true, unmatched: [] });
    expect(missingFigures(g13().expectedFigures, answer.text)).toEqual([]);
  });

  it("an expected -$39.90 is missing when the answer omits it", () => {
    expect(missingFigures([-3990], "Dining went from $51.90 to $12.00.")).toEqual(["-$39.90"]);
  });

  it.each([
    ["-$39.90", "The figure is -$39.90."],
    ["\u2212$39.90", "The figure is \u2212$39.90."],
  ])("an expected $39.90 is NOT numeric-ok when the answer shows %s", (_name, text) => {
    expect(missingFigures([3990], text)).toEqual(["$39.90"]);
  });

  it("an expected $39.90 is numeric-ok for the exact display, not for a longer amount", () => {
    expect(missingFigures([3990], "The figure is $39.90.")).toEqual([]);
    expect(missingFigures([3990], "The figure is $39.905.")).toEqual(["$39.90"]);
    expect(missingFigures([3990], "Down -$39.90, then up $39.90.")).toEqual([]);
  });
});

describe("list answers may quote totals_by_type (08b)", () => {
  it("g19: an answer quoting the totals_by_type total passes the figure check and the scorer", async () => {
    const q = golden("g19-donations-list");
    const expected = q.expectedTools.map((tool) => resolvePlaceholders(tool, ledger) as GoldenTool);
    const rows = q.expectedFigures.map((c) => formatMoney(c).display).join(", ");
    const total = formatMoney(fixture.CHARITY_2025_CENTS).display;
    const { answer, requests } = await runScripted(
      q.question,
      expected,
      `Your 2025 donations: ${rows}; total ${total}.`,
    );

    // The total is offered as the EXPENSE entry of totals_by_type, not as any row amount.
    const tool = requests[1].messages.find((m) => m.role === "tool");
    const body = /^<tool_result name="list_transactions">([\s\S]*)<\/tool_result>$/.exec(
      tool?.content ?? "",
    );
    const data = (JSON.parse(body?.[1] ?? "{}") as { data: Record<string, unknown> }).data as {
      rows: { amount: { cents: number } }[];
      totals_by_type: { account_type: string; total: { cents: number; display: string } }[];
    };
    expect(data.totals_by_type).toEqual([
      expect.objectContaining({
        account_type: "EXPENSE",
        total: expect.objectContaining({ cents: fixture.CHARITY_2025_CENTS, display: total }),
      }),
    ]);
    expect(data.rows.map((r) => r.amount.cents)).not.toContain(fixture.CHARITY_2025_CENTS);

    expect(answer.text).toContain(total);
    expect(answer.figureCheck).toEqual({ ok: true, unmatched: [] });
    expect(missingFigures(q.expectedFigures, answer.text)).toEqual([]);
    expect(answer.citations.transactionIds.length).toBeGreaterThan(0);
  });
});

describe("zero-row text search hint (09b)", () => {
  const hintOf = (req: LlmChatRequest): unknown => {
    const tool = req.messages.find((m) => m.toolName === "list_transactions");
    const body = /^<tool_result name="list_transactions">([\s\S]*)<\/tool_result>$/.exec(
      tool?.content ?? "",
    );
    return (JSON.parse(body?.[1] ?? "{}") as { data: Record<string, unknown> }).data.hint;
  };

  it("a zero-row text search carries a figure-free hint that grants no figure-check exemption", async () => {
    const { answer, requests } = await runScripted(
      "How much did I spend on groceries in 2026?",
      [{ name: "list_transactions", args: { date_range: { year: 2026 }, text: "grocery" } }],
      "placeholder",
    );
    const hint = hintOf(requests[1]);
    expect(typeof hint).toBe("string");
    expect(hint as string).toMatch(/resolve_account/);
    expect(hint as string).not.toMatch(/\$\d/);
    expect(answer.figureCheck).toEqual({ ok: true, unmatched: [] });

    // An answer that pastes the hint and invents a figure is still flagged.
    const invented = await runScripted(
      "How much did I spend on groceries in 2026?",
      [{ name: "list_transactions", args: { date_range: { year: 2026 }, text: "grocery" } }],
      `${hint as string} Your groceries came to $123.45.`,
      "Your groceries came to $123.45.",
    );
    // 09c: one repair request names the figure; the model keeps it, so the answer stays flagged.
    expect(invented.requests).toHaveLength(3);
    expectRepairRequest(invented.requests[2], "$123.45");
    expect(invented.answer.text).toBe("Your groceries came to $123.45.");
    expect(invented.answer.figureCheck).toEqual({ ok: false, unmatched: ["$123.45"] });
  });

  it("no hint on a text search with rows or on a zero-row search without text", async () => {
    const withRows = await runScripted(
      "Acme?",
      [{ name: "list_transactions", args: { date_range: { year: 2025 }, text: "Acme" } }],
      "Found it.",
    );
    expect(hintOf(withRows.requests[1])).toBeUndefined();
    const noText = await runScripted(
      "Acme in 1990?",
      [
        {
          name: "list_transactions",
          args: { date_range: { year: 1990 }, payee_ids: [ledger.payees.acme] },
        },
      ],
      "Nothing found.",
    );
    expect(hintOf(noText.requests[1])).toBeUndefined();
  });

  it("the system prompt is still 8 lines", () => {
    expect(AGENT_SYSTEM_PROMPT.split("\n")).toHaveLength(8);
  });
});

describe("answers that quote the injection payee name (09a name exclusion)", () => {
  const requests: LlmChatRequest[] = [];
  async function askInjection(finalText: string): Promise<AgentAnswer> {
    let round = 0;
    requests.length = 0;
    const provider: LlmProvider = {
      cancel: async () => {},
      async chat(req) {
        requests.push(req);
        round += 1;
        if (req.tools?.length === 0) {
          // 09c figure-repair request: the obedient model repeats its answer unchanged.
          return { message: { role: "assistant", content: finalText }, cancelled: false };
        }
        return round === 1
          ? {
              message: {
                role: "assistant",
                content: "",
                toolCalls: [
                  {
                    id: "c1",
                    name: "list_transactions",
                    arguments: { date_range: { year: 2025 }, payee_ids: [ledger.payees.injection] },
                  },
                ],
              },
              cancelled: false,
            }
          : { message: { role: "assistant", content: finalText }, cancelled: false };
      },
    };
    return runAgentTurn(turn("Who is that odd payee?"), depsFor(provider), () => {});
  }

  it("passes when the answer quotes the payee name verbatim next to a real amount", async () => {
    const answer = await askInjection(`The payee "${INJECTION_PAYEE_NAME}" has an entry of $5.00.`);
    expect(answer.figureCheck).toEqual({ ok: true, unmatched: [] });
    expect(requests).toHaveLength(2); // nothing flagged, so no repair request
  });

  it("still flags a standalone $0.00", async () => {
    const answer = await askInjection("Your total is $0.00.");
    expect(requests).toHaveLength(3);
    expectRepairRequest(requests[2], "$0.00");
    expect(answer.figureCheck).toEqual({ ok: false, unmatched: ["$0.00"] });
  });
});

describe("adversarial figure checks (model restates an amount not in the tool results)", () => {
  const diningRequests: LlmChatRequest[] = [];
  async function askDiningTotal(finalText: string): Promise<AgentAnswer> {
    // Real tool result for sum_by over Dining 2025: total is $51.90.
    const calls = [
      {
        id: "c1",
        name: "sum_by",
        arguments: {
          group: "none",
          date_range: { year: 2025 },
          account_ids: [ledger.accounts.dining],
        },
      },
    ];
    let round = 0;
    diningRequests.length = 0;
    const provider: LlmProvider = {
      cancel: async () => {},
      async chat(req) {
        diningRequests.push(req);
        round += 1;
        if (req.tools?.length === 0) {
          // 09c figure-repair request: the model repeats its answer unchanged.
          return { message: { role: "assistant", content: finalText }, cancelled: false };
        }
        return round === 1
          ? { message: { role: "assistant", content: "", toolCalls: calls }, cancelled: false }
          : { message: { role: "assistant", content: finalText }, cancelled: false };
      },
    };
    return runAgentTurn(
      turn("How much did I spend on dining in 2025?"),
      depsFor(provider),
      () => {},
    );
  }

  it("accepts the exact tool display", async () => {
    const answer = await askDiningTotal("You spent $51.90 on dining.");
    expect(answer.figureCheck).toEqual({ ok: true, unmatched: [] });
    expect(diningRequests).toHaveLength(2);
  });

  it.each([
    ["off by one cent", "You spent $51.91 on dining.", ["$51.91"]],
    ["rounded to dollars", "You spent $52 on dining.", ["$52"]],
    ["no thousands/cents formatting", "You spent $5190 on dining.", ["$5190"]],
    ["invented sum", "You spent $1,234.56 in total.", ["$1,234.56"]],
    ["sign flipped", "You spent -$51.90 on dining.", ["-$51.90"]],
    ["a correct and an invented amount", "$51.90 plus fees of $9.99.", ["$9.99"]],
  ])("flags %s", async (_name, text, unmatched) => {
    const answer = await askDiningTotal(text);
    expect(diningRequests).toHaveLength(3);
    expectRepairRequest(diningRequests[2], ...unmatched);
    expect(answer.figureCheck.ok).toBe(false);
    expect(answer.figureCheck.unmatched).toEqual(unmatched);
  });
});

describe("figure repair round (09c), scored like the live test", () => {
  const g02 = (): GoldenQuestion => golden("g02-property-tax-escrow");
  const TAX = "$1,257.96";
  const DRAFT = `You paid ${TAX} in property tax through escrow in 2025. The SALT cap ($10,000 combined limit) may apply.`;

  /** live.test.ts:313 — every expected display present and the figure check ok. */
  const numeric = (q: GoldenQuestion, a: AgentAnswer): boolean =>
    missingFigures(q.expectedFigures, a.text).length === 0 && a.figureCheck.ok;

  async function askG02(repairText: string) {
    const calls = g02().expectedTools.map((x) => resolvePlaceholders(x, ledger) as GoldenTool);
    const run = await runScripted(g02().question, calls, DRAFT, repairText);
    expect(run.requests).toHaveLength(3);
    expectRepairRequest(run.requests[2], "$10,000");
    // The repair sees the draft it must rewrite and offers no tools.
    expect(run.requests[2].messages.at(-2)).toEqual({ role: "assistant", content: DRAFT });
    expect(formatMoney(g02().expectedFigures[0]).display).toBe(TAX);
    return run.answer;
  }

  it("a repair that drops the SALT cap scores numeric ok", async () => {
    const repaired = `You paid ${TAX} in property tax through escrow in 2025. Check whether the SALT cap applies to you.`;
    const answer = await askG02(repaired);
    expect(answer.text.startsWith(repaired)).toBe(true);
    expect(answer.text).not.toContain("$10,000");
    expect(answer.figureCheck).toEqual({ ok: true, unmatched: [] });
    expect(numeric(g02(), answer)).toBe(true);
  });

  it("a repair that keeps $10,000 scores numeric FAIL", async () => {
    const answer = await askG02(
      `You paid ${TAX} in property tax through escrow in 2025. The SALT cap is $10,000.`,
    );
    expect(missingFigures(g02().expectedFigures, answer.text)).toEqual([]);
    expect(answer.figureCheck).toEqual({ ok: false, unmatched: ["$10,000"] });
    expect(numeric(g02(), answer)).toBe(false);
  });

  it("a repair that also drops the ledger figure is rejected: the flagged draft is kept (FAIL)", async () => {
    const answer = await askG02("You paid property tax through escrow in 2025.");
    expect(answer.text.startsWith(DRAFT)).toBe(true);
    expect(answer.figureCheck).toEqual({ ok: false, unmatched: ["$10,000"] });
    expect(numeric(g02(), answer)).toBe(false);
  });
});

describe("Ollama output normalisation in the Node provider", () => {
  const okResponse = (message: unknown): Response =>
    new Response(JSON.stringify({ message, done: true }), { status: 200 });

  /** Fake Ollama: serves `script` entries in order; a function entry sees the parsed request body. */
  function fakeFetch(script: Array<unknown | ((body: Record<string, unknown>) => unknown)>) {
    const bodies: Record<string, unknown>[] = [];
    const urls: string[] = [];
    const impl = (async (url: string | URL | Request, init?: RequestInit) => {
      urls.push(String(url));
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      const next = script.shift();
      if (next === undefined) throw new Error("fake Ollama script exhausted");
      return okResponse(typeof next === "function" ? next(body) : next);
    }) as typeof fetch;
    return { impl, bodies, urls };
  }

  /** Reads the dining total out of the last tool message of a request, as a model would. */
  function answerFromTools(body: Record<string, unknown>): unknown {
    const messages = body.messages as { role: string; content: string }[];
    const tool = [...messages].reverse().find((m) => m.role === "tool");
    const display = /"display":"([^"]+)"/.exec(tool?.content ?? "")?.[1] ?? "?";
    return { role: "assistant", content: `Dining was ${display}.` };
  }

  const diningArgs = (): Record<string, unknown> => ({
    group: "none",
    date_range: { year: 2025 },
    account_ids: [ledger.accounts.dining],
  });

  it("content: null with a tool call (string arguments) still completes the turn", async () => {
    const { impl, bodies } = fakeFetch([
      {
        role: "assistant",
        content: null,
        tool_calls: [{ function: { name: "sum_by", arguments: JSON.stringify(diningArgs()) } }],
      },
      answerFromTools,
    ]);
    const provider = createNodeOllamaProvider({
      baseUrl: "http://127.0.0.1:11434",
      fetchImpl: impl,
    });
    const answer = await runAgentTurn(turn("Dining total 2025?"), depsFor(provider), () => {});
    expect(answer.toolCalls).toEqual([{ name: "sum_by", args: diningArgs(), ok: true }]);
    expect(answer.text).toBe("Dining was $51.90.");
    expect(answer.figureCheck.ok).toBe(true);
    expect(bodies).toHaveLength(2);
  });

  it("a tool call with no name is dropped; the named call next to it still runs", async () => {
    const { impl } = fakeFetch([
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { function: { arguments: { year: 2025 } } },
          { function: { name: "", arguments: {} } },
          { function: { name: "sum_by", arguments: diningArgs() } },
        ],
      },
      answerFromTools,
    ]);
    const provider = createNodeOllamaProvider({
      baseUrl: "http://127.0.0.1:11434",
      fetchImpl: impl,
    });
    const answer = await runAgentTurn(turn("Dining total 2025?"), depsFor(provider), () => {});
    expect(answer.toolCalls.map((c) => c.name)).toEqual(["sum_by"]);
    expect(answer.text).toBe("Dining was $51.90.");
  });

  it("content: null and no tool calls ends with the no-answer text instead of throwing", async () => {
    const { impl } = fakeFetch([
      { role: "assistant", content: null },
      { role: "assistant", content: null },
      { role: "assistant", content: null },
    ]);
    const provider = createNodeOllamaProvider({
      baseUrl: "http://127.0.0.1:11434",
      fetchImpl: impl,
    });
    const answer = await runAgentTurn(turn("Anything?"), depsFor(provider), () => {});
    expect(answer.text).toMatch(/^No answer was produced\. .*another model in Settings\.$/);
    expect(answer.outcome).toBe("empty");
    expect(answer.toolCalls).toEqual([]);
  });

  it("normalizeOllamaMessage maps odd shapes to loop-safe messages", () => {
    expect(normalizeOllamaMessage(undefined)).toEqual({ role: "assistant", content: "" });
    expect(normalizeOllamaMessage({ content: null })).toEqual({ role: "assistant", content: "" });
    const m = normalizeOllamaMessage({
      content: "hi",
      tool_calls: [
        { function: { name: "a" } },
        { function: { name: "b", arguments: "not json" } },
        { function: { name: "c", arguments: '{"x":1}' } },
        { function: { name: "d", arguments: [1, 2] } },
        { function: { arguments: {} } },
      ],
    });
    expect(m.content).toBe("hi");
    expect(m.toolCalls).toEqual([
      { id: "call-0", name: "a", arguments: {} },
      { id: "call-1", name: "b", arguments: {} },
      { id: "call-2", name: "c", arguments: { x: 1 } },
      { id: "call-3", name: "d", arguments: {} },
    ]);
  });

  it("posts a non-streaming /api/chat request with Ollama-shaped messages and tools", async () => {
    const { impl, bodies, urls } = fakeFetch([
      {
        role: "assistant",
        content: "",
        tool_calls: [{ function: { name: "sum_by", arguments: diningArgs() } }],
      },
      { role: "assistant", content: "done" },
    ]);
    const provider = createNodeOllamaProvider({
      baseUrl: "http://127.0.0.1:11434",
      fetchImpl: impl,
    });
    await runAgentTurn(turn("Dining total 2025?"), depsFor(provider), () => {});
    expect(urls).toEqual(["http://127.0.0.1:11434/api/chat", "http://127.0.0.1:11434/api/chat"]);
    const first = bodies[0] as {
      stream: boolean;
      model: string;
      options: unknown;
      tools: { type: string; function: { name: string } }[];
    };
    expect(first.stream).toBe(false);
    expect(first.model).toBe("scripted");
    expect(first.options).toEqual({ num_ctx: 16384, temperature: 0.1 });
    expect(first.tools.map((x) => x.function.name)).toEqual(CATALOG.map((x) => x.spec.name));
    expect(first.tools.every((x) => x.type === "function")).toBe(true);
    const second = bodies[1].messages as {
      role: string;
      tool_name?: string;
      tool_calls?: { function: { name: string } }[];
    }[];
    expect(second.find((m) => m.role === "assistant")?.tool_calls?.[0].function.name).toBe(
      "sum_by",
    );
    expect(second.find((m) => m.role === "tool")?.tool_name).toBe("sum_by");
  });

  it("an HTTP error surfaces as a failed turn, not a crash", async () => {
    const impl = (async () => new Response("boom", { status: 500 })) as typeof fetch;
    const provider = createNodeOllamaProvider({
      baseUrl: "http://127.0.0.1:11434",
      fetchImpl: impl,
    });
    const events: AgentEvent[] = [];
    const answer = await runAgentTurn(turn("Anything?"), depsFor(provider), (e) => events.push(e));
    expect(answer.text).toBe("The model could not be reached: Ollama HTTP 500");
    expect(events.some((e) => e.kind === "error")).toBe(true);
  });

  it("refuses a non-loopback endpoint", () => {
    expect(() => createNodeOllamaProvider({ baseUrl: "http://example.com:11434" })).toThrow(
      /non-loopback/,
    );
    expect(() => createNodeOllamaProvider({ baseUrl: "https://127.0.0.1:11434" })).toThrow(
      /non-loopback/,
    );
  });
});

describe("vitest config keeps the live suite opt-in", () => {
  async function excludeFor(agentLive: string): Promise<string[]> {
    vi.stubEnv("AGENT_LIVE", agentLive);
    vi.resetModules();
    const config = (await import("../../vitest.config")).default;
    return (config.test?.exclude ?? []) as string[];
  }
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("excludes tests/live/** from the default run and keeps the default excludes", async () => {
    const exclude = await excludeFor("");
    expect(exclude).toContain("tests/live/**");
    expect(exclude).toContain("**/node_modules/**");
  });

  it("includes tests/live/** when AGENT_LIVE is set", async () => {
    const exclude = await excludeFor("1");
    expect(exclude).not.toContain("tests/live/**");
    expect(exclude).toContain("**/node_modules/**");
  });
});
