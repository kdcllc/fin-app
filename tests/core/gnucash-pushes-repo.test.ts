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
    const links = await t.repos.gnucashPushes.linksFor([b]);
    expect(links).toEqual([
      { transaction_id: b, push_id: pushId, txn_guid: GUID_B, content_hash: "c2" },
    ]);
    expect(await t.repos.gnucashPushes.linksFor([])).toEqual([]);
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
});
