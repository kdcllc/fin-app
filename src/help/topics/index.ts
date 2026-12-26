import type { HelpTopic, HelpTopicId } from "../types";
import { ASK_TOPICS } from "./ask";
import { BOOKS_TOPICS } from "./books";
import { BILLS_INSURANCE_TOPICS } from "./bills-insurance";
import { BUSINESS_TOPICS } from "./business-topics";
import { DATA_BROKERS_TOPICS } from "./data-brokers";
import { EXPORT_TOPICS } from "./export";
import { IMPORT_TOPICS } from "./import";
import { INVESTMENTS_TOPICS } from "./investments-topics";
import { START_TOPICS } from "./start";

/** Every topic in section order. */
export const HELP_TOPICS: readonly HelpTopic[] = [
  ...START_TOPICS,
  ...IMPORT_TOPICS,
  ...EXPORT_TOPICS,
  ...BOOKS_TOPICS,
  ...BILLS_INSURANCE_TOPICS,
  ...INVESTMENTS_TOPICS,
  ...DATA_BROKERS_TOPICS,
  ...BUSINESS_TOPICS,
  ...ASK_TOPICS,
];

/** The topic for an id; every id in `HELP_TOPIC_IDS` has one. */
export function helpTopic(id: HelpTopicId): HelpTopic {
  const topic = HELP_TOPICS.find((t) => t.id === id);
  if (!topic) throw new Error(`Unknown help topic: ${id}`);
  return topic;
}
