/**
 * Proposals page: staged change sets awaiting review (per-row accept/reject, commit, reject)
 * and a history of committed / undone / rejected sets with Undo. All data access goes through
 * the core change-set functions and repositories.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useAccountChangeSync } from "../account-changes";
import {
  StaleChangeError,
  commitChangeSet,
  decideItems,
  rejectChangeSet,
  undoChangeSet,
  type ChangeDecision,
  type ChangeSet,
  type Repositories,
} from "../core";
import {
  Button,
  ConfirmDialog,
  EmptyState,
  InlineAlert,
  PageHeader,
  Spinner,
  TOAST_LONG_DURATION_MS,
  Toast,
} from "../components";
import { ItemTable } from "./proposals/ItemTable";
import { loadChangeNames, describe, type ChangeNames } from "./proposals/names";

interface SetError {
  message: string;
  staleIds: number[];
}

function errorText(e: unknown): string {
  return e instanceof Error && e.message !== "" ? e.message : String(e);
}

function toSetError(e: unknown): SetError {
  return { message: errorText(e), staleIds: e instanceof StaleChangeError ? e.itemIds : [] };
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

function plural(n: number): string {
  return `${n} ${n === 1 ? "change" : "changes"}`;
}

export interface ProposalsPageProps {
  repos: Repositories;
  /** Set to scroll into view and highlight (opened from a chat proposal card). */
  focusChangeSetId?: number | null;
}

export function ProposalsPage({ repos, focusChangeSetId = null }: ProposalsPageProps) {
  const rootRef = useRef<HTMLElement>(null);
  const inFlightRef = useRef(false);
  const mountedRef = useRef(true);
  const [sets, setSets] = useState<ChangeSet[] | null>(null);
  const [names, setNames] = useState<ChangeNames | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [decisions, setDecisions] = useState<Map<number, ChangeDecision>>(new Map());
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [errors, setErrors] = useState<Map<number, SetError>>(new Map());
  const [rejectTarget, setRejectTarget] = useState<ChangeSet | null>(null);
  const [undoTarget, setUndoTarget] = useState<ChangeSet | null>(null);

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
  useEffect(() => {
    if (!ready || focusChangeSetId === null) return;
    const el = rootRef.current?.querySelector(`[data-change-set-id="${focusChangeSetId}"]`);
    if (el instanceof HTMLElement && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "center" });
      el.focus({ preventScroll: true });
    }
  }, [ready, focusChangeSetId]);

  /** Runs one action with the in-flight guard; returns whether it succeeded. */
  async function run(setId: number, action: () => Promise<string>): Promise<void> {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setBusy(true);
    setStatus(null);
    setErrors((m) => {
      const next = new Map(m);
      next.delete(setId);
      return next;
    });
    try {
      const message = await action();
      if (mountedRef.current) setStatus(message);
      await reload();
    } catch (e) {
      if (mountedRef.current) setErrors((m) => new Map(m).set(setId, toSetError(e)));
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
      return `Rejected "${set.title}"`;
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

  const staged = (sets ?? []).filter((s) => s.status === "staged");
  const history = (sets ?? []).filter((s) => s.status !== "staged");

  function errorBlock(setId: number) {
    const err = errors.get(setId);
    if (err === undefined) return null;
    const set = sets?.find((s) => s.id === setId);
    const rows = set?.items.filter((i) => err.staleIds.includes(i.id)) ?? [];
    return (
      <InlineAlert tone="error">
        <p>{err.message}</p>
        {rows.length > 0 && names !== null && (
          <ul className="proposal-stale-list">
            {rows.map((i) => (
              <li key={i.id}>
                Row {i.seq}: {describe(i, names).label} — changed since it was proposed
              </li>
            ))}
          </ul>
        )}
      </InlineAlert>
    );
  }

  return (
    <section className="page proposals-page" ref={rootRef}>
      <PageHeader title="Proposals" />
      {loadError !== null && <InlineAlert tone="error">{loadError}</InlineAlert>}
      <Toast
        message={status}
        durationMs={TOAST_LONG_DURATION_MS}
        onDismiss={() => setStatus(null)}
      />
      {!ready ? (
        loadError === null && <Spinner label="Loading proposals…" />
      ) : (
        <>
          <section aria-labelledby="proposals-staged-heading" className="proposal-section">
            <h2 id="proposals-staged-heading">Staged</h2>
            {staged.length === 0 && (
              <EmptyState
                title="Nothing to review"
                description="Changes the assistant proposes in Ask appear here before anything is applied."
              />
            )}
            {staged.map((set) => {
              const accepted = set.items.filter((i) => decisionOf(set, i.id) === "accepted").length;
              const decisionMap = new Map(set.items.map((i) => [i.id, decisionOf(set, i.id)]));
              const err = errors.get(set.id);
              return (
                <article
                  key={set.id}
                  className={
                    set.id === focusChangeSetId
                      ? "proposal-set proposal-set--focused"
                      : "proposal-set"
                  }
                  data-change-set-id={set.id}
                  tabIndex={-1}
                  aria-label={`Staged: ${set.title}`}
                >
                  <header className="proposal-set__header">
                    <h3>{set.title}</h3>
                    <span className="proposal-set__meta">
                      {plural(set.items.length)} · proposed {formatTime(set.created_at)}
                    </span>
                  </header>
                  <div className="proposal-actions">
                    <Button size="sm" disabled={busy} onClick={() => decideAll(set, "accepted")}>
                      Accept all
                    </Button>
                    <Button size="sm" disabled={busy} onClick={() => decideAll(set, "rejected")}>
                      Reject all
                    </Button>
                  </div>
                  <ItemTable
                    items={set.items}
                    names={names}
                    decisions={decisionMap}
                    onDecide={(id, d) => setDecisions((m) => new Map(m).set(id, d))}
                    disabled={busy}
                    staleIds={err?.staleIds}
                  />
                  {errorBlock(set.id)}
                  <div className="proposal-actions">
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
                  </div>
                </article>
              );
            })}
          </section>
          <section aria-labelledby="proposals-history-heading" className="proposal-section">
            <h2 id="proposals-history-heading">History</h2>
            {history.length === 0 && <p className="proposal-muted">No committed proposals yet.</p>}
            {history.map((set) => {
              const applied = set.items.filter((i) => i.applied);
              const shown = set.status === "rejected" ? set.items : applied;
              const err = errors.get(set.id);
              return (
                <article
                  key={set.id}
                  className={
                    set.id === focusChangeSetId
                      ? "proposal-set proposal-set--focused"
                      : "proposal-set"
                  }
                  data-change-set-id={set.id}
                  tabIndex={-1}
                  aria-label={`History: ${set.title}`}
                >
                  <header className="proposal-set__header">
                    <h3>{set.title}</h3>
                    <span className="proposal-set__meta">
                      <span className="proposal-badge">{set.status}</span> · proposed{" "}
                      <time dateTime={set.created_at}>{formatTime(set.created_at)}</time>
                      {set.committed_at !== null && (
                        <>
                          {" "}
                          · committed{" "}
                          <time dateTime={set.committed_at}>{formatTime(set.committed_at)}</time>
                        </>
                      )}
                      {set.undone_at !== null && (
                        <>
                          {" "}
                          · undone <time dateTime={set.undone_at}>{formatTime(set.undone_at)}</time>
                        </>
                      )}
                    </span>
                  </header>
                  <details>
                    <summary>{plural(shown.length)}</summary>
                    <ItemTable items={shown} names={names} staleIds={err?.staleIds} />
                  </details>
                  {errorBlock(set.id)}
                  {set.status === "committed" && (
                    <div className="proposal-actions">
                      <Button
                        disabled={busy}
                        aria-label={`Undo ${set.title}`}
                        onClick={() => setUndoTarget(set)}
                      >
                        Undo
                      </Button>
                    </div>
                  )}
                </article>
              );
            })}
          </section>
        </>
      )}
      <ConfirmDialog
        open={rejectTarget !== null}
        title="Reject this set?"
        message={
          rejectTarget === null
            ? ""
            : `“${rejectTarget.title}” will move to History as rejected and nothing will be applied.`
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
    </section>
  );
}
