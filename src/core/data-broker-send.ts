/**
 * Sending data-broker letters. The mail itself goes through an injected `send` function (the
 * app passes `outlookSend`), so this file holds only the rules: one letter at a time, each row
 * recorded `queued` before the send, then `sent` or `failed` with an error code only; nothing is
 * retried by itself; `failed` and `queued` rows are never part of a normal send. Errors and logs
 * carry codes, never names, addresses or letter text.
 */
import { BROKER_CATALOG } from "./data-broker-catalog";
import { checkWording, composeDirect } from "./data-broker-letters";
import {
  bookHousehold,
  dueAtFor,
  localDay,
  nextLetters,
  type QueuedLetter,
} from "./data-broker-queue";
import type { Repositories } from "./index";
import type { PrivacyLetter } from "./repositories/privacy-letters";

/** The message handed to the mail function: the catalog recipient only, no cc, no files. */
export interface LetterMessage {
  to: string[];
  cc: string[];
  subject: string;
  body: string;
  attachments: string[];
}

export type SendLetter = (message: LetterMessage) => Promise<void>;

export interface SendReport {
  sent: number;
  failed: number;
  /** The daily cap stopped the run before every letter went. */
  stoppedAtCap: boolean;
  /** Error codes of the failures, in order. */
  codes: string[];
}

export type SendAgainResult =
  | { outcome: "sent" }
  | { outcome: "failed"; code: string }
  | { outcome: "cap" }
  | { outcome: "unavailable" };

const CODE_RE = /^[a-z][a-z_]{0,39}$/;

/** The code of a send failure; anything unexpected becomes `rejected` (never the message text). */
export function sendErrorCode(e: unknown): string {
  if (typeof e === "object" && e !== null) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && CODE_RE.test(code)) return code;
  }
  return "rejected";
}

let running = false;

/** True while a batch is sending in this app session. */
export function isSending(): boolean {
  return running;
}

const stamp = (at: Date): string => at.toISOString().replace(/\.\d{3}Z$/, "Z");

function messageOf(l: QueuedLetter): LetterMessage {
  return { to: [l.recipient], cc: [], subject: l.subject, body: l.body, attachments: [] };
}

/** Record `queued`, send, then record the outcome. Returns the failure code, or null when sent. */
async function sendOne(
  repos: Repositories,
  l: QueuedLetter,
  send: SendLetter,
  now: () => Date,
): Promise<string | null> {
  const base = {
    member_id: l.member_id,
    broker_id: l.broker_id,
    recipient: l.recipient,
    subject: l.subject,
    legal_basis: l.legal_basis,
    law_state: l.law_state,
  };
  await repos.privacyLetters.record({ ...base, state: "queued" });
  try {
    await send(messageOf(l));
  } catch (e) {
    const code = sendErrorCode(e);
    await repos.privacyLetters.record({ ...base, state: "failed", error_code: code });
    return code;
  }
  const sentAt = stamp(now());
  try {
    await repos.privacyLetters.record({
      ...base,
      state: "sent",
      sent_at: sentAt,
      due_at: dueAtFor(sentAt, l.law_state),
    });
  } catch {
    // The row stays `queued`, so it shows up for review instead of being sent again.
    throw new Error("record_failed");
  }
  return null;
}

async function roomLeft(repos: Repositories, now: Date): Promise<number> {
  const settings = await repos.privacySettings.get();
  const sentToday = await repos.privacyLetters.sentCountOn(localDay(now));
  return Math.max(0, settings.daily_cap - sentToday);
}

/**
 * Send the letters of the next preview, one at a time. Rows already recorded (sent, failed or
 * queued) are never in it. Stops at the daily cap. Throws `record_failed` when a sent letter
 * could not be recorded.
 */
export async function sendNextLetters(
  repos: Repositories,
  send: SendLetter,
  now: () => Date = () => new Date(),
): Promise<SendReport> {
  if (running) throw new Error("already_sending");
  running = true;
  try {
    const report: SendReport = { sent: 0, failed: 0, stoppedAtCap: false, codes: [] };
    const { letters } = await nextLetters(repos, now());
    for (const l of letters) {
      if ((await roomLeft(repos, now())) <= 0) {
        report.stoppedAtCap = true;
        break;
      }
      const code = await sendOne(repos, l, send, now);
      if (code === null) report.sent += 1;
      else {
        report.failed += 1;
        report.codes.push(code);
      }
    }
    return report;
  } finally {
    running = false;
  }
}

/** The letter for a member and broker, recomposed from the book and the catalog; null if none. */
async function composeFor(
  repos: Repositories,
  memberId: number,
  brokerId: string,
): Promise<QueuedLetter | null> {
  const settings = await repos.privacySettings.get();
  if (settings.residence_state === null) return null;
  const broker = BROKER_CATALOG.find((b) => b.id === brokerId);
  if (broker === undefined) return null;
  const members = await repos.privacyMembers.list();
  const member = members.find((m) => m.id === memberId);
  if (member === undefined || member.archived || member.consent === "none") return null;
  const household = bookHousehold(settings, members);
  const { wording } = checkWording(settings.letter_intro, settings.letter_closing);
  const a = composeDirect(household, broker, `m${memberId}`, wording);
  if (a.channel !== "email" || a.to === null) return null;
  return {
    member_id: memberId,
    broker_id: brokerId,
    recipient: a.to,
    subject: a.subject,
    body: a.body,
    legal_basis: a.legal_basis,
    law_state: a.law_state,
  };
}

/**
 * Send one failed or queued letter again, after the user confirmed. Updates the same row. A
 * `sent` row is never sent again.
 */
export async function sendLetterAgain(
  repos: Repositories,
  row: Pick<PrivacyLetter, "member_id" | "broker_id">,
  send: SendLetter,
  now: () => Date = () => new Date(),
): Promise<SendAgainResult> {
  if (running) throw new Error("already_sending");
  running = true;
  try {
    const current = (await repos.privacyLetters.list()).find(
      (r) => r.member_id === row.member_id && r.broker_id === row.broker_id,
    );
    if (current === undefined || current.state === "sent") return { outcome: "unavailable" };
    if ((await roomLeft(repos, now())) <= 0) return { outcome: "cap" };
    const letter = await composeFor(repos, row.member_id, row.broker_id);
    if (letter === null) return { outcome: "unavailable" };
    const code = await sendOne(repos, letter, send, now);
    return code === null ? { outcome: "sent" } : { outcome: "failed", code };
  } finally {
    running = false;
  }
}
