/**
 * Statement library helpers: month guessing, page chunking, embedding encoding, ranking and
 * the month grid. Pure: no SQL, no I/O.
 */
import type {
  MonthGuess,
  RankedChunk,
  StatementChunkText,
  StatementFile,
  StatementYearRow,
  StoredStatementChunk,
} from "./statement-library-types";

/** Invalid month shape, non-integer cents or an undecodable embedding. */
export class StatementLibraryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StatementLibraryError";
  }
}

/** `setMonth`/`setEndingBalance`/`setMonthGuessFailed` on an id that does not exist. */
export class StatementFileNotFoundError extends StatementLibraryError {
  constructor(id: number) {
    super(`Statement file ${id} was not found.`);
    this.name = "StatementFileNotFoundError";
  }
}

const MONTH_SHAPE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** True for a `YYYY-MM` month (month 01-12). */
export function isStatementMonth(value: string): boolean {
  return MONTH_SHAPE.test(value);
}

const LIBRARY_EXTENSIONS = new Set([".pdf", ".ofx", ".qfx", ".csv", ".txt"]);

/** True for a file the statement library stores: .pdf .ofx .qfx .csv .txt (any case). */
export function isStatementLibraryFile(name: string): boolean {
  const dot = name.lastIndexOf(".");
  return dot >= 0 && LIBRARY_EXTENSIONS.has(name.slice(dot).toLowerCase());
}

// ---- month guess ----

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

function monthFromName(word: string): number | null {
  const w = word.toLowerCase().replace(/\.$/, "");
  if (w.length < 3) return null;
  if (w === "sept") return 9;
  const idx = MONTH_NAMES.findIndex((m) => m === w || (w.length === 3 && m.startsWith(w)));
  return idx < 0 ? null : idx + 1;
}

const MONTH_WORD =
  "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";

const DATE_SOURCE = [
  // January 31, 2025 | Jan. 31 2025 | January 31st, 2025
  `(?<![A-Za-z])${MONTH_WORD}\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+\\d{4}`,
  // January 2025
  `(?<![A-Za-z])${MONTH_WORD}\\.?,?\\s+\\d{4}`,
  // 2025-01-31
  `\\d{4}-\\d{2}-\\d{2}`,
  // 01/31/2025 | 1/31/25
  `\\d{1,2}/\\d{1,2}/(?:\\d{4}|\\d{2})(?!\\d)`,
].join("|");

interface DateToken {
  index: number;
  end: number;
  month: string;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function parseDateToken(text: string): string | null {
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (m !== null) return validMonth(Number(m[1]), Number(m[2]));
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})$/.exec(text);
  if (m !== null) {
    const year = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    return validMonth(year, Number(m[1]));
  }
  m = new RegExp(`^(${MONTH_WORD})\\.?(?:\\s+\\d{1,2}(?:st|nd|rd|th)?)?,?\\s+(\\d{4})$`, "i").exec(
    text,
  );
  if (m !== null) {
    const month = monthFromName(m[1]);
    return month === null ? null : validMonth(Number(m[2]), month);
  }
  return null;
}

function validMonth(year: number, month: number): string | null {
  if (year < 1990 || year > 2100 || month < 1 || month > 12) return null;
  return `${year}-${pad2(month)}`;
}

function dateTokens(text: string): DateToken[] {
  const out: DateToken[] = [];
  for (const m of text.matchAll(new RegExp(DATE_SOURCE, "gi"))) {
    const month = parseDateToken(m[0]);
    if (month !== null) out.push({ index: m.index, end: m.index + m[0].length, month });
  }
  return out;
}

const RANGE_SEPARATOR = /^\s*(?:-|\u2013|\u2014|to|through|thru)\s*$/i;
const KEYWORDS =
  /(?:statement\s+closing\s+date|closing\s+date|statement\s+date|statement\s+period|billing\s+period|period\s+ending|ending\s+balance|closing\s+balance|as\s+of|through)\b/gi;
const KEYWORD_WINDOW = 60;
const TEXT_PAGES = 3;
const NEAR_WINDOW = 40;
const MONTH_YEAR_TOKEN = new RegExp(`^${MONTH_WORD}\\.?,?\\s+\\d{4}$`, "i");

function guessFromText(pageTexts: string[]): string | null {
  const text = pageTexts.slice(0, TEXT_PAGES).join("\n");
  const tokens = dateTokens(text);
  for (let i = 0; i + 1 < tokens.length; i++) {
    if (RANGE_SEPARATOR.test(text.slice(tokens[i].end, tokens[i + 1].index))) {
      return tokens[i + 1].month;
    }
  }
  for (const k of text.matchAll(KEYWORDS)) {
    const from = k.index + k[0].length;
    const hit = tokens.find((t) => t.index >= from && t.index - from <= KEYWORD_WINDOW);
    if (hit !== undefined) return hit.month;
  }
  // "February 2025" within 40 characters of the word "statement"
  const wordMonths = tokens.filter((t) => MONTH_YEAR_TOKEN.test(text.slice(t.index, t.end)));
  for (const s of text.matchAll(/statement/gi)) {
    const sFrom = s.index;
    const sTo = s.index + s[0].length;
    const near = wordMonths.find(
      (t) =>
        (t.index >= sTo && t.index - sTo <= NEAR_WINDOW) ||
        (t.end <= sFrom && sFrom - t.end <= NEAR_WINDOW),
    );
    if (near !== undefined) return near.month;
  }
  // Fallback: every month-year token of the first pages names one month.
  const distinct = new Set(tokens.map((t) => t.month));
  if (distinct.size === 1) return [...distinct][0];
  return null;
}

/** Guesses a statement month from a file name (`YYYY-MM`, `YYYY_MM`, month name and year). */
export function guessMonthFromFileName(fileName: string): string | null {
  let m = /(?<!\d)(\d{4})[-_.](0[1-9]|1[0-2])(?!\d)/.exec(fileName);
  if (m !== null) return validMonth(Number(m[1]), Number(m[2]));
  m = new RegExp(`(?<![A-Za-z])(${MONTH_WORD})[\\s_.,-]*(\\d{4})(?!\\d)`, "i").exec(fileName);
  if (m !== null) {
    const month = monthFromName(m[1]);
    if (month !== null) return validMonth(Number(m[2]), month);
  }
  m = new RegExp(`(?<!\\d)(\\d{4})[\\s_.,-]*(${MONTH_WORD})(?![A-Za-z])`, "i").exec(fileName);
  if (m !== null) {
    const month = monthFromName(m[2]);
    if (month !== null) return validMonth(Number(m[1]), month);
  }
  return null;
}

/**
 * Guesses a statement's month. The text of the first pages wins (a period's END month, then a
 * closing, ending or statement date), then the file name (`YYYY-MM`, `YYYY_MM`, month name and
 * year); otherwise `{ month: null, basis: "none" }`.
 *
 * Text rules, in order: (1) a date range "A - B" gives B's month; (2) a date within 60 characters
 * after a keyword (closing date, statement period, ending balance, as of, ...); (3) a "Month YYYY"
 * within 40 characters of the word "statement" (before or after it); (4) fallback: when every
 * date of the first pages falls in one month, that month, and otherwise no text guess.
 */
export function guessStatementMonth(pageTexts: string[], fileName: string): MonthGuess {
  const fromText = guessFromText(pageTexts);
  if (fromText !== null) return { month: fromText, basis: "text" };
  const fromName = guessMonthFromFileName(fileName);
  if (fromName !== null) return { month: fromName, basis: "filename" };
  return { month: null, basis: "none" };
}

// ---- chunking ----

const DEFAULT_MAX_CHARS = 1200;
const DEFAULT_OVERLAP = 150;

function isWs(ch: string | undefined): boolean {
  return ch !== undefined && /\s/.test(ch);
}

/**
 * Splits page text into chunks of about `maxChars` (default 1200) overlapping by `overlap`
 * (default 150). Breaks at whitespace when the text has any, drops whitespace-only chunks and
 * keeps page numbers. Every non-whitespace character lands in some chunk. `ordinal` counts
 * chunks across the whole input.
 */
export function chunkPageText(
  pages: { page: number; text: string }[],
  opts: { maxChars?: number; overlap?: number } = {},
): StatementChunkText[] {
  const maxChars = Math.max(1, Math.floor(opts.maxChars ?? DEFAULT_MAX_CHARS));
  const overlap = Math.min(Math.max(0, Math.floor(opts.overlap ?? DEFAULT_OVERLAP)), maxChars - 1);
  const out: StatementChunkText[] = [];
  for (const { page, text } of pages) {
    let pos = 0;
    while (pos < text.length) {
      while (pos < text.length && isWs(text[pos])) pos++;
      if (pos >= text.length) break;
      let end = Math.min(pos + maxChars, text.length);
      if (end < text.length && !isWs(text[end])) {
        for (let i = end - 1; i > pos; i--) {
          if (isWs(text[i])) {
            end = i;
            break;
          }
        }
      }
      const piece = text.slice(pos, end).trim();
      if (piece !== "") out.push({ page, ordinal: out.length, text: piece });
      if (end >= text.length) break;
      let next = end - overlap;
      if (next <= pos) next = end;
      if (next < end && !isWs(text[next - 1]) && !isWs(text[next])) {
        let j = next;
        while (j < end && !isWs(text[j])) j++;
        next = j;
      }
      pos = next;
    }
  }
  return out;
}

// ---- embeddings ----

/** Base64 of the little-endian float32 bytes of `vector`. */
export function encodeEmbedding(vector: Float32Array): string {
  const view = new DataView(new ArrayBuffer(vector.length * 4));
  vector.forEach((v, i) => view.setFloat32(i * 4, v, true));
  let binary = "";
  const bytes = new Uint8Array(view.buffer);
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

/** Inverse of `encodeEmbedding`; rejects invalid base64 and a byte length other than `dims * 4`. */
export function decodeEmbedding(text: string, dims: number): Float32Array {
  if (text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) {
    throw new StatementLibraryError("The stored embedding is not valid base64.");
  }
  let binary: string;
  try {
    binary = atob(text);
  } catch {
    throw new StatementLibraryError("The stored embedding is not valid base64.");
  }
  if (binary.length !== dims * 4) {
    throw new StatementLibraryError(
      `The stored embedding has ${binary.length} bytes, expected ${dims * 4} for ${dims} dimensions.`,
    );
  }
  const view = new DataView(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) view.setUint8(i, binary.charCodeAt(i));
  const out = new Float32Array(dims);
  for (let i = 0; i < dims; i++) out[i] = view.getFloat32(i * 4, true);
  return out;
}

/** Cosine similarity of two vectors of equal length; 0 when either has no length. */
export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length) {
    throw new StatementLibraryError("Vectors must have the same length.");
  }
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na === 0 || nb === 0 ? 0 : dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/**
 * The `k` chunks most similar to `query`, best first; equal scores go by lower id. A chunk whose
 * vector length differs from the query's is skipped.
 */
export function rankChunks<T extends StoredStatementChunk>(
  query: Float32Array,
  chunks: T[],
  k: number,
): RankedChunk<T>[] {
  if (k <= 0) return [];
  const scored: RankedChunk<T>[] = [];
  for (const chunk of chunks) {
    if (chunk.embedding.length !== query.length) continue;
    scored.push({ chunk, score: cosineSimilarity(query, chunk.embedding) });
  }
  scored.sort((x, y) => y.score - x.score || x.chunk.id - y.chunk.id);
  return scored.slice(0, k);
}

// ---- month grid ----

/** One row per year with 12 cells (January to December) holding that month's files. */
export function buildMonthGrid(files: StatementFile[], years: number[]): StatementYearRow[] {
  return years.map((year) => ({
    year,
    months: Array.from({ length: 12 }, (_, i) => {
      const month = `${year}-${pad2(i + 1)}`;
      return { month, files: files.filter((f) => f.periodMonth === month) };
    }),
  }));
}

/**
 * Years from the oldest dated file to `currentYear`, ascending; always includes `currentYear`
 * (a dated file after it extends the range to its year). Only `currentYear` when none is dated.
 */
export function statementYearRange(files: StatementFile[], currentYear: number): number[] {
  const years = files
    .map((f) => (f.periodMonth === null ? null : Number(f.periodMonth.slice(0, 4))))
    .filter((y): y is number => y !== null && Number.isInteger(y));
  const first = Math.min(currentYear, ...years);
  const last = Math.max(currentYear, ...years);
  return Array.from({ length: last - first + 1 }, (_, i) => first + i);
}

// ---- embedding model key and prefixes ----

const NOMIC_FAMILY = /^nomic-embed-text/i;
const PREFIXED_SUFFIX = "|prefixed";

/**
 * The model key chunks are stored and matched under. nomic-embed-text models need
 * `search_document: ` / `search_query: ` prefixes, so their key differs from the plain name:
 * chunks embedded without prefixes no longer match and are flagged for a rebuild.
 */
export function statementEmbedKey(model: string): string {
  return NOMIC_FAMILY.test(model.trim()) ? `${model}${PREFIXED_SUFFIX}` : model;
}

/** Adds the model family's prefix to text about to be embedded (only nomic-embed-text). */
export function withEmbedPrefix(model: string, kind: "query" | "document", text: string): string {
  return NOMIC_FAMILY.test(model.trim()) ? `search_${kind}: ${text}` : text;
}

// ---- archive folders ----

/** Mirrors Rust `sanitize_component` (src-tauri/src/import_archive.rs) for an archive folder. */
export function archiveFolderName(label: string): string {
  const replaced = label.replace(/[^A-Za-z0-9 ._-]/gu, "_");
  const trimmed = replaced.replace(/^[ .]+|[ .]+$/g, "");
  return trimmed === "" ? "Unassigned" : trimmed;
}

/** The account folder of `<...>/statements/<account>/<YYYY>/<file>`, or null for another shape. */
export function archiveFolderOf(path: string): string | null {
  const parts = path.split(/[\\/]/);
  if (parts.length < 4) return null;
  const [folder, year] = [parts[parts.length - 3], parts[parts.length - 2]];
  if (parts[parts.length - 4] !== "statements" || !/^\d{4}$/.test(year)) return null;
  return folder === "" ? null : folder;
}

/**
 * Keyword pre-filter query for the FTS5 index: the distinct words (2+ characters) of `query`,
 * quoted and joined with OR; null when there is none.
 */
export function ftsQueryFor(query: string): string | null {
  const words = [...new Set((query.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []).slice(0, 24))];
  return words.length === 0 ? null : words.map((w) => `"${w}"`).join(" OR ");
}
