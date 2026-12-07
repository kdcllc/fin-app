/**
 * Reconcile page: start or resume an account's reconciliation, tick cleared
 * transactions, watch the difference reach zero, finish, and browse history.
 * Data access goes through `repos` and the core public entry only.
 */
import { useCallback, useEffect, useState } from "react";
import {
  ReconciliationError,
  TransactionNotFoundError,
  finish,
  formatCentsDecimal,
  formatLocalIsoDate,
  getBalances,
  getInProgress,
  getStatementPrefill,
  isReconcilable,
  listCandidates,
  listHistory,
  naturalBalance,
  setCleared,
  startOrResume,
  type LedgerAccount,
  type Payee,
  type ReconcileBalances,
  type ReconcileCandidate,
  type Reconciliation,
  type Repositories,
} from "../core";
import { formatReportDollars } from "./report-charts";

export interface ReconcilePageProps {
  repos: Repositories;
  accountId: number;
  /** Returns to the Register of the given account. */
  onClose: (accountId: number) => void;
}

function errorMessage(error: unknown): string {
  if (error instanceof ReconciliationError || error instanceof TransactionNotFoundError) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

/** Local helper; same rules as the module-private copies in AccountsPage.tsx and PaymentsPage.tsx. */
function parseCurrencyToCents(input: string): number | null {
  const normalized = input.trim().replace(/[$,\s]/g, "");
  if (normalized.length === 0) return null;
  const match = normalized.match(/^(-?)(\d+)(?:\.(\d{1,2}))?$/);
  if (!match) return null;
  const sign = match[1] === "-" ? -1 : 1;
  const dollars = Number.parseInt(match[2], 10);
  const cents = Number.parseInt((match[3] ?? "").padEnd(2, "0") || "0", 10);
  if (!Number.isInteger(dollars) || !Number.isInteger(cents)) return null;
  const total = sign * (dollars * 100 + cents);
  return Number.isSafeInteger(total) ? total : null;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Transactions finished in a row; a pre-0.5.1 row has no transaction count, so its splits are shown. */
function historyCount(h: Reconciliation): string {
  return h.transaction_count === null
    ? plural(h.split_count, "split", "splits")
    : plural(h.transaction_count, "transaction", "transactions");
}

export function ReconcilePage({ repos, accountId, onClose }: ReconcilePageProps) {
  const ledger = repos.ledger;
  const [account, setAccount] = useState<LedgerAccount | null>(null);
  const [payees, setPayees] = useState<Map<number, Payee>>(new Map());
  const [session, setSession] = useState<Reconciliation | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [dateText, setDateText] = useState(formatLocalIsoDate(new Date()));
  const [balanceText, setBalanceText] = useState("");
  const [includeLater, setIncludeLater] = useState(false);
  const [candidates, setCandidates] = useState<ReconcileCandidate[]>([]);
  const [balances, setBalances] = useState<ReconcileBalances | null>(null);
  const [history, setHistory] = useState<Reconciliation[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [finishedCount, setFinishedCount] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [prefillNote, setPrefillNote] = useState<string | null>(null);
  const [confirmEmpty, setConfirmEmpty] = useState(false);
  const [emptyRecorded, setEmptyRecorded] = useState<string | null>(null);

  const enteredCents = parseCurrencyToCents(balanceText);

  // Initial load: account, payees, in-progress row, history.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [nextAccount, nextPayees, row, hist] = await Promise.all([
          ledger.getAccount(accountId),
          repos.payees.list({ includeArchived: true }),
          getInProgress(ledger, accountId),
          listHistory(ledger, accountId),
        ]);
        if (cancelled) return;
        setAccount(nextAccount);
        setPayees(new Map(nextPayees.map((p) => [p.id, p])));
        setHistory(hist);
        if (nextAccount !== null && !isReconcilable(nextAccount.type)) {
          setError(`Account "${nextAccount.name}" cannot be reconciled.`);
        }
        if (row !== null) {
          setSession(row);
          setDateText(row.statement_date);
          setBalanceText(formatCentsDecimal(row.ending_balance_cents));
        } else if (nextAccount !== null && isReconcilable(nextAccount.type)) {
          try {
            const prefill = await getStatementPrefill(repos, accountId);
            if (cancelled) return;
            if (prefill !== null) {
              setDateText(prefill.statement_date);
              setBalanceText(formatCentsDecimal(prefill.ending_balance_cents));
              setPrefillNote(
                `Prefilled from statement ${prefill.source_file} (balance as of ${prefill.statement_date}).`,
              );
            }
          } catch (e) {
            if (!cancelled) setError(errorMessage(e));
          }
        }
      } catch (e) {
        if (!cancelled) setError(errorMessage(e));
      } finally {
        if (!cancelled) setLoaded(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [ledger, repos, accountId]);

  // Candidates reload with the session, the toggle and after each tick.
  const sessionDate = session?.statement_date ?? null;
  useEffect(() => {
    if (sessionDate === null) return;
    let cancelled = false;
    void (async () => {
      try {
        const rows = await listCandidates(ledger, accountId, {
          statementDate: sessionDate,
          includeLater,
        });
        if (!cancelled) setCandidates(rows);
      } catch (e) {
        if (!cancelled) setError(errorMessage(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [ledger, accountId, sessionDate, includeLater, refresh]);

  // Balances preview with the entered (possibly unsaved) ending balance.
  const previewCents = enteredCents ?? session?.ending_balance_cents ?? 0;
  const hasSession = session !== null;
  useEffect(() => {
    if (!hasSession) return;
    let cancelled = false;
    void (async () => {
      try {
        const next = await getBalances(ledger, accountId, previewCents);
        if (!cancelled) setBalances(next);
      } catch (e) {
        if (!cancelled) setError(errorMessage(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [ledger, accountId, hasSession, sessionDate, previewCents, refresh]);

  const handleStart = useCallback(async () => {
    if (enteredCents === null) {
      setError("Enter the statement ending balance, for example 1234.56.");
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateText)) {
      setError("Enter the statement date.");
      return;
    }
    setBusy(true);
    setError(null);
    setFinishedCount(null);
    setEmptyRecorded(null);
    setPrefillNote(null);
    try {
      const row = await startOrResume(ledger, accountId, dateText, enteredCents);
      setSession(row);
      setRefresh((n) => n + 1);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }, [ledger, accountId, dateText, enteredCents]);

  async function handleToggle(candidate: ReconcileCandidate) {
    setError(null);
    try {
      await setCleared(
        ledger,
        accountId,
        candidate.transaction_id,
        candidate.reconcile_state !== "c",
      );
    } catch (e) {
      setError(errorMessage(e));
    }
    setRefresh((n) => n + 1);
  }

  async function handleFinish(allowEmpty = false) {
    setBusy(true);
    setError(null);
    setEmptyRecorded(null);
    setConfirmEmpty(false);
    try {
      const finished = allowEmpty
        ? await finish(ledger, accountId, { allowEmpty: true })
        : await finish(ledger, accountId);
      const count = finished.transaction_count ?? finished.split_count;
      if (allowEmpty && count === 0) setEmptyRecorded(finished.statement_date);
      else setFinishedCount(count);
      setSession(null);
      setDateText(formatLocalIsoDate(new Date()));
      setBalanceText("");
      setBalances(null);
      setCandidates([]);
      setHistory(await listHistory(ledger, accountId));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const isDirty =
    session !== null &&
    (dateText !== session.statement_date || enteredCents !== session.ending_balance_cents);
  const canFinish =
    session !== null && !isDirty && balances !== null && balances.differenceCents === 0 && !busy;

  const canRecordEmpty =
    session !== null &&
    !isDirty &&
    balances !== null &&
    balances.differenceCents === 0 &&
    !busy &&
    !candidates.some((c) => c.reconcile_state === "c" && c.date <= session.statement_date);

  function natural(raw: number): string {
    return formatReportDollars(account === null ? raw : naturalBalance(account.type, raw));
  }

  if (!loaded) return <p>Loading…</p>;

  return (
    <section className="reconcile-page">
      <h1>Reconcile</h1>
      <h2 className="reconcile-account">{account?.name ?? `Account ${accountId}`}</h2>
      {error !== null && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {finishedCount !== null && (
        <p className="reconcile-success" role="status">
          {`Reconciled ${plural(finishedCount, "transaction", "transactions")}`}
        </p>
      )}
      {emptyRecorded !== null && (
        <p className="reconcile-success" role="status">
          {`Recorded an empty statement for ${emptyRecorded}.`}
        </p>
      )}
      {prefillNote !== null && <p className="reconcile-prefill-note">{prefillNote}</p>}
      <div className="reconcile-form">
        <label>
          Statement date
          <input
            type="date"
            value={dateText}
            onChange={(e) => {
              setDateText(e.target.value);
              setPrefillNote(null);
            }}
          />
        </label>
        <label>
          Ending balance
          <input
            type="text"
            inputMode="decimal"
            value={balanceText}
            onChange={(e) => {
              setBalanceText(e.target.value);
              setPrefillNote(null);
            }}
          />
        </label>
        <button type="button" disabled={busy} onClick={() => void handleStart()}>
          {session === null ? "Start" : "Update"}
        </button>
      </div>

      {session !== null && (
        <>
          <dl className="reconcile-balances">
            <dt>Starting balance</dt>
            <dd data-testid="reconcile-starting">
              {balances === null ? "" : formatReportDollars(balances.startingCents)}
            </dd>
            <dt>Cleared balance</dt>
            <dd data-testid="reconcile-cleared">
              {balances === null ? "" : formatReportDollars(balances.clearedCents)}
            </dd>
            <dt>Difference</dt>
            <dd data-testid="reconcile-difference">
              {balances === null ? "" : formatReportDollars(balances.differenceCents)}
            </dd>
          </dl>
          <label className="reconcile-toggle">
            <input
              type="checkbox"
              checked={includeLater}
              onChange={(e) => setIncludeLater(e.target.checked)}
            />
            Show transactions after the statement date
          </label>
          <table className="reconcile-candidates">
            <thead>
              <tr>
                <th scope="col">Cleared</th>
                <th scope="col">Date</th>
                <th scope="col">Payee</th>
                <th scope="col">Memo</th>
                <th scope="col">Amount</th>
              </tr>
            </thead>
            <tbody>
              {candidates.length === 0 && (
                <tr>
                  <td colSpan={5}>No transactions to reconcile.</td>
                </tr>
              )}
              {candidates.map((c) => {
                const later = c.date > session.statement_date;
                const payee = c.payee_id === null ? "" : (payees.get(c.payee_id)?.name ?? "");
                return (
                  <tr key={c.transaction_id} className={later ? "reconcile-later" : undefined}>
                    <td>
                      <input
                        type="checkbox"
                        aria-label={`Clear ${c.date} ${payee || c.memo || "transaction"}`}
                        checked={c.reconcile_state === "c"}
                        disabled={later}
                        onChange={() => void handleToggle(c)}
                      />
                    </td>
                    <td>
                      {c.date}
                      {later && (
                        <span className="reconcile-later-label"> after statement date</span>
                      )}
                    </td>
                    <td>{payee}</td>
                    <td>{c.memo ?? ""}</td>
                    <td className="reconcile-amount">{natural(c.amount_cents)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      )}

      <div className="reconcile-actions">
        <button type="button" disabled={!canFinish} onClick={() => void handleFinish()}>
          Finish
        </button>{" "}
        {canRecordEmpty && !confirmEmpty && (
          <>
            <button type="button" onClick={() => setConfirmEmpty(true)}>
              Record empty statement
            </button>{" "}
          </>
        )}
        {canRecordEmpty && confirmEmpty && session !== null && (
          <span className="reconcile-confirm" role="group" aria-label="Confirm empty statement">
            {`Record a reconciliation with no transactions for ${session.statement_date}?`}{" "}
            <button type="button" onClick={() => void handleFinish(true)}>
              Record
            </button>{" "}
            <button type="button" onClick={() => setConfirmEmpty(false)}>
              Cancel
            </button>{" "}
          </span>
        )}
        {session !== null && (
          <button type="button" onClick={() => onClose(accountId)}>
            Save and close
          </button>
        )}{" "}
        <button type="button" onClick={() => onClose(accountId)}>
          Back
        </button>
      </div>

      <h2>History</h2>
      <table className="reconcile-history">
        <thead>
          <tr>
            <th scope="col">Statement date</th>
            <th scope="col">Ending balance</th>
            <th scope="col">Transactions</th>
          </tr>
        </thead>
        <tbody>
          {history.length === 0 && (
            <tr>
              <td colSpan={3}>No finished reconciliations yet.</td>
            </tr>
          )}
          {history.map((h) => (
            <tr key={h.id}>
              <td>{h.statement_date}</td>
              <td>{formatReportDollars(h.ending_balance_cents)}</td>
              <td>{historyCount(h)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
