/** Offline help search: case- and accent-insensitive, every-word prefix match. */
import { HELP_TOPICS } from "./topics";
import type { HelpBlock, HelpTopic } from "./types";

const STOP_WORDS: ReadonlySet<string> = new Set([
  "how",
  "do",
  "does",
  "did",
  "i",
  "me",
  "my",
  "we",
  "you",
  "your",
  "the",
  "a",
  "an",
  "to",
  "is",
  "are",
  "can",
  "could",
  "should",
  "what",
  "where",
  "when",
  "why",
  "which",
  "of",
  "in",
  "on",
  "for",
  "it",
  "this",
  "that",
  "and",
  "or",
  "with",
  "from",
  "be",
  "have",
  "get",
  "not",
  "cant",
  "dont",
  "doesnt",
  "didnt",
  "isnt",
  "whats",
  "wheres",
  "hows",
  "im",
  "ive",
  // Contractions typed without the apostrophe (the apostrophe is removed before matching).
  "wont",
  "wouldnt",
  "couldnt",
  "shouldnt",
  "youre",
  "youve",
  "youll",
  "theyre",
  "theyve",
  "werent",
  "wasnt",
  "arent",
  "hasnt",
  "havent",
  "hadnt",
  "lets",
  "thats",
  "theres",
]);

/** Lower-case words with accents removed. */
export function helpWords(text: string): string[] {
  return (
    text
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .replace(/['\u2019]/g, "")
      .match(/[a-z0-9]+/g) ?? []
  );
}

/** Removes the `**bold**` markers. */
export function stripBold(text: string): string {
  return text.replace(/\*\*([^*\n]+?)\*\*/g, "$1");
}

export function blockText(block: HelpBlock): string {
  const raw = block.kind === "steps" || block.kind === "list" ? block.items.join("\n") : block.text;
  return stripBold(raw);
}

interface Indexed {
  topic: HelpTopic;
  order: number;
  title: string[];
  keywords: string[];
  summary: string[];
  body: string[];
}

let index: readonly Indexed[] | null = null;

function indexed(): readonly Indexed[] {
  index ??= HELP_TOPICS.map((topic, order) => ({
    topic,
    order,
    title: helpWords(topic.title),
    keywords: helpWords(topic.keywords.join(" ")),
    summary: helpWords(topic.summary),
    body: helpWords(topic.body.map(blockText).join(" ")),
  }));
  return index;
}

const hasPrefix = (words: readonly string[], word: string): boolean =>
  words.some((w) => w.startsWith(word));

/** Best field weight for one query word; 0 when it matches nowhere. */
function weight(entry: Indexed, word: string): number {
  if (hasPrefix(entry.title, word)) return 100;
  if (hasPrefix(entry.keywords, word)) return 50;
  if (hasPrefix(entry.summary, word)) return 10;
  if (hasPrefix(entry.body, word)) return 1;
  return 0;
}

/**
 * Topics matching the query, best first. Common words are ignored unless nothing else is left.
 * When no topic matches every word, topics matching any word are returned. A blank query lists
 * all topics in section order.
 */
export function searchHelp(query: string, limit?: number): HelpTopic[] {
  const all = helpWords(query);
  const significant = all.filter((w) => !STOP_WORDS.has(w));
  const words = significant.length > 0 ? significant : all;
  if (words.length === 0 && query.trim() !== "") return [];
  const entries = indexed();
  let ranked: { entry: Indexed; matched: number; score: number }[];
  if (words.length === 0) {
    ranked = entries.map((entry) => ({ entry, matched: 0, score: 0 }));
  } else {
    const scored = entries.map((entry) => {
      const weights = words.map((w) => weight(entry, w));
      return {
        entry,
        matched: weights.filter((x) => x > 0).length,
        score: weights.reduce((sum, x) => sum + x, 0),
      };
    });
    const every = scored.filter((s) => s.matched === words.length);
    ranked = every.length > 0 ? every : scored.filter((s) => s.matched > 0);
    ranked.sort(
      (a, b) => b.matched - a.matched || b.score - a.score || a.entry.order - b.entry.order,
    );
  }
  const topics = ranked.map((r) => r.entry.topic);
  return limit === undefined ? topics : topics.slice(0, limit);
}
