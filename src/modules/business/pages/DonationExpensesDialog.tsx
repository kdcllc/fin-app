/**
 * "Out-of-pocket costs" dialog for a donation credit note: lists the ledger transactions linked
 * to the donation (with Unlink) and finds transactions to link by words and dates. Linking only
 * records the connection; nothing in the ledger changes. All data goes through `src/core`;
 * money is integer cents.
 */
import { useEffect, useState } from "react";
import {
  Button,
  DateInput,
  Dialog,
  EmptyState,
  Field,
  InlineAlert,
  Money,
  Spinner,
  TextInput,
} from "../../../components";
import {
  hasSearchCriteria,
  linkDonationExpense,
  listDonationExpenses,
  searchTransactions,
  unlinkDonationExpense,
  type DonationExpense,
  type Repositories,
  type TransactionSearchRow,
} from "../../../core";
import { displayDate } from "../display-date";

export interface DonationExpensesDialogProps {
  repos: Repositories;
  creditNote: { id: number; number: string | null };
  onClose: () => void;
  /** Called after a link or unlink saved. */
  onChanged?: () => void;
}

const RESULT_LIMIT = 50;

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function DonationExpensesDialog({
  repos,
  creditNote,
  onClose,
  onChanged,
}: DonationExpensesDialogProps) {
  const [linked, setLinked] = useState<DonationExpense[] | null>(null);
  const [text, setText] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [results, setResults] = useState<TransactionSearchRow[] | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    listDonationExpenses(repos, creditNote.id).then(
      (rows) => {
        if (!cancelled) setLinked(rows);
      },
      (e: unknown) => {
        if (!cancelled) setError(errorMessage(e));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [repos, creditNote.id]);

  async function search() {
    const query = { text, from, to, limit: RESULT_LIMIT };
    if (!hasSearchCriteria(query)) {
      setError("Enter words to find, or a date range.");
      return;
    }
    setError(null);
    setBusy(true);
    try {
      const found = await searchTransactions(repos, query);
      setResults(found.rows);
      setTruncated(found.truncated);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function change(action: () => Promise<DonationExpense[]>) {
    setError(null);
    setBusy(true);
    try {
      setLinked(await action());
      onChanged?.();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const linkedIds = new Set((linked ?? []).map((x) => x.transaction_id));
  const label = creditNote.number ?? `#${creditNote.id}`;

  return (
    <Dialog
      open
      title={`Out-of-pocket costs for ${label}`}
      onClose={onClose}
      footer={
        <Button variant="secondary" onClick={onClose}>
          Close
        </Button>
      }
    >
      <div className="settings-stack">
        <p>
          Link the money you spent on this donated work, such as supplies or mileage paid from your
          accounts. These costs are shown separately in the In-kind giving report.
        </p>
        {linked === null ? (
          error === null && <Spinner />
        ) : linked.length === 0 ? (
          <EmptyState title="No costs linked" description="Find a transaction below to link it." />
        ) : (
          <ul aria-label="Linked costs" className="invoice-detail__list">
            {linked.map((x) => (
              <li key={x.transaction_id}>
                {displayDate(x.date)} — {x.payee_name ?? x.memo ?? "No payee"} —{" "}
                <Money cents={x.amount_cents} tone="none" />{" "}
                <Button
                  size="sm"
                  disabled={busy}
                  aria-label={`Unlink transaction ${x.transaction_id}`}
                  onClick={() =>
                    void change(() => unlinkDonationExpense(repos, creditNote.id, x.transaction_id))
                  }
                >
                  Unlink
                </Button>
              </li>
            ))}
          </ul>
        )}
        <div className="toolbar-row">
          <Field label="Find">
            <TextInput
              value={text}
              placeholder="Payee, memo or amount"
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void search();
                }
              }}
            />
          </Field>
          <Field label="From">
            {(props) => (
              <DateInput id={props.id} aria-label="From date" value={from} onChange={setFrom} />
            )}
          </Field>
          <Field label="To">
            {(props) => (
              <DateInput id={props.id} aria-label="To date" value={to} onChange={setTo} />
            )}
          </Field>
          <Button disabled={busy} onClick={() => void search()}>
            Search
          </Button>
        </div>
        {results !== null &&
          (results.length === 0 ? (
            <EmptyState title="No transactions found" />
          ) : (
            <ul aria-label="Transactions found" className="invoice-detail__list">
              {results.map((r) => (
                <li key={r.transaction_id}>
                  {displayDate(r.date)} — {r.payee_name ?? (r.memo || "No payee")} —{" "}
                  {r.account_name} — <Money cents={r.amount_cents} tone="none" />{" "}
                  {linkedIds.has(r.transaction_id) ? (
                    "Linked"
                  ) : (
                    <Button
                      size="sm"
                      disabled={busy}
                      aria-label={`Link transaction ${r.transaction_id}`}
                      onClick={() =>
                        void change(() =>
                          linkDonationExpense(repos, creditNote.id, r.transaction_id),
                        )
                      }
                    >
                      Link
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          ))}
        {truncated && <p>Showing the first {RESULT_LIMIT}. Narrow the search to see more.</p>}
        {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
      </div>
    </Dialog>
  );
}
