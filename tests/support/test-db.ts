/**
 * better-sqlite3 adapter for the core `Database` seam — Vitest's stand-in for
 * the app's rust-sqlite adapter. Opens an in-memory SQLite database and
 * applies the REAL migration files from `src-tauri/migrations/` in version
 * order, so repository tests run against the exact production schema (CHECKs,
 * FKs, defaults, indexes) without the Tauri runtime.
 */
import BetterSqlite3 from "better-sqlite3";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRepositories, mapSqliteError } from "../../src/core";
import type {
  BatchStatement,
  Database,
  ExecuteResult,
  Repositories,
  SqlValue,
} from "../../src/core";

// Next to this file under Vitest; the site-screenshot seed bundles this module to CommonJS (where
// `import.meta.url` is empty) and runs from the repo root, so fall back to the working directory.
const MIGRATIONS_DIR = import.meta.url
  ? resolve(dirname(fileURLToPath(import.meta.url)), "../../src-tauri/migrations")
  : resolve(process.cwd(), "src-tauri/migrations");
const CORE_BASELINE_FILE = join(MIGRATIONS_DIR, "baseline", "core.sql");
/** `user_version` of a new-style book (the latest legacy migration). */
const NEW_BOOK_VERSION = 51;

/**
 * A module's ordered migration files (`0001_baseline.sql`, `0002_*.sql`, ...) in
 * `src-tauri/migrations/modules/<id>/`; the module version after a file is its numeric prefix.
 */
function moduleMigrationFiles(moduleId: string): { version: number; file: string }[] {
  const dir = join(MIGRATIONS_DIR, "modules", moduleId);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => /^\d{4}_.*\.sql$/.test(n))
    .sort()
    .map((n) => ({ version: Number.parseInt(n.slice(0, 4), 10), file: join(dir, n) }));
}

/**
 * Mirrors Rust `apply_module_schema`: FKs off, one transaction, `foreign_key_check`
 * gate, then the `module_schema` row is upserted. Applies every migration above the
 * recorded version; a no-op when the module is already at (or above) the latest.
 * Shared with the site-screenshot seed script, so the logic exists once.
 */
export function applyModuleMigrations(
  raw: BetterSqlite3.Database,
  moduleId: string,
  cap = Number.POSITIVE_INFINITY,
): void {
  const files = moduleMigrationFiles(moduleId).filter((m) => m.version <= cap);
  if (files.length === 0) throw new Error(`unknown module: ${moduleId}`);
  const latest = files[files.length - 1].version;
  const done = raw
    .prepare("SELECT version FROM module_schema WHERE module_id = ?")
    .get(moduleId) as { version: number } | undefined;
  const current = done?.version ?? 0;
  if (current >= latest) return;
  raw.pragma("foreign_keys = OFF");
  try {
    raw.exec("BEGIN");
    try {
      for (const f of files.filter((m) => m.version > current)) {
        raw.exec(readFileSync(f.file, "utf8"));
      }
      const violations = raw.pragma("foreign_key_check") as unknown[];
      if (violations.length > 0) {
        throw new Error(
          `module ${moduleId} left foreign key violations: ${JSON.stringify(violations)}`,
        );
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

/** One recorded call against the adapter, for call-count assertions. */
export interface RecordedDbCall {
  kind: "execute" | "select" | "batch";
  sql: string;
}

export interface TestDb {
  db: Database;
  repos: Repositories;
  /** Every execute/select/batch call, in order — lets tests assert call shape. */
  calls: RecordedDbCall[];
  /**
   * Apply every migration not yet applied (only meaningful after
   * `openTestDb({ upToVersion })`), exactly like the Rust runner: FKs off,
   * one transaction per file, `PRAGMA foreign_key_check` must be empty.
   */
  applyRemainingMigrations(): void;
  close(): void;
}

export interface OpenTestDbOptions {
  /**
   * Apply only migrations whose numeric prefix is <= this version.
   * Default: apply all migrations.
   */
  upToVersion?: number;
  /**
   * Start a new-style book: `baseline/core.sql` at `user_version` 51 and no
   * module tables, plus the listed modules' baselines (recorded in
   * `module_schema`). Mutually exclusive with `upToVersion`.
   */
  newBook?: boolean;
  modules?: string[];
  /** With `newBook`: cap a listed module at this schema version (to test its upgrade later). */
  moduleVersions?: Record<string, number>;
  /** Test override for the `newBook` core baseline SQL (to prove the foreign key gate). */
  coreBaselineSql?: string;
  /**
   * Behave like a book opened read-only: after setup, writes through the handle reject
   * (`PRAGMA query_only`) and `applyModuleSchema` rejects with the Rust `ModuleBookReadOnly` text.
   */
  readOnly?: boolean;
  /**
   * Legacy path only: after the core migrations, bring every installed module (each
   * `module_schema` row) up to its latest migration, like the Rust runner's catch-up on open.
   * Off by default because several suites assert the legacy book stays at module version 1.
   */
  catchUpModules?: boolean;
}

/** Rust `ModuleBookReadOnly` text (db.rs). */
export const MODULE_BOOK_READ_ONLY_MESSAGE =
  "This book is read-only, so the module can't be installed.";

interface MigrationFile {
  version: number;
  name: string;
}

function listMigrations(): MigrationFile[] {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => ({ version: Number.parseInt(name.slice(0, 4), 10), name }));
  if (files.length === 0) throw new Error(`no migrations found in ${MIGRATIONS_DIR}`);
  return files;
}

/** Open a fresh in-memory book database (all migrations applied unless `upToVersion` is given). */
export function openTestDb(options: OpenTestDbOptions = {}): TestDb {
  const raw = new BetterSqlite3(":memory:");
  raw.pragma("foreign_keys = ON"); // the Rust backend sets this in open_book; mirror it.

  const pending = listMigrations();
  const upTo = options.upToVersion ?? Number.POSITIVE_INFINITY;

  // Mirrors the Rust `run_migrations`: foreign keys OFF outside any
  // transaction, one transaction per file, `foreign_key_check` gate before
  // COMMIT, foreign keys restored ON on every exit path.
  function applyMigrations(limit: number): void {
    raw.pragma("foreign_keys = OFF");
    try {
      while (pending.length > 0 && pending[0].version <= limit) {
        const { name } = pending[0];
        raw.exec("BEGIN");
        try {
          raw.exec(readFileSync(join(MIGRATIONS_DIR, name), "utf8"));
          const violations = raw.pragma("foreign_key_check") as unknown[];
          if (violations.length > 0) {
            throw new Error(
              `migration ${name} left foreign key violations: ${JSON.stringify(violations)}`,
            );
          }
          raw.exec("COMMIT");
        } catch (error) {
          raw.exec("ROLLBACK");
          throw error;
        }
        pending.shift();
      }
    } finally {
      raw.pragma("foreign_keys = ON");
    }
  }

  const applyModule = (moduleId: string, cap?: number): void =>
    applyModuleMigrations(raw, moduleId, cap);

  if (options.newBook) {
    if (options.upToVersion !== undefined) {
      throw new Error("openTestDb: newBook and upToVersion are mutually exclusive");
    }
    raw.pragma("foreign_keys = OFF");
    try {
      raw.exec("BEGIN");
      try {
        raw.exec(options.coreBaselineSql ?? readFileSync(CORE_BASELINE_FILE, "utf8"));
        const violations = raw.pragma("foreign_key_check") as unknown[];
        if (violations.length > 0) {
          throw new Error(
            `core baseline left foreign key violations: ${JSON.stringify(violations)}`,
          );
        }
        raw.exec("COMMIT");
      } catch (error) {
        raw.exec("ROLLBACK");
        throw error;
      }
    } finally {
      raw.pragma("foreign_keys = ON");
    }
    raw.pragma(`user_version = ${NEW_BOOK_VERSION}`);
    for (const moduleId of options.modules ?? []) {
      applyModule(moduleId, options.moduleVersions?.[moduleId]);
    }
  } else {
    applyMigrations(upTo);
    // Mirrors the Rust runner's catch-up on open: every installed module is brought up to its
    // latest migration (a book with the module installed gets later module migrations).
    const hasModuleTable = raw
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'module_schema'")
      .get();
    if (options.catchUpModules && hasModuleTable) {
      const installed = raw.prepare("SELECT module_id FROM module_schema").all() as {
        module_id: string;
      }[];
      for (const { module_id } of installed) applyModule(module_id);
    }
  }

  let readOnly = false;
  if (options.readOnly) {
    raw.pragma("query_only = ON");
    readOnly = true;
  }

  const calls: RecordedDbCall[] = [];

  async function execute(sql: string, params: SqlValue[] = []): Promise<ExecuteResult> {
    calls.push({ kind: "execute", sql });
    try {
      const result = raw.prepare(sql).run(...params);
      return { lastInsertId: Number(result.lastInsertRowid), rowsAffected: result.changes };
    } catch (error) {
      throw mapSqliteError(error);
    }
  }

  async function select<T>(sql: string, params: SqlValue[] = []): Promise<T[]> {
    calls.push({ kind: "select", sql });
    try {
      return raw.prepare(sql).all(...params) as T[];
    } catch (error) {
      throw mapSqliteError(error);
    }
  }

  // Identical semantics to the Rust backend's db_batch statement loop:
  // per-statement results, and the error names the failing statement index
  // (same message shape). Transaction control is the caller's job.
  function runStatements(statements: BatchStatement[]): ExecuteResult[] {
    calls.push({ kind: "batch", sql: statements.map((statement) => statement.sql).join(";\n") });
    const results: ExecuteResult[] = [];
    for (const [index, statement] of statements.entries()) {
      try {
        const result = raw.prepare(statement.sql).run(...statement.params);
        results.push({
          lastInsertId: Number(result.lastInsertRowid),
          rowsAffected: result.changes,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw mapSqliteError(new Error(`batch statement ${index} failed: ${message}`));
      }
    }
    return results;
  }

  let savepointCounter = 0;

  // The handle `transaction` work callbacks see: a plain object of closures
  // (spreadable). Batch runs inline inside a SAVEPOINT; a nested transaction
  // runs inline in the already-open transaction.
  const txHandle: Database = {
    execute,
    select,
    async batch(statements: BatchStatement[]): Promise<ExecuteResult[]> {
      savepointCounter += 1;
      const name = `batch_sp_${savepointCounter}`;
      raw.exec(`SAVEPOINT ${name}`);
      try {
        const results = runStatements(statements);
        raw.exec(`RELEASE ${name}`);
        return results;
      } catch (error) {
        raw.exec(`ROLLBACK TO ${name}`);
        raw.exec(`RELEASE ${name}`);
        throw error;
      }
    },
    transaction: <T>(work: (tx: Database) => Promise<T>) => work(txHandle),
  };

  const db: Database = {
    execute,
    select,
    async batch(statements: BatchStatement[]): Promise<ExecuteResult[]> {
      raw.exec("BEGIN");
      try {
        const results = runStatements(statements);
        raw.exec("COMMIT");
        return results;
      } catch (error) {
        raw.exec("ROLLBACK");
        throw error;
      }
    },
    async transaction<T>(work: (tx: Database) => Promise<T>): Promise<T> {
      raw.exec("BEGIN IMMEDIATE");
      try {
        const result = await work(txHandle);
        raw.exec("COMMIT");
        return result;
      } catch (error) {
        raw.exec("ROLLBACK");
        throw error;
      }
    },
    async applyModuleSchema(moduleId: string): Promise<void> {
      // Like Rust, the read-only check comes before the already-recorded early return.
      if (readOnly) throw new Error(MODULE_BOOK_READ_ONLY_MESSAGE);
      applyModule(moduleId);
    },
  };

  return {
    db,
    repos: createRepositories(db),
    calls,
    applyRemainingMigrations: () => applyMigrations(Number.POSITIVE_INFINITY),
    close: () => raw.close(),
  };
}
