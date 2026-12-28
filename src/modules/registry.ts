/** Pure registry functions over a module list. */
import type {
  AppModule,
  ModuleAssistant,
  ModuleCard,
  ModuleCategorySetting,
  ModuleCategoryTab,
  ModuleExporter,
  ModuleImporter,
  ModulePage,
  ModuleRegisterAction,
  ModuleTransactionEditor,
} from "./types";

export function modulePages(modules: readonly AppModule[]): ModulePage[] {
  return modules.flatMap((m) => m.pages);
}

export function findModulePage(modules: readonly AppModule[], id: string): ModulePage | null {
  return modulePages(modules).find((p) => p.id === id) ?? null;
}

export function dashboardCards(modules: readonly AppModule[]): ModuleCard[] {
  return modules.flatMap((m) => m.dashboardCards ?? []);
}

export function registerActions(modules: readonly AppModule[]): ModuleRegisterAction[] {
  return modules.flatMap((m) => m.registerActions ?? []);
}

export function categorySettings(modules: readonly AppModule[]): ModuleCategorySetting[] {
  return modules.flatMap((m) => m.categorySettings ?? []);
}

/** The first module's tab support for the Categories tab of Manage Entities, or null. */
export function categoryTab(modules: readonly AppModule[]): ModuleCategoryTab | null {
  return categorySettings(modules).find((c) => c.tab !== undefined)?.tab ?? null;
}

export function transactionEditors(modules: readonly AppModule[]): ModuleTransactionEditor[] {
  return modules.flatMap((m) => m.transactionEditors ?? []);
}

/** The export hooks of the given modules (pass installed modules only). */
export function exporters(modules: readonly AppModule[]): ModuleExporter[] {
  return modules.flatMap((m) => (m.exporter ? [m.exporter] : []));
}

/** The import hooks of the given modules (pass installed modules only). */
export function importers(modules: readonly AppModule[]): ModuleImporter[] {
  return modules.flatMap((m) => (m.importer ? [m.importer] : []));
}

export function assistants(modules: readonly AppModule[]): ModuleAssistant[] {
  return modules.flatMap((m) => (m.assistant ? [m.assistant] : []));
}

export function assistantForTool(
  modules: readonly AppModule[],
  toolName: string,
): ModuleAssistant | null {
  return assistants(modules).find((a) => toolName.startsWith(a.toolPrefix)) ?? null;
}

function firstDuplicate(values: readonly string[]): string | null {
  const seen = new Set<string>();
  for (const v of values) {
    if (seen.has(v)) return v;
    seen.add(v);
  }
  return null;
}

/** Throws an Error naming the offender when the module list is inconsistent. */
export function validateModules(
  modules: readonly AppModule[],
  corePageIds: readonly string[],
  coreToolNames: readonly string[] = [],
): void {
  const dupModule = firstDuplicate(modules.map((m) => m.id));
  if (dupModule !== null) throw new Error(`Duplicate module id: ${dupModule}`);

  const coreIds = new Set(corePageIds);
  const pageIds = modulePages(modules).map((p) => p.id);
  for (const id of pageIds) {
    if (coreIds.has(id)) throw new Error(`Module page id collides with a core page: ${id}`);
  }
  const dupPage = firstDuplicate(pageIds);
  if (dupPage !== null) throw new Error(`Duplicate module page id: ${dupPage}`);

  const dupGroup = firstDuplicate(modules.map((m) => m.navGroup.label));
  if (dupGroup !== null) throw new Error(`Duplicate nav group label: ${dupGroup}`);

  const dupCategory = firstDuplicate(categorySettings(modules).map((c) => c.id));
  if (dupCategory !== null) throw new Error(`Duplicate category setting id: ${dupCategory}`);

  for (const m of modules) {
    const settingsPageId = m.install?.settingsPageId;
    if (settingsPageId !== undefined && !m.pages.some((p) => p.id === settingsPageId)) {
      throw new Error(`Module ${m.id} settingsPageId is not one of its pages: ${settingsPageId}`);
    }
    for (const [hook, fn] of Object.entries(m.exporter ?? {})) {
      if (typeof fn !== "function") {
        throw new Error(`Module ${m.id} exporter.${hook} must be a function`);
      }
    }
    if (m.assistant && m.assistant.toolPrefix === "") {
      throw new Error(`Assistant tool prefix must not be empty (module ${m.id})`);
    }
  }
  const prefixes = assistants(modules).map((a) => a.toolPrefix);
  for (let i = 0; i < prefixes.length; i++) {
    for (let j = 0; j < prefixes.length; j++) {
      if (i !== j && prefixes[j].startsWith(prefixes[i])) {
        throw new Error(`Assistant tool prefix "${prefixes[i]}" is a prefix of "${prefixes[j]}"`);
      }
    }
    for (const name of coreToolNames) {
      if (name.startsWith(prefixes[i])) {
        throw new Error(
          `Assistant tool prefix "${prefixes[i]}" is a prefix of core tool "${name}"`,
        );
      }
    }
  }
}

/**
 * The modules that contribute to the shell: those without an `install` block (always present)
 * and those whose id is in `installedIds`.
 */
export function installedOnly(
  modules: readonly AppModule[],
  installedIds: ReadonlySet<string>,
): AppModule[] {
  return modules.filter((m) => m.install === undefined || installedIds.has(m.id));
}
