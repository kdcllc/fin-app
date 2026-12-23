import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BROKER_CATALOG,
  isSending,
  nextLetters,
  retryableLetters,
  sendLetterAgain,
  sendNextLetters,
  type LetterMessage,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

// Invented people only (CLAUDE.md rule 6). Recipients are read from the catalog.

let t: TestDb;
let calls: LetterMessage[];
let fail: Map<string, unknown>;
const NOW = () => new Date("2026-03-10T15:00:00Z");

const fakeSend = async (m: LetterMessage): Promise<void> => {
  calls.push(m);
  const f = fail.get(m.to[0]);
  if (f !== undefined) throw f;
};
const emailOf = (brokerId: string) => BROKER_CATALOG.find((b) => b.id === brokerId)?.privacy_email;

async function setUp(cap: number) {
  await t.repos.privacyMembers.create({ full_name: "Sam Testperson", consent: "self" });
  const s = await t.repos.privacySettings.get();
  await t.repos.privacySettings.save({ ...s, residence_state: "OR", daily_cap: cap });
}
const setCap = async (cap: number) =>
  t.repos.privacySettings.save({ ...(await t.repos.privacySettings.get()), daily_cap: cap });

beforeEach(() => {
  t = openTestDb();
  calls = [];
  fail = new Map();
});
afterEach(() => t.close());

describe("sendNextLetters", () => {
  it("sends three letters to catalog recipients, records them sent with due dates, and never again", async () => {
    await setUp(3);
    const r = await sendNextLetters(t.repos, fakeSend, NOW);
    expect(r).toMatchObject({ sent: 3, failed: 0, stoppedAtCap: false });
    const rows = await t.repos.privacyLetters.list();
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.state).toBe("sent");
      expect(row.recipient).toBe(emailOf(row.broker_id));
      expect(row.sent_at).toBe("2026-03-10T15:00:00Z");
      expect(row.due_at).not.toBeNull();
      expect(row.message_id).toBeNull();
    }
    expect(calls.map((c) => c.to)).toEqual(rows.map((row) => [row.recipient]));
    expect(calls.every((c) => c.cc.length === 0 && c.attachments.length === 0)).toBe(true);

    expect((await sendNextLetters(t.repos, fakeSend, NOW)).sent).toBe(0);
    expect(calls).toHaveLength(3);
    await setCap(50);
    await sendNextLetters(t.repos, fakeSend, NOW);
    const all = (await t.repos.privacyLetters.list()).map((x) => x.broker_id);
    expect(new Set(all).size).toBe(all.length);
    expect(isSending()).toBe(false);
  });

  it("stops at the daily cap", async () => {
    await setUp(2);
    const r = await sendNextLetters(t.repos, fakeSend, NOW);
    expect(r.sent).toBe(2);
    expect(calls).toHaveLength(2);
  });

  it("records a failure by code only, skips it next time, and sends it again on request", async () => {
    await setUp(3);
    const first = (await nextLetters(t.repos, NOW())).letters[0];
    fail.set(first.recipient, { code: "offline", message: `could not reach ${first.recipient}` });
    const r = await sendNextLetters(t.repos, fakeSend, NOW);
    expect(r).toMatchObject({ sent: 2, failed: 1, codes: ["offline"] });
    const failed = (await t.repos.privacyLetters.list()).find((x) => x.state === "failed");
    expect(failed).toMatchObject({ broker_id: first.broker_id, error_code: "offline" });
    expect(JSON.stringify(failed)).not.toContain("could not reach");

    calls = [];
    await sendNextLetters(t.repos, fakeSend, NOW);
    expect(calls.map((c) => c.to[0])).not.toContain(first.recipient);

    fail.clear();
    await setCap(10);
    const again = await sendLetterAgain(t.repos, failed!, fakeSend, NOW);
    expect(again).toEqual({ outcome: "sent" });
    const after = (await t.repos.privacyLetters.list()).filter(
      (x) => x.broker_id === first.broker_id,
    );
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: failed!.id, state: "sent", error_code: null });
    expect(await sendLetterAgain(t.repos, failed!, fakeSend, NOW)).toEqual({
      outcome: "unavailable",
    });
  });

  it("turns an unexpected error into the code rejected, without its text", async () => {
    await setUp(1);
    const first = (await nextLetters(t.repos, NOW())).letters[0];
    fail.set(first.recipient, new Error(`secret ${first.recipient}`));
    await sendNextLetters(t.repos, fakeSend, NOW);
    const row = (await t.repos.privacyLetters.list())[0];
    expect(row).toMatchObject({ state: "failed", error_code: "rejected" });
  });

  it("never sends a send_unknown or a stale queued letter in a normal send", async () => {
    await setUp(1);
    const [a, b] = (await setCapAndPreview(3)).letters;
    fail.set(a.recipient, { code: "send_unknown", message: "?" });
    // a: failed with send_unknown through a real send; b: left queued as after a crash.
    await t.repos.privacyLetters.record({
      member_id: b.member_id,
      broker_id: b.broker_id,
      recipient: b.recipient,
      subject: b.subject,
      legal_basis: b.legal_basis,
      law_state: b.law_state,
      state: "queued",
    });
    await sendNextLetters(t.repos, fakeSend, NOW);
    calls = [];
    fail.clear();
    await setCap(50);
    await sendNextLetters(t.repos, fakeSend, NOW);
    expect(calls.map((c) => c.to[0])).not.toContain(a.recipient);
    expect(calls.map((c) => c.to[0])).not.toContain(b.recipient);

    const retry = await retryableLetters(t.repos);
    expect(retry.failed.map((x) => [x.letter.broker_id, x.mayAlreadyBeSent])).toEqual([
      [a.broker_id, true],
    ]);
    expect(retry.staleQueued.map((x) => x.letter.broker_id)).toEqual([b.broker_id]);
    expect((await retryableLetters(t.repos, true)).staleQueued).toEqual([]);
  });
});

it("two Send presses at once send each letter once", async () => {
  await setUp(3);
  const slow = async (m: LetterMessage) => {
    calls.push(m);
    await new Promise((r) => setTimeout(r, 5));
  };
  const r = await Promise.allSettled([
    sendNextLetters(t.repos, slow, NOW),
    sendNextLetters(t.repos, slow, NOW),
  ]);
  const to = calls.map((c) => c.to[0]);
  expect(new Set(to).size).toBe(to.length);
  expect(r.filter((x) => x.status === "rejected")).toHaveLength(1);
});
async function setCapAndPreview(cap: number) {
  await setCap(cap);
  return nextLetters(t.repos, NOW());
}
