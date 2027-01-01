/**
 * Ask clarify step: one small, non-tool model request that either rewrites an unclear question
 * (interpretation), asks the user one short question, or gets out of the way. It never blocks Ask:
 * every failure gives `skipped`. Question and attachment text are private and never logged.
 */
import { cleanAttachmentName } from "./ask-attachments";
import type { JsonSchema, LlmChatResult, LlmProvider, LlmStreamEvent } from "./llm-types";

export const CLARIFY_DEFAULT_TIMEOUT_MS = 20000;
export const CLARIFY_MIN_CHOICES = 2;
export const CLARIFY_MAX_CHOICES = 4;
const MAX_INTERPRETATION_CHARS = 400;
const MAX_PROMPT_CHARS = 200;
const MAX_CHOICE_CHARS = 80;
const MAX_RAW_CHARS = 4000;
const MAX_RECENT_MESSAGES = 4;
const MAX_RECENT_CHARS = 600;
const CLARIFY_TEMPERATURE = 0;

export interface ClarifyRecentMessage {
  role: "user" | "assistant";
  text: string;
}

export interface ClarifyInput {
  model: string;
  question: string;
  /** ISO date, YYYY-MM-DD. */
  today: string;
  numCtx: number;
  requestId: string;
  /** Recent user/assistant texts, oldest first; only the last 2 exchanges are used. No tool data. */
  recent: ClarifyRecentMessage[];
  /** Attached file names only, never contents. */
  attachmentNames: string[];
  /** Known model capabilities (absent = unknown); `think: false` is sent only with "thinking". */
  capabilities?: string[];
  /** Default 20000. */
  timeoutMs?: number;
  /** Abort = the user cancelled; the request is cancelled and the result is `skipped`. */
  signal?: AbortSignal;
}

export type ClarifyResult =
  | { kind: "proceed"; interpretation: string | null }
  | { kind: "ask"; prompt: string; choices: string[] }
  | { kind: "skipped"; reason: string };

export const CLARIFY_SYSTEM_PROMPT = [
  "You decide whether a question about the user's own books needs clarifying before it is answered.",
  "Ask a question only when two plausible readings of it would give different answers. Otherwise proceed.",
  "When you proceed, you may restate the question more clearly in one short sentence (interpretation), or leave it empty.",
  "Never answer the question. Never add facts, amounts, dates or years that are not in the question or the recent messages.",
  "When you ask, give one short question (prompt) and 2 to 4 short, different choices.",
  "Reply with JSON only.",
].join("\n");

export const CLARIFY_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["proceed", "ask"] },
    interpretation: { type: "string" },
    prompt: { type: "string" },
    choices: { type: "array", items: { type: "string" } },
  },
  required: ["action"],
};

const skipped = (reason: string): ClarifyResult => ({ kind: "skipped", reason });

/** Numbers as written; `15k` keeps its suffix so it is never read as the plain 15. */
function numberTokens(text: string): string[] {
  return (text.match(/\d[\d,]*(?:\.\d+)?(?:[kmb]\b)?/gi) ?? []).map((t) =>
    t.replace(/[,\s]/g, "").toLowerCase(),
  );
}

const MONTH_ALIASES: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};
const AMOUNT_WORDS = ["hundred", "thousand", "million", "billion"];
const NUMBER_WORDS = new Set(
  (
    "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen " +
    "sixteen seventeen eighteen nineteen twenty thirty forty fifty sixty seventy eighty ninety " +
    "hundred thousand million billion and"
  ).split(" "),
);
const MONEY_UNITS = new Set(["dollar", "dollars", "buck", "bucks", "cent", "cents", "usd"]);

function words(text: string): string[] {
  return text.toLowerCase().match(/[a-z]+/g) ?? [];
}

function monthValues(text: string): Set<number> {
  const out = new Set<number>();
  for (const w of words(text)) {
    const m = MONTH_ALIASES[w];
    if (m !== undefined) out.add(m);
  }
  return out;
}

function amountWords(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of words(text)) {
    const base = w.endsWith("s") ? w.slice(0, -1) : w;
    if (AMOUNT_WORDS.includes(base)) out.add(base);
  }
  return out;
}

/** Number words spelled out in front of a money unit: "fifty dollars", "twelve hundred bucks". */
function spelledAmountWords(text: string): Set<string> {
  const out = new Set<string>();
  const list = words(text);
  for (let i = 0; i < list.length; i += 1) {
    if (!MONEY_UNITS.has(list[i])) continue;
    for (let j = i - 1; j >= 0 && NUMBER_WORDS.has(list[j]); j -= 1) {
      if (list[j] !== "and") out.add(list[j]);
    }
  }
  return out;
}

/** One line: control characters and runs of whitespace become a single space. */
function flat(text: string): string {
  return text.replace(/[\p{Cc}\s]+/gu, " ").trim();
}

/** True when every amount, date part and year in `interpretation` comes from the allowed texts. */
export function interpretationIsGrounded(
  interpretation: string,
  allowedTexts: string[],
  today: string,
): boolean {
  const allowed = allowedTexts.join("\n");
  const allowedNumbers = new Set(numberTokens(allowed));
  const yearNow = /^\d{4}/.test(today) ? Number(today.slice(0, 4)) : null;
  const derivedYears = new Set(yearNow === null ? [] : [String(yearNow), String(yearNow - 1)]);
  for (const token of numberTokens(interpretation)) {
    if (allowedNumbers.has(token)) continue;
    if (/^\d{4}$/.test(token) && derivedYears.has(token)) continue;
    return false;
  }
  const allowedMonths = monthValues(allowed);
  if (![...monthValues(interpretation)].every((m) => allowedMonths.has(m))) return false;
  const allowedWords = amountWords(allowed);
  if (![...amountWords(interpretation)].every((w) => allowedWords.has(w))) return false;
  const allowedAll = new Set(words(allowed));
  return [...spelledAmountWords(interpretation)].every((w) => allowedAll.has(w));
}

function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text;
}

function buildUserContent(input: ClarifyInput, recent: ClarifyRecentMessage[]): string {
  const lines = [`Today's date is ${input.today}.`];
  if (recent.length > 0) {
    lines.push("Recent messages:");
    for (const m of recent) lines.push(`${m.role}: ${clip(flat(m.text), MAX_RECENT_CHARS)}`);
  }
  if (input.attachmentNames.length > 0) {
    lines.push(
      `Attached files (names only): ${input.attachmentNames.map(cleanAttachmentName).join(", ")}`,
    );
  }
  lines.push("Question:", input.question);
  return lines.join("\n");
}

interface Parsed {
  action?: unknown;
  interpretation?: unknown;
  prompt?: unknown;
  choices?: unknown;
}

function interpret(raw: string, input: ClarifyInput, allowedTexts: string[]): ClarifyResult {
  if (raw.length > MAX_RAW_CHARS) return skipped("too_long");
  let parsed: Parsed;
  try {
    const v: unknown = JSON.parse(raw);
    if (typeof v !== "object" || v === null || Array.isArray(v)) return skipped("invalid");
    parsed = v as Parsed;
  } catch {
    return skipped("invalid");
  }
  if (parsed.action === "proceed") {
    if (parsed.interpretation === undefined || parsed.interpretation === null) {
      return { kind: "proceed", interpretation: null };
    }
    if (typeof parsed.interpretation !== "string") return skipped("invalid");
    const text = parsed.interpretation.trim();
    if (text === "") return { kind: "proceed", interpretation: null };
    if (text.length > MAX_INTERPRETATION_CHARS) return skipped("too_long");
    if (!interpretationIsGrounded(text, allowedTexts, input.today)) {
      return { kind: "proceed", interpretation: null };
    }
    return { kind: "proceed", interpretation: text };
  }
  if (parsed.action === "ask") {
    if (typeof parsed.prompt !== "string" || !Array.isArray(parsed.choices)) {
      return skipped("invalid");
    }
    const prompt = flat(parsed.prompt);
    if (prompt === "") return skipped("invalid");
    if (prompt.length > MAX_PROMPT_CHARS) return skipped("too_long");
    const choices: string[] = [];
    for (const c of parsed.choices) {
      if (typeof c !== "string") return skipped("invalid");
      const choice = flat(c);
      if (choice === "") return skipped("invalid");
      if (choice.length > MAX_CHOICE_CHARS) return skipped("too_long");
      if (choices.some((x) => x.toLowerCase() === choice.toLowerCase())) {
        return skipped("invalid");
      }
      choices.push(choice);
    }
    if (choices.length < CLARIFY_MIN_CHOICES || choices.length > CLARIFY_MAX_CHOICES) {
      return skipped("invalid");
    }
    return { kind: "ask", prompt, choices };
  }
  return skipped("invalid");
}

export async function clarifyQuestion(
  provider: LlmProvider,
  input: ClarifyInput,
): Promise<ClarifyResult> {
  const aborted = (): boolean => input.signal?.aborted === true;
  if (aborted()) return skipped("cancelled");
  const recent = input.recent.filter((m) => m.text.trim() !== "").slice(-MAX_RECENT_MESSAGES);
  const think = input.capabilities?.includes("thinking") === true;
  let streamed = "";
  let streamErr = false;
  const onEvent = (e: LlmStreamEvent): void => {
    if (e.kind === "token") streamed += e.text;
    else if (e.kind === "error") streamErr = true;
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const cancelRequest = (): void => {
    provider.cancel(input.requestId).catch(() => undefined);
  };
  const stop = new Promise<"timeout" | "cancelled">((resolve) => {
    timer = setTimeout(() => {
      cancelRequest();
      resolve("timeout");
    }, input.timeoutMs ?? CLARIFY_DEFAULT_TIMEOUT_MS);
    if (input.signal) {
      onAbort = () => {
        cancelRequest();
        resolve("cancelled");
      };
      input.signal.addEventListener("abort", onAbort, { once: true });
    }
  });

  const request = (async () =>
    provider.chat(
      {
        requestId: input.requestId,
        model: input.model,
        messages: [
          { role: "system", content: CLARIFY_SYSTEM_PROMPT },
          { role: "user", content: buildUserContent(input, recent) },
        ],
        format: CLARIFY_SCHEMA,
        options: { numCtx: input.numCtx, temperature: CLARIFY_TEMPERATURE },
        ...(think ? { think: false } : {}),
      },
      onEvent,
    ))().then(
    (r): LlmChatResult | "error" => r,
    (): "error" => "error",
  );

  try {
    const outcome = await Promise.race([request, stop]);
    if (outcome === "timeout" || outcome === "cancelled") return skipped(outcome);
    if (aborted()) return skipped("cancelled");
    if (outcome === "error") return skipped("error");
    if (outcome.cancelled) return skipped("cancelled");
    if (streamErr || (outcome.message.toolCalls?.length ?? 0) > 0) return skipped("error");
    const raw = (outcome.message.content !== "" ? outcome.message.content : streamed).trim();
    return interpret(raw, input, [input.question, ...recent.map((m) => m.text)]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) input.signal?.removeEventListener("abort", onAbort);
  }
}
