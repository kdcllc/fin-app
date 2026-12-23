/**
 * A per-module off switch kept in the book (`book_settings`, key `modules.<id>.off`). Off hides
 * the module's sidebar group and pages; nothing is deleted. A missing or unreadable value means on.
 */
import type { BookSettingsRepo } from "./repositories/book-settings";

export function moduleOffKey(moduleId: string): string {
  return `modules.${moduleId}.off`;
}

export async function isModuleOff(
  settings: BookSettingsRepo | undefined,
  moduleId: string,
): Promise<boolean> {
  if (settings === undefined) return false;
  return (await settings.get(moduleOffKey(moduleId))) === true;
}

export async function setModuleOff(
  settings: BookSettingsRepo,
  moduleId: string,
  off: boolean,
): Promise<void> {
  await settings.set(moduleOffKey(moduleId), off);
}
