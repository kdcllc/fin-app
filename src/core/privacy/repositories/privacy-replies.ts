/**
 * Replies read from the module mailbox (`privacy_replies`, migration 0040). Each mail is stored
 * once, keyed by its message id; only a short visible-text excerpt is kept, never a full body.
 */
import type { Database } from "../../db";
import { ValidationError } from "../../errors";

export type PrivacyReplyCategory =
  | "done"
  | "needs_info"
  | "confirm_link"
  | "refused"
  | "no_record"
  | "acknowledged"
  | "auto_reply"
  | "needs_review";

export type PrivacyReplyDecidedBy = "rules" | "model" | "none";

export const REPLY_CATEGORIES: readonly PrivacyReplyCategory[] = [
  "done",
  "needs_info",
  "confirm_link",
  "refused",
  "no_record",
  "acknowledged",
  "auto_reply",
  "needs_review",
];

export interface PrivacyReply {
  id: number;
  message_key: string;
  letter_id: number | null;
  broker_id: string | null;
  received_at: string;
  sender: string;
  subject: string;
  category: PrivacyReplyCategory;
  decided_by: PrivacyReplyDecidedBy;
  /** True when the mail's sender was proved by the receiving server. */
  authenticated: boolean;
  link_url: string | null;
  excerpt: string;
  handled_at: string | null;
  checked_at: string;
}

export interface PrivacyReplyInput {
  message_key: string;
  letter_id: number | null;
  broker_id: string | null;
  received_at: string;
  sender: string;
  subject: string;
  category: PrivacyReplyCategory;
  decided_by: PrivacyReplyDecidedBy;
  authenticated: boolean;
  link_url: string | null;
  excerpt: string;
}

export interface PrivacyRepliesRepo {
  /** Store a reply; false (and nothing changed) when its `message_key` is already stored. */
  insertIfNew(row: PrivacyReplyInput): Promise<boolean>;
  /** Newest first. */
  list(): Promise<PrivacyReply[]>;
  forLetter(letterId: number): Promise<PrivacyReply[]>;
  markHandled(id: number, at: string): Promise<void>;
}

interface Row extends Omit<PrivacyReply, "authenticated"> {
  authenticated: number;
}

const COLUMNS =
  "id, message_key, letter_id, broker_id, received_at, sender, subject, category, decided_by, authenticated, link_url, excerpt, handled_at, checked_at";

const fromRow = (r: Row): PrivacyReply => ({ ...r, authenticated: r.authenticated === 1 });

export function createPrivacyRepliesRepo(db: Database): PrivacyRepliesRepo {
  return {
    async insertIfNew(i) {
      if (i.message_key.length === 0) throw new ValidationError("message_key: must not be empty");
      if (!REPLY_CATEGORIES.includes(i.category)) {
        throw new ValidationError("category: not an allowed value");
      }
      if (i.excerpt.length > 2000) throw new ValidationError("excerpt: at most 2000 characters");
      const r = await db.execute(
        `INSERT INTO privacy_replies
           (message_key, letter_id, broker_id, received_at, sender, subject, category,
            decided_by, authenticated, link_url, excerpt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(message_key) DO NOTHING`,
        [
          i.message_key,
          i.letter_id,
          i.broker_id,
          i.received_at,
          i.sender,
          i.subject,
          i.category,
          i.decided_by,
          i.authenticated ? 1 : 0,
          i.link_url,
          i.excerpt,
        ],
      );
      return r.rowsAffected === 1;
    },

    async list() {
      const rows = await db.select<Row>(
        `SELECT ${COLUMNS} FROM privacy_replies ORDER BY received_at DESC, id DESC`,
      );
      return rows.map(fromRow);
    },

    async forLetter(letterId) {
      const rows = await db.select<Row>(
        `SELECT ${COLUMNS} FROM privacy_replies WHERE letter_id = ?
          ORDER BY received_at DESC, id DESC`,
        [letterId],
      );
      return rows.map(fromRow);
    },

    async markHandled(id, at) {
      await db.execute("UPDATE privacy_replies SET handled_at = ? WHERE id = ?", [at, id]);
    },
  };
}
