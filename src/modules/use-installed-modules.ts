/** Tracks which modules are installed for the open book. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useBookReadOnly } from "../book-access";
import { getModuleInstalled, SCHEMA_MODULE_IDS, type Repositories } from "../core";
import { BUILT_IN_MODULES } from "./built-in";
import type { AppModule } from "./types";

export interface InstalledModules {
  installedIds: ReadonlySet<string>;
  /**
   * Modules whose installed schema is older than this build's, in a book that cannot be changed,
   * so they cannot be updated now. They are not in `installedIds`.
   */
  needsUpdateIds: ReadonlySet<string>;
  /**
   * False until the first check for the current `repos` has applied (and again after `repos`
   * changes), so a consumer can wait for `installedIds` to be real before acting on it.
   */
  loaded: boolean;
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
 * changed are ignored. On a read-only book (`readOnly`, default: the shell's state) a module whose
 * applied schema is behind the latest is hidden and reported in `needsUpdateIds`; a writable book
 * is migrated on open, so it is unaffected.
 */
export function useInstalledModules(
  repos: Repositories | undefined,
  modules: readonly AppModule[] = BUILT_IN_MODULES,
  readOnly?: boolean,
): InstalledModules {
  const contextReadOnly = useBookReadOnly();
  const bookReadOnly = readOnly ?? contextReadOnly;
  const [installedIds, setInstalledIds] = useState<ReadonlySet<string>>(NONE);
  const [needsUpdateIds, setNeedsUpdateIds] = useState<ReadonlySet<string>>(NONE);
  const [loadedFor, setLoadedFor] = useState<{ repos: Repositories | undefined } | null>(null);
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
        modules.map(async (m): Promise<{ id: string; installed: boolean; behind: boolean }> => {
          const install = m.install;
          if (install === undefined) return { id: m.id, installed: true, behind: false };
          if (repos === undefined) return { id: m.id, installed: false, behind: false };
          const schema = SCHEMA_MODULE_IDS.has(m.id)
            ? // Only modules that own tables are gated; partial test stubs have no schema repo.
              (repos as Partial<Repositories>).moduleSchema
            : undefined;
          try {
            if (bookReadOnly && schema?.status !== undefined) {
              const status = await schema.status(m.id);
              if (status !== null && status.applied !== null && status.applied < status.latest) {
                return { id: m.id, installed: false, behind: true };
              }
            }
            const installed = await getModuleInstalled(
              repos.bookSettings,
              m.id,
              () => install.hasData(repos),
              schema,
            );
            return { id: m.id, installed, behind: false };
          } catch {
            return { id: m.id, installed: false, behind: false };
          }
        }),
      );
      if (requestId !== requestRef.current || currentReposRef.current !== repos) return;
      const next = new Set(results.filter((r) => r.installed).map((r) => r.id));
      const behind = new Set(results.filter((r) => r.behind).map((r) => r.id));
      setInstalledIds((prev) => (sameIds(prev, next) ? prev : next));
      setNeedsUpdateIds((prev) => (sameIds(prev, behind) ? prev : behind));
      setLoadedFor((prev) => (prev !== null && prev.repos === repos ? prev : { repos }));
    })();
  }, [repos, modules, bookReadOnly]);

  useEffect(() => {
    refresh();
    listeners.add(refresh);
    return () => {
      listeners.delete(refresh);
    };
  }, [refresh]);

  const loaded = loadedFor !== null && loadedFor.repos === repos;
  return { installedIds, needsUpdateIds, loaded, refresh };
}
