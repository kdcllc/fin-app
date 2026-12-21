import { useCallback, useState } from "react";
import { useAccountChanges } from "../../account-changes";
import {
  commitFullGnucashImport,
  planFullGnucashImport,
  type FullImportPlan,
  type GnucashBook,
  type Repositories,
} from "../../core";
import { backupNow } from "../../backup";
import { gnucashReadBook } from "../../gnucash-book";
import { loadBookSettings } from "../../book-settings";
import { loadSettings } from "../../settings";
import { toUiErrorMessage, type OverlapChoice } from "./model";

/** Full-import state: read the whole book, review the plan, back up, then commit. */
export function useFullImport(repos: Repositories, bookPath: string | null) {
  const { notify: notifyTransactionChange } = useAccountChanges();
  const [fullBook, setFullBook] = useState<GnucashBook | null>(null);
  const [fullPlan, setFullPlan] = useState<FullImportPlan | null>(null);
  const [accountMatches, setAccountMatches] = useState<Record<string, number | "create">>({});
  const [overlapActions, setOverlapActions] = useState<Record<string, OverlapChoice>>({});
  const [fullLoading, setFullLoading] = useState(false);
  const [fullCommitting, setFullCommitting] = useState(false);
  const [fullConfirming, setFullConfirming] = useState(false);
  const [fullError, setFullError] = useState<string | null>(null);
  const [fullResult, setFullResult] = useState<string | null>(null);

  const clearFullResult = useCallback(() => setFullResult(null), []);
  const clearFullError = useCallback(() => setFullError(null), []);

  function resetFullImport() {
    setFullBook(null);
    setFullPlan(null);
    setAccountMatches({});
    setOverlapActions({});
    setFullConfirming(false);
    setFullError(null);
    setFullResult(null);
  }

  async function loadFullBook() {
    if (bookPath === null) return;
    setFullError(null);
    setFullResult(null);
    setFullConfirming(false);
    setFullLoading(true);
    try {
      const book = await gnucashReadBook(bookPath);
      const plan = await planFullGnucashImport(repos, book);
      setFullBook(book);
      setFullPlan(plan);
      setAccountMatches({});
      setOverlapActions({});
    } catch (error) {
      setFullError(toUiErrorMessage(error));
    } finally {
      setFullLoading(false);
    }
  }

  async function changeAccountMatch(guid: string, choice: number | "create") {
    if (fullBook === null) return;
    const next = { ...accountMatches, [guid]: choice };
    setFullError(null);
    setFullLoading(true);
    try {
      const plan = await planFullGnucashImport(repos, fullBook, { accountMatches: next });
      setAccountMatches(next);
      setFullPlan(plan);
    } catch (error) {
      setFullError(toUiErrorMessage(error));
    } finally {
      setFullLoading(false);
    }
  }

  async function runFullCommit() {
    if (fullBook === null) return;
    setFullConfirming(false);
    setFullError(null);
    setFullResult(null);
    setFullCommitting(true);
    try {
      try {
        const local = await loadSettings();
        const { backups } = await loadBookSettings(repos, local, { readOnly: true });
        await backupNow(backups.retention);
      } catch (error) {
        setFullError(`Backup failed — nothing was imported: ${toUiErrorMessage(error)}`);
        return;
      }
      const result = await commitFullGnucashImport(
        repos,
        fullBook,
        { overlapActions },
        { accountMatches },
      );
      notifyTransactionChange();
      setFullResult(
        `Imported ${result.transactions_inserted} transactions, created ${result.accounts_created} accounts and ${result.payees_created} payees, matched ${result.accounts_linked} existing accounts, linked ${result.links_created} existing payments.`,
      );
      setAccountMatches({});
      setOverlapActions({});
      setFullPlan(await planFullGnucashImport(repos, fullBook));
    } catch (error) {
      setFullError(toUiErrorMessage(error));
    } finally {
      setFullCommitting(false);
    }
  }

  return {
    fullPlan,
    overlapActions,
    setOverlapActions,
    fullLoading,
    fullCommitting,
    fullConfirming,
    setFullConfirming,
    fullError,
    fullResult,
    clearFullResult,
    clearFullError,
    resetFullImport,
    loadFullBook,
    changeAccountMatch,
    runFullCommit,
  };
}

export type FullImportState = ReturnType<typeof useFullImport>;
