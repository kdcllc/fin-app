import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  Button,
  Card,
  ConfirmDialog,
  DataTable,
  EmptyState,
  DateInput,
  Field,
  InlineAlert,
  Money,
  PageHeader,
  Select,
  Spinner,
  TextInput,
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
  buildQuickAddDraft,
  createManualPayment,
  deletePayment,
  formatLocalIsoDate,
  monthWindow,
  resolvePayeeDefaults,
  updateManualPayment,
  type Account,
  type Category,
  type Payment,
  type Payee,
  type PaymentSort,
  type PaymentStatus,
  type Repositories,
} from "../core";
import { useAccountChangeSync } from "../account-changes";
import { useBookReadOnly } from "../book-access";
import { MoveSelectionBar } from "./categories/MoveSelectionBar";
import { useCategoryMove } from "./categories/useCategoryMove";

interface PaymentsPageProps {
  repos: Repositories;
}

interface PaymentFormState {
  payeeId: string;
  accountId: string;
  categoryId: string;
  date: string;
  amountText: string;
  memo: string;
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

function centsToAmountInput(amountCents: number): string {
  const sign = amountCents < 0 ? "-" : "";
  const abs = Math.abs(amountCents);
  const dollars = Math.floor(abs / 100);
  const cents = (abs % 100).toString().padStart(2, "0");
  return `${sign}${dollars}.${cents}`;
}

function toSelectId(value: number | null): string {
  return value === null ? "" : String(value);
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

const RECONCILED_HINT = "Reconciled — only the category, payee and memo can change.";

function isReconciled(payment: Payment | undefined | null): boolean {
  return payment?.reconcile_state === "y";
}

function toOptionalId(text: string): number | null {
  const id = Number.parseInt(text, 10);
  return Number.isInteger(id) ? id : null;
}

function makeCreateForm(now: Date): PaymentFormState {
  return {
    payeeId: "",
    accountId: "",
    categoryId: "",
    date: formatLocalIsoDate(now),
    amountText: "",
    memo: "",
  };
}

export function PaymentsPage({ repos }: PaymentsPageProps) {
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

  const [isFormOpen, setIsFormOpen] = useState(false);
  const [editingPaymentId, setEditingPaymentId] = useState<number | null>(null);
  const [formState, setFormState] = useState<PaymentFormState>(makeCreateForm(new Date()));

  const payeeSelectRef = useRef<HTMLSelectElement | null>(null);

  const payeeNameById = useMemo(() => buildEntityNameMap(payees), [payees]);
  const accountNameById = useMemo(() => buildEntityNameMap(accounts), [accounts]);
  const categoryNameById = useMemo(() => buildEntityNameMap(categories), [categories]);

  /** A payee's closed default account or category is never filled in for a new payment. */
  const openAccountId = (id: number | null): number | null =>
    id !== null && accounts.some((account) => account.id === id && !account.archived) ? id : null;
  const openCategoryId = (id: number | null): number | null =>
    id !== null && categories.some((category) => category.id === id && !category.archived)
      ? id
      : null;
  const activePayees = useMemo(() => payees.filter((payee) => !payee.archived), [payees]);

  const isEditing = editingPaymentId !== null;
  const editingPayment = isEditing
    ? payments.find((payment) => payment.id === editingPaymentId)
    : undefined;
  const editingReconciled = isReconciled(editingPayment);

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

  const handleOpenQuickAdd = useCallback(async () => {
    setError(null);
    setStatus(null);
    setEditingPaymentId(null);

    const firstPayee = activePayees[0] ?? null;
    if (!firstPayee) {
      setFormState(makeCreateForm(new Date()));
      setIsFormOpen(true);
      return;
    }

    try {
      const draft = await buildQuickAddDraft(repos, firstPayee.id);
      setFormState({
        payeeId: String(draft.payee_id ?? ""),
        accountId: toSelectId(openAccountId(draft.account_id)),
        categoryId: toSelectId(openCategoryId(draft.category_id)),
        date: draft.date,
        amountText: "",
        memo: draft.memo,
      });
      setIsFormOpen(true);
    } catch (e) {
      setError(toUiErrorMessage(e));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePayees, repos, accounts, categories]);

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
    if (!isFormOpen) return;
    payeeSelectRef.current?.focus();
  }, [isFormOpen, editingPaymentId]);

  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      const target = event.target;
      const isTypingTarget =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement;

      if (event.key.toLowerCase() === "n" && !event.ctrlKey && !event.metaKey && !event.altKey) {
        if (isTypingTarget) return;
        event.preventDefault();
        setError(null);
        setStatus(null);
        void handleOpenQuickAdd();
        return;
      }

      if (event.key === "Escape" && isFormOpen) {
        event.preventDefault();
        setIsFormOpen(false);
        setEditingPaymentId(null);
      }
    };

    window.addEventListener("keydown", listener);
    return () => {
      window.removeEventListener("keydown", listener);
    };
  }, [handleOpenQuickAdd, isFormOpen]);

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

  async function handlePayeeChange(payeeIdText: string) {
    setError(null);
    const payeeId = Number.parseInt(payeeIdText, 10);
    if (!Number.isInteger(payeeId)) {
      setFormState((current) => ({ ...current, payeeId: "", accountId: "", categoryId: "" }));
      return;
    }

    if (editingReconciled) {
      // The account is locked on a reconciled payment, so do not apply payee defaults.
      setFormState((current) => ({ ...current, payeeId: String(payeeId) }));
      return;
    }

    try {
      const defaults = await resolvePayeeDefaults(repos, payeeId);
      setFormState((current) => ({
        ...current,
        payeeId: String(defaults.payee_id),
        accountId: toSelectId(openAccountId(defaults.account_id)),
        categoryId: toSelectId(openCategoryId(defaults.category_id)),
      }));
    } catch (e) {
      setError(toUiErrorMessage(e));
    }
  }

  function prepareEdit(payment: Payment) {
    setError(null);
    setStatus(null);
    setEditingPaymentId(payment.id);
    setFormState({
      payeeId: String(payment.payee_id),
      accountId: String(payment.account_id),
      categoryId: toSelectId(payment.category_id),
      date: payment.date,
      amountText: centsToAmountInput(payment.amount_cents),
      memo: payment.memo ?? "",
    });
    setIsFormOpen(true);
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setStatus(null);

    const payeeId = Number.parseInt(formState.payeeId, 10);
    const accountId = Number.parseInt(formState.accountId, 10);
    const categoryId =
      formState.categoryId === "" ? null : Number.parseInt(formState.categoryId, 10);
    const amountCents = parseCurrencyToCents(formState.amountText);

    if (amountCents === null) {
      setError("Enter amount as currency (for example: 45.67).");
      return;
    }

    try {
      if (isEditing && editingPaymentId !== null) {
        const updated = await updateManualPayment(repos, editingPaymentId, {
          payee_id: payeeId,
          account_id: accountId,
          category_id: categoryId,
          date: formState.date,
          amount_cents: amountCents,
          memo: formState.memo,
        });
        if (!updated) {
          setError("Payment no longer exists. Refresh and try again.");
          return;
        }
        setStatus("Payment updated.");
      } else {
        await createManualPayment(repos, {
          payee_id: payeeId,
          account_id: accountId,
          category_id: categoryId,
          date: formState.date,
          amount_cents: amountCents,
          memo: formState.memo,
        });
        setStatus("Payment saved.");
      }

      await reloadAll();
      setIsFormOpen(false);
      setEditingPaymentId(null);
      setFormState(makeCreateForm(new Date()));
    } catch (e) {
      setError(toUiErrorMessage(e));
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
    <section className="page payments-page">
      <PageHeader
        title="Payments"
        subtitle="Record and edit bill payments quickly. Press N to quick-add."
        actions={
          <Button variant="primary" onClick={() => void handleOpenQuickAdd()}>
            Quick add (N)
          </Button>
        }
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

      {isFormOpen && (
        <Card title={isEditing ? "Edit payment" : "Record payment"}>
          <form className="payment-form" onSubmit={(event) => void handleSubmit(event)}>
            {editingReconciled && (
              <p className="payment-form__hint" role="note">
                {RECONCILED_HINT}
              </p>
            )}
            <Field label="Payee">
              <Select
                ref={payeeSelectRef}
                value={formState.payeeId}
                onChange={(event) => {
                  const { value } = event.currentTarget;
                  void handlePayeeChange(value);
                }}
              >
                <option value="">Select payee</option>
                {activePayees.map((payee) => (
                  <option key={payee.id} value={payee.id}>
                    {payee.name}
                  </option>
                ))}
              </Select>
            </Field>

            <Field label="Account">
              <Select
                value={formState.accountId}
                disabled={editingReconciled}
                onChange={(event) => {
                  const { value } = event.currentTarget;
                  setFormState((current) => ({ ...current, accountId: value }));
                }}
              >
                <option value="">Select account</option>
                {accounts
                  .filter(
                    (account) => !account.archived || String(account.id) === formState.accountId,
                  )
                  .map((account) => (
                    <option key={account.id} value={account.id}>
                      {account.name}
                      {account.archived ? " (closed)" : ""}
                    </option>
                  ))}
              </Select>
            </Field>

            <Field label="Category">
              <Select
                value={formState.categoryId}
                onChange={(event) => {
                  const { value } = event.currentTarget;
                  setFormState((current) => ({ ...current, categoryId: value }));
                }}
              >
                <option value="">(none)</option>
                {categories
                  .filter(
                    (category) =>
                      !category.archived || String(category.id) === formState.categoryId,
                  )
                  .map((category) => (
                    <option key={category.id} value={category.id}>
                      {category.name}
                      {category.archived ? " (closed)" : ""}
                    </option>
                  ))}
              </Select>
            </Field>

            <Field label="Date">
              <DateInput
                value={formState.date}
                disabled={editingReconciled}
                onChange={(value) => setFormState((current) => ({ ...current, date: value }))}
              />
            </Field>

            <Field label="Amount">
              <TextInput
                value={formState.amountText}
                disabled={editingReconciled}
                inputMode="decimal"
                placeholder="0.00"
                onChange={(event) => {
                  const { value } = event.currentTarget;
                  setFormState((current) => ({ ...current, amountText: value }));
                }}
              />
            </Field>

            <Field label="Memo (optional)">
              <TextInput
                value={formState.memo}
                onChange={(event) => {
                  const { value } = event.currentTarget;
                  setFormState((current) => ({ ...current, memo: value }));
                }}
              />
            </Field>

            <div className="payment-form-actions">
              <Button type="submit" variant="primary">
                {isEditing ? "Save payment" : "Save"}
              </Button>
              <Button
                onClick={() => {
                  setIsFormOpen(false);
                  setEditingPaymentId(null);
                }}
              >
                Cancel
              </Button>
            </div>
          </form>
        </Card>
      )}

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
                      <Button variant="primary" onClick={() => void handleOpenQuickAdd()}>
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
    </section>
  );
}
