/**
 * Brokerage CSV mapping card: column selects, the action vocabulary, date and number style, and a
 * preview of the first five parsed rows plus the count of rows not imported. Controlled and pure:
 * the parent owns the mapping, saves it and applies it. No SQL, no invoke.
 */
import { useMemo } from "react";
import {
  Button,
  Card,
  Checkbox,
  Field,
  Select,
  DataTable,
  type DataTableColumn,
} from "../../components";
import {
  INVESTMENT_CSV_ACTIONS,
  INVESTMENT_CSV_COLUMN_FIELDS,
  INVESTMENT_CSV_DATE_FORMATS,
  normalizeActionWord,
  parseInvestmentRows,
  type InvestmentCsvAction,
  type InvestmentCsvColumns,
  type InvestmentCsvDateFormat,
  type InvestmentCsvMapping,
  type InvestmentCsvNumberStyle,
  type StagedInvestmentLine,
} from "../../core";

const FIELD_LABELS: Record<keyof InvestmentCsvColumns, string> = {
  date: "Date column",
  action: "Action column",
  symbol: "Symbol column",
  description: "Description column",
  quantity: "Quantity column",
  price: "Price column",
  amount: "Amount column",
  fees: "Fees column",
  cusip: "CUSIP column",
  transaction_id: "Transaction id column",
};

export interface ImportCsvMappingCardProps {
  /** The header row. */
  header: string[];
  /** The data rows (header excluded). */
  rows: string[][];
  mapping: InvestmentCsvMapping;
  onChange: (mapping: InvestmentCsvMapping) => void;
  /** Save the mapping for this header layout. */
  onSave: () => void;
}

function notImportedRowCount(locations: string[]): number {
  const rows = new Set<string>();
  for (const l of locations) rows.add(l.split(",")[0]);
  return rows.size;
}

export function ImportCsvMappingCard({
  header,
  rows,
  mapping,
  onChange,
  onSave,
}: ImportCsvMappingCardProps) {
  const parsed = useMemo(() => {
    try {
      return parseInvestmentRows(header, rows, mapping);
    } catch {
      return null;
    }
  }, [header, rows, mapping]);

  const actionWords = useMemo(() => {
    const col = mapping.columns.action;
    if (col === null) return [];
    const words = new Set<string>();
    for (const row of rows) {
      const w = normalizeActionWord(row[col] ?? "");
      if (w !== "") words.add(w);
    }
    return [...words];
  }, [rows, mapping.columns.action]);

  const setColumn = (field: keyof InvestmentCsvColumns, value: string): void =>
    onChange({
      ...mapping,
      columns: { ...mapping.columns, [field]: value === "" ? null : Number(value) },
    });
  const setAction = (word: string, value: string): void => {
    const actions = { ...mapping.actions };
    if (value === "") delete actions[word];
    else actions[word] = value as InvestmentCsvAction;
    onChange({ ...mapping, actions });
  };

  const previewColumns: Array<DataTableColumn<StagedInvestmentLine>> = [
    { id: "date", header: "Date", cell: (l) => l.date },
    { id: "kind", header: "Kind", cell: (l) => l.kind },
    {
      id: "security",
      header: "Security",
      cell: (l) => l.security?.symbol ?? l.security?.name ?? "",
    },
    { id: "quantity", header: "Quantity (scaled)", cell: (l) => l.quantity, align: "end" },
    { id: "amount", header: "Amount (cents)", cell: (l) => String(l.amount_cents), align: "end" },
  ];
  const preview = parsed?.lines.slice(0, 5) ?? [];
  const skipped = parsed === null ? 0 : notImportedRowCount(parsed.unparsed.map((u) => u.location));

  return (
    <Card className="investments-import-csv">
      <h3>Column mapping</h3>
      <div className="investments-import-csv__columns">
        {INVESTMENT_CSV_COLUMN_FIELDS.map((field) => (
          <Field key={field} label={FIELD_LABELS[field]}>
            {(props) => (
              <Select
                {...props}
                value={mapping.columns[field] === null ? "" : String(mapping.columns[field])}
                onChange={(e) => setColumn(field, e.target.value)}
              >
                <option value="">(none)</option>
                {header.map((name, i) => (
                  <option key={i} value={String(i)}>
                    {name.trim() || `Column ${i + 1}`}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        ))}
        <Field label="Date format">
          {(props) => (
            <Select
              {...props}
              value={mapping.date_format}
              onChange={(e) =>
                onChange({ ...mapping, date_format: e.target.value as InvestmentCsvDateFormat })
              }
            >
              {INVESTMENT_CSV_DATE_FORMATS.map((f) => (
                <option key={f} value={f}>
                  {f}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field label="Number style">
          {(props) => (
            <Select
              {...props}
              value={mapping.number_style}
              onChange={(e) =>
                onChange({ ...mapping, number_style: e.target.value as InvestmentCsvNumberStyle })
              }
            >
              <option value="us">1,234.56</option>
              <option value="eu">1.234,56</option>
            </Select>
          )}
        </Field>
        <Checkbox
          label="Amount excludes fees"
          checked={mapping.amountExcludesFees === true}
          onChange={(e) => onChange({ ...mapping, amountExcludesFees: e.target.checked })}
        />
      </div>

      {actionWords.length > 0 && (
        <div className="investments-import-csv__actions" role="group" aria-label="Action words">
          {actionWords.map((word) => (
            <Field key={word} label={`Action: ${word}`}>
              {(props) => (
                <Select
                  {...props}
                  value={mapping.actions[word] ?? ""}
                  onChange={(e) => setAction(word, e.target.value)}
                >
                  <option value="">(not mapped)</option>
                  {INVESTMENT_CSV_ACTIONS.map((a) => (
                    <option key={a} value={a}>
                      {a}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          ))}
        </div>
      )}

      <DataTable
        aria-label="Parsed preview"
        columns={previewColumns}
        rows={preview}
        getRowId={(l) => l.line_key}
        emptyState="No row parses with this mapping yet."
      />
      <p role="status">{skipped} rows not imported</p>
      <Button onClick={onSave}>Save mapping</Button>
    </Card>
  );
}
