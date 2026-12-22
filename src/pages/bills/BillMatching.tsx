/**
 * Payment matching for bills: per-bill "Find payment", manual link picker and the "Match all"
 * view. Nothing links without a click (Accept / Link). Mirrors the deposit-matching pattern.
 */
import { useCallback, useEffect, useState } from "react";
import {
  Button,
  DateInput,
  Dialog,
  EmptyState,
  Field,
  InlineAlert,
  Money,
  TextInput,
} from "../../components";
import type { BillWithDetails, Repositories } from "../../core";
import {
  filterManualCandidates,
  loadManualCandidates,
  loadSuggestionRows,
  manualWindow,
  type ManualCandidate,
  type ManualRange,
  type SuggestionRowData,
} from "./bill-matching-data";
import { errorText } from "./bill-ui-helpers";
import { rewriteIndexes } from "../../bill-library";

/** Keep index.csv current after a link; failure never blocks the link itself. */
async function refreshIndexes(repos: Repositories): Promise<void> {
  try {
    await rewriteIndexes(repos);
  } catch (e) {
    console.warn("Bill index files could not be updated", e);
  }
}

function SuggestionTable({
  rows,
  showBill,
  onAccept,
  onReject,
}: {
  rows: SuggestionRowData[];
  showBill: boolean;
  onAccept: (row: SuggestionRowData) => void;
  onReject: (row: SuggestionRowData) => void;
}) {
  return (
    <table className="bills-suggestions">
      <thead>
        <tr>
          {showBill && <th scope="col">Bill</th>}
          <th scope="col">Date</th>
          <th scope="col">Payee</th>
          <th scope="col">Account</th>
          <th scope="col">Amount</th>
          <th scope="col">Confidence</th>
          <th scope="col">Reason</th>
          <th scope="col">Actions</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => {
          const label = `${row.candidate?.payee_name ?? row.bill.payee_name} ${row.candidate?.date ?? ""}`;
          return (
            <tr key={`${row.bill.bill_id}:${row.suggestion.transaction_id}`}>
              {showBill && (
                <td>
                  {row.bill.payee_name}
                  {row.bill.due_date ? ` (due ${row.bill.due_date})` : ""}
                </td>
              )}
              <td>{row.candidate?.date ?? ""}</td>
              <td>{row.candidate?.payee_name ?? ""}</td>
              <td>{row.account}</td>
              <td>
                <Money cents={row.suggestion.amount_cents} />
              </td>
              <td>
                <span className={`bills-confidence bills-confidence--${row.suggestion.confidence}`}>
                  {row.suggestion.confidence === "high" ? "High" : "Low"}
                </span>
              </td>
              <td>{row.suggestion.reason}</td>
              <td className="entity-actions-cell">
                <Button
                  size="sm"
                  variant="primary"
                  aria-label={`Accept match ${label}`}
                  onClick={() => onAccept(row)}
                >
                  Accept
                </Button>
                <Button
                  size="sm"
                  aria-label={`Reject match ${label}`}
                  onClick={() => onReject(row)}
                >
                  Reject
                </Button>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

async function acceptRow(repos: Repositories, row: SuggestionRowData): Promise<void> {
  await repos.bills.linkPayment(
    row.suggestion.bill_id,
    row.suggestion.transaction_id,
    row.suggestion.amount_cents,
    "match",
  );
  await refreshIndexes(repos);
}

async function rejectRow(repos: Repositories, row: SuggestionRowData): Promise<void> {
  await repos.bills.ignoreMatch(row.suggestion.bill_id, row.suggestion.transaction_id);
}

/** Suggestions for one bill, plus a manual link picker. */
export function FindPayment({
  repos,
  bill,
  onChanged,
}: {
  repos: Repositories;
  bill: BillWithDetails;
  onChanged: () => void;
}) {
  const [rows, setRows] = useState<SuggestionRowData[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [manualOpen, setManualOpen] = useState(false);

  async function find() {
    setBusy(true);
    setError(null);
    try {
      setRows(await loadSuggestionRows(repos, [bill.id]));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function act(row: SuggestionRowData, accept: boolean) {
    try {
      if (accept) await acceptRow(repos, row);
      else await rejectRow(repos, row);
      setRows((current) => (current ?? []).filter((r) => r !== row));
      if (accept) onChanged();
    } catch (e) {
      setError(errorText(e));
    }
  }

  return (
    <section className="bills-panel-section" aria-label="Find payment">
      <h3 className="bills-panel-section__title">Payments</h3>
      <div className="entity-actions-cell">
        <Button onClick={() => void find()} disabled={busy}>
          Find payment
        </Button>
        <Button onClick={() => setManualOpen(true)}>Link manually</Button>
      </div>
      {error && (
        <InlineAlert tone="error" onDismiss={() => setError(null)}>
          {error}
        </InlineAlert>
      )}
      {rows !== null && rows.length === 0 && (
        <p className="muted">No matching payments found. Use Link manually to pick one.</p>
      )}
      {rows !== null && rows.length > 0 && (
        <SuggestionTable
          rows={rows}
          showBill={false}
          onAccept={(r) => void act(r, true)}
          onReject={(r) => void act(r, false)}
        />
      )}
      {manualOpen && (
        <ManualLinkDialog
          repos={repos}
          bill={bill}
          onClose={() => setManualOpen(false)}
          onLinked={() => {
            setManualOpen(false);
            onChanged();
          }}
        />
      )}
    </section>
  );
}

/** Labels of the picker's date ranges. */
const RANGE_LABELS: Record<ManualRange, string> = {
  bill: "Bill's month",
  "3m": "3 months",
  "12m": "12 months",
  custom: "Custom",
};

/**
 * Picker for outflows from asset and liability accounts. It starts on the bill's payee and
 * month; search, a wider range or All payees find the rest without scrolling a long list.
 */
export function ManualLinkDialog({
  repos,
  bill,
  onClose,
  onLinked,
}: {
  repos: Repositories;
  bill: BillWithDetails;
  onClose: () => void;
  onLinked: () => void;
}) {
  const [range, setRange] = useState<ManualRange>("bill");
  const initial = manualWindow(bill, "bill");
  const [customFrom, setCustomFrom] = useState(initial.from);
  const [customTo, setCustomTo] = useState(initial.to);
  const span =
    range === "custom" ? { from: customFrom, to: customTo } : manualWindow(bill, range);
  const [allPayees, setAllPayees] = useState(false);
  const [search, setSearch] = useState("");
  const [rows, setRows] = useState<ManualCandidate[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const { from, to } = span;
  const load = useCallback(async () => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return;
    try {
      setRows(await loadManualCandidates(repos, from, to));
      setError(null);
    } catch (e) {
      setError(errorText(e));
    }
  }, [repos, from, to]);

  useEffect(() => {
    const id = setTimeout(() => void load(), 0);
    return () => clearTimeout(id);
  }, [load]);

  const shown =
    rows === null
      ? null
      : filterManualCandidates(
          rows,
          {
            payee_id: bill.payee_id,
            payee_name: bill.payee_name,
            amount_due_cents: bill.amount_due_cents,
            anchor: bill.due_date ?? bill.statement_date ?? `${bill.period}-15`,
          },
          { allPayees, search },
        );
  const hiddenByPayee =
    rows !== null && !allPayees
      ? filterManualCandidates(rows, { ...bill, anchor: from }, { allPayees: true, search })
          .length - (shown?.length ?? 0)
      : 0;

  async function link(row: ManualCandidate) {
    try {
      await repos.bills.linkPayment(bill.id, row.transaction_id, row.amount_cents, "manual");
      await refreshIndexes(repos);
      onLinked();
    } catch (e) {
      setError(errorText(e));
    }
  }

  return (
    <Dialog
      open
      title={`Link a payment to ${bill.payee_name}`}
      className="bills-link-dialog"
      onClose={onClose}
      footer={<Button onClick={onClose}>Close</Button>}
    >
      <div className="bills-link-filters">
        <div role="group" aria-label="Payee" className="entity-actions-cell">
          <Button
            size="sm"
            variant={!allPayees ? "primary" : undefined}
            aria-pressed={!allPayees}
            onClick={() => setAllPayees(false)}
          >
            {bill.payee_name}
          </Button>
          <Button
            size="sm"
            variant={allPayees ? "primary" : undefined}
            aria-pressed={allPayees}
            onClick={() => setAllPayees(true)}
          >
            All payees
          </Button>
        </div>
        <div role="group" aria-label="Dates" className="entity-actions-cell">
          {(Object.keys(RANGE_LABELS) as ManualRange[]).map((r) => (
            <Button
              key={r}
              size="sm"
              variant={range === r ? "primary" : undefined}
              aria-pressed={range === r}
              onClick={() => {
                if (r === "custom") {
                  setCustomFrom(from);
                  setCustomTo(to);
                }
                setRange(r);
              }}
            >
              {RANGE_LABELS[r]}
            </Button>
          ))}
        </div>
        {range === "custom" && (
          <div className="grid-cell-form">
            <Field label="From date">
              {(p) => <DateInput {...p} value={customFrom} onChange={setCustomFrom} />}
            </Field>
            <Field label="To date">
              {(p) => <DateInput {...p} value={customTo} onChange={setCustomTo} />}
            </Field>
          </div>
        )}
        <Field label="Search">
          <TextInput
            type="search"
            placeholder="Payee, memo, account or amount"
            value={search}
            onChange={(e) => setSearch(e.currentTarget.value)}
          />
        </Field>
        <p className="muted" role="status">
          {shown === null
            ? "Loading payments…"
            : `${shown.length} ${shown.length === 1 ? "payment" : "payments"} from ${from} to ${to}.`}
          {hiddenByPayee > 0 ? ` ${hiddenByPayee} more from other payees: choose All payees.` : ""}
        </p>
      </div>
      {error && <InlineAlert tone="error">{error}</InlineAlert>}
      {shown !== null && shown.length === 0 && (
        <EmptyState
          title="No payments match."
          description={
            allPayees
              ? "Try a wider date range or clear the search."
              : "Try a wider date range, clear the search, or choose All payees."
          }
        />
      )}
      {shown !== null && shown.length > 0 && (
        <div className="bills-link-results">
          <table className="bills-suggestions" aria-label="Outflows">
            <thead>
              <tr>
                <th scope="col">Date</th>
                <th scope="col">Payee</th>
                <th scope="col">Account</th>
                <th scope="col">Amount</th>
                <th scope="col">Action</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((row) => (
                <tr key={row.transaction_id}>
                  <td>{row.date}</td>
                  <td>{row.payee || <span className="muted">{row.memo || "No payee"}</span>}</td>
                  <td>{row.account}</td>
                  <td>
                    <Money cents={row.amount_cents} />
                    {row.amount_cents === bill.amount_due_cents ? (
                      <span className="muted"> (amount due)</span>
                    ) : null}
                  </td>
                  <td>
                    <Button
                      size="sm"
                      aria-label={`Link ${row.payee || row.memo} ${row.date}`}
                      onClick={() => void link(row)}
                    >
                      Link
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Dialog>
  );
}

async function yearBillIds(repos: Repositories, year: number): Promise<number[]> {
  return (await repos.bills.listForYear(year)).map((b) => b.id);
}

/** Suggestions for every unpaid bill of the open year, high confidence first. */
export function MatchAllView({
  repos,
  year,
  onChanged,
  onClose,
}: {
  repos: Repositories;
  year: number;
  onChanged: () => void;
  onClose: () => void;
}) {
  const [rows, setRows] = useState<SuggestionRowData[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void yearBillIds(repos, year)
      .then((ids) => loadSuggestionRows(repos, ids))
      .then(
        (r) => {
          if (live) setRows(r);
        },
        (e: unknown) => {
          if (live) setError(errorText(e));
        },
      );
    return () => {
      live = false;
    };
  }, [repos, year]);

  async function act(row: SuggestionRowData, accept: boolean) {
    try {
      if (accept) await acceptRow(repos, row);
      else await rejectRow(repos, row);
      // A linked transaction can no longer be offered to another bill: reload the list.
      setRows(
        accept
          ? await loadSuggestionRows(repos, await yearBillIds(repos, year))
          : (current) => (current ?? []).filter((r) => r !== row),
      );
      if (accept) onChanged();
    } catch (e) {
      setError(errorText(e));
    }
  }

  return (
    <section className="bills-panel" aria-label={`Match all ${year}`}>
      <div className="bills-panel__head">
        <h2 className="bills-panel__title">Match all unpaid bills</h2>
        <Button onClick={onClose}>Close</Button>
      </div>
      {error && (
        <InlineAlert tone="error" onDismiss={() => setError(null)}>
          {error}
        </InlineAlert>
      )}
      {rows === null && !error && <p className="muted">Looking for payments…</p>}
      {rows !== null && rows.length === 0 && <p className="muted">No suggestions right now.</p>}
      {rows !== null && rows.length > 0 && (
        <SuggestionTable
          rows={rows}
          showBill
          onAccept={(r) => void act(r, true)}
          onReject={(r) => void act(r, false)}
        />
      )}
    </section>
  );
}
