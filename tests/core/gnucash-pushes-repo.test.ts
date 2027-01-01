/** gnucashPushes repository on an invented book (migration 0049). */
import { afterEach, describe, expect, it } from "vitest";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
afterEach(() => t.close());

const GUID_A = "a".repeat(32);
const GUID_B = "b".repeat(32);

async function txn(description: string): Promise<number> {
  const root = (await t.repos.ledger.getSystemAccount("root_asset"))!;
  const acct = (
    await t.repos.ledger.insertAccount({
      name: `A ${description}`,
      type: "ASSET",
      parent_id: root.id,
    })
  ).id;
  const res = await t.db.execute(
    "INSERT INTO transactions (date, memo, source, source_sheet, source_row, source_col, occurrence_index, import_account_id, import_amount_cents) VALUES ('2026-01-05', ?, 'xlsx', 'S', 1, 1, 1, ?, 100)",
    [description, acct],
  );
  return res.lastInsertId;
}

describe("gnucashPushes repo", () => {
  it("records a push with its links and reads them back", async () => {
    t = openTestDb();
    const a = await txn("Sample one");
    const b = await txn("Sample two");
    const pushId = await t.repos.gnucashPushes.recordPush(
      { book_path_hash: "h1", backup_path: "/tmp/x.bak", transaction_count: 2 },
      [
        { transaction_id: a, txn_guid: GUID_A, content_hash: "c1" },
        { transaction_id: b, txn_guid: GUID_B, content_hash: "c2" },
      ],
    );
    expect(await t.repos.gnucashPushes.pushedIds()).toEqual([a, b]);
    const links = await t.repos.gnucashPushes.linksFor([b], "h1");
    expect(links).toEqual([
      {
        transaction_id: b,
        push_id: pushId,
        book_path_hash: "h1",
        txn_guid: GUID_B,
        content_hash: "c2",
      },
    ]);
    expect(await t.repos.gnucashPushes.linksFor([], "h1")).toEqual([]);
    const pushes = await t.repos.gnucashPushes.listPushes();
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toMatchObject({ id: pushId, book_path_hash: "h1", transaction_count: 2 });
    // import link written; source and external_ref untouched
    const il = await t.db.select<{ txn_guid: string; transaction_id: number }>(
      "SELECT txn_guid, transaction_id FROM gnucash_import_links ORDER BY transaction_id",
    );
    expect(il).toEqual([
      { txn_guid: GUID_A, transaction_id: a },
      { txn_guid: GUID_B, transaction_id: b },
    ]);
    const rows = await t.db.select<{ source: string; external_ref: string | null }>(
      "SELECT source, external_ref FROM transactions WHERE id = ?",
      [a],
    );
    expect(rows[0]).toEqual({ source: "xlsx", external_ref: null });
  });

  it("rolls everything back when a link is invalid", async () => {
    t = openTestDb();
    const a = await txn("Sample one");
    await expect(
      t.repos.gnucashPushes.recordPush(
        { book_path_hash: "h", backup_path: "p", transaction_count: 1 },
        [{ transaction_id: a, txn_guid: "short", content_hash: "c" }],
      ),
    ).rejects.toThrow();
    expect(await t.repos.gnucashPushes.listPushes()).toEqual([]);
    expect(await t.repos.gnucashPushes.pushedIds()).toEqual([]);
    expect(await t.db.select("SELECT * FROM gnucash_import_links")).toEqual([]);
  });

  it("deleting a transaction cascades its push link", async () => {
    t = openTestDb();
    const a = await txn("Sample one");
    await t.repos.gnucashPushes.recordPush(
      { book_path_hash: "h", backup_path: "p", transaction_count: 1 },
      [{ transaction_id: a, txn_guid: GUID_A, content_hash: "c" }],
    );
    await t.db.execute("DELETE FROM transactions WHERE id = ?", [a]);
    expect(await t.repos.gnucashPushes.pushedIds()).toEqual([]);
  });

  it("fails loudly (rolls back) when a GUID already has an import link", async () => {
    t = openTestDb();
    const a = await txn("Sample one");
    const b = await txn("Sample two");
    await t.db.execute(
      "INSERT INTO gnucash_import_links (txn_guid, transaction_id) VALUES (?, ?)",
      [GUID_A, b],
    );
    await expect(
      t.repos.gnucashPushes.recordPush(
        { book_path_hash: "h", backup_path: "p", transaction_count: 1 },
        [{ transaction_id: a, txn_guid: GUID_A, content_hash: "c" }],
      ),
    ).rejects.toThrow();
    expect(await t.repos.gnucashPushes.listPushes()).toEqual([]);
    expect(await t.repos.gnucashPushes.pushedIds()).toEqual([]);
  });

  it("newestImportedDate counts source gnucash and link-only rows, never pushed ones", async () => {
    t = openTestDb();
    expect(await t.repos.gnucashPushes.newestImportedDate()).toBeNull();
    const a = await txn("Sample one"); // 2026-01-05
    await t.repos.gnucashPushes.recordPush(
      { book_path_hash: "h", backup_path: "p", transaction_count: 1 },
      [{ transaction_id: a, txn_guid: GUID_A, content_hash: "c" }],
    );
    expect(await t.repos.gnucashPushes.newestImportedDate()).toBeNull();
    await t.db.execute(
      "UPDATE transactions SET source = 'gnucash', external_ref = 'x', source_sheet = NULL, source_row = NULL, source_col = NULL, occurrence_index = NULL, import_account_id = NULL, import_amount_cents = NULL WHERE id = ?",
      [a],
    );
    // still has a push link -> not imported
    expect(await t.repos.gnucashPushes.newestImportedDate()).toBeNull();
    const b = await txn("Sample two");
    await t.db.execute(
      "INSERT INTO gnucash_import_links (txn_guid, transaction_id) VALUES (?, ?)",
      [GUID_B, b],
    );
    expect(await t.repos.gnucashPushes.newestImportedDate()).toBe("2026-01-05");
    const rows = await t.repos.gnucashPushes.listSince("2026-01-01");
    expect(rows.map((r) => [r.id, r.imported])).toEqual([
      [a, false],
      [b, true],
    ]);
    expect(await t.repos.gnucashPushes.listByIds([b, 9999])).toHaveLength(1);
  });
});

describe("gnucashPushes repo per book", () => {
  it("chunks linksFor so a list over the SQL variable limit still works", async () => {
    t = openTestDb();
    const a = await txn("Sample chunk");
    await t.repos.gnucashPushes.recordPush(
      { book_path_hash: "h1", backup_path: "/tmp/x.bak", transaction_count: 1 },
      [{ transaction_id: a, txn_guid: GUID_A, content_hash: "c1" }],
    );
    const ids = Array.from({ length: 40_000 }, (_, i) => a + i);
    const links = await t.repos.gnucashPushes.linksFor(ids, "h1");
    expect(links.map((l) => l.transaction_id)).toEqual([a]);
  });

  it("keeps one link per book, newestPushedDate and linksInOtherBooks by hash", async () => {
    t = openTestDb();
    const a = await txn("Sample book");
    await t.repos.gnucashPushes.recordPush(
      { book_path_hash: "h1", backup_path: "/tmp/x.bak", transaction_count: 1 },
      [{ transaction_id: a, txn_guid: GUID_A, content_hash: "c1" }],
    );
    await t.repos.gnucashPushes.recordPush(
      { book_path_hash: "h2", backup_path: "/tmp/y.bak", transaction_count: 1 },
      [{ transaction_id: a, txn_guid: GUID_B, content_hash: "c1" }],
    );
    expect((await t.repos.gnucashPushes.linksFor([a], "h1"))[0].txn_guid).toBe(GUID_A);
    expect((await t.repos.gnucashPushes.linksFor([a], "h2"))[0].txn_guid).toBe(GUID_B);
    expect(await t.repos.gnucashPushes.linksFor([a], "h3")).toEqual([]);
    expect(
      (await t.repos.gnucashPushes.linksInOtherBooks([a], "h1")).map((l) => l.book_path_hash),
    ).toEqual(["h2"]);
    expect(await t.repos.gnucashPushes.newestPushedDate("h1")).toBe("2026-01-05");
    expect(await t.repos.gnucashPushes.newestPushedDate("h3")).toBeNull();
  });
});
