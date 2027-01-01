/** CSV text helpers shared by every report writer (escape and BOM are defined only here). */

/** Byte-order mark that lets spreadsheet apps read a UTF-8 CSV correctly. */
export const UTF8_BOM = "\uFEFF";

/** Quote a field that holds a comma, quote or newline; double any quote inside it. */
export function escapeCsvField(value: string): string {
  return /[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}
