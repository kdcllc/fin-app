/**
 * Money direction of statement lines: what a section heading says, what an amount says by itself,
 * and the user's correction of a line. Pure; money is integer cents.
 */
import type { AccountStatement, StatementLine } from "./statement-types";

export type SectionDirection = "in" | "out" | "both";

const OUT_PHRASES = [
  "cash withdrawals",
  "automatic withdrawals",
  "withdrawals",
  "subtractions",
  "checks paid",
  "checks",
  "bank debits",
  "debits",
  "card purchases",
  "purchases",
  "payments made",
  "electronic payments",
  "fees",
  "service fees",
  "service fee",
  "service charges",
  "service charge",
  "transfers out",
];
const IN_PHRASES = [
  "deposits",
  "additions",
  "bank credits",
  "credits",
  "interest paid",
  "interest earned",
  "interest",
  "transfers in",
];
const FILLER = new Set(["other", "and", "&", "atm", "electronic"]);

const PHRASES: { words: string[]; dir: "in" | "out" }[] = [
  ...OUT_PHRASES.map((p) => ({ words: p.split(" "), dir: "out" as const })),
  ...IN_PHRASES.map((p) => ({ words: p.split(" "), dir: "in" as const })),
].sort((a, b) => b.words.length - a.words.length);

/** `continued` or `cont.` at the end: in parentheses, after a dash or bare. */
const CONTINUED_RE =
  /\s*[-\u2013\u2014]?\s*(?:\(\s*(?:continued|cont\.)\s*\)|\b(?:continued|cont\.))\s*$/;

/**
 * The direction a section heading names. The whole heading must be made of known terms and filler
 * words (never a `contains` match). `ATM` is filler next to another term and means out on its own.
 */
export function sectionDirection(heading: string): SectionDirection | null {
  const text = heading
    .toLowerCase()
    .replace(CONTINUED_RE, " ")
    // one trailing amount or count
    .replace(/(?:^|[\s:])[($-]*\d[\d,]*(?:\.\d{1,2})?\)?-?(?:\s?(?:cr|dr))?\s*$/, " ")
    .replace(CONTINUED_RE, " ")
    .replace(/\bdebit card\b/g, " ");
  if (/\d/.test(text)) return null;
  const words = text.split(/[^a-z&]+/).filter((w) => w !== "");
  const dirs = new Set<"in" | "out">();
  let i = 0;
  while (i < words.length) {
    const hit = PHRASES.find((p) => p.words.every((w, k) => words[i + k] === w));
    if (hit) {
      dirs.add(hit.dir);
      i += hit.words.length;
    } else if (FILLER.has(words[i])) {
      i += 1;
    } else {
      return null;
    }
  }
  if (dirs.size === 2) return "both";
  if (dirs.size === 0) return words.includes("atm") ? "out" : null;
  return dirs.has("in") ? "in" : "out";
}

/** The sign written on a readable money text: a minus or parentheses, CR or DR, or none. */
export function writtenSign(money: string): "minus" | "suffix" | "none" {
  if (/(?:CR|DR)\s*$/i.test(money)) return "suffix";
  return /[-()]/.test(money) ? "minus" : "none";
}

/** A copy of `statement` with the named lines' amounts negated and their uncertainty cleared. */
export function flipStatementLines(
  statement: AccountStatement,
  lineKeys: Iterable<string>,
): AccountStatement {
  const keys = new Set(lineKeys);
  return {
    ...statement,
    lines: statement.lines.map((line) => {
      if (!keys.has(line.line_key)) return line;
      const flipped: StatementLine = { ...line, amount_cents: 0 - line.amount_cents };
      delete flipped.direction_uncertain;
      return flipped;
    }),
  };
}
