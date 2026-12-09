/**
 * Reconcile page: start or resume an account's reconciliation, tick cleared
 * transactions, watch the difference reach zero, finish, and browse history.
 * Data access goes through `repos` and the core public entry only.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Button,
  Card,
  Checkbox,
  ConfirmDialog,
  DataTable,
  EmptyState,
  Field,
  InlineAlert,
  Money,
  PageHeader,
  Skeleton,
  Spinner,
  StatusBar,
  TextInput,
  Toolbar,
  ToolbarButton,
  type DataTableColumn,
} from "../components";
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
import { parseCurrencyToCents } from "../ui-format";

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

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Transactions finished in a row; a pre-0.5.1 row has no transaction count, so its splits are shown. */
function historyCount(h: Reconciliation): string {
  return h.transaction_count === null
    ? plural(h.split_count, "split", "splits")
    : plural(h.transaction_count, "transaction", "transactions");
}

const HISTORY_COLUMNS: Array<DataTableColumn<Reconciliation>> = [
  { id: "date", header: "Statement date", width: "md", cell: (h) => h.statement_date },
  {
    id: "balance",
    header: "Ending balance",
    width: "md",
    align: "end",
    cell: (h) => <Money cents={h.ending_balance_cents} />,
  },
  { id: "count", header: "Transactions", width: "md", cell: (h) => historyCount(h) },
];

export function ReconcilePage({ repos, accountId, onClose }: ReconcilePageProps) {
  const ledger = repos.ledger;
  const [account, setAccount] = useState<LedgerAccount | null>(null);
  const [payees, setPayees] = useState<Map<number, Payee>>(new Map());
  const [session, setSession] = useState<Reconciliation | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [dateText, setDateText] = useState(formatLocalIsoDate(new Date()));
  const [balanceText, setBalanceText] = useState("");
  const [includeLater, setIncludeLater] = useState(false);
  /** `null` until the first candidate load of a session completes. */
  const [candidates, setCandidates] = useState<ReconcileCandidate[] | null>(null);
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

  const handleToggle = useCallback(
    async (candidate: ReconcileCandidate) => {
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
    },
    [ledger, accountId],
  );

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
      setCandidates(null);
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
    !(candidates ?? []).some((c) => c.reconcile_state === "c" && c.date <= session.statement_date);

  const accountType = account?.type ?? null;
  const candidateColumns = useMemo<Array<DataTableColumn<ReconcileCandidate>>>(() => {
    const natural = (raw: number) =>
      accountType === null ? raw : naturalBalance(accountType, raw);
    return [
      {
        id: "cleared",
        header: "Cleared",
        width: "sm",
        cell: (c) => {
          const payee = c.payee_id === null ? "" : (payees.get(c.payee_id)?.name ?? "");
          return (
            <Checkbox
              label={
                <span className="ui-visually-hidden">{`Clear ${c.date} ${payee || c.memo || "transaction"}`}</span>
              }
              checked={c.reconcile_state === "c"}
              disabled={sessionDate !== null && c.date > sessionDate}
              onChange={() => void handleToggle(c)}
            />
          );
        },
      },
      {
        id: "date",
        header: "Date",
        width: "lg",
        cell: (c) => (
          <>
            {c.date}
            {sessionDate !== null && c.date > sessionDate ? (
              <span className="reconcile-later-label"> after statement date</span>
            ) : null}
          </>
        ),
      },
      {
        id: "payee",
        header: "Payee",
        width: "md",
        cell: (c) => (c.payee_id === null ? "" : (payees.get(c.payee_id)?.name ?? "")),
      },
      { id: "memo", header: "Memo", width: "fill", cell: (c) => c.memo ?? "" },
      {
        id: "amount",
        header: "Amount",
        width: "md",
        align: "end",
        cell: (c) => <Money cents={natural(c.amount_cents)} />,
      },
    ];
  }, [accountType, payees, sessionDate, handleToggle]);

  if (!loaded) {
    return (
      <section className="reconcile-page" aria-busy="true">
        <PageHeader title="Reconcile" />
        <Spinner label="Loading reconciliation…" />
        <Skeleton size="full" />
      </section>
    );
  }

  const difference = balances?.differenceCents ?? null;

  return (
    <section className="reconcile-page">
      <PageHeader title="Reconcile" subtitle={account?.name ?? `Account ${accountId}`} />
      {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
      {finishedCount !== null && (
        <InlineAlert tone="success">
          {`Reconciled ${plural(finishedCount, "transaction", "transactions")}`}
        </InlineAlert>
      )}
      {emptyRecorded !== null && (
        <InlineAlert tone="success">{`Recorded an empty statement for ${emptyRecorded}.`}</InlineAlert>
      )}
      {prefillNote !== null && <InlineAlert tone="info">{prefillNote}</InlineAlert>}

      <Card title="Statement">
        <div className="reconcile-form">
          <Field label="Statement date">
            <TextInput
              type="date"
              name="statement-date"
              autoComplete="off"
              value={dateText}
              onChange={(e) => {
                setDateText(e.target.value);
                setPrefillNote(null);
              }}
            />
          </Field>
          <Field label="Ending balance">
            <TextInput
              inputMode="decimal"
              name="ending-balance"
              autoComplete="off"
              spellCheck={false}
              value={balanceText}
              onChange={(e) => {
                setBalanceText(e.target.value);
                setPrefillNote(null);
              }}
            />
          </Field>
          <Button variant="primary" disabled={busy} onClick={() => void handleStart()}>
            {session === null ? "Start" : "Update"}
          </Button>
        </div>
      </Card>

      {session !== null && (
        <Card
          title="Transactions to clear"
          actions={
            <Checkbox
              label="Show transactions after the statement date"
              checked={includeLater}
              onChange={(e) => setIncludeLater(e.target.checked)}
            />
          }
        >
          <StatusBar
            items={[
              {
                id: "starting",
                label: "Starting",
                value: (
                  <span data-testid="reconcile-starting">
                    {balances === null ? "" : <Money cents={balances.startingCents} />}
                  </span>
                ),
              },
              {
                id: "cleared",
                label: "Cleared",
                value: (
                  <span data-testid="reconcile-cleared">
                    {balances === null ? "" : <Money cents={balances.clearedCents} />}
                  </span>
                ),
              },
              {
                id: "difference",
                label: "Difference",
                value: (
                  <span
                    className={
                      difference === 0
                        ? "reconcile-difference reconcile-difference--ok"
                        : "reconcile-difference reconcile-difference--warn"
                    }
                  >
                    <span data-testid="reconcile-difference">
                      {difference === null ? "" : <Money cents={difference} tone="none" />}
                    </span>
                    {difference === null ? null : (
                      <span className="reconcile-difference__label">
                        {difference === 0 ? "Balanced" : "Out of balance"}
                      </span>
                    )}
                  </span>
                ),
              },
            ]}
          />
          {candidates === null ? (
            error === null ? (
              <Skeleton size="full" />
            ) : null
          ) : (
            <DataTable
              aria-label="Transactions to reconcile"
              className="reconcile-candidates"
              zebra
              columns={candidateColumns}
              rows={candidates}
              getRowId={(c) => String(c.transaction_id)}
              emptyState={
                error === null ? (
                  <EmptyState
                    title="No transactions to reconcile."
                    description="Show transactions after the statement date to include later rows."
                  />
                ) : null
              }
            />
          )}
        </Card>
      )}

      <Toolbar aria-label="Reconcile actions">
        <ToolbarButton label="Finish" disabled={!canFinish} onClick={() => void handleFinish()} />
        {canRecordEmpty && (
          <ToolbarButton label="Record empty statement" onClick={() => setConfirmEmpty(true)} />
        )}
        {session !== null && (
          <ToolbarButton label="Save and close" onClick={() => onClose(accountId)} />
        )}
        <ToolbarButton label="Back" onClick={() => onClose(accountId)} />
      </Toolbar>
      <ConfirmDialog
        open={canRecordEmpty && confirmEmpty && session !== null}
        title="Confirm empty statement"
        message={`Record a reconciliation with no transactions for ${session?.statement_date ?? ""}?`}
        confirmLabel="Record"
        onConfirm={() => void handleFinish(true)}
        onCancel={() => setConfirmEmpty(false)}
      />

      <Card title="History">
        <DataTable
          aria-label="Reconciliation history"
          className="reconcile-history"
          zebra
          columns={HISTORY_COLUMNS}
          rows={history}
          getRowId={(h) => String(h.id)}
          emptyState={
            error === null ? (
              <EmptyState
                title="No finished reconciliations yet."
                description="Finish a reconciliation and it is listed here."
              />
            ) : null
          }
        />
      </Card>
    </section>
  );
}
