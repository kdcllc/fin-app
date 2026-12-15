/** Tells open pages and tab labels that an account changed. Provided by the app shell. */
import { createContext, useCallback, useContext, useEffect, useRef } from "react";

export interface AccountChanges {
  /** Grows by one on every account change; 0 until the first one. */
  version: number;
  /** Announces that an account was saved, archived or deleted. */
  notify: () => void;
}

export const AccountChangesContext = createContext<AccountChanges>({
  version: 0,
  notify: () => {},
});

export function useAccountChanges(): AccountChanges {
  return useContext(AccountChangesContext);
}

/**
 * For a page that reloads itself after its own account change. Returns `notifyOwn`, which
 * announces the change to everyone else; `reload` runs only for changes made elsewhere, so
 * the saving page does not load twice. Nothing runs on first mount.
 */
export function useAccountChangeSync(reload: () => void): () => void {
  const { version, notify } = useAccountChanges();
  const seen = useRef(version);
  const own = useRef<number | null>(null);
  const latestVersion = useRef(version);
  const reloadRef = useRef(reload);
  useEffect(() => {
    reloadRef.current = reload;
    latestVersion.current = version;
  });
  useEffect(() => {
    if (seen.current === version) return;
    seen.current = version;
    if (own.current === version) {
      own.current = null;
      return;
    }
    reloadRef.current();
  }, [version]);
  return useCallback(() => {
    own.current = latestVersion.current + 1;
    notify();
  }, [notify]);
}
