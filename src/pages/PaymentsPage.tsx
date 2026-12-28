import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  Card,
  ConfirmDialog,
  DataTable,
  EmptyState,
  InlineAlert,
  Money,
  PageHeader,
  Spinner,
  type DataTableColumn,
  type DataTableSort,
  Toast,
} from "../components";
import { formatMonthYear } from "../components/date-utils";
import { parseCurrencyToCents } from "../ui-format";
import {
  PaymentsToolbar,
  type PaymentFilterState,
  type PaymentsPeriod,
} from "./payments/PaymentsToolbar";
import {
  DatabaseLockedError,
  ForeignKeyViolationError,
  DEFAULT_PAYMENT_SORT,
  ValidationError,
  applyPaymentQuery,
  deletePayment,
  monthWindow,
  type Account,
  type Category,
  type Payment,
  type Payee,
  type PaymentSort,
  type PaymentStatus,
  type DueBill,
  type Repositories,
  linkRecurringPayment,
} from "../core";
import { useAccountChangeSync } from "../account-changes";
import { useBookReadOnly } from "../book-access";
import {
  EditTransactionDialog,
  type NewPaymentPrefill,
} from "./transactions/EditTransactionDialog";
import { MoveSelectionBar } from "./categories/MoveSelectionBar";
import { BillMonthPanel } from "./bills/BillMonthPanel";
import { BillsToPay } from "./bills/BillsToPay";
import { useBillsToPay } from "./bills/bills-to-pay-data";
import { centsToInputText, todayIso } from "./bills/bill-ui-helpers";
import type { OpenPage } from "../modules/types";
import { useCategoryMove } from "./categories/useCategoryMove";

interface PaymentsPageProps {
  repos: Repositories;
  /** Opens another page (the Bills Grid, to upload a bill's file). */
  onOpenPage?: OpenPage;
  /** Page params; `recordPayment` opens quick add filled in (from the Dashboard's Bills to pay). */
  params?: { recordPayment?: unknown } | null;
}

function prefillFromParams(params: PaymentsPageProps["params"]): NewPaymentPrefill | undefined {
  const raw = params?.recordPayment;
  if (typeof raw !== "object" || raw === null) return undefined;
  const o = raw as Record<string, unknown>;
  if (typeof o.payeeName !== "string" || o.payeeName.trim() === "") return undefined;
  return {
    payeeName: o.payeeName,
    amountText: typeof o.amountText === "string" ? o.amountText : undefined,
    date: typeof o.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(o.date) ? o.date : undefined,
    payeeId: typeof o.payeeId === "number" ? o.payeeId : undefined,
    recurringBillId: typeof o.recurringBillId === "number" ? o.recurringBillId : undefined,
    period: typeof o.period === "string" && /^\d{4}-\d{2}$/.test(o.period) ? o.period : undefined,
  };
}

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

function buildEntityNameMap<T extends { id: number; name: string }>(
  items: T[],
): Map<number, string> {
  const pairs = items.map((item) => [item.id, item.name] as const);
  return new Map<number, string>(pairs);
}

const EMPTY_PAYMENT_FILTERS: PaymentFilterState = {
  search: "",
  accountId: "",
  categoryId: "",
  status: "",
  minText: "",
  maxText: "",
};

/** Inline error for an amount bound, or null when empty or valid. */
function amountBoundError(text: string): string | null {
  if (text.trim() === "") return null;
  return parseCurrencyToCents(text) === null ? "Enter an amount such as 45.67." : null;
}

function isReconciled(payment: Payment | undefined | null): boolean {
  return payment?.reconcile_state === "y";
}

function toOptionalId(text: string): number | null {
  const id = Number.parseInt(text, 10);
  return Number.isInteger(id) ? id : null;
}

export function PaymentsPage({ repos, onOpenPage, params = null }: PaymentsPageProps) {
  const hasBills = Boolean((repos as { bills?: Repositories["bills"] }).bills);
  /** The bill opened from "Bills to pay"; its dialog offers Find payment. */
  const [openBill, setOpenBill] = useState<{ bill: DueBill; billId: number } | null>(null);
  const [toPayVersion, setToPayVersion] = useState(0);
  const toPay = useBillsToPay(repos, toPayVersion);
  /** Values for the quick-add dialog when it was opened from a recurring bill. */
  const [prefill, setPrefill] = useState<NewPaymentPrefill | undefined>(() =>
    prefillFromParams(params),
  );
  const [loadState, setLoadState] = useState<"loading" | "idle">("loading");
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  const [payees, setPayees] = useState<Payee[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [payments, setPayments] = useState<Payment[]>([]);

  const [today] = useState(() => {
    const now = new Date();
    return { year: now.getFullYear(), month: now.getMonth() + 1 };
  });
  const [period, setPeriod] = useState<PaymentsPeriod>({ kind: "month", ...today });
  const [filters, setFilters] = useState<PaymentFilterState>(EMPTY_PAYMENT_FILTERS);
  const [sort, setSort] = useState<PaymentSort>(DEFAULT_PAYMENT_SORT);

  const [loadFailed, setLoadFailed] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<Payment | null>(null);

  /** The dialog: a payment id to edit, `null` for a new payment, `undefined` when closed. */
  const [dialogFor, setDialogFor] = useState<number | null | undefined>(() =>
    prefillFromParams(params) === undefined ? undefined : null,
  );
  const [seenParams, setSeenParams] = useState(params);
  if (params !== seenParams) {
    setSeenParams(params);
    const next = prefillFromParams(params);
    if (next !== undefined) {
      setPrefill(next);
      setDialogFor(null);
    }
  }

  const payeeNameById = useMemo(() => buildEntityNameMap(payees), [payees]);
  const accountNameById = useMemo(() => buildEntityNameMap(accounts), [accounts]);
  const categoryNameById = useMemo(() => buildEntityNameMap(categories), [categories]);

  // A custom range only queries once it is complete and ordered.
  const rangeFrom = period.kind === "range" ? period.from : "";
  const rangeTo = period.kind === "range" ? period.to : "";
  const monthYear = period.kind === "month" ? period.year : 0;
  const monthNumber = period.kind === "month" ? period.month : 0;
  const windowFrom = period.kind === "month" ? monthWindow(monthYear, monthNumber).from : rangeFrom;
  const windowTo = period.kind === "month" ? monthWindow(monthYear, monthNumber).to : rangeTo;
  const windowValid = windowFrom !== "" && windowTo !== "" && windowFrom <= windowTo;

  const loadToken = useRef(0);

  const reloadAll = useCallback(async () => {
    const token = ++loadToken.current;
    if (!windowValid) {
      setLoadState("idle");
      return;
    }
    setLoadState("loading");
    try {
      const [nextPayees, nextAccounts, nextCategories, nextPayments] = await Promise.all([
        repos.payees.list({ includeArchived: true }),
        repos.accounts.list({ includeArchived: true }),
        repos.categories.list({ includeArchived: true }),
        repos.payments.list({ from: windowFrom, to: windowTo }),
      ]);
      if (token !== loadToken.current) return; // a newer window was requested meanwhile
      setPayees(nextPayees);
      setAccounts(nextAccounts);
      setCategories(nextCategories);
      setPayments(nextPayments);
      setLoadFailed(false);
    } catch (e) {
      if (token !== loadToken.current) return;
      setLoadFailed(true);
      setError(toUiErrorMessage(e));
    } finally {
      if (token === loadToken.current) setLoadState("idle");
    }
  }, [repos, windowFrom, windowTo, windowValid]);
  // An account closed, renamed or reopened in another tab must not stay offered here.
  const notifyAccountChange = useAccountChangeSync(() => void reloadAll());
  const readOnly = useBookReadOnly();
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const categoryMove = useCategoryMove({
    repos,
    onChanged: async () => {
      setChecked(new Set());
      await reloadAll();
      notifyAccountChange();
    },
  });

  const sectionRef = useRef<HTMLElement | null>(null);
  const handleOpenQuickAdd = useCallback(() => {
    setError(null);
    setStatus(null);
    setPrefill(undefined);
    if (!readOnly) setDialogFor(null);
  }, [readOnly]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      if (cancelled) return;
      await reloadAll();
    })();
    return () => {
      cancelled = true;
    };
  }, [reloadAll]);

  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== "n" || event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        (target instanceof HTMLElement && target.isContentEditable)
      ) {
        return;
      }
      // The page stays mounted behind other tabs: only the visible one answers.
      const section = sectionRef.current;
      if (section === null || section.closest("[hidden], [inert]") !== null) return;
      if (dialogFor !== undefined || document.querySelector("dialog[open]") !== null) return;
      event.preventDefault();
      handleOpenQuickAdd();
    };
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, [handleOpenQuickAdd, dialogFor]);

  const [showClosedFilters, setShowClosedFilters] = useState(false);
  const accountOptions = useMemo(() => {
    const ids = new Set(payments.map((payment) => payment.account_id));
    return accounts.filter((account) => ids.has(account.id));
  }, [accounts, payments]);
  const categoryOptions = useMemo(() => {
    const ids = new Set(payments.flatMap((payment) => payment.category_id ?? []));
    return categories.filter((category) => ids.has(category.id));
  }, [categories, payments]);

  // A selection that is not listed for this period behaves as "All" (matches the select).
  const accountFilterId = accountOptions.some((a) => String(a.id) === filters.accountId)
    ? toOptionalId(filters.accountId)
    : null;
  const categoryFilterId = categoryOptions.some((c) => String(c.id) === filters.categoryId)
    ? toOptionalId(filters.categoryId)
    : null;
  const minCents =
    amountBoundError(filters.minText) === null ? parseCurrencyToCents(filters.minText) : null;
  const maxCents =
    amountBoundError(filters.maxText) === null ? parseCurrencyToCents(filters.maxText) : null;
  const filtersActive =
    filters.search.trim() !== "" ||
    accountFilterId !== null ||
    categoryFilterId !== null ||
    filters.status !== "" ||
    minCents !== null ||
    maxCents !== null;

  const visiblePayments = useMemo(
    () =>
      applyPaymentQuery(
        payments,
        {
          search: filters.search,
          accountId: accountFilterId,
          categoryId: categoryFilterId,
          status: (filters.status || null) as PaymentStatus | null,
          minCents,
          maxCents,
          sort,
        },
        {
          payee: (id) => payeeNameById.get(id) ?? "",
          account: (id) => accountNameById.get(id) ?? "",
          category: (id) => (id === null ? "" : (categoryNameById.get(id) ?? "")),
        },
      ),
    [
      payments,
      filters.search,
      filters.status,
      accountFilterId,
      categoryFilterId,
      minCents,
      maxCents,
      sort,
      payeeNameById,
      accountNameById,
      categoryNameById,
    ],
  );
  const totalCents = useMemo(
    () => visiblePayments.reduce((sum, payment) => sum + payment.amount_cents, 0),
    [visiblePayments],
  );
  // Only rows currently shown stay selected: a filter, period or data change prunes the rest.
  const checkedShown = useMemo(
    () => new Set(visiblePayments.map((p) => String(p.id)).filter((id) => checked.has(id))),
    [visiblePayments, checked],
  );
  if (checkedShown.size !== checked.size) setChecked(checkedShown);
  const checkedTotalCents = useMemo(
    () =>
      visiblePayments
        .filter((p) => checkedShown.has(String(p.id)))
        .reduce((sum, p) => sum + p.amount_cents, 0),
    [visiblePayments, checkedShown],
  );
  const periodLabel =
    period.kind === "month"
      ? formatMonthYear(period.year, period.month)
      : `${period.from || "…"} to ${period.to || "…"}`;

  function prepareEdit(payment: Payment) {
    setError(null);
    setStatus(null);
    setDialogFor(payment.id);
  }

  function handleDialogSaved(transactionId: number) {
    const wasNew = dialogFor === null;
    const target = wasNew ? prefill : undefined;
    setDialogFor(undefined);
    notifyAccountChange();
    setStatus(wasNew ? "Payment saved." : "Payment updated.");
    setPrefill(undefined);
    setToPayVersion((v) => v + 1);
    void reloadAll();
    if (
      target?.recurringBillId !== undefined &&
      target.payeeId !== undefined &&
      target.period !== undefined
    ) {
      // The payment is already saved; a link that fails only leaves the bill showing as due.
      void linkRecurringPayment(repos, transactionId, {
        recurringBillId: target.recurringBillId,
        payeeId: target.payeeId,
        period: target.period,
      })
        .catch(() => {
          setStatus(
            "Payment saved, but it could not be linked to the recurring bill, so the bill may still show as due.",
          );
        })
        .finally(() => {
          setToPayVersion((v) => v + 1);
          notifyAccountChange();
        });
    }
  }

  async function handleDelete(payment: Payment) {
    setPendingDelete(null);
    setError(null);
    setStatus(null);
    try {
      const deleted = await deletePayment(repos, payment.id);
      if (!deleted) {
        setError("Payment no longer exists. Refresh and try again.");
        return;
      }
      notifyAccountChange();
      setStatus("Payment deleted.");
      await reloadAll();
    } catch (e) {
      setError(toUiErrorMessage(e));
    }
  }

  const columns: Array<DataTableColumn<Payment>> = [
    {
      id: "date",
      header: "Date",
      width: "sm",
      cell: (payment) => payment.date,
      sortValue: (payment) => payment.date,
    },
    {
      id: "payee",
      header: "Payee",
      width: "lg",
      cell: (payment) => (
        <>
          {payeeNameById.get(payment.payee_id) ?? "(missing payee)"}
          {isReconciled(payment) && <span className="payments-badge">Reconciled</span>}
        </>
      ),
      sortValue: (payment) => payeeNameById.get(payment.payee_id) ?? "",
    },
    {
      id: "account",
      header: "Account",
      width: "md",
      cell: (payment) => accountNameById.get(payment.account_id) ?? "(missing account)",
      sortValue: (payment) => accountNameById.get(payment.account_id) ?? "",
    },
    {
      id: "category",
      header: "Category",
      width: "md",
      cell: (payment) =>
        payment.category_id === null
          ? "-"
          : (categoryNameById.get(payment.category_id) ?? "(missing category)"),
      sortValue: (payment) =>
        payment.category_id === null ? "" : (categoryNameById.get(payment.category_id) ?? ""),
    },
    {
      id: "amount",
      header: "Amount",
      width: "sm",
      align: "end",
      cell: (payment) => <Money cents={payment.amount_cents} />,
      sortValue: (payment) => payment.amount_cents,
    },
    { id: "memo", header: "Memo", width: "lg", cell: (payment) => payment.memo ?? "" },
    {
      id: "check_number",
      header: "Check #",
      width: "sm",
      cell: (payment) => payment.check_number ?? "",
      sortValue: (payment) => payment.check_number ?? null,
    },
    {
      id: "actions",
      header: "Actions",
      width: "md",
      cell: (payment) => {
        const reconciled = isReconciled(payment);
        const noteId = `payment-${payment.id}-locked`;
        return (
          <div className="entity-actions-cell">
            <Button size="sm" onClick={() => prepareEdit(payment)}>
              Edit
            </Button>
            <Button
              size="sm"
              variant="danger"
              disabled={reconciled}
              aria-describedby={reconciled ? noteId : undefined}
              title={reconciled ? "Reconciled payments cannot be deleted." : undefined}
              onClick={() => setPendingDelete(payment)}
            >
              Delete
            </Button>
            {reconciled && (
              <span id={noteId} className="ui-visually-hidden">
                Reconciled payments cannot be deleted. Un-reconcile it in the Register first.
              </span>
            )}
          </div>
        );
      },
    },
  ];

  const tableSort: DataTableSort = { columnId: sort.key, direction: sort.direction };
  function handleSortChange(next: DataTableSort | null) {
    if (next === null) {
      // Header clicks toggle the active column's direction (never "unsorted").
      setSort((current) => ({
        key: current.key,
        direction: current.direction === "asc" ? "desc" : "asc",
      }));
      return;
    }
    setSort({ key: next.columnId as PaymentSort["key"], direction: next.direction });
  }

  const emptyForFilters = payments.length > 0 && visiblePayments.length === 0;

  return (
    <section className="page payments-page" ref={sectionRef}>
      <PageHeader
        title="Payments"
        subtitle="Record and edit bill payments quickly. Press N to quick-add."
        actions={
          <Button variant="primary" onClick={handleOpenQuickAdd}>
            Quick add (N)
          </Button>
        }
      />

      <BillsToPay
        data={toPay}
        billActionLabel="Find payment"
        onOpenBill={(bill) => setOpenBill({ bill, billId: bill.bill_id })}
        onRecordPayment={(item) => {
          if (readOnly) return;
          setError(null);
          setStatus(null);
          const today = todayIso();
          setPrefill({
            payeeName: item.payee_name,
            amountText: centsToInputText(item.left_cents),
            date: today.slice(0, 7) === item.period ? today : item.due_date,
            payeeId: item.payee_id,
            recurringBillId:
              item.kind === "recurring" ? item.recurring.recurring_bill_id : undefined,
            period: item.period,
          });
          setDialogFor(null);
        }}
      />

      <Toast message={status} onDismiss={() => setStatus(null)} />
      {error && (
        <InlineAlert tone="error" onDismiss={() => setError(null)}>
          {error}
        </InlineAlert>
      )}
      {loadFailed && loadState === "idle" && (
        <div>
          <Button onClick={() => void reloadAll()}>Retry</Button>
        </div>
      )}
      {loadState === "loading" && <Spinner label="Refreshing payments…" />}

      <Card title="Payments">
        <PaymentsToolbar
          period={period}
          today={today}
          onPeriodChange={setPeriod}
          onCustomRange={() => {
            const window = monthWindow(
              period.kind === "month" ? period.year : today.year,
              period.kind === "month" ? period.month : today.month,
            );
            setPeriod({ kind: "range", ...window });
          }}
          filters={filters}
          onFiltersChange={setFilters}
          onClear={() => setFilters(EMPTY_PAYMENT_FILTERS)}
          minError={amountBoundError(filters.minText)}
          maxError={amountBoundError(filters.maxText)}
          accountOptions={accountOptions}
          categoryOptions={categoryOptions}
          showClosed={showClosedFilters}
          onShowClosedChange={setShowClosedFilters}
        />
        {windowValid && (
          <>
            <p className="payments-summary" aria-live="polite">
              {visiblePayments.length} {visiblePayments.length === 1 ? "payment" : "payments"} ·{" "}
              <Money cents={totalCents} />
            </p>
            {!readOnly && (
              <MoveSelectionBar
                count={checkedShown.size}
                totalCents={checkedTotalCents}
                onMove={() =>
                  categoryMove.openMove({
                    // A payment's id is its transaction's id.
                    transactionIds: [...checkedShown].map(Number),
                  })
                }
                onClear={() => setChecked(new Set())}
              />
            )}
            <DataTable
              aria-label="Payments"
              columns={columns}
              rows={visiblePayments}
              getRowId={(payment) => String(payment.id)}
              {...(readOnly
                ? {}
                : {
                    checkedIds: checkedShown,
                    onCheckedChange: setChecked,
                    checkLabel: (payment: Payment) =>
                      `Select payment on ${payment.date} to ${payeeNameById.get(payment.payee_id) ?? "payee"}`,
                  })}
              zebra
              sort={tableSort}
              onSortChange={handleSortChange}
              emptyState={
                loadState === "loading" ? undefined : emptyForFilters ||
                  (filtersActive && payments.length > 0) ? (
                  <EmptyState
                    title="No payments match these filters."
                    action={
                      <Button onClick={() => setFilters(EMPTY_PAYMENT_FILTERS)}>
                        Clear filters
                      </Button>
                    }
                  />
                ) : (
                  <EmptyState
                    title={`No payments in ${periodLabel}.`}
                    description="Record a payment to see it listed here."
                    action={
                      <Button variant="primary" onClick={handleOpenQuickAdd}>
                        Add your first payment
                      </Button>
                    }
                  />
                )
              }
            />
          </>
        )}
      </Card>

      {categoryMove.element}
      {dialogFor !== undefined && (
        <EditTransactionDialog
          repos={repos}
          transactionId={dialogFor}
          requirePayee
          initialPayment={dialogFor === null ? prefill : undefined}
          onClose={() => {
            setDialogFor(undefined);
            setPrefill(undefined);
          }}
          onSaved={handleDialogSaved}
        />
      )}
      <ConfirmDialog
        open={pendingDelete !== null}
        title="Delete payment"
        message="Delete this payment? This cannot be undone."
        confirmLabel="Delete payment"
        tone="danger"
        onConfirm={() => {
          if (pendingDelete) void handleDelete(pendingDelete);
        }}
        onCancel={() => setPendingDelete(null)}
      />
      {hasBills && openBill && (
        <BillMonthPanel
          key={openBill.billId}
          repos={repos}
          payeeId={openBill.bill.payee_id}
          payeeName={openBill.bill.payee_name}
          year={Number(openBill.bill.period.slice(0, 4))}
          month={Number(openBill.bill.period.slice(5, 7))}
          billId={openBill.billId}
          onChanged={() => {
            setToPayVersion((v) => v + 1);
            void reloadAll();
          }}
          onNotice={(message) => setStatus(message)}
          onUpload={(billId) => {
            const { bill } = openBill;
            setOpenBill(null);
            onOpenPage?.("bills", {
              openBill: {
                billId: billId ?? bill.bill_id,
                payeeId: bill.payee_id,
                payeeName: bill.payee_name,
                period: bill.period,
              },
            });
          }}
          onOpenBill={(billId) => setOpenBill({ ...openBill, billId })}
          onPaymentLinked={(billId) => setOpenBill({ ...openBill, billId })}
          onBillDeleted={() => setOpenBill(null)}
          onClose={() => setOpenBill(null)}
        />
      )}
    </section>
  );
}
