/**
 * Shared types for PDF statement import. Money is integer cents. Pure types and
 * constants only; no SQL and no I/O.
 */
import type { AccountStatement, CsvDateFormat, UnparsedLine } from "./statement-types";

/** One run of text; PDF points, origin top-left of the page, y grows downward. */
export interface PdfTextRun {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  font_size: number;
}

export interface PdfTextPage {
  index: number;
  width: number;
  height: number;
  runs: PdfTextRun[];
}

export interface PdfTextDocument {
  page_count: number;
  pages: PdfTextPage[];
  has_text_layer: boolean;
  /** Lowercase hex SHA-256 of the file bytes, computed in Rust; the import's `content_hash`. */
  sha256: string;
}

export type PdfExtractionMethod = "text" | "layout_ai" | "ocr" | "vision";

export interface PdfLayout {
  columns: {
    date: [number, number];
    description: [number, number];
    amount: [number, number] | null;
    debit: [number, number] | null;
    credit: [number, number] | null;
    balance: [number, number] | null;
  };
  date_format: CsvDateFormat | "MMM D" | "MMM D, YYYY" | "MM/DD";
  year_hint: "period_end" | "period_start";
  sign: "bank" | "card";
  opening_labels: string[];
  closing_labels: string[];
  period_labels: string[];
  skip_patterns: string[];
}

export interface PdfGateCheck {
  id: "balance_equation" | "running_balance" | "coverage" | "period";
  ok: boolean;
  detail: string;
}

export interface PdfGateResult {
  ok: boolean;
  checks: PdfGateCheck[];
}

export type PdfParseOutcome =
  | {
      status: "ok";
      statement: AccountStatement;
      layout: PdfLayout;
      fingerprint: string;
      content_hash: string;
      method: PdfExtractionMethod;
      gate: PdfGateResult;
      classified_runs: number;
      unparsed: UnparsedLine[];
    }
  | {
      status: "gate_failed" | "unknown_layout" | "no_text_layer";
      statement: AccountStatement | null;
      layout: PdfLayout | null;
      fingerprint: string;
      content_hash: string;
      method: PdfExtractionMethod;
      gate: PdfGateResult | null;
      unparsed: UnparsedLine[];
      message: string;
    };

export interface OcrModelStatus {
  installed: boolean;
  dir: string;
  models: { name: string; bytes: number; sha256: string; present: boolean }[];
}

export interface PdfPort {
  extractText(path: string): Promise<PdfTextDocument>;
  renderPage(path: string, pageIndex: number, dpi: number): Promise<Uint8Array>;
  ocrPage(path: string, pageIndex: number, dpi: number): Promise<PdfTextPage>;
  ocrStatus(): Promise<OcrModelStatus>;
}

/** Progress of a long extraction: pages (ocr) or request chunks (vision) completed so far. */
export type PdfProgress = { stage: "ocr" | "vision"; done: number; total: number };

export const PDF_MAX_BYTES = 25 * 1024 * 1024;
export const PDF_MAX_PAGES = 60;
export const PDF_RENDER_DPI = 200;
