import { useEffect, useMemo, useState } from "react";
import {
  listEntityTransactions,
  periodBounds,
  type EntityKind,
  type EntityPeriod,
  type EntityTransactionRow,
  type EntityTransactions,
  type Repositories,
} from "../../core";
import {
  Button,
  DataTable,
  EmptyState,
  InlineAlert,
  Money,
  Skeleton,
  type DataTableColumn,
  type DataTableSort,
} from "../../components";
import { formatPeriodLabel } from "./entity-search";

interface EntityTransactionsPaneProps {
  repos: Repositories;
  kind: EntityKind;
  id: number;
  name: string;
  /** Scopes the transactions to the period's inclusive bounds. */
  period: EntityPeriod;
  onClose: () => void;
}

/** A settled result, tagged with the request it answers; anything else means "loading". */
type Settled =
  | { key: string; status: "error"; message: string }
  | { key: string; status: "ready"; data: EntityTransactions };
type PaneState = { status: "loading" } | Settled;

const KIND_TITLE: Record<EntityKind, string> = {
  payee: "Payee",
  account: "Account",
  category: "Category",
};

const COLUMNS: Array<DataTableColumn<EntityTransactionRow>> = [
  { id: "date", header: "Date", width: "sm", cell: (r) => r.date, sortValue: (r) => r.date },
  {
    id: "account",
    header: "Account",
    cell: (r) => r.account_name,
    sortValue: (r) => r.account_name.toLowerCase(),
  },
  {
    id: "payee",
    header: "Payee",
    cell: (r) => r.payee_name ?? "-",
    sortValue: (r) => r.payee_name?.toLowerCase() ?? null,
  },
  {
    id: "category",
    header: "Category",
    cell: (r) => r.category_name,
    sortValue: (r) => r.category_name.toLowerCase(),
  },
  {
    id: "memo",
    header: "Memo",
    cell: (r) => r.memo,
    sortValue: (r) => (r.memo === "" ? null : r.memo.toLowerCase()),
  },
  {
    id: "check_number",
    header: "Check #",
    width: "sm",
    cell: (r) => r.check_number ?? "",
    sortValue: (r) => r.check_number,
  },
  {
    id: "amount",
    header: "Amount",
    width: "md",
    align: "end",
    cell: (r) => <Money cents={r.amount_cents} />,
    sortValue: (r) => r.amount_cents,
  },
];

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function EntityTransactionsPane({
  repos,
  kind,
  id,
  name,
  period,
  onClose,
}: EntityTransactionsPaneProps) {
  const [settled, setSettled] = useState<Settled | null>(null);
  const [attempt, setAttempt] = useState(0);
  const periodKey = JSON.stringify(period);
  const requestKey = `${kind}:${id}:${periodKey}:${attempt}`;
  const state: PaneState = settled?.key === requestKey ? settled : { status: "loading" };
  const [sort, setSort] = useState<DataTableSort | null>({ columnId: "date", direction: "desc" });

  useEffect(() => {
    // `cancelled` makes responses for a previous selection (or retry) inert.
    let cancelled = false;
    const { from, to } = periodBounds(period);
    listEntityTransactions(
      repos,
      {
        kind,
        id,
      },
      { from: from ?? undefined, to: to ?? undefined },
    ).then(
      (data) => {
        if (!cancelled) setSettled({ key: requestKey, status: "ready", data });
      },
      (error: unknown) => {
        if (!cancelled) setSettled({ key: requestKey, status: "error", message: messageOf(error) });
      },
    );
    return () => {
      cancelled = true;
    };
    // `period` is captured through `periodKey` (stable string) in requestKey.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repos, kind, id, requestKey]);

  const rows = state.status === "ready" ? state.data.rows : [];
  const getRowId = useMemo(
    () => (row: EntityTransactionRow) =>
      row.split_id === null ? `t${row.transaction_id}` : String(row.split_id),
    [],
  );

  return (
    <aside className="entity-pane" aria-label={`${name} transactions`}>
      <header className="entity-pane__header">
        <div className="entity-pane__titles">
          <p className="entity-pane__kind">{KIND_TITLE[kind]}</p>
          <h3 className="entity-pane__title">{name}</h3>
          <p className="entity-pane__period">{formatPeriodLabel(period)}</p>
        </div>
        <Button size="sm" aria-label={`Close ${name} transactions`} onClick={onClose}>
          Close
        </Button>
      </header>

      {state.status === "loading" && (
        <div role="status" aria-label="Loading transactions" className="entity-pane__skeleton">
          <Skeleton size="full" />
          <Skeleton size="full" />
          <Skeleton size="full" />
        </div>
      )}

      {state.status === "error" && (
        <InlineAlert tone="error" title="Could not load transactions">
          <p>{state.message}</p>
          <Button size="sm" onClick={() => setAttempt((n) => n + 1)}>
            Retry
          </Button>
        </InlineAlert>
      )}

      {state.status === "ready" && state.data.count === 0 && (
        <EmptyState title={`No transactions for ${name}`} />
      )}

      {state.status === "ready" && state.data.count > 0 && (
        <>
          {state.data.truncated && (
            <InlineAlert tone="info">
              {`Showing the first ${state.data.rows.length} of ${state.data.count} transactions. The total covers all ${state.data.count}.`}
            </InlineAlert>
          )}
          <DataTable
            aria-label={`Transactions for ${name}`}
            columns={COLUMNS}
            rows={rows}
            getRowId={getRowId}
            zebra
            sort={sort}
            onSortChange={setSort}
          />
          <footer className="entity-pane__footer">
            <span>{`${state.data.count} transaction${state.data.count === 1 ? "" : "s"}`}</span>
            <span>
              Total <Money cents={state.data.total_cents} />
            </span>
          </footer>
        </>
      )}
    </aside>
  );
}
