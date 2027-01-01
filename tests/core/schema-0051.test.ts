/** Migration 0051: per-book push links, push_id index, month-guess marker, chunk FTS index. */
import { describe, expect, it } from "vitest";
import { openTestDb } from "../support/test-db";

const GUID_A = "a".repeat(32);
const GUID_B = "b".repeat(32);

async function expectSchema(t: ReturnType<typeof openTestDb>) {
  const cols = (await t.db.select<{ name: string }>("PRAGMA table_info(gnucash_push_links)")).map(
    (c) => c.name,
  );
  expect(cols).toContain("book_path_hash");
  const files = (await t.db.select<{ name: string }>("PRAGMA table_info(statement_files)")).map(
    (c) => c.name,
  );
  expect(files).toContain("month_guess_failed_hash");
  const master = (await t.db.select<{ name: string }>("SELECT name FROM sqlite_master")).map(
    (r) => r.name,
  );
  expect(master).toContain("idx_gnucash_push_links_push");
  expect(master).toContain("statement_chunks_fts");
}

describe("migration 0051", () => {
  it("a new book exposes the columns, index and FTS table", async () => {
    const t = openTestDb({ newBook: true });
    try {
      await expectSchema(t);
    } finally {
      t.close();
    }
  });

  it("a migrated v50 book keeps links with their book hash and exposes the new schema", async () => {
    const old = openTestDb({ upToVersion: 50 });
    try {
      await old.db.execute("INSERT INTO transactions (id, date) VALUES (1, '2026-03-01')");
      await old.db.execute(
        "INSERT INTO gnucash_pushes (id, book_path_hash, backup_path, transaction_count) VALUES (1, 'hash-one', '/tmp/b', 1)",
      );
      await old.db.execute(
        "INSERT INTO gnucash_push_links (transaction_id, push_id, txn_guid, content_hash) VALUES (1, 1, ?, 'c')",
        [GUID_A],
      );
      old.applyRemainingMigrations();
      await expectSchema(old);
      expect(
        await old.db.select(
          "SELECT transaction_id, book_path_hash, txn_guid FROM gnucash_push_links",
        ),
      ).toEqual([{ transaction_id: 1, book_path_hash: "hash-one", txn_guid: GUID_A }]);
      await old.db.execute(
        "INSERT INTO gnucash_pushes (id, book_path_hash, backup_path, transaction_count) VALUES (2, 'hash-two', '/tmp/c', 1)",
      );
      await old.db.execute(
        "INSERT INTO gnucash_push_links (transaction_id, push_id, book_path_hash, txn_guid, content_hash) VALUES (1, 2, 'hash-two', ?, 'c')",
        [GUID_B],
      );
      await expect(
        old.db.execute(
          "INSERT INTO gnucash_push_links (transaction_id, push_id, book_path_hash, txn_guid, content_hash) VALUES (1, 2, 'hash-two', ?, 'c')",
          ["c".repeat(32)],
        ),
      ).rejects.toThrow();
    } finally {
      old.close();
    }
  });
});
