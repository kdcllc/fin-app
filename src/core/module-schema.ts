/**
 * Per-module schema tracking (`module_schema`, one row per installed module's applied version).
 * Core SQL only; module code and UI reach it through `repos.moduleSchema`.
 */
import type { Database } from "./db";

/** The applied schema version of a module, or `null` when none (row or table missing). */
export async function getModuleSchemaVersion(
  db: Database,
  moduleId: string,
): Promise<number | null> {
  try {
    const rows = await db.select<{ version: number }>(
      "SELECT version FROM module_schema WHERE module_id = ?",
      [moduleId],
    );
    return rows[0]?.version ?? null;
  } catch {
    // Books below schema version 47 have no `module_schema` table.
    return null;
  }
}

/** True when the module's tables have been created in this book. */
export async function hasModuleSchema(db: Database, moduleId: string): Promise<boolean> {
  return (await getModuleSchemaVersion(db, moduleId)) !== null;
}

/**
 * A book older than schema 47 has every module's tables but no `module_schema` table; treat the
 * module as present there. Only a readable, empty `module_schema` table means "not applied".
 */
export async function moduleTablesPresent(db: Database, moduleId: string): Promise<boolean> {
  try {
    await db.select("SELECT 1 FROM module_schema LIMIT 1");
  } catch {
    return true;
  }
  return hasModuleSchema(db, moduleId);
}

/** Modules that own tables in a book; other (extension) modules have no schema to gate on. */
export const SCHEMA_MODULE_IDS: ReadonlySet<string> = new Set([
  "business",
  "investments",
  "data-brokers",
]);

export interface ModuleSchemaRepo {
  version(moduleId: string): Promise<number | null>;
  apply(moduleId: string): Promise<void>;
}

export function createModuleSchemaRepo(db: Database): ModuleSchemaRepo {
  return {
    version: (moduleId) => getModuleSchemaVersion(db, moduleId),
    async apply(moduleId) {
      if (db.applyModuleSchema === undefined) throw new Error("This build can't install modules.");
      await db.applyModuleSchema(moduleId);
    },
  };
}
