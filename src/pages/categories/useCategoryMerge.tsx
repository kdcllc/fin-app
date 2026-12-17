/** Runs a merge of categories with a toast that offers Undo, like `useCategoryMove`. */
import { useCallback, useRef, useState, type ReactNode } from "react";
import { Toast } from "../../components";
import {
  mergeCategories,
  undoCategoryMerge,
  type Category,
  type CategoryMergeUndo,
  type Repositories,
} from "../../core";
import { CATEGORY_MOVE_UNDO_MS } from "./useCategoryMove";
import { MergeCategoriesDialog } from "./MergeCategoriesDialog";

interface Notice {
  id: number;
  message: string;
  tone: "success" | "warning" | "error";
  undo?: CategoryMergeUndo;
}

export interface UseCategoryMergeOptions {
  repos: Repositories;
  categories: Category[];
  /** Called after a merge or an undo changed the book; `targetId` is set after a merge. */
  onChanged: (targetId: number | null) => void | Promise<void>;
}

export interface UseCategoryMerge {
  openMerge: (sourceIds: number[]) => void;
  element: ReactNode;
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

export function useCategoryMerge({
  repos,
  categories,
  onChanged,
}: UseCategoryMergeOptions): UseCategoryMerge {
  const [sourceIds, setSourceIds] = useState<number[] | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const noticeId = useRef(0);
  const show = (next: Omit<Notice, "id">) => {
    noticeId.current += 1;
    setNotice({ ...next, id: noticeId.current });
  };
  const openMerge = useCallback((ids: number[]) => setSourceIds(ids), []);

  async function confirm(sources: number[], targetId: number) {
    const result = await mergeCategories(repos, sources, targetId);
    setSourceIds(null);
    const names = new Map(categories.map((c) => [c.id, c.name]));
    show({
      message: `Merged ${sources.length} ${plural(sources.length, "category", "categories")} into “${names.get(targetId) ?? ""}”: ${result.moved_transactions} ${plural(result.moved_transactions, "transaction", "transactions")} moved.`,
      tone: "success",
      undo: result.undo,
    });
    await onChanged(targetId);
  }

  async function undo(value: CategoryMergeUndo) {
    setNotice(null);
    try {
      const result = await undoCategoryMerge(repos, value);
      show({
        message:
          `Undone: ${result.restored} ${plural(result.restored, "transaction", "transactions")} restored.` +
          (result.changed_since > 0
            ? ` ${result.changed_since} had changed since and ${plural(result.changed_since, "was", "were")} left alone.`
            : ""),
        tone: result.changed_since > 0 ? "warning" : "success",
      });
      await onChanged(null);
    } catch (e) {
      show({
        message: `Undo failed. ${e instanceof Error ? e.message : String(e)}`,
        tone: "error",
      });
    }
  }

  const undoValue = notice?.undo;
  const element = (
    <>
      {sourceIds !== null && (
        <MergeCategoriesDialog
          repos={repos}
          categories={categories}
          sourceIds={sourceIds}
          onConfirm={confirm}
          onClose={() => setSourceIds(null)}
        />
      )}
      <Toast
        key={notice?.id ?? 0}
        message={notice?.message ?? null}
        tone={notice?.tone}
        durationMs={CATEGORY_MOVE_UNDO_MS}
        onDismiss={() => setNotice(null)}
        action={
          undoValue === undefined
            ? undefined
            : { label: "Undo", onClick: () => void undo(undoValue) }
        }
      />
    </>
  );
  return { openMerge, element };
}
