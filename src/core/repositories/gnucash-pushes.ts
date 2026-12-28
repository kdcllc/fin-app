/** Push records repository: which transactions were pushed into a GnuCash book (migration 0049). */
import type { BatchStatement, Database } from "../db";

export interface GnucashPush {
  id: number;
  book_path_hash: string;
  pushed_at: string;
  backup_path: string;
  transaction_count: number;
}

export interface NewGnucashPush {
  book_path_hash: string;
  backup_path: string;
  transaction_count: number;
}

export interface GnucashPushLink {
  transaction_id: number;
  push_id: number;
  txn_guid: string;
  content_hash: string;
}

export interface NewGnucashPushLink {
  transaction_id: number;
  txn_guid: string;
  content_hash: string;
}

export interface GnucashPushesRepo {
  /**
   * In one transaction: insert the push, its push links and, per link, the
   * `gnucash_import_links` row (txn_guid -> transaction_id). Never changes
   * `transactions.source` or `external_ref`. Returns the push id.
   */
  recordPush(push: NewGnucashPush, links: NewGnucashPushLink[]): Promise<number>;
  /** Ids of every transaction that has a push link. */
  pushedIds(): Promise<number[]>;
  /** Push links for the given transaction ids. */
  linksFor(ids: number[]): Promise<GnucashPushLink[]>;
  /** Every push, newest first. */
  listPushes(): Promise<GnucashPush[]>;
}

export function createGnucashPushesRepo(db: Database): GnucashPushesRepo {
  return {
    async recordPush(push, links) {
      return db.transaction(async (tx) => {
        const res = await tx.execute(
          "INSERT INTO gnucash_pushes (book_path_hash, backup_path, transaction_count) VALUES (?, ?, ?)",
          [push.book_path_hash, push.backup_path, push.transaction_count],
        );
        const pushId = res.lastInsertId;
        const statements: BatchStatement[] = [];
        for (const link of links) {
          statements.push({
            sql: "INSERT INTO gnucash_push_links (transaction_id, push_id, txn_guid, content_hash) VALUES (?, ?, ?, ?)",
            params: [link.transaction_id, pushId, link.txn_guid, link.content_hash],
          });
          statements.push({
            sql: "INSERT OR IGNORE INTO gnucash_import_links (txn_guid, transaction_id) VALUES (?, ?)",
            params: [link.txn_guid, link.transaction_id],
          });
        }
        if (statements.length > 0) await tx.batch(statements);
        return pushId;
      });
    },
    async pushedIds() {
      const rows = await db.select<{ transaction_id: number }>(
        "SELECT transaction_id FROM gnucash_push_links ORDER BY transaction_id",
      );
      return rows.map((r) => r.transaction_id);
    },
    async linksFor(ids) {
      if (ids.length === 0) return [];
      const marks = ids.map(() => "?").join(", ");
      return db.select<GnucashPushLink>(
        `SELECT transaction_id, push_id, txn_guid, content_hash FROM gnucash_push_links WHERE transaction_id IN (${marks}) ORDER BY transaction_id`,
        ids,
      );
    },
    async listPushes() {
      return db.select<GnucashPush>(
        "SELECT id, book_path_hash, pushed_at, backup_path, transaction_count FROM gnucash_pushes ORDER BY id DESC",
      );
    },
  };
}
