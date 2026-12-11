import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import {
  Button,
  Card,
  ConfirmDialog,
  DataTable,
  EmptyState,
  Field,
  InlineAlert,
  Money,
  PageHeader,
  Select,
  Skeleton,
  StatCard,
  TextInput,
  type DataTableColumn,
} from "../components";
import { parseCurrencyToCents } from "../ui-format";
import {
  DatabaseLockedError,
  ForeignKeyViolationError,
  ValidationError,
  dismissRecurringBillSuggestion,
  getRecurringBillSuggestions,
  formatLocalIsoDate,
  getRecurringDashboardMonth,
  receivablesSummary,
  type BillFrequency,
  type RecurringBill,
  type RecurringBillSuggestion,
  type ReceivablesSummary,
  type RecurringDashboardMonth,
  type Repositories,
} from "../core";
import type { BusinessPageProps } from "../shell/pages";

interface DashboardPageProps {
  repos: Repositories;
  initialYear?: number;
  initialMonth?: number;
  /** Navigate to another page (used by the Business summary card). */
  onOpenPage?: BusinessPageProps["onOpenPage"];
}

interface RecurringFormState {
  payeeIdText: string;
  frequency: BillFrequency;
  dueDayText: string;
  expectedAmountText: string;
}

interface SuggestionDraft {
  frequency: BillFrequency;
  dueDayText: string;
  expectedAmountText: string;
}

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
    return "A selected payee is no longer available. Refresh and try again.";
  }
  if (error instanceof DatabaseLockedError) {
    return "Database is locked by another program — most likely an external SQLite tool (for example the sqlite3 CLI or DB Browser) has this book file open. Close it, then try again.";
  }
  return error instanceof Error ? error.message : String(error);
}

function toAmountText(amountCents: number): string {
  const sign = amountCents < 0 ? "-" : "";
  const abs = Math.abs(amountCents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

function ExpectedAmount({ cents }: { cents: number | null }) {
  if (cents === null) return <>Variable</>;
  return <Money cents={cents} tone="none" />;
}

type StatusKind = "due" | "paid" | "overdue";

const STATUS_LABEL: Record<StatusKind, string> = {
  due: "Due",
  paid: "Paid",
  overdue: "Overdue",
};

function StatusBadge({ kind }: { kind: StatusKind }) {
  return <span className={`dashboard-badge dashboard-badge--${kind}`}>{STATUS_LABEL[kind]}</span>;
}

function parsePositiveInt(input: string): number | null {
  if (!/^\d+$/.test(input.trim())) return null;
  const parsed = Number.parseInt(input, 10);
  return Number.isInteger(parsed) ? parsed : null;
}

function buildRecurringFormFromBill(bill: RecurringBill): RecurringFormState {
  return {
    payeeIdText: String(bill.payee_id),
    frequency: bill.frequency,
    dueDayText: String(bill.due_day),
    expectedAmountText:
      bill.expected_amount_cents === null ? "" : toAmountText(bill.expected_amount_cents),
  };
}

function emptyRecurringForm(): RecurringFormState {
  return {
    payeeIdText: "",
    frequency: "monthly",
    dueDayText: "1",
    expectedAmountText: "",
  };
}

const FREQUENCY_OPTIONS = (
  <>
    <option value="monthly">Monthly</option>
    <option value="quarterly">Quarterly</option>
    <option value="annual">Annual</option>
  </>
);

function suggestionKey(suggestion: RecurringBillSuggestion): string {
  return `${suggestion.payee_id}|${suggestion.frequency}|${suggestion.due_day}|${suggestion.expected_amount_cents ?? "null"}|${suggestion.anchor_month}|${suggestion.anchor_phase}`;
}

function isValidYear(value: number | undefined): value is number {
  return value !== undefined && Number.isInteger(value) && value >= 1900 && value <= 2200;
}

export function DashboardPage({
  repos,
  initialYear,
  initialMonth,
  onOpenPage,
}: DashboardPageProps) {
  const now = new Date();
  const [year, setYear] = useState(isValidYear(initialYear) ? initialYear : now.getFullYear());
  const [yearText, setYearText] = useState(String(year));
  const yearInvalid = !isValidYear(Number(yearText)) || !/^\d+$/.test(yearText.trim());
  const [month, setMonth] = useState(initialMonth ?? now.getMonth() + 1);
  const [toleranceText, setToleranceText] = useState("500");

  const [dismissTarget, setDismissTarget] = useState<RecurringBillSuggestion | null>(null);
  const [loadState, setLoadState] = useState<"loading" | "idle">("loading");
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  const [dashboard, setDashboard] = useState<RecurringDashboardMonth | null>(null);
  const [recurringBills, setRecurringBills] = useState<RecurringBill[]>([]);
  const [payees, setPayees] = useState<Array<{ id: number; name: string; archived: boolean }>>([]);
  const [suggestions, setSuggestions] = useState<RecurringBillSuggestion[]>([]);

  const [editingRecurringId, setEditingRecurringId] = useState<number | null>(null);
  const [recurringForm, setRecurringForm] = useState<RecurringFormState>(emptyRecurringForm);

  const [pendingDeleteId, setPendingDeleteId] = useState<number | null>(null);

  const [editingSuggestionKey, setEditingSuggestionKey] = useState<string | null>(null);
  const [suggestionDrafts, setSuggestionDrafts] = useState<Record<string, SuggestionDraft>>({});

  const [receivables, setReceivables] = useState<ReceivablesSummary | null>(null);

  useEffect(() => {
    // Partial repository stubs (no business tables) or any failure: hide the card, no error UI.
    if (!repos.businesses || !repos.invoicePayments || !repos.invoices) return;
    let cancelled = false;
    void receivablesSummary(repos, null, formatLocalIsoDate(new Date()))
      .then((summary) => {
        if (!cancelled) setReceivables(summary);
      })
      .catch(() => {
        if (!cancelled) setReceivables(null);
      });
    return () => {
      cancelled = true;
    };
  }, [repos]);

  const activePayees = useMemo(() => payees.filter((payee) => !payee.archived), [payees]);
  const payeeNameById = useMemo(
    () => new Map(payees.map((payee) => [payee.id, payee.name] as const)),
    [payees],
  );

  const refreshData = useCallback(async () => {
    const toleranceCents = parsePositiveInt(toleranceText);
    if (toleranceCents === null) {
      setError("Tolerance must be a whole number of cents (for example 500). ");
      setLoadState("idle");
      return;
    }

    setLoadState("loading");
    try {
      const [nextDashboard, nextRecurringBills, nextPayees, nextSuggestions] = await Promise.all([
        getRecurringDashboardMonth(repos, { year, month, toleranceCents }),
        repos.recurringBills.list(),
        repos.payees.list({ includeArchived: true }),
        getRecurringBillSuggestions(repos),
      ]);
      setDashboard(nextDashboard);
      setRecurringBills(nextRecurringBills);
      setPayees(nextPayees);
      setSuggestions(nextSuggestions);
      setError(null);
    } catch (e) {
      setDashboard(null);
      setError(toUiErrorMessage(e));
    } finally {
      setLoadState("idle");
    }
  }, [repos, year, month, toleranceText]);

  useEffect(() => {
    const timeoutId = setTimeout(() => {
      void refreshData();
    }, 0);

    return () => {
      clearTimeout(timeoutId);
    };
  }, [refreshData]);

  async function handleRecurringSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const payeeId = parsePositiveInt(recurringForm.payeeIdText);
    const dueDay = parsePositiveInt(recurringForm.dueDayText);
    if (payeeId === null) {
      setError("Choose a payee for the recurring bill.");
      return;
    }
    if (dueDay === null || dueDay < 1 || dueDay > 31) {
      setError("Due day must be from 1 to 31.");
      return;
    }

    const expectedAmountCents =
      recurringForm.expectedAmountText.trim().length === 0
        ? null
        : parseCurrencyToCents(recurringForm.expectedAmountText);
    if (recurringForm.expectedAmountText.trim().length > 0 && expectedAmountCents === null) {
      setError("Expected amount must be valid currency (for example 125.00). ");
      return;
    }

    try {
      if (editingRecurringId === null) {
        await repos.recurringBills.insert({
          payee_id: payeeId,
          frequency: recurringForm.frequency,
          due_day: dueDay,
          expected_amount_cents: expectedAmountCents,
        });
        setStatus("Recurring bill created.");
      } else {
        await repos.recurringBills.update(editingRecurringId, {
          payee_id: payeeId,
          frequency: recurringForm.frequency,
          due_day: dueDay,
          expected_amount_cents: expectedAmountCents,
        });
        setStatus("Recurring bill updated.");
      }
      setEditingRecurringId(null);
      setRecurringForm(emptyRecurringForm());
      await refreshData();
    } catch (e) {
      setError(toUiErrorMessage(e));
    }
  }

  async function handleDeleteRecurring(id: number) {
    setPendingDeleteId(null);
    try {
      const deleted = await repos.recurringBills.delete(id);
      if (!deleted) {
        setError("Recurring bill no longer exists. Refresh and try again.");
        return;
      }
      setStatus("Recurring bill deleted.");
      if (editingRecurringId === id) {
        setEditingRecurringId(null);
        setRecurringForm(emptyRecurringForm());
      }
      await refreshData();
    } catch (e) {
      setError(toUiErrorMessage(e));
    }
  }

  async function handleToggleRecurringActive(bill: RecurringBill) {
    try {
      await repos.recurringBills.update(bill.id, { active: !bill.active });
      setStatus(bill.active ? "Recurring bill archived." : "Recurring bill re-activated.");
      await refreshData();
    } catch (e) {
      setError(toUiErrorMessage(e));
    }
  }

  async function handleAcceptSuggestion(
    suggestion: RecurringBillSuggestion,
    draft?: SuggestionDraft,
  ) {
    const frequency = draft?.frequency ?? suggestion.frequency;
    const dueDay = draft ? parsePositiveInt(draft.dueDayText) : suggestion.due_day;
    if (dueDay === null || dueDay < 1 || dueDay > 31) {
      setError("Suggestion due day must be from 1 to 31.");
      return;
    }

    const expectedAmountCents =
      draft && draft.expectedAmountText.trim().length === 0
        ? null
        : draft
          ? parseCurrencyToCents(draft.expectedAmountText)
          : suggestion.expected_amount_cents;
    if (draft && draft.expectedAmountText.trim().length > 0 && expectedAmountCents === null) {
      setError("Suggestion expected amount must be valid currency.");
      return;
    }

    const anchorMonth = frequency === "monthly" ? 1 : suggestion.anchor_month;
    const anchorPhase =
      frequency === "monthly"
        ? 1
        : frequency === "quarterly"
          ? suggestion.anchor_phase
          : ((anchorMonth - 1) % 3) + 1;

    try {
      await repos.recurringBills.insert({
        payee_id: suggestion.payee_id,
        frequency,
        due_day: dueDay,
        expected_amount_cents: expectedAmountCents,
        anchor_month: anchorMonth,
        anchor_phase: anchorPhase,
      });
      setStatus(`Accepted recurring suggestion for ${suggestion.payee_name}.`);
      setEditingSuggestionKey(null);
      await refreshData();
    } catch (e) {
      setError(toUiErrorMessage(e));
    }
  }

  async function handleDismissSuggestion(suggestion: RecurringBillSuggestion) {
    try {
      await dismissRecurringBillSuggestion(repos, suggestion);
      setStatus(`Dismissed recurring suggestion for ${suggestion.payee_name}.`);
      await refreshData();
    } catch (e) {
      setError(toUiErrorMessage(e));
    }
  }

  const recurringColumns: Array<DataTableColumn<RecurringBill>> = [
    {
      id: "payee",
      header: "Payee",
      width: "lg",
      cell: (bill) => payeeNameById.get(bill.payee_id) ?? `Payee ${bill.payee_id}`,
    },
    { id: "frequency", header: "Frequency", width: "sm", cell: (bill) => bill.frequency },
    { id: "due-day", header: "Due day", width: "xs", align: "end", cell: (bill) => bill.due_day },
    {
      id: "expected",
      header: "Expected amount",
      width: "md",
      align: "end",
      cell: (bill) => <ExpectedAmount cents={bill.expected_amount_cents} />,
    },
    {
      id: "status",
      header: "Status",
      width: "sm",
      cell: (bill) => (bill.active ? "Active" : "Archived"),
    },
    {
      id: "actions",
      header: "Actions",
      width: "lg",
      cell: (bill) => (
        <div className="entity-actions-cell">
          <Button
            size="sm"
            onClick={() => {
              setEditingRecurringId(bill.id);
              setRecurringForm(buildRecurringFormFromBill(bill));
            }}
          >
            Edit
          </Button>
          <Button size="sm" onClick={() => void handleToggleRecurringActive(bill)}>
            {bill.active ? "Archive" : "Activate"}
          </Button>
          <Button size="sm" variant="danger" onClick={() => setPendingDeleteId(bill.id)}>
            Delete
          </Button>
        </div>
      ),
    },
  ];

  return (
    <section className="page dashboard-page">
      <PageHeader
        title="Dashboard"
        subtitle="Due this month, paid, overdue, and recurring bill suggestions."
        actions={
          <div className="dashboard-filters">
            <Field
              label="Year"
              error={yearInvalid ? "Enter a year between 1900 and 2200" : undefined}
            >
              <TextInput
                aria-label="Dashboard year"
                inputMode="numeric"
                autoComplete="off"
                value={yearText}
                onChange={(event) => {
                  const text = event.currentTarget.value;
                  setYearText(text);
                  const next = Number(text.trim());
                  if (/^\d+$/.test(text.trim()) && isValidYear(next)) setYear(next);
                }}
              />
            </Field>
            <Field label="Month">
              <Select
                aria-label="Dashboard month"
                value={String(month)}
                onChange={(event) => {
                  setMonth(Number.parseInt(event.currentTarget.value, 10));
                }}
              >
                {MONTH_NAMES_LONG.map((name, index) => (
                  <option key={name} value={String(index + 1)}>
                    {name}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Amount tolerance (cents)">
              <TextInput
                aria-label="Amount tolerance"
                inputMode="numeric"
                autoComplete="off"
                value={toleranceText}
                onChange={(event) => setToleranceText(event.currentTarget.value)}
              />
            </Field>
            <Button
              aria-disabled={loadState === "loading" || undefined}
              onClick={() => {
                if (loadState !== "loading") void refreshData();
              }}
            >
              Refresh
            </Button>
          </div>
        }
      />

      {status && <InlineAlert tone="success">{status}</InlineAlert>}
      {error && <InlineAlert tone="error">{error}</InlineAlert>}
      {receivables !== null &&
        repos.businesses &&
        repos.invoicePayments &&
        repos.invoices &&
        (receivables.open_count > 0 || receivables.unmatched_deposit_count > 0) && (
          <Card
            title="Accounts receivable"
            actions={
              onOpenPage ? (
                <Button size="sm" onClick={() => onOpenPage("receivables")}>
                  Open Receivables
                </Button>
              ) : undefined
            }
          >
            <section className="dashboard-kpis" aria-label="Accounts receivable summary">
              <StatCard
                label="Overdue receivables"
                value={<Money cents={receivables.overdue_cents} tone="none" />}
                delta={
                  receivables.overdue_count > 0
                    ? `${receivables.overdue_count} overdue invoice${receivables.overdue_count === 1 ? "" : "s"}`
                    : undefined
                }
                tone={receivables.overdue_count > 0 ? "negative" : "neutral"}
              />
              <StatCard
                label="Open receivables"
                value={<Money cents={receivables.open_cents} tone="none" />}
                delta={`${receivables.open_count} open invoice${receivables.open_count === 1 ? "" : "s"}`}
              />
              <StatCard label="Unmatched deposits" value={receivables.unmatched_deposit_count} />
            </section>
          </Card>
        )}

      {loadState === "loading" && (
        <div role="status" className="dashboard-loading">
          <Skeleton size="full" />
          <span>Loading dashboard…</span>
        </div>
      )}

      {loadState === "idle" && error && (
        <div>
          <Button onClick={() => void refreshData()}>Retry</Button>
        </div>
      )}

      {loadState === "idle" && !error && dashboard && (
        <>
          <section className="dashboard-kpis" aria-label="Dashboard summary">
            <StatCard label="Due" value={dashboard.due.length} />
            <StatCard label="Paid" value={dashboard.paid.length} tone="positive" />
            <StatCard
              label="Overdue"
              value={dashboard.overdue.length}
              delta={dashboard.overdue.length > 0 ? "Needs attention" : undefined}
              tone="negative"
            />
            <StatCard
              label="Month to date spent"
              value={<Money cents={dashboard.month_to_date_spent_cents} tone="none" />}
            />
          </section>

          {dashboard.warnings.length > 0 && (
            <InlineAlert tone="warning" title="Warnings">
              <ul className="dashboard-warnings">
                {dashboard.warnings.map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
            </InlineAlert>
          )}

          <section className="dashboard-lists" aria-label="Recurring status lists">
            <Card title="Due this month">
              {dashboard.due.length === 0 ? (
                <EmptyState title="No unpaid bills are currently due this month." />
              ) : (
                <ul className="dashboard-status-list">
                  {dashboard.due.map((item) => (
                    <li key={item.recurring_bill_id}>
                      <StatusBadge kind="due" />
                      <span>
                        {item.payee_name} due {item.due_date} ({item.frequency}, expected{" "}
                        <ExpectedAmount cents={item.expected_amount_cents} />)
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </Card>

            <Card title="Paid this month">
              {dashboard.paid.length === 0 ? (
                <EmptyState title="No recurring bills have been matched yet this month." />
              ) : (
                <ul className="dashboard-status-list">
                  {dashboard.paid.map((item) => (
                    <li key={item.recurring_bill_id}>
                      <StatusBadge kind="paid" />
                      <span>
                        {item.payee_name} matched{" "}
                        <ExpectedAmount cents={item.matched_amount_cents} /> for due date{" "}
                        {item.due_date}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </Card>

            <Card title="Overdue">
              {dashboard.overdue.length === 0 ? (
                <EmptyState title="No overdue recurring bills for this month." />
              ) : (
                <ul className="dashboard-status-list">
                  {dashboard.overdue.map((item) => (
                    <li key={item.recurring_bill_id}>
                      <StatusBadge kind="overdue" />
                      <span>
                        {item.payee_name} overdue since {item.due_date} ({item.frequency}, expected{" "}
                        <ExpectedAmount cents={item.expected_amount_cents} />)
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          </section>
        </>
      )}

      <Card title="Manage recurring bills">
        {activePayees.length === 0 && (
          <p className="muted">
            No active payees found. Create a payee before adding recurring bills.
          </p>
        )}
        <form
          className="dashboard-recurring-form"
          onSubmit={(event) => void handleRecurringSubmit(event)}
        >
          <Field label="Payee">
            <Select
              aria-label="Recurring payee"
              value={recurringForm.payeeIdText}
              onChange={(event) => {
                const { value } = event.currentTarget;
                setRecurringForm((current) => ({ ...current, payeeIdText: value }));
              }}
            >
              <option value="">Choose payee</option>
              {activePayees.map((payee) => (
                <option key={payee.id} value={String(payee.id)}>
                  {payee.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Frequency">
            <Select
              aria-label="Recurring frequency"
              value={recurringForm.frequency}
              onChange={(event) => {
                const { value } = event.currentTarget;
                setRecurringForm((current) => ({
                  ...current,
                  frequency: value as BillFrequency,
                }));
              }}
            >
              {FREQUENCY_OPTIONS}
            </Select>
          </Field>
          <Field label="Due day">
            <TextInput
              aria-label="Recurring due day"
              inputMode="numeric"
              autoComplete="off"
              value={recurringForm.dueDayText}
              onChange={(event) => {
                const { value } = event.currentTarget;
                setRecurringForm((current) => ({ ...current, dueDayText: value }));
              }}
            />
          </Field>
          <Field label="Expected amount (optional)">
            <TextInput
              aria-label="Recurring expected amount"
              placeholder="120.00"
              value={recurringForm.expectedAmountText}
              onChange={(event) => {
                const { value } = event.currentTarget;
                setRecurringForm((current) => ({
                  ...current,
                  expectedAmountText: value,
                }));
              }}
            />
          </Field>
          <div className="dashboard-form-actions">
            <Button type="submit" variant="primary">
              {editingRecurringId === null ? "Add recurring bill" : "Save recurring bill"}
            </Button>
            {editingRecurringId !== null && (
              <Button
                onClick={() => {
                  setEditingRecurringId(null);
                  setRecurringForm(emptyRecurringForm());
                }}
              >
                Cancel edit
              </Button>
            )}
          </div>
        </form>

        <DataTable
          aria-label="Recurring bills"
          columns={recurringColumns}
          rows={recurringBills}
          getRowId={(bill) => String(bill.id)}
          zebra
          emptyState={
            <EmptyState title="No recurring definitions yet. Add one above or accept a suggestion below." />
          }
        />
      </Card>

      <Card title="Suggested recurring bills">
        {suggestions.length === 0 ? (
          <EmptyState title="No suggestions right now. Import more history or add recurring bills manually." />
        ) : (
          <ul className="dashboard-suggestions-list">
            {suggestions.map((suggestion) => {
              const key = suggestionKey(suggestion);
              const draft = suggestionDrafts[key] ?? {
                frequency: suggestion.frequency,
                dueDayText: String(suggestion.due_day),
                expectedAmountText:
                  suggestion.expected_amount_cents === null
                    ? ""
                    : toAmountText(suggestion.expected_amount_cents),
              };
              const isEditing = editingSuggestionKey === key;
              const summaryId = `suggestion-${key.replace(/[^A-Za-z0-9_-]/g, "-")}`;

              return (
                <li key={key} className="dashboard-suggestion-item">
                  <div id={summaryId}>
                    <strong>{suggestion.payee_name}</strong> {suggestion.frequency} suggestion based
                    on {suggestion.sample_payment_count} payments (last{" "}
                    {suggestion.last_payment_date}).
                  </div>
                  {isEditing ? (
                    <div className="entity-inline-controls">
                      <Field label="Frequency">
                        <Select
                          value={draft.frequency}
                          onChange={(event) => {
                            const { value } = event.currentTarget;
                            setSuggestionDrafts((current) => ({
                              ...current,
                              [key]: { ...draft, frequency: value as BillFrequency },
                            }));
                          }}
                        >
                          {FREQUENCY_OPTIONS}
                        </Select>
                      </Field>
                      <Field label="Due day">
                        <TextInput
                          inputMode="numeric"
                          autoComplete="off"
                          value={draft.dueDayText}
                          onChange={(event) => {
                            const { value } = event.currentTarget;
                            setSuggestionDrafts((current) => ({
                              ...current,
                              [key]: { ...draft, dueDayText: value },
                            }));
                          }}
                        />
                      </Field>
                      <Field label="Expected amount">
                        <TextInput
                          value={draft.expectedAmountText}
                          onChange={(event) => {
                            const { value } = event.currentTarget;
                            setSuggestionDrafts((current) => ({
                              ...current,
                              [key]: { ...draft, expectedAmountText: value },
                            }));
                          }}
                        />
                      </Field>
                      <Button
                        variant="primary"
                        onClick={() => void handleAcceptSuggestion(suggestion, draft)}
                      >
                        Accept edited
                      </Button>
                      <Button onClick={() => setEditingSuggestionKey(null)}>Cancel</Button>
                    </div>
                  ) : (
                    <div className="entity-actions-cell">
                      <span className="muted">
                        due day {suggestion.due_day}, expected{" "}
                        <ExpectedAmount cents={suggestion.expected_amount_cents} />
                      </span>
                      <Button
                        variant="primary"
                        aria-describedby={summaryId}
                        onClick={() => void handleAcceptSuggestion(suggestion)}
                      >
                        Accept
                      </Button>
                      <Button
                        aria-describedby={summaryId}
                        onClick={() => setEditingSuggestionKey(key)}
                      >
                        Edit before accept
                      </Button>
                      <Button
                        aria-describedby={summaryId}
                        onClick={() => setDismissTarget(suggestion)}
                      >
                        Dismiss
                      </Button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      <ConfirmDialog
        open={dismissTarget !== null}
        title="Dismiss suggestion?"
        message={
          dismissTarget === null
            ? ""
            : `Stop suggesting a recurring bill for ${dismissTarget.payee_name}? Dismissing cannot be undone from this page.`
        }
        confirmLabel="Confirm dismiss"
        cancelLabel="Keep"
        tone="danger"
        onConfirm={() => {
          const target = dismissTarget;
          setDismissTarget(null);
          if (target !== null) void handleDismissSuggestion(target);
        }}
        onCancel={() => setDismissTarget(null)}
      />
      <ConfirmDialog
        open={pendingDeleteId !== null}
        title="Delete recurring bill"
        message="Delete this recurring bill definition? This cannot be undone."
        confirmLabel="Delete recurring bill"
        tone="danger"
        onConfirm={() => {
          if (pendingDeleteId !== null) void handleDeleteRecurring(pendingDeleteId);
        }}
        onCancel={() => setPendingDeleteId(null)}
      />
    </section>
  );
}
