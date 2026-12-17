/** Tells whether a page can be opened: a core page, or a page of an active module. */
import type { Repositories } from "../core";
import { INSTALLED_MODULES } from "./installed";
import type { AppModule } from "./types";
import { useActiveModules } from "./use-active-modules";

/** `isCorePage` comes from the caller, because modules never import the shell. */
export function usePageAvailable(
  repos: Repositories,
  isCorePage: (id: string) => boolean,
  modules: readonly AppModule[] = INSTALLED_MODULES,
): (id: string) => boolean {
  const { activeIds } = useActiveModules(repos, modules);
  return (id: string): boolean =>
    isCorePage(id) || modules.some((m) => activeIds.has(m.id) && m.pages.some((p) => p.id === id));
}
