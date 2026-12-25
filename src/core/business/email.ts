/** Email drafting helpers (pure; `mailto:` only). */
import type {
  Business,
  EmailPlaceholder,
  EmailPlaceholderValues,
  EmailTemplate,
  EmailTemplateKind,
  MailtoInput,
} from "./business-types";
import { ValidationError } from "../errors";

export const EMAIL_PLACEHOLDERS: readonly EmailPlaceholder[] = [
  "customer",
  "number",
  "total",
  "balance",
  "due_date",
  "days_overdue",
  "business",
];

export const DEFAULT_EMAIL_TEMPLATES: Record<EmailTemplateKind, EmailTemplate> = {
  invoice: {
    subject: "Invoice {number} from {business}",
    body: "Hello {customer},\n\nPlease find attached invoice {number} for {total}, due {due_date}.\n\nThank you,\n{business}",
  },
  reminder: {
    subject: "Reminder: invoice {number} is {days_overdue} days overdue",
    body: "Hello {customer},\n\nThis is a friendly reminder that invoice {number} for {total} was due on {due_date} and has a balance of {balance}.\n\nThank you,\n{business}",
  },
  estimate: {
    subject: "Estimate {number} from {business}",
    body: "Hello {customer},\n\nPlease find attached estimate {number} for {total}, valid until {due_date}.\n\nThank you,\n{business}",
  },
};

const UNSAFE_ADDRESS_RE = /[\r\n<>,]/;

function encodeAddress(address: string): string {
  if (address.trim() === "" || UNSAFE_ADDRESS_RE.test(address)) {
    throw new ValidationError("invalid email address");
  }
  return encodeURIComponent(address.trim()).replace(/%40/g, "@");
}

function encodeValue(text: string): string {
  return encodeURIComponent(text.replace(/\r\n|\r|\n/g, "\r\n"));
}

/** RFC 6068 `mailto:` URL; every header value is percent-encoded (spaces as `%20`). */
export function buildMailto(input: MailtoInput): string {
  const to = input.to.map(encodeAddress).join(",");
  const cc = (input.cc ?? []).map(encodeAddress).join(",");
  const parts: string[] = [];
  if (input.subject !== "") parts.push(`subject=${encodeValue(input.subject)}`);
  if (input.body !== "") parts.push(`body=${encodeValue(input.body)}`);
  if (cc !== "") parts.push(`cc=${cc}`);
  return `mailto:${to}${parts.length > 0 ? `?${parts.join("&")}` : ""}`;
}

const KNOWN_PLACEHOLDERS: ReadonlySet<string> = new Set(EMAIL_PLACEHOLDERS);

/** Single-pass substitution of the known placeholders; substituted values are never re-scanned. */
export function fillTemplate(template: string, values: EmailPlaceholderValues): string {
  return template.replace(/\{([a-z_]+)\}/g, (match, key: string) => {
    if (!KNOWN_PLACEHOLDERS.has(key)) return match;
    const value = values[key as EmailPlaceholder];
    return value === undefined ? match : value;
  });
}

function nonBlank(text: string | null): string | null {
  return text !== null && text.trim() !== "" ? text : null;
}

export function resolveEmailTemplate(business: Business, kind: EmailTemplateKind): EmailTemplate {
  const defaults = DEFAULT_EMAIL_TEMPLATES[kind];
  const fields = business as unknown as Record<string, string | null>;
  return {
    subject: nonBlank(fields[`${kind}_email_subject`] ?? null) ?? defaults.subject,
    body: nonBlank(fields[`${kind}_email_body`] ?? null) ?? defaults.body,
  };
}

export function parseEmailList(text: string | null): string[] {
  if (text === null) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of text.split(/[,;\r\n]+/)) {
    const entry = raw.trim();
    if (entry === "" || !entry.includes("@") || /[<>]/.test(entry)) continue;
    const key = entry.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}
