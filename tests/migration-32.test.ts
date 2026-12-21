/** Migration 0032: book settings. A version 31 book keeps every row and gains an empty table. */
import { afterEach, describe, expect, it } from "vitest";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;
afterEach(() => t.close());

describe("migration 0032", () => {
  it("applies from 31 with every row kept and starts with no book settings", async () => {
    t = openTestDb({ upToVersion: 31 });
    expect(
      await t.db.select("SELECT name FROM sqlite_master WHERE name = 'book_settings'"),
    ).toHaveLength(0);
    await t.db.execute("INSERT INTO businesses (name) VALUES ('Invented Studio')");
    const before = await t.db.select("SELECT * FROM businesses ORDER BY id");

    t.applyRemainingMigrations();

    expect(await t.db.select("SELECT * FROM businesses ORDER BY id")).toEqual(before);
    expect(
      await t.db.select("SELECT name FROM sqlite_master WHERE name = 'book_settings'"),
    ).toHaveLength(1);
    expect(await t.db.select("SELECT * FROM book_settings")).toEqual([]);
  });

  it("keeps one row per key and stamps the update time", async () => {
    t = openTestDb();
    await t.db.execute("INSERT INTO book_settings (key, value) VALUES ('defaultYear', '2031')");
    await expect(
      t.db.execute("INSERT INTO book_settings (key, value) VALUES ('defaultYear', '2032')"),
    ).rejects.toThrow();
    const rows = await t.db.select<{ updated_at: string }>("SELECT updated_at FROM book_settings");
    expect(rows[0].updated_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  });
});
