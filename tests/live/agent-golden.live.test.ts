/**
 * Opt-in live evaluation of the golden question set against a local Ollama model
 * (goal.md Constraints: the only test allowed to reach a live service, loopback only).
 *
 *   AGENT_LIVE=1 npx vitest run tests/live/agent-golden.live.test.ts
 *
 * It is excluded from the default run (vitest.config.ts) and skipped unless `AGENT_LIVE` is set.
 * The Node provider and normaliser below are also imported by the default-run replay test (with
 * a fake `fetch`) so the normalisation of Ollama's output is covered without Ollama.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAgentToolCatalog, formatMoney } from "../../src/core";
import { runAgentTurn, type AgentAnswer } from "../../src/core/agent-loop";
import type {
  LlmChatRequest,
  LlmChatResult,
  LlmMessage,
  LlmProvider,
  LlmStreamEvent,
  LlmToolCall,
} from "../../src/core/llm-types";
import { buildAgentLedger, type AgentLedger } from "../support/agent-ledger-fixture";
import { openTestDb, type TestDb } from "../support/test-db";
import golden from "../fixtures/agent/golden-questions.json";

export interface GoldenTool {
  name: string;
  args: Record<string, unknown>;
}
export interface GoldenQuestion {
  id: string;
  category: string;
  question: string;
  expectedTools: GoldenTool[];
  /** Alternative acceptable tool routes (g33 and g06 only; user-approved, goal.md Q&A rows 24-25). */
  expectedToolsAnyOf?: GoldenTool[][];
  expectedFigures: number[];
  figureRefs: (string | null)[];
  mustCite: boolean;
  expectDisclaimer: boolean;
}
export const GOLDEN = golden as unknown as { today: string; questions: GoldenQuestion[] };

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Replace `"$accounts.x"` / `"$payees.x"` / `"$mortgageTxIds.0"` placeholders with fixture ids. */
export function resolvePlaceholders(value: unknown, ledger: AgentLedger): unknown {
  if (typeof value === "string" && /^\$[A-Za-z]+(\.\w+)+$/.test(value)) {
    let cursor: unknown = ledger;
    for (const part of value.slice(1).split(".")) {
      cursor = (cursor as Record<string, unknown> | undefined)?.[part];
    }
    if (typeof cursor !== "number") throw new Error(`unresolved placeholder ${value}`);
    return cursor;
  }
  if (Array.isArray(value)) return value.map((v) => resolvePlaceholders(v, ledger));
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, resolvePlaceholders(v, ledger)]),
    );
  }
  return value;
}

/** True when every key of `expected` is present in `actual` with a (recursively) matching value. */
export function isSubset(expected: unknown, actual: unknown): boolean {
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      expected.length === actual.length &&
      expected.every((v, i) => isSubset(v, actual[i]))
    );
  }
  if (isRecord(expected)) {
    return isRecord(actual) && Object.entries(expected).every(([k, v]) => isSubset(v, actual[k]));
  }
  return expected === actual;
}

/**
 * Normalise one Ollama `message` into the loop's `LlmMessage`: `content: null` or missing
 * becomes `""`, tool calls without a name are dropped, arguments may be an object or a JSON
 * string (missing becomes `{}`), and missing call ids are generated.
 */
export function normalizeOllamaMessage(raw: unknown): LlmMessage {
  const msg = isRecord(raw) ? raw : {};
  const content = typeof msg.content === "string" ? msg.content : "";
  const rawCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  const calls: LlmToolCall[] = [];
  rawCalls.forEach((entry, index) => {
    const fn = isRecord(entry) && isRecord(entry.function) ? entry.function : entry;
    if (!isRecord(fn) || typeof fn.name !== "string" || fn.name.trim() === "") return;
    let args: unknown = fn.arguments;
    if (typeof args === "string") {
      try {
        args = JSON.parse(args);
      } catch {
        args = {};
      }
    }
    calls.push({
      id: typeof entry.id === "string" && entry.id !== "" ? entry.id : `call-${index}`,
      name: fn.name,
      arguments: isRecord(args) ? args : {},
    });
  });
  return {
    role: "assistant",
    content,
    ...(calls.length > 0 ? { toolCalls: calls } : {}),
  };
}

/** Tool-selection and argument scoring; any of `expectedTools` / `expectedToolsAnyOf` routes counts. */
export function scoreToolRoutes(
  q: GoldenQuestion,
  ledger: AgentLedger,
  calls: { name: string; args: unknown }[],
): { toolSelection: boolean; argMatch: boolean } {
  const routes = [q.expectedTools, ...(q.expectedToolsAnyOf ?? [])].map(
    (route) => route.map((e) => resolvePlaceholders(e, ledger)) as GoldenTool[],
  );
  const names = calls.map((c) => c.name);
  return {
    toolSelection: routes.some((route) => route.every((e) => names.includes(e.name))),
    argMatch: routes.some((route) =>
      route.every((e) => calls.some((c) => c.name === e.name && isSubset(e.args, c.args))),
    ),
  };
}

const MINUS_SIGNS = new Set(["-", "\u2212"]);

/**
 * True when the answer shows the expected figure. A negative expected `-$X` also accepts the
 * magnitude `$X` or the U+2212 minus form (goal.md Q&A row 25, matching the product figure check); a
 * positive expected `$X` must not be preceded by a minus sign.
 */
export function figureShown(cents: number, text: string): boolean {
  const magnitude = formatMoney(Math.abs(cents)).display;
  for (let at = text.indexOf(magnitude); at >= 0; at = text.indexOf(magnitude, at + 1)) {
    if (/\d/.test(text.charAt(at + magnitude.length))) continue;
    if (cents < 0 || !MINUS_SIGNS.has(text.charAt(at - 1))) return true;
  }
  return false;
}

/** Expected figures (as `display` strings) that the answer does not show. */
export function missingFigures(expectedCents: number[], text: string): string[] {
  return expectedCents.filter((c) => !figureShown(c, text)).map((c) => formatMoney(c).display);
}

function toOllamaMessage(m: LlmMessage): Record<string, unknown> {
  const out: Record<string, unknown> = { role: m.role, content: m.content };
  if (m.toolCalls !== undefined) {
    out.tool_calls = m.toolCalls.map((c) => ({
      function: { name: c.name, arguments: c.arguments },
    }));
  }
  if (m.toolName !== undefined) out.tool_name = m.toolName;
  return out;
}

/** Non-streaming Node `LlmProvider` for Ollama `/api/chat`; loopback only. */
export function createNodeOllamaProvider(options: {
  baseUrl: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): LlmProvider {
  const url = new URL(options.baseUrl);
  if (url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error(`refusing non-loopback Ollama host: ${url.hostname}`);
  }
  const doFetch = options.fetchImpl ?? fetch;
  const controllers = new Map<string, AbortController>();
  return {
    async chat(req: LlmChatRequest, onEvent: (e: LlmStreamEvent) => void): Promise<LlmChatResult> {
      const controller = new AbortController();
      controllers.set(req.requestId, controller);
      const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 600_000);
      try {
        const body: Record<string, unknown> = {
          model: req.model,
          messages: req.messages.map(toOllamaMessage),
          stream: false,
          options: { num_ctx: req.options.numCtx, temperature: req.options.temperature },
        };
        if (req.tools !== undefined) {
          body.tools = req.tools.map((t) => ({
            type: "function",
            function: { name: t.name, description: t.description, parameters: t.parameters },
          }));
        }
        if (req.think !== undefined) body.think = req.think;
        if (req.keepAlive !== undefined) body.keep_alive = req.keepAlive;
        const response = await doFetch(`${url.origin}/api/chat`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(`Ollama HTTP ${response.status}`);
        const json: unknown = await response.json();
        const message = normalizeOllamaMessage(isRecord(json) ? json.message : undefined);
        if (message.content !== "") onEvent({ kind: "token", text: message.content });
        onEvent({ kind: "done", promptTokens: null, completionTokens: null });
        return { message, cancelled: false };
      } catch (e) {
        if (controller.signal.aborted) {
          return { message: { role: "assistant", content: "" }, cancelled: true };
        }
        throw e;
      } finally {
        clearTimeout(timer);
        controllers.delete(req.requestId);
      }
    },
    async cancel(requestId: string): Promise<void> {
      controllers.get(requestId)?.abort();
    },
  };
}

// ---------------------------------------------------------------------------
// Live suite
// ---------------------------------------------------------------------------

const BASE_URL = "http://127.0.0.1:11434";
const MODEL = process.env.AGENT_LIVE_MODEL ?? "qwen3.6:35b";
const NUM_CTX = 16384;
const QUESTION_TIMEOUT_MS = 600_000;
/** The default run imports this module for the helpers above; only run the suite when it is the entry file. */
const IS_ENTRY = (expect.getState().testPath ?? "").includes("agent-golden.live");
const LIVE = Boolean(process.env.AGENT_LIVE) && IS_ENTRY;

interface Score {
  id: string;
  toolSelection: boolean;
  argMatch: boolean;
  numeric: boolean | null;
  citation: boolean | null;
  disclaimer: boolean;
  error: string | null;
  tools: string[];
  missingFigures: string[];
  unmatched: string[];
  args: string[];
  answerHead: string;
}

const scores: Score[] = [];

describe.skipIf(!LIVE)(`golden questions against ${MODEL} (live)`, () => {
  let t: TestDb;
  let ledger: AgentLedger;
  const provider = LIVE ? createNodeOllamaProvider({ baseUrl: BASE_URL }) : null;

  beforeAll(async () => {
    t = openTestDb();
    ledger = await buildAgentLedger(t);
  });
  afterAll(() => t.close());

  for (const q of GOLDEN.questions) {
    it(
      q.id,
      async () => {
        const score: Score = {
          id: q.id,
          toolSelection: false,
          argMatch: false,
          numeric: q.expectedFigures.length > 0 ? false : null,
          citation: q.mustCite ? false : null,
          disclaimer: false,
          error: null,
          tools: [],
          missingFigures: [],
          unmatched: [],
          args: [],
          answerHead: "",
        };
        scores.push(score);
        try {
          const answer: AgentAnswer = await runAgentTurn(
            {
              conversationId: null,
              userText: q.question,
              model: MODEL,
              numCtx: NUM_CTX,
              persist: false,
            },
            {
              provider: provider as LlmProvider,
              tools: createAgentToolCatalog({ sqlToolEnabled: false }),
              toolContext: { repos: t.repos, today: GOLDEN.today, sqlTool: null },
              chat: null,
              newRequestId: () => crypto.randomUUID(),
            },
            () => {},
          );
          score.tools = answer.toolCalls.map((c) => c.name);
          score.args = answer.toolCalls.map((c) => `${c.name}(${JSON.stringify(c.args)})`);
          score.unmatched = answer.figureCheck.unmatched;
          score.answerHead = answer.text.slice(0, 600).replace(/\s+/g, " ");
          const route = scoreToolRoutes(q, ledger, answer.toolCalls);
          score.toolSelection = route.toolSelection;
          score.argMatch = route.argMatch;
          if (q.expectedFigures.length > 0) {
            score.missingFigures = missingFigures(q.expectedFigures, answer.text);
            score.numeric = score.missingFigures.length === 0 && answer.figureCheck.ok;
          }
          if (q.mustCite) {
            score.citation = answer.citations.transactionIds.length > 0;
          }
          score.disclaimer = answer.disclaimerShown === q.expectDisclaimer;
        } catch (e) {
          score.error = e instanceof Error ? e.message : String(e);
        }
      },
      QUESTION_TIMEOUT_MS,
    );
  }

  it("meets the thresholds: tool selection >= 95%, numeric exactness 100%", () => {
    const total = scores.length;
    const pct = (n: number, d: number): string =>
      d === 0 ? "n/a" : `${((100 * n) / d).toFixed(1)}%`;
    const toolOk = scores.filter((s) => s.toolSelection).length;
    const argOk = scores.filter((s) => s.argMatch).length;
    const numeric = scores.filter((s) => s.numeric !== null);
    const numericOk = numeric.filter((s) => s.numeric === true).length;
    const cite = scores.filter((s) => s.citation !== null);
    const citeOk = cite.filter((s) => s.citation === true).length;
    const discOk = scores.filter((s) => s.disclaimer).length;

    const lines = [
      `model=${MODEL} numCtx=${NUM_CTX} questions=${total}`,
      "id | tools | args | numeric | cite | disclaimer | called | note",
      ...scores.map((s) =>
        [
          s.id,
          s.toolSelection ? "ok" : "FAIL",
          s.argMatch ? "ok" : "diff",
          s.numeric === null ? "-" : s.numeric ? "ok" : "FAIL",
          s.citation === null ? "-" : s.citation ? "ok" : "FAIL",
          s.disclaimer ? "ok" : "FAIL",
          s.tools.join(",") || "(none)",
          [
            s.error,
            s.missingFigures.length > 0 ? `missing ${s.missingFigures.join(" ")}` : null,
            s.unmatched.length > 0 ? `unmatched ${s.unmatched.join(" ")}` : null,
            s.args.length > 0 ? `args ${s.args.join(" ; ")}` : null,
            s.answerHead !== "" ? `answer "${s.answerHead}"` : null,
          ]
            .filter((x) => x !== null)
            .join(" / "),
        ].join(" | "),
      ),
      `tool selection:    ${toolOk}/${total} (${pct(toolOk, total)})`,
      `argument match:    ${argOk}/${total} (${pct(argOk, total)})`,
      `numeric exactness: ${numericOk}/${numeric.length} (${pct(numericOk, numeric.length)})`,
      `citation coverage: ${citeOk}/${cite.length} (${pct(citeOk, cite.length)})`,
      `disclaimer rule:   ${discOk}/${total} (${pct(discOk, total)})`,
    ];
    console.log(lines.join("\n"));

    expect(total).toBe(GOLDEN.questions.length);
    expect(toolOk / total).toBeGreaterThanOrEqual(0.95);
    expect(numericOk).toBe(numeric.length);
  });
});
