/** Month grid of one account: a row per year (newest first) with 12 month cells. */
import { Check, Plus } from "lucide-react";
import type { StatementYearRow } from "../../core";
import { MONTH_NAMES, currentMonth } from "./use-statement-library";

export interface StatementMonthGridProps {
  grid: StatementYearRow[];
  selectedMonth: string | null;
  onSelectStored: (month: string) => void;
  onUploadMonth: (month: string) => void;
  /** Disables the cells while a write runs. */
  busy?: boolean;
}

export function StatementMonthGrid({
  grid,
  selectedMonth,
  onSelectStored,
  onUploadMonth,
  busy = false,
}: StatementMonthGridProps) {
  const now = currentMonth();
  return (
    <div className="statement-grid">
      {grid.map((row) => (
        <div
          key={row.year}
          role="group"
          aria-label={`Statements ${row.year}`}
          className="statement-grid__year"
        >
          <h3 className="statement-grid__year-label">{row.year}</h3>
          <div className="statement-grid__cells">
            {row.months.map((cell, i) => {
              const name = `${MONTH_NAMES[i]} ${row.year}`;
              const short = MONTH_NAMES[i].slice(0, 3);
              if (cell.files.length > 0) {
                const source = cell.files[0].source === "import" ? "Imported" : "Uploaded";
                return (
                  <button
                    key={cell.month}
                    type="button"
                    className="statement-cell statement-cell--stored"
                    aria-label={`${name}: stored statement`}
                    aria-pressed={selectedMonth === cell.month}
                    onClick={() => onSelectStored(cell.month)}
                  >
                    <span className="statement-cell__month">{short}</span>
                    <span className="statement-cell__state">
                      <Check size={14} aria-hidden="true" />
                      <span className="statement-cell__badge">
                        {source}
                        {cell.files.length > 1 ? ` ×${cell.files.length}` : ""}
                      </span>
                    </span>
                  </button>
                );
              }
              if (cell.month > now) {
                return (
                  <div
                    key={cell.month}
                    className="statement-cell statement-cell--future"
                    role="img"
                    aria-label={`${name}: future month`}
                  >
                    <span className="statement-cell__month">{short}</span>
                  </div>
                );
              }
              return (
                <button
                  key={cell.month}
                  type="button"
                  className="statement-cell statement-cell--gap"
                  aria-label={`${name}: no statement`}
                  disabled={busy}
                  onClick={() => onUploadMonth(cell.month)}
                >
                  <span className="statement-cell__month">{short}</span>
                  <span className="statement-cell__state">
                    <Plus size={14} aria-hidden="true" />
                    <span className="statement-cell__badge">Upload</span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}
