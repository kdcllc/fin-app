/**
 * PDF statement parsing: text runs (text layer or OCR) -> AccountStatement, with a
 * saved or heuristic column layout, a math gate and a full account of every run.
 * Pure parsing plus repository lookups; no SQL here. Money is integer cents and is
 * parsed from strings without floats.
 */
import type { Repositories } from "./index";
import {
  PDF_RENDER_DPI,
  type PdfExtractionMethod,
  type PdfGateCheck,
  type PdfGateResult,
  type PdfLayout,
  type PdfParseOutcome,
  type PdfPort,
  type PdfProgress,
  type PdfTextDocument,
  type PdfTextPage,
  type PdfTextRun,
} from "./pdf-types";
import type { PdfLayoutInput, PdfLayoutRecord } from "./repositories/pdf-layouts";
import { sectionDirection, writtenSign, type SectionDirection } from "./statement-direction";
import type { AccountStatement, StatementLine, UnparsedLine } from "./statement-types";

// ---------------------------------------------------------------------------
// Hashing and money

/** 64-bit FNV-1a of the UTF-8 text, 16 hex digits; shared with the vision assembly. */
export function fnv1a64(text: string): string {
  let h = 0xcbf29ce484222325n;
  for (const b of new TextEncoder().encode(text)) {
    h ^= BigInt(b);
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h.toString(16).padStart(16, "0");
}

const MONEY_CORE = /^(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/;

interface MoneyParts {
  /** Magnitude in cents. */
  cents: number;
  negative: boolean;
  suffix: "CR" | "DR" | null;
}

function parseMoneyParts(text: string): MoneyParts | null {
  let s = text.trim();
  let suffix: "CR" | "DR" | null = null;
  const sm = /\s*(CR|DR)$/i.exec(s);
  if (sm) {
    suffix = sm[1].toUpperCase() as "CR" | "DR";
    s = s.slice(0, sm.index).trim();
  }
  let negative = false;
  if (s.startsWith("(") && s.endsWith(")")) {
    negative = true;
    s = s.slice(1, -1).trim();
  } else if (s.startsWith("-")) {
    negative = true;
    s = s.slice(1).trim();
  } else if (s.endsWith("-")) {
    negative = true;
    s = s.slice(0, -1).trim();
  }
  if (s.startsWith("$")) s = s.slice(1).trim();
  if (!negative && s.startsWith("-")) {
    negative = true;
    s = s.slice(1).trim();
  }
  if (!MONEY_CORE.test(s)) return null;
  if (negative && suffix !== null) return null;
  const [whole, frac] = s.replace(/,/g, "").split(".");
  const cents = Number(whole) * 100 + Number(frac);
  if (!Number.isSafeInteger(cents)) return null;
  return { cents, negative, suffix };
}

/**
 * Parse a money string to signed integer cents in the OFX convention (credits to the
 * account positive, charges negative). Bank: the written sign is kept, CR is positive and
 * DR negative. Card: a plain or DR amount is a charge (negative), a leading minus or CR is
 * a payment/credit (positive). Anything unreadable returns null.
 */
export function parseStatementMoney(text: string, sign: "bank" | "card"): number | null {
  const parts = parseMoneyParts(text);
  if (parts === null) return null;
  const c = parts.cents;
  if (sign === "bank") {
    if (parts.suffix === "CR") return c;
    if (parts.suffix === "DR") return 0 - c;
    return parts.negative ? 0 - c : c;
  }
  // Card: first the amount as the statement writes it (positive = owed), then flip.
  let owed: number;
  if (parts.suffix === "CR") owed = 0 - c;
  else if (parts.suffix === "DR") owed = c;
  else owed = parts.negative ? 0 - c : c;
  return 0 - owed;
}

/** A balance as the statement reports it: bank as written, card as the amount owed (positive). */
function parseBalanceCents(text: string, sign: "bank" | "card"): number | null {
  const v = parseStatementMoney(text, sign);
  if (v === null) return null;
  return sign === "card" ? 0 - v : v;
}

function formatCents(cents: number): string {
  const abs = Math.abs(cents);
  const frac = String(abs % 100).padStart(2, "0");
  return `${cents < 0 ? "-" : ""}${Math.floor(abs / 100)}.${frac}`;
}

const MONEY_TOKEN_RE =
  /\(?-?\$?-?(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}\)?-?(?:\s?(?:CR|DR)(?![A-Za-z]))?/gi;
const MONEY_LIKE_RE = /\d[\d,]*\.\d{2}(?!\d)/;
const DATE_LIKE_RE =
  /(?<![\d/])\d{1,2}\/\d{1,2}(?:\/\d{2,4})?(?![\d/])|\b\d{4}-\d{2}-\d{2}\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2}\b/i;

const ENDS_WITH_MONEY_RE = /\(?-?\$?-?(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}\)?-?(?:\s?(?:CR|DR))?\s*$/i;

/**
 * Prose after a table closed (a footnote): the date band has no digit, the whole line has no date,
 * the money bands hold at least 3 words of 2+ letters and do not end in a money token.
 */
function isProseLine(dateBand: string, moneyBands: string, wholeLine: string): boolean {
  if (/\d/.test(dateBand) || DATE_LIKE_RE.test(wholeLine)) return false;
  const words = moneyBands.split(/\s+/).filter((w) => /[A-Za-z]{2,}/.test(w));
  return (
    words.length >= 3 && ![moneyBands, wholeLine].some((t) => ENDS_WITH_MONEY_RE.test(t.trim()))
  );
}

function isRiskyText(text: string): boolean {
  return MONEY_LIKE_RE.test(text) || DATE_LIKE_RE.test(text);
}

// ---------------------------------------------------------------------------
// Dates

interface DateParts {
  y: number | null;
  m: number;
  d: number;
}

const MONTH_NAMES = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

function monthNumber(name: string): number | null {
  const lower = name.toLowerCase();
  if (lower.length < 3) return null;
  const i = MONTH_NAMES.findIndex((full) => full.startsWith(lower));
  return i < 0 ? null : i + 1;
}

function daysIn(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function validParts(y: number | null, m: number, d: number): DateParts | null {
  if (!(m >= 1 && m <= 12 && d >= 1)) return null;
  if (d > daysIn(y ?? 2000, m)) return null;
  return { y, m, d };
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function isoOf(y: number, m: number, d: number): string {
  return `${String(y).padStart(4, "0")}-${pad2(m)}-${pad2(d)}`;
}

type DateFormat = PdfLayout["date_format"];

const DATE_SRC: Record<DateFormat, string> = {
  "YYYY-MM-DD": "\\d{4}-\\d{2}-\\d{2}",
  "MM/DD/YYYY": "\\d{1,2}\\/\\d{1,2}\\/\\d{4}",
  "DD/MM/YYYY": "\\d{1,2}\\/\\d{1,2}\\/\\d{4}",
  "M/D/YY": "\\d{1,2}\\/\\d{1,2}\\/\\d{2}",
  "D/M/YY": "\\d{1,2}\\/\\d{1,2}\\/\\d{2}",
  "MM/DD": "\\d{1,2}\\/\\d{1,2}",
  "MMM D": "[A-Za-z]{3,9}\\.?\\s+\\d{1,2}",
  "MMM D, YYYY": "[A-Za-z]{3,9}\\.?\\s+\\d{1,2},?\\s+\\d{4}",
};

function parseDateText(text: string, format: DateFormat): DateParts | null {
  const t = text.trim();
  let m: RegExpExecArray | null;
  switch (format) {
    case "YYYY-MM-DD":
      m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t);
      return m ? validParts(Number(m[1]), Number(m[2]), Number(m[3])) : null;
    case "MM/DD/YYYY":
      m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(t);
      return m ? validParts(Number(m[3]), Number(m[1]), Number(m[2])) : null;
    case "DD/MM/YYYY":
      m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(t);
      return m ? validParts(Number(m[3]), Number(m[2]), Number(m[1])) : null;
    case "M/D/YY":
      m = /^(\d{1,2})\/(\d{1,2})\/(\d{2})$/.exec(t);
      return m ? validParts(2000 + Number(m[3]), Number(m[1]), Number(m[2])) : null;
    case "D/M/YY":
      m = /^(\d{1,2})\/(\d{1,2})\/(\d{2})$/.exec(t);
      return m ? validParts(2000 + Number(m[3]), Number(m[2]), Number(m[1])) : null;
    case "MM/DD":
      m = /^(\d{1,2})\/(\d{1,2})$/.exec(t);
      return m ? validParts(null, Number(m[1]), Number(m[2])) : null;
    case "MMM D": {
      m = /^([A-Za-z]{3,9})\.?\s+(\d{1,2})$/.exec(t);
      const mon = m ? monthNumber(m[1]) : null;
      return m && mon !== null ? validParts(null, mon, Number(m[2])) : null;
    }
    case "MMM D, YYYY": {
      m = /^([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})$/.exec(t);
      const mon = m ? monthNumber(m[1]) : null;
      return m && mon !== null ? validParts(Number(m[3]), mon, Number(m[2])) : null;
    }
  }
}

/** Whole band text must be one or more dates of the format (trans + post date); the first is returned. */
function parseDateBand(text: string, format: DateFormat): DateParts | null {
  const re = new RegExp(`^(${DATE_SRC[format]})(?=\\s|$)`);
  let rest = text.trim();
  let first: DateParts | null = null;
  while (rest !== "") {
    const m = re.exec(rest);
    if (!m) return null;
    const parts = parseDateText(m[1], format);
    if (parts === null) return null;
    first ??= parts;
    rest = rest.slice(m[0].length).trim();
  }
  return first;
}

function inferDateFormat(text: string): DateFormat | null {
  const order: DateFormat[] = [
    "YYYY-MM-DD",
    "MM/DD/YYYY",
    "M/D/YY",
    "MM/DD",
    "MMM D, YYYY",
    "MMM D",
  ];
  return order.find((f) => parseDateBand(text, f) !== null) ?? null;
}

const LOOSE_DATE_SRC =
  "\\d{4}-\\d{2}-\\d{2}|\\d{1,2}\\/\\d{1,2}(?:\\/\\d{2,4})?|[A-Za-z]{3,9}\\.?\\s+\\d{1,2}(?:,?\\s+\\d{4})?";
const PERIOD_DATE_RE = new RegExp(
  "\\b\\d{4}-\\d{2}-\\d{2}\\b|\\b\\d{1,2}\\/\\d{1,2}\\/\\d{2,4}\\b|\\b[A-Za-z]{3,9}\\.?\\s+\\d{1,2},?\\s+\\d{4}\\b|\\b[A-Za-z]{3,9}\\.?\\s+\\d{1,2}\\b(?![\\d/])",
  "g",
);

/** Dates written on a period label line (full dates, or month-day with the year borrowed). */
function parsePeriodDates(text: string, dayFirst: boolean): { start: string; end: string } | null {
  const found: DateParts[] = [];
  for (const m of text.matchAll(PERIOD_DATE_RE)) {
    const tok = m[0];
    let parts: DateParts | null;
    if (/^\d{4}-/.test(tok)) parts = parseDateText(tok, "YYYY-MM-DD");
    else if (tok.includes("/")) {
      const yearLen = tok.split("/")[2].length;
      parts = parseDateText(
        tok,
        yearLen === 4 ? (dayFirst ? "DD/MM/YYYY" : "MM/DD/YYYY") : dayFirst ? "D/M/YY" : "M/D/YY",
      );
    } else {
      parts = parseDateText(tok, /\d{4}$/.test(tok) ? "MMM D, YYYY" : "MMM D");
    }
    if (parts !== null) found.push(parts);
  }
  if (found.length < 2) return null;
  const [a, b] = found;
  if (b.y === null) return null;
  let ay = a.y;
  if (ay === null) ay = a.m > b.m || (a.m === b.m && a.d > b.d) ? b.y - 1 : b.y;
  if (validParts(ay, a.m, a.d) === null) return null;
  return { start: isoOf(ay, a.m, a.d), end: isoOf(b.y, b.m, b.d) };
}

function resolveDate(
  parts: DateParts,
  period: { start: string; end: string } | null,
  hint: "period_end" | "period_start",
): string | null {
  if (parts.y !== null) return isoOf(parts.y, parts.m, parts.d);
  if (period === null) return null;
  if (hint === "period_start") {
    const sy = Number(period.start.slice(0, 4));
    let y = sy;
    if (isoOf(y, parts.m, parts.d) < period.start) y = sy + 1;
    return validParts(y, parts.m, parts.d) ? isoOf(y, parts.m, parts.d) : null;
  }
  const ey = Number(period.end.slice(0, 4));
  let y = ey;
  if (isoOf(y, parts.m, parts.d) > period.end) y = ey - 1;
  return validParts(y, parts.m, parts.d) ? isoOf(y, parts.m, parts.d) : null;
}

// ---------------------------------------------------------------------------
// Fingerprint

/** Month names change every statement, so they never belong in a layout fingerprint. */
const MONTH_TOKENS = new Set(MONTH_NAMES.flatMap((n) => [n, n.slice(0, 3), n.slice(0, 4)]));

export function layoutFingerprint(doc: PdfTextDocument): string {
  const page = doc.pages[0];
  const tokens = new Set<string>();
  if (page) {
    for (const run of page.runs) {
      if (run.y >= page.height * 0.3) continue;
      for (const raw of run.text.toLowerCase().split(/\s+/)) {
        const token = raw.replace(/[^a-z]/g, "");
        if (token.length >= 3 && !MONTH_TOKENS.has(token)) tokens.add(token);
      }
    }
  }
  return fnv1a64([...tokens].sort().join(" "));
}

// ---------------------------------------------------------------------------
// Lines

interface VLine {
  page: number;
  no: number;
  runs: PdfTextRun[];
  text: string;
  y: number;
  size: number;
}

function groupLines(pages: PdfTextPage[]): { lines: VLine[]; totalRuns: number } {
  const lines: VLine[] = [];
  let totalRuns = 0;
  for (const page of pages) {
    const runs = page.runs
      .filter((r) => r.text.trim() !== "")
      .sort((a, b) => a.y - b.y || a.x - b.x);
    totalRuns += runs.length;
    const groups: PdfTextRun[][] = [];
    let current: PdfTextRun[] = [];
    let refY = 0;
    let minSize = 0;
    for (const run of runs) {
      if (current.length > 0 && Math.abs(run.y - refY) <= 0.4 * Math.min(minSize, run.font_size)) {
        current.push(run);
        minSize = Math.min(minSize, run.font_size);
      } else {
        if (current.length > 0) groups.push(current);
        current = [run];
        refY = run.y;
        minSize = run.font_size;
      }
    }
    if (current.length > 0) groups.push(current);
    groups.forEach((g, i) => {
      const sorted = [...g].sort((a, b) => a.x - b.x);
      lines.push({
        page: page.index,
        no: i + 1,
        runs: sorted,
        text: sorted.map((r) => r.text.trim()).join(" "),
        y: g[0].y,
        size: Math.min(...g.map((r) => r.font_size)),
      });
    });
  }
  return { lines, totalRuns };
}

// ---------------------------------------------------------------------------
// Layout

const DATE_WORDS = ["date", "posted", "trans"];
const AMOUNT_WORDS = ["amount", "debit", "credit", "withdrawal", "deposit", "balance"];

const DEFAULT_OPENING = ["Beginning Balance", "Opening Balance", "Previous Balance"];
const DEFAULT_CLOSING = ["Ending Balance", "Closing Balance", "New Balance"];
const DEFAULT_PERIOD = ["Statement Period", "for the period", "through", "to", "-"];
const DEFAULT_SKIP = ["^page \\d+ of \\d+$", "^page \\d+$"];

const SUMMARY_LABEL_RE = /^\s*(?:sub-?total|total|summary)\b/i;

function isHeaderLine(line: VLine): boolean {
  if (line.runs.length < 2) return false;
  if (isRiskyText(line.text)) return false;
  // A summary label row ("Total Debits  Total Credits ...") is never a table header (T@23).
  if (SUMMARY_LABEL_RE.test(line.text) || line.runs.some((r) => SUMMARY_LABEL_RE.test(r.text))) {
    return false;
  }
  const t = line.text.toLowerCase();
  return DATE_WORDS.some((w) => t.includes(w)) && AMOUNT_WORDS.some((w) => t.includes(w));
}

type Role = "date" | "description" | "amount" | "debit" | "credit" | "balance";

function roleOf(text: string): Role {
  const t = text.toLowerCase();
  if (/description|details|payee|merchant|memo|narrative/.test(t)) return "description";
  if (/balance/.test(t)) return "balance";
  if (/date|posted|trans/.test(t)) return "date";
  if (/debit|withdrawal|charge|purchase/.test(t)) return "debit";
  if (/credit|deposit|payment/.test(t)) return "credit";
  if (/amount/.test(t)) return "amount";
  return "description";
}

const CARD_PHRASES = ["credit card", "card account", "minimum payment", "new balance"];
const BANK_PHRASES = ["checking", "savings", "beginning balance", "ending balance"];

function firstPageText(doc: PdfTextDocument): string {
  return (doc.pages[0]?.runs ?? [])
    .map((r) => r.text)
    .join(" ")
    .toLowerCase();
}

/**
 * A checking or savings statement with a section that only such accounts have. It is a bank
 * statement even when it prints "Previous Balance" and "New Balance" as a card does,
 * but not when page 1 prints a phrase only a card statement has.
 */
function hasBankSections(doc: PdfTextDocument, lines: VLine[], layout: PdfLayout): boolean {
  const text = firstPageText(doc);
  return (
    /checking|savings/.test(text) &&
    !/minimum payment|card account/.test(text) &&
    parseBody(lines, layout, false, "text").headings.some((h) =>
      /\b(?:deposits|withdrawals|subtractions)\b/i.test(h),
    )
  );
}

/**
 * The kind page 1 suggests. `previousRule` is the detection before bank phrases counted: any card
 * phrase meant a card. It is kept only to work out the line keys of earlier imports.
 */
function cardOrBank(doc: PdfTextDocument, previousRule: boolean): "bank" | "card" {
  const text = firstPageText(doc);
  const found = CARD_PHRASES.filter((k) => text.includes(k));
  if (found.length === 0) return "bank";
  // A checking statement that only mentions a credit card (a payment, an offer) is a bank one.
  const onlyMention = found.length === 1 && found[0] === "credit card";
  if (!previousRule && onlyMention && BANK_PHRASES.some((k) => text.includes(k))) return "bank";
  return "card";
}

function heuristicLayout(doc: PdfTextDocument, lines: VLine[]): PdfLayout | null {
  const idx = lines.findIndex(isHeaderLine);
  if (idx < 0) return null;
  const header = lines[idx];
  const page = doc.pages.find((p) => p.index === header.page);
  const pageWidth = page?.width ?? 612;
  const runs = header.runs;
  const bounds: [number, number][] = runs.map((run, i) => {
    const lo = i === 0 ? 0 : mid(runs[i - 1].x + runs[i - 1].width, run.x, runs[i - 1].x, run.x);
    const hi =
      i === runs.length - 1
        ? pageWidth
        : mid(run.x + run.width, runs[i + 1].x, run.x, runs[i + 1].x);
    return [lo, hi];
  });
  const cols: Partial<Record<Role, [number, number]>> = {};
  runs.forEach((run, i) => {
    const role = roleOf(run.text);
    const b = bounds[i];
    const cur = cols[role];
    cols[role] = cur ? [Math.min(cur[0], b[0]), Math.max(cur[1], b[1])] : b;
  });
  if (!cols.date || !(cols.amount || cols.debit || cols.credit)) return null;
  let description = cols.description;
  if (!description) {
    const amountLo = Math.min(
      ...[cols.amount, cols.debit, cols.credit, cols.balance]
        .filter((c): c is [number, number] => !!c)
        .map((c) => c[0]),
    );
    description = [cols.date[1], Math.max(cols.date[1], amountLo)];
  }
  // Date format from the first row-like date text below the header.
  let format: DateFormat = "MM/DD/YYYY";
  for (const line of lines.slice(idx + 1)) {
    const text = bandTexts(line, {
      date: cols.date,
      description,
      amount: cols.amount ?? null,
      debit: cols.debit ?? null,
      credit: cols.credit ?? null,
      balance: cols.balance ?? null,
    }).date;
    const f = text === "" ? null : inferDateFormat(text);
    if (f !== null) {
      format = f;
      break;
    }
  }
  const layout: PdfLayout = {
    columns: {
      date: cols.date,
      description,
      amount: cols.amount ?? null,
      debit: cols.debit ?? null,
      credit: cols.credit ?? null,
      balance: cols.balance ?? null,
    },
    date_format: format,
    year_hint: "period_end",
    sign: cardOrBank(doc, false),
    opening_labels: [...DEFAULT_OPENING],
    closing_labels: [...DEFAULT_CLOSING],
    period_labels: [...DEFAULT_PERIOD],
    skip_patterns: [...DEFAULT_SKIP],
  };
  if (layout.sign === "card" && hasBankSections(doc, lines, layout)) layout.sign = "bank";
  return layout;
}

function mid(gapLo: number, gapHi: number, a: number, b: number): number {
  return gapHi > gapLo ? (gapLo + gapHi) / 2 : (a + b) / 2;
}

interface BandTexts {
  date: string;
  amount: string;
  debit: string;
  credit: string;
  balance: string;
  /** Description band text plus any run that falls in no band. */
  description: string;
  /** True when some run sits in a date/amount/debit/credit/balance band. */
  numericRuns: boolean;
}

function bandTexts(line: VLine, columns: PdfLayout["columns"]): BandTexts {
  const parts: Record<Role, string[]> = {
    date: [],
    amount: [],
    debit: [],
    credit: [],
    balance: [],
    description: [],
  };
  let numericRuns = false;
  const order: Exclude<Role, "description">[] = ["date", "amount", "debit", "credit", "balance"];
  for (const run of line.runs) {
    const cx = run.x + run.width / 2;
    let role: Role = "description";
    for (const r of order) {
      const band = columns[r];
      if (band && cx >= band[0] && cx <= band[1]) {
        role = r;
        numericRuns = true;
        break;
      }
    }
    parts[role].push(run.text.trim());
  }
  const j = (r: Role) => parts[r].join(" ").replace(/\s+/g, " ").trim();
  return {
    date: j("date"),
    amount: j("amount"),
    debit: j("debit"),
    credit: j("credit"),
    balance: j("balance"),
    description: j("description"),
    numericRuns,
  };
}

// ---------------------------------------------------------------------------
// Parsing

interface RowItem {
  lines: VLine[];
  date: DateParts;
  amount: number;
  /** Sign written in the amount column; null when a debit or credit column gave the amount. */
  written: "minus" | "suffix" | "none" | null;
  /** Direction of the section the row stands in. */
  section: SectionDirection | null;
  balance: number | null;
  desc: string;
}

type RowAttempt =
  { kind: "none" } | { kind: "row"; row: RowItem } | { kind: "bad"; reason: string };

function tryRow(line: VLine, layout: PdfLayout): RowAttempt {
  const b = bandTexts(line, layout.columns);
  if (b.date === "") return { kind: "none" };
  const anyAmount = b.amount !== "" || b.debit !== "" || b.credit !== "";
  const date = parseDateBand(b.date, layout.date_format);
  if (date === null) {
    return anyAmount ? { kind: "bad", reason: `unreadable date "${b.date}"` } : { kind: "none" };
  }
  const filled = [b.amount, b.debit, b.credit].filter((t) => t !== "");
  if (filled.length === 0) return { kind: "bad", reason: "date without an amount" };
  if (filled.length > 1) {
    return { kind: "bad", reason: "more than one of amount, debit and credit is filled" };
  }
  let amount: number | null;
  if (b.amount !== "") {
    amount = parseStatementMoney(b.amount, layout.sign);
  } else {
    const text = b.debit !== "" ? b.debit : b.credit;
    const parts = parseMoneyParts(text);
    if (parts === null) amount = null;
    else {
      // A debit band takes money out whatever minus or parentheses are written (a "-45.00" or
      // "(45.00)" Withdrawals entry is still a withdrawal); only the opposite CR marker reverses
      // it. A credit band puts money in; a minus, parentheses or a DR marker reverses that (T@23).
      const reversed =
        b.debit !== "" ? parts.suffix === "CR" : parts.negative || parts.suffix === "DR";
      const out = (b.debit !== "") !== reversed;
      amount = out ? 0 - parts.cents : parts.cents;
    }
  }
  if (amount === null) {
    return { kind: "bad", reason: `unreadable amount "${filled[0]}"` };
  }
  let balance: number | null = null;
  if (b.balance !== "") {
    balance = parseBalanceCents(b.balance, layout.sign);
    if (balance === null) return { kind: "bad", reason: `unreadable balance "${b.balance}"` };
  }
  return {
    kind: "row",
    row: {
      lines: [line],
      date,
      amount,
      written: b.amount === "" ? null : writtenSign(b.amount),
      section: null,
      balance,
      desc: b.description,
    },
  };
}

/** Words that mark an undated "Ending Balance Adj 5.00" line as something other than the balance. */
const LABEL_ADJUST_WORDS = new Set([
  "adj",
  "adjust",
  "adjusts",
  "adjusted",
  "adjustment",
  "adjustments",
  "fee",
  "fees",
  "interest",
  "credit",
  "credits",
  "debit",
  "debits",
]);

/**
 * Whether the text after a balance label is only what a balance line carries (an amount and plain
 * words). An undated "Ending Balance Adj 5.00" is some other line, not the closing balance.
 */
function plainLabelTail(tail: string): boolean {
  const words = tail.replace(new RegExp(MONEY_TOKEN_RE.source, "gi"), " ").match(/[a-z]+/g) ?? [];
  return !words.some((w) => LABEL_ADJUST_WORDS.has(w));
}

function labelMatches(text: string, labels: string[], tableOpen: boolean): boolean {
  const lower = text.toLowerCase();
  const stripped = lower.replace(new RegExp(`^\\s*(?:(?:${LOOSE_DATE_SRC})\\s+)*`, "i"), "");
  const ls = labels.map((l) => l.toLowerCase()).filter((l) => l !== "");
  const dated = DATE_LIKE_RE.test(text);
  const fits = (source: string, l: string): boolean =>
    dated || plainLabelTail(source.slice(source.indexOf(l) + l.length));
  return ls.some(
    (l) =>
      (stripped.startsWith(l) && fits(stripped, l)) ||
      (!tableOpen && lower.includes(l) && fits(lower, l)),
  );
}

function lastMoneyToken(text: string): string | null {
  const all = [...text.matchAll(MONEY_TOKEN_RE)].map((m) => m[0].trim());
  return all.length === 0 ? null : all[all.length - 1];
}

function periodLabelMatches(text: string, labels: string[]): boolean {
  const lower = text.toLowerCase();
  return labels.some((l) => {
    const k = l.toLowerCase();
    if (k === "") return false;
    return /^[a-z ]+$/.test(k) ? new RegExp(`\\b${k}\\b`).test(lower) : lower.includes(k);
  });
}

interface InternalUnparsed extends UnparsedLine {
  key: number;
}

/**
 * Reason for text outside the table that is shown for review but never fails coverage: a line
 * holding a date or amount token, or any amount-like line above the first header row.
 */
const OUTSIDE_TEXT_REASON = "text outside the table (not a transaction row)";
/**
 * Reason for a line after a table closed (or between tables) whose amount, debit, credit or balance band
 * holds an amount-like or date/amount token; fails coverage.
 */
const OUTSIDE_ROW_REASON =
  "row-like line outside the table (amount, debit, credit or balance column filled after the table closed)";

/** An undated page or running subtotal line ("Page total 1,234.00", "Subtotal 55.00"). */
const SUBTOTAL_RE = /^\s*(?:(?:page|running|continued)\s+)?(?:sub-?)?totals?\b/i;

type RunClass = "row" | "continuation" | "label" | "outside" | "unparsed";

interface ParsedBody {
  statement: AccountStatement;
  runningBalances: (number | null)[];
  balances: { opening: number | null; closing: number | null };
  classifiedRuns: number;
  /** Aligned with `statement.lines`: the line each row starts on, and whether it has no sign. */
  rows: { line: VLine; unsigned: boolean }[];
  /** True when section headings decided the direction of at least one amount. */
  sectionsApplied: boolean;
  /** Text of every counted section heading. */
  headings: string[];
}

/**
 * How section headings are used: `ignored` (the rule before headings were recognised), `text`
 * (recognised, so never part of a description, but no direction) or `direction`.
 */
type HeadingUse = "ignored" | "text" | "direction";

/** A bank layout whose only transaction column is `amount`; only there do sections decide. */
function hasSingleAmountColumn(layout: PdfLayout): boolean {
  const { amount, debit, credit } = layout.columns;
  return layout.sign === "bank" && amount !== null && debit === null && credit === null;
}

function parseBody(
  lines: VLine[],
  layout: PdfLayout,
  providedLayout: boolean,
  headingUse: HeadingUse,
): ParsedBody {
  const skipRes = layout.skip_patterns.flatMap((p) => {
    try {
      return [new RegExp(p, "i")];
    } catch {
      return [];
    }
  });
  const dayFirst = layout.date_format === "DD/MM/YYYY" || layout.date_format === "D/M/YY";
  const rows: RowItem[] = [];
  const unparsed: InternalUnparsed[] = [];
  let order = 0;
  const st: {
    opening: number | null;
    closing: number | null;
    period: { start: string; end: string } | null;
  } = { opening: null, closing: null, period: null };
  let tableOpen = providedLayout && !lines.some(isHeaderLine);
  // Text above a page's header row is outside the table region
  let seenHeader = tableOpen;
  // A table still open when a page with its own header row begins: rows above that header
  // continue it (F11 only judges text above the document's first header).
  let continuedTable = false;
  /** Index of the first header row of each page that has one. */
  const headerPages = new Map<number, number>();
  lines.forEach((l, i) => {
    if (isHeaderLine(l) && !headerPages.has(l.page)) headerPages.set(l.page, i);
  });
  const singleAmount = hasSingleAmountColumn(layout);
  const headings: string[] = [];
  let section: SectionDirection | null = null;
  /** Some amount of the column has a written minus, so an unsigned one is positive. */
  let signedColumn = false;
  let currentPage: number | null = null;
  let prev: { row: RowItem; line: VLine } | null = null;
  let classified = 0;

  const loc = (line: VLine) => `page ${line.page + 1}, line ${line.no}`;
  const addUnparsed = (raw: string, reason: string, location: string) => {
    unparsed.push({ raw, reason, location, key: order++ });
  };

  /** Where a description continuation stands: plain text directly under a row. */
  function standsUnderRow(line: VLine, b: BandTexts): boolean {
    return (
      prev !== null &&
      !b.numericRuns &&
      !isRiskyText(line.text) &&
      line.y - prev.line.y <= 2.5 * Math.max(line.size, prev.line.size)
    );
  }

  /** The direction of a section heading at `index`, or null when the line is not one. */
  function headingAt(index: number, b: BandTexts): SectionDirection | null {
    const line = lines[index];
    if (/^\s*total/i.test(line.text) || DATE_LIKE_RE.test(line.text)) return null;
    const dir = sectionDirection(line.text);
    if (dir === null) return null;
    const bands = [b.amount, b.debit, b.credit, b.balance].join(" ");
    const holdsAmount =
      MONEY_LIKE_RE.test(line.text) || /\$\s*\d/.test(line.text) || /\d/.test(bands);
    if (!holdsAmount && !standsUnderRow(line, b)) return dir;
    const next: VLine | undefined = lines[index + 1];
    const opensTable =
      next !== undefined && (isHeaderLine(next) || tryRow(next, layout).kind === "row");
    return opensTable ? dir : null;
  }

  /** Whether a line is a transaction row, or an opening/closing balance label with an amount. */
  function readsAsMoneyLine(line: VLine): boolean {
    if (tryRow(line, layout).kind === "row") return true;
    const labelled =
      labelMatches(line.text, layout.opening_labels, tableOpen) ||
      labelMatches(line.text, layout.closing_labels, tableOpen);
    return labelled && lastMoneyToken(line.text) !== null;
  }

  function classify(line: VLine, index: number): RunClass {
    if (line.page !== currentPage) {
      currentPage = line.page;
      // On a page with a header row, whatever sits above that header is outside the table. A page
      // WITHOUT one is a continuation: the table stays open, so rows read as rows and anything
      // else on it (even a "Balance forward" line) is judged as inside the table (F10).
      if (headerPages.has(line.page)) {
        continuedTable = tableOpen;
        tableOpen = false;
        seenHeader = false;
      }
    }
    if (prev !== null && prev.line.page !== line.page) prev = null;
    // A learned skip pattern hides page furniture, never a line that reads as a transaction row or
    // states a balance: that line is read normally so the balance gate still sees it (F33).
    if (skipRes.some((re) => re.test(line.text)) && !readsAsMoneyLine(line)) {
      prev = null;
      return "outside";
    }
    if (isHeaderLine(line)) {
      tableOpen = true;
      seenHeader = true;
      continuedTable = false;
      prev = null;
      return "label";
    }
    const attempt = tryRow(line, layout);
    const isOpening = labelMatches(line.text, layout.opening_labels, tableOpen);
    const isClosing = !isOpening && labelMatches(line.text, layout.closing_labels, tableOpen);
    if (
      (isOpening || isClosing) &&
      attempt.kind === "row" &&
      ![...layout.opening_labels, ...layout.closing_labels].some(
        (l) =>
          l !== "" &&
          attempt.row.desc
            .trim()
            .replace(/[\s:.]+$/, "")
            .toLowerCase() === l.toLowerCase(),
      )
    ) {
      prev = null;
      addUnparsed(
        line.text,
        "balance label on a line that also reads as a transaction row",
        loc(line),
      );
      return "unparsed";
    }
    if (isOpening || isClosing) {
      prev = null;
      if (isClosing) section = null;
      const token = lastMoneyToken(line.text);
      const value = token === null ? null : parseBalanceCents(token, layout.sign);
      if (value === null) {
        addUnparsed(line.text, "balance label without a readable amount", loc(line));
        return "unparsed";
      }
      const existing = isOpening ? st.opening : st.closing;
      if (existing !== null && existing !== value) {
        addUnparsed(line.text, "conflicting balance for an already-read label", loc(line));
        return "unparsed";
      }
      if (isOpening) st.opening = value;
      else {
        st.closing = value;
        tableOpen = false;
      }
      return "label";
    }
    const b = bandTexts(line, layout.columns);
    if (headingUse !== "ignored" && attempt.kind !== "row") {
      const dir = headingAt(index, b);
      if (dir !== null) {
        section = dir;
        headings.push(line.text);
        prev = null;
        if (!/\d/.test(line.text)) return "label";
        addUnparsed(line.text, OUTSIDE_TEXT_REASON, loc(line));
        return "unparsed";
      }
    }
    // Above the header row of its page a dated row-shaped line (a summary such as "01/31/2024
    // Total fees 0.00") is not a transaction (F11): shown, and failing coverage unless it is a
    // zero amount.
    if (attempt.kind === "row" && headerPages.has(line.page) && !seenHeader && !continuedTable) {
      prev = null;
      addUnparsed(
        line.text,
        attempt.row.amount === 0 ? OUTSIDE_TEXT_REASON : OUTSIDE_ROW_REASON,
        loc(line),
      );
      return "unparsed";
    }
    if (attempt.kind === "row") {
      attempt.row.section = section;
      if (attempt.row.written === "minus") signedColumn = true;
      rows.push(attempt.row);
      prev = { row: attempt.row, line };
      return "row";
    }
    const periodCandidate =
      attempt.kind === "none" ||
      (attempt.kind === "bad" && attempt.reason === "date without an amount");
    if (periodCandidate && periodLabelMatches(line.text, layout.period_labels)) {
      const found = parsePeriodDates(line.text, dayFirst);
      if (found !== null) {
        st.period ??= found;
        prev = null;
        return "label";
      }
    }
    const unreadRow = attempt.kind === "bad" && DATE_LIKE_RE.test(b.date);
    if (unreadRow && tableOpen && parseMoneyParts(b.amount)?.negative === true) signedColumn = true;
    // Other text directly above a further table on the same page starts an unknown section.
    const next: VLine | undefined = lines[index + 1];
    if (
      !unreadRow &&
      next !== undefined &&
      isHeaderLine(next) &&
      headerPages.get(next.page) !== index + 1
    ) {
      section = null;
    }
    // Outside the table region a dated line with nothing in any money band is not a row: it falls
    // through to the outside checks below (shown, never failing coverage on its own).
    const outsideDateOnly =
      !tableOpen &&
      attempt.kind === "bad" &&
      (attempt.reason === "date without an amount" || !seenHeader);
    if (attempt.kind === "bad" && !outsideDateOnly) {
      prev = null;
      if (!tableOpen && attempt.reason.startsWith("unreadable date")) {
        const money = [b.amount, b.debit, b.credit, b.balance].join(" ").trim();
        if (isProseLine(b.date, money, line.text)) {
          addUnparsed(line.text, OUTSIDE_TEXT_REASON, loc(line));
          return "unparsed";
        }
      }
      addUnparsed(line.text, attempt.reason, loc(line));
      return "unparsed";
    }
    if (prev !== null && standsUnderRow(line, b)) {
      prev.row.lines.push(line);
      prev.row.desc = `${prev.row.desc} ${b.description}`.trim();
      prev.line = line;
      return "continuation";
    }
    prev = null;
    // F13: an undated page subtotal under the last row while the table is still open is a summary
    // line, shown but not a missed transaction. The balance equation still checks the sums.
    if (tableOpen && attempt.kind === "none" && SUBTOTAL_RE.test(line.text)) {
      addUnparsed(line.text, OUTSIDE_TEXT_REASON, loc(line));
      return "unparsed";
    }
    if (tableOpen) {
      addUnparsed(
        line.text,
        "line is not a transaction, balance label or description continuation",
        loc(line),
      );
      return "unparsed";
    }
    // Amount-like text in an amount, debit, credit or balance band after a table closed may be a lost
    // row, even when it is not a readable money token (e.g. "35"): surface it and fail coverage.
    // Plain words in those bands (a centered title, a footer) are not row-like. Above the first
    // header the same line is outside the table region: shown, never failing coverage.
    const bandText = [b.amount, b.debit, b.credit, b.balance].join(" ").trim();
    if (
      bandText !== "" &&
      (isRiskyText(bandText) ||
        /^[($-]*\$?[\d,]+(?:\.\d{1,2})?\)?-?(?:\s?(?:CR|DR))?$/i.test(bandText))
    ) {
      const prose = isProseLine(b.date, bandText, line.text);
      addUnparsed(
        line.text,
        seenHeader && !prose ? OUTSIDE_ROW_REASON : OUTSIDE_TEXT_REASON,
        loc(line),
      );
      return "unparsed";
    }
    if (isRiskyText(line.text)) {
      addUnparsed(line.text, OUTSIDE_TEXT_REASON, loc(line));
      return "unparsed";
    }
    return "outside";
  }

  lines.forEach((line, index) => {
    classify(line, index);
    classified += line.runs.length;
  });

  const useSections = headingUse === "direction" && singleAmount && !signedColumn;
  let sectionsApplied = false;

  // Resolve dates and build statement lines.
  const seen = new Map<string, number>();
  const out: StatementLine[] = [];
  const runningBalances: (number | null)[] = [];
  const rowInfo: ParsedBody["rows"] = [];
  for (const row of rows) {
    const date = resolveDate(row.date, st.period, layout.year_hint);
    const raw = row.lines.map((l) => l.text).join(" ");
    if (date === null) {
      addUnparsed(
        raw,
        row.date.y === null
          ? "cannot work out the year of this date without a statement period"
          : "unreadable date",
        loc(row.lines[0]),
      );
      continue;
    }
    const unsigned = singleAmount && row.written === "none";
    let amount = row.amount;
    if (useSections && unsigned && (row.section === "in" || row.section === "out")) {
      sectionsApplied = true;
      if (row.section === "out") amount = 0 - amount;
    }
    const desc = row.desc.replace(/\s+/g, " ").trim();
    const norm = desc.toLowerCase();
    const prefix = `pdf:${date}:${amount}:${fnv1a64(norm).slice(0, 8)}`;
    const n = seen.get(prefix) ?? 0;
    seen.set(prefix, n + 1);
    out.push({
      line_key: `${prefix}:${n}`,
      date,
      amount_cents: amount,
      payee: desc === "" ? null : desc,
      memo: null,
      check_number: null,
      raw,
    });
    runningBalances.push(row.balance);
    rowInfo.push({ line: row.lines[0], unsigned });
  }

  unparsed.sort((a, b) => a.key - b.key);
  const flip = layout.sign === "card" ? -1 : 1;
  const { opening, closing, period } = st;
  const periodStart = period ? period.start : null;
  const periodEnd = period ? period.end : null;
  const statement: AccountStatement = {
    key: null,
    currency: "USD",
    period_start: periodStart,
    period_end: periodEnd,
    ledger_balance:
      closing !== null && periodEnd !== null
        ? { amount_cents: flip * closing + 0, date: periodEnd }
        : null,
    opening_balance:
      opening !== null && periodStart !== null
        ? { amount_cents: flip * opening + 0, date: periodStart }
        : null,
    lines: out,
    unparsed: unparsed.map(({ raw, reason, location }) => ({ raw, reason, location })),
  };
  return {
    statement,
    runningBalances,
    balances: { opening, closing },
    classifiedRuns: classified,
    rows: rowInfo,
    sectionsApplied,
    headings,
  };
}

// ---------------------------------------------------------------------------
// Gate

/** An unparsed line that may be a missed transaction (the coverage check fails on it). */
export function isPossibleMissedLine(u: UnparsedLine): boolean {
  return (
    u.reason === OUTSIDE_ROW_REASON || (isRiskyText(u.raw) && u.reason !== OUTSIDE_TEXT_REASON)
  );
}

/** A gate result that also says which sign kind the balance equation was worked out with. */
export type SignedPdfGate = PdfGateResult & { sign: "bank" | "card" };

/**
 * Math gate over a parsed statement. `balances` are as the statement states them: bank as
 * written, card as the amount owed (positive). `runningBalances` align with `statement.lines`.
 * `sign` defaults to "bank". The coverage check reads `statement.unparsed`.
 */
export function runPdfGate(
  statement: AccountStatement,
  balances: { opening: number | null; closing: number | null; sign?: "bank" | "card" },
  runningBalances: (number | null)[],
  coverage: { total_runs: number; classified_runs: number; unparsed: number },
): SignedPdfGate {
  const card = balances.sign === "card";
  const sum = statement.lines.reduce((s, l) => s + l.amount_cents, 0);
  const checks: PdfGateCheck[] = [];

  // balance_equation
  if (balances.opening === null || balances.closing === null) {
    checks.push({
      id: "balance_equation",
      ok: false,
      detail: `${balances.opening === null ? "opening" : "closing"} balance not found`,
    });
  } else {
    const expected = card ? balances.opening - sum : balances.opening + sum;
    const ok = expected === balances.closing;
    checks.push({
      id: "balance_equation",
      ok,
      detail: ok
        ? `opening ${formatCents(balances.opening)} ${card ? "-" : "+"} transactions ${formatCents(sum)} = closing ${formatCents(balances.closing)}`
        : `opening ${formatCents(balances.opening)} ${card ? "-" : "+"} transactions ${formatCents(sum)} = ${formatCents(expected)}, but the statement closing balance is ${formatCents(balances.closing)} (off by ${formatCents(balances.closing - expected)})`,
    });
  }

  // running_balance
  if (!runningBalances.some((b) => b !== null)) {
    checks.push({ id: "running_balance", ok: true, detail: "no running balance column" });
  } else {
    let prevBal: number | null = balances.opening;
    let failure: string | null = null;
    for (let i = 0; i < statement.lines.length; i++) {
      const line = statement.lines[i];
      const shown = runningBalances[i] ?? null;
      const next: number | null =
        prevBal === null ? null : card ? prevBal - line.amount_cents : prevBal + line.amount_cents;
      if (shown !== null && next !== null && shown !== next) {
        failure =
          `row ${i + 1} (${line.date} ${line.payee ?? ""}`.trimEnd() +
          `) shows balance ${formatCents(shown)} but the previous balance and its amount ${formatCents(line.amount_cents)} give ${formatCents(next)}`;
        break;
      }
      prevBal = shown ?? next;
    }
    checks.push({
      id: "running_balance",
      ok: failure === null,
      detail: failure ?? "every running balance follows from the one before",
    });
  }

  // coverage
  const risky = statement.unparsed.filter(isPossibleMissedLine);
  const unaccounted = coverage.total_runs - coverage.classified_runs;
  if (unaccounted !== 0) {
    checks.push({
      id: "coverage",
      ok: false,
      detail: `${unaccounted} text run(s) were not classified`,
    });
  } else if (risky.length > 0) {
    checks.push({
      id: "coverage",
      ok: false,
      detail: `${risky.length === 1 ? "1 line may be a missed transaction" : `${risky.length} lines may be missed transactions`} (first: ${risky[0].location})`,
    });
  } else {
    checks.push({
      id: "coverage",
      ok: true,
      detail:
        statement.unparsed.length === 0
          ? "every line was read"
          : `${statement.unparsed.length} other line(s) are not transactions`,
    });
  }

  // period
  if (statement.period_start === null || statement.period_end === null) {
    checks.push({ id: "period", ok: false, detail: "no statement period found" });
  } else {
    const start = statement.period_start;
    const end = statement.period_end;
    const outside = statement.lines.find((l) => l.date < start || l.date > end);
    checks.push({
      id: "period",
      ok: outside === undefined,
      detail:
        outside === undefined
          ? `all transactions fall within ${start} to ${end}`
          : `transaction ${outside.date} ${outside.payee ?? ""}`.trimEnd() +
            ` is outside the statement period ${start} to ${end}`,
    });
  }

  return { ok: checks.every((c) => c.ok), checks, sign: card ? "card" : "bank" };
}

// ---------------------------------------------------------------------------
// Choosing a reading

/** One way to read the statement: a sign kind, with or without section directions. */
interface Reading {
  layout: PdfLayout;
  body: ParsedBody;
  gate: PdfGateResult;
}

const passes = (r: Reading, id: PdfGateCheck["id"]) =>
  r.gate.checks.some((c) => c.id === id && c.ok);
const balances = (r: Reading) => passes(r, "balance_equation");

/** The readings of one sign kind: with sections first when they decide anything, then without. */
function readingsFor(
  lines: VLine[],
  totalRuns: number,
  layout: PdfLayout,
  provided: boolean,
): Reading[] {
  const read = (use: HeadingUse): Reading => {
    const body = parseBody(lines, layout, provided, use);
    const gate = runPdfGate(
      body.statement,
      { ...body.balances, sign: layout.sign },
      body.runningBalances,
      {
        total_runs: totalRuns,
        classified_runs: body.classifiedRuns,
        unparsed: body.statement.unparsed.length,
      },
    );
    return { layout, body, gate };
  };
  // A card has no sections, but a heading is still never part of the payee above it.
  if (layout.sign === "card") return [read("text")];
  const sectioned = read("direction");
  return sectioned.body.sectionsApplied ? [sectioned, read("text")] : [sectioned];
}

/** Sections are kept unless a balance check fails with them and passes without them. */
function pickReading([first, without]: Reading[]): Reading {
  if (without === undefined) return first;
  const onlyWithout = (id: PdfGateCheck["id"]) => !passes(first, id) && passes(without, id);
  return onlyWithout("balance_equation") || onlyWithout("running_balance") ? without : first;
}

/**
 * Per line, whether the balances prove its direction: the balance equation passes, or the running
 * balances agree and the line lies between two known balances.
 */
function confirmedLines(r: Reading): boolean[] {
  const { statement, runningBalances, balances: stated } = r.body;
  if (balances(r)) return statement.lines.map(() => true);
  const out = statement.lines.map(() => false);
  if (!passes(r, "running_balance")) return out;
  let known = stated.opening !== null;
  let from = 0;
  runningBalances.forEach((shown, i) => {
    if (shown === null) return;
    if (known) out.fill(true, from, i + 1);
    known = true;
    from = i + 1;
  });
  return out;
}

/** The layout the rule before this one read the document with (see `previous_line_key`). */
function previousLayout(
  doc: PdfTextDocument,
  lines: VLine[],
  layout: PdfLayout,
  provided: boolean,
) {
  const sign = cardOrBank(doc, true);
  if (!provided) return { ...layout, sign };
  // A saved layout with exactly the detected columns but a kind the old detection never gave was
  // saved after the change; before it the document was read by detection.
  const detected = sign === layout.sign ? null : heuristicLayout(doc, lines);
  if (detected === null) return layout;
  const roles = ["date", "description", "amount", "debit", "credit", "balance"] as const;
  const same = roles.every((r) => {
    const [a, b] = [detected.columns[r], layout.columns[r]];
    return a === null || b === null ? a === b : a[0] === b[0] && a[1] === b[1];
  });
  return same && detected.sign === layout.sign ? { ...layout, sign } : layout;
}

// ---------------------------------------------------------------------------
// Entry points

export function parsePdfText(
  doc: PdfTextDocument,
  options: { layout?: PdfLayout; method?: PdfExtractionMethod },
): PdfParseOutcome {
  const method = options.method ?? "text";
  const fingerprint = layoutFingerprint(doc);
  const content_hash = doc.sha256;
  if (!doc.has_text_layer) {
    return {
      status: "no_text_layer",
      statement: null,
      layout: null,
      fingerprint,
      content_hash,
      method,
      gate: null,
      unparsed: [],
      message:
        "This PDF has no text layer (it looks scanned). Try reading it with OCR or the vision model.",
    };
  }
  const { lines, totalRuns } = groupLines(doc.pages);
  const provided = options.layout ?? null;
  const firstLayout = provided ?? heuristicLayout(doc, lines);
  if (firstLayout === null) {
    return {
      status: "unknown_layout",
      statement: null,
      layout: null,
      fingerprint,
      content_hash,
      method,
      gate: null,
      unparsed: [],
      message:
        "No transaction table header (a date column and an amount, debit, credit or balance column) was found in this PDF.",
    };
  }
  const isProvided = provided !== null;
  const readings = readingsFor(lines, totalRuns, firstLayout, isProvided);
  let chosen = pickReading(readings);
  // The other sign kind is tried whenever the first does not balance, saved layout or not: a saved
  // layout with the wrong kind must not keep a statement from reading.
  if (!readings.some(balances)) {
    const sign = firstLayout.sign === "bank" ? "card" : "bank";
    const other = readingsFor(lines, totalRuns, { ...firstLayout, sign }, isProvided);
    chosen = other.find(balances) ?? chosen;
  }
  const { layout, body, gate } = chosen;

  const before = parseBody(
    lines,
    previousLayout(doc, lines, firstLayout, isProvided),
    isProvided,
    "ignored",
  );
  const previousKeys = new Map(
    before.rows.map((r, i) => [r.line, before.statement.lines[i].line_key]),
  );
  const confirmed = confirmedLines(chosen);
  body.statement.lines.forEach((line, i) => {
    const { line: start, unsigned } = body.rows[i];
    if (unsigned && !confirmed[i]) line.direction_uncertain = true;
    const previous = previousKeys.get(start);
    if (previous !== undefined && previous !== line.line_key) line.previous_line_key = previous;
  });

  if (gate.ok) {
    return {
      status: "ok",
      statement: body.statement,
      layout,
      fingerprint,
      content_hash,
      method,
      gate,
      classified_runs: body.classifiedRuns,
      unparsed: body.statement.unparsed,
    };
  }
  return {
    status: "gate_failed",
    statement: body.statement,
    layout,
    fingerprint,
    content_hash,
    method,
    gate,
    unparsed: body.statement.unparsed,
    message: `Balance checks failed: ${gate.checks
      .filter((c) => !c.ok)
      .map((c) => c.id)
      .join(", ")}.`,
  };
}

export class PdfCancelledError extends Error {
  constructor() {
    super("Cancelled");
    this.name = "PdfCancelledError";
  }
}

export async function extractPdfStatement(
  repos: Repositories,
  port: PdfPort,
  path: string,
  options?: {
    method?: "text" | "ocr";
    layout?: PdfLayout;
    onProgress?: (p: PdfProgress) => void;
    signal?: AbortSignal;
  },
): Promise<PdfParseOutcome> {
  const method = options?.method ?? "text";
  const textDoc = await port.extractText(path);
  let doc = textDoc;
  if (method === "ocr") {
    const pages: PdfTextPage[] = [];
    const total = textDoc.page_count;
    const report = (done: number) => {
      try {
        options?.onProgress?.({ stage: "ocr", done, total });
      } catch {
        // a broken progress callback must not corrupt the extraction
      }
    };
    report(0);
    for (let i = 0; i < total; i++) {
      if (options?.signal?.aborted) throw new PdfCancelledError();
      pages.push(await port.ocrPage(path, i, PDF_RENDER_DPI));
      report(i + 1);
    }
    doc = {
      page_count: textDoc.page_count,
      pages,
      has_text_layer: true,
      sha256: textDoc.sha256,
    };
  }
  let layout = options?.layout;
  if (layout === undefined && doc.has_text_layer) {
    const saved = await repos.pdfLayouts.findByFingerprint(layoutFingerprint(doc));
    layout = saved?.layout;
  }
  return parsePdfText(doc, { layout, method });
}

/** Save (or replace) the layout for a fingerprint. */
export async function savePdfLayout(
  repos: Repositories,
  input: PdfLayoutInput,
): Promise<PdfLayoutRecord> {
  return repos.pdfLayouts.upsert(input);
}

/** The open account a saved layout belongs to, if any. */
export async function suggestAccountForPdf(
  repos: Repositories,
  fingerprint: string,
): Promise<number | null> {
  const saved = await repos.pdfLayouts.findByFingerprint(fingerprint);
  if (saved === null || saved.account_id === null) return null;
  const account = await repos.ledger.getAccount(saved.account_id);
  const eligible =
    account !== null &&
    (account.type === "ASSET" || account.type === "LIABILITY") &&
    !account.placeholder &&
    !account.archived;
  return eligible ? saved.account_id : null;
}
