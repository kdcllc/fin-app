/**
 * The record of every data-broker letter (`privacy_letters`, migration 0039). The body is never
 * stored. One row per member, broker and kind: a resend of a failed or queued letter updates
 * that row.
 */
import type { Database } from "../db";
import { ValidationError } from "../errors";
import type { LegalBasis } from "../data-broker-types";

export type PrivacyLetterState = "queued" | "sent" | "failed";

export interface PrivacyLetter {
  id: number;
  member_id: number;
  broker_id: string;
  kind: "direct";
  recipient: string;
  subject: string;
  legal_basis: LegalBasis;
  law_state: string | null;
  state: PrivacyLetterState;
  error_code: string | null;
  queued_at: string;
  sent_at: string | null;
  due_at: string | null;
  message_id: string | null;
}

export interface PrivacyLetterInput {
  member_id: number;
  broker_id: string;
  recipient: string;
  subject: string;
  legal_basis: LegalBasis;
  law_state: string | null;
  state: PrivacyLetterState;
  error_code?: string | null;
  sent_at?: string | null;
  due_at?: string | null;
  message_id?: string | null;
}

export interface PrivacyLettersRepo {
  list(): Promise<PrivacyLetter[]>;
  /** Record a letter as queued, sent or failed; updates the member and broker's existing row. */
  record(input: PrivacyLetterInput): Promise<PrivacyLetter>;
  /** Letters sent on a local day ("YYYY-MM-DD"). */
  sentCountOn(day: string): Promise<number>;
}

const COLUMNS =
  "id, member_id, broker_id, kind, recipient, subject, legal_basis, law_state, state, error_code, queued_at, sent_at, due_at, message_id";

const STATES: readonly string[] = ["queued", "sent", "failed"];
const BASES: readonly string[] = ["ccpa", "state_privacy_law", "voluntary"];

export function createPrivacyLettersRepo(db: Database): PrivacyLettersRepo {
  return {
    list() {
      return db.select<PrivacyLetter>(`SELECT ${COLUMNS} FROM privacy_letters ORDER BY id`);
    },

    async record(i) {
      if (!STATES.includes(i.state)) throw new ValidationError("state: not an allowed value");
      if (!BASES.includes(i.legal_basis)) {
        throw new ValidationError("legal_basis: not an allowed value");
      }
      if (i.broker_id.length === 0) throw new ValidationError("broker_id: must not be empty");
      if (i.state === "sent" && !i.sent_at) {
        throw new ValidationError("sent_at: required for a sent letter");
      }
      await db.execute(
        `INSERT INTO privacy_letters
           (member_id, broker_id, kind, recipient, subject, legal_basis, law_state, state,
            error_code, sent_at, due_at, message_id)
         VALUES (?, ?, 'direct', ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(member_id, broker_id, kind) DO UPDATE SET
           recipient = excluded.recipient,
           subject = excluded.subject,
           legal_basis = excluded.legal_basis,
           law_state = excluded.law_state,
           state = excluded.state,
           error_code = excluded.error_code,
           sent_at = excluded.sent_at,
           due_at = excluded.due_at,
           message_id = excluded.message_id,
           queued_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')`,
        [
          i.member_id,
          i.broker_id,
          i.recipient,
          i.subject,
          i.legal_basis,
          i.law_state,
          i.state,
          i.error_code ?? null,
          i.sent_at ?? null,
          i.due_at ?? null,
          i.message_id ?? null,
        ],
      );
      const rows = await db.select<PrivacyLetter>(
        `SELECT ${COLUMNS} FROM privacy_letters
          WHERE member_id = ? AND broker_id = ? AND kind = 'direct'`,
        [i.member_id, i.broker_id],
      );
      return rows[0];
    },

    async sentCountOn(day) {
      const rows = await db.select<{ n: number }>(
        `SELECT COUNT(*) AS n FROM privacy_letters
          WHERE state = 'sent' AND sent_at IS NOT NULL AND date(sent_at, 'localtime') = ?`,
        [day],
      );
      return rows[0]?.n ?? 0;
    },
  };
}
