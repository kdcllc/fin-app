/**
 * Per-book install state of an installable module (`book_settings`, key `modules.<id>.installed`).
 * Only explicit user choices are stored. With no stored choice the state is derived on every check
 * (legacy `modules.<id>.off` means removed; otherwise the module's own data probe) and never
 * persisted. Removing deletes nothing.
 */
import type { BookSettingsRepo } from "./repositories/book-settings";

export function moduleInstalledKey(moduleId: string): string {
  return `modules.${moduleId}.installed`;
}

/** Legacy off switch; read only, never written. */
function legacyOffKey(moduleId: string): string {
  return `modules.${moduleId}.off`;
}

/** The installed state of a module; fails closed (`false`) when the probe throws. */
export async function getModuleInstalled(
  settings: BookSettingsRepo | undefined,
  moduleId: string,
  hasData: () => Promise<boolean>,
): Promise<boolean> {
  if (settings === undefined) return false;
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
