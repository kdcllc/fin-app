/**
 * Per-page summary of a vision-read PDF: lines and unread items per page and the bank/card
 * label the model gave the page's chunk. Pure presentation; every value renders as plain text.
 */
import type { PdfPageSummaryRow, StatementKind } from "../../../core";
import { DataTable, type DataTableColumn } from "../../../components";

export interface PdfPageSummaryProps {
  rows: PdfPageSummaryRow[];
  /** The kind the statement was assembled as; a differing page label is shown as a hint. */
  kind: StatementKind;
}

function labelText(row: PdfPageSummaryRow, kind: StatementKind): string {
  return row.kind_mismatch ? `labelled ${row.kind_label}, read as ${kind}` : row.kind_label;
}

export function PdfPageSummary({ rows, kind }: PdfPageSummaryProps) {
  const columns: Array<DataTableColumn<PdfPageSummaryRow>> = [
    { id: "page", header: "Page", cell: (r) => r.page, align: "end", width: "xs" },
    { id: "lines", header: "Lines", cell: (r) => r.lines, align: "end", width: "xs" },
    { id: "unread", header: "Not read", cell: (r) => r.unread, align: "end", width: "sm" },
    {
      id: "label",
      header: "Label",
      cell: (r) => (
        <span className="statements-pdf-pages__label">
          <span className={r.kind_mismatch ? "statements-pdf-pages__mismatch" : undefined}>
            {labelText(r, kind)}
          </span>
          {r.lines === 0 && r.unread === 0 && (
            <span className="statements-pdf-pages__empty">nothing read</span>
          )}
        </span>
      ),
    },
  ];

  return (
    <div className="statements-pdf-pages">
      <h3 className="statements-pdf-pages__title">Lines per page</h3>
      <DataTable
        aria-label="Lines per page"
        className="statements-pdf-pages__table"
        columns={columns}
        rows={rows}
        getRowId={(r) => String(r.page)}
      />
    </div>
  );
}
