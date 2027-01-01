/** Turns the cells of a workbook into review rows and unparsed cells (no I/O, no SQL). */
import {
  normalizePayeeLabel,
  parsePaymentCells,
  type ImportReviewRow,
  type ParsedPaymentCellRecord,
} from "../../core";
import type { RawWorkbookPayload } from "../../xlsx-reader";
import type { UnparsedReviewCell } from "./model";

export const MISSING_PAYEE_ERROR =
  "Missing payee label for non-empty payment cell. Skip or fix in source workbook.";

/** One parsed payment as a review row; `idSuffix` marks rows added by a fixed cell. */
export function reviewRowOf(
  record: ParsedPaymentCellRecord,
  normalized: ReturnType<typeof normalizePayeeLabel>,
  idSuffix = "",
): ImportReviewRow {
  return {
    id: `${record.sheet}:${record.row}:${record.col}:${record.occurrence_index}${idSuffix}`,
    payee_name: normalized.payee,
    account_name:
      normalized.account_hint.payment_method ??
      (normalized.account_hint.last4 ? `Account ${normalized.account_hint.last4}` : "Checking"),
    account_kind: "checking",
    category_name: normalized.category_suggestion,
    date: record.date,
    amount_cents: record.amount_cents,
    source_sheet: record.sheet,
    source_row: record.row,
    source_col: record.col,
    occurrence_index: record.occurrence_index,
    memo: null,
    dedup: { kind: "new" },
  };
}

/** Every cell below and right of the header becomes a row or an unparsed cell; none is dropped. */
export function parseWorkbookPayload(payload: RawWorkbookPayload): {
  rows: ImportReviewRow[];
  unparsed: UnparsedReviewCell[];
} {
  const rows: ImportReviewRow[] = [];
  const unparsed: UnparsedReviewCell[] = [];
  for (const sheet of payload.sheets) {
    for (const cell of sheet.nonEmptyCells) {
      if (cell.row <= 1 || cell.col <= 1) continue;

      const rowCells = sheet.rows[cell.row - 1] ?? [];
      const rawPayeeLabel = (rowCells[0] ?? "").trim();
      if (rawPayeeLabel.length === 0) {
        unparsed.push({
          id: `${sheet.name}:${cell.row}:${cell.col}:missing-payee`,
          sheet: sheet.name,
          row: cell.row,
          col: cell.col,
          payee_label: "",
          raw_text: cell.value,
          edited_text: cell.value,
          state: "pending",
          error: MISSING_PAYEE_ERROR,
        });
        continue;
      }

      const normalized = normalizePayeeLabel(rawPayeeLabel);
      const parsed = parsePaymentCells([
        { sheet: sheet.name, row: cell.row, col: cell.col, text: cell.value },
      ]);

      if (parsed.unparsed.length > 0) {
        const bad = parsed.unparsed[0];
        unparsed.push({
          id: `${bad.sheet}:${bad.row}:${bad.col}`,
          sheet: bad.sheet,
          row: bad.row,
          col: bad.col,
          payee_label: rawPayeeLabel,
          raw_text: bad.raw_text,
          edited_text: bad.raw_text,
          state: "pending",
          error: null,
        });
        continue;
      }

      for (const record of parsed.parsed) rows.push(reviewRowOf(record, normalized));
    }
  }
  return { rows, unparsed };
}

/** The warnings of a workbook read, in plain words. */
export function workbookWarningTexts(payload: RawWorkbookPayload): string[] {
  return payload.warnings.map((warning) =>
    warning.kind === "skipped_non_year_sheet"
      ? `Skipped sheet "${warning.sheet_name}": ${warning.reason}.`
      : "Workbook warning detected during read.",
  );
}
