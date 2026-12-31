/**
 * Statement library actions outside core (file system, Tauri and local Ollama). Skeleton: the
 * signatures are the contract tasks 02 and 03 build against; no SQL here, it lives in
 * `repos.statementLibrary`.
 */
import type { MonthGuess, Repositories, StatementFile } from "./core";

/** Placeholder body until task 02; rejects so callers see a failed promise. */
function notImplemented(...used: unknown[]): Promise<never> {
  void used;
  return Promise.reject(new Error("not implemented: task 02"));
}

/**
 * Copies `sourcePath` into the book's statement archive and records it for the account
 * (deduplicated by account and sha256).
 */
export function storeStatementFile(_args: {
  repos: Repositories;
  sourcePath: string;
  accountId: number;
  accountLabel: string;
  month: string | null;
  endingBalanceCents: number | null;
}): Promise<{ file: StatementFile; deduplicated: boolean }> {
  return notImplemented(_args);
}

/** Guesses the statement month of a file on disk from its text and name. */
export function guessMonthForFile(_path: string): Promise<MonthGuess> {
  return notImplemented(_path);
}

/** Records the archived file of a committed import in the library. */
export function registerImportedStatement(_args: {
  repos: Repositories;
  importId: number;
  accountId: number;
  archivedPath: string;
  sha256: string;
  periodEnd: string | null;
}): Promise<void> {
  return notImplemented(_args);
}

/** Extracts, chunks and embeds one stored file with the local model, then stores the chunks. */
export function indexStatementFile(_args: {
  repos: Repositories;
  fileId: number;
  model: string;
  baseUrl: string;
  onProgress?: (p: { page: number; pages: number }) => void;
}): Promise<void> {
  return notImplemented(_args);
}

/** Indexes every file that has no index for `model`; a failing file is counted and recorded. */
export function indexPendingStatements(_args: {
  repos: Repositories;
  model: string;
  baseUrl: string;
  onProgress?: (p: { done: number; total: number }) => void;
}): Promise<{ indexed: number; failed: number }> {
  return notImplemented(_args);
}

/** Adds library rows for archived imports that have none. */
export function backfillImportedStatements(
  _repos: Repositories,
): Promise<{ added: number; skipped: number }> {
  return notImplemented(_repos);
}

/** Shows a stored file in the system file manager. */
export function revealStatementFile(_path: string): Promise<void> {
  return notImplemented(_path);
}
