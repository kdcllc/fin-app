import { afterEach, describe, expect, it } from "vitest";
import { openTestDb, type TestDb } from "../support/test-db";

// All values are invented: .test domains, 555-01xx phones.
let t: TestDb;
afterEach(() => t.close());

const member = (over: Record<string, unknown> = {}) => ({
  full_name: "Avery Example",
  other_names: ["Avery Q Example"],
  birth_year: 1980,
  addresses: [{ city: "Springfield", state: "NC", street: null, postal_code: null }],
  phones: ["555-0101"],
  emails: ["avery@example.test"],
  relatives: [],
  consent: "self" as const,
  ...over,
});

describe("privacyMembers", () => {
  it("creates, updates, archives and lists", async () => {
    t = openTestDb();
    const m = await t.repos.privacyMembers.create(member());
    expect(m.addresses[0].city).toBe("Springfield");
    expect(m.archived).toBe(false);
    const u = await t.repos.privacyMembers.update(m.id, member({ full_name: "Avery Sample" }));
    expect(u.full_name).toBe("Avery Sample");
    await t.repos.privacyMembers.archive(m.id);
    expect(await t.repos.privacyMembers.list()).toHaveLength(0);
    expect(await t.repos.privacyMembers.list(true)).toHaveLength(1);
  });

  it("refuses a bad field with a message naming the field, not the value", async () => {
    t = openTestDb();
    const secret = "9999";
    let msg = "";
    try {
      await t.repos.privacyMembers.create(member({ birth_year: secret }));
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain("birth_year");
    expect(msg).not.toContain(secret);
    await expect(t.repos.privacyMembers.create(member({ full_name: "  " }))).rejects.toThrow(
      /full_name/,
    );
    await expect(t.repos.privacyMembers.create(member({ consent: "maybe" }))).rejects.toThrow(
      /consent/,
    );
  });
});

describe("privacySettings", () => {
  it("returns defaults with no row, then saves", async () => {
    t = openTestDb();
    const d = await t.repos.privacySettings.get();
    expect(d.daily_cap).toBe(10);
    expect(d.include_default_off).toBe(true);
    expect(d.residence_state).toBeNull();
    const s = await t.repos.privacySettings.save({
      ...d,
      residence_state: "CA",
      daily_cap: 3,
      disabled_brokers: ["some-broker"],
      letter_intro: "Thank you for your help.",
    });
    expect(s.daily_cap).toBe(3);
    expect(s.disabled_brokers).toEqual(["some-broker"]);
    expect(s.letter_intro).toBe("Thank you for your help.");
  });

  it("refuses a cap outside 1-50, a bad state and unsafe wording", async () => {
    t = openTestDb();
    const d = await t.repos.privacySettings.get();
    await expect(t.repos.privacySettings.save({ ...d, daily_cap: 0 })).rejects.toThrow(/daily_cap/);
    await expect(t.repos.privacySettings.save({ ...d, daily_cap: 51 })).rejects.toThrow(
      /daily_cap/,
    );
    await expect(t.repos.privacySettings.save({ ...d, residence_state: "ca" })).rejects.toThrow(
      /residence_state/,
    );
    await expect(
      t.repos.privacySettings.save({ ...d, letter_intro: "see http://x.example.test" }),
    ).rejects.toThrow(/letter_intro/);
  });
});

describe("privacyLetters", () => {
  it("records, updates the same row on resend and counts sent per day", async () => {
    t = openTestDb();
    const m = await t.repos.privacyMembers.create(member());
    const base = {
      member_id: m.id,
      broker_id: "broker-a",
      recipient: "privacy@example.test",
      subject: "Subject",
      legal_basis: "voluntary" as const,
      law_state: null,
    };
    await t.repos.privacyLetters.record({ ...base, state: "failed", error_code: "send_unknown" });
    const sentAt = new Date(2026, 5, 15, 12, 0, 0).toISOString();
    const r = await t.repos.privacyLetters.record({ ...base, state: "sent", sent_at: sentAt });
    expect(r.state).toBe("sent");
    expect(r.error_code).toBeNull();
    expect(await t.repos.privacyLetters.list()).toHaveLength(1);
    expect(await t.repos.privacyLetters.sentCountOn("2026-06-15")).toBe(1);
    expect(await t.repos.privacyLetters.sentCountOn("2026-06-16")).toBe(0);
    await expect(
      t.repos.privacyLetters.record({ ...base, state: "sent", sent_at: null }),
    ).rejects.toThrow(/sent_at/);
  });
});

describe("privacyLetters cap and claims", () => {
  const baseOf = (member_id: number, broker_id = "broker-a") => ({
    member_id,
    broker_id,
    recipient: "privacy@example.test",
    subject: "Subject [ref 0123456789]",
    legal_basis: "voluntary" as const,
    law_state: null,
  });
  const noon = new Date(2026, 5, 15, 12, 0, 0).toISOString();

  it("B1: counts send_unknown rows by their queued day, and nothing else that failed or queued", async () => {
    t = openTestDb();
    const m = await t.repos.privacyMembers.create(member());
    const L = t.repos.privacyLetters;
    await L.record({
      ...baseOf(m.id, "a"),
      state: "failed",
      error_code: "send_unknown",
      queued_at: noon,
    });
    await L.record({
      ...baseOf(m.id, "b"),
      state: "failed",
      error_code: "offline",
      queued_at: noon,
    });
    await L.record({ ...baseOf(m.id, "c"), state: "queued", queued_at: noon });
    await L.record({ ...baseOf(m.id, "d"), state: "sent", sent_at: noon, queued_at: noon });
    expect(await L.sentCountOn("2026-06-15")).toBe(2);
    expect(await L.sentCountOn("2026-06-16")).toBe(0);
  });

  it("records a reminder beside its direct letter and keeps them apart", async () => {
    t = openTestDb();
    const m = await t.repos.privacyMembers.create(member());
    const L = t.repos.privacyLetters;
    const d = await L.record({ ...baseOf(m.id), state: "sent", sent_at: noon });
    const r = await L.record({
      ...baseOf(m.id),
      kind: "reminder",
      state: "failed",
      error_code: "offline",
    });
    expect(d.kind).toBe("direct");
    expect(r.kind).toBe("reminder");
    expect(r.id).not.toBe(d.id);
    expect((await L.list()).map((x) => x.state)).toEqual(["sent", "failed"]);
  });

  it("B8: a batch claim inserts only when no row exists and never overwrites", async () => {
    t = openTestDb();
    const m = await t.repos.privacyMembers.create(member());
    const L = t.repos.privacyLetters;
    expect(await L.claim({ ...baseOf(m.id), state: "queued" })).toBe(true);
    expect(await L.claim({ ...baseOf(m.id), state: "queued" })).toBe(false);
    await L.record({ ...baseOf(m.id), state: "sent", sent_at: noon });
    expect(await L.claim({ ...baseOf(m.id), state: "queued" })).toBe(false);
    expect((await L.list())[0].state).toBe("sent");
    expect(await L.claim({ ...baseOf(m.id), kind: "reminder", state: "queued" })).toBe(true);
  });

  it("B8: a send-again claim needs the state the owner saw and never takes a sent row", async () => {
    t = openTestDb();
    const m = await t.repos.privacyMembers.create(member());
    const L = t.repos.privacyLetters;
    const row = await L.record({ ...baseOf(m.id), state: "failed", error_code: "send_unknown" });
    const input = { ...baseOf(m.id), state: "queued" as const };
    expect(await L.claimAgain(row.id, "queued", input)).toBe(false);
    expect(await L.claimAgain(row.id, "failed", input)).toBe(true);
    expect((await L.list())[0]).toMatchObject({ state: "queued", error_code: null });
    expect(await L.claimAgain(row.id, "failed", input)).toBe(false);
    expect(await L.claimAgain(row.id, "queued", input)).toBe(true);
    await L.record({ ...baseOf(m.id), state: "sent", sent_at: noon });
    expect(await L.claimAgain(row.id, "sent", input)).toBe(false);
  });
});

describe("privacyReplies and replies_checked_at", () => {
  const input = (key: string, at = "2026-03-01T00:00:00Z") => ({
    message_key: key,
    letter_id: null,
    broker_id: null,
    received_at: at,
    sender: "a@example.test",
    subject: "s",
    category: "done" as const,
    decided_by: "rules" as const,
    authenticated: true,
    link_url: null,
    excerpt: "e",
  });
  it("stores a message once, lists newest first, finds by letter and marks handled", async () => {
    t = openTestDb();
    const R = t.repos.privacyReplies;
    expect(await R.insertIfNew(input("k1", "2026-03-01T00:00:00Z"))).toBe(true);
    expect(await R.insertIfNew({ ...input("k1"), subject: "changed" })).toBe(false);
    expect(await R.insertIfNew(input("k2", "2026-03-02T00:00:00Z"))).toBe(true);
    const all = await R.list();
    expect(all.map((x) => x.message_key)).toEqual(["k2", "k1"]);
    expect(all[1].subject).toBe("s");
    expect(all[0].authenticated).toBe(true);
    expect(await R.forLetter(99)).toEqual([]);
    await R.markHandled(all[0].id, "2026-03-03T00:00:00Z");
    expect((await R.list())[0].handled_at).toBe("2026-03-03T00:00:00Z");
    await expect(R.insertIfNew({ ...input("k3"), excerpt: "x".repeat(2001) })).rejects.toThrow();
  });
  it("reads and writes replies_checked_at, and saving settings keeps it", async () => {
    t = openTestDb();
    const S = t.repos.privacySettings;
    expect(await S.repliesCheckedAt()).toBeNull();
    await S.setRepliesCheckedAt("2026-03-01T00:00:00Z");
    expect(await S.repliesCheckedAt()).toBe("2026-03-01T00:00:00Z");
    await S.save({ ...(await S.get()), residence_state: "OR" });
    expect(await S.repliesCheckedAt()).toBe("2026-03-01T00:00:00Z");
  });
});

describe("privacyOutlook", () => {
  it("upserts, stores a token, clears it on a new connection and removes", async () => {
    t = openTestDb();
    const o = t.repos.privacyOutlook;
    expect(await o.get()).toBeNull();
    await o.upsert({ connection_id: "c1", address: "me@example.test", name: null });
    await o.setToken("c1", "tok");
    expect(await o.tokenFor("c1")).toBe("tok");
    await o.upsert({ connection_id: "c1", address: "me@example.test", name: "Me" });
    expect(await o.tokenFor("c1")).toBe("tok");
    await o.upsert({ connection_id: "c2", address: "me@example.test", name: "Me" });
    expect((await o.get())?.refresh_token).toBeNull();
    await o.remove();
    expect(await o.get()).toBeNull();
  });
});
