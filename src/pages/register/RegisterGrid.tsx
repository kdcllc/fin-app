/** The Register ledger grid: banded, keyboard-navigable rows with an R (reconcile state) cell. */
import { Fragment, useEffect, useMemo, useRef, type KeyboardEvent, type ReactNode } from "react";
import { ArrowDown, ArrowUp, ChevronsUpDown, Lock } from "lucide-react";
import { naturalBalance, type AccountType, type Payee, type RegisterRow } from "../../core";
import { Button, Money, type SortDirection } from "../../components";
import { sortRows } from "../../components/sort-rows";
import { amountColumns, formatScaledNumber, holdingRowPrice } from "./helpers";

/** This account's side is not reconciled, but another account's split is: the row is locked. */
function reconciledElsewhere(row: RegisterRow): boolean {
  return (
    row.reconcile_state !== "y" && row.transaction.splits.some((s) => s.reconcile_state === "y")
  );
}

function elsewhereText(row: RegisterRow): string {
  const where = row.counterpart.startsWith("—") ? "another account" : row.counterpart;
  return `Reconciled in ${where}: this transaction cannot be deleted here`;
}

export interface RegisterGridProps {
  rows: RegisterRow[];
  accountType: AccountType;
  accountSubtype: string | null;
  /** Shows the Check # column after Date (bank and savings registers). */
  showCheck?: boolean;
  /** Check # sort: ascending, descending, or `null` for date order. */
  checkSort?: SortDirection | null;
  onCheckSortChange?: (next: SortDirection | null) => void;
  payeesById: Map<number, Payee>;
  selectedId: number | null;
  today: string;
  /** Disables every R button (a toggle is in flight). */
  toggleBusy: boolean;
  onSelect: (transactionId: number) => void;
  onEdit: (row: RegisterRow) => void;
  onToggleR: (row: RegisterRow) => void;
  /** Transaction being edited inline; its row is replaced by `editNode`. */
  editingId: number | null;
  editNode: ReactNode;
  /** The blank entry row, always rendered last. */
  entryNode: ReactNode;
  /**
   * Select mode: a checkbox in the Date cell of every row (the columns stay as they are, so the
   * entry row lines up). Shift+click checks a range; the header box checks all shown rows.
   */
  checkedIds?: ReadonlySet<number>;
  onCheckedChange?: (ids: Set<number>) => void;
  /** A holding account's scales: adds the Shares, Price and Share balance columns. */
  holding?: { quantityScale: number; priceScale: number } | null;
}

export function RegisterGrid({
  rows: dateRows,
  accountType,
  accountSubtype,
  showCheck = false,
  checkSort = null,
  onCheckSortChange,
  payeesById,
  selectedId,
  today,
  toggleBusy,
  onSelect,
  onEdit,
  onToggleR,
  editingId,
  editNode,
  entryNode,
  checkedIds,
  onCheckedChange,
  holding = null,
}: RegisterGridProps) {
  const bodyRef = useRef<HTMLTableSectionElement>(null);
  const columns = amountColumns(accountType, accountSubtype);
  const sorted = showCheck && checkSort !== null;
  // Sorted by check number the rows keep their own date-order balance; only their order changes.
  const rows = useMemo(
    () => (sorted ? sortRows(dateRows, (row) => row.check_number, checkSort) : dateRows),
    [dateRows, sorted, checkSort],
  );
  // The future divider only means something in date order.
  const firstFutureIndex = sorted ? -1 : rows.findIndex((row) => row.date > today);
  const selectedIndex = rows.findIndex((row) => row.transaction_id === selectedId);
  const tabbableIndex = Math.max(0, selectedIndex);

  const selecting = checkedIds !== undefined && onCheckedChange !== undefined;
  // The transaction id, not its position: a sort or date change moves rows.
  const lastChecked = useRef<number | null>(null);
  const allBox = useRef<HTMLInputElement>(null);
  const shownChecked = selecting ? rows.filter((r) => checkedIds.has(r.transaction_id)).length : 0;
  const allChecked = rows.length > 0 && shownChecked === rows.length;
  const someChecked = shownChecked > 0 && !allChecked;
  useEffect(() => {
    if (allBox.current) allBox.current.indeterminate = someChecked;
  }, [someChecked]);

  function toggleAll() {
    if (!selecting) return;
    const next = new Set(checkedIds);
    for (const r of rows) {
      if (allChecked) next.delete(r.transaction_id);
      else next.add(r.transaction_id);
    }
    lastChecked.current = null;
    onCheckedChange(next);
  }

  function toggleRow(index: number, on: boolean, range: boolean) {
    if (!selecting) return;
    const next = new Set(checkedIds);
    const anchor = range ? rows.findIndex((r) => r.transaction_id === lastChecked.current) : -1;
    const from = anchor === -1 ? index : anchor;
    const [lo, hi] = from <= index ? [from, index] : [index, from];
    for (let i = lo; i <= hi; i += 1) {
      if (on) next.add(rows[i].transaction_id);
      else next.delete(rows[i].transaction_id);
    }
    lastChecked.current = rows[index].transaction_id;
    onCheckedChange(next);
  }

  function onRowKeyDown(event: KeyboardEvent<HTMLTableRowElement>, index: number) {
    if (event.target !== event.currentTarget) return;
    let next: number;
    if (event.key === "ArrowDown") next = Math.min(rows.length - 1, index + 1);
    else if (event.key === "ArrowUp") next = Math.max(0, index - 1);
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = rows.length - 1;
    else if (event.key === "Enter") {
      event.preventDefault();
      onEdit(rows[index]);
      return;
    } else if (event.key === " ") {
      event.preventDefault();
      onSelect(rows[index].transaction_id);
      return;
    } else return;
    event.preventDefault();
    onSelect(rows[next].transaction_id);
    const el = bodyRef.current?.querySelector<HTMLElement>(
      `tr[data-transaction-id="${rows[next].transaction_id}"]`,
    );
    el?.focus();
    el?.scrollIntoView?.({ block: "nearest" });
  }

  return (
    <div className="register-grid-wrap">
      <table
        role="grid"
        aria-label="Register"
        aria-rowcount={rows.length + 2}
        className={[
          "register-grid",
          holding !== null ? "register-grid--holding" : "",
          showCheck ? "register-grid--check" : "",
          selecting ? "register-grid--select" : "",
        ]
          .filter(Boolean)
          .join(" ")}
      >
        <colgroup>
          <col className="register-col register-col--date" />
          {showCheck && <col className="register-col register-col--check" />}
          <col className="register-col register-col--description" />
          <col className="register-col register-col--memo" />
          <col className="register-col register-col--transfer" />
          <col className="register-col register-col--r" />
          <col className="register-col register-col--amount" />
          <col className="register-col register-col--amount" />
          <col className="register-col register-col--balance" />
          {holding !== null && (
            <>
              <col className="register-col register-col--amount" />
              <col className="register-col register-col--amount" />
              <col className="register-col register-col--amount" />
            </>
          )}
        </colgroup>
        <thead>
          <tr role="row">
            <th role="columnheader" scope="col">
              {selecting ? (
                <span className="register-select-cell">
                  <input
                    ref={allBox}
                    type="checkbox"
                    aria-label="Select all transactions shown"
                    checked={allChecked}
                    disabled={rows.length === 0}
                    onChange={toggleAll}
                  />
                  Date
                </span>
              ) : (
                "Date"
              )}
            </th>
            {showCheck && (
              <th
                role="columnheader"
                scope="col"
                aria-sort={
                  checkSort === "asc" ? "ascending" : checkSort === "desc" ? "descending" : "none"
                }
              >
                <button
                  type="button"
                  className={`ui-table__sort${checkSort !== null ? " ui-table__sort--active" : ""}`}
                  onClick={() =>
                    onCheckSortChange?.(
                      checkSort === null ? "asc" : checkSort === "asc" ? "desc" : null,
                    )
                  }
                >
                  <span>Check #</span>
                  <span className="ui-table__sort-icon" aria-hidden="true">
                    {checkSort === "asc" ? (
                      <ArrowUp size={14} />
                    ) : checkSort === "desc" ? (
                      <ArrowDown size={14} />
                    ) : (
                      <ChevronsUpDown size={14} />
                    )}
                  </span>
                </button>
              </th>
            )}
            <th role="columnheader" scope="col">
              Description
            </th>
            <th role="columnheader" scope="col">
              Memo
            </th>
            <th
              role="columnheader"
              scope="col"
              title="The other side of the transaction: a category such as Groceries, or another account for a transfer. Left blank, it goes to Uncategorized."
            >
              Transfer
            </th>
            <th role="columnheader" scope="col" className="register-r">
              R
            </th>
            <th role="columnheader" scope="col" className="register-amount">
              {columns.first}
            </th>
            <th role="columnheader" scope="col" className="register-amount">
              {columns.second}
            </th>
            <th role="columnheader" scope="col" className="register-amount">
              Balance
            </th>
            {holding !== null && (
              <>
                <th role="columnheader" scope="col" className="register-amount">
                  Shares
                </th>
                <th role="columnheader" scope="col" className="register-amount">
                  Price
                </th>
                <th role="columnheader" scope="col" className="register-amount">
                  Share balance
                </th>
              </>
            )}
          </tr>
        </thead>
        <tbody ref={bodyRef}>
          {rows.map((row, index) => {
            const natural = naturalBalance(accountType, row.amount_cents);
            const balance = naturalBalance(accountType, row.running_balance_cents);
            const increase = natural > 0 ? natural : 0;
            const decrease = natural < 0 ? -natural : 0;
            const first = columns.firstIsIncrease ? increase : decrease;
            const second = columns.firstIsIncrease ? decrease : increase;
            const firstTestId = columns.firstIsIncrease ? "increase" : "decrease";
            const secondTestId = columns.firstIsIncrease ? "decrease" : "increase";
            const selected = row.transaction_id === selectedId;
            const payee = row.payee_id === null ? undefined : payeesById.get(row.payee_id);
            const className = [
              "register-row",
              selected ? "register-row--selected" : "",
              row.date > today ? "register-row--future" : "",
              index === firstFutureIndex ? "register-row--future-start" : "",
            ]
              .filter(Boolean)
              .join(" ");
            if (row.transaction_id === editingId) {
              return <Fragment key={row.transaction_id}>{editNode}</Fragment>;
            }
            return (
              <tr
                key={row.transaction_id}
                role="row"
                data-transaction-id={row.transaction_id}
                aria-rowindex={index + 2}
                aria-selected={selected}
                tabIndex={index === tabbableIndex ? 0 : -1}
                className={className}
                onClick={(event) => {
                  if ((event.target as HTMLElement).closest("button, a, input, select, textarea"))
                    return;
                  // A click on an already-selected row starts editing it; otherwise it selects.
                  if (selected) onEdit(row);
                  else onSelect(row.transaction_id);
                }}
                onDoubleClick={(event) => {
                  // Two quick clicks on the select box are two ticks, not an edit.
                  if (!(event.target as HTMLElement).closest("input")) onEdit(row);
                }}
                onKeyDown={(event) => onRowKeyDown(event, index)}
              >
                <td role="gridcell">
                  {selecting ? (
                    <span className="register-select-cell">
                      <input
                        type="checkbox"
                        aria-label={`Select transaction on ${row.date}`}
                        checked={checkedIds.has(row.transaction_id)}
                        onChange={() => {}}
                        onClick={(event) =>
                          toggleRow(index, event.currentTarget.checked, event.shiftKey)
                        }
                      />
                      {row.date}
                    </span>
                  ) : (
                    row.date
                  )}
                </td>
                {showCheck && <td role="gridcell">{row.check_number ?? ""}</td>}
                <td role="gridcell">{payee?.name ?? ""}</td>
                <td role="gridcell">{row.memo ?? ""}</td>
                <td role="gridcell">{row.counterpart}</td>
                <td role="gridcell" className="register-r">
                  <Button
                    variant="ghost"
                    size="sm"
                    className="register-r-button"
                    aria-label={`Reconcile state ${row.reconcile_state} for transaction on ${row.date}`}
                    disabled={toggleBusy}
                    onClick={() => onToggleR(row)}
                  >
                    {row.reconcile_state}
                  </Button>
                  {reconciledElsewhere(row) ? (
                    <span
                      className="register-r-elsewhere"
                      role="img"
                      aria-label={elsewhereText(row)}
                      title={elsewhereText(row)}
                    >
                      <Lock size={12} aria-hidden={true} />
                    </span>
                  ) : null}
                </td>
                <td
                  role="gridcell"
                  className="register-amount"
                  data-testid={`${firstTestId}-${row.transaction_id}`}
                >
                  {first > 0 ? <Money cents={first} tone="none" /> : ""}
                </td>
                <td
                  role="gridcell"
                  className="register-amount"
                  data-testid={`${secondTestId}-${row.transaction_id}`}
                >
                  {second > 0 ? <Money cents={second} tone="none" /> : ""}
                </td>
                <td
                  role="gridcell"
                  className="register-amount"
                  data-testid={`balance-${row.transaction_id}`}
                >
                  <Money cents={balance} />
                </td>
                {holding !== null && (
                  <>
                    <td
                      role="gridcell"
                      className="register-amount"
                      data-testid={`shares-${row.transaction_id}`}
                    >
                      {formatScaledNumber(row.quantity ?? 0, holding.quantityScale)}
                    </td>
                    <td
                      role="gridcell"
                      className="register-amount"
                      data-testid={`price-${row.transaction_id}`}
                    >
                      {holdingRowPrice(
                        row.amount_cents,
                        row.quantity ?? 0,
                        holding.quantityScale,
                        holding.priceScale,
                      )}
                    </td>
                    <td
                      role="gridcell"
                      className="register-amount"
                      data-testid={`share-balance-${row.transaction_id}`}
                    >
                      {formatScaledNumber(row.running_quantity ?? 0, holding.quantityScale)}
                    </td>
                  </>
                )}
              </tr>
            );
          })}
          {editingId !== null && !rows.some((row) => row.transaction_id === editingId) && editNode}
          {entryNode}
        </tbody>
      </table>
    </div>
  );
}
