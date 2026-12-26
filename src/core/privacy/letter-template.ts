/**
 * Owner-editable subject and body templates of a first (direct) letter, and the custom fields
 * they can use. A template is the letter's frame; the legal core (opener, coverage sentence,
 * listing, delete paragraph, confirmation) always arrives through `{request}` and can't be edited.
 *
 * Rules, each named in an error and never echoing the text:
 * - only known `{placeholders}` (the built-in ones and the book's custom field keys);
 * - the body holds `{request}` exactly once and `{signer}` at most once; the subject holds none of
 *   `{request}`, `{intro}` or `{closing}` and is one line;
 * - the words around the placeholders pass the same rules as the owner's intro and closing
 *   (`checkText`: no web addresses, emails, headers, listing look-alikes or legal claims), with
 *   room for 1200 characters and 24 lines in a body.
 */
import { checkText, normalize } from "./data-broker-letters";

// The fill and the defaults live with `composeDirect` (which `checkText` here also needs).
export { DEFAULT_LETTER_BODY, DEFAULT_LETTER_SUBJECT } from "./data-broker-letters";

export const TEMPLATE_BODY_MAX_CHARS = 1200;
export const TEMPLATE_BODY_MAX_LINES = 24;
export const TEMPLATE_SUBJECT_MAX_CHARS = 120;

/** Built-in placeholders, in the order the editor lists them. */
export const BUILTIN_PLACEHOLDERS = [
  "name",
  "first_name",
  "broker",
  "date",
  "places",
  "intro",
  "closing",
  "request",
  "signer",
] as const;

/** The placeholders a subject may not hold: they carry the multi-line parts of the letter. */
const SUBJECT_REFUSED: readonly string[] = ["request", "intro", "closing"];

export type TemplateField = "letter_subject_template" | "letter_body_template";

export const CUSTOM_KEY_RE = /^[a-z][a-z0-9_]{0,30}$/;
export const CUSTOM_LABEL_MAX_CHARS = 60;
export const CUSTOM_VALUE_MAX_CHARS = 600;
export const CUSTOM_VALUE_MAX_LINES = 8;
/** Most custom fields in one scope (the household, or one member). */
export const MAX_CUSTOM_FIELDS_PER_SCOPE = 20;

const BRACED = /\{([^{}\n]*)\}/g;

/** The `{key}` names of text, in order, with repeats. */
function placeholdersOf(text: string): string[] {
  return [...text.matchAll(BRACED)].map((m) => m[1]);
}

/** Whether key is a lawful custom field key that no built-in placeholder already uses. */
export function checkCustomKey(key: unknown): string[] {
  if (typeof key !== "string" || !CUSTOM_KEY_RE.test(key)) {
    return [
      "key: a lowercase letter, then lowercase letters, digits or underscores, at most 31 characters",
    ];
  }
  if ((BUILTIN_PLACEHOLDERS as readonly string[]).includes(key)) {
    return ["key: is already a built-in placeholder"];
  }
  return [];
}

/** A custom field's value: blank is fine (the placeholder then drops out); else `checkText`. */
export function checkCustomValue(
  value: unknown,
  field = "value",
): { clean: string; errors: string[] } {
  if (typeof value !== "string") return { clean: "", errors: [`${field}: must be text`] };
  const r = checkText(field, value, {
    chars: CUSTOM_VALUE_MAX_CHARS,
    lines: CUSTOM_VALUE_MAX_LINES,
  });
  return { clean: r.clean ?? "", errors: r.errors };
}

/** A custom field's label: one short plain line, shown only to the owner. */
export function checkCustomLabel(label: unknown): { clean: string; errors: string[] } {
  if (typeof label !== "string") return { clean: "", errors: ["label: must be text"] };
  const clean = label.normalize("NFKC").trim();
  const errors: string[] = [];
  if ([...clean].length > CUSTOM_LABEL_MAX_CHARS) {
    errors.push(`label: at most ${CUSTOM_LABEL_MAX_CHARS} characters`);
  }
  if ([...clean].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) {
    errors.push("label: one line, no control characters");
  }
  return { clean, errors };
}

/**
 * text checked as the subject or body template. Blank means the default (`clean` null). `clean`
 * is null when a rule fails; each error names the field and the rule, never the text.
 */
export function checkTemplate(
  field: TemplateField,
  text: string | null | undefined,
  customKeys: Iterable<string> = [],
): { clean: string | null; errors: string[] } {
  const raw = normalize(text);
  if (raw === "") return { clean: null, errors: [] };
  const isSubject = field === "letter_subject_template";
  const errors: string[] = [];
  const known = new Set<string>([...BUILTIN_PLACEHOLDERS, ...customKeys]);
  const used = placeholdersOf(raw);

  if (used.some((k) => !known.has(k))) {
    errors.push(
      `${field}: unknown placeholder; use only the built-in ones and your custom field keys`,
    );
  }
  if (isSubject) {
    if (raw.includes("\n")) errors.push(`${field}: must be one line`);
    if ([...raw].length > TEMPLATE_SUBJECT_MAX_CHARS) {
      errors.push(`${field}: at most ${TEMPLATE_SUBJECT_MAX_CHARS} characters`);
    }
    if (used.some((k) => SUBJECT_REFUSED.includes(k))) {
      errors.push(`${field}: can't hold {request}, {intro} or {closing}`);
    }
  } else {
    const requests = used.filter((k) => k === "request").length;
    if (requests !== 1) errors.push(`${field}: must hold {request} exactly once`);
    if (used.filter((k) => k === "signer").length > 1) {
      errors.push(`${field}: may hold {signer} at most once`);
    }
  }

  // The words around the placeholders, each placeholder as a neutral word so "{broker}.com" is seen; a stray brace is refused by the character rule.
  const literal = raw.replace(BRACED, "Word");
  const limits = isSubject
    ? { chars: TEMPLATE_SUBJECT_MAX_CHARS, lines: 1 }
    : { chars: TEMPLATE_BODY_MAX_CHARS, lines: TEMPLATE_BODY_MAX_LINES };
  const words = checkText(field, literal, limits);
  for (const e of words.errors) if (!errors.includes(e)) errors.push(e);

  return errors.length > 0 ? { clean: null, errors } : { clean: raw, errors: [] };
}
