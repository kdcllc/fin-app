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
  linkRecurringPayment,
  getRecurringDashboardMonth,
  deletePayment,
  getBillPayGridForYear,
  updateManualPayment,
  resolvePayeeDefaults,
  type BillMonthStatus,
  type BillStatus,
  type BillPayGrid,
  type BillPayGridCellPayment,
  type DueBill,
  type Repositories,
} from "../core";
import { rewriteIndexes } from "../bill-library";
import { BackfillWizard } from "./bills/BackfillWizard";
import { BillMonthPanel } from "./bills/BillMonthPanel";
import { BillStatusMarker } from "./bills/BillStatusMarker";
import { BillUploadDialog } from "./bills/BillUploadDialog";
import { BillsToPay } from "./bills/BillsToPay";
import { MatchAllView } from "./bills/BillMatching";
import { NewFilesNotice } from "./bills/NewFilesNotice";
import {
  STATUS_LABEL,
  centsToInputText,
  errorText,
  periodOf,
  todayIso,
} from "./bills/bill-ui-helpers";
import {
  RECURRING_TOLERANCE_CENTS,
  invokeUnavailable,
  loadRecurringForYear,
  optionalRepos,
  useBillsToPay,
  type RecurringToPay,
  type ToPayItem,
} from "./bills/bills-to-pay-data";

/** A bill to open when the page is opened from elsewhere (Payments "Bills to pay"). */
export interface OpenBillParams {
  billId: number;
  payeeId: number;
  payeeName?: string;
  /** "YYYY-MM": the grid switches to its year. */
  period: string;
}

interface BillsGridPageProps {
  repos: Repositories;
  initialYear?: number;
  /** Page params; `openBill` opens that bill's dialog. */
  params?: { openBill?: unknown } | null;
}

function openBillFromParams(params: BillsGridPageProps["params"]): OpenBillParams | null {
  const raw = params?.openBill;
  if (typeof raw !== "object" || raw === null) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.billId !== "number" || typeof o.payeeId !== "number") return null;
  if (typeof o.period !== "string" || !/^\d{4}-\d{2}$/.test(o.period)) return null;
  return {
    billId: o.billId,
    payeeId: o.payeeId,
    period: o.period,
    payeeName: typeof o.payeeName === "string" ? o.payeeName : undefined,
  };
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

interface UploadTarget {
  payeeId: number | null;
  month: number;
  billId?: number | null;
}

const SHOW_ALL_STORAGE_KEY = "finapp.bills.showAll";

function readShowAll(): boolean {
  try {
    return window.localStorage.getItem(SHOW_ALL_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

const STATUS_FILTER_STORAGE_KEY = "finapp.bills.statusFilter";

/** Status chips, in the order the Invoices page uses (open first, paid last). */
const FILTER_STATUSES: BillStatus[] = ["due", "overdue", "partial", "paid"];
/** At first only the bills still to pay are shown. */
const DEFAULT_FILTER: BillStatus[] = ["due", "overdue", "partial"];

/** The remembered chips; none selected means every payee, as on the Invoices page. */
function readStatusFilter(): Set<BillStatus> {
  try {
    const raw = window.localStorage.getItem(STATUS_FILTER_STORAGE_KEY);
    if (raw === null) return new Set(DEFAULT_FILTER);
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set(DEFAULT_FILTER);
    return new Set(FILTER_STATUSES.filter((st) => parsed.includes(st)));
  } catch {
    return new Set(DEFAULT_FILTER);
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

/** The month's bills of one payee, oldest statement first. */
function billsOfMonth(
  statuses: Map<number, BillMonthStatus>,
  payeeId: number,
  period: string,
): BillMonthStatus[] {
  return [...statuses.values()]
    .filter((st) => st.payee_id === payeeId && st.period === period && st.bill_id !== null)
    .sort(
      (a, b) =>
        (a.statementDate ?? "9999").localeCompare(b.statementDate ?? "9999") ||
        (a.bill_id ?? 0) - (b.bill_id ?? 0),
    );
}

export function BillsGridPage({ repos, initialYear, params = null }: BillsGridPageProps) {
  const initialOpen = openBillFromParams(params);
  const [year, setYear] = useState<number>(
    initialOpen
      ? Number(initialOpen.period.slice(0, 4))
      : (initialYear ?? new Date().getFullYear()),
  );
  const [showAll, setShowAll] = useState<boolean>(readShowAll);
  const [statusFilter, setStatusFilter] = useState<Set<BillStatus>>(readStatusFilter);
  const [loadState, setLoadState] = useState<"loading" | "idle">("loading");
  const [error, setError] = useState<string | null>(null);
  /** An error of the Add payment form, shown beside it (no page-level Retry applies). */
  const [addError, setAddError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  const [grid, setGrid] = useState<BillPayGrid | null>(null);
  const [selectedCell, setSelectedCell] = useState<SelectedCell | null>(null);
  const [newPaymentState, setNewPaymentState] = useState<CellEditorState>(
    makeNewPaymentState(year, 1),
  );

  /** Bill status per payee and month; stays empty when the repos have no bills repository. */
  const [statuses, setStatuses] = useState<Map<number, BillMonthStatus>>(new Map());
  const [billPanel, setBillPanel] = useState<
    | (SelectedCell & {
        billId?: number | null;
        payment?: BillPayGridCellPayment | null;
        payeeName?: string;
      })
    | null
  >(() =>
    initialOpen
      ? {
          payeeId: initialOpen.payeeId,
          month: Number(initialOpen.period.slice(5, 7)),
          billId: initialOpen.billId,
          payeeName: initialOpen.payeeName,
        }
      : null,
  );
  /** Bumped after a bill change so "Bills to pay" loads again. */
  const [toPayVersion, setToPayVersion] = useState(0);
  const toPay = useBillsToPay(repos, toPayVersion);
  /** Unpaid recurring bills of the grid year, loaded once per grid refresh. */
  const [yearRecurring, setYearRecurring] = useState<RecurringToPay[]>([]);
  const [seenParams, setSeenParams] = useState(params);
  /** The bill each linked payment (transaction id) belongs to. */
  const [billOfPayment, setBillOfPayment] = useState<Map<number, number>>(new Map());
  const [panelVersion, setPanelVersion] = useState(0);
  const [uploadTarget, setUploadTarget] = useState<UploadTarget | null>(null);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [matchAllOpen, setMatchAllOpen] = useState(false);
  const [checkSignal, setCheckSignal] = useState(0);
  const billsRepo = optionalRepos(repos).bills;
  if (params !== seenParams) {
    setSeenParams(params);
    const next = openBillFromParams(params);
    if (next) openDueBill({ ...next, payee_name: next.payeeName });
  }

  const [pendingDeleteId, setPendingDeleteId] = useState<number | null>(null);

  const [editingPaymentId, setEditingPaymentId] = useState<number | null>(null);
  const [editPaymentState, setEditPaymentState] = useState<CellEditorState | null>(null);
  /** The payment as the open edit first showed it: a save never overwrites a later change. */
  const [editOpened, setEditOpened] = useState<BillPayGridCellPayment | null>(null);

  // Catch-all index refresh when a year loads (payee merges and deletes change index rows).
  useEffect(() => {
    const insuranceRepo = optionalRepos(repos).insurance;
    if (!billsRepo || !insuranceRepo) return;
    void rewriteIndexes({ bills: billsRepo, insurance: insuranceRepo }).catch((e: unknown) => {
      if (!invokeUnavailable(e)) console.warn(`Index files could not be updated: ${errorText(e)}`);
    });
  }, [repos, billsRepo, year]);

  const refreshStatuses = useCallback(async () => {
    if (!billsRepo) return [];
    try {
      const [list, links] = await Promise.all([
        billsRepo.getStatusForYear(year, todayIso()),
        billsRepo.listLinks(),
      ]);
      setBillOfPayment(new Map(links.map((l) => [l.transaction_id, l.bill_id] as const)));
      setStatuses(
        new Map(list.flatMap((st) => (st.bill_id === null ? [] : [[st.bill_id, st] as const]))),
      );
      return list;
    } catch {
      // Status markers are an extra: a failure here never blocks the payment grid.
      setStatuses(new Map());
      setBillOfPayment(new Map());
      return [];
    }
  }, [billsRepo, year]);

  const refreshGrid = useCallback(async () => {
    setLoadState("loading");
    try {
      const nextGrid = await getBillPayGridForYear(repos, year, { hideEmpty: !showAll });
      const billStatuses = await refreshStatuses();
      let shown = nextGrid;
      const hasStatement = new Set(
        billStatuses.filter((st) => st.bill_id !== null).map((st) => `${st.payee_id}|${st.period}`),
      );
      const recurringItems = await loadRecurringForYear(repos, year, todayIso()).then(
        (items) => items.filter((i) => !hasStatement.has(`${i.payee_id}|${i.period}`)),
        () => [],
      );
      setYearRecurring(recurringItems);
      if (!showAll) {
        // A payee with a bill this year, or a recurring bill still to pay, but no payments
        // still gets a row (zero totals).
        const have = new Set(nextGrid.rows.map((r) => r.payee_id));
        const recurringPayees = recurringItems.map((i) => i.payee_id);
        const missing = new Set(
          [...billStatuses.map((st) => st.payee_id), ...recurringPayees].filter(
            (id) => !have.has(id),
          ),
        );
        if (missing.size > 0) {
          const extra = (await repos.payees.list())
            .filter((p) => missing.has(p.id))
            .map((p) => ({
              payee_id: p.id,
              payee_name: p.name,
              payee_archived: p.archived,
              row_total_cents: 0,
              cells: Array.from({ length: 12 }, (_, i) => ({
                month: i + 1,
                total_cents: 0,
                payments: [],
              })),
            }));
          shown = {
            ...nextGrid,
            rows: [...nextGrid.rows, ...extra].sort(
              (a, b) => a.payee_name.localeCompare(b.payee_name) || a.payee_id - b.payee_id,
            ),
          };
        }
      }
      setGrid(shown);
      setError(null);
    } catch (e) {
      setGrid(null);
      setError(toUiErrorMessage(e));
    } finally {
      setLoadState("idle");
    }
  }, [repos, year, showAll, refreshStatuses]);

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

  /** One payment of a cell with several: open the bill it is linked to, or offer to link it. */
  function openPayment(payeeId: number, month: number, payment: BillPayGridCellPayment) {
    selectCell(payeeId, month);
    if (!billsRepo) return;
    const billId = billOfPayment.get(payment.id) ?? null;
    setBillPanel({ payeeId, month, billId, payment: billId === null ? payment : null });
    setMatchAllOpen(false);
  }

  function selectCell(payeeId: number, month: number) {
    setSelectedCell({ payeeId, month });
    setEditingPaymentId(null);
    setEditPaymentState(null);
    setNewPaymentState(makeNewPaymentState(year, month));
    setError(null);
    setAddError(null);
    setStatus(null);
  }

  async function handleAddPayment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedCell) return;
    setAddError(null);
    setError(null);

    const amountCents = parseCurrencyToCents(newPaymentState.amountText);
    if (amountCents === null) {
      setError("Enter amount as currency (for example: 45.67).");
      return;
    }

    try {
      const defaults = await resolvePayeeDefaults(repos, selectedCell.payeeId);
      if (defaults.account_id === null) {
        setAddError(
          "Set a default account for this payee before adding from a grid cell: open Entities, then Payees, edit this payee and choose its Default account.",
        );
        return;
      }

      const saved = await createManualPayment(repos, {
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
      // A payment added in the cell of a recurring bill's month pays that bill's month.
      const cellPeriod = periodOf(year, selectedCell.month);
      const unpaid = recurringByCell.get(`${selectedCell.payeeId}|${cellPeriod}`);
      let recurring: { recurringBillId: number; payeeId: number; period: string } | null = unpaid
        ? {
            recurringBillId: unpaid.recurring.recurring_bill_id,
            payeeId: unpaid.payee_id,
            period: unpaid.period,
          }
        : null;
      if (!recurring && optionalRepos(repos).recurringBills) {
        // The month may already be paid, so the bill is no longer in the to-pay list: a further
        // payment recorded in its cell still pays that bill's month (the stored link decides).
        try {
          const month = await getRecurringDashboardMonth(repos, {
            year,
            month: selectedCell.month,
            toleranceCents: RECURRING_TOLERANCE_CENTS,
          });
          // The bill this payment matched; a payee with two recurring bills has two paid items.
          const ofPayee = month.paid.filter((item) => item.payee_id === selectedCell.payeeId);
          const paid =
            ofPayee.find((item) => item.matched_payment_id === saved.id) ??
            [...ofPayee].sort(
              (a, b) =>
                Math.abs((a.expected_amount_cents ?? amountCents) - amountCents) -
                Math.abs((b.expected_amount_cents ?? amountCents) - amountCents),
            )[0];
          if (paid) {
            recurring = {
              recurringBillId: paid.recurring_bill_id,
              payeeId: paid.payee_id,
              period: cellPeriod,
            };
          }
        } catch {
          recurring = null;
        }
      }
      if (recurring) {
        try {
          await linkRecurringPayment(repos, saved.id, recurring);
        } catch {
          setStatus(
            "Payment saved, but it could not be linked to the recurring bill, so the bill may still show as due.",
          );
        }
      }
      if (recurring) notifyAccountChange();
      setToPayVersion((v) => v + 1);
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

  function changeStatusFilter(next: Set<BillStatus>) {
    setStatusFilter(next);
    setSelectedCell(null);
    try {
      window.localStorage.setItem(
        STATUS_FILTER_STORAGE_KEY,
        JSON.stringify(FILTER_STATUSES.filter((st) => next.has(st))),
      );
    } catch {
      // Best-effort: remembering the filter is a convenience.
    }
  }

  function toggleStatus(st: BillStatus) {
    const next = new Set(statusFilter);
    if (next.has(st)) next.delete(st);
    else next.add(st);
    changeStatusFilter(next);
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
    setBillPanel(null);
    setMatchAllOpen(false);
  }

  /** Open a bill's dialog, switching the grid to the bill's year first. */
  function openDueBill(bill: {
    billId: number;
    payeeId: number;
    period: string;
    payee_name?: string;
  }) {
    const billYear = Number(bill.period.slice(0, 4));
    if (billYear !== year) {
      setYear(billYear);
      setSelectedCell(null);
    }
    setMatchAllOpen(false);
    setBillPanel({
      payeeId: bill.payeeId,
      month: Number(bill.period.slice(5, 7)),
      billId: bill.billId,
      payeeName: bill.payee_name,
    });
  }

  /** A recurring bill still to pay: open its cell with a payment ready to add. */
  function recordRecurring(item: RecurringToPay) {
    const itemYear = Number(item.period.slice(0, 4));
    const month = Number(item.period.slice(5, 7));
    if (itemYear !== year) changeYear(itemYear);
    selectCell(item.payee_id, month);
    const today = todayIso();
    setNewPaymentState({
      date: today.slice(0, 7) === item.period ? today : item.due_date,
      amountText: centsToInputText(item.left_cents),
      memo: "",
    });
  }

  function openToPay(bill: DueBill) {
    openDueBill({
      billId: bill.bill_id,
      payeeId: bill.payee_id,
      period: bill.period,
      payee_name: bill.payee_name,
    });
  }

  function billChanged() {
    setToPayVersion((v) => v + 1);
    void refreshStatuses();
    // A payment recorded from the bill dialog also changes the grid's amounts.
    void refreshGrid();
  }

  function billNotice(message: string, warning?: string) {
    setStatus(warning ? `${message} ${warning}` : message);
  }

  // Status chips: payees with a bill this year in a selected status; none selected shows all.
  // Recurring bills still to pay in the grid's year, by payee and month.
  const recurringByCell = new Map<string, RecurringToPay>();
  // An earlier year keeps the to-pay list as its source; the current and later years use the
  // year's own load.
  const pastYear = year < Number(todayIso().slice(0, 4));
  const recurringSource: ToPayItem[] = pastYear
    ? toPay === null
      ? []
      : [...toPay.overdue, ...toPay.soon]
    : yearRecurring;
  for (const item of recurringSource) {
    if (item.kind === "recurring" && item.period.startsWith(`${year}-`)) {
      recurringByCell.set(`${item.payee_id}|${item.period}`, item);
    }
  }
  const matching = new Set([
    ...[...statuses.values()].filter((st) => statusFilter.has(st.status)).map((st) => st.payee_id),
    ...[...recurringByCell.values()]
      .filter((i) => statusFilter.has(i.overdue ? "overdue" : "due"))
      .map((i) => i.payee_id),
  ]);
  const filtering = Boolean(billsRepo) && statusFilter.size > 0;
  const rows =
    grid === null ? [] : filtering ? grid.rows.filter((r) => matching.has(r.payee_id)) : grid.rows;
  const chosenText = FILTER_STATUSES.filter((st) => statusFilter.has(st))
    .map((st) => STATUS_LABEL[st].toLowerCase())
    .join(", ");
  const hiddenCount = grid === null ? 0 : grid.rows.length - rows.length;
  // Due or overdue bills of another year are on the dashboard list but not in this year's grid.
  const otherYears = new Map<number, ToPayItem[]>();
  for (const item of toPay === null ? [] : [...toPay.overdue, ...toPay.soon]) {
    const itemYear = Number(item.period.slice(0, 4));
    if (itemYear === year) continue;
    otherYears.set(itemYear, [...(otherYears.get(itemYear) ?? []), item]);
  }
  const otherYearList = [...otherYears.entries()].sort((a, b) => a[0] - b[0]);
  const otherYearText = otherYearList
    .map(([y, items]) => `${items.length} ${items.length === 1 ? "bill" : "bills"} due from ${y}`)
    .join(", ");

  /** Switch to the year of the earliest-due bill in the list and open that bill's month. */
  function openOtherYear(items: ToPayItem[]) {
    const first = [...items].sort((a, b) => a.due_date.localeCompare(b.due_date))[0];
    if (first.kind === "recurring") recordRecurring(first);
    else openToPay(first.bill);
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

      <BillsToPay data={toPay} onOpenBill={openToPay} onRecordPayment={recordRecurring} />

      {billsRepo && otherYearList.length > 0 && (
        <div className="bills-other-years">
          <InlineAlert tone="info" className="bills-other-years__text">
            {`Not in the ${year} grid: ${otherYearText}.`}
          </InlineAlert>
          {otherYearList.map(([y, items]) => (
            <Button key={y} size="sm" onClick={() => openOtherYear(items)}>
              {`Show ${y}`}
            </Button>
          ))}
        </div>
      )}

      {billsRepo && (
        <div className="bills-toolbar" role="group" aria-label="Bill files">
          <Button
            onClick={() => setUploadTarget({ payeeId: null, month: new Date().getMonth() + 1 })}
          >
            Upload bill file
          </Button>
          <Button onClick={() => setWizardOpen(true)}>Import from folder</Button>
          <Button onClick={() => setCheckSignal((n) => n + 1)}>Check for new files</Button>
          <Button onClick={() => setMatchAllOpen((v) => !v)}>Match all</Button>
        </div>
      )}
      {billsRepo && (
        <div className="bills-status-chips" role="group" aria-label="Bill status filter">
          {FILTER_STATUSES.map((st) => (
            <button
              key={st}
              type="button"
              className="bills-status-chip"
              aria-pressed={statusFilter.has(st)}
              onClick={() => toggleStatus(st)}
            >
              {STATUS_LABEL[st]}
            </button>
          ))}
        </div>
      )}
      {billsRepo && (
        <NewFilesNotice
          repos={repos}
          checkSignal={checkSignal}
          onImported={(message) => {
            billNotice(message);
            billChanged();
          }}
        />
      )}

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

      {loadState === "idle" && !error && grid && grid.rows.length > 0 && rows.length === 0 && (
        <EmptyState
          title={`No ${chosenText} bills in ${year}.`}
          description={`No payee has a bill this year with the selected status. Change the status filter or show every payee.${
            otherYearText ? ` Not in this year: ${otherYearText}.` : ""
          }`}
          action={<Button onClick={() => changeStatusFilter(new Set())}>Show every payee</Button>}
        />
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

      {loadState === "idle" && !error && filtering && rows.length > 0 && hiddenCount > 0 && (
        <p className="muted bills-grid-filter-note">
          {`Showing ${rows.length} ${rows.length === 1 ? "payee" : "payees"} with ${chosenText} bills; ${hiddenCount} hidden. `}
          <Button size="sm" variant="ghost" onClick={() => changeStatusFilter(new Set())}>
            Show every payee
          </Button>
        </p>
      )}

      {loadState === "idle" && !error && grid && rows.length > 0 && (
        <div className="bills-grid-scroll">
          <table className="bills-grid-table" aria-label={`Bills grid ${grid.year}`}>
            <thead>
              <tr>
                <th scope="col" className="bills-grid-corner">
                  Payee
                </th>
                {MONTH_NAMES_SHORT.map((monthName) => (
                  <th key={monthName} scope="col" className="bills-grid-amount">
                    {monthName}
                  </th>
                ))}
                <th scope="col" className="bills-grid-amount">
                  Total
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.payee_id}>
                  <th scope="row">{row.payee_name}</th>
                  {row.cells.map((cell) => {
                    const isSelected =
                      selectedCell?.payeeId === row.payee_id && selectedCell.month === cell.month;
                    const monthBills = billsOfMonth(
                      statuses,
                      row.payee_id,
                      periodOf(grid.year, cell.month),
                    );
                    // A recurring bill with no statement bill this month shows its own marker.
                    const recurring =
                      monthBills.length === 0
                        ? recurringByCell.get(`${row.payee_id}|${periodOf(grid.year, cell.month)}`)
                        : undefined;
                    const hasOverdue =
                      monthBills.some((st) => st.status === "overdue") ||
                      recurring?.overdue === true;
                    const cellClass =
                      [
                        isSelected ? "bills-grid-cell--selected" : "",
                        hasOverdue ? "bills-grid-cell--overdue" : "",
                      ]
                        .filter(Boolean)
                        .join(" ") || undefined;
                    return (
                      <td key={cell.month} className={cellClass}>
                        {cell.payments.length > 1 ? (
                          <div
                            className="grid-cell-trigger grid-cell-trigger--split"
                            role="group"
                            aria-label={`Payments ${row.payee_name} ${MONTH_NAMES_LONG[cell.month - 1]} ${grid.year}`}
                          >
                            {cell.payments.map((payment) => (
                              <button
                                key={payment.id}
                                type="button"
                                className="grid-cell-payment"
                                aria-pressed={isSelected && billPanel?.payment?.id === payment.id}
                                aria-label={`Open payment ${row.payee_name} ${payment.date} ${toAmountText(payment.amount_cents)}`}
                                title="Open this payment's bill"
                                onClick={() => openPayment(row.payee_id, cell.month, payment)}
                              >
                                <PaymentLine payment={payment} />
                              </button>
                            ))}
                            <button
                              type="button"
                              className="grid-cell-payment grid-cell-payment--all"
                              aria-pressed={isSelected && !billPanel?.payment}
                              aria-label={`Open ${row.payee_name} ${MONTH_NAMES_LONG[cell.month - 1]} ${grid.year}`}
                              onClick={() => selectCell(row.payee_id, cell.month)}
                            >
                              All payments
                            </button>
                          </div>
                        ) : (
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
                        )}
                        {monthBills.map((st) => (
                          <button
                            key={st.bill_id}
                            type="button"
                            className="bills-status-trigger"
                            aria-label={`Bill ${row.payee_name} ${MONTH_NAMES_LONG[cell.month - 1]} ${grid.year}${
                              monthBills.length > 1
                                ? ` ${st.statementDate ?? `#${st.bill_id}`}`
                                : ""
                            }`}
                            onClick={() => {
                              setBillPanel({
                                payeeId: row.payee_id,
                                month: cell.month,
                                billId: st.bill_id,
                              });
                              setMatchAllOpen(false);
                            }}
                          >
                            <BillStatusMarker status={st} />
                          </button>
                        ))}
                        {recurring ? (
                          <button
                            type="button"
                            className="bills-status-trigger"
                            aria-label={`Record payment ${row.payee_name} ${MONTH_NAMES_LONG[cell.month - 1]} ${grid.year}`}
                            title="Recurring bill with no matching payment: record one"
                            onClick={() => recordRecurring(recurring)}
                          >
                            <span
                              className={`bills-status bills-status--${recurring.overdue ? "overdue" : "due"}`}
                            >
                              <span aria-hidden="true">{recurring.overdue ? "!" : "\u25CB"}</span>
                              <span className="bills-status__label">
                                {recurring.overdue ? "Overdue" : "Due"}
                              </span>
                              {recurring.left_cents !== null ? (
                                <>
                                  {" "}
                                  <Money cents={recurring.left_cents} />
                                </>
                              ) : null}
                              <span className="bills-status__docs">{` ${recurring.due_date}`}</span>
                            </span>
                          </button>
                        ) : null}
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

          {billsRepo && (
            <div className="entity-actions-cell">
              {(() => {
                const monthBills = billsOfMonth(
                  statuses,
                  selectedCell.payeeId,
                  periodOf(year, selectedCell.month),
                );
                const open = (billId: number | null) => {
                  setBillPanel({
                    payeeId: selectedCell.payeeId,
                    month: selectedCell.month,
                    billId,
                  });
                  setMatchAllOpen(false);
                };
                if (monthBills.length <= 1) {
                  return <Button onClick={() => open(monthBills[0]?.bill_id ?? null)}>Bill</Button>;
                }
                return monthBills.map((st) => (
                  <Button
                    key={st.bill_id}
                    aria-label={`Bill ${st.statementDate ?? `#${st.bill_id}`}`}
                    onClick={() => open(st.bill_id)}
                  >
                    {`Bill ${st.statementDate ?? "(no statement date)"}`}
                  </Button>
                ));
              })()}
            </div>
          )}

          <form className="grid-cell-form" onSubmit={(event) => void handleAddPayment(event)}>
            <h3 className="grid-cell-form__title">Add payment</h3>
            {addError && (
              <InlineAlert tone="error" onDismiss={() => setAddError(null)}>
                {addError}
              </InlineAlert>
            )}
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

      {billsRepo && matchAllOpen && (
        <MatchAllView
          repos={repos}
          year={year}
          onChanged={() => {
            billChanged();
            setPanelVersion((v) => v + 1);
          }}
          onClose={() => setMatchAllOpen(false)}
        />
      )}

      {billsRepo && billPanel && grid && (
        <BillMonthPanel
          key={`${billPanel.payeeId}-${billPanel.month}-${billPanel.billId ?? "first"}-${billPanel.payment?.id ?? ""}-${year}-${panelVersion}`}
          repos={repos}
          payeeId={billPanel.payeeId}
          payeeName={
            grid.rows.find((r) => r.payee_id === billPanel.payeeId)?.payee_name ??
            billPanel.payeeName ??
            "Payee"
          }
          year={year}
          month={billPanel.month}
          billId={billPanel.billId ?? null}
          payment={billPanel.payment ?? null}
          onChanged={billChanged}
          onNotice={(message) => setStatus(message)}
          onUpload={(billId) =>
            setUploadTarget({
              payeeId: billPanel.payeeId,
              month: billPanel.month,
              billId: billId ?? billPanel.billId ?? null,
            })
          }
          onOpenBill={(billId) => setBillPanel({ ...billPanel, billId })}
          onPaymentLinked={(billId) => setBillPanel({ ...billPanel, billId, payment: null })}
          onBillDeleted={() => setBillPanel({ ...billPanel, billId: null, payment: null })}
          onClose={() => setBillPanel(null)}
        />
      )}

      {billsRepo && uploadTarget && (
        <BillUploadDialog
          repos={repos}
          initialPayeeId={uploadTarget.payeeId}
          initialYear={year}
          initialMonth={uploadTarget.month}
          initialBillId={uploadTarget.billId ?? null}
          onClose={() => setUploadTarget(null)}
          onSaved={(message, warning) => {
            setUploadTarget(null);
            billNotice(message, warning);
            billChanged();
            setPanelVersion((v) => v + 1);
          }}
          onChanged={() => {
            billChanged();
            setPanelVersion((v) => v + 1);
          }}
        />
      )}

      {billsRepo && wizardOpen && (
        <BackfillWizard
          repos={repos}
          onClose={() => setWizardOpen(false)}
          onImported={() => {
            billChanged();
            setPanelVersion((v) => v + 1);
          }}
        />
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
