import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BROKER_CATALOG,
  isLikelyCloudSyncedPath,
  isSending,
  nextLetters,
  retryableLetters,
  sendLetterAgain,
  sendNextLetters,
  type LetterMessage,
} from "../../src/core";
import { sendBatch } from "../../src/core/privacy/data-broker-send";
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

  it("never sends a queued letter whose member now has consent none", async () => {
    await setUp(3);
    const kid = await t.repos.privacyMembers.create({
      full_name: "Casey Example",
      consent: "none",
    });
    await t.repos.privacyLetters.record({
      member_id: kid.id,
      broker_id: "spokeo",
      recipient: emailOf("spokeo") ?? "privacy@spokeo.example.test",
      subject: "s",
      legal_basis: "voluntary",
      law_state: null,
      state: "queued",
    });
    await setCap(50);
    const q = (await t.repos.privacyLetters.list()).find((r) => r.member_id === kid.id)!;
    expect((await sendLetterAgain(t.repos, q, fakeSend, NOW)).outcome).toBe("unavailable");
    expect(calls).toHaveLength(0);
    await sendNextLetters(t.repos, fakeSend, NOW);
    const rows = (await t.repos.privacyLetters.list()).filter((r) => r.member_id === kid.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].state).not.toBe("sent");
    // the port was called only for letters that ended up sent, none of them the none member's
    const sent = (await t.repos.privacyLetters.list()).filter((r) => r.state === "sent");
    expect(calls).toHaveLength(sent.length);
    expect(sent.some((r) => r.member_id === kid.id)).toBe(false);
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

describe("cap and claims (B1, B8)", () => {
  const rowOf = async (brokerId: string) =>
    (await t.repos.privacyLetters.list()).find((r) => r.broker_id === brokerId)!;
  const asOtherSender = async (l: Awaited<ReturnType<typeof nextLetters>>["letters"][number]) =>
    t.repos.privacyLetters.record({
      member_id: l.member_id,
      broker_id: l.broker_id,
      recipient: l.recipient,
      subject: l.subject,
      legal_basis: l.legal_basis,
      law_state: l.law_state,
      state: "queued",
    });

  it("B1: a send_unknown letter from today uses up the cap", async () => {
    await setUp(2);
    const [first] = (await nextLetters(t.repos, NOW())).letters;
    await t.repos.privacyLetters.record({
      member_id: first.member_id,
      broker_id: first.broker_id,
      recipient: first.recipient,
      subject: first.subject,
      legal_basis: first.legal_basis,
      law_state: first.law_state,
      state: "failed",
      error_code: "send_unknown",
      queued_at: "2026-03-10T15:00:00Z",
    });
    const r = await sendNextLetters(t.repos, fakeSend, NOW);
    expect(r).toMatchObject({ sent: 1, failed: 0 });
    expect(calls).toHaveLength(1);
    expect(await sendNextLetters(t.repos, fakeSend, NOW)).toMatchObject({ sent: 0 });
    expect(calls).toHaveLength(1);
  });

  it("B8: a pair another sender queued first is not sent again", async () => {
    await setUp(3);
    const [a, b] = (await nextLetters(t.repos, NOW())).letters;
    const slow = async (m: LetterMessage) => {
      calls.push(m);
      if (m.to[0] === a.recipient) await asOtherSender(b);
    };
    const r = await sendNextLetters(t.repos, slow, NOW);
    expect(calls.map((c) => c.to[0])).not.toContain(b.recipient);
    expect(r.sent).toBe(2);
    expect((await rowOf(b.broker_id)).state).toBe("queued");
  });

  it("B8: send again still works for send_unknown and for a stale queued row", async () => {
    await setUp(3);
    const [a, b] = (await nextLetters(t.repos, NOW())).letters;
    fail.set(a.recipient, { code: "send_unknown", message: "?" });
    await sendNextLetters(t.repos, fakeSend, NOW);
    fail.clear();
    await asOtherSender(b); // already a row; becomes the stale-queued case
    await t.repos.privacyLetters.record({
      member_id: b.member_id,
      broker_id: b.broker_id,
      recipient: b.recipient,
      subject: b.subject,
      legal_basis: b.legal_basis,
      law_state: b.law_state,
      state: "queued",
    });
    await setCap(50);
    calls = [];
    expect(await sendLetterAgain(t.repos, await rowOf(a.broker_id), fakeSend, NOW)).toEqual({
      outcome: "sent",
    });
    expect(await sendLetterAgain(t.repos, await rowOf(b.broker_id), fakeSend, NOW)).toEqual({
      outcome: "sent",
    });
    expect(calls).toHaveLength(2);
    expect((await rowOf(a.broker_id)).state).toBe("sent");
    expect((await rowOf(b.broker_id)).state).toBe("sent");
  });

  it("B8: send again does nothing when another sender moved or sent the row meanwhile", async () => {
    await setUp(3);
    const [a, b] = (await nextLetters(t.repos, NOW())).letters;
    fail.set(a.recipient, { code: "offline", message: "x" });
    fail.set(b.recipient, { code: "offline", message: "x" });
    await sendNextLetters(t.repos, fakeSend, NOW);
    fail.clear();
    await setCap(50);
    calls = [];
    const shownA = await rowOf(a.broker_id);
    const shownB = await rowOf(b.broker_id);
    // The other sender marked A sent, and took B (queued) after the owner saw it failed.
    await t.repos.privacyLetters.record({
      member_id: a.member_id,
      broker_id: a.broker_id,
      recipient: a.recipient,
      subject: a.subject,
      legal_basis: a.legal_basis,
      law_state: a.law_state,
      state: "sent",
      sent_at: "2026-03-10T15:00:00Z",
    });
    await asOtherSender(b);
    expect(await sendLetterAgain(t.repos, shownA, fakeSend, NOW)).toEqual({
      outcome: "unavailable",
    });
    expect(await sendLetterAgain(t.repos, shownB, fakeSend, NOW)).toEqual({
      outcome: "unavailable",
    });
    expect(calls).toHaveLength(0);
  });
});

describe("tracked sends keep the sent copy's Message-ID", () => {
  it("passes the letter's ref and stores the returned id on the sent letter", async () => {
    await setUp(2);
    const seen: LetterMessage[] = [];
    const send = async (m: LetterMessage) => {
      seen.push(m);
      return { internetMessageId: `<sent-${seen.length}@outlook.test>` };
    };
    const r = await sendNextLetters(t.repos, send, NOW);
    expect(r.sent).toBe(2);
    expect(seen.every((m) => /^[0-9a-f]{10}$/.test(m.trackingRef ?? ""))).toBe(true);
    for (const m of seen) expect(m.subject).toContain(`[ref ${m.trackingRef}]`);
    const rows = await t.repos.privacyLetters.list();
    expect(rows.map((x) => x.message_id).sort()).toEqual(
      ["<sent-1@outlook.test>", "<sent-2@outlook.test>"].sort(),
    );
  });

  it("stores no id when the send gave none (void, empty or missing)", async () => {
    await setUp(3);
    const answers: unknown[] = [undefined, {}, { internetMessageId: "  " }];
    let i = 0;
    const send = async () => answers[i++] as undefined;
    await sendNextLetters(t.repos, send, NOW);
    const rows = await t.repos.privacyLetters.list();
    expect(rows).toHaveLength(3);
    expect(rows.every((x) => x.state === "sent" && x.message_id === null)).toBe(true);
  });

  it("keeps the id when a failed letter is sent again", async () => {
    await setUp(1);
    const first = (await nextLetters(t.repos, NOW())).letters[0];
    fail.set(first.recipient, { code: "offline" });
    await sendNextLetters(t.repos, fakeSend, NOW);
    const failed = (await t.repos.privacyLetters.list())[0];
    expect(failed.message_id).toBeNull();
    const send = async () => ({ internetMessageId: "<again@outlook.test>" });
    expect(await sendLetterAgain(t.repos, failed, send, NOW)).toEqual({ outcome: "sent" });
    expect((await t.repos.privacyLetters.list())[0].message_id).toBe("<again@outlook.test>");
  });
});

describe("isLikelyCloudSyncedPath", () => {
  it.each([
    "C:\\Users\\pat\\OneDrive\\Books\\home.db",
    "C:\\Users\\pat\\OneDrive - Example Co\\home.db",
    "/Users/pat/Library/CloudStorage/OneDrive-Personal/home.db",
    "/Users/pat/Dropbox/Finance/home.db",
    "D:\\Dropbox (Personal)\\home.db",
    "/Users/pat/Library/Mobile Documents/com~apple~CloudDocs/home.db",
    "C:\\Users\\pat\\iCloudDrive\\home.db",
    "/Users/pat/Library/CloudStorage/GoogleDrive-pat@example.test/My Drive/home.db",
    "G:\\My Drive\\home.db",
    "/home/pat/Google Drive/home.db",
    "/home/pat/Box/home.db",
    "/Users/pat/Library/CloudStorage/Box-Box/home.db",
    "C:\\Users\\pat\\Box Sync\\home.db",
  ])("flags %s", (path) => {
    expect(isLikelyCloudSyncedPath(path)).toBe(true);
  });
  it.each([
    "C:\\Users\\pat\\Documents\\home.db",
    "/home/pat/finance/home.db",
    "/Users/pat/Documents/Books/home.db",
    "/srv/boxes/home.db",
    "/home/pat/mydropboxlike/home.db",
    "",
  ])("does not flag %s", (path) => {
    expect(isLikelyCloudSyncedPath(path)).toBe(false);
  });
});

describe("sendBatch (C17)", () => {
  it("sends only what fits under the daily cap and reports stoppedAtCap", async () => {
    await setUp(50);
    const batch = (await nextLetters(t.repos, NOW())).letters.slice(0, 5);
    expect(batch).toHaveLength(5);
    await setCap(2);
    const report = await sendBatch(t.repos, batch, fakeSend, NOW);
    expect(report).toMatchObject({ sent: 2, failed: 0, stoppedAtCap: true });
    expect(calls.map((c) => c.to[0])).toEqual(batch.slice(0, 2).map((l) => l.recipient));
    expect(await t.repos.privacyLetters.sentCountOn("2026-03-10")).toBe(2);
    expect(await t.repos.privacyLetters.list()).toHaveLength(2);
  });

  it("does not report stoppedAtCap when the batch fits exactly in the room", async () => {
    await setUp(50);
    const batch = (await nextLetters(t.repos, NOW())).letters.slice(0, 3);
    await setCap(3);
    const report = await sendBatch(t.repos, batch, fakeSend, NOW);
    expect(report).toMatchObject({ sent: 3, failed: 0, stoppedAtCap: false });
  });
});
