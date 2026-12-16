/**
 * CSV column mapping card: a five-row preview and the column, date format and amount layout
 * choices. Pure presentation; the page owns the form state and applies the mapping.
 */
import type { CsvDateFormat, CsvTable } from "../../core";
import {
  Button,
  Card,
  Checkbox,
  DataTable,
  Field,
  Select,
  type DataTableColumn,
} from "../../components";
import type { CsvForm, Delimiter } from "./csv-form";

const DATE_FORMATS: CsvDateFormat[] = [
  "YYYY-MM-DD",
  "MM/DD/YYYY",
  "DD/MM/YYYY",
  "M/D/YY",
  "D/M/YY",
];

export interface CsvMappingCardProps {
  table: CsvTable;
  form: CsvForm;
  onEdit: (patch: Partial<CsvForm>) => void;
  onDelimiterChange: (delimiter: Delimiter) => void;
  onApply: () => void;
  /** A mapping is applied: the card folds away. */
  applied?: boolean;
  /** A saved mapping was prefilled but does not fit this file. */
  mismatch?: boolean;
}

export function CsvMappingCard({
  table,
  form,
  onEdit,
  onDelimiterChange,
  onApply,
  applied = false,
  mismatch = false,
}: CsvMappingCardProps) {
  const columnCount = Math.max(0, ...table.rows.map((r) => r.length));
  const columnLabel = (i: number): string =>
    form.hasHeader && (table.rows[0]?.[i] ?? "").trim() !== ""
      ? table.rows[0][i]
      : `Column ${i + 1}`;
  const columnOptions = (optionalLabel?: string) => (
    <>
      <option value="">{optionalLabel ?? "Choose…"}</option>
      {Array.from({ length: columnCount }, (_, i) => (
        <option key={i} value={String(i)}>
          {columnLabel(i)}
        </option>
      ))}
    </>
  );

  const previewColumns: Array<DataTableColumn<string[]>> = Array.from(
    { length: columnCount },
    (_, c) => ({
      id: String(c),
      header: `Column ${c + 1}`,
      cell: (row: string[]) => row[c] ?? "",
    }),
  );
  const previewRows = table.rows.slice(0, 5);

  return (
    <Card className="statements-csv">
      <details className="statements-details statements-csv__fold" open={!applied}>
        <summary>Column mapping</summary>
        <div className="statements-details__body">
          {mismatch && (
            <p className="statements-csv__mismatch">
              The saved column mapping is for a different file layout. Check the columns, then
              choose Apply mapping.
            </p>
          )}
          <DataTable
            aria-label="CSV preview"
            className="statements-preview"
            columns={previewColumns}
            rows={previewRows}
            getRowId={(row) => String(previewRows.indexOf(row))}
          />
          <div className="statements-mapping">
            <Field label="Delimiter">
              {(props) => (
                <Select
                  {...props}
                  value={form.delimiter}
                  onChange={(e) => onDelimiterChange(e.target.value as Delimiter)}
                >
                  <option value=",">Comma</option>
                  <option value=";">Semicolon</option>
                  <option value={"\t"}>Tab</option>
                </Select>
              )}
            </Field>
            <Checkbox
              label="First row is a header"
              checked={form.hasHeader}
              onChange={(e) => onEdit({ hasHeader: e.target.checked })}
            />
            <Field label="Date column">
              {(props) => (
                <Select
                  {...props}
                  value={form.dateColumn}
                  onChange={(e) => onEdit({ dateColumn: e.target.value })}
                >
                  {columnOptions()}
                </Select>
              )}
            </Field>
            <Field label="Date format">
              {(props) => (
                <Select
                  {...props}
                  value={form.dateFormat}
                  onChange={(e) => onEdit({ dateFormat: e.target.value })}
                >
                  <option value="">Choose…</option>
                  {DATE_FORMATS.map((f) => (
                    <option key={f} value={f}>
                      {f}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <Field label="Description column">
              {(props) => (
                <Select
                  {...props}
                  value={form.descriptionColumn}
                  onChange={(e) => onEdit({ descriptionColumn: e.target.value })}
                >
                  {columnOptions()}
                </Select>
              )}
            </Field>
            <Field label="Memo column">
              {(props) => (
                <Select
                  {...props}
                  value={form.memoColumn}
                  onChange={(e) => onEdit({ memoColumn: e.target.value })}
                >
                  {columnOptions("(none)")}
                </Select>
              )}
            </Field>
            <Field label="Check number column">
              {(props) => (
                <Select
                  {...props}
                  value={form.checkColumn}
                  onChange={(e) => onEdit({ checkColumn: e.target.value })}
                >
                  {columnOptions("(none)")}
                </Select>
              )}
            </Field>
            <div role="radiogroup" aria-label="Amount layout" className="statements-radio-group">
              <label className="statements-radio">
                <input
                  type="radio"
                  name="statements-amount-mode"
                  checked={form.amountMode === "signed"}
                  onChange={() => onEdit({ amountMode: "signed" })}
                />
                One signed amount column
              </label>
              <label className="statements-radio">
                <input
                  type="radio"
                  name="statements-amount-mode"
                  checked={form.amountMode === "debit_credit"}
                  onChange={() => onEdit({ amountMode: "debit_credit" })}
                />
                Separate debit and credit columns
              </label>
            </div>
            {form.amountMode === "signed" ? (
              <Field label="Amount column">
                {(props) => (
                  <Select
                    {...props}
                    value={form.signedColumn}
                    onChange={(e) => onEdit({ signedColumn: e.target.value })}
                  >
                    {columnOptions()}
                  </Select>
                )}
              </Field>
            ) : (
              <>
                <Field label="Debit column">
                  {(props) => (
                    <Select
                      {...props}
                      value={form.debitColumn}
                      onChange={(e) => onEdit({ debitColumn: e.target.value })}
                    >
                      {columnOptions()}
                    </Select>
                  )}
                </Field>
                <Field label="Credit column">
                  {(props) => (
                    <Select
                      {...props}
                      value={form.creditColumn}
                      onChange={(e) => onEdit({ creditColumn: e.target.value })}
                    >
                      {columnOptions()}
                    </Select>
                  )}
                </Field>
              </>
            )}
            <Checkbox
              label="Invert sign"
              checked={form.invertSign}
              onChange={(e) => onEdit({ invertSign: e.target.checked })}
            />
            <Button onClick={onApply}>Apply mapping</Button>
          </div>
        </div>
      </details>
    </Card>
  );
}
