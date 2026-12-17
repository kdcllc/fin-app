/** Choose the category to merge into and see exactly what the merge does before it happens. */
import { useEffect, useId, useMemo, useState } from "react";
import { Button, Checkbox, Dialog, Field, InlineAlert, Money, Select } from "../../components";
import { planCategoryMerge, type Category, type CategoryMergePlan } from "../../core";
import type { Repositories } from "../../core";

export interface MergeCategoriesDialogProps {
  repos: Repositories;
  /** All categories (closed too), for names and for the subcategories of the sources. */
  categories: Category[];
  /** The categories to merge away; keep the array stable while the dialog is open. */
  sourceIds: number[];
  /** Runs the merge; throw to keep the dialog open with the message shown. */
  onConfirm: (sourceIds: number[], targetId: number) => Promise<void>;
  onClose: () => void;
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

/** The ids below `ids` in the tree, open ones only. */
function openDescendants(categories: Category[], ids: readonly number[]): number[] {
  const out: number[] = [];
  const seen = new Set(ids);
  const queue = [...ids];
  while (queue.length > 0) {
    const parent = queue.shift() as number;
    for (const c of categories) {
      if (c.parent_id === parent && !seen.has(c.id)) {
        seen.add(c.id);
        if (!c.archived) out.push(c.id);
        queue.push(c.id);
      }
    }
  }
  return out;
}

export function MergeCategoriesDialog({
  repos,
  categories,
  sourceIds,
  onConfirm,
  onClose,
}: MergeCategoriesDialogProps) {
  const [targetId, setTargetId] = useState<number | null>(null);
  const [includeSubs, setIncludeSubs] = useState(false);
  const [plan, setPlan] = useState<{ key: string; value: CategoryMergePlan | string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reasonId = useId();
  const names = useMemo(() => new Map(categories.map((c) => [c.id, c.name])), [categories]);
  const subs = useMemo(() => openDescendants(categories, sourceIds), [categories, sourceIds]);
  const sources = useMemo(
    () => (includeSubs ? [...sourceIds, ...subs] : sourceIds),
    [includeSubs, sourceIds, subs],
  );
  // A target can be neither a source nor below one.
  const blocked = useMemo(() => {
    const set = new Set<number>(sourceIds);
    const queue = [...sourceIds];
    while (queue.length > 0) {
      const parent = queue.shift() as number;
      for (const c of categories) {
        if (c.parent_id === parent && !set.has(c.id)) {
          set.add(c.id);
          queue.push(c.id);
        }
      }
    }
    return set;
  }, [categories, sourceIds]);
  const candidates = categories
    .filter((c) => !c.archived && !blocked.has(c.id))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));

  const key = targetId === null ? "" : `${targetId}:${sources.join(",")}`;
  useEffect(() => {
    if (targetId === null) return;
    let cancelled = false;
    planCategoryMerge(repos, sources, targetId).then(
      (value) => {
        if (!cancelled) setPlan({ key, value });
      },
      (e: unknown) => {
        if (!cancelled) setPlan({ key, value: e instanceof Error ? e.message : String(e) });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [repos, sources, targetId, key]);

  const current = plan !== null && plan.key === key ? plan.value : null;
  const refusal = typeof current === "string" ? current : null;
  const figures = current !== null && typeof current !== "string" ? current : null;
  const targetName = targetId === null ? "" : (names.get(targetId) ?? "");
  const sourceNames = sources.map((id) => names.get(id) ?? "").join(", ");

  let reason: string | null = null;
  if (targetId === null) reason = "Choose a category to merge into.";
  else if (current === null) reason = "Checking what the merge does…";
  else if (refusal !== null) reason = refusal;

  async function confirm() {
    if (targetId === null || figures === null || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onConfirm(sources, targetId);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      title="Merge categories"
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
            Merge categories
          </Button>
        </>
      }
    >
      <div className="entity-form">
        {error !== null && (
          <InlineAlert tone="error" onDismiss={() => setError(null)}>
            {error}
          </InlineAlert>
        )}
        <p>{`Merging: ${sourceNames}`}</p>
        <Field label="Merge into">
          <Select
            value={targetId === null ? "" : String(targetId)}
            onChange={(event) => {
              const next = event.currentTarget.value;
              setTargetId(next === "" ? null : Number(next));
            }}
          >
            <option value="">Choose a category</option>
            {candidates.map((c) => (
              <option key={c.id} value={c.id}>
                {c.parent_id === null ? c.name : `${names.get(c.parent_id) ?? ""} : ${c.name}`}
              </option>
            ))}
          </Select>
        </Field>
        {subs.length > 0 && (
          <Checkbox
            label={`Include subcategories (${subs.length})`}
            checked={includeSubs}
            onChange={(event) => setIncludeSubs(event.currentTarget.checked)}
          />
        )}
        {refusal !== null && <InlineAlert tone="error">{refusal}</InlineAlert>}
        {figures !== null && (
          <div className="category-move__plan">
            <p>
              {`${figures.count} ${plural(figures.count, "transaction", "transactions")} (`}
              <Money cents={figures.total_cents} />
              {`) move to “${targetName}”`}
              {figures.payee_default_count > 0
                ? `, and ${figures.payee_default_count} ${plural(figures.payee_default_count, "payee default", "payee defaults")} now point there`
                : ""}
              .
            </p>
            {figures.reconciled_count > 0 && (
              <p>{`${figures.reconciled_count} of them ${plural(figures.reconciled_count, "is", "are")} reconciled; only the category changes.`}</p>
            )}
            <ul className="category-move__skips">
              <li>{`The merged ${plural(sources.length, "category is", "categories are")} closed.`}</li>
              <li>{`Later imports use “${targetName}” instead.`}</li>
              <li>
                {`The purpose and tax line of “${targetName}” apply to the moved transactions.`}
              </li>
            </ul>
          </div>
        )}
        {reason !== null && figures === null && refusal === null && (
          <p id={reasonId} className="category-move__note">
            {reason}
          </p>
        )}
      </div>
    </Dialog>
  );
}
