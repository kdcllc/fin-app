/**
 * QuickBooks import planner and committer (goal quickbooks-import). Plans a
 * `QuickbooksBook` against the ledger, summarizes the user's decisions and commits them
 * in one atomic batch through `repos.quickbooks`. No SQL here — it lives in
 * `repositories/quickbooks.ts`.
 *
 * Task 01 ships the signatures; the bodies land in later tasks.
 */
import type { Repositories } from "./index";
import type {
  QuickbooksBook,
  QuickbooksDecisions,
  QuickbooksImportOptions,
  QuickbooksImportSummary,
  QuickbooksPlan,
} from "./quickbooks-types";

/** Build the import plan for `book` against the current ledger. */
export async function planQuickbooksImport(
  repos: Repositories,
  book: QuickbooksBook,
  options: QuickbooksImportOptions,
): Promise<QuickbooksPlan> {
  void repos;
  void book;
  void options;
  throw new Error("not implemented");
}

/** Counts a commit of `plan` with `decisions` would produce (`import_id` is `null`). */
export function summarizeQuickbooksImport(
  plan: QuickbooksPlan,
  decisions: QuickbooksDecisions,
): QuickbooksImportSummary {
  void plan;
  void decisions;
  throw new Error("not implemented");
}

/**
 * Commit `plan` with `decisions` atomically. `fail_after_statement_count` is a test-only
 * atomicity hook (absent = never fail), passed through to the repository.
 */
export async function commitQuickbooksImport(
  repos: Repositories,
  plan: QuickbooksPlan,
  decisions: QuickbooksDecisions,
  options?: { fail_after_statement_count?: number },
): Promise<QuickbooksImportSummary> {
  void repos;
  void plan;
  void decisions;
  void options;
  throw new Error("not implemented");
}
