import { afterEach, describe, expect, it } from "vitest";
import { BROKER_CATALOG } from "../../src/core/privacy/data-broker-catalog";
import { channelFor } from "../../src/core/privacy/data-broker-letters";
import { STATE_LAWS } from "../../src/core/privacy/data-broker-legal";
import {
  DEFAULT_RESPONSE_DAYS,
  dueAtFor,
  nextLetters,
  retryableLetters,
} from "../../src/core/privacy/data-broker-queue";
import { openTestDb, type TestDb } from "../support/test-db";

// All values are invented.
let t: TestDb;
afterEach(() => t.close());

const NOW = new Date(2026, 5, 15, 12, 0, 0);
const withMailbox = BROKER_CATALOG.filter((b) => channelFor(b).channel === "email");

async function setup(
  settings: Partial<Parameters<TestDb["repos"]["privacySettings"]["save"]>[0]> = {},
) {
  t = openTestDb();
  const d = await t.repos.privacySettings.get();
  await t.repos.privacySettings.save({ ...d, residence_state: "NC", ...settings });
}

const addMember = (consent: "self" | "agreed" | "none", name = "Avery Example") =>
  t.repos.privacyMembers.create({
    full_name: name,
    addresses: [{ city: "Springfield", state: "NC", street: null, postal_code: null }],
    consent,
  });

describe("nextLetters", () => {
  it("skips consent none and writes an agreed adult's letter in that adult's name", async () => {
    await setup({ daily_cap: 50 });
    const kid = await addMember("agreed", "Casey Example");
    await addMember("self", "Avery Example");
    const none = await addMember("none", "Blake Example");
    const { letters } = await nextLetters(t.repos, NOW);
    expect(letters.every((l) => l.member_id !== none.id)).toBe(true);
    const g = letters.find((l) => l.member_id === kid.id)!;
    expect(g.legal_basis).toBe("voluntary");
    expect(g.law_state).toBeNull();
    expect(g.body).not.toContain("parent or guardian");
    expect(g.body.trimEnd().endsWith("Casey Example")).toBe(true);
  });

  it("holds the daily cap across two calls the same day, and refuses a bad cap", async () => {
    await setup({ daily_cap: 3 });
    const m = await addMember("self");
    const first = await nextLetters(t.repos, NOW);
    expect(first.letters).toHaveLength(3);
    for (const l of first.letters) {
      await t.repos.privacyLetters.record({
        ...l,
        state: "sent",
        sent_at: NOW.toISOString(),
      });
    }
    const second = await nextLetters(t.repos, NOW);
    expect(second.letters).toHaveLength(0);
    expect(m.id).toBe(1);
    await expect(
      t.repos.privacySettings.save({ ...(await t.repos.privacySettings.get()), daily_cap: 51 }),
    ).rejects.toThrow(/daily_cap/);
  });

  it("with default settings every broker with a mailbox is on, and choices change the queue", async () => {
    await setup({ daily_cap: 50 });
    await addMember("self");
    const all = await nextLetters(t.repos, NOW);
    expect(all.letters.map((l) => l.broker_id)).toEqual(withMailbox.slice(0, 50).map((b) => b.id));
    const s = await t.repos.privacySettings.get();
    await t.repos.privacySettings.save({ ...s, disabled_brokers: [withMailbox[0].id] });
    const fewer = await nextLetters(t.repos, NOW);
    expect(fewer.letters.some((l) => l.broker_id === withMailbox[0].id)).toBe(false);
    await t.repos.privacySettings.save({
      ...s,
      include_default_off: false,
      enabled_brokers: [],
    });
    const off = await nextLetters(t.repos, NOW);
    const expected = withMailbox
      .filter((b) => !b.default_off)
      .slice(0, 50)
      .map((b) => b.id);
    expect(off.letters.map((l) => l.broker_id)).toEqual(expected);
  });

  it("recipient is the catalog address for every letter", async () => {
    await setup({ daily_cap: 50 });
    await addMember("self");
    const { letters } = await nextLetters(t.repos, NOW);
    expect(letters.length).toBeGreaterThan(0);
    for (const l of letters) {
      const b = BROKER_CATALOG.find((x) => x.id === l.broker_id)!;
      expect(l.recipient).toBe(b.privacy_email);
    }
  });

  it("returns needsResidenceState when none is set", async () => {
    t = openTestDb();
    await addMember("self");
    expect(await nextLetters(t.repos, NOW)).toEqual({ letters: [], needsResidenceState: true });
  });

  it("does not propose a member and broker with a queued or failed row; retryable lists them", async () => {
    await setup({ daily_cap: 50 });
    const m = await addMember("self");
    const [a, b] = withMailbox;
    const rec = (broker_id: string, state: "queued" | "failed", error_code: string | null) =>
      t.repos.privacyLetters.record({
        member_id: m.id,
        broker_id,
        recipient: "x@example.test",
        subject: "s",
        legal_basis: "voluntary",
        law_state: null,
        state,
        error_code,
      });
    await rec(a.id, "queued", null);
    await rec(b.id, "failed", "send_unknown");
    const { letters } = await nextLetters(t.repos, NOW);
    const ids = letters.map((l) => l.broker_id);
    expect(ids).not.toContain(a.id);
    expect(ids).not.toContain(b.id);
    const r = await retryableLetters(t.repos);
    expect(r.failed.map((x) => x.letter.broker_id)).toEqual([b.id]);
    expect(r.failed[0].error_code).toBe("send_unknown");
    expect(r.failed[0].mayAlreadyBeSent).toBe(true);
    expect(r.staleQueued.map((x) => x.letter.broker_id)).toEqual([a.id]);
    expect((await retryableLetters(t.repos, true)).staleQueued).toEqual([]);
  });
});

describe("nextLetters and send_unknown (B1)", () => {
  it("a send_unknown row counts toward today's allowance, so the preview shrinks", async () => {
    await setup({ daily_cap: 3 });
    await addMember("self");
    const first = (await nextLetters(t.repos, NOW)).letters;
    expect(first).toHaveLength(3);
    await t.repos.privacyLetters.record({
      ...first[0],
      state: "failed",
      error_code: "send_unknown",
      queued_at: NOW.toISOString(),
    });
    const next = (await nextLetters(t.repos, NOW)).letters;
    expect(next).toHaveLength(2);
    expect(next.map((l) => l.broker_id)).not.toContain(first[0].broker_id);
    const tomorrow = new Date(2026, 5, 16, 12, 0, 0);
    expect((await nextLetters(t.repos, tomorrow)).letters).toHaveLength(3);
  });
});

describe("dueAtFor", () => {
  it("adds the state law's response days, or 30 for a voluntary letter", () => {
    expect(STATE_LAWS.get("CA")?.response_days).toBe(45);
    expect(dueAtFor("2026-06-01T00:00:00Z", "CA")).toBe("2026-07-16T00:00:00Z");
    expect(DEFAULT_RESPONSE_DAYS).toBe(30);
    expect(dueAtFor("2026-06-01T00:00:00Z", null)).toBe("2026-07-01T00:00:00Z");
  });
});
