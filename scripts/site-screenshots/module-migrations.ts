import BetterSqlite3 from "better-sqlite3";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * Apply a module's migration files (found from the repo root, which capture.sh makes the working
 * directory) above the recorded version, then
 * record the version: the same steps as the app's own installer.
 */
export function applyModuleMigrations(raw: BetterSqlite3.Database, moduleId: string): void {
  const dir = resolve(process.cwd(), "src-tauri/migrations/modules", moduleId);
  const files = existsSync(dir)
    ? readdirSync(dir)
        .filter((n) => /^\d{4}_.*\.sql$/.test(n))
        .sort()
    : [];
  if (files.length === 0) throw new Error(`unknown module: ${moduleId}`);
  const latest = Number.parseInt(files[files.length - 1].slice(0, 4), 10);
  const row = raw.prepare("SELECT version FROM module_schema WHERE module_id = ?").get(moduleId) as
    { version: number } | undefined;
  const current = row?.version ?? 0;
  if (current >= latest) return;
  raw.pragma("foreign_keys = OFF");
  try {
    raw.exec("BEGIN");
    try {
      for (const n of files.filter((f) => Number.parseInt(f.slice(0, 4), 10) > current)) {
        raw.exec(readFileSync(join(dir, n), "utf8"));
      }
      if ((raw.pragma("foreign_key_check") as unknown[]).length > 0) {
        throw new Error(`module ${moduleId} left foreign key violations`);
      }
      raw
        .prepare(
          `INSERT INTO module_schema (module_id, version) VALUES (?, ?)
           ON CONFLICT(module_id) DO UPDATE SET version = excluded.version`,
        )
        .run(moduleId, latest);
      raw.exec("COMMIT");
    } catch (error) {
      raw.exec("ROLLBACK");
      throw error;
    }
  } finally {
    raw.pragma("foreign_keys = ON");
  }
}
