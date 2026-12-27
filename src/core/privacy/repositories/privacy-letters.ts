/**
 * The record of every data-broker letter (`privacy_letters`, migration 0039). The body is never
 * stored. One row per member, broker and kind: a resend of a failed or queued letter updates
 * that row.
 */
import type { Database } from "../../db";
import { ValidationError } from "../../errors";
import type { LegalBasis } from "../data-broker-types";

export type PrivacyLetterKind = "direct" | "reminder";
export type PrivacyLetterState = "queued" | "sent" | "failed";

export interface PrivacyLetter {
  id: number;
  member_id: number;
  broker_id: string;
  kind: PrivacyLetterKind;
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
  /** When the request was closed (set for an imported letter whose thread ended); else null. */
  closed_at: string | null;
  /** True for a letter that came from an import: never sent by this app. */
  imported: boolean;
}

export interface PrivacyLetterInput {
  member_id: number;
  broker_id: string;
  recipient: string;
  subject: string;
  legal_basis: LegalBasis;
  law_state: string | null;
  state: PrivacyLetterState;
  /** Defaults to `direct`. */
  kind?: PrivacyLetterKind;
  error_code?: string | null;
  /** When the row was queued (ISO, UTC); SQLite's clock when absent. */
  queued_at?: string | null;
  sent_at?: string | null;
  due_at?: string | null;
  message_id?: string | null;
}

export interface PrivacyLetterImport {
  member_id: number;
  broker_id: string;
  kind: PrivacyLetterKind;
  recipient: string;
  subject: string;
  legal_basis: LegalBasis;
  law_state: string | null;
  sent_at: string;
  due_at: string | null;
  closed_at: string | null;
}

export interface PrivacyLettersRepo {
  list(): Promise<PrivacyLetter[]>;
  /** Record a letter as queued, sent or failed; updates the member and broker's existing row. */
  record(input: PrivacyLetterInput): Promise<PrivacyLetter>;
  /**
   * Letters that count toward a local day's cap ("YYYY-MM-DD"): those sent that day, and those
   * that failed with `send_unknown` (they may have gone out; their day is `queued_at`).
   */
  sentCountOn(day: string): Promise<number>;
  /**
   * Insert a letter that was sent elsewhere (an import): state `sent`, `imported` set, never an
   * upsert. False when the member, broker and kind already have a row.
   */
  recordImported(input: PrivacyLetterImport): Promise<boolean>;
  /**
   * Batch claim: insert a `queued` row only when no row exists for member, broker and kind
   * (never an upsert). False when the pair already has a row, whoever put it there.
   */
  claim(input: PrivacyLetterInput): Promise<boolean>;
  /**
   * Send-again claim: set row `id` to `queued` only while it is still in `expectedState` and not
   * `sent`. False when another sender changed it first.
   */
  claimAgain(
    id: number,
    expectedState: PrivacyLetterState,
    input: PrivacyLetterInput,
  ): Promise<boolean>;
  /**
   * Close a letter at `at` (the owner confirmed the broker finished the request): no follow-up is
   * proposed for it afterwards. Only sets `closed_at`; a letter already closed keeps its time.
   */
  close(id: number, at: string): Promise<void>;
}

const COLUMNS =
  "id, member_id, broker_id, kind, recipient, subject, legal_basis, law_state, state, error_code, queued_at, sent_at, due_at, message_id, closed_at, imported";

const KINDS: readonly string[] = ["direct", "reminder"];
const STATES: readonly string[] = ["queued", "sent", "failed"];
const BASES: readonly string[] = ["ccpa", "state_privacy_law", "voluntary"];

const NOW_SQL = "strftime('%Y-%m-%dT%H:%M:%SZ', 'now')";

function check(i: PrivacyLetterInput): void {
  if (!STATES.includes(i.state)) throw new ValidationError("state: not an allowed value");
  if (i.kind !== undefined && !KINDS.includes(i.kind)) {
    throw new ValidationError("kind: not an allowed value");
  }
  if (!BASES.includes(i.legal_basis)) {
    throw new ValidationError("legal_basis: not an allowed value");
  }
  if (i.broker_id.length === 0) throw new ValidationError("broker_id: must not be empty");
  if (i.state === "sent" && !i.sent_at) {
    throw new ValidationError("sent_at: required for a sent letter");
  }
}

interface LetterRow extends Omit<PrivacyLetter, "imported"> {
  imported: number;
}

const toLetter = (r: LetterRow): PrivacyLetter => ({ ...r, imported: r.imported === 1 });

export function createPrivacyLettersRepo(db: Database): PrivacyLettersRepo {
  return {
    async close(id, at) {
      if (!Number.isInteger(id) || id <= 0) throw new ValidationError("id: not a valid letter");
      if (at.trim() === "") throw new ValidationError("at: must not be empty");
      await db.execute(
        "UPDATE privacy_letters SET closed_at = ? WHERE id = ? AND closed_at IS NULL",
        [at, id],
      );
    },

    async list() {
      const rows = await db.select<LetterRow>(`SELECT ${COLUMNS} FROM privacy_letters ORDER BY id`);
      return rows.map(toLetter);
    },

    async recordImported(i) {
      if (!KINDS.includes(i.kind)) throw new ValidationError("kind: not an allowed value");
      if (!BASES.includes(i.legal_basis)) {
        throw new ValidationError("legal_basis: not an allowed value");
      }
      if (i.broker_id.length === 0) throw new ValidationError("broker_id: must not be empty");
      if (!i.sent_at) throw new ValidationError("sent_at: required for a sent letter");
      const r = await db.execute(
        `INSERT INTO privacy_letters
           (member_id, broker_id, kind, recipient, subject, legal_basis, law_state, state,
            sent_at, due_at, queued_at, closed_at, imported)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'sent', ?, ?, ?, ?, 1)
         ON CONFLICT(member_id, broker_id, kind) DO NOTHING`,
        [
          i.member_id,
          i.broker_id,
          i.kind,
          i.recipient,
          i.subject,
          i.legal_basis,
          i.law_state,
          i.sent_at,
          i.due_at,
          i.sent_at,
          i.closed_at,
        ],
      );
      return r.rowsAffected === 1;
    },

    async record(i) {
      check(i);
      const kind = i.kind ?? "direct";
      await db.execute(
        `INSERT INTO privacy_letters
           (member_id, broker_id, kind, recipient, subject, legal_basis, law_state, state,
            error_code, sent_at, due_at, message_id, queued_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, ${NOW_SQL}))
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
           queued_at = excluded.queued_at`,
        [
          i.member_id,
          i.broker_id,
          kind,
          i.recipient,
          i.subject,
          i.legal_basis,
          i.law_state,
          i.state,
          i.error_code ?? null,
          i.sent_at ?? null,
          i.due_at ?? null,
          i.message_id ?? null,
          i.queued_at ?? null,
        ],
      );
      const rows = await db.select<LetterRow>(
        `SELECT ${COLUMNS} FROM privacy_letters
          WHERE member_id = ? AND broker_id = ? AND kind = ?`,
        [i.member_id, i.broker_id, kind],
      );
      return toLetter(rows[0]);
    },

    async claim(i) {
      check(i);
      const r = await db.execute(
        `INSERT INTO privacy_letters
           (member_id, broker_id, kind, recipient, subject, legal_basis, law_state, state,
            error_code, queued_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', NULL, COALESCE(?, ${NOW_SQL}))
         ON CONFLICT(member_id, broker_id, kind) DO NOTHING`,
        [
          i.member_id,
          i.broker_id,
          i.kind ?? "direct",
          i.recipient,
          i.subject,
          i.legal_basis,
          i.law_state,
          i.queued_at ?? null,
        ],
      );
      return r.rowsAffected === 1;
    },

    async claimAgain(id, expectedState, i) {
      check(i);
      const r = await db.execute(
        `UPDATE privacy_letters
            SET recipient = ?, subject = ?, legal_basis = ?, law_state = ?, state = 'queued',
                error_code = NULL, sent_at = NULL, due_at = NULL, message_id = NULL,
                queued_at = COALESCE(?, ${NOW_SQL})
          WHERE id = ? AND state = ? AND state <> 'sent'`,
        [
          i.recipient,
          i.subject,
          i.legal_basis,
          i.law_state,
          i.queued_at ?? null,
          id,
          expectedState,
        ],
      );
      return r.rowsAffected === 1;
    },

    async sentCountOn(day) {
      const rows = await db.select<{ n: number }>(
        `SELECT COUNT(*) AS n FROM privacy_letters
          WHERE (state = 'sent' AND sent_at IS NOT NULL AND date(sent_at, 'localtime') = ?)
             OR (state = 'failed' AND error_code = 'send_unknown'
                 AND date(queued_at, 'localtime') = ?)`,
        [day, day],
      );
      return rows[0]?.n ?? 0;
    },
  };
}
