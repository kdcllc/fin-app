/**
 * Follow-ups: one `reminder` per letter that is past its stored due date without an
 * authenticated closing reply decided by the rules, and never for a closed (imported) letter. Proposing is pure reading; sending goes through the same lock,
 * claim, cap and record path as the first letters. Recipients come from the catalog only.
 */
import { composeReminder, type QueuedLetter } from "./data-broker-queue";
import {
  roomLeft,
  sendBatch,
  withSendLock,
  type SendLetter,
  type SendReport,
} from "./data-broker-send";
import type { Repositories } from "../index";
import type { PrivacyLetter } from "./repositories/privacy-letters";

/**
 * Reply categories that end a request when the sender was proved and the rules (not the model)
 * decided; a model verdict never cancels a follow-up.
 */
const CLOSING = new Set(["done", "no_record", "refused"]);

export interface DueFollowup {
  /** The sent direct letter that is overdue. */
  direct: PrivacyLetter;
  /** The reminder to send for it. */
  reminder: QueuedLetter;
}

/** The reminders due at `now`, oldest due date first. */
export async function dueFollowups(repos: Repositories, now: Date): Promise<DueFollowup[]> {
  const rows = await repos.privacyLetters.list();
  const remindered = new Set(
    rows.filter((l) => l.kind === "reminder").map((l) => `${l.member_id}:${l.broker_id}`),
  );
  const overdue = rows
    .filter(
      (l) =>
        l.kind === "direct" &&
        l.state === "sent" &&
        l.closed_at === null &&
        l.due_at !== null &&
        new Date(l.due_at).getTime() < now.getTime() &&
        !remindered.has(`${l.member_id}:${l.broker_id}`),
    )
    .sort((a, b) => (a.due_at ?? "").localeCompare(b.due_at ?? "") || a.id - b.id);
  const out: DueFollowup[] = [];
  for (const direct of overdue) {
    const replies = await repos.privacyReplies.forLetter(direct.id);
    if (replies.some((r) => r.authenticated && r.decided_by === "rules" && CLOSING.has(r.category)))
      continue;
    const reminder = await composeReminder(repos, direct, now);
    if (reminder !== null) out.push({ direct, reminder });
  }
  return out;
}

/** Send the due follow-ups, one at a time, recorded as `reminder`; stops at the daily cap. */
export function sendFollowups(
  repos: Repositories,
  send: SendLetter,
  now: () => Date = () => new Date(),
): Promise<SendReport> {
  return withSendLock(async () => {
    const due = await dueFollowups(repos, now());
    const room = await roomLeft(repos, now());
    const report = await sendBatch(
      repos,
      due.slice(0, room).map((d) => d.reminder),
      send,
      now,
    );
    if (due.length > room) report.stoppedAtCap = true;
    return report;
  });
}
