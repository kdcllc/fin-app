/** Shared types, labels and small helpers of the workbook Import page. */
import {
  DatabaseLockedError,
  type ImportCommitProgress,
  type ImportCommitStage,
  type ImportReviewRow,
} from "../../core";
import type { RawWorkbookPayload } from "../../xlsx-reader";

export interface UnparsedReviewCell {
  id: string;
  sheet: string;
  row: number;
  col: number;
  payee_label: string;
  raw_text: string;
  edited_text: string;
  state: "pending" | "skipped" | "fixed";
  error: string | null;
}

export type WizardStep = "pick" | "review" | "done";

export function rowCoordLabel(
  row: Pick<ImportReviewRow, "source_sheet" | "source_row" | "source_col" | "occurrence_index">,
): string {
  return `${row.source_sheet}!R${row.source_row}C${row.source_col}#${row.occurrence_index}`;
}

export function unparsedCoordLabel(
  cell: Pick<UnparsedReviewCell, "sheet" | "row" | "col">,
): string {
  return `${cell.sheet}!R${cell.row}C${cell.col}`;
}

export function toUiErrorMessage(error: unknown): string {
  if (error instanceof DatabaseLockedError) {
    return "Database is locked by another program — most likely an external SQLite tool (for example the sqlite3 CLI or DB Browser) has this book file open. Close it, then try again.";
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * Commit progress is per-stage (see `ImportCommitStage`): the pre-commit
 * stages advance a determinate step bar, while "committing" is one atomic
 * batch with no meaningful per-row signal — it renders as indeterminate.
 */
export const COMMIT_STAGE_STEP: Record<ImportCommitStage, number | null> = {
  reading: 1,
  annotating: 2,
  building: 3,
  committing: null,
  done: 4,
};

export const COMMIT_STAGE_STEP_MAX = 4;

export function commitStageLabel(progress: ImportCommitProgress): string {
  const rowCount = progress.total_rows.toLocaleString("en-US");
  switch (progress.stage) {
    case "reading":
      return "Reading existing records…";
    case "annotating":
      return `Checking ${rowCount} payments for duplicates…`;
    case "building":
      return `Preparing ${rowCount} payments…`;
    case "committing":
      return "Writing to database…";
    case "done":
      return "Import committed.";
  }
}

export async function hashWorkbookSemanticPayload(payload: RawWorkbookPayload): Promise<string> {
  const source = JSON.stringify(payload);
  if (typeof crypto !== "undefined" && "subtle" in crypto) {
    const bytes = new TextEncoder().encode(source);
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(hash))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
  return source;
}

/** Core errors name a row by its id; the page names it by its cell. */
export function withCellNames(message: string, rows: ImportReviewRow[]): string {
  if (rows.length === 0) return message;
  const labels = new Map(rows.map((row) => [row.id, rowCoordLabel(row)]));
  // Longest first: one id can be the start of another.
  const ids = [...labels.keys()]
    .sort((a, b) => b.length - a.length)
    .map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return message.replace(new RegExp(ids.join("|"), "g"), (id) => labels.get(id) ?? id);
}
