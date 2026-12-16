import { invoke } from "@tauri-apps/api/core";

/** `data` (default) shows label, amount and count; `section` and `note` show the label only. */
export type ReportPdfRowKind = "data" | "section" | "note";

export interface ReportPdfTableRow {
  label: string;
  totalCents: number;
  /** Omit or null to leave the count column empty for the row. */
  count?: number | null;
  kind?: ReportPdfRowKind;
}

export interface ReportPdfSpec {
  title: string;
  periodLabel: string;
  /** Three headers (label, amount, count) or two (the count column stays blank). */
  columnHeaders: string[];
  tableRows: ReportPdfTableRow[];
  chartPngBytes?: number[] | null;
}

export type ExportReportPdfError =
  | { kind: "write_failed"; path: string; message: string }
  | { kind: "invalid_chart_image"; message: string };

/** Invoke Rust PDF export for the current report table and optional chart image. */
export async function exportReportPdf(path: string, spec: ReportPdfSpec): Promise<void> {
  return invoke<void>("export_report_pdf", { path, spec });
}
