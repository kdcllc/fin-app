/** Change-set repository. All SQL for staged/committed change sets lives here. */
import type { BatchStatement, Database, SqlValue } from "../db";
import { mapSqliteError } from "../errors";
import {
  ChangeSetStateError,
  ProposalValidationError,
  type ChangeItem,
  type ChangeItemKind,
  type ChangePayload,
  type ChangeSet,
  type ChangeSetStatus,
  type NewChangeItem,
} from "../change-set-types";

export interface ChangeSetInsertInput {
  title: string;
  origin: "agent" | "user";
  conversation_id: number | null;
  items: NewChangeItem[];
  /** Absent = now (ISO 8601). */
  created_at?: string;
}

export interface ChangeSetsRepo {
  /** Set + items in ONE `db.batch`; status `staged`, item `seq` 1..n from array order. */
  insert(input: ChangeSetInsertInput): Promise<ChangeSet>;
  /** With items ordered by seq and JSON parsed; null when missing. */
  get(id: number): Promise<ChangeSet | null>;
  /** Newest first; all statuses by default; `limit` defaults to 50. */
  list(options?: { status?: ChangeSetStatus; limit?: number }): Promise<ChangeSet[]>;
  /** Staged sets only. */
  setDecisions(
    id: number,
    decisions: { item_id: number; decision: "accepted" | "rejected" }[],
  ): Promise<void>;
  /** staged -> committed; marks the given items applied. */
  markCommitted(id: number, appliedItemIds: number[], at: string): Promise<void>;
  /** Replace an item's `after` payload; the item's set must be staged. Single UPDATE. */
  setItemAfter(itemId: number, after: ChangePayload): Promise<void>;
  /** committed -> undone. */
  markUndone(id: number, at: string): Promise<void>;
  /** staged -> rejected. */
  markRejected(id: number, at: string): Promise<void>;
  /**
   * Remove sets and their items in ONE `db.batch` (any status; the ledger is untouched, so a
   * deleted committed set can no longer be undone). Returns how many sets existed.
   */
  delete(ids: number[]): Promise<number>;
}

interface SetRow {
  id: number;
  conversation_id: number | null;
  title: string;
  origin: "agent" | "user";
  status: ChangeSetStatus;
  created_at: string;
  committed_at: string | null;
  undone_at: string | null;
}

interface ItemRow {
  id: number;
  change_set_id: number;
  seq: number;
  kind: ChangeItemKind;
  transaction_id: number | null;
  split_index: number | null;
  account_id: number | null;
  before_json: string;
  after_json: string;
  decision: "pending" | "accepted" | "rejected";
  applied: number;
  note: string | null;
}

const SET_COLUMNS =
  "id, conversation_id, title, origin, status, created_at, committed_at, undone_at";
const ITEM_COLUMNS =
  "id, change_set_id, seq, kind, transaction_id, split_index, account_id, before_json, after_json, decision, applied, note";
const DEFAULT_LIST_LIMIT = 50;
const CHUNK = 500;

function toItem(row: ItemRow): ChangeItem {
  return {
    id: row.id,
    change_set_id: row.change_set_id,
    seq: row.seq,
    kind: row.kind,
    transaction_id: row.transaction_id,
    split_index: row.split_index,
    account_id: row.account_id,
    before: JSON.parse(row.before_json) as ChangePayload,
    after: JSON.parse(row.after_json) as ChangePayload,
    decision: row.decision,
    applied: row.applied === 1,
    note: row.note,
  };
}

function marks(count: number): string {
  return new Array<string>(count).fill("?").join(", ");
}

export function createChangeSetsRepo(db: Database): ChangeSetsRepo {
  async function loadItems(ids: number[]): Promise<Map<number, ChangeItem[]>> {
    const out = new Map<number, ChangeItem[]>();
    for (let i = 0; i < ids.length; i += CHUNK) {
      const chunk = ids.slice(i, i + CHUNK);
      const rows = await db.select<ItemRow>(
        `SELECT ${ITEM_COLUMNS} FROM change_set_items
         WHERE change_set_id IN (${marks(chunk.length)}) ORDER BY change_set_id, seq`,
        chunk,
      );
      for (const row of rows) {
        const list = out.get(row.change_set_id) ?? [];
        list.push(toItem(row));
        out.set(row.change_set_id, list);
      }
    }
    return out;
  }

  async function hydrate(rows: SetRow[]): Promise<ChangeSet[]> {
    const items = await loadItems(rows.map((r) => r.id));
    return rows.map((row) => ({ ...row, items: items.get(row.id) ?? [] }));
  }

  async function statusOf(id: number): Promise<ChangeSetStatus> {
    const rows = await db.select<{ status: ChangeSetStatus }>(
      "SELECT status FROM change_sets WHERE id = ?",
      [id],
    );
    if (rows.length === 0) throw new ChangeSetStateError(`Change set ${id} does not exist.`);
    return rows[0].status;
  }

  async function requireStatus(id: number, expected: ChangeSetStatus, target: string) {
    const status = await statusOf(id);
    if (status !== expected) {
      throw new ChangeSetStateError(`Change set ${id} is ${status}; cannot move it to ${target}.`);
    }
  }

  const repo: ChangeSetsRepo = {
    async insert(input) {
      const createdAt = input.created_at ?? new Date().toISOString();
      const stmts: BatchStatement[] = [
        {
          sql: `INSERT INTO change_sets (conversation_id, title, origin, status, created_at)
                VALUES (?, ?, ?, 'staged', ?)`,
          params: [input.conversation_id, input.title, input.origin, createdAt],
        },
      ];
      input.items.forEach((item, index) => {
        stmts.push({
          sql: `INSERT INTO change_set_items
                  (change_set_id, seq, kind, transaction_id, split_index, account_id,
                   before_json, after_json, note)
                VALUES ((SELECT MAX(id) FROM change_sets), ?, ?, ?, ?, ?, ?, ?, ?)`,
          params: [
            index + 1,
            item.kind,
            item.transaction_id,
            item.split_index,
            item.account_id,
            JSON.stringify(item.before),
            JSON.stringify(item.after),
            item.note ?? null,
          ],
        });
      });
      let results;
      try {
        results = await db.batch(stmts);
      } catch (error) {
        throw mapSqliteError(error);
      }
      const created = await repo.get(results[0].lastInsertId);
      if (created === null) throw new ChangeSetStateError("Change set was not created.");
      return created;
    },

    async get(id) {
      const rows = await db.select<SetRow>(`SELECT ${SET_COLUMNS} FROM change_sets WHERE id = ?`, [
        id,
      ]);
      if (rows.length === 0) return null;
      return (await hydrate(rows))[0];
    },

    async list(options = {}) {
      const where = options.status === undefined ? "" : "WHERE status = ?";
      const params: SqlValue[] = options.status === undefined ? [] : [options.status];
      const rows = await db.select<SetRow>(
        `SELECT ${SET_COLUMNS} FROM change_sets ${where} ORDER BY id DESC LIMIT ?`,
        [...params, options.limit ?? DEFAULT_LIST_LIMIT],
      );
      return hydrate(rows);
    },

    async setDecisions(id, decisions) {
      await requireStatus(id, "staged", "reviewed");
      const known = new Set(
        (
          await db.select<{ id: number }>(
            "SELECT id FROM change_set_items WHERE change_set_id = ?",
            [id],
          )
        ).map((r) => r.id),
      );
      for (const d of decisions) {
        if (!known.has(d.item_id)) {
          throw new ProposalValidationError(`Item ${d.item_id} is not part of change set ${id}.`);
        }
      }
      if (decisions.length === 0) return;
      try {
        await db.batch(
          decisions.map((d) => ({
            sql: "UPDATE change_set_items SET decision = ? WHERE id = ? AND change_set_id = ?",
            params: [d.decision, d.item_id, id],
          })),
        );
      } catch (error) {
        throw mapSqliteError(error);
      }
    },

    async markCommitted(id, appliedItemIds, at) {
      await requireStatus(id, "staged", "committed");
      const stmts: BatchStatement[] = [
        {
          sql: "UPDATE change_sets SET status = 'committed', committed_at = ? WHERE id = ? AND status = 'staged'",
          params: [at, id],
        },
      ];
      for (let i = 0; i < appliedItemIds.length; i += CHUNK) {
        const chunk = appliedItemIds.slice(i, i + CHUNK);
        stmts.push({
          sql: `UPDATE change_set_items SET applied = 1
                WHERE change_set_id = ? AND id IN (${marks(chunk.length)})`,
          params: [id, ...chunk],
        });
      }
      try {
        await db.batch(stmts);
      } catch (error) {
        throw mapSqliteError(error);
      }
    },

    async setItemAfter(itemId, after) {
      const rows = await db.select<{ status: ChangeSetStatus }>(
        `SELECT s.status AS status FROM change_set_items i
         JOIN change_sets s ON s.id = i.change_set_id WHERE i.id = ?`,
        [itemId],
      );
      if (rows.length === 0) throw new ProposalValidationError(`Item ${itemId} does not exist.`);
      if (rows[0].status !== "staged") {
        throw new ChangeSetStateError(
          `Change set of item ${itemId} is ${rows[0].status}; its items can only change while staged.`,
        );
      }
      await db.execute("UPDATE change_set_items SET after_json = ? WHERE id = ?", [
        JSON.stringify(after),
        itemId,
      ]);
    },

    async markUndone(id, at) {
      await requireStatus(id, "committed", "undone");
      await db.execute(
        "UPDATE change_sets SET status = 'undone', undone_at = ? WHERE id = ? AND status = 'committed'",
        [at, id],
      );
    },

    async markRejected(id, at) {
      void at;
      await requireStatus(id, "staged", "rejected");
      await db.execute(
        "UPDATE change_sets SET status = 'rejected' WHERE id = ? AND status = 'staged'",
        [id],
      );
    },

    async delete(ids) {
      const unique = [...new Set(ids)].filter((id) => Number.isSafeInteger(id) && id > 0);
      if (unique.length === 0) return 0;
      const marks = unique.map(() => "?").join(", ");
      const existing = await db.select<{ id: number }>(
        `SELECT id FROM change_sets WHERE id IN (${marks})`,
        unique,
      );
      if (existing.length === 0) return 0;
      try {
        await db.batch([
          { sql: `DELETE FROM change_set_items WHERE change_set_id IN (${marks})`, params: unique },
          { sql: `DELETE FROM change_sets WHERE id IN (${marks})`, params: unique },
        ]);
      } catch (error) {
        throw mapSqliteError(error);
      }
      return existing.length;
    },
  };
  return repo;
}
