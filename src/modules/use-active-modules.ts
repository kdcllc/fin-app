/** Tracks which modules are active for the open book. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { isModuleOff, type Repositories } from "../core";
import { INSTALLED_MODULES } from "./installed";
import type { AppModule } from "./types";

export interface ActiveModules {
  activeIds: ReadonlySet<string>;
  /** Re-checks every module once. */
  refresh: () => void;
}

const NONE: ReadonlySet<string> = new Set();

function sameIds(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && [...a].every((id) => b.has(id));
}

/**
 * Fails closed: a rejected or thrown check hides only that module. Only the latest request
 * applies, and results that arrive after `repos` changed are ignored.
 */
export function useActiveModules(
  repos: Repositories,
  modules: readonly AppModule[] = INSTALLED_MODULES,
): ActiveModules {
  const [activeIds, setActiveIds] = useState<ReadonlySet<string>>(NONE);
  const requestRef = useRef(0);
  const currentReposRef = useRef(repos);
  useLayoutEffect(() => {
    currentReposRef.current = repos;
  }, [repos]);

  const refresh = useCallback(() => {
    requestRef.current += 1;
    const requestId = requestRef.current;
    void (async () => {
      const results = await Promise.all(
        modules.map(async (m) => {
          try {
            if (await isModuleOff(repos.bookSettings, m.id)) return null;
            return (await m.isActive(repos)) ? m.id : null;
          } catch {
            return null;
          }
        }),
      );
      if (requestId !== requestRef.current || currentReposRef.current !== repos) return;
      const next = new Set(results.filter((id): id is string => id !== null));
      setActiveIds((prev) => (sameIds(prev, next) ? prev : next));
    })();
  }, [repos, modules]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  return { activeIds, refresh };
}
