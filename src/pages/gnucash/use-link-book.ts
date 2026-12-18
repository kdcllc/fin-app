import { useCallback, useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { SUPPORTED_GNUCASH_RESAVE, type GnucashAccount, type GnucashBookProbe } from "../../core";
import {
  gnucashListAccounts,
  gnucashProbeBook,
  loadGnucashBookState,
  updateGnucashBookState,
  type GnucashBookState,
} from "../../gnucash-book";
import { toUiErrorMessage } from "./model";

/** Link-book state: the linked path, its probe, the loaded GnuCash accounts and the picker flow. */
export function useLinkBook(pickBookPath?: () => Promise<string | null>) {
  const [bookState, setBookState] = useState<GnucashBookState | null>(null);
  const [probe, setProbe] = useState<GnucashBookProbe | null>(null);
  const [accountCount, setAccountCount] = useState<number | null>(null);
  const [gnucashAccounts, setGnucashAccounts] = useState<GnucashAccount[]>([]);
  const [linkLoading, setLinkLoading] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);
  const [linkNotice, setLinkNotice] = useState<string | null>(null);
  const [probing, setProbing] = useState(false);

  const refreshProbe = useCallback(async (path: string) => {
    setProbing(true);
    setLinkError(null);
    try {
      const nextProbe = await gnucashProbeBook(path);
      setProbe(nextProbe);
      if (nextProbe.status === "ok") {
        const accounts = await gnucashListAccounts(path);
        setAccountCount(accounts.length);
        setGnucashAccounts(accounts);
      } else {
        setAccountCount(null);
      }
    } catch (error) {
      setProbe(null);
      setAccountCount(null);
      setLinkError(toUiErrorMessage(error));
    } finally {
      setProbing(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLinkLoading(true);
      try {
        const state = await loadGnucashBookState();
        if (cancelled) return;
        setBookState(state);
        if (state.bookPath !== null) {
          await refreshProbe(state.bookPath);
        }
      } catch (error) {
        if (!cancelled) setLinkError(toUiErrorMessage(error));
      } finally {
        if (!cancelled) setLinkLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [refreshProbe]);

  const clearLinkNotice = useCallback(() => setLinkNotice(null), []);
  const clearLinkError = useCallback(() => setLinkError(null), []);

  /** Opens the book picker; resolves the chosen path, or null when none was chosen or it failed. */
  async function pickBook(): Promise<string | null> {
    setLinkError(null);
    setLinkNotice(null);
    setLinkLoading(true);
    try {
      const chosenPath =
        pickBookPath !== undefined
          ? await pickBookPath()
          : ((await open({
              multiple: false,
              directory: false,
              title: "Choose GnuCash book",
              filters: [
                { name: "GnuCash book", extensions: ["gnucash", "sqlite", "db", "sql", "xml"] },
              ],
            })) as string | null);
      return chosenPath ? chosenPath : null;
    } catch (error) {
      setLinkError(toUiErrorMessage(error));
      return null;
    } finally {
      setLinkLoading(false);
    }
  }

  /** Probes the book at `chosenPath` and links it; resolves true when it (sqlite3 or XML) was linked. */
  async function linkBook(chosenPath: string): Promise<boolean> {
    setLinkError(null);
    setLinkNotice(null);
    setLinkLoading(true);
    try {
      const nextProbe = await gnucashProbeBook(chosenPath);
      if (nextProbe.status === "xml") {
        const state = await updateGnucashBookState({ bookPath: chosenPath });
        setBookState(state);
        setProbe(nextProbe);
        setAccountCount(null);
        return true;
      }
      if (nextProbe.status === "ok") {
        const state = await updateGnucashBookState({ bookPath: chosenPath });
        setBookState(state);
        setProbe(nextProbe);
        const accounts = await gnucashListAccounts(chosenPath);
        setAccountCount(accounts.length);
        setGnucashAccounts(accounts);
        setLinkNotice("GnuCash book linked successfully.");
        return true;
      }
      if (nextProbe.status === "unknown-schema") {
        setLinkError(
          `Unsupported GnuCash schema (${nextProbe.detail}). Re-save the book in GnuCash with GnuCash-Resave ${SUPPORTED_GNUCASH_RESAVE}, then try again.`,
        );
      } else if (nextProbe.status === "unreadable") {
        setLinkError(
          nextProbe.detail.length > 0
            ? `Could not read the selected file: ${nextProbe.detail}`
            : "Could not read the selected file.",
        );
      } else {
        setLinkError("The selected GnuCash book file could not be found.");
      }
      return false;
    } catch (error) {
      setLinkError(toUiErrorMessage(error));
      return false;
    } finally {
      setLinkLoading(false);
    }
  }

  /** Picks and links a book in one step; resolves true when a new book was linked. */
  async function chooseBook(): Promise<boolean> {
    const chosenPath = await pickBook();
    return chosenPath === null ? false : linkBook(chosenPath);
  }

  return {
    bookState,
    setBookState,
    bookPath: bookState?.bookPath ?? null,
    probe,
    accountCount,
    gnucashAccounts,
    setGnucashAccounts,
    linkLoading,
    linkError,
    linkNotice,
    clearLinkNotice,
    clearLinkError,
    probing,
    pickBook,
    linkBook,
    chooseBook,
  };
}

export type LinkBookState = ReturnType<typeof useLinkBook>;
