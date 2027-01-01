/** Help library types. Plain data: no React, no pages, no modules. */

export const HELP_TOPIC_IDS = [
  "getting-started",
  "ubuntu-store",
  "accounts-and-categories",
  "import-overview",
  "import-statement",
  "import-statement-pdf",
  "import-statement-csv",
  "import-spreadsheet",
  "import-gnucash",
  "import-quickbooks",
  "import-payees",
  "import-fix",
  "statements",
  "export",
  "register",
  "search",
  "reconcile",
  "bills",
  "reports",
  "backup-shared",
  "insurance",
  "import-investments",
  "investments",
  "data-brokers",
  "business-start",
  "business-invoices",
  "business-expenses",
  "receipts",
  "business-categories",
  "business-tax",
  "import-invoices",
  "ask",
  "ask-setup",
  "proposals",
] as const;

export type HelpTopicId = (typeof HELP_TOPIC_IDS)[number];

export type HelpSection = "Start" | "Import" | "Books" | "Business" | "Ask";

/** Section order as listed on the Help page. */
export const HELP_SECTIONS: readonly HelpSection[] = [
  "Start",
  "Import",
  "Books",
  "Business",
  "Ask",
];

/** Text may use `**bold**` for names of buttons and pages; nothing else is markup. */
export type HelpBlock =
  | { kind: "text"; text: string }
  | { kind: "heading"; text: string }
  | { kind: "steps"; items: readonly string[] }
  | { kind: "list"; items: readonly string[] }
  | { kind: "note"; text: string };

export interface HelpTopic {
  id: HelpTopicId;
  title: string;
  section: HelpSection;
  summary: string;
  keywords: readonly string[];
  body: readonly HelpBlock[];
  related: readonly HelpTopicId[];
  /** The app page this topic is about; offers an `Open` button. */
  page?: { id: string; label: string };
  /** More pages this topic is about, each with its own `Open` button, after `page`. */
  pages?: readonly { id: string; label: string }[];
}

export function isHelpTopicId(value: unknown): value is HelpTopicId {
  return typeof value === "string" && (HELP_TOPIC_IDS as readonly string[]).includes(value);
}
