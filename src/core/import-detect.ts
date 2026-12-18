/**
 * Import file-kind detection (goal one-import-screen). Decides which importer fits a
 * chosen file — or a set of files picked together — from its extension and a few facts
 * the caller gathers from disk (`ImportFileSniff`). Pure: no I/O, no SQL, no money.
 */

/** The importers the Import page can run. */
export type ImportKind = "statement" | "bills_workbook" | "quickbooks" | "gnucash_book";

/** The stage an embedded importer reports to the Import page's step bar. */
export type ImportStage = "choose" | "check" | "review" | "done";

/** Every extension the Import page's file picker offers (lower case, no dots). */
export const IMPORT_PICKER_EXTENSIONS: readonly string[] = [
  "pdf",
  "ofx",
  "qfx",
  "csv",
  "xlsx",
  "iif",
  "gnucash",
  "sqlite",
  "db",
  "sql",
  "xml",
];

/** Plain-English name of each import kind. */
export const IMPORT_KIND_LABELS: Record<ImportKind, string> = {
  statement: "Bank statement",
  bills_workbook: "Excel bills workbook",
  quickbooks: "QuickBooks export",
  gnucash_book: "GnuCash book",
};

/** What the caller read from one chosen file. */
export interface ImportFileSniff {
  /** File name or full path; only the base name's extension is used. */
  name: string;
  /** The first bytes of the file when it could be read, else null. */
  headBytes: Uint8Array | null;
  /** QuickBooks parser result for csv/xlsx/iif files; null for other kinds or a failed read. */
  quickbooksDetected: "iif" | "account_list" | "journal" | "unrecognized" | null;
}

/** Which importer fits one file. */
export interface ImportDetection {
  /** null means fin-app cannot import this file. */
  kind: ImportKind | null;
  /** Other kinds that are valid for this file (never includes `kind`). */
  alternatives: ImportKind[];
  /** The file format shown to the user, such as "PDF" or "GnuCash book (SQLite)". */
  formatLabel: string;
  /** One plain sentence explaining a null `kind`; null otherwise. */
  reason: string | null;
}

/** Which importer fits a set of files picked together. */
export interface ImportBatchDetection {
  kind: ImportKind | null;
  files: ImportDetection[];
  /** One plain sentence when the set cannot be imported as picked; null otherwise. */
  problem: string | null;
}

const CHOOSE_SUPPORTED =
  "Choose a bank statement (PDF, OFX, QFX, CSV), an Excel workbook, QuickBooks exports or a GnuCash book.";
const MIXED_FILES = "Choose one file at a time. Only QuickBooks exports can be picked together.";
const NO_FILES = "Choose a file to import.";

const GNUCASH_EXTENSIONS: ReadonlySet<string> = new Set(["gnucash", "sqlite", "db", "sql", "xml"]);
const SQLITE_MAGIC = "SQLite format 3\0";

function extensionOf(name: string): string {
  const parts = name.split(/[\\/]/);
  const base = parts[parts.length - 1] ?? "";
  const dot = base.lastIndexOf(".");
  return dot < 0 ? "" : base.slice(dot + 1).toLowerCase();
}

function startsWithText(bytes: Uint8Array, text: string): boolean {
  if (bytes.length < text.length) return false;
  for (let i = 0; i < text.length; i++) {
    if (bytes[i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

function gnucashFormat(headBytes: Uint8Array | null): string {
  if (headBytes === null) return "GnuCash book";
  if (startsWithText(headBytes, SQLITE_MAGIC)) return "GnuCash book (SQLite)";
  const gzip = headBytes.length >= 2 && headBytes[0] === 0x1f && headBytes[1] === 0x8b;
  if (gzip || startsWithText(headBytes, "<?xml")) return "GnuCash book (XML)";
  return "GnuCash book";
}

function isQuickbooksReport(detected: ImportFileSniff["quickbooksDetected"]): boolean {
  return detected === "account_list" || detected === "journal";
}

function supported(
  kind: ImportKind,
  formatLabel: string,
  alternatives: ImportKind[] = [],
): ImportDetection {
  return { kind, alternatives, formatLabel, reason: null };
}

/** Decide which importer fits one file, by lower-cased extension and then content. */
export function detectImportKind(sniff: ImportFileSniff): ImportDetection {
  const ext = extensionOf(sniff.name);
  switch (ext) {
    case "pdf":
    case "ofx":
    case "qfx":
      return supported("statement", ext.toUpperCase());
    case "iif":
      return supported("quickbooks", "IIF");
    case "csv":
      return isQuickbooksReport(sniff.quickbooksDetected)
        ? supported("quickbooks", "CSV", ["statement"])
        : supported("statement", "CSV", ["quickbooks"]);
    case "xlsx":
      return isQuickbooksReport(sniff.quickbooksDetected)
        ? supported("quickbooks", "Excel workbook", ["bills_workbook"])
        : supported("bills_workbook", "Excel workbook", ["quickbooks"]);
  }
  if (GNUCASH_EXTENSIONS.has(ext)) return supported("gnucash_book", gnucashFormat(sniff.headBytes));
  return {
    kind: null,
    alternatives: [],
    formatLabel: ext === "" ? "Unknown" : ext.toUpperCase(),
    reason:
      ext === ""
        ? `fin-app can't import files with no extension. ${CHOOSE_SUPPORTED}`
        : `fin-app can't import .${ext} files. ${CHOOSE_SUPPORTED}`,
  };
}

/**
 * Decide which importer fits a set of files picked together. One file: that file's
 * detection. Several files: QuickBooks when every file is, or could be, a QuickBooks
 * export; any other mix asks the user to choose one file at a time.
 */
export function detectImportBatch(sniffs: ImportFileSniff[]): ImportBatchDetection {
  const files = sniffs.map(detectImportKind);
  if (files.length === 0) return { kind: null, files, problem: NO_FILES };
  if (files.length === 1) return { kind: files[0].kind, files, problem: files[0].reason };
  const allQuickbooks = files.every(
    (f) => f.kind === "quickbooks" || f.alternatives.includes("quickbooks"),
  );
  return allQuickbooks
    ? { kind: "quickbooks", files, problem: null }
    : { kind: null, files, problem: MIXED_FILES };
}
