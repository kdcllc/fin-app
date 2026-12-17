import { useCallback, useState } from "react";
import { useAccountChanges } from "../../account-changes";
import {
  commitGnucashImport,
  planGnucashImport,
  type Database,
  type GnucashImportPlan,
  type GnucashTransactionList,
  type Payee,
  type Repositories,
} from "../../core";
import {
  gnucashListTransactions,
  updateGnucashBookState,
  type GnucashBookState,
} from "../../gnucash-book";
import { defaultYearDateWindow, toUiErrorMessage, type ImportStep } from "./model";

interface ImportOptions {
  db: Database;
  repos: Repositories;
  bookPath: string | null;
  bookState: GnucashBookState | null;
  setBookState: (state: GnucashBookState) => void;
}

/** Sqlite3 import state: account selection, date window, plan review and per-row approvals. */
export function useGnuCashImport({ db, repos, bookPath, bookState, setBookState }: ImportOptions) {
  const { notify: notifyTransactionChange } = useAccountChanges();
  // The persisted selection is the default; a local override keeps checkbox clicks immediate.
  const [selection, setSelection] = useState<string[] | null>(null);
  const importAccountGuids = selection ?? bookState?.importAccountGuids ?? [];
  const [importFrom, setImportFrom] = useState(() => defaultYearDateWindow().from);
  const [importTo, setImportTo] = useState(() => defaultYearDateWindow().to);
  const [importStep, setImportStep] = useState<ImportStep>("setup");
  const [importLoading, setImportLoading] = useState(false);
  const [importCommitting, setImportCommitting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [importStatus, setImportStatus] = useState<string | null>(null);
  const [importPlan, setImportPlan] = useState<GnucashImportPlan | null>(null);
  const [importList, setImportList] = useState<GnucashTransactionList | null>(null);
  const [approvedNew, setApprovedNew] = useState<Set<string>>(() => new Set());
  const [approvedUpdates, setApprovedUpdates] = useState<Set<string>>(() => new Set());
  const [approvedMerges, setApprovedMerges] = useState<Set<string>>(() => new Set());
  const [confirmedPayeeIds, setConfirmedPayeeIds] = useState<Record<string, number>>({});
  const [payees, setPayees] = useState<Payee[]>([]);

  const clearImportStatus = useCallback(() => setImportStatus(null), []);
  const clearImportError = useCallback(() => setImportError(null), []);

  async function persistImportSelection(nextGuids: string[]) {
    setSelection(nextGuids);
    try {
      const state = await updateGnucashBookState({ importAccountGuids: nextGuids });
      setBookState(state);
    } catch (error) {
      setImportError(toUiErrorMessage(error));
    }
  }

  function toggleImportAccount(guid: string, checked: boolean) {
    const next = checked
      ? [...importAccountGuids, guid]
      : importAccountGuids.filter((value) => value !== guid);
    void persistImportSelection(next);
  }

  async function planImport() {
    if (bookPath === null) return;
    setImportError(null);
    setImportStatus(null);
    // The date inputs are independent (no cross-bounds, so the window can be moved freely);
    // the order is checked only when planning. ISO dates compare correctly as strings.
    if (importFrom !== "" && importTo !== "" && importFrom > importTo) {
      setImportError("The From date must be on or before the To date.");
      return;
    }
    setImportLoading(true);
    try {
      const [list, allPayees] = await Promise.all([
        gnucashListTransactions(bookPath, importAccountGuids, importFrom, importTo),
        repos.payees.list({ includeArchived: true }),
      ]);
      const plan = await planGnucashImport(repos, list, { accountGuids: importAccountGuids });
      setImportList(list);
      setImportPlan(plan);
      setPayees(allPayees);
      setApprovedNew(new Set());
      setApprovedUpdates(new Set());
      setApprovedMerges(new Set());
      setConfirmedPayeeIds({});
      setImportStep("review");
    } catch (error) {
      setImportError(toUiErrorMessage(error));
    } finally {
      setImportLoading(false);
    }
  }

  async function confirmCreatePayee(txnGuid: string, name: string) {
    setImportError(null);
    setImportCommitting(true);
    try {
      const created = await repos.payees.insert({ name });
      setConfirmedPayeeIds((current) => ({ ...current, [txnGuid]: created.id }));
      setPayees((current) => [...current, created]);
    } catch (error) {
      setImportError(toUiErrorMessage(error));
    } finally {
      setImportCommitting(false);
    }
  }

  async function commitImport() {
    if (!importPlan || !importList) return;
    setImportError(null);
    setImportCommitting(true);
    try {
      const result = await commitGnucashImport(db, repos, {
        approvedNewTxnGuids: [...approvedNew],
        approvedUpdateTxnGuids: [...approvedUpdates],
        approvedMergeTxnGuids: [...approvedMerges],
        confirmedPayeeIds,
        list: importList,
        options: { accountGuids: importAccountGuids },
      });
      notifyTransactionChange();

      const unreadableCount = importPlan.unreadable.length;
      const updatedCount = approvedUpdates.size;
      const parts = [
        `${result.inserted} inserted`,
        `${result.merged} merged`,
        `${result.skipped} skipped`,
      ];
      if (updatedCount > 0) {
        parts.push(`${updatedCount} payment(s) updated`);
      }
      if (unreadableCount > 0) {
        parts.push(`${unreadableCount} unreadable (not imported)`);
      }
      setImportStatus(`Import complete: ${parts.join(", ")}.`);
      await updateGnucashBookState({ lastImportAt: new Date().toISOString() });
      setImportStep("done");
    } catch (error) {
      setImportError(toUiErrorMessage(error));
    } finally {
      setImportCommitting(false);
    }
  }

  return {
    importAccountGuids,
    importFrom,
    setImportFrom,
    importTo,
    setImportTo,
    importStep,
    setImportStep,
    importLoading,
    importCommitting,
    importError,
    importStatus,
    clearImportStatus,
    clearImportError,
    importPlan,
    approvedNew,
    setApprovedNew,
    approvedUpdates,
    setApprovedUpdates,
    approvedMerges,
    setApprovedMerges,
    confirmedPayeeIds,
    setConfirmedPayeeIds,
    payees,
    setPayees,
    toggleImportAccount,
    planImport,
    confirmCreatePayee,
    commitImport,
  };
}

export type ImportState = ReturnType<typeof useGnuCashImport>;
