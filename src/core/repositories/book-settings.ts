/**
 * Settings that travel with the book (`book_settings`, migration 0032): one row per key, JSON
 * values, no money. This repo only stores and returns raw values; the app validates each key
 * (see `src/book-settings.ts`). An unreadable value is skipped so a damaged row never throws.
 */
import type { BatchStatement, Database } from "../db";

export interface BookSettingsRepo {
  /** Every stored key with its decoded value; rows whose JSON is invalid are left out. */
  getAll(): Promise<Record<string, unknown>>;
  /** The decoded value of one key, or `undefined` when missing or unreadable. */
  get(key: string): Promise<unknown>;
  /** Insert or replace one key. */
  set(key: string, value: unknown): Promise<void>;
  /** Insert or replace several keys in one batch. */
  setMany(entries: Record<string, unknown>): Promise<void>;
}

const UPSERT = `INSERT INTO book_settings (key, value, updated_at)
  VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%SZ','now'))
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`;

function decode(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

export function createBookSettingsRepo(db: Database): BookSettingsRepo {
  return {
    async getAll() {
      const rows = await db.select<{ key: string; value: string }>(
        "SELECT key, value FROM book_settings",
      );
      const out: Record<string, unknown> = {};
      for (const row of rows) {
        const d = decode(row.value);
        if (d.ok) out[row.key] = d.value;
      }
      return out;
    },

    async get(key) {
      const rows = await db.select<{ value: string }>(
        "SELECT value FROM book_settings WHERE key = ?",
        [key],
      );
      if (rows.length === 0) return undefined;
      const d = decode(rows[0].value);
      return d.ok ? d.value : undefined;
    },

    async set(key, value) {
      await db.execute(UPSERT, [key, JSON.stringify(value)]);
    },

    async setMany(entries) {
      const statements: BatchStatement[] = Object.entries(entries).map(([key, value]) => ({
        sql: UPSERT,
        params: [key, JSON.stringify(value)],
      }));
      if (statements.length > 0) await db.batch(statements);
    },
  };
}
