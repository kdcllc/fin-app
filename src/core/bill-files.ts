/** Pure helpers for bill and insurance files: name classification, canonical names, index CSV. */
import type {
  BillDocumentKind,
  BillsIndexRow,
  InsuranceDocumentKind,
  InsuranceIndexRow,
} from "./bill-types";

export type BillSourceKind = "statement" | "payment";

export type UnrecognisedReason =
  | "too_shallow"
  | "extra_nesting"
  | "junk_file"
  | "no_extension"
  | "year_mismatch"
  | "invalid_month"
  | "no_month"
  | "unknown_kind";

export type SourceClassification =
  | {
      status: "recognised";
      payeeLabel: string;
      year: number;
      month: number;
      kind: BillSourceKind;
      /** Lower-case, without the dot. */
      ext: string;
    }
  | { status: "unrecognised"; reason: UnrecognisedReason };

const JUNK_NAMES = new Set(["thumbs.db", "desktop.ini", ".ds_store"]);
const SEP = "[-_ ]+";
const KIND = "(statement|statment|payment)";
const MONTH_FIRST = new RegExp(`^(\\d{1,2})${SEP}(\\d{4})${SEP}${KIND}$`, "i");
const YEAR_FIRST = new RegExp(`^(\\d{4})${SEP}(\\d{1,2})${SEP}${KIND}$`, "i");
const MONTH_FIRST_ANY = new RegExp(`^(\\d{1,2})${SEP}(\\d{4})(?:${SEP}.*)?$`);
const YEAR_FIRST_ANY = new RegExp(`^(\\d{4})${SEP}(\\d{1,2})(?:${SEP}.*)?$`);

function kindOf(word: string): BillSourceKind {
  return word.toLowerCase() === "payment" ? "payment" : "statement";
}

/**
 * Classify one file under a backfill root, given its path segments relative to that root
 * (`<payee>/<YYYY>/<file>`). Never throws; every input returns one of the two shapes.
 */
export function classifySourceFile(segments: readonly string[]): SourceClassification {
  const no = (reason: UnrecognisedReason): SourceClassification => ({
    status: "unrecognised",
    reason,
  });
  const file = segments.length > 0 ? segments[segments.length - 1] : "";
  if (file === "" || file.startsWith(".") || JUNK_NAMES.has(file.toLowerCase())) {
    return no("junk_file");
  }
  if (segments.length < 3) return no("too_shallow");
  if (segments.length > 3) return no("extra_nesting");
  const [payeeLabel, yearFolder] = segments;
  const dot = file.lastIndexOf(".");
  if (dot <= 0 || dot === file.length - 1) return no("no_extension");
  const stem = file.slice(0, dot).trim();
  const ext = file.slice(dot + 1).toLowerCase();

  let month: number;
  let year: number;
  let kind: BillSourceKind;
  const mf = MONTH_FIRST.exec(stem);
  const yf = mf === null ? YEAR_FIRST.exec(stem) : null;
  if (mf !== null) {
    month = Number(mf[1]);
    year = Number(mf[2]);
    kind = kindOf(mf[3]);
  } else if (yf !== null) {
    year = Number(yf[1]);
    month = Number(yf[2]);
    kind = kindOf(yf[3]);
  } else {
    const any = MONTH_FIRST_ANY.exec(stem) ?? YEAR_FIRST_ANY.exec(stem);
    return no(any === null ? "no_month" : "unknown_kind");
  }
  if (month < 1 || month > 12) return no("invalid_month");
  if (!/^\d{4}$/.test(yearFolder) || Number(yearFolder) !== year) return no("year_mismatch");
  return { status: "recognised", payeeLabel, year, month, kind, ext };
}

function cleanExt(ext: string): string {
  return ext.replace(/^\./, "").toLowerCase();
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** `MM-YYYY-statement.ext`, `MM-YYYY-payment.ext` or `MM-YYYY-document.ext` (kind `other`). */
export function canonicalBillName(
  month: number,
  year: number,
  kind: BillDocumentKind,
  ext: string,
): string {
  const word = kind === "other" ? "document" : kind;
  const e = cleanExt(ext);
  return `${pad2(month)}-${String(year).padStart(4, "0")}-${word}${e === "" ? "" : `.${e}`}`;
}

/** `<kind>.ext` for an insurance document. */
export function canonicalInsuranceName(kind: InsuranceDocumentKind, ext: string): string {
  const e = cleanExt(ext);
  return `${kind}${e === "" ? "" : `.${e}`}`;
}

/** Mirrors Rust `sanitize_component` (src-tauri/src/import_archive.rs). */
export function sanitizeLabel(label: string): string {
  const replaced = label.replace(/[^A-Za-z0-9 ._-]/g, "_");
  const trimmed = replaced.replace(/^[ .]+|[ .]+$/g, "");
  return trimmed === "" ? "Unassigned" : trimmed;
}

function yearOf(date: string | null): string | null {
  const m = date === null ? null : /^(\d{4})-/.exec(date);
  return m === null ? null : m[1];
}

/**
 * Folder labels `[<insurer>, "<policy label> <YYYY>-<YYYY>"]` below `insurance/`. The year range
 * comes from the term dates; with one date it repeats, with none the label stands alone.
 */
export function insuranceFolder(
  insurer: string,
  label: string,
  termStart: string | null,
  termEnd: string | null,
): string[] {
  const start = yearOf(termStart);
  const end = yearOf(termEnd);
  const first = start ?? end;
  const last = end ?? start;
  const policy = sanitizeLabel(label);
  const folder = first === null ? policy : `${policy} ${first}-${last}`;
  return [sanitizeLabel(insurer), folder];
}

// ---------------------------------------------------------------------------
// index.csv

/** Integer cents → `12.30` (no float arithmetic). */
export function formatCents(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

function csvCell(value: string | null): string {
  let text = value ?? "";
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function csvAmount(cents: number | null): string {
  return cents === null ? "" : formatCents(cents);
}

function csv(header: string[], rows: Array<Array<string | null>>): string {
  const lines = [header.join(","), ...rows.map((r) => r.map(csvCell).join(","))];
  return `${lines.join("\r\n")}\r\n`;
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** RFC 4180 `bills/index.csv`, sorted by payee, period, kind, path. */
export function buildBillsIndexCsv(rows: readonly BillsIndexRow[]): string {
  const sorted = [...rows].sort(
    (a, b) =>
      cmp(a.payee, b.payee) ||
      cmp(a.period, b.period) ||
      cmp(a.kind, b.kind) ||
      cmp(a.path, b.path),
  );
  return csv(
    [
      "Payee",
      "Period",
      "Kind",
      "Path",
      "SHA-256",
      "Amount due",
      "Paid",
      "Due date",
      "Statement date",
      "Original name",
    ],
    sorted.map((r) => [
      r.payee,
      r.period,
      r.kind,
      r.path,
      r.sha256,
      csvAmount(r.amount_due_cents),
      csvAmount(r.paid_cents),
      r.due_date,
      r.statement_date,
      r.original_name,
    ]),
  );
}

/** RFC 4180 `insurance/index.csv`, sorted by insurer, policy, kind, path. */
export function buildInsuranceIndexCsv(rows: readonly InsuranceIndexRow[]): string {
  const sorted = [...rows].sort(
    (a, b) =>
      cmp(a.insurer, b.insurer) ||
      cmp(a.policy, b.policy) ||
      cmp(a.kind, b.kind) ||
      cmp(a.path, b.path),
  );
  return csv(
    [
      "Insurer",
      "Policy",
      "Policy number",
      "Term start",
      "Term end",
      "Kind",
      "Path",
      "SHA-256",
      "Pages",
      "Pages not read",
    ],
    sorted.map((r) => [
      r.insurer,
      r.policy,
      r.policy_number,
      r.term_start,
      r.term_end,
      r.kind,
      r.path,
      r.sha256,
      r.page_count === null ? "" : String(r.page_count),
      String(r.pages_unread),
    ]),
  );
}
