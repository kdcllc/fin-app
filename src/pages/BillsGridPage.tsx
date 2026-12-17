import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import {
  Button,
  Card,
  Checkbox,
  ConfirmDialog,
  DateInput,
  EmptyState,
  Field,
  InlineAlert,
  Money,
  PageHeader,
  Skeleton,
  TextInput,
  Toast,
} from "../components";
import { useAccountChangeSync } from "../account-changes";
import { parseCurrencyToCents } from "../ui-format";
import {
  DatabaseLockedError,
  ForeignKeyViolationError,
  ValidationError,
  createManualPayment,
  deletePayment,
  getBillPayGridForYear,
  updateManualPayment,
  resolvePayeeDefaults,
  type BillPayGrid,
  type BillPayGridCellPayment,
  type Repositories,
} from "../core";

interface BillsGridPageProps {
  repos: Repositories;
  initialYear?: number;
}

interface CellEditorState {
  date: string;
  amountText: string;
  memo: string;
}

interface SelectedCell {
  payeeId: number;
  month: number;
}

const SHOW_ALL_STORAGE_KEY = "finapp.bills.showAll";

function readShowAll(): boolean {
  try {
    return window.localStorage.getItem(SHOW_ALL_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

const MONTH_NAMES_SHORT = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];
const MONTH_NAMES_LONG = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

function toUiErrorMessage(error: unknown): string {
  if (error instanceof ValidationError) return error.message;
  if (error instanceof ForeignKeyViolationError) {
    return "A selected payee, account, or category is no longer available. Refresh and try again.";
  }
  if (error instanceof DatabaseLockedError) {
    return "Database is locked by another program — most likely an external SQLite tool (for example the sqlite3 CLI or DB Browser) has this book file open. Close it, then try again.";
  }
  return error instanceof Error ? error.message : String(error);
}

function toAmountText(amountCents: number): string {
  const sign = amountCents < 0 ? "-" : "";
  const abs = Math.abs(amountCents);
  const dollars = Math.floor(abs / 100);
  const cents = (abs % 100).toString().padStart(2, "0");
  return `${sign}${dollars}.${cents}`;
}

function formatCellDate(payment: BillPayGridCellPayment): string {
  return `${payment.date.slice(5, 7)}/${payment.date.slice(8, 10)}`;
}

function PaymentLine({ payment }: { payment: BillPayGridCellPayment }) {
  return (
    <span className="grid-cell-line">
      <span>{formatCellDate(payment)}</span> <Money cents={payment.amount_cents} />
    </span>
  );
}

function makeNewPaymentState(year: number, month: number): CellEditorState {
  return {
    date: `${year}-${String(month).padStart(2, "0")}-01`,
    amountText: "",
    memo: "",
  };
}

export function BillsGridPage({ repos, initialYear }: BillsGridPageProps) {
  const [year, setYear] = useState<number>(initialYear ?? new Date().getFullYear());
  const [showAll, setShowAll] = useState<boolean>(readShowAll);
  const [loadState, setLoadState] = useState<"loading" | "idle">("loading");
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  const [grid, setGrid] = useState<BillPayGrid | null>(null);
  const [selectedCell, setSelectedCell] = useState<SelectedCell | null>(null);
  const [newPaymentState, setNewPaymentState] = useState<CellEditorState>(
    makeNewPaymentState(year, 1),
  );

  const [pendingDeleteId, setPendingDeleteId] = useState<number | null>(null);

  const [editingPaymentId, setEditingPaymentId] = useState<number | null>(null);
  const [editPaymentState, setEditPaymentState] = useState<CellEditorState | null>(null);
  /** The payment as the open edit first showed it: a save never overwrites a later change. */
  const [editOpened, setEditOpened] = useState<BillPayGridCellPayment | null>(null);

  const refreshGrid = useCallback(async () => {
    setLoadState("loading");
    try {
      const nextGrid = await getBillPayGridForYear(repos, year, { hideEmpty: !showAll });
      setGrid(nextGrid);
      setError(null);
    } catch (e) {
      setGrid(null);
      setError(toUiErrorMessage(e));
    } finally {
      setLoadState("idle");
    }
  }, [repos, year, showAll]);

  useEffect(() => {
    const timeoutId = setTimeout(() => {
      void refreshGrid();
    }, 0);

    return () => {
      clearTimeout(timeoutId);
    };
  }, [refreshGrid]);
  // A move made in a register tab: saving a stale payment here would put the old category back.
  const notifyAccountChange = useAccountChangeSync(() => void refreshGrid());

  const selectedRow = useMemo(() => {
    if (!grid || !selectedCell) return null;
    return grid.rows.find((row) => row.payee_id === selectedCell.payeeId) ?? null;
  }, [grid, selectedCell]);

  const selectedMonthCell = useMemo(() => {
    if (!selectedRow || !selectedCell) return null;
    return selectedRow.cells[selectedCell.month - 1] ?? null;
  }, [selectedRow, selectedCell]);

  function selectCell(payeeId: number, month: number) {
    setSelectedCell({ payeeId, month });
    setEditingPaymentId(null);
    setEditPaymentState(null);
    setNewPaymentState(makeNewPaymentState(year, month));
    setError(null);
    setStatus(null);
  }

  async function handleAddPayment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedCell) return;

    const amountCents = parseCurrencyToCents(newPaymentState.amountText);
    if (amountCents === null) {
      setError("Enter amount as currency (for example: 45.67).");
      return;
    }

    try {
      const defaults = await resolvePayeeDefaults(repos, selectedCell.payeeId);
      if (defaults.account_id === null) {
        setError("Set a default account for this payee before adding from a grid cell.");
        return;
      }

      await createManualPayment(repos, {
        payee_id: defaults.payee_id,
        account_id: defaults.account_id,
        category_id: defaults.category_id,
        date: newPaymentState.date,
        amount_cents: amountCents,
        memo: newPaymentState.memo,
      });

      notifyAccountChange();
      setStatus("Payment saved.");
      setNewPaymentState(makeNewPaymentState(year, selectedCell.month));
      await refreshGrid();
    } catch (e) {
      setError(toUiErrorMessage(e));
    }
  }

  function beginEdit(payment: BillPayGridCellPayment) {
    setEditingPaymentId(payment.id);
    setEditOpened(payment);
    setEditPaymentState({
      date: payment.date,
      amountText: toAmountText(payment.amount_cents),
      memo: payment.memo ?? "",
    });
    setError(null);
    setStatus(null);
  }

  async function handleSaveEdit(
    event: FormEvent<HTMLFormElement>,
    payment: BillPayGridCellPayment,
  ) {
    event.preventDefault();
    if (!editPaymentState) return;

    const amountCents = parseCurrencyToCents(editPaymentState.amountText);
    if (amountCents === null) {
      setError("Enter amount as currency (for example: 45.67).");
      return;
    }

    try {
      const stored = await repos.payments.get(payment.id);
      const same = (key: "payee_id" | "account_id" | "category_id" | "date" | "amount_cents") =>
        stored?.[key] === editOpened?.[key];
      if (
        stored !== null &&
        !(
          same("payee_id") &&
          same("account_id") &&
          same("category_id") &&
          same("date") &&
          same("amount_cents") &&
          (stored.memo ?? "") === (editOpened?.memo ?? "")
        )
      ) {
        await refreshGrid();
        setError(
          "This transaction was changed somewhere else. Click Cancel, then Edit, to see the stored version.",
        );
        return;
      }
      const updated = await updateManualPayment(repos, payment.id, {
        payee_id: payment.payee_id,
        account_id: payment.account_id,
        category_id: payment.category_id,
        date: editPaymentState.date,
        amount_cents: amountCents,
        memo: editPaymentState.memo,
      });
      if (!updated) {
        setError("Payment no longer exists. Refresh and try again.");
        return;
      }
      notifyAccountChange();
      setStatus("Payment updated.");
      setEditingPaymentId(null);
      setEditPaymentState(null);
      await refreshGrid();
    } catch (e) {
      setError(toUiErrorMessage(e));
    }
  }

  async function handleDelete(paymentId: number) {
    setPendingDeleteId(null);
    try {
      const deleted = await deletePayment(repos, paymentId);
      if (!deleted) {
        setError("Payment no longer exists. Refresh and try again.");
        return;
      }
      notifyAccountChange();
      setStatus("Payment deleted.");
      if (editingPaymentId === paymentId) {
        setEditingPaymentId(null);
        setEditPaymentState(null);
      }
      await refreshGrid();
    } catch (e) {
      setError(toUiErrorMessage(e));
    }
  }

  function changeShowAll(next: boolean) {
    setShowAll(next);
    setSelectedCell(null);
    try {
      window.localStorage.setItem(SHOW_ALL_STORAGE_KEY, String(next));
    } catch {
      // Best-effort: remembering the toggle is a convenience.
    }
  }

  function changeYear(next: number) {
    setYear(next);
    setSelectedCell(null);
  }

  return (
    <section className="page bills-grid-page">
      <PageHeader
        title="Bills Grid"
        subtitle="Payees by month for one year, with row and month totals."
        actions={
          <div className="year-switcher" role="group" aria-label="Year switcher">
            <Button onClick={() => changeYear(year - 1)}>Previous year</Button>
            <Field label="Year">
              <TextInput
                aria-label="Grid year"
                inputMode="numeric"
                value={String(year)}
                onChange={(event) => {
                  const nextYear = Number.parseInt(event.currentTarget.value, 10);
                  if (!Number.isInteger(nextYear)) return;
                  changeYear(nextYear);
                }}
              />
            </Field>
            <Button onClick={() => changeYear(year + 1)}>Next year</Button>
            <Checkbox
              label="Show all payees"
              checked={showAll}
              onChange={(event) => changeShowAll(event.currentTarget.checked)}
            />
          </div>
        }
      />

      <Toast message={status} onDismiss={() => setStatus(null)} />
      {error && (
        <InlineAlert tone="error" onDismiss={() => setError(null)}>
          {error}
        </InlineAlert>
      )}
      {loadState === "loading" && (
        <div role="status" className="bills-loading">
          <Skeleton size="full" />
          <span>Loading bills grid…</span>
        </div>
      )}

      {loadState === "idle" && error && (
        <div>
          <Button onClick={() => void refreshGrid()}>Retry</Button>
        </div>
      )}

      {loadState === "idle" && !error && grid && grid.rows.length === 0 && (
        <EmptyState
          title={showAll ? "No payees found." : `No payments in ${year}.`}
          description={
            showAll
              ? "Add payees to start tracking payments."
              : 'Payees without payments this year are hidden. Turn on "Show all payees" to see every payee and add a payment.'
          }
        />
      )}

      {loadState === "idle" && !error && grid && grid.rows.length > 0 && (
        <div className="bills-grid-scroll">
          <table className="bills-grid-table" aria-label={`Bills grid ${grid.year}`}>
            <thead>
              <tr>
                <th scope="col" className="bills-grid-corner">
                  Payee
                </th>
                {MONTH_NAMES_SHORT.map((monthName) => (
                  <th key={monthName} scope="col">
                    {monthName}
                  </th>
                ))}
                <th scope="col" className="bills-grid-amount">
                  Total
                </th>
              </tr>
            </thead>
            <tbody>
              {grid.rows.map((row) => (
                <tr key={row.payee_id}>
                  <th scope="row">{row.payee_name}</th>
                  {row.cells.map((cell) => {
                    const isSelected =
                      selectedCell?.payeeId === row.payee_id && selectedCell.month === cell.month;
                    return (
                      <td
                        key={cell.month}
                        className={isSelected ? "bills-grid-cell--selected" : undefined}
                      >
                        <button
                          type="button"
                          className="grid-cell-trigger"
                          onClick={() => selectCell(row.payee_id, cell.month)}
                          aria-pressed={isSelected}
                          aria-label={`Open ${row.payee_name} ${MONTH_NAMES_LONG[cell.month - 1]} ${grid.year}`}
                        >
                          {cell.payments.length === 0 ? (
                            <span className="bills-grid-none">-</span>
                          ) : (
                            cell.payments.map((payment) => (
                              <PaymentLine key={payment.id} payment={payment} />
                            ))
                          )}
                        </button>
                      </td>
                    );
                  })}
                  <td className="bills-grid-amount">
                    <Money cents={row.row_total_cents} />
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row">Total</th>
                {grid.month_totals.map((month) => (
                  <td key={month.month} className="bills-grid-amount">
                    <Money cents={month.total_cents} />
                  </td>
                ))}
                <td className="bills-grid-amount">
                  <Money cents={grid.grand_total_cents} />
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}

      {selectedCell && selectedRow && selectedMonthCell && (
        <Card
          title={`${selectedRow.payee_name} - ${MONTH_NAMES_LONG[selectedCell.month - 1]} ${year}`}
        >
          {selectedMonthCell.payments.length === 0 && (
            <p className="muted">No payments in this cell yet. Add one below.</p>
          )}

          {selectedMonthCell.payments.length > 0 && (
            <ul className="grid-cell-payments-list">
              {selectedMonthCell.payments.map((payment) => {
                const isEditing = editingPaymentId === payment.id && editPaymentState !== null;

                return (
                  <li key={payment.id}>
                    {isEditing ? (
                      <form
                        className="grid-cell-form"
                        onSubmit={(event) => void handleSaveEdit(event, payment)}
                      >
                        <Field label="Date">
                          <DateInput
                            value={editPaymentState.date}
                            onChange={(value) =>
                              setEditPaymentState((current) =>
                                current ? { ...current, date: value } : current,
                              )
                            }
                          />
                        </Field>
                        <Field label="Amount">
                          <TextInput
                            value={editPaymentState.amountText}
                            inputMode="decimal"
                            onChange={(event) => {
                              const { value } = event.currentTarget;
                              setEditPaymentState((current) =>
                                current ? { ...current, amountText: value } : current,
                              );
                            }}
                          />
                        </Field>
                        <Field label="Memo">
                          <TextInput
                            value={editPaymentState.memo}
                            onChange={(event) => {
                              const { value } = event.currentTarget;
                              setEditPaymentState((current) =>
                                current ? { ...current, memo: value } : current,
                              );
                            }}
                          />
                        </Field>
                        <div className="entity-actions-cell">
                          <Button type="submit" variant="primary">
                            Save
                          </Button>
                          <Button
                            onClick={() => {
                              setEditingPaymentId(null);
                              setEditPaymentState(null);
                            }}
                          >
                            Cancel
                          </Button>
                        </div>
                      </form>
                    ) : (
                      <div className="grid-cell-payment-row">
                        <PaymentLine payment={payment} />
                        <div className="entity-actions-cell">
                          <Button size="sm" onClick={() => beginEdit(payment)}>
                            Edit
                          </Button>
                          <Button
                            size="sm"
                            variant="danger"
                            onClick={() => setPendingDeleteId(payment.id)}
                          >
                            Delete
                          </Button>
                        </div>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}

          <form className="grid-cell-form" onSubmit={(event) => void handleAddPayment(event)}>
            <h3 className="grid-cell-form__title">Add payment</h3>
            <Field label="Date">
              <DateInput
                value={newPaymentState.date}
                onChange={(value) => setNewPaymentState((current) => ({ ...current, date: value }))}
              />
            </Field>
            <Field label="Amount">
              <TextInput
                value={newPaymentState.amountText}
                inputMode="decimal"
                placeholder="0.00"
                onChange={(event) => {
                  const { value } = event.currentTarget;
                  setNewPaymentState((current) => ({ ...current, amountText: value }));
                }}
              />
            </Field>
            <Field label="Memo (optional)">
              <TextInput
                value={newPaymentState.memo}
                onChange={(event) => {
                  const { value } = event.currentTarget;
                  setNewPaymentState((current) => ({ ...current, memo: value }));
                }}
              />
            </Field>
            <div className="entity-actions-cell">
              <Button type="submit" variant="primary">
                Add payment
              </Button>
            </div>
          </form>
        </Card>
      )}

      <ConfirmDialog
        open={pendingDeleteId !== null}
        title="Delete payment"
        message="Delete this payment? This cannot be undone."
        confirmLabel="Delete payment"
        tone="danger"
        onConfirm={() => {
          if (pendingDeleteId !== null) void handleDelete(pendingDeleteId);
        }}
        onCancel={() => setPendingDeleteId(null)}
      />
    </section>
  );
}
