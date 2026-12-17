/** Choose a category and see exactly what a move would do before it happens. */
import { useEffect, useId, useMemo, useState } from "react";
import { Button, Checkbox, Dialog, InlineAlert, Money, TextInput } from "../../components";
import {
  planCategoryMove,
  type CategoryMovePlan,
  type CategoryMoveSelection,
  type CategoryMoveSkipReason,
  type LedgerAccount,
  type Repositories,
} from "../../core";
import { accountPath } from "../accounts/account-utils";

export interface MoveToCategoryDialogProps {
  open: boolean;
  repos: Repositories;
  /** Keep the object stable while the dialog is open; a new one re-plans. */
  selection: CategoryMoveSelection;
  /** Runs the move; throw to keep the dialog open with the message shown. */
  onConfirm: (targetId: number, setPayeeDefaults: boolean) => Promise<void>;
  onClose: () => void;
}

interface CategoryChoice {
  id: number;
  path: string;
}

const SKIP_WORDS: Record<CategoryMoveSkipReason, (n: number) => string> = {
  split_payment: (n) =>
    n === 1
      ? "1 split payment stays as it is: open it to change its parts."
      : `${n} split payments stay as they are: open one to change its parts.`,
  no_category: (n) =>
    `${n} ${n === 1 ? "has" : "have"} no expense category (transfers and income cannot move).`,
  already_there: (n) => `${n} ${n === 1 ? "is" : "are"} already in this category.`,
  missing: (n) => `${n} no longer ${n === 1 ? "exists" : "exist"}.`,
};

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

export function MoveToCategoryDialog({
  open,
  repos,
  selection,
  onConfirm,
  onClose,
}: MoveToCategoryDialogProps) {
  const [choices, setChoices] = useState<CategoryChoice[]>([]);
  const [search, setSearch] = useState("");
  const [targetId, setTargetId] = useState<number | null>(null);
  const [plan, setPlan] = useState<{ key: string; value: CategoryMovePlan } | null>(null);
  const [setDefaults, setSetDefaults] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reasonId = useId();
  const searchId = useId();

  // Mount it only while it is shown: every opening then starts clean.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void (async () => {
      try {
        const accounts = await repos.ledger.listAccounts();
        if (cancelled) return;
        // Without the Expenses root, like the other category lists.
        const byId = new Map<number, LedgerAccount>(
          accounts.filter((a) => a.system_role !== "root_expense").map((a) => [a.id, a]),
        );
        setChoices(
          accounts
            .filter(
              (a) =>
                a.type === "EXPENSE" && !a.placeholder && a.system_role === null && !a.archived,
            )
            .map((a) => ({ id: a.id, path: accountPath(a, byId) }))
            .sort((a, b) => a.path.localeCompare(b.path)),
        );
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, repos]);

  const planKey = targetId === null ? "" : `${targetId}`;
  useEffect(() => {
    if (!open || targetId === null) return;
    let cancelled = false;
    void (async () => {
      try {
        const value = await planCategoryMove(repos, selection, targetId);
        if (!cancelled) setPlan({ key: planKey, value });
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, repos, selection, targetId, planKey]);

  const shown = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return needle === "" ? choices : choices.filter((c) => c.path.toLowerCase().includes(needle));
  }, [choices, search]);

  const current = plan !== null && plan.key === planKey ? plan.value : null;
  const skippedByReason = useMemo(() => {
    const counts = new Map<CategoryMoveSkipReason, number>();
    for (const s of current?.skipped ?? []) counts.set(s.reason, (counts.get(s.reason) ?? 0) + 1);
    return [...counts.entries()];
  }, [current]);

  let reason: string | null = null;
  if (targetId === null) reason = "Choose a category to move to.";
  else if (current === null) reason = "Checking what can move…";
  else if (current.count === 0) reason = "Nothing in the selection can move to this category.";

  async function confirm() {
    if (targetId === null || current === null || current.count === 0 || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onConfirm(targetId, setDefaults && current.payee_ids.length > 0);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      title="Move to category"
      onClose={() => {
        if (!busy) onClose();
      }}
      className="category-move-dialog"
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={reason !== null || busy}
            aria-describedby={reason === null ? undefined : reasonId}
            onClick={() => void confirm()}
          >
            {current === null || current.count === 0
              ? "Move"
              : `Move ${current.count} ${plural(current.count, "transaction", "transactions")}`}
          </Button>
        </>
      }
    >
      {error !== null && (
        <InlineAlert tone="error" onDismiss={() => setError(null)}>
          {error}
        </InlineAlert>
      )}
      <label className="category-move__label" htmlFor={searchId}>
        Find a category
      </label>
      <TextInput
        id={searchId}
        value={search}
        placeholder="Type part of a name…"
        autoComplete="off"
        onChange={(e) => setSearch(e.currentTarget.value)}
      />
      <div role="radiogroup" aria-label="Target category" className="category-move__list">
        {shown.length === 0 ? (
          <p className="category-move__none">No open category matches.</p>
        ) : (
          shown.map((c) => (
            <label key={c.id} className="category-move__option">
              <input
                type="radio"
                name="category-move-target"
                checked={targetId === c.id}
                onChange={() => {
                  setError(null);
                  setTargetId(c.id);
                }}
              />
              <span>{c.path}</span>
            </label>
          ))
        )}
      </div>

      {current !== null && (
        <div className="category-move__plan" aria-live="polite">
          <p>
            <strong>
              {current.count} {plural(current.count, "transaction", "transactions")}
            </strong>{" "}
            · <Money cents={current.total_cents} />
            {current.years.length > 0 && (
              <>
                {" "}
                · {current.years.length === 1 ? "year" : "years"} {current.years.join(", ")}
              </>
            )}
          </p>
          {current.reconciled_count > 0 && (
            <p>
              {current.reconciled_count} reconciled{" "}
              {plural(
                current.reconciled_count,
                "transaction moves too and stays",
                "transactions move too and stay",
              )}{" "}
              reconciled.
            </p>
          )}
          {skippedByReason.length > 0 && (
            <ul className="category-move__skips">
              {skippedByReason.map(([r, n]) => (
                <li key={r}>{SKIP_WORDS[r](n)}</li>
              ))}
            </ul>
          )}
          {current.count > 0 && (
            <p className="category-move__note">
              Past years&rsquo; business and tax reports can change.
            </p>
          )}
          {current.count > 0 && (
            <Checkbox
              label={`Also use this category for these payees from now on (${current.payee_ids.length} ${plural(current.payee_ids.length, "payee", "payees")})`}
              checked={setDefaults}
              disabled={current.payee_ids.length === 0}
              onChange={(e) => setSetDefaults(e.currentTarget.checked)}
            />
          )}
        </div>
      )}
      {reason !== null && (
        <p id={reasonId} className="ui-action-reason">
          {reason}
        </p>
      )}
    </Dialog>
  );
}
