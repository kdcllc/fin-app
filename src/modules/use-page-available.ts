/** Tells whether a page can be opened: a core page, or a page of an installed module. */
import type { Repositories } from "../core";
import { BUILT_IN_MODULES } from "./built-in";
import type { AppModule } from "./types";
import { useInstalledModules } from "./use-installed-modules";

/** `isCorePage` comes from the caller, because modules never import the shell. */
export function usePageAvailable(
  repos: Repositories,
  isCorePage: (id: string) => boolean,
  modules: readonly AppModule[] = BUILT_IN_MODULES,
): (id: string) => boolean {
  const { installedIds } = useInstalledModules(repos, modules);
  return (id: string): boolean =>
    isCorePage(id) ||
    modules.some(
      (m) =>
        (m.install === undefined || installedIds.has(m.id)) && m.pages.some((p) => p.id === id),
    );
}
