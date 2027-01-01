import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ArrowDown, ArrowUp, ChevronsUpDown } from "lucide-react";
import { cx } from "./cx";
import { sortRows, type SortDirection } from "./sort-rows";

export type ColumnWidth = "xs" | "sm" | "md" | "lg" | "fill";

export interface DataTableColumn<Row> {
  id: string;
  header: ReactNode;
  cell: (row: Row) => ReactNode;
  align?: "start" | "end" | "center";
  width?: ColumnWidth;
  /** Makes the column sortable (opt-in). `null` values always sort last. */
  sortValue?: (row: Row) => string | number | null;
}

export interface DataTableSort {
  columnId: string;
  direction: SortDirection;
}

export interface DataTableProps<Row> {
  "aria-label": string;
  columns: Array<DataTableColumn<Row>>;
  rows: Row[];
  getRowId: (row: Row) => string;
  zebra?: boolean;
  /** Controlled selection; omit for internal state. */
  selectedId?: string | null;
  onSelect?: (id: string, row: Row) => void;
  emptyState?: ReactNode;
  className?: string;
  /**
   * Controlled sort (`null` = unsorted). Omit for uncontrolled sorting, which is active
   * whenever a column has `sortValue`. Header clicks cycle asc, desc, off.
   */
  sort?: DataTableSort | null;
  onSortChange?: (sort: DataTableSort | null) => void;
  /**
   * The rows already come in the order of `sort`: the table shows the sort state but does not
   * sort them again (a caller that sorts in its own query passes this).
   */
  presorted?: boolean;
  /**
   * Optional checkbox column. Pass `checkedIds` and `onCheckedChange` together; checking never
   * changes the row selection. The header box checks or clears every shown row, and Shift+click
   * checks or clears the range from the last clicked row.
   */
  checkedIds?: ReadonlySet<string>;
  onCheckedChange?: (ids: Set<string>) => void;
  /** Accessible name of a row's checkbox. */
  checkLabel?: (row: Row) => string;
  /**
   * Optional: double-click on a row, or Enter on a focused row, opens it. Clicks on a checkbox,
   * button or link never do. Without it Enter only selects, as before.
   */
  onOpen?: (id: string, row: Row) => void;
}

export function DataTable<Row>({
  columns,
  rows: allRows,
  getRowId,
  zebra = false,
  selectedId,
  onSelect,
  emptyState,
  className,
  sort,
  onSortChange,
  presorted = false,
  checkedIds,
  onCheckedChange,
  checkLabel,
  onOpen,
  "aria-label": ariaLabel,
}: DataTableProps<Row>) {
  const [internalSort, setInternalSort] = useState<DataTableSort | null>(null);
  const activeSort = sort !== undefined ? sort : internalSort;
  const sortColumn = activeSort ? columns.find((c) => c.id === activeSort.columnId) : undefined;
  const sortValue = sortColumn?.sortValue;
  const sortedRows = useMemo(
    () =>
      !presorted && sortValue && activeSort
        ? sortRows(allRows, sortValue, activeSort.direction)
        : allRows,
    [allRows, sortValue, activeSort, presorted],
  );
  const rows = sortedRows;

  function cycleSort(columnId: string) {
    let next: DataTableSort | null;
    if (activeSort?.columnId !== columnId) next = { columnId, direction: "asc" };
    else if (activeSort.direction === "asc") next = { columnId, direction: "desc" };
    else next = null;
    if (sort === undefined) setInternalSort(next);
    onSortChange?.(next);
  }

  const [internalSelected, setInternalSelected] = useState<string | null>(null);
  const selected = selectedId !== undefined ? selectedId : internalSelected;

  function select(id: string, row: Row) {
    if (selectedId === undefined) setInternalSelected(id);
    onSelect?.(id, row);
  }

  function onRowKeyDown(event: KeyboardEvent<HTMLTableRowElement>, index: number) {
    if (event.target !== event.currentTarget) return;
    let next: number;
    if (event.key === "ArrowDown") next = Math.min(rows.length - 1, index + 1);
    else if (event.key === "ArrowUp") next = Math.max(0, index - 1);
    else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      select(getRowId(rows[index]), rows[index]);
      if (event.key === "Enter") onOpen?.(getRowId(rows[index]), rows[index]);
      return;
    } else return;
    event.preventDefault();
    const row = rows[next];
    select(getRowId(row), row);
    const tbody = event.currentTarget.parentElement;
    (tbody?.children[next] as HTMLElement | undefined)?.focus();
  }

  const checkable = checkedIds !== undefined && onCheckedChange !== undefined;
  // The row id, not its position: a sort or filter moves rows.
  const lastChecked = useRef<string | null>(null);
  const allBox = useRef<HTMLInputElement>(null);
  const shownChecked = checkable ? rows.filter((r) => checkedIds.has(getRowId(r))).length : 0;
  const allChecked = rows.length > 0 && shownChecked === rows.length;
  const someChecked = shownChecked > 0 && !allChecked;
  useEffect(() => {
    if (allBox.current) allBox.current.indeterminate = someChecked;
  }, [someChecked]);

  function toggleAll() {
    if (!checkable) return;
    const next = new Set(checkedIds);
    for (const r of rows) {
      if (allChecked) next.delete(getRowId(r));
      else next.add(getRowId(r));
    }
    lastChecked.current = null;
    onCheckedChange(next);
  }

  function toggleRow(index: number, on: boolean, range: boolean) {
    if (!checkable) return;
    const next = new Set(checkedIds);
    const anchor = range ? rows.findIndex((r) => getRowId(r) === lastChecked.current) : -1;
    const from = anchor === -1 ? index : anchor;
    const [lo, hi] = from <= index ? [from, index] : [index, from];
    for (let i = lo; i <= hi; i += 1) {
      if (on) next.add(getRowId(rows[i]));
      else next.delete(getRowId(rows[i]));
    }
    lastChecked.current = getRowId(rows[index]);
    onCheckedChange(next);
  }

  const tabbableIndex = Math.max(
    0,
    rows.findIndex((row) => getRowId(row) === selected),
  );

  return (
    <div className={cx("ui-table-wrap", className)}>
      <table
        className={cx("ui-table", zebra && "ui-table--zebra")}
        aria-label={ariaLabel}
        aria-rowcount={rows.length + 1}
      >
        <colgroup>
          {checkable && <col className="ui-col--check" />}
          {columns.map((col) => (
            <col key={col.id} className={`ui-col--${col.width ?? "fill"}`} />
          ))}
        </colgroup>
        <thead>
          <tr>
            {checkable && (
              <th scope="col" className="ui-table__check">
                <input
                  ref={allBox}
                  type="checkbox"
                  aria-label={`Select all rows in ${ariaLabel}`}
                  checked={allChecked}
                  disabled={rows.length === 0}
                  onChange={toggleAll}
                />
              </th>
            )}
            {columns.map((col) => {
              const sortable = col.sortValue !== undefined;
              const direction = activeSort?.columnId === col.id ? activeSort.direction : null;
              return (
                <th
                  key={col.id}
                  scope="col"
                  aria-sort={
                    sortable
                      ? direction === "asc"
                        ? "ascending"
                        : direction === "desc"
                          ? "descending"
                          : "none"
                      : undefined
                  }
                  className={cx(
                    `ui-col--${col.width ?? "fill"}`,
                    `ui-align--${col.align ?? "start"}`,
                  )}
                >
                  {sortable ? (
                    <button
                      type="button"
                      className={cx("ui-table__sort", direction && "ui-table__sort--active")}
                      onClick={() => cycleSort(col.id)}
                    >
                      <span>{col.header}</span>
                      <span className="ui-table__sort-icon" aria-hidden="true">
                        {direction === "asc" ? (
                          <ArrowUp size={14} />
                        ) : direction === "desc" ? (
                          <ArrowDown size={14} />
                        ) : (
                          <ChevronsUpDown size={14} />
                        )}
                      </span>
                    </button>
                  ) : (
                    col.header
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => {
            const id = getRowId(row);
            const isSelected = id === selected;
            return (
              <tr
                key={id}
                aria-rowindex={index + 2}
                aria-selected={isSelected}
                tabIndex={index === tabbableIndex ? 0 : -1}
                className={cx("ui-table__row", isSelected && "ui-table__row--selected")}
                onClick={(event) => {
                  // Clicks on interactive cell controls (also Enter/Space on them) don't change selection.
                  if ((event.target as HTMLElement).closest("button, a, input, select, textarea"))
                    return;
                  select(id, row);
                }}
                onDoubleClick={
                  onOpen === undefined
                    ? undefined
                    : (event) => {
                        if (
                          (event.target as HTMLElement).closest(
                            "button, a, input, select, textarea",
                          )
                        )
                          return;
                        onOpen(id, row);
                      }
                }
                onKeyDown={(event) => onRowKeyDown(event, index)}
              >
                {checkable && (
                  <td className="ui-table__check">
                    <input
                      type="checkbox"
                      aria-label={checkLabel ? checkLabel(row) : "Select row"}
                      checked={checkedIds.has(id)}
                      onChange={() => {}}
                      onClick={(event) =>
                        toggleRow(index, event.currentTarget.checked, event.shiftKey)
                      }
                    />
                  </td>
                )}
                {columns.map((col) => (
                  <td key={col.id} className={`ui-align--${col.align ?? "start"}`}>
                    {col.cell(row)}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
      {rows.length === 0 && emptyState ? <div className="ui-table__empty">{emptyState}</div> : null}
    </div>
  );
}
