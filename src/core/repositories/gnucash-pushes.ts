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
  /** SHA-256 of the linked book's path: a transaction has one link per book. */
  book_path_hash: string;
  txn_guid: string;
  content_hash: string;
}

export interface NewGnucashPushLink {
  transaction_id: number;
  txn_guid: string;
  content_hash: string;
}

/** One split of a transaction as the push planner reads it. */
export interface PushSourceSplit {
  account_id: number;
  amount_cents: number;
  memo: string | null;
  quantity: number | null;
}

/** A fin-app transaction as the push planner reads it (read-only projection). */
export interface PushSourceTransaction {
  id: number;
  /** ISO date `YYYY-MM-DD`. */
  date: string;
  payee_name: string | null;
  memo: string | null;
  check_number: string | null;
  source: string;
  /**
   * True when the transaction came from a GnuCash import: `source = 'gnucash'` or a
   * `gnucash_import_links` row that is not a push link.
   */
  imported: boolean;
  splits: PushSourceSplit[];
}

/** A link adopted from another book hash (moved or renamed book): same txn_guid, new hash. */
export interface AdoptedLink {
  transaction_id: number;
  txn_guid: string;
  content_hash: string;
  /** The push that made the original link; its backup path is copied to the new push row. */
  from_push_id: number;
}

export interface GnucashPushesRepo {
  /** Transactions dated on or after `date`, by date then id, with their splits (by split id). */
  listSince(date: string): Promise<PushSourceTransaction[]>;
  /** The given transactions (unknown ids are omitted), by date then id. */
  listByIds(ids: number[]): Promise<PushSourceTransaction[]>;
  /**
   * Newest date of a transaction that came from the GnuCash import (`source = 'gnucash'` or an
   * import link without a push link), or `null`.
   */
  newestImportedDate(): Promise<string | null>;
  /**
   * In one transaction: insert the push, its push links and, per link, the
   * `gnucash_import_links` row (txn_guid -> transaction_id). Never changes
   * `transactions.source` or `external_ref`. Returns the push id.
   */
  recordPush(push: NewGnucashPush, links: NewGnucashPushLink[]): Promise<number>;
  /**
   * Newest date of a transaction that has a push link under `bookPathHash`, or `null` when
   * nothing was pushed to that book.
   */
  newestPushedDate(bookPathHash: string): Promise<string | null>;
  /** Ids of every transaction that has a push link, in any book. */
  pushedIds(): Promise<number[]>;
  /** Push links under `bookPathHash` for the given transaction ids (chunked, any list size). */
  linksFor(ids: number[], bookPathHash: string): Promise<GnucashPushLink[]>;
  /** Push links for the given transaction ids under every book hash except `bookPathHash`. */
  linksInOtherBooks(ids: number[], bookPathHash: string): Promise<GnucashPushLink[]>;
  /**
   * Record links for a moved or renamed book under its new hash, in one transaction: one
   * `gnucash_pushes` row per original push (transaction_count = adopted links, backup path
   * copied), then a link per transaction. The old book's links stay. No import links are added.
   */
  adoptLinks(bookPathHash: string, links: AdoptedLink[]): Promise<void>;
  /** Every push, newest first. */
  listPushes(): Promise<GnucashPush[]>;
}

interface SourceRow {
  id: number;
  date: string;
  payee_name: string | null;
  memo: string | null;
  check_number: string | null;
  source: string;
  imported: number;
}

interface SourceSplitRow extends PushSourceSplit {
  transaction_id: number;
}

const IMPORTED_SQL = `((t.source = 'gnucash' OR EXISTS (SELECT 1 FROM gnucash_import_links l WHERE l.transaction_id = t.id))
  AND NOT EXISTS (SELECT 1 FROM gnucash_push_links pl WHERE pl.transaction_id = t.id))`;

const SOURCE_SELECT = `SELECT t.id, t.date, p.name AS payee_name, t.memo, t.check_number, t.source,
  ${IMPORTED_SQL} AS imported
  FROM transactions t LEFT JOIN payees p ON p.id = t.payee_id`;

async function attachSplits(db: Database, rows: SourceRow[]): Promise<PushSourceTransaction[]> {
  const byId = new Map<number, PushSourceSplit[]>();
  for (let offset = 0; offset < rows.length; offset += 500) {
    const chunk = rows.slice(offset, offset + 500);
    const marks = chunk.map(() => "?").join(", ");
    const splits = await db.select<SourceSplitRow>(
      `SELECT transaction_id, account_id, amount_cents, memo, quantity FROM splits
       WHERE transaction_id IN (${marks}) ORDER BY id`,
      chunk.map((r) => r.id),
    );
    for (const s of splits) {
      const list = byId.get(s.transaction_id) ?? [];
      list.push({
        account_id: s.account_id,
        amount_cents: s.amount_cents,
        memo: s.memo,
        quantity: s.quantity ?? null,
      });
      byId.set(s.transaction_id, list);
    }
  }
  return rows.map((r) => ({
    id: r.id,
    date: r.date,
    payee_name: r.payee_name,
    memo: r.memo,
    check_number: r.check_number,
    source: r.source,
    imported: r.imported === 1,
    splits: byId.get(r.id) ?? [],
  }));
}

const LINK_COLUMNS = "transaction_id, push_id, book_path_hash, txn_guid, content_hash";

async function selectLinks(
  db: Database,
  ids: number[],
  op: "=" | "<>",
  bookPathHash: string,
): Promise<GnucashPushLink[]> {
  const unique = [...new Set(ids)];
  const out: GnucashPushLink[] = [];
  for (let offset = 0; offset < unique.length; offset += 500) {
    const chunk = unique.slice(offset, offset + 500);
    const marks = chunk.map(() => "?").join(", ");
    out.push(
      ...(await db.select<GnucashPushLink>(
        `SELECT ${LINK_COLUMNS} FROM gnucash_push_links
         WHERE book_path_hash ${op} ? AND transaction_id IN (${marks}) ORDER BY transaction_id`,
        [bookPathHash, ...chunk],
      )),
    );
  }
  return out.sort((a, b) => a.transaction_id - b.transaction_id);
}

export function createGnucashPushesRepo(db: Database): GnucashPushesRepo {
  return {
    async listSince(date) {
      const rows = await db.select<SourceRow>(
        `${SOURCE_SELECT} WHERE t.date >= ? ORDER BY t.date, t.id`,
        [date],
      );
      return attachSplits(db, rows);
    },
    async listByIds(ids) {
      const unique = [...new Set(ids)];
      const out: PushSourceTransaction[] = [];
      for (let offset = 0; offset < unique.length; offset += 500) {
        const chunk = unique.slice(offset, offset + 500);
        const marks = chunk.map(() => "?").join(", ");
        const rows = await db.select<SourceRow>(`${SOURCE_SELECT} WHERE t.id IN (${marks})`, chunk);
        out.push(...(await attachSplits(db, rows)));
      }
      return out.sort((a, b) => (a.date === b.date ? a.id - b.id : a.date < b.date ? -1 : 1));
    },
    async newestImportedDate() {
      const rows = await db.select<{ d: string | null }>(
        `SELECT MAX(t.date) AS d FROM transactions t WHERE ${IMPORTED_SQL}`,
      );
      return rows[0]?.d ?? null;
    },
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
            sql: "INSERT INTO gnucash_push_links (transaction_id, push_id, book_path_hash, txn_guid, content_hash) VALUES (?, ?, ?, ?, ?)",
            params: [
              link.transaction_id,
              pushId,
              push.book_path_hash,
              link.txn_guid,
              link.content_hash,
            ],
          });
          statements.push({
            sql: "INSERT INTO gnucash_import_links (txn_guid, transaction_id) VALUES (?, ?)",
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
    async newestPushedDate(bookPathHash) {
      const rows = await db.select<{ d: string | null }>(
        `SELECT MAX(t.date) AS d FROM transactions t
         JOIN gnucash_push_links pl ON pl.transaction_id = t.id WHERE pl.book_path_hash = ?`,
        [bookPathHash],
      );
      return rows[0]?.d ?? null;
    },
    async linksFor(ids, bookPathHash) {
      return selectLinks(db, ids, "=", bookPathHash);
    },
    async linksInOtherBooks(ids, bookPathHash) {
      return selectLinks(db, ids, "<>", bookPathHash);
    },
    async adoptLinks(bookPathHash, links) {
      if (links.length === 0) return;
      await db.transaction(async (tx) => {
        const byPush = new Map<number, AdoptedLink[]>();
        for (const link of links) {
          const list = byPush.get(link.from_push_id) ?? [];
          list.push(link);
          byPush.set(link.from_push_id, list);
        }
        for (const [fromPushId, group] of byPush) {
          const origin = await tx.select<{ backup_path: string }>(
            "SELECT backup_path FROM gnucash_pushes WHERE id = ?",
            [fromPushId],
          );
          const res = await tx.execute(
            "INSERT INTO gnucash_pushes (book_path_hash, backup_path, transaction_count) VALUES (?, ?, ?)",
            [bookPathHash, origin[0]?.backup_path ?? "", group.length],
          );
          await tx.batch(
            group.map((link) => ({
              sql: "INSERT INTO gnucash_push_links (transaction_id, push_id, book_path_hash, txn_guid, content_hash) VALUES (?, ?, ?, ?, ?)",
              params: [
                link.transaction_id,
                res.lastInsertId,
                bookPathHash,
                link.txn_guid,
                link.content_hash,
              ],
            })),
          );
        }
      });
    },
    async listPushes() {
      return db.select<GnucashPush>(
        "SELECT id, book_path_hash, pushed_at, backup_path, transaction_count FROM gnucash_pushes ORDER BY id DESC",
      );
    },
  };
}
