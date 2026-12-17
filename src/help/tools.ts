/** The read-only `search_help` agent tool and a reader for its stored results. */
import type { AgentTool, ToolResult } from "../core";
import { blockText, searchHelp, stripBold } from "./search";
import { HELP_TOPICS } from "./topics";
import { isHelpTopicId, type HelpBlock, type HelpTopic, type HelpTopicId } from "./types";

export const HELP_TOOL_NAME = "search_help";

export const HELP_PROMPT =
  "For how-to questions about using fin-app, call search_help and answer only from what it returns, in short steps. " +
  "Do not use it for questions about the user's own figures. " +
  "If search_help has no answer, say that help does not cover it.";

const MAX_TOPICS = 3;
const MAX_TOTAL_CHARS = 6000;

/** Like `blockText`, but steps are numbered so the model answers in order. */
function toolBlockText(block: HelpBlock): string {
  return block.kind === "steps"
    ? block.items.map((item, i) => `${i + 1}. ${stripBold(item)}`).join("\n")
    : blockText(block);
}

function topicBlocks(topic: HelpTopic): string[] {
  return [topic.title, topic.summary, ...topic.body.map(toolBlockText)];
}

const EMPTY_PROVENANCE = {
  transactionIds: [],
  splitIds: [],
  provenanceTruncated: false,
  query: {},
};

function failure(code: string, message: string): ToolResult {
  return { ok: false, error: { code, message } };
}

/** Plain text of a topic, cut at a block end so the whole result stays within the budget. */
function fitText(topic: HelpTopic, budget: number): { text: string; cut: boolean } {
  const kept: string[] = [];
  let used = 0;
  for (const block of topicBlocks(topic)) {
    const next = used + block.length + (kept.length > 0 ? 2 : 0);
    if (next > budget) return { text: kept.join("\n\n"), cut: true };
    kept.push(block);
    used = next;
  }
  return { text: kept.join("\n\n"), cut: false };
}

export function createHelpTools(): AgentTool[] {
  return [
    {
      spec: {
        name: HELP_TOOL_NAME,
        description:
          "Searches the built-in fin-app help and returns up to 3 matching topics as plain text. Use it for how-to questions about the app.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "The question or words to look up." },
          },
          required: ["query"],
          additionalProperties: false,
        },
      },
      async run(args) {
        const query = (args as { query?: unknown } | null)?.query;
        if (typeof query !== "string" || query.trim() === "") {
          return failure("bad_args", "query must be a non-empty string.");
        }
        const found = searchHelp(query, MAX_TOPICS);
        const topics: { id: string; title: string; text: string }[] = [];
        let truncated = false;
        let remaining = MAX_TOTAL_CHARS;
        for (const topic of found) {
          if (remaining <= 0) {
            truncated = true;
            break;
          }
          const { text, cut } = fitText(topic, remaining);
          if (text === "") {
            truncated = true;
            break;
          }
          topics.push({ id: topic.id, title: topic.title, text });
          remaining -= text.length;
          if (cut) truncated = true;
        }
        return {
          ok: true,
          data: { topics },
          truncated,
          nextCursor: null,
          provenance: { ...EMPTY_PROVENANCE },
        };
      },
    },
  ];
}

/** Topic ids named in a stored `search_help` result; malformed or unknown input gives none. */
export function helpTopicsFromToolResult(resultJson: string): HelpTopicId[] {
  try {
    const parsed: unknown = JSON.parse(resultJson);
    const data = (parsed as { data?: { topics?: unknown } } | null)?.data;
    const topics = data?.topics;
    if (!Array.isArray(topics)) return [];
    const ids: HelpTopicId[] = [];
    for (const t of topics) {
      const id = (t as { id?: unknown } | null)?.id;
      if (isHelpTopicId(id) && HELP_TOPICS.some((h) => h.id === id) && !ids.includes(id)) {
        ids.push(id);
      }
    }
    return ids;
  } catch {
    return [];
  }
}
