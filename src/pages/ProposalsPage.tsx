/**
 * Proposals page: one grid of every change set (staged, committed, undone, rejected) with a
 * status filter and multi-select delete. Selecting a row opens its detail below the grid:
 * per-row accept/reject, commit and reject for a staged set; Undo for a committed one. All data
 * access goes through the core change-set functions and repositories.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Trash2 } from "lucide-react";
import { useAccountChangeSync } from "../account-changes";
import {
  StaleChangeError,
  commitChangeSet,
  decideItems,
  deleteChangeSets,
  rejectChangeSet,
  undoChangeSet,
  type ChangeDecision,
  type ChangeSet,
  type ChangeSetStatus,
  type Repositories,
} from "../core";
import {
  Button,
  ConfirmDialog,
  DataTable,
  EmptyState,
  InlineAlert,
  PageHeader,
  Select,
  Spinner,
  TOAST_LONG_DURATION_MS,
  Toast,
  type DataTableColumn,
} from "../components";
import { dependsOnRejected } from "./proposals/chained";
import { ItemTable } from "./proposals/ItemTable";
import { loadChangeNames, describe, type ChangeNames } from "./proposals/names";

interface SetError {
  message: string;
  staleIds: number[];
}

type StatusFilter = "all" | ChangeSetStatus;

const STATUS_LABEL: Record<ChangeSetStatus, string> = {
  staged: "Staged",
  committed: "Committed",
  undone: "Undone",
  rejected: "Rejected",
};
const FILTERS: StatusFilter[] = ["all", "staged", "committed", "undone", "rejected"];

const DATE_TIME = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function errorText(e: unknown): string {
  return e instanceof Error && e.message !== "" ? e.message : String(e);
}

function toSetError(e: unknown): SetError {
  return { message: errorText(e), staleIds: e instanceof StaleChangeError ? e.itemIds : [] };
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : DATE_TIME.format(d);
}

function plural(n: number, word = "change"): string {
  return `${n} ${n === 1 ? word : `${word}s`}`;
}

/** Items a set shows: every item while staged or rejected, else the applied ones. */
function shownItems(set: ChangeSet) {
  return set.status === "staged" || set.status === "rejected"
    ? set.items
    : set.items.filter((i) => i.applied);
}

/** The latest committed / undone time, or null. */
function lastActivity(set: ChangeSet): { label: string; at: string } | null {
  if (set.undone_at !== null) return { label: "Undone", at: set.undone_at };
  if (set.committed_at !== null) return { label: "Committed", at: set.committed_at };
  return null;
}

export interface ProposalsPageProps {
  repos: Repositories;
  /** Set to select, scroll into view and highlight (opened from a chat proposal card). */
  focusChangeSetId?: number | null;
}

export function ProposalsPage({ repos, focusChangeSetId = null }: ProposalsPageProps) {
  const detailRef = useRef<HTMLElement>(null);
  const inFlightRef = useRef(false);
  const mountedRef = useRef(true);
  const [sets, setSets] = useState<ChangeSet[] | null>(null);
  const [names, setNames] = useState<ChangeNames | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [decisions, setDecisions] = useState<Map<number, ChangeDecision>>(new Map());
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [errors, setErrors] = useState<Map<number, SetError>>(new Map());
  const [filter, setFilter] = useState<StatusFilter>("all");
  const [selectedId, setSelectedId] = useState<number | null>(focusChangeSetId);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [rejectTarget, setRejectTarget] = useState<ChangeSet | null>(null);
  const [undoTarget, setUndoTarget] = useState<ChangeSet | null>(null);
  const [deleteTargets, setDeleteTargets] = useState<ChangeSet[] | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const reload = useCallback(async (): Promise<void> => {
    try {
      const [list, loadedNames] = await Promise.all([
        repos.changeSets.list({ limit: 200 }),
        loadChangeNames(repos),
      ]);
      if (!mountedRef.current) return;
      setSets(list);
      setNames(loadedNames);
      setLoadError(null);
      // Drop selection and checks that point at sets which are gone.
      const ids = new Set(list.map((s) => s.id));
      setSelectedId((id) => (id !== null && ids.has(id) ? id : null));
      setChecked((c) => new Set([...c].filter((id) => ids.has(Number(id)))));
    } catch (e) {
      if (!mountedRef.current) return;
      setLoadError(`Could not load proposals: ${errorText(e)}`);
      setSets((s) => s ?? []);
    }
  }, [repos]);

  useEffect(() => {
    void reload();
  }, [reload]);
  // What proposals show (names, current values) follows changes made on other pages.
  const notifyTransactionChange = useAccountChangeSync(() => void reload());

  const ready = sets !== null && names !== null;

  // First load: open the requested set, else the newest staged one, else the newest one.
  const initialPick = useRef(false);
  useEffect(() => {
    if (!ready || initialPick.current) return;
    initialPick.current = true;
    if (focusChangeSetId !== null && sets.some((s) => s.id === focusChangeSetId)) {
      setSelectedId(focusChangeSetId);
      return;
    }
    setSelectedId(sets.find((s) => s.status === "staged")?.id ?? sets[0]?.id ?? null);
  }, [ready, sets, focusChangeSetId]);

  useEffect(() => {
    if (!ready || focusChangeSetId === null || selectedId !== focusChangeSetId) return;
    const el = detailRef.current;
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest" });
      el.focus({ preventScroll: true });
    }
  }, [ready, focusChangeSetId, selectedId]);

  async function run(setId: number | null, action: () => Promise<string>): Promise<void> {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setBusy(true);
    setStatus(null);
    if (setId !== null) {
      setErrors((m) => {
        const next = new Map(m);
        next.delete(setId);
        return next;
      });
    }
    try {
      const message = await action();
      if (mountedRef.current) setStatus(message);
      await reload();
    } catch (e) {
      if (mountedRef.current) {
        if (setId !== null) setErrors((m) => new Map(m).set(setId, toSetError(e)));
        else setLoadError(errorText(e));
      }
      await reload();
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }

  function decisionOf(set: ChangeSet, itemId: number): ChangeDecision {
    return decisions.get(itemId) ?? set.items.find((i) => i.id === itemId)?.decision ?? "pending";
  }

  function decideAll(set: ChangeSet, decision: "accepted" | "rejected"): void {
    setDecisions((m) => {
      const next = new Map(m);
      for (const item of set.items) next.set(item.id, decision);
      return next;
    });
  }

  function commit(set: ChangeSet): void {
    const chosen = set.items
      .map((i) => ({ item_id: i.id, decision: decisionOf(set, i.id) }))
      .filter(
        (d): d is { item_id: number; decision: "accepted" | "rejected" } =>
          d.decision === "accepted" || d.decision === "rejected",
      );
    void run(set.id, async () => {
      await decideItems(repos, set.id, chosen);
      const done = await commitChangeSet(repos, set.id);
      notifyTransactionChange();
      return `Applied ${plural(done.items.filter((i) => i.applied).length)}`;
    });
  }

  function reject(set: ChangeSet): void {
    void run(set.id, async () => {
      await rejectChangeSet(repos, set.id);
      return `Rejected “${set.title}”`;
    });
  }

  function undo(set: ChangeSet): void {
    setUndoTarget(null);
    void run(set.id, async () => {
      const done = await undoChangeSet(repos, set.id);
      notifyTransactionChange();
      return `Undid ${plural(done.items.filter((i) => i.applied).length)}`;
    });
  }

  function remove(targets: ChangeSet[]): void {
    setDeleteTargets(null);
    void run(null, async () => {
      const removed = await deleteChangeSets(
        repos,
        targets.map((s) => s.id),
      );
      setErrors((m) => {
        const next = new Map(m);
        for (const s of targets) next.delete(s.id);
        return next;
      });
      return `Deleted ${plural(removed, "proposal")}`;
    });
  }

  const all = useMemo(() => sets ?? [], [sets]);
  const counts = useMemo(() => {
    const c: Record<StatusFilter, number> = {
      all: all.length,
      staged: 0,
      committed: 0,
      undone: 0,
      rejected: 0,
    };
    for (const s of all) c[s.status] += 1;
    return c;
  }, [all]);
  const rows = filter === "all" ? all : all.filter((s) => s.status === filter);
  const visibleChecked = rows.filter((s) => checked.has(String(s.id)));
  const selected = rows.find((s) => s.id === selectedId) ?? null;

  const columns: DataTableColumn<ChangeSet>[] = [
    {
      id: "status",
      header: "Status",
      width: "sm",
      sortValue: (s) => STATUS_LABEL[s.status],
      cell: (s) => (
        <span className={`proposal-badge proposal-badge--${s.status}`}>
          {STATUS_LABEL[s.status]}
        </span>
      ),
    },
    {
      id: "title",
      header: "Proposal",
      width: "fill",
      sortValue: (s) => s.title.toLowerCase(),
      cell: (s) => (
        <span className="proposal-grid__title" title={s.title}>
          {s.title}
        </span>
      ),
    },
    {
      id: "changes",
      header: "Changes",
      width: "xs",
      align: "end",
      sortValue: (s) => shownItems(s).length,
      cell: (s) => <span className="proposal-grid__num">{shownItems(s).length}</span>,
    },
    {
      id: "proposed",
      header: "Proposed",
      width: "md",
      sortValue: (s) => s.created_at,
      cell: (s) => <time dateTime={s.created_at}>{formatTime(s.created_at)}</time>,
    },
    {
      id: "activity",
      header: "Last Activity",
      width: "md",
      sortValue: (s) => lastActivity(s)?.at ?? null,
      cell: (s) => {
        const last = lastActivity(s);
        return last === null ? (
          <span className="proposal-muted">—</span>
        ) : (
          <span>
            {last.label} <time dateTime={last.at}>{formatTime(last.at)}</time>
          </span>
        );
      },
    },
  ];

  function errorBlock(setId: number) {
    const err = errors.get(setId);
    if (err === undefined) return null;
    const set = sets?.find((s) => s.id === setId);
    const stale = set?.items.filter((i) => err.staleIds.includes(i.id)) ?? [];
    return (
      <InlineAlert tone="error">
        <p>{err.message}</p>
        {stale.length > 0 && names !== null && (
          <ul className="proposal-stale-list">
            {stale.map((i) => (
              <li key={i.id}>
                Row {i.seq}: {describe(i, names).label} —{" "}
                {dependsOnRejected(i, set?.items ?? [], (x) => decisionOf(set as ChangeSet, x.id))
                  ? "depends on a rejected change"
                  : "changed since it was proposed"}
              </li>
            ))}
          </ul>
        )}
      </InlineAlert>
    );
  }

  function detail(set: ChangeSet, loadedNames: ChangeNames) {
    const staged = set.status === "staged";
    const err = errors.get(set.id);
    const last = lastActivity(set);
    const accepted = set.items.filter((i) => decisionOf(set, i.id) === "accepted").length;
    return (
      <article
        ref={detailRef}
        className={
          set.id === focusChangeSetId ? "proposal-set proposal-set--focused" : "proposal-set"
        }
        data-change-set-id={set.id}
        tabIndex={-1}
        aria-label={`${staged ? "Staged" : "History"}: ${set.title}`}
      >
        <header className="proposal-set__header">
          <h2 className="proposal-set__title">{set.title}</h2>
          <span className="proposal-set__meta">
            <span className={`proposal-badge proposal-badge--${set.status}`}>
              {STATUS_LABEL[set.status]}
            </span>{" "}
            · {plural(shownItems(set).length)} · proposed{" "}
            <time dateTime={set.created_at}>{formatTime(set.created_at)}</time>
            {last !== null && (
              <>
                {" "}
                · {last.label.toLowerCase()} <time dateTime={last.at}>{formatTime(last.at)}</time>
              </>
            )}
          </span>
        </header>
        {staged && (
          <div className="proposal-actions">
            <Button size="sm" disabled={busy} onClick={() => decideAll(set, "accepted")}>
              Accept all
            </Button>
            <Button size="sm" disabled={busy} onClick={() => decideAll(set, "rejected")}>
              Reject all
            </Button>
          </div>
        )}
        {staged ? (
          <ItemTable
            items={set.items}
            names={loadedNames}
            decisions={new Map(set.items.map((i) => [i.id, decisionOf(set, i.id)]))}
            onDecide={(id, d) => setDecisions((m) => new Map(m).set(id, d))}
            disabled={busy}
            staleIds={err?.staleIds}
          />
        ) : shownItems(set).length > 0 ? (
          <ItemTable items={shownItems(set)} names={loadedNames} staleIds={err?.staleIds} />
        ) : (
          <p className="proposal-muted">No changes were applied.</p>
        )}
        {errorBlock(set.id)}
        <div className="proposal-actions proposal-actions--footer">
          {staged && (
            <>
              <Button
                variant="primary"
                disabled={busy || accepted === 0}
                onClick={() => commit(set)}
              >
                Commit accepted
              </Button>
              <Button variant="danger" disabled={busy} onClick={() => setRejectTarget(set)}>
                Reject set
              </Button>
            </>
          )}
          {set.status === "committed" && (
            <Button
              disabled={busy}
              aria-label={`Undo ${set.title}`}
              onClick={() => setUndoTarget(set)}
            >
              Undo
            </Button>
          )}
          <Button
            variant="ghost"
            disabled={busy}
            aria-label={`Delete ${set.title}`}
            onClick={() => setDeleteTargets([set])}
          >
            <Trash2 size={16} aria-hidden="true" /> Delete
          </Button>
        </div>
      </article>
    );
  }

  const deleteCount = deleteTargets?.length ?? 0;
  const deletesCommitted = deleteTargets?.some((s) => s.status === "committed") === true;
  const deletesStaged = deleteTargets?.some((s) => s.status === "staged") === true;

  return (
    <section className="page proposals-page">
      <PageHeader
        title="Proposals"
        subtitle="Changes the assistant proposes in Ask wait here. Nothing changes your book until you commit them."
      />
      {loadError !== null && <InlineAlert tone="error">{loadError}</InlineAlert>}
      <Toast
        message={status}
        durationMs={TOAST_LONG_DURATION_MS}
        onDismiss={() => setStatus(null)}
      />
      {!ready ? (
        loadError === null && <Spinner label="Loading proposals…" />
      ) : all.length === 0 ? (
        <EmptyState
          title="Nothing to review"
          description="Changes the assistant proposes in Ask appear here before anything is applied."
        />
      ) : (
        <>
          <div className="proposal-toolbar">
            <label className="proposal-toolbar__filter">
              <span>Show</span>
              <Select
                name="proposal-status"
                value={filter}
                onChange={(e) => setFilter(e.target.value as StatusFilter)}
              >
                {FILTERS.map((f) => (
                  <option key={f} value={f}>
                    {f === "all" ? "All" : STATUS_LABEL[f]} ({counts[f]})
                  </option>
                ))}
              </Select>
            </label>
            <span className="proposal-toolbar__count">
              {visibleChecked.length > 0 ? `${visibleChecked.length} selected` : ""}
            </span>
            <Button
              variant="danger"
              size="sm"
              disabled={busy || visibleChecked.length === 0}
              onClick={() => setDeleteTargets(visibleChecked)}
            >
              <Trash2 size={16} aria-hidden="true" />
              {visibleChecked.length > 0
                ? `Delete Selected (${visibleChecked.length})`
                : "Delete Selected"}
            </Button>
          </div>
          <DataTable
            aria-label="Proposals"
            className="proposal-grid"
            columns={columns}
            rows={rows}
            getRowId={(s) => String(s.id)}
            zebra
            selectedId={selectedId === null ? null : String(selectedId)}
            onSelect={(id) => setSelectedId(Number(id))}
            checkedIds={checked}
            onCheckedChange={setChecked}
            checkLabel={(s) => `Select ${s.title}`}
            emptyState={<p className="proposal-muted">No proposals with this status.</p>}
          />
          {selected === null ? (
            <p className="proposal-muted proposal-hint">Select a proposal to see its changes.</p>
          ) : (
            detail(selected, names)
          )}
        </>
      )}
      <ConfirmDialog
        open={rejectTarget !== null}
        title="Reject this set?"
        message={
          rejectTarget === null
            ? ""
            : `“${rejectTarget.title}” will be marked rejected and nothing will be applied.`
        }
        confirmLabel="Confirm reject"
        cancelLabel="Keep"
        tone="danger"
        onConfirm={() => {
          const target = rejectTarget;
          setRejectTarget(null);
          if (target !== null) reject(target);
        }}
        onCancel={() => setRejectTarget(null)}
      />
      <ConfirmDialog
        open={undoTarget !== null}
        title={
          undoTarget === null
            ? "Undo changes?"
            : `Undo ${plural(undoTarget.items.filter((i) => i.applied).length)}?`
        }
        message={
          undoTarget === null ? "" : `This restores the previous values for “${undoTarget.title}”.`
        }
        confirmLabel="Confirm undo"
        tone="danger"
        onConfirm={() => {
          if (undoTarget !== null) undo(undoTarget);
        }}
        onCancel={() => setUndoTarget(null)}
      />
      <ConfirmDialog
        open={deleteTargets !== null}
        title={
          deleteCount === 1 && deleteTargets !== null
            ? `Delete “${deleteTargets[0].title}”?`
            : `Delete ${plural(deleteCount, "proposal")}?`
        }
        message={[
          "They are removed from this list for good.",
          deletesCommitted
            ? "Changes already applied stay in your book, but you can no longer undo them here."
            : "",
          deletesStaged ? "Staged changes are discarded without being applied." : "",
        ]
          .filter((s) => s !== "")
          .join(" ")}
        confirmLabel="Delete Proposals"
        cancelLabel="Keep"
        tone="danger"
        onConfirm={() => {
          if (deleteTargets !== null) remove(deleteTargets);
        }}
        onCancel={() => setDeleteTargets(null)}
      />
    </section>
  );
}
