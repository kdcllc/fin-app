import { useCallback, useState } from "react";
import {
  applyAccountMapping,
  applyCategoryMapping,
  clearMapping,
  type Account,
  type Category,
  type GnucashAccount,
  type Payee,
  type Repositories,
} from "../../core";
import { gnucashListAccounts } from "../../gnucash-book";
import { toUiErrorMessage } from "./model";

interface PendingLinkChange {
  key: string;
  orphan: boolean;
  run: () => void;
}

interface MappingOptions {
  repos: Repositories;
  bookPath: string | null;
  probeOk: boolean;
  setGnucashAccounts: (accounts: GnucashAccount[]) => void;
  setPayees: (payees: Payee[]) => void;
}

/** Account/category mapping state; every change that replaces an existing link is confirmed first. */
export function useMapping({
  repos,
  bookPath,
  probeOk,
  setGnucashAccounts,
  setPayees,
}: MappingOptions) {
  const [finAccounts, setFinAccounts] = useState<Account[]>([]);
  const [finCategories, setFinCategories] = useState<Category[]>([]);
  const [mappingLoading, setMappingLoading] = useState(false);
  const [mappingError, setMappingError] = useState<string | null>(null);
  const [mappingActionError, setMappingActionError] = useState<string | null>(null);
  const [mappingBusy, setMappingBusy] = useState(false);
  const [pendingLinkChange, setPendingLinkChange] = useState<PendingLinkChange | null>(null);

  const loadMappingData = useCallback(async () => {
    if (bookPath === null || !probeOk) return;
    setMappingLoading(true);
    setMappingError(null);
    try {
      const [accounts, categories, gcAccounts, allPayees] = await Promise.all([
        repos.accounts.list({ includeArchived: true }),
        repos.categories.list({ includeArchived: true }),
        gnucashListAccounts(bookPath),
        repos.payees.list({ includeArchived: true }),
      ]);
      setFinAccounts(accounts);
      setFinCategories(categories);
      setGnucashAccounts(gcAccounts);
      setPayees(allPayees);
    } catch (error) {
      setMappingError(toUiErrorMessage(error));
    } finally {
      setMappingLoading(false);
    }
  }, [bookPath, probeOk, repos, setGnucashAccounts, setPayees]);

  async function runMappingAction(action: () => Promise<unknown>) {
    setMappingActionError(null);
    setMappingBusy(true);
    try {
      await action();
      await loadMappingData();
    } catch (error) {
      setMappingActionError(toUiErrorMessage(error));
    } finally {
      setMappingBusy(false);
    }
  }

  function applyMapping(kind: "account" | "category", id: number, guid: string) {
    return runMappingAction(() =>
      kind === "account"
        ? applyAccountMapping(repos, id, guid)
        : applyCategoryMapping(repos, id, guid),
    );
  }

  function clearLink(kind: "account" | "category", id: number) {
    return runMappingAction(() => clearMapping(repos, kind, id));
  }

  /** Runs immediately for an unlinked row; otherwise asks for confirmation first. */
  function requestLinkChange(
    key: string,
    currentGuid: string | null,
    orphan: boolean,
    run: () => void,
  ): void {
    if (currentGuid === null) {
      run();
    } else {
      setPendingLinkChange({ key, orphan, run });
    }
  }

  return {
    finAccounts,
    finCategories,
    mappingLoading,
    mappingError,
    mappingActionError,
    mappingBusy,
    pendingLinkChange,
    setPendingLinkChange,
    loadMappingData,
    applyMapping,
    clearLink,
    requestLinkChange,
  };
}

export type MappingState = ReturnType<typeof useMapping>;
