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

/** Longest custom placeholder key a label turns into. */
export const CUSTOM_PLACEHOLDER_KEY_MAX = 32;

/**
 * The `{key}` a custom field's label fills: lowercase letters, digits and `_` (each run of other
 * characters becomes one `_`), starting with a letter, at most 32 characters. null when nothing is
 * left or the key is a built-in placeholder (the built-in wins).
 */
export function customFieldKey(label: string): string | null {
  const key = label
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^[^a-z]+/, "")
    .slice(0, CUSTOM_PLACEHOLDER_KEY_MAX)
    .replace(/_+$/, "");
  if (key === "" || KNOWN_PLACEHOLDERS.has(key)) return null;
  return key;
}

/** A custom field as a placeholder source: only its label and value matter. */
export interface PlaceholderField {
  label: string;
  value: string;
}

/**
 * Custom placeholder values by key: invoice (or estimate) fields over customer fields over
 * business fields. Within one level the first field of a key (in sort order) is used.
 */
export function customPlaceholderValues(fields: {
  business?: readonly PlaceholderField[];
  customer?: readonly PlaceholderField[];
  invoice?: readonly PlaceholderField[];
}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const level of [fields.business, fields.customer, fields.invoice]) {
    const seen = new Set<string>();
    for (const field of level ?? []) {
      const key = customFieldKey(field.label);
      if (key === null || seen.has(key)) continue;
      seen.add(key);
      out[key] = field.value;
    }
  }
  return out;
}

/**
 * Single-pass substitution of the built-in placeholders, then the custom keys; substituted values
 * are never re-scanned. An unknown key, or one with no value, stays as literal text.
 */
export function fillTemplate(
  template: string,
  values: EmailPlaceholderValues,
  custom: Readonly<Record<string, string>> = {},
): string {
  return template.replace(/\{([a-z][a-z0-9_]*)\}/g, (match, key: string) => {
    if (KNOWN_PLACEHOLDERS.has(key)) return values[key as EmailPlaceholder] ?? match;
    return Object.prototype.hasOwnProperty.call(custom, key) ? custom[key] : match;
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
