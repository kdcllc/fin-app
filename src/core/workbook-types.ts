/** Raw xlsx workbook shapes returned by the Rust reader (camelCase IPC). */

export interface RawCell {
  row: number;
  col: number;
  kind: "number" | "date" | "string" | "bool" | "error";
  text: string;
  isoDate: string | null;
  formula: string | null;
}

export interface RawSheet {
  name: string;
  cells: RawCell[];
}

export interface RawWorkbook {
  fileSha256: string;
  sheets: RawSheet[];
}
