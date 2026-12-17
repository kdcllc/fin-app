import { useAccountChanges } from "../../account-changes";
import { useEffect, useMemo, useRef, useState } from "react";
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
  Toast,
  type DataTableColumn,
  type DataTableSort,
} from "../../components";
import { MoveSelectionBar } from "../categories/MoveSelectionBar";
import { useCategoryMove } from "../categories/useCategoryMove";
import { EditTransactionDialog } from "../transactions/EditTransactionDialog";

interface EntityTransactionsPaneProps {
  repos: Repositories;
  kind: EntityKind;
  id: number;
  name: string;
  /** Scopes the transactions to the period's inclusive bounds. */
  period: EntityPeriod;
  /** Reports the loaded count and total (null while loading or on error) for the details header. */
  onSummary?: (summary: { count: number; totalCents: number } | null) => void;
  /** The book is read-only: no ticks, moves or edits. */
  readOnly?: boolean;
  /** A move or an edit changed the book: reload the lists and counts around the pane. */
  onChanged?: () => void;
}

/** A settled result, tagged with the request it answers; anything else means "loading". */
type Settled =
  | { key: string; status: "error"; message: string }
  | { key: string; status: "ready"; data: EntityTransactions };
type PaneState = { status: "loading" } | Settled;

function memoLine(r: EntityTransactionRow): string {
  return [r.memo, r.check_number ? `Check #${r.check_number}` : ""].filter(Boolean).join(" · ");
}

/** The column the details header already names is left out; memo and check # sit on a muted line. */
function columnsFor(kind: EntityKind): Array<DataTableColumn<EntityTransactionRow>> {
  const primaryHeader = kind === "payee" ? "Category" : "Payee";
  const primaryText = (r: EntityTransactionRow) =>
    kind === "payee" ? r.category_name : (r.payee_name ?? "-");
  const otherHeader = kind === "account" ? "Category" : "Account";
  const otherText = (r: EntityTransactionRow) =>
    kind === "account" ? r.category_name : r.account_name;
  return [
    { id: "date", header: "Date", width: "sm", cell: (r) => r.date, sortValue: (r) => r.date },
    {
      id: "primary",
      header: primaryHeader,
      cell: (r) => (
        <span className="entity-tx__cell">
          <span>{primaryText(r)}</span>
          {memoLine(r) !== "" && <span className="entity-tx__sub">{memoLine(r)}</span>}
        </span>
      ),
      sortValue: (r) => primaryText(r).toLowerCase(),
    },
    {
      id: "other",
      header: otherHeader,
      cell: (r) => otherText(r),
      sortValue: (r) => otherText(r).toLowerCase(),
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
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function EntityTransactionsPane({
  repos,
  kind,
  id,
  name,
  period,
  onSummary,
  readOnly = false,
  onChanged,
}: EntityTransactionsPaneProps) {
  // `key` is the entity and period; a reload keeps showing the rows while the new ones load.
  const [settled, setSettled] = useState<Settled | null>(null);
  const [version, setVersion] = useState(0);
  // Changes made on another page or in a register tab while this one stays open.
  const { version: outsideVersion } = useAccountChanges();
  const periodKey = JSON.stringify(period);
  const scopeKey = `${kind}:${id}:${periodKey}`;
  const state: PaneState = settled?.key === scopeKey ? settled : { status: "loading" };
  const [sort, setSort] = useState<DataTableSort | null>({ columnId: "date", direction: "desc" });
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const [checkedScope, setCheckedScope] = useState(scopeKey);
  const [editId, setEditId] = useState<number | null>(null);
  const [notice, setNotice] = useState<{ id: number; message: string } | null>(null);
  const savedRef = useRef<number | null>(null);
  const noticeCounter = useRef(0);

  // Selection clears when the entity or the period changes.
  if (checkedScope !== scopeKey) {
    setCheckedScope(scopeKey);
    setChecked(new Set());
  }

  const reload = () => setVersion((n) => n + 1);
  const move = useCategoryMove({
    repos,
    onChanged: () => {
      setChecked(new Set());
      reload();
      onChanged?.();
    },
  });

  useEffect(() => {
    // `cancelled` makes responses for a previous selection (or reload) inert.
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
        if (cancelled) return;
        setSettled({ key: scopeKey, status: "ready", data });
        const saved = savedRef.current;
        if (saved !== null) {
          savedRef.current = null;
          const stays = data.rows.some((r) => r.transaction_id === saved);
          noticeCounter.current += 1;
          setNotice({
            id: noticeCounter.current,
            message: stays
              ? "Transaction saved."
              : `Transaction saved. It is no longer in this list for “${name}”.`,
          });
        }
      },
      (error: unknown) => {
        if (!cancelled) setSettled({ key: scopeKey, status: "error", message: messageOf(error) });
      },
    );
    return () => {
      cancelled = true;
    };
    // `period` is captured through `periodKey` (stable string) in scopeKey; `name` only words
    // a notice.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repos, kind, id, scopeKey, version, outsideVersion]);

  const ready = state.status === "ready" ? state.data : null;
  useEffect(() => {
    onSummary?.(ready ? { count: ready.count, totalCents: ready.total_cents } : null);
  }, [ready, onSummary]);

  const columns = useMemo(() => columnsFor(kind), [kind]);
  const rows = useMemo(() => (ready ? ready.rows : []), [ready]);
  const getRowId = useMemo(
    () => (row: EntityTransactionRow) =>
      row.split_id === null ? `t${row.transaction_id}` : String(row.split_id),
    [],
  );
  const shownChecked = useMemo(
    () => new Set(rows.map(getRowId).filter((rowId) => checked.has(rowId))),
    [rows, getRowId, checked],
  );
  const checkedRows = rows.filter((r) => shownChecked.has(getRowId(r)));

  function startMove() {
    if (kind === "category") {
      move.openMove({
        splitIds: checkedRows.flatMap((r) => (r.split_id === null ? [] : [r.split_id])),
      });
    } else {
      move.openMove({ transactionIds: [...new Set(checkedRows.map((r) => r.transaction_id))] });
    }
  }

  return (
    <div className="entity-tx">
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
          <Button
            size="sm"
            onClick={() => {
              setSettled(null);
              reload();
            }}
          >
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
              {`Showing the first ${state.data.rows.length} of ${state.data.count} transactions. The total covers all ${state.data.count}.${
                readOnly ? "" : " Select all covers only the rows shown."
              }`}
            </InlineAlert>
          )}
          {!readOnly && (
            <MoveSelectionBar
              count={checkedRows.length}
              totalCents={
                kind === "category"
                  ? checkedRows.reduce((sum, r) => sum + r.amount_cents, 0)
                  : undefined
              }
              onMove={startMove}
              onClear={() => setChecked(new Set())}
            />
          )}
          <DataTable
            aria-label={`Transactions for ${name}`}
            columns={columns}
            rows={rows}
            getRowId={getRowId}
            zebra
            sort={sort}
            onSortChange={setSort}
            checkedIds={readOnly ? undefined : shownChecked}
            onCheckedChange={readOnly ? undefined : setChecked}
            checkLabel={(row) =>
              `Select ${row.date} ${kind === "payee" ? row.category_name : (row.payee_name ?? row.category_name)}`
            }
            onOpen={readOnly ? undefined : (_rowId, row) => setEditId(row.transaction_id)}
          />
        </>
      )}

      {move.element}
      {editId !== null && (
        <EditTransactionDialog
          repos={repos}
          transactionId={editId}
          onClose={() => setEditId(null)}
          onSaved={(savedId) => {
            savedRef.current = savedId;
            setEditId(null);
            reload();
            onChanged?.();
          }}
        />
      )}
      <Toast
        key={notice?.id ?? 0}
        message={notice?.message ?? null}
        onDismiss={() => setNotice(null)}
      />
    </div>
  );
}
