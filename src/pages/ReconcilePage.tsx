/**
 * Reconcile page: start or resume an account's reconciliation, tick cleared
 * transactions, watch the difference reach zero, finish, and browse history.
 * Data access goes through `repos` and the core public entry only.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { ArrowLeft, Check, CircleSlash, Save } from "lucide-react";
import {
  ActionReason,
  Button,
  Card,
  Checkbox,
  ConfirmDialog,
  DataTable,
  EmptyState,
  DateInput,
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
  Toast,
  TOAST_LONG_DURATION_MS,
} from "../components";
import { hasCheckColumn } from "./register/helpers";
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
import { useAccountChangeSync } from "../account-changes";
import { AttachStatement } from "./import-hub/AttachStatement";

export interface ReconcilePageProps {
  repos: Repositories;
  accountId: number;
  /** Returns to the Register of the given account. */
  onClose: (accountId: number) => void;
  /** Reports whether unapplied statement edits exist; on change only. */
  onDirtyChange?: (dirty: boolean) => void;
}

function errorMessage(error: unknown): string {
  if (error instanceof ReconciliationError || error instanceof TransactionNotFoundError) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

function isDirtyNow(session: Reconciliation, dateText: string, enteredCents: number | null) {
  return dateText !== session.statement_date || enteredCents !== session.ending_balance_cents;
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

export function ReconcilePage({ repos, accountId, onClose, onDirtyChange }: ReconcilePageProps) {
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

  const finishReasonId = useId();
  /** True only while an action started from the bar is running. */
  const barAction = useRef(false);
  /** Bumped for every error a bar action raises, even a repeated message. */
  const [barErrorTick, setBarErrorTick] = useState(0);
  const errorRef = useRef<HTMLDivElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const actionsRef = useRef<HTMLDivElement>(null);
  const focusBack = useRef(false);

  // The toast corner sits above the sticky action bar, however tall it gets (a long reason
  // wraps it): the region follows the bar's height and goes back when the page closes.
  useEffect(() => {
    const bar = actionsRef.current;
    const region = document.querySelector<HTMLElement>(".ui-toast-region");
    if (!loaded || bar === null || region === null) return;
    const place = () => {
      region.style.setProperty(
        "bottom",
        `max(4.5rem, calc(${bar.getBoundingClientRect().height}px + var(--space-4)))`,
      );
    };
    place();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    observer?.observe(bar);
    return () => {
      observer?.disconnect();
      region.style.removeProperty("bottom");
    };
  }, [loaded]);

  const enteredCents = parseCurrencyToCents(balanceText);

  // A change made on another page reloads candidates and totals; typed date and balance stay.
  const notifyTransactionChange = useAccountChangeSync(() => setRefresh((n) => n + 1));

  // An error raised by a bar action renders at the top of the page: bring it into view.
  useEffect(() => {
    if (barErrorTick === 0) return;
    const el = errorRef.current;
    if (el && typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "nearest" });
  }, [barErrorTick]);

  /** Shows an error; when a bar action raised it, also scrolls it into view. */
  const raiseError = useCallback((message: string) => {
    setError(message);
    if (barAction.current) setBarErrorTick((n) => n + 1);
  }, []);

  // The Finish button unmounts after a successful finish: keep keyboard focus in the bar.
  useEffect(() => {
    if (!focusBack.current || session !== null) return;
    focusBack.current = false;
    backRef.current?.focus();
  }, [session]);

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

  // An account change made on another page (a rename): show the new name.
  useEffect(() => {
    if (refresh === 0) return;
    let cancelled = false;
    void ledger
      .getAccount(accountId)
      .then((next) => {
        if (!cancelled && next !== null) setAccount(next);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [ledger, accountId, refresh]);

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

  /** Validates and saves the statement date and ending balance; true when saved. */
  const saveStatement = useCallback(async (): Promise<boolean> => {
    if (enteredCents === null) {
      raiseError("Enter the statement ending balance, for example 1234.56.");
      return false;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateText)) {
      raiseError("Enter the statement date.");
      return false;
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
      return true;
    } catch (e) {
      raiseError(errorMessage(e));
      return false;
    } finally {
      setBusy(false);
    }
  }, [ledger, accountId, dateText, enteredCents, raiseError]);

  const handleStart = useCallback(async () => {
    await saveStatement();
  }, [saveStatement]);

  const handleSaveAndClose = useCallback(async () => {
    if (session !== null && !isDirtyNow(session, dateText, enteredCents)) {
      onClose(accountId);
      return;
    }
    barAction.current = true;
    let saved: boolean;
    try {
      saved = await saveStatement();
    } finally {
      barAction.current = false;
    }
    if (saved) onClose(accountId);
  }, [session, dateText, enteredCents, saveStatement, onClose, accountId]);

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
        notifyTransactionChange();
      } catch (e) {
        setError(errorMessage(e));
      }
      setRefresh((n) => n + 1);
    },
    [ledger, accountId, notifyTransactionChange],
  );

  async function handleFinish(allowEmpty = false) {
    barAction.current = true;
    setBusy(true);
    setError(null);
    setEmptyRecorded(null);
    setConfirmEmpty(false);
    try {
      const finished = allowEmpty
        ? await finish(ledger, accountId, { allowEmpty: true })
        : await finish(ledger, accountId);
      notifyTransactionChange();
      const count = finished.transaction_count ?? finished.split_count;
      if (allowEmpty && count === 0) setEmptyRecorded(finished.statement_date);
      else setFinishedCount(count);
      focusBack.current = true;
      setSession(null);
      setDateText(formatLocalIsoDate(new Date()));
      setBalanceText("");
      setBalances(null);
      setCandidates(null);
      setHistory(await listHistory(ledger, accountId));
    } catch (e) {
      raiseError(errorMessage(e));
    } finally {
      barAction.current = false;
      setBusy(false);
    }
  }

  const isDirty = session !== null && isDirtyNow(session, dateText, enteredCents);

  const onDirtyChangeRef = useRef(onDirtyChange);
  const reportedDirtyRef = useRef(false);
  useEffect(() => {
    onDirtyChangeRef.current = onDirtyChange;
  });
  useEffect(() => {
    if (reportedDirtyRef.current === isDirty) return;
    reportedDirtyRef.current = isDirty;
    onDirtyChangeRef.current?.(isDirty);
  }, [isDirty]);
  useEffect(
    () => () => {
      if (reportedDirtyRef.current) {
        reportedDirtyRef.current = false;
        onDirtyChangeRef.current?.(false);
      }
    },
    [],
  );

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
  const showCheck = account !== null && hasCheckColumn(account);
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
        width: showCheck ? "md" : "lg",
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
        width: showCheck ? "fill" : "md",
        cell: (c) => (c.payee_id === null ? "" : (payees.get(c.payee_id)?.name ?? "")),
      },
      ...(showCheck
        ? [
            {
              id: "check",
              header: "Check #",
              width: "sm" as const,
              cell: (c: ReconcileCandidate) => c.check_number ?? "",
            },
          ]
        : []),
      { id: "memo", header: "Memo", width: "fill", cell: (c) => c.memo ?? "" },
      {
        id: "amount",
        header: "Amount",
        width: "md",
        align: "end",
        cell: (c) => <Money cents={natural(c.amount_cents)} />,
      },
    ];
  }, [accountType, showCheck, payees, sessionDate, handleToggle]);

  if (!loaded) {
    return (
      <section className="reconcile-page" aria-busy="true">
        <PageHeader title="Reconcile" />
        <Spinner label="Loading reconciliation…" />
        <Skeleton size="full" />
      </section>
    );
  }

  const closedReason = "This account is closed. Reopen it to start a reconciliation.";
  const startBlocked = account?.archived === true && session === null;
  const difference = balances?.differenceCents ?? null;
  let finishReason: string | null = null;
  if (session !== null && !canFinish && !busy) {
    if (isDirty) finishReason = "Select Update to apply your statement changes before you finish.";
    else if (balances === null && error === null) finishReason = "Calculating the difference…";
    else if (balances !== null && balances.differenceCents !== 0) {
      finishReason = "Difference must be 0.00 to finish.";
    }
  }

  return (
    <section className="reconcile-page">
      <PageHeader title="Reconcile" subtitle={account?.name ?? `Account ${accountId}`} />
      {error !== null && (
        <div ref={errorRef}>
          <InlineAlert tone="error" onDismiss={() => setError(null)}>
            {error}
          </InlineAlert>
        </div>
      )}
      <Toast
        message={
          finishedCount !== null
            ? `Reconciled ${plural(finishedCount, "transaction", "transactions")}`
            : null
        }
        durationMs={TOAST_LONG_DURATION_MS}
        onDismiss={() => setFinishedCount(null)}
      />
      <Toast
        message={
          emptyRecorded !== null ? `Recorded an empty statement for ${emptyRecorded}.` : null
        }
        onDismiss={() => setEmptyRecorded(null)}
      />
      {prefillNote !== null && <InlineAlert tone="info">{prefillNote}</InlineAlert>}
      {startBlocked && <InlineAlert tone="info">{closedReason}</InlineAlert>}

      <Card title="Statement">
        <div className="reconcile-form">
          <Field label="Statement date">
            <DateInput
              name="statement-date"
              value={dateText}
              onChange={(iso) => {
                setDateText(iso);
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
          <Button
            variant={session === null ? "primary" : "secondary"}
            disabled={busy || startBlocked}
            title={startBlocked ? closedReason : undefined}
            onClick={() => void handleStart()}
          >
            {session === null ? "Start" : "Update"}
          </Button>
        </div>
        {account !== null && (
          <AttachStatement
            repos={repos}
            account={{ id: account.id, name: account.name }}
            statementDate={dateText}
            endingBalanceCents={enteredCents}
          />
        )}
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
              className={
                showCheck
                  ? "reconcile-candidates reconcile-candidates--check"
                  : "reconcile-candidates"
              }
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

      <div className="reconcile-actions" ref={actionsRef}>
        <Toolbar aria-label="Reconcile actions">
          {session === null ? (
            <ToolbarButton
              key="back"
              ref={backRef}
              label="Back"
              icon={<ArrowLeft size={16} />}
              onClick={() => onClose(accountId)}
            />
          ) : (
            <>
              <ToolbarButton
                key="save-close"
                label="Save and close"
                icon={<Save size={16} />}
                disabled={busy}
                onClick={() => void handleSaveAndClose()}
              />
              {canRecordEmpty && (
                <ToolbarButton
                  label="Record empty statement"
                  icon={<CircleSlash size={16} />}
                  onClick={() => setConfirmEmpty(true)}
                />
              )}
              <ActionReason id={finishReasonId} className="reconcile-actions__reason">
                {finishReason}
              </ActionReason>
              <ToolbarButton
                label="Finish"
                variant="primary"
                icon={<Check size={16} />}
                className="reconcile-actions__finish"
                disabled={!canFinish}
                aria-describedby={finishReason !== null ? finishReasonId : undefined}
                onClick={() => void handleFinish()}
              />
            </>
          )}
        </Toolbar>
      </div>
    </section>
  );
}
