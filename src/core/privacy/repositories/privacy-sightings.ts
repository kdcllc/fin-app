/**
 * Listings of household members seen on broker sites (`privacy_sightings`, migration 0041) and
 * the log of search passes (`privacy_searches`). A sighting is a URL and a label, never page
 * text. Rows are keyed by member, broker and URL. A listing marked "Not this person" moves to
 * `privacy_sighting_dismissals` (migration 0043), and later passes skip its URL for that member.
 */
import type { Database } from "../../db";
import { ValidationError } from "../../errors";

export type SightingLabel = "possible" | "likely" | "confirmed";
export type SightingStatus = "seen" | "gone" | "back";

export const SIGHTING_LABELS: readonly SightingLabel[] = ["possible", "likely", "confirmed"];
export const SIGHTING_STATUSES: readonly SightingStatus[] = ["seen", "gone", "back"];

export interface PrivacySighting {
  id: number;
  member_id: number;
  broker_id: string;
  url: string;
  label: SightingLabel;
  status: SightingStatus;
  first_seen_at: string;
  last_seen_at: string;
  misses: number;
}

/** A listing marked "Not this person", kept as it was so it can be restored. */
export interface DismissedSighting {
  member_id: number;
  url: string;
  broker_id: string;
  label: SightingLabel;
  status: SightingStatus;
  first_seen_at: string;
  last_seen_at: string;
  dismissed_at: string;
}

export interface PrivacySightingInput {
  member_id: number;
  broker_id: string;
  url: string;
  label: SightingLabel;
  status: SightingStatus;
}

export interface PrivacySearch {
  id: number;
  member_id: number;
  searched_at: string;
  hits: number;
  error_code: string | null;
}

export interface PrivacySightingsRepo {
  /** One member's sightings, oldest first. */
  listFor(memberId: number): Promise<PrivacySighting[]>;
  list(): Promise<PrivacySighting[]>;
  /**
   * Insert, or update the row of the same member, broker and URL: last seen = `at`, misses = 0,
   * status as given, label raised (never lowered).
   */
  upsertSeen(row: PrivacySightingInput, at: string): Promise<void>;
  /**
   * Count one more pass (at `at`, an ISO timestamp, validated; the table keeps no miss time)
   * that did not find the listing; returns the new count.
   */
  markMissed(id: number, at: string): Promise<number>;
  setStatus(id: number, status: SightingStatus): Promise<void>;
  /** Log one person's search: how many listings it kept, or the error code. */
  recordSearch(memberId: number, at: string, hits: number, errorCode: string | null): Promise<void>;
  /** The newest search of each member. */
  lastSearches(): Promise<PrivacySearch[]>;
  /**
   * "Not this person": move the listing to the marked list (a wrong match) in one batch, so later
   * passes skip its URL for the member. Returns the marked listing, or null when it is gone.
   */
  dismiss(id: number, at: string): Promise<DismissedSighting | null>;
  /** Restore a marked listing for the member and URL, as it was; later passes find it again. */
  restore(memberId: number, url: string): Promise<void>;
  /** Marked listings, newest first. */
  listDismissed(): Promise<DismissedSighting[]>;
  /** URLs of the member's marked listings. */
  dismissedUrls(memberId: number): Promise<Set<string>>;
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

const COLUMNS = "id, member_id, broker_id, url, label, status, first_seen_at, last_seen_at, misses";

export function createPrivacySightingsRepo(db: Database): PrivacySightingsRepo {
  return {
    listFor: (memberId) =>
      db.select<PrivacySighting>(
        `SELECT ${COLUMNS} FROM privacy_sightings WHERE member_id = ? ORDER BY id`,
        [memberId],
      ),

    list: () => db.select<PrivacySighting>(`SELECT ${COLUMNS} FROM privacy_sightings ORDER BY id`),

    async upsertSeen(row, at) {
      if (!SIGHTING_LABELS.includes(row.label)) throw new ValidationError("label: not allowed");
      if (!SIGHTING_STATUSES.includes(row.status)) throw new ValidationError("status: not allowed");
      if (row.url.length < 1 || row.url.length > 2048) {
        throw new ValidationError("url: must be 1 to 2048 characters");
      }
      await db.execute(
        `INSERT INTO privacy_sightings
           (member_id, broker_id, url, label, status, first_seen_at, last_seen_at, misses)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0)
         ON CONFLICT(member_id, broker_id, url) DO UPDATE SET
           label = CASE
             WHEN (CASE excluded.label WHEN 'confirmed' THEN 2 WHEN 'likely' THEN 1 ELSE 0 END) >
                  (CASE privacy_sightings.label WHEN 'confirmed' THEN 2 WHEN 'likely' THEN 1 ELSE 0 END)
             THEN excluded.label ELSE privacy_sightings.label END,
           status = excluded.status,
           last_seen_at = excluded.last_seen_at,
           misses = 0`,
        [row.member_id, row.broker_id, row.url, row.label, row.status, at, at],
      );
    },

    async markMissed(id, at) {
      if (!ISO_TIME.test(at) || Number.isNaN(Date.parse(at))) {
        throw new ValidationError("at: must be an ISO timestamp");
      }
      await db.execute("UPDATE privacy_sightings SET misses = misses + 1 WHERE id = ?", [id]);
      const rows = await db.select<{ misses: number }>(
        "SELECT misses FROM privacy_sightings WHERE id = ?",
        [id],
      );
      return rows[0]?.misses ?? 0;
    },

    async setStatus(id, status) {
      if (!SIGHTING_STATUSES.includes(status)) throw new ValidationError("status: not allowed");
      await db.execute("UPDATE privacy_sightings SET status = ? WHERE id = ?", [status, id]);
    },

    async recordSearch(memberId, at, hits, errorCode) {
      if (!Number.isInteger(hits) || hits < 0) {
        throw new ValidationError("hits: must be a whole number, zero or more");
      }
      await db.execute(
        "INSERT INTO privacy_searches (member_id, searched_at, hits, error_code) VALUES (?, ?, ?, ?)",
        [memberId, at, hits, errorCode],
      );
    },

    async dismiss(id, at) {
      const rows = await db.select<PrivacySighting>(
        `SELECT ${COLUMNS} FROM privacy_sightings WHERE id = ?`,
        [id],
      );
      const row = rows[0];
      if (row === undefined) return null;
      await db.batch([
        {
          sql: `INSERT OR REPLACE INTO privacy_sighting_dismissals
                  (member_id, url, broker_id, label, status, first_seen_at, last_seen_at, dismissed_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          params: [
            row.member_id,
            row.url,
            row.broker_id,
            row.label,
            row.status,
            row.first_seen_at,
            row.last_seen_at,
            at,
          ],
        },
        { sql: "DELETE FROM privacy_sightings WHERE id = ?", params: [id] },
      ]);
      return {
        member_id: row.member_id,
        url: row.url,
        broker_id: row.broker_id,
        label: row.label,
        status: row.status,
        first_seen_at: row.first_seen_at,
        last_seen_at: row.last_seen_at,
        dismissed_at: at,
      };
    },

    async restore(memberId, url) {
      await db.batch([
        {
          sql: `INSERT OR IGNORE INTO privacy_sightings
                  (member_id, broker_id, url, label, status, first_seen_at, last_seen_at, misses)
                SELECT member_id, broker_id, url, label, status, first_seen_at, last_seen_at, 0
                  FROM privacy_sighting_dismissals WHERE member_id = ? AND url = ?`,
          params: [memberId, url],
        },
        {
          sql: "DELETE FROM privacy_sighting_dismissals WHERE member_id = ? AND url = ?",
          params: [memberId, url],
        },
      ]);
    },

    listDismissed: () =>
      db.select<DismissedSighting>(
        `SELECT member_id, url, broker_id, label, status, first_seen_at, last_seen_at, dismissed_at
           FROM privacy_sighting_dismissals ORDER BY dismissed_at DESC, url`,
      ),

    async dismissedUrls(memberId) {
      const rows = await db.select<{ url: string }>(
        "SELECT url FROM privacy_sighting_dismissals WHERE member_id = ?",
        [memberId],
      );
      return new Set(rows.map((r) => r.url));
    },

    lastSearches: () =>
      db.select<PrivacySearch>(
        `SELECT s.id, s.member_id, s.searched_at, s.hits, s.error_code
           FROM privacy_searches s
          WHERE s.id = (SELECT x.id FROM privacy_searches x WHERE x.member_id = s.member_id
                         ORDER BY x.searched_at DESC, x.id DESC LIMIT 1)
          ORDER BY s.member_id`,
      ),
  };
}
