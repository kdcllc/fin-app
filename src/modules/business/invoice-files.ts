import { invoke } from "@tauri-apps/api/core";
import type {
  ArchivedInvoiceFile,
  ExistingInvoiceDocument,
  InvoiceFileFormat,
  InvoiceRenderSpec,
  StatementRenderSpec,
  TrackerWorkbook,
} from "../../core";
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

/** Read a PNG logo file and return it as base64. */
export async function readLogoPng(path: string): Promise<string> {
  return invoke<string>("read_logo_png", { path });
}

/** Read an invoice-tracker xlsx workbook into typed cells. */
export async function readTrackerWorkbook(path: string): Promise<TrackerWorkbook> {
  return readWorkbook(path);
}
