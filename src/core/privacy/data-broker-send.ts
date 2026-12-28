/**
 * Sending data-broker letters. The mail itself goes through an injected `send` function (the
 * app passes `outlookSend`), so this file holds only the rules: one letter at a time, each row
 * recorded `queued` before the send, then `sent` or `failed` with an error code only; nothing is
 * retried by itself; `failed` and `queued` rows are never part of a normal send. Errors and logs
 * carry codes, never names, addresses or letter text.
 */
import { activeCatalog, loadActiveCatalog } from "./data-broker-catalog";
import { checkWording, composeDirect } from "./data-broker-letters";
import {
  bookHousehold,
  composeReminder,
  dueAtFor,
  loadTemplateSetup,
  localDay,
  nextLetters,
  refOf,
  templateFor,
  type QueuedLetter,
} from "./data-broker-queue";
import { testMessage } from "../test-send";
import type { Repositories } from "../index";
import type { PrivacyLetter, PrivacyLetterInput } from "./repositories/privacy-letters";

/** The message handed to the mail function: the catalog recipient only, no cc, no files. */
export interface LetterMessage {
  to: string[];
  cc: string[];
  subject: string;
  body: string;
  attachments: string[];
  /**
   * The letter's `[ref ...]` token (from its subject), so the mail function can look the sent
   * copy up and return its Message-ID. Absent when the subject carries no ref.
   */
  trackingRef?: string;
}

/**
 * Sends one letter. It may resolve with the sent copy's Message-ID (`outlookSend` does for a
 * tracked message); the id is stored on the letter and later matches a broker's reply.
 */
export type SendLetter = (
  message: LetterMessage,
) => Promise<void | { internetMessageId?: string; conversationId?: string }>;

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

/** What happened to one claimed letter. `skipped`: another sender held the row; nothing was sent. */
export type SendOneResult =
  { status: "sent" } | { status: "failed"; code: string } | { status: "skipped" };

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

/** Run `fn` holding the one send lock of this app session; throws `already_sending` if held. */
export async function withSendLock<T>(fn: () => Promise<T>): Promise<T> {
  if (running) throw new Error("already_sending");
  running = true;
  try {
    return await fn();
  } finally {
    running = false;
  }
}

/**
 * Whether a book path looks like it lives in a folder a cloud service syncs (OneDrive, Dropbox,
 * iCloud Drive, Google Drive, Box; Windows, macOS and Linux layouts). The send claim is per book
 * file, so two synced copies of one book can each send the same letter: the app warns. A hint
 * only, from the path text; nothing is read from disk.
 */
export function isLikelyCloudSyncedPath(path: string): boolean {
  const parts = path
    .replace(/\\/g, "/")
    .toLowerCase()
    .split("/")
    .filter((p) => p !== "");
  const joined = `/${parts.join("/")}/`;
  if (joined.includes("/library/cloudstorage/") || joined.includes("/library/mobile documents/")) {
    return true;
  }
  return parts.some(
    (p) =>
      p.startsWith("onedrive") ||
      p === "dropbox" ||
      p.startsWith("dropbox (") ||
      p === "icloud drive" ||
      p === "iclouddrive" ||
      p === "com~apple~clouddocs" ||
      p === "google drive" ||
      p === "googledrive" ||
      p.startsWith("googledrive-") ||
      p === "my drive" ||
      p === "box" ||
      p === "box sync" ||
      p.startsWith("box-box"),
  );
}

export const stamp = (at: Date): string => at.toISOString().replace(/\.\d{3}Z$/, "Z");

function messageOf(l: QueuedLetter): LetterMessage {
  const message: LetterMessage = {
    to: [l.recipient],
    cc: [],
    subject: l.subject,
    body: l.body,
    attachments: [],
  };
  const ref = refOf(l.subject);
  if (ref !== null) message.trackingRef = ref;
  return message;
}

/**
 * Claim the row (a compare-and-set, see `claim`), send, then record the outcome. A claim that
 * changes no row means another sender holds the pair: nothing is sent. `send_unknown` rows count
 * toward the cap by their `queued_at`, which comes from `now`.
 */
export async function sendClaimed(
  repos: Repositories,
  l: QueuedLetter,
  send: SendLetter,
  now: () => Date,
  claim: (input: PrivacyLetterInput) => Promise<boolean>,
): Promise<SendOneResult> {
  const kind = l.kind ?? "direct";
  const base = {
    member_id: l.member_id,
    broker_id: l.broker_id,
    kind,
    recipient: l.recipient,
    subject: l.subject,
    legal_basis: l.legal_basis,
    law_state: l.law_state,
  };
  if (!(await claim({ ...base, state: "queued", queued_at: stamp(now()) }))) {
    return { status: "skipped" };
  }
  let messageId: string | null = null;
  let conversationId: string | null = null;
  try {
    const sent = await send(messageOf(l));
    const id = sent === undefined || sent === null ? undefined : sent.internetMessageId;
    if (typeof id === "string" && id.trim() !== "") messageId = id.trim().slice(0, 998);
    const conv = sent === undefined || sent === null ? undefined : sent.conversationId;
    if (typeof conv === "string" && conv.trim() !== "") conversationId = conv.trim().slice(0, 998);
  } catch (e) {
    const code = sendErrorCode(e);
    await repos.privacyLetters.record({
      ...base,
      state: "failed",
      error_code: code,
      queued_at: stamp(now()),
    });
    return { status: "failed", code };
  }
  const sentAt = stamp(now());
  try {
    await repos.privacyLetters.record({
      ...base,
      state: "sent",
      sent_at: sentAt,
      due_at: dueAtFor(sentAt, l.law_state),
      queued_at: sentAt,
      message_id: messageId,
      conversation_id: conversationId,
    });
  } catch {
    // The row stays `queued`, so it shows up for review instead of being sent again.
    throw new Error("record_failed");
  }
  return { status: "sent" };
}

/** What is left of today's allowance. */
export async function roomLeft(repos: Repositories, now: Date): Promise<number> {
  const settings = await repos.privacySettings.get();
  const sentToday = await repos.privacyLetters.sentCountOn(localDay(now));
  return Math.max(0, settings.daily_cap - sentToday);
}

/**
 * Send a batch of new letters (direct or reminder), one at a time, each claimed by INSERT only
 * when no row exists for the pair. Stops at the daily cap.
 */
export async function sendBatch(
  repos: Repositories,
  letters: QueuedLetter[],
  send: SendLetter,
  now: () => Date,
): Promise<SendReport> {
  const report: SendReport = { sent: 0, failed: 0, stoppedAtCap: false, codes: [] };
  for (const l of letters) {
    if ((await roomLeft(repos, now())) <= 0) {
      report.stoppedAtCap = true;
      break;
    }
    const r = await sendClaimed(repos, l, send, now, (i) => repos.privacyLetters.claim(i));
    if (r.status === "sent") report.sent += 1;
    else if (r.status === "failed") {
      report.failed += 1;
      report.codes.push(r.code);
    }
  }
  return report;
}

/**
 * Send the letters of the next preview, one at a time. Rows already recorded (sent, failed or
 * queued) are never in it, and a row another sender queued first is never sent again. Stops at
 * the daily cap. Throws `record_failed` when a sent letter could not be recorded.
 */
export function sendNextLetters(
  repos: Repositories,
  send: SendLetter,
  now: () => Date = () => new Date(),
): Promise<SendReport> {
  return withSendLock(async () => {
    const { letters } = await nextLetters(repos, now());
    return sendBatch(repos, letters, send, now);
  });
}

/** The letter for a member and broker, recomposed from the book and the catalog; null if none. */
async function composeFor(
  repos: Repositories,
  memberId: number,
  brokerId: string,
  now: Date,
): Promise<QueuedLetter | null> {
  await loadActiveCatalog(repos);
  const settings = await repos.privacySettings.get();
  if (settings.residence_state === null) return null;
  const broker = activeCatalog().find((b) => b.id === brokerId);
  if (broker === undefined) return null;
  const members = await repos.privacyMembers.list();
  const member = members.find((m) => m.id === memberId);
  if (member === undefined || member.archived || member.consent === "none") return null;
  const household = bookHousehold(settings, members);
  const { wording } = checkWording(settings.letter_intro, settings.letter_closing);
  const setup = await loadTemplateSetup(repos);
  const a = composeDirect(
    household,
    broker,
    `m${memberId}`,
    wording,
    templateFor(setup, memberId, now),
  );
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
 * Send one failed or queued letter (direct or reminder) again, after the user confirmed. Updates
 * the same row, found by its id and kind; the claim only succeeds while the row is still in the
 * state the owner saw and is not `sent`. A `sent` row is never sent again.
 */
export function sendLetterAgain(
  repos: Repositories,
  row: Pick<PrivacyLetter, "id" | "kind" | "state">,
  send: SendLetter,
  now: () => Date = () => new Date(),
): Promise<SendAgainResult> {
  return withSendLock(async () => {
    const current = (await repos.privacyLetters.list()).find(
      (r) => r.id === row.id && r.kind === row.kind,
    );
    if (current === undefined || current.state === "sent") return { outcome: "unavailable" };
    if ((await roomLeft(repos, now())) <= 0) return { outcome: "cap" };
    let letter: QueuedLetter | null;
    if (current.kind === "reminder") {
      const direct = (await repos.privacyLetters.list()).find(
        (r) =>
          r.kind === "direct" &&
          r.member_id === current.member_id &&
          r.broker_id === current.broker_id,
      );
      letter = direct === undefined ? null : await composeReminder(repos, direct, now());
    } else {
      letter = await composeFor(repos, current.member_id, current.broker_id, now());
    }
    if (letter === null) return { outcome: "unavailable" };
    const r = await sendClaimed(repos, letter, send, now, (i) =>
      repos.privacyLetters.claimAgain(row.id, row.state, i),
    );
    if (r.status === "skipped") return { outcome: "unavailable" };
    return r.status === "sent" ? { outcome: "sent" } : { outcome: "failed", code: r.code };
  });
}

/** A privacy letter as a test message to `to`: "[Test] " subject, no ref token, no trackingRef. */
export function testLetterMessage(
  letter: { subject: string; body: string },
  to: string,
): LetterMessage {
  return testMessage({ subject: letter.subject, body: letter.body }, to);
}

/**
 * Sends one letter to `to` as a test. Calls `send` once and touches no repository: no letter row,
 * no daily-cap use, no lock or status change.
 */
export async function sendTestLetter(
  send: SendLetter,
  letter: { subject: string; body: string },
  to: string,
): Promise<void> {
  await send(testLetterMessage(letter, to));
}
