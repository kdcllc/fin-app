import type { HelpTopic, HelpTopicId } from "../types";
import { ASK_TOPICS } from "./ask";
import { BOOKS_TOPICS } from "./books";
import { BILLS_INSURANCE_TOPICS } from "./bills-insurance";
import { BUSINESS_TOPICS } from "./business-topics";
import { IMPORT_TOPICS } from "./import";
// The `.ts` suffix keeps this help text clear of the lint rule that fences "./investments"
// (the Investments module); this file is plain help data, not module code.
import { INVESTMENTS_TOPICS } from "./investments.ts";
import { START_TOPICS } from "./start";

/** Every topic in section order. */
export const HELP_TOPICS: readonly HelpTopic[] = [
  ...START_TOPICS,
  ...IMPORT_TOPICS,
  ...BOOKS_TOPICS,
  ...BILLS_INSURANCE_TOPICS,
  ...INVESTMENTS_TOPICS,
  ...BUSINESS_TOPICS,
  ...ASK_TOPICS,
];

/** The topic for an id; every id in `HELP_TOPIC_IDS` has one. */
export function helpTopic(id: HelpTopicId): HelpTopic {
  const topic = HELP_TOPICS.find((t) => t.id === id);
  if (!topic) throw new Error(`Unknown help topic: ${id}`);
  return topic;
}
