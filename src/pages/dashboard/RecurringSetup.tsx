/**
 * "Recurring bills setup": add, edit, archive and delete recurring bills, accept or dismiss
 * suggestions, and the payment match tolerance. Data goes through `repos` and core functions;
 * money is integer cents.
 */
import { useMemo, useState, type FormEvent } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import {
  Button,
  Card,
  ConfirmDialog,
  DataTable,
  EmptyState,
  Field,
  Money,
  Select,
  TextInput,
  type DataTableColumn,
} from "../../components";
import { formatLongDate, parseIso } from "../../components/date-utils";
import { parseCurrencyToCents } from "../../ui-format";
import {
  DatabaseLockedError,
  ForeignKeyViolationError,
  ValidationError,
  dismissRecurringBillSuggestion,
  type BillFrequency,
  type RecurringBill,
  type RecurringBillSuggestion,
  type Repositories,
} from "../../core";

/** A long, locale date for an ISO day; anything else is shown as given. */
function longDate(iso: string): string {
  const ymd = parseIso(iso);
  return ymd === null ? iso : formatLongDate(ymd);
}

export interface RecurringSetupProps {
  repos: Repositories;
  recurringBills: RecurringBill[];
  payees: Array<{ id: number; name: string; archived: boolean }>;
  suggestions: RecurringBillSuggestion[];
  toleranceText: string;
  onToleranceChange: (text: string) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Load the Dashboard again after a change. */
  onChanged: () => Promise<void>;
  onStatus: (message: string) => void;
  onError: (message: string) => void;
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

export function RecurringSetup({
  repos,
  recurringBills,
  payees,
  suggestions,
  toleranceText,
  onToleranceChange,
  open,
  onOpenChange,
  onChanged,
  onStatus,
  onError,
}: RecurringSetupProps) {
  const [dismissTarget, setDismissTarget] = useState<RecurringBillSuggestion | null>(null);
  const [editingRecurringId, setEditingRecurringId] = useState<number | null>(null);
  const [recurringForm, setRecurringForm] = useState<RecurringFormState>(emptyRecurringForm);

  const [pendingDeleteId, setPendingDeleteId] = useState<number | null>(null);

  const [editingSuggestionKey, setEditingSuggestionKey] = useState<string | null>(null);
  const [suggestionDrafts, setSuggestionDrafts] = useState<Record<string, SuggestionDraft>>({});

  const activePayees = useMemo(() => payees.filter((payee) => !payee.archived), [payees]);
  const payeeNameById = useMemo(
    () => new Map(payees.map((payee) => [payee.id, payee.name] as const)),
    [payees],
  );

  // A failed check hides the card; it never breaks the Dashboard. Only the latest check counts.

  async function handleRecurringSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const payeeId = parsePositiveInt(recurringForm.payeeIdText);
    const dueDay = parsePositiveInt(recurringForm.dueDayText);
    if (payeeId === null) {
      onError("Choose a payee for the recurring bill.");
      return;
    }
    if (dueDay === null || dueDay < 1 || dueDay > 31) {
      onError("Due day must be from 1 to 31.");
      return;
    }

    const expectedAmountCents =
      recurringForm.expectedAmountText.trim().length === 0
        ? null
        : parseCurrencyToCents(recurringForm.expectedAmountText);
    if (recurringForm.expectedAmountText.trim().length > 0 && expectedAmountCents === null) {
      onError("Expected amount must be valid currency (for example 125.00). ");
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
        onStatus("Recurring bill created.");
      } else {
        await repos.recurringBills.update(editingRecurringId, {
          payee_id: payeeId,
          frequency: recurringForm.frequency,
          due_day: dueDay,
          expected_amount_cents: expectedAmountCents,
        });
        onStatus("Recurring bill updated.");
      }
      setEditingRecurringId(null);
      setRecurringForm(emptyRecurringForm());
      await onChanged();
    } catch (e) {
      onError(toUiErrorMessage(e));
    }
  }

  async function handleDeleteRecurring(id: number) {
    setPendingDeleteId(null);
    try {
      const deleted = await repos.recurringBills.delete(id);
      if (!deleted) {
        onError("Recurring bill no longer exists. Refresh and try again.");
        return;
      }
      onStatus("Recurring bill deleted.");
      if (editingRecurringId === id) {
        setEditingRecurringId(null);
        setRecurringForm(emptyRecurringForm());
      }
      await onChanged();
    } catch (e) {
      onError(toUiErrorMessage(e));
    }
  }

  async function handleToggleRecurringActive(bill: RecurringBill) {
    try {
      await repos.recurringBills.update(bill.id, { active: !bill.active });
      onStatus(bill.active ? "Recurring bill archived." : "Recurring bill re-activated.");
      await onChanged();
    } catch (e) {
      onError(toUiErrorMessage(e));
    }
  }

  async function handleAcceptSuggestion(
    suggestion: RecurringBillSuggestion,
    draft?: SuggestionDraft,
  ) {
    const frequency = draft?.frequency ?? suggestion.frequency;
    const dueDay = draft ? parsePositiveInt(draft.dueDayText) : suggestion.due_day;
    if (dueDay === null || dueDay < 1 || dueDay > 31) {
      onError("Suggestion due day must be from 1 to 31.");
      return;
    }

    const expectedAmountCents =
      draft && draft.expectedAmountText.trim().length === 0
        ? null
        : draft
          ? parseCurrencyToCents(draft.expectedAmountText)
          : suggestion.expected_amount_cents;
    if (draft && draft.expectedAmountText.trim().length > 0 && expectedAmountCents === null) {
      onError("Suggestion expected amount must be valid currency.");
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
      onStatus(`Accepted recurring suggestion for ${suggestion.payee_name}.`);
      setEditingSuggestionKey(null);
      await onChanged();
    } catch (e) {
      onError(toUiErrorMessage(e));
    }
  }

  async function handleDismissSuggestion(suggestion: RecurringBillSuggestion) {
    try {
      await dismissRecurringBillSuggestion(repos, suggestion);
      onStatus(`Dismissed recurring suggestion for ${suggestion.payee_name}.`);
      await onChanged();
    } catch (e) {
      onError(toUiErrorMessage(e));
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
    <section className="dash-setup" aria-labelledby="dash-setup-title">
      <div className="dash-setup__header">
        <h2 id="dash-setup-title" className="dash-setup__title">
          Recurring bills setup
        </h2>
        <span className="dash-setup__summary">
          {`${recurringBills.length} recurring ${recurringBills.length === 1 ? "bill" : "bills"}`}
          {suggestions.length > 0
            ? ` · ${suggestions.length} ${suggestions.length === 1 ? "suggestion" : "suggestions"}`
            : ""}
        </span>
        <Button
          size="sm"
          aria-expanded={open}
          aria-controls="dash-setup-body"
          icon={open ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
          onClick={() => onOpenChange(!open)}
        >
          {open ? "Hide setup" : "Show setup"}
        </Button>
      </div>
      <div id="dash-setup-body" className="dash-setup__body" hidden={!open}>
        <Field
          label="Note a paid amount that differs by more than (cents)"
          hint="Any payment pays a bill; a paid bill shows its usual amount when the payment differs by more than this."
        >
          <TextInput
            aria-label="Amount tolerance"
            inputMode="numeric"
            autoComplete="off"
            value={toleranceText}
            onChange={(event) => onToleranceChange(event.currentTarget.value)}
          />
        </Field>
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
                placeholder="For example 120.00…"
                value={recurringForm.expectedAmountText}
                inputMode="decimal"
                autoComplete="off"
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
                      <strong>{suggestion.payee_name}</strong> {suggestion.frequency} suggestion
                      based on {suggestion.sample_payment_count} payments (last{" "}
                      {longDate(suggestion.last_payment_date)}).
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
                            inputMode="decimal"
                            autoComplete="off"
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
                          variant="secondary"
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
      </div>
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
