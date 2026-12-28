/**
 * The legacy migration chain (0001-0048) and the new-book path (core baseline +
 * module baselines) must produce the same database: same schema objects, same rows.
 * Also covers the test helper's `newBook` mode and `applyModuleSchema`.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openTestDb } from "../support/test-db";

const MIGRATIONS = join(__dirname, "../../src-tauri/migrations");
const MODULES = ["business", "investments", "data-brokers"];

/** Tables a module baseline creates, from its CREATE TABLE lines. */
function moduleTables(moduleId: string): string[] {
  const dir = join(MIGRATIONS, "modules", moduleId);
  const sql = readdirSync(dir)
    .filter((n) => n.endsWith(".sql"))
    .sort()
    .map((n) => readFileSync(join(dir, n), "utf8"))
    .join("\n");
  return sql
    .split("\n")
    .filter((line) => line.startsWith("CREATE TABLE "))
    .map((line) => line.slice("CREATE TABLE ".length).split(/[ (]/)[0].replace(/"/g, ""));
}

/** Schema objects and sorted row dumps of every table. */
async function dump(t: ReturnType<typeof openTestDb>) {
  const master = await t.db.select<Record<string, unknown>>(
    "SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name",
  );
  const tables = await t.db.select<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
  );
  const names = [...tables.map((r) => r.name)];
  const hasSeq = names.includes("sqlite_sequence");
  const rows: Record<string, string[]> = {};
  for (const name of names) {
    if (name === "sqlite_sequence" && !hasSeq) continue;
    const all = await t.db.select<Record<string, unknown>>(`SELECT * FROM "${name}"`);
    rows[name] = all.map((r) => JSON.stringify(r)).sort();
  }
  return { master, rows };
}

describe("schema baseline equivalence", () => {
  it("legacy chain and core+module baselines produce the same schema and rows", async () => {
    const legacy = openTestDb();
    const fresh = openTestDb({ newBook: true, modules: MODULES });
    try {
      // The legacy chain records every module at version 1; catch the modules up like an open.
      for (const id of MODULES) await legacy.db.applyModuleSchema?.(id);
      const a = await dump(legacy);
      const b = await dump(fresh);
      expect(b.master).toEqual(a.master);
      expect(b.rows).toEqual(a.rows);
      expect(a.rows.contribution_limits).toHaveLength(38);
      expect(a.rows.module_schema).toHaveLength(3);
    } finally {
      legacy.close();
      fresh.close();
    }
  });

  it("a new book has core tables only, user_version 48 and an empty module_schema", async () => {
    const t = openTestDb({ newBook: true });
    try {
      const names = (
        await t.db.select<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
      ).map((r) => r.name);
      for (const moduleId of MODULES) {
        for (const table of moduleTables(moduleId)) expect(names).not.toContain(table);
      }
      expect(names).toContain("businesses");
      expect(names).toContain("commodities");
      expect(names).toContain("module_schema");
      const [{ user_version }] = await t.db.select<{ user_version: number }>("PRAGMA user_version");
      expect(user_version).toBe(48);
      expect(await t.db.select("SELECT * FROM module_schema")).toEqual([]);
    } finally {
      t.close();
    }
  });

  it("applyModuleSchema creates exactly that module's tables and is a no-op the second time", async () => {
    const t = openTestDb({ newBook: true });
    try {
      await t.db.applyModuleSchema?.("investments");
      await t.db.applyModuleSchema?.("investments");
      const names = (
        await t.db.select<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
      ).map((r) => r.name);
      for (const table of moduleTables("investments")) expect(names).toContain(table);
      for (const table of moduleTables("business")) expect(names).not.toContain(table);
      expect(await t.db.select("SELECT module_id, version FROM module_schema")).toEqual([
        { module_id: "investments", version: 1 },
      ]);
      await expect(t.db.applyModuleSchema?.("no-such-module")).rejects.toThrow(/unknown module/);
    } finally {
      t.close();
    }
  });

  it("the default (legacy) path records every module as applied", async () => {
    const t = openTestDb();
    try {
      const rows = await t.db.select<{ module_id: string }>(
        "SELECT module_id FROM module_schema ORDER BY module_id",
      );
      expect(rows.map((r) => r.module_id)).toEqual([...MODULES].sort());
    } finally {
      t.close();
    }
  });

  it("the migration chain ends at 0047", () => {
    const top = readdirSync(MIGRATIONS).filter((n) => /^\d{4}_.*\.sql$/.test(n));
    expect(top).toHaveLength(48);
    expect(top.at(-1)).toBe("0048_recurring_payment_links.sql");
  });
});
