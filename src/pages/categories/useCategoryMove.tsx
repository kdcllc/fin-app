/**
 * Runs a move to another category with a toast that offers Undo. Undo stays until the next move,
 * a dismissal, or the page closing. Free of Payments and Register details: a page passes the
 * selection and reloads in `onChanged`.
 */
import { useCallback, useRef, useState, type ReactNode } from "react";
import { Toast } from "../../components";
import {
  moveToCategory,
  undoCategoryMove,
  type CategoryMoveSelection,
  type CategoryMoveUndo,
  type Repositories,
} from "../../core";
import { MoveToCategoryDialog } from "./MoveToCategoryDialog";

/** The Undo toast stays at least this long; hovering or focusing it holds it. */
export const CATEGORY_MOVE_UNDO_MS = 15000;

interface Notice {
  /** A new id restarts the toast, so two equal messages in a row each get the full time. */
  id: number;
  message: string;
  tone: "success" | "warning" | "error";
  undo?: CategoryMoveUndo;
}

export interface UseCategoryMoveOptions {
  repos: Repositories;
  /** Called after a move or an undo changed the book: reload the page and tell other pages. */
  onChanged: () => void | Promise<void>;
}

export interface UseCategoryMove {
  /** Opens the dialog for this selection. */
  openMove: (selection: CategoryMoveSelection) => void;
  /** Render once in the page: the dialog and the toast. */
  element: ReactNode;
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

export function useCategoryMove({ repos, onChanged }: UseCategoryMoveOptions): UseCategoryMove {
  const [selection, setSelection] = useState<CategoryMoveSelection | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  const noticeId = useRef(0);
  const showNotice = (next: Omit<Notice, "id">) => {
    noticeId.current += 1;
    setNotice({ ...next, id: noticeId.current });
  };

  const openMove = useCallback((next: CategoryMoveSelection) => setSelection(next), []);

  async function confirm(targetId: number, setPayeeDefaults: boolean) {
    if (selection === null) return;
    const result = await moveToCategory(repos, selection, targetId, { setPayeeDefaults });
    setSelection(null);
    const skipped = result.skipped.length;
    showNotice({
      message:
        `Moved ${result.moved_transactions} ${plural(result.moved_transactions, "transaction", "transactions")}.` +
        (skipped > 0 ? ` ${skipped} skipped.` : ""),
      tone: "success",
      undo: result.moved_splits > 0 ? result.undo : undefined,
    });
    await onChanged();
  }

  async function undo(value: CategoryMoveUndo) {
    setNotice(null);
    try {
      const result = await undoCategoryMove(repos, value);
      showNotice({
        message:
          `Undone: ${result.restored} ${plural(result.restored, "transaction", "transactions")} restored.` +
          (result.changed_since > 0
            ? ` ${result.changed_since} had changed since and ${plural(result.changed_since, "was", "were")} left alone.`
            : ""),
        tone: result.changed_since > 0 ? "warning" : "success",
      });
      await onChanged();
    } catch (e) {
      showNotice({
        message: `Undo failed. ${e instanceof Error ? e.message : String(e)}`,
        tone: "error",
      });
    }
  }

  const undoValue = notice?.undo;
  const noticeIdShown = notice?.id;
  const element = (
    <>
      {selection !== null && (
        <MoveToCategoryDialog
          open
          repos={repos}
          selection={selection}
          onConfirm={confirm}
          onClose={() => setSelection(null)}
        />
      )}
      <Toast
        key={notice?.id ?? 0}
        message={notice?.message ?? null}
        tone={notice?.tone}
        durationMs={CATEGORY_MOVE_UNDO_MS}
        // An older toast whose timer fires late must not clear a newer notice.
        onDismiss={() => setNotice((current) => (current?.id === noticeIdShown ? null : current))}
        action={
          undoValue === undefined
            ? undefined
            : { label: "Undo", onClick: () => void undo(undoValue) }
        }
      />
    </>
  );
  return { openMove, element };
}
