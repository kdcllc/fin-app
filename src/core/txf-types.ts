/** Types for TXF (tax exchange format) export. Pure types; money is integer cents. */

export type TxfMode = "summary" | "detail";

export interface TxfExportOptions {
  tax_year: number;
  mode: TxfMode;
  generated_on: string;
}

export interface TxfExportResult {
  text: string;
  records: number;
  skipped: { tax_line_code: string; reason: string }[];
  total_cents_by_code: Record<string, number>;
}
