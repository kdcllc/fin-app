import { invoke } from "@tauri-apps/api/core";
import {
  DocumentDeleteError,
  type ArchivedInvoiceFile,
  type DocumentFileIo,
  ExistingInvoiceDocument,
  InvoiceFileFormat,
  InvoiceRenderSpec,
  StatementRenderSpec,
  TrackerWorkbook,
} from "../../core";
import { loadSettings } from "../../settings";
import { readWorkbook } from "../../workbook-reader";

export interface ArchiveInvoiceDocumentsInput {
  spec: InvoiceRenderSpec;
  formats: InvoiceFileFormat[];
  customerLabel: string;
  year: number;
  existing: ExistingInvoiceDocument[];
}

export type ArchiveEstimateDocumentsInput = ArchiveInvoiceDocumentsInput;

export interface ArchiveStatementPdfInput {
  spec: StatementRenderSpec;
  customerLabel: string;
  year: number;
}

export interface AttachInvoiceFileInput {
  sourcePath: string;
  invoiceNumber: string;
  customerLabel: string;
  year: number;
}

/** Render the invoice to the requested formats and archive them next to the book. */
export async function archiveInvoiceDocuments(
  input: ArchiveInvoiceDocumentsInput,
): Promise<ArchivedInvoiceFile[]> {
  const { spec, formats, customerLabel, year, existing } = input;
  return invoke<ArchivedInvoiceFile[]>("archive_invoice_documents", {
    spec,
    formats,
    customerLabel,
    year,
    existing,
  });
}

/** Render the estimate to the requested formats and archive them next to the book. */
export async function archiveEstimateDocuments(
  input: ArchiveEstimateDocumentsInput,
): Promise<ArchivedInvoiceFile[]> {
  const { spec, formats, customerLabel, year, existing } = input;
  return invoke<ArchivedInvoiceFile[]>("archive_estimate_documents", {
    spec,
    formats,
    customerLabel,
    year,
    existing,
  });
}

/** Render a customer statement PDF and archive it next to the book. */
export async function archiveStatementPdf(
  input: ArchiveStatementPdfInput,
): Promise<ArchivedInvoiceFile> {
  const { spec, customerLabel, year } = input;
  return invoke<ArchivedInvoiceFile>("archive_statement_pdf", { spec, customerLabel, year });
}

/** Copy a user-chosen file into the invoice archive as an attachment. */
export async function attachInvoiceFile(
  input: AttachInvoiceFileInput,
): Promise<ArchivedInvoiceFile> {
  const { sourcePath, invoiceNumber, customerLabel, year } = input;
  return invoke<ArchivedInvoiceFile>("attach_invoice_file", {
    sourcePath,
    invoiceNumber,
    customerLabel,
    year,
  });
}

export type DeleteInvoiceFileStatus = "deleted" | "missing" | "error";

export interface DeleteInvoiceFileResult {
  path: string;
  status: DeleteInvoiceFileStatus;
  message: string | null;
}

/** Delete archived invoice files (confined to `<book dir>/invoices/`; files only). */
export async function deleteInvoiceFiles(paths: string[]): Promise<DeleteInvoiceFileResult[]> {
  return invoke<DeleteInvoiceFileResult[]>("delete_invoice_files", { paths });
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "");
}

/**
 * True when `path` lies inside `<book folder>/invoices/`, the folder the backend archives into
 * (the folder of the open book file, as in `resolve_book_dir`). Separators are compared
 * normalized; a Windows-style path is compared without case.
 */
export function pathInBookArchive(path: string, bookPath: string | null): boolean {
  if (!bookPath) return false;
  const book = normalizePath(bookPath);
  const slash = book.lastIndexOf("/");
  if (slash < 0) return false;
  const archive = `${book.slice(0, slash)}/invoices/`;
  const file = normalizePath(path);
  const windows = /^[a-z]:\//i.test(book) || bookPath.includes("\\");
  return windows ? file.toLowerCase().startsWith(archive.toLowerCase()) : file.startsWith(archive);
}

/** The file operations of a document delete: the backend removes the file; the book folder says where the archive is. */
export async function documentFileIo(): Promise<DocumentFileIo> {
  const bookPath = (await loadSettings()).bookPath;
  return {
    async removeFile(path) {
      const [result] = await deleteInvoiceFiles([path]);
      if (!result || result.status === "error") {
        throw new Error(result?.message ?? "The file could not be deleted.");
      }
      return result.status === "deleted" ? "deleted" : "missing";
    },
    inBookArchive: (path) => pathInBookArchive(path, bookPath),
  };
}

/** The sentence for a failed document delete. */
export function documentDeleteErrorText(e: unknown): string {
  if (e instanceof DocumentDeleteError && e.code === "elsewhere") {
    return "This file was saved from another computer. Open the book there to delete it.";
  }
  return e instanceof Error ? e.message : String(e);
}

/** Read a PNG logo file and return it as base64. */
export async function readLogoPng(path: string): Promise<string> {
  return invoke<string>("read_logo_png", { path });
}

/** Read an invoice-tracker xlsx workbook into typed cells. */
export async function readTrackerWorkbook(path: string): Promise<TrackerWorkbook> {
  return readWorkbook(path);
}

/** The notice after a document delete; says when the file was kept for another record. */
export function documentDeletedNotice(
  doc: { kind: string; version: number },
  result: { sharedFileKept: boolean },
): string {
  const base = `${doc.kind.toUpperCase()} v${doc.version} deleted.`;
  return result.sharedFileKept ? `${base} The file was kept because another record uses it.` : base;
}

/** The one text for an unreadable business logo on the invoice, estimate and statement paths. */
export const INVALID_LOGO_MESSAGE =
  "The business logo is not a valid PNG image. Choose it again in the business settings.";
