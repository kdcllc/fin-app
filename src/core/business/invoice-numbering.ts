/** Invoice number patterns (pure; no SQL). */
import type { Business, Customer } from "./business-types";
import { ValidationError } from "../errors";

const TOKEN_RE = /\{([^{}]*)\}/g;
const SEQ_TOKEN_RE = /^SEQ(?::(\d+))?$/;

type Token =
  | { type: "literal"; text: string }
  | { type: "year4" | "year2" | "month" | "cust" }
  | { type: "seq"; pad: number };

/** Tokenise a pattern, or return an error message. */
function tokenize(pattern: string): { tokens: Token[] } | { error: string } {
  if (pattern.trim() === "") return { error: "Number pattern must not be empty" };
  const tokens: Token[] = [];
  let last = 0;
  let seqCount = 0;
  const pushLiteral = (text: string): string | null => {
    if (text.includes("{") || text.includes("}")) return "Number pattern has an unmatched brace";
    if (text) tokens.push({ type: "literal", text });
    return null;
  };
  for (const match of pattern.matchAll(TOKEN_RE)) {
    const literalError = pushLiteral(pattern.slice(last, match.index));
    if (literalError) return { error: literalError };
    last = match.index + match[0].length;
    const name = match[1];
    if (name === "YYYY") tokens.push({ type: "year4" });
    else if (name === "YY") tokens.push({ type: "year2" });
    else if (name === "MM") tokens.push({ type: "month" });
    else if (name === "CUST") tokens.push({ type: "cust" });
    else {
      const seq = SEQ_TOKEN_RE.exec(name);
      if (!seq) return { error: `Unknown number pattern token {${name}}` };
      let pad = 0;
      if (seq[1] !== undefined) {
        pad = Number(seq[1]);
        if (!Number.isInteger(pad) || pad < 1 || pad > 9) {
          return { error: "{SEQ:n} padding must be between 1 and 9" };
        }
      }
      seqCount += 1;
      tokens.push({ type: "seq", pad });
    }
  }
  const tailError = pushLiteral(pattern.slice(last));
  if (tailError) return { error: tailError };
  if (seqCount !== 1) return { error: "Number pattern must contain exactly one {SEQ} token" };
  return { tokens };
}

export function validateNumberPattern(pattern: string): string | null {
  const result = tokenize(pattern);
  return "error" in result ? result.error : null;
}

function dateParts(date: string): { year: string; month: string } {
  const match = /^(\d{4})-(\d{2})-\d{2}/.exec(date);
  if (!match) throw new Error(`Invalid date for invoice number: ${date}`);
  return { year: match[1], month: match[2] };
}

export function formatInvoiceNumber(
  pattern: string,
  ctx: { date: string; seq: number; customerExternalId?: string | null },
): string {
  const result = tokenize(pattern);
  if ("error" in result) throw new ValidationError(result.error);
  const { year, month } = dateParts(ctx.date);
  return result.tokens
    .map((token) => {
      switch (token.type) {
        case "literal":
          return token.text;
        case "year4":
          return year;
        case "year2":
          return year.slice(2);
        case "month":
          return month;
        case "cust":
          return ctx.customerExternalId ?? "";
        case "seq":
          return String(ctx.seq).padStart(token.pad, "0");
      }
    })
    .join("");
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function parseNumberSeq(
  pattern: string,
  number: string,
  ctx: { date: string; customerExternalId?: string | null },
): number | null {
  const result = tokenize(pattern);
  if ("error" in result) return null;
  let year: string;
  let month: string;
  try {
    ({ year, month } = dateParts(ctx.date));
  } catch {
    return null;
  }
  const source = result.tokens
    .map((token) => {
      switch (token.type) {
        case "literal":
          return escapeRegex(token.text);
        case "year4":
          return escapeRegex(year);
        case "year2":
          return escapeRegex(year.slice(2));
        case "month":
          return escapeRegex(month);
        case "cust":
          return escapeRegex(ctx.customerExternalId ?? "");
        case "seq":
          return token.pad > 0 ? `(\\d{${token.pad},})` : "(\\d+)";
      }
    })
    .join("");
  const match = new RegExp(`^${source}$`).exec(number);
  if (!match) return null;
  const seq = Number(match[1]);
  return Number.isSafeInteger(seq) && seq >= 1 ? seq : null;
}

/**
 * `kind` defaults to `'invoice'`. With a `customer` the `{CUST}` token uses its code; when the
 * business scope is `'customer'` (invoices only) the customer's own counter drives the sequence.
 */
export function nextNumberPreview(
  business: Business,
  date: string,
  kind: "invoice" | "credit_note" = "invoice",
  customer?: Customer | null,
): string {
  const credit = kind === "credit_note";
  const pattern = credit ? business.credit_number_pattern : business.number_pattern;
  const perCustomer = !credit && customer != null && business.seq_scope === "customer";
  let storedSeq = credit ? business.credit_next_seq : business.next_seq;
  let storedYear = credit ? business.credit_seq_year : business.seq_year;
  if (perCustomer) {
    storedSeq = customer.next_seq;
    storedYear = customer.seq_year;
  }
  const year = Number(dateParts(date).year);
  const seq = business.seq_reset_yearly && storedYear !== year ? 1 : storedSeq;
  return formatInvoiceNumber(pattern, {
    date,
    seq,
    customerExternalId: customer?.external_id ?? null,
  });
}

/** A number pattern worked out from one existing number (see `suggestNumberPattern`). */
export interface NumberPatternSuggestion {
  pattern: string;
  /** The counter after the example's: the next number to issue. */
  next_seq: number;
  /** The number the pattern gives with `next_seq` on the example's date. */
  next_number: string;
  /** Plain-language notes on what the pattern keeps and what it changes. */
  notes: string[];
}

/**
 * Work out a number pattern from an existing invoice number and its date (ISO yyyy-mm-dd): the
 * last run of digits is the counter `{SEQ:n}` (n = its digits, so leading zeros stay); the
 * date's four-digit year becomes `{YYYY}`, also when the counter is glued to it (20260042); a
 * two-digit year `{YY}` and a month `{MM}` right after the year are recognised; the rest stays
 * as typed. Returns an error when the number has no digits or uses braces.
 */
export function suggestNumberPattern(
  example: string,
  date: string,
): NumberPatternSuggestion | { error: string } {
  const text = example.trim();
  if (text === "") return { error: "Type one of your existing invoice numbers." };
  if (/[{}]/.test(text)) return { error: "The number cannot contain { or }." };
  let parts: { year: string; month: string };
  try {
    parts = dateParts(date);
  } catch {
    return { error: "Enter the date of that invoice." };
  }
  const yy = parts.year.slice(2);
  const runs = text.match(/\d+|\D+/g) ?? [];
  let seqIndex = -1;
  for (let i = runs.length - 1; i >= 0; i -= 1) {
    if (/^\d/.test(runs[i])) {
      seqIndex = i;
      break;
    }
  }
  if (seqIndex < 0) return { error: "The number needs digits for its counter, e.g. INV-0042." };

  const out: string[] = [];
  let yearSeen = false;
  let lastWasYear = false;
  const pushYear = (token: "{YYYY}" | "{YY}") => {
    out.push(token);
    yearSeen = true;
    lastWasYear = true;
  };
  for (let i = 0; i < seqIndex; i += 1) {
    const run = runs[i];
    if (!/^\d/.test(run)) {
      out.push(run);
      // One separator between the year and the month still counts as "right after".
      if (run.length > 1) lastWasYear = false;
      continue;
    }
    if (!yearSeen && run === parts.year) pushYear("{YYYY}");
    else if (!yearSeen && run === yy) pushYear("{YY}");
    else if (lastWasYear && run === parts.month) {
      out.push("{MM}");
      lastWasYear = false;
    } else {
      out.push(run);
      lastWasYear = false;
    }
  }

  let seqText = runs[seqIndex];
  if (!yearSeen && seqText.length > 4 && seqText.startsWith(parts.year)) {
    pushYear("{YYYY}");
    seqText = seqText.slice(4);
    if (seqText.length > 4 && seqText.startsWith(parts.month)) {
      out.push("{MM}");
      seqText = seqText.slice(2);
    }
  } else if (lastWasYear && seqText.length > 4 && seqText.startsWith(parts.month)) {
    out.push("{MM}");
    seqText = seqText.slice(2);
  }
  if (seqText.length > 9) return { error: "The counter part is too long (at most 9 digits)." };
  const seq = Number(seqText);
  out.push(`{SEQ:${seqText.length}}`);
  for (let i = seqIndex + 1; i < runs.length; i += 1) out.push(runs[i]);

  const pattern = out.join("");
  if (
    validateNumberPattern(pattern) !== null ||
    formatInvoiceNumber(pattern, { date, seq }) !== text
  ) {
    return { error: "This number could not be turned into a pattern; type the pattern instead." };
  }
  const notes: string[] = [];
  if (pattern.includes("{YYYY}") || pattern.includes("{YY}")) {
    notes.push("The year follows each invoice's date.");
  }
  if (pattern.includes("{MM}")) notes.push("The month follows each invoice's date.");
  if (seqText.length > 1) {
    notes.push(`The counter keeps at least ${seqText.length} digits, so leading zeros stay.`);
  }
  if (/[A-Za-z]/.test(pattern.replace(/\{[^}]*\}/g, ""))) {
    notes.push("Letters stay as typed. If they are a customer code, replace them with {CUST}.");
  }
  return {
    pattern,
    next_seq: seq + 1,
    next_number: formatInvoiceNumber(pattern, { date, seq: seq + 1 }),
    notes,
  };
}
