/** Tracks which modules are installed for the open book. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { getModuleInstalled, SCHEMA_MODULE_IDS, type Repositories } from "../core";
import { BUILT_IN_MODULES } from "./built-in";
import type { AppModule } from "./types";

export interface InstalledModules {
  installedIds: ReadonlySet<string>;
  /** Re-checks every module once. */
  refresh: () => void;
}

const NONE: ReadonlySet<string> = new Set();

const listeners = new Set<() => void>();

/** Tells every open `useInstalledModules` to re-check (a module was installed, removed or changed). */
export function notifyModulesChanged(): void {
  for (const listener of [...listeners]) listener();
}

function sameIds(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && [...a].every((id) => b.has(id));
}

/**
 * Includes every module without an `install` block. Fails closed: a rejected or thrown check
 * hides only that module. Only the latest request applies, and results that arrive after `repos`
 * changed are ignored.
 */
export function useInstalledModules(
  repos: Repositories | undefined,
  modules: readonly AppModule[] = BUILT_IN_MODULES,
): InstalledModules {
  const [installedIds, setInstalledIds] = useState<ReadonlySet<string>>(NONE);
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
          const install = m.install;
          if (install === undefined) return m.id;
          if (repos === undefined) return null;
          try {
            return (await getModuleInstalled(
              repos.bookSettings,
              m.id,
              () => install.hasData(repos),
              // Only modules that own tables are gated; partial test stubs have no schema repo.
              SCHEMA_MODULE_IDS.has(m.id)
                ? (repos as Partial<Repositories>).moduleSchema
                : undefined,
            ))
              ? m.id
              : null;
          } catch {
            return null;
          }
        }),
      );
      if (requestId !== requestRef.current || currentReposRef.current !== repos) return;
      const next = new Set(results.filter((id): id is string => id !== null));
      setInstalledIds((prev) => (sameIds(prev, next) ? prev : next));
    })();
  }, [repos, modules]);

  useEffect(() => {
    refresh();
    listeners.add(refresh);
    return () => {
      listeners.delete(refresh);
    };
  }, [refresh]);

  return { installedIds, refresh };
}
