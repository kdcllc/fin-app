/**
 * Per-book install state of an installable module (`book_settings`, key `modules.<id>.installed`).
 * Only explicit user choices are stored. With no stored choice the state is derived on every check
 * (legacy `modules.<id>.off` means removed; otherwise the module's own data probe) and never
 * persisted. Removing deletes nothing.
 */
import type { ModuleSchemaRepo } from "./module-schema";
import type { BookSettingsRepo } from "./repositories/book-settings";

export function moduleInstalledKey(moduleId: string): string {
  return `modules.${moduleId}.installed`;
}

/** Legacy off switch; read only, never written. */
function legacyOffKey(moduleId: string): string {
  return `modules.${moduleId}.off`;
}

/**
 * The installed state of a module; fails closed (`false`) when the probe throws. With `schema`, a
 * module whose schema is not applied is never installed (checked before the flag and the probe).
 */
export async function getModuleInstalled(
  settings: BookSettingsRepo | undefined,
  moduleId: string,
  hasData: () => Promise<boolean>,
  schema?: Pick<ModuleSchemaRepo, "version">,
): Promise<boolean> {
  if (settings === undefined) return false;
  if (schema !== undefined) {
    try {
      if ((await schema.version(moduleId)) === null) return false;
    } catch {
      return false;
    }
  }
  const stored = await settings.get(moduleInstalledKey(moduleId));
  if (typeof stored === "boolean") return stored;
  if ((await settings.get(legacyOffKey(moduleId))) === true) return false;
  try {
    return await hasData();
  } catch {
    return false;
  }
}

/** Stores the user's choice: Install -> true, Remove -> false. */
export async function setModuleInstalled(
  settings: BookSettingsRepo,
  moduleId: string,
  installed: boolean,
): Promise<void> {
  await settings.set(moduleInstalledKey(moduleId), installed);
}

/**
 * Install: bring the module's schema up to date (a no-op when current), then store the choice.
 * If the schema step fails nothing is stored and the error propagates. Remove never drops tables.
 */
export async function installModule(
  repos: { moduleSchema: Pick<ModuleSchemaRepo, "apply">; bookSettings: BookSettingsRepo },
  moduleId: string,
): Promise<void> {
  await repos.moduleSchema.apply(moduleId);
  await setModuleInstalled(repos.bookSettings, moduleId, true);
}

/** For core guards: true only when the user removed the module (stored false or legacy off). */
export async function isModuleRemoved(
  settings: BookSettingsRepo | undefined,
  moduleId: string,
): Promise<boolean> {
  if (settings === undefined) return false;
  const stored = await settings.get(moduleInstalledKey(moduleId));
  if (typeof stored === "boolean") return !stored;
  return (await settings.get(legacyOffKey(moduleId))) === true;
}
