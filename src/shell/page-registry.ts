/** Core plus installed-module pages and sidebar groups. Validates the installed modules once on load. */
import { BUILT_IN_MODULES } from "../modules/built-in";
import { validateModules } from "../modules/registry";
import type { AppModule } from "../modules/types";
import { CORE_GROUPS, PAGES, type PageDef } from "./pages";

validateModules(
  BUILT_IN_MODULES,
  PAGES.map((p) => p.id),
);

/** A page definition plus the module that owns it (null for core pages). */
export interface RegisteredPage extends PageDef {
  moduleId: string | null;
}

export interface SidebarGroup {
  label: string;
  pages: RegisteredPage[];
}

const SETTINGS_GROUP = "Settings";

function corePage(p: PageDef): RegisteredPage {
  return { ...p, moduleId: null };
}

function modulePagesOf(module: AppModule): RegisteredPage[] {
  return module.pages.map((p) => ({
    id: p.id,
    label: p.label,
    icon: p.icon,
    group: module.navGroup.label,
    moduleId: module.id,
  }));
}

/** Every group in display order (modules filtered by `isShown`), without the bottom Settings entry. */
function groups(isShown: (module: AppModule) => boolean): SidebarGroup[] {
  const out: SidebarGroup[] = [];
  for (const label of CORE_GROUPS) {
    out.push({ label, pages: PAGES.filter((p) => p.group === label).map(corePage) });
    for (const m of BUILT_IN_MODULES) {
      if (m.navGroup.after !== label) continue;
      // Core pages may live in a module's group (Bills Grid sits under "Bills & insurance");
      // they stay listed even while the module itself is not shown.
      const pages = [
        ...PAGES.filter((p) => p.group === m.navGroup.label).map(corePage),
        ...(isShown(m) ? modulePagesOf(m) : []),
      ];
      if (pages.length > 0) out.push({ label: m.navGroup.label, pages });
    }
  }
  return out;
}

const ALL_PAGES: RegisteredPage[] = [
  ...groups(() => true).flatMap((g) => g.pages),
  ...PAGES.filter((p) => p.group === SETTINGS_GROUP).map(corePage),
];

/** All pages in palette order: group order, then Settings. */
export function allPages(): RegisteredPage[] {
  return ALL_PAGES;
}

/** Sidebar groups in display order; module groups appear only for installed modules. */
export function sidebarGroups(installedModuleIds: ReadonlySet<string> = new Set()): SidebarGroup[] {
  return groups((m) => installedModuleIds.has(m.id));
}

/** The page definition for an id; an unknown id falls back to the Dashboard. */
export function pageDef(id: string): RegisteredPage {
  return ALL_PAGES.find((p) => p.id === id) ?? ALL_PAGES[0];
}
