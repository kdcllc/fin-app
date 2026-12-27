import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  dueFollowups,
  retryableLetters,
  sendFollowups,
  sendLetterAgain,
  sendNextLetters,
  type LetterMessage,
  type PrivacyReplyCategory,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

// Invented people only (CLAUDE.md rule 6).

let t: TestDb;
let calls: LetterMessage[];
let failWith: unknown;
const DAY0 = () => new Date("2026-03-10T15:00:00Z");
const LATER = () => new Date("2026-05-10T15:00:00Z"); // well past every response window
const send = async (m: LetterMessage) => {
  calls.push(m);
  if (failWith !== undefined) throw failWith;
};

async function setUp(cap: number) {
  await t.repos.privacyMembers.create({ full_name: "Sam Testperson", consent: "self" });
  const s = await t.repos.privacySettings.get();
  await t.repos.privacySettings.save({ ...s, residence_state: "OR", daily_cap: cap });
  await sendNextLetters(t.repos, send, DAY0);
  calls = [];
}

async function reply(letterId: number, category: PrivacyReplyCategory, authenticated: boolean) {
  await t.repos.privacyReplies.insertIfNew({
    message_key: `k${letterId}${category}${authenticated}`,
    letter_id: letterId,
    broker_id: null,
    received_at: "2026-03-20T00:00:00Z",
    sender: "a@x.test",
    subject: "s",
    category,
    decided_by: "rules",
    authenticated,
    link_url: null,
    excerpt: "e",
  });
}

beforeEach(() => {
  t = openTestDb();
  calls = [];
  failWith = undefined;
});
afterEach(() => t.close());

describe("dueFollowups", () => {
  it("proposes one reminder per letter past its due date, none before", async () => {
    await setUp(3);
    expect(await dueFollowups(t.repos, new Date("2026-03-11T00:00:00Z"))).toEqual([]);
    const due = await dueFollowups(t.repos, LATER());
    expect(due).toHaveLength(3);
    for (const d of due) {
      expect(d.reminder.kind).toBe("reminder");
      expect(d.reminder.subject.startsWith("Re: ")).toBe(true);
      expect(d.reminder.subject).toContain(d.direct.subject);
      expect(d.reminder.recipient).toBe(d.direct.recipient);
    }
  });

  it("an authenticated closing reply cancels the follow-up; an unsigned one does not", async () => {
    await setUp(3);
    const [a, b, c] = await t.repos.privacyLetters.list();
    await reply(a.id, "done", true);
    await reply(b.id, "no_record", false);
    await reply(c.id, "needs_info", true);
    const ids = (await dueFollowups(t.repos, LATER())).map((d) => d.direct.id);
    expect(ids).toEqual(expect.arrayContaining([b.id, c.id]));
    expect(ids).not.toContain(a.id);
    await reply(c.id, "refused", true);
    expect((await dueFollowups(t.repos, LATER())).map((d) => d.direct.id)).not.toContain(c.id);
  });

  it("never re-proposes a pair whose reminder row exists in any state", async () => {
    await setUp(3);
    expect(await sendFollowups(t.repos, send, LATER)).toMatchObject({ sent: 3 });
    expect(await dueFollowups(t.repos, LATER())).toEqual([]);
    const [d] = await t.repos.privacyLetters.list();
    expect(d.kind).toBe("direct");
  });
});

describe("sendFollowups", () => {
  it("sends Re: reminders recorded as kind reminder, once, and stops at the cap", async () => {
    await setUp(3);
    await t.repos.privacySettings.save({
      ...(await t.repos.privacySettings.get()),
      daily_cap: 2,
    });
    const r = await sendFollowups(t.repos, send, LATER);
    expect(r).toMatchObject({ sent: 2, stoppedAtCap: true });
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c.subject.startsWith("Re: "))).toBe(true);
    const rows = await t.repos.privacyLetters.list();
    expect(rows.filter((x) => x.kind === "reminder" && x.state === "sent")).toHaveLength(2);
    expect(rows.filter((x) => x.kind === "direct")).toHaveLength(3);
    // The next day the third goes out; the two sent are not repeated.
    calls = [];
    const next = () => new Date("2026-05-11T15:00:00Z");
    expect(await sendFollowups(t.repos, send, next)).toMatchObject({ sent: 1 });
    expect(await sendFollowups(t.repos, send, next)).toMatchObject({ sent: 0 });
    expect(calls).toHaveLength(1);
  });
});

describe("sendFollowups batch limit", () => {
  it("only tries the first `room` due reminders even when an earlier one fails", async () => {
    await setUp(3);
    await t.repos.privacySettings.save({
      ...(await t.repos.privacySettings.get()),
      daily_cap: 2,
    });
    const shown = (await dueFollowups(t.repos, LATER()))
      .slice(0, 2)
      .map((d) => d.reminder.recipient);
    let n = 0;
    const flaky = async (m: LetterMessage) => {
      calls.push(m);
      n += 1;
      if (n === 1) throw { code: "bad_address", message: "x" };
    };
    await sendFollowups(t.repos, flaky, LATER);
    expect(calls.map((c) => c.to[0])).toEqual(shown);
    expect(calls).toHaveLength(2);
  });
});

describe("retry of a reminder", () => {
  it("a failed reminder sent again goes out as a Re: follow-up and updates only the reminder row", async () => {
    await setUp(1);
    failWith = { code: "offline", message: "x" };
    await sendFollowups(t.repos, send, LATER);
    const before = await t.repos.privacyLetters.list();
    const failed = before.find((x) => x.kind === "reminder")!;
    expect(failed).toMatchObject({ state: "failed", error_code: "offline" });
    const directBefore = before.find((x) => x.kind === "direct")!;

    failWith = undefined;
    calls = [];
    expect(await sendLetterAgain(t.repos, failed, send, LATER)).toEqual({ outcome: "sent" });
    expect(calls).toHaveLength(1);
    expect(calls[0].subject.startsWith("Re: ")).toBe(true);
    expect(calls[0].body).toContain("have not received a confirmation");
    const after = await t.repos.privacyLetters.list();
    expect(after.find((x) => x.id === failed.id)).toMatchObject({
      kind: "reminder",
      state: "sent",
    });
    expect(after.find((x) => x.id === directBefore.id)).toEqual(directBefore);
    expect(after).toHaveLength(before.length);
  });

  it("a send_unknown reminder appears in retryableLetters with kind reminder", async () => {
    await setUp(1);
    failWith = { code: "send_unknown", message: "x" };
    await sendFollowups(t.repos, send, LATER);
    const r = await retryableLetters(t.repos);
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0]).toMatchObject({ kind: "reminder", mayAlreadyBeSent: true });
    expect(r.failed[0].letter.kind).toBe("reminder");
    // Never re-proposed as a new follow-up.
    expect(await dueFollowups(t.repos, LATER())).toEqual([]);
  });
});

describe("follow-ups: closed and model-decided", () => {
  async function replyBy(letterId: number, decidedBy: "rules" | "model") {
    await t.repos.privacyReplies.insertIfNew({
      message_key: `kk${letterId}${decidedBy}`,
      letter_id: letterId,
      broker_id: null,
      received_at: "2026-03-20T00:00:00Z",
      sender: "a@x.test",
      subject: "s",
      category: "done",
      decided_by: decidedBy,
      authenticated: true,
      link_url: null,
      excerpt: "e",
    });
  }
  it("a model-decided closing reply no longer cancels the follow-up; a rules-decided one does", async () => {
    await setUp(3);
    const letters = await t.repos.privacyLetters.list();
    const first = letters[0];
    await replyBy(first.id, "model");
    const due = await dueFollowups(t.repos, LATER());
    expect(due.some((d) => d.direct.id === first.id)).toBe(true);
    await replyBy(first.id, "rules");
    expect((await dueFollowups(t.repos, LATER())).some((d) => d.direct.id === first.id)).toBe(
      false,
    );
  });
  it("Confirm done closes the letter: no follow-up is due, decided_by stays model", async () => {
    await setUp(3);
    const first = (await t.repos.privacyLetters.list())[0];
    await replyBy(first.id, "model");
    const [r] = await t.repos.privacyReplies.forLetter(first.id);
    // Plain Mark handled does not cancel.
    await t.repos.privacyReplies.markHandled(r.id, "2026-04-01T00:00:00Z");
    expect((await dueFollowups(t.repos, LATER())).some((d) => d.direct.id === first.id)).toBe(true);
    await t.repos.privacyLetters.close(first.id, "2026-04-02T00:00:00Z");
    expect((await dueFollowups(t.repos, LATER())).some((d) => d.direct.id === first.id)).toBe(
      false,
    );
    const after = (await t.repos.privacyLetters.list()).find((l) => l.id === first.id)!;
    expect(after.closed_at).toBe("2026-04-02T00:00:00Z");
    expect((await t.repos.privacyReplies.forLetter(first.id))[0].decided_by).toBe("model");
    // Closing again keeps the first time.
    await t.repos.privacyLetters.close(first.id, "2026-05-01T00:00:00Z");
    expect((await t.repos.privacyLetters.list()).find((l) => l.id === first.id)!.closed_at).toBe(
      "2026-04-02T00:00:00Z",
    );
  });
  it("skips a letter with closed_at set", async () => {
    await setUp(3);
    const first = (await t.repos.privacyLetters.list())[0];
    expect((await dueFollowups(t.repos, LATER())).some((d) => d.direct.id === first.id)).toBe(true);
    await t.db.execute("UPDATE privacy_letters SET closed_at = ? WHERE id = ?", [
      "2026-04-01T00:00:00Z",
      first.id,
    ]);
    expect((await dueFollowups(t.repos, LATER())).some((d) => d.direct.id === first.id)).toBe(
      false,
    );
  });
});
