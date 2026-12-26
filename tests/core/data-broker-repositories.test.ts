import { afterEach, describe, expect, it } from "vitest";
import { isIsoTimestamp } from "../../src/core/privacy/iso-time";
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

describe("privacySightings", () => {
  const row = (memberId: number, over: Record<string, unknown> = {}) => ({
    member_id: memberId,
    broker_id: "spokeo",
    url: "https://spokeo.com/p/zz-1",
    label: "likely" as const,
    status: "seen" as const,
    ...over,
  });
  it("upserts, raises the label, marks missed, sets status and logs searches", async () => {
    t = openTestDb();
    const m = await t.repos.privacyMembers.create({ full_name: "Avery Example", consent: "self" });
    const R = t.repos.privacySightings;
    await R.upsertSeen(row(m.id), "2026-03-01T00:00:00Z");
    await R.upsertSeen(row(m.id, { label: "possible" }), "2026-03-02T00:00:00Z");
    let r = (await R.listFor(m.id))[0];
    expect(r).toMatchObject({
      label: "likely",
      first_seen_at: "2026-03-01T00:00:00Z",
      last_seen_at: "2026-03-02T00:00:00Z",
    });
    await R.upsertSeen(row(m.id, { label: "confirmed" }), "2026-03-03T00:00:00Z");
    expect((await R.list())[0].label).toBe("confirmed");
    expect(await R.markMissed(r.id, "2026-03-04T00:00:00Z")).toBe(1);
    expect(await R.markMissed(r.id, "2026-03-05T00:00:00Z")).toBe(2);
    await expect(R.markMissed(r.id, "not a time")).rejects.toThrow(/at:/);
    await expect(R.markMissed(r.id, "2026-02-30T00:00:00Z")).rejects.toThrow(/at:/);
    expect((await R.listFor(m.id))[0].misses).toBe(2); // the rejected call counted nothing
    await R.setStatus(r.id, "gone");
    await R.upsertSeen(row(m.id, { status: "back" }), "2026-03-06T00:00:00Z");
    r = (await R.listFor(m.id))[0];
    expect(r).toMatchObject({ status: "back", misses: 0 });
    expect(await R.listFor(m.id + 1)).toEqual([]);
    await expect(R.upsertSeen(row(m.id, { label: "sure" as never }), "x")).rejects.toThrow(/label/);
    await expect(R.upsertSeen(row(m.id, { url: "" }), "x")).rejects.toThrow(/url/);
    await R.recordSearch(m.id, "2026-03-01T00:00:00Z", 2, null);
    await R.recordSearch(m.id, "2026-03-07T00:00:00Z", 0, "quota");
    expect(await R.lastSearches()).toEqual([
      expect.objectContaining({ member_id: m.id, hits: 0, error_code: "quota" }),
    ]);
    await expect(R.recordSearch(m.id, "x", -1, null)).rejects.toThrow(/hits/);
  });
});

describe("privacySettings sightings", () => {
  it("defaults off, needs a notice to turn on, and save never touches it", async () => {
    t = openTestDb();
    const S = t.repos.privacySettings;
    expect(await S.sightings()).toEqual({ enabled: false, notice_at: null });
    await expect(S.setSightings(true, null)).rejects.toThrow(/noticeAt/);
    await expect(S.setSightings(true, "yesterday")).rejects.toThrow(/ISO timestamp/);
    await expect(S.setSightings(true, "2026-13-45T00:00:00Z")).rejects.toThrow(/ISO timestamp/);
    await expect(S.setSightings(true, "2026-02-30T00:00:00Z")).rejects.toThrow(/ISO timestamp/);
    expect(await S.sightings()).toEqual({ enabled: false, notice_at: null });
    await S.setSightings(true, "2026-03-01T00:00:00Z");
    expect(await S.sightings()).toEqual({ enabled: true, notice_at: "2026-03-01T00:00:00Z" });
    const stale = {
      ...(await S.get()),
      residence_state: "OR",
      sightings_enabled: false,
      sightings_notice_at: null,
    };
    await S.save(stale as never);
    expect(await S.sightings()).toEqual({ enabled: true, notice_at: "2026-03-01T00:00:00Z" });
    await S.setSightings(false, null);
    expect(await S.sightings()).toEqual({ enabled: false, notice_at: "2026-03-01T00:00:00Z" });
  });
});

describe("isIsoTimestamp", () => {
  it("rejects dates that do not exist on the calendar", () => {
    for (const s of [
      "2026-02-30T00:00:00Z",
      "2026-13-01T00:00:00Z",
      "2027-02-29T00:00:00Z",
      "2026-04-31T10:00:00Z",
      "2026-00-10T10:00:00Z",
      "2026-01-00T10:00:00Z",
      "2026-01-10T24:00:00Z",
      "2026-01-10T10:60:00Z",
      "2026-01-10T10:00:00+25:00",
    ]) {
      expect(isIsoTimestamp(s), s).toBe(false);
    }
  });
  it("rejects text that is not a full timestamp with a zone", () => {
    for (const s of [
      "",
      "yesterday",
      "2026-03-01",
      "2026-03-01T00:00:00",
      "2026-03-01 00:00:00Z",
    ]) {
      expect(isIsoTimestamp(s), s).toBe(false);
    }
  });
  it("accepts valid timestamps, leap days, offsets and fractional seconds", () => {
    for (const s of [
      "2026-03-01T00:00:00Z",
      "2028-02-29T12:30:45Z",
      "2026-12-31T23:59:59Z",
      "2026-06-15T08:00:00+05:30",
      "2026-06-15T08:00:00-08:00",
      "2026-06-15T08:00:00.123Z",
      "2026-06-15T08:00:00.123456-07:00",
    ]) {
      expect(isIsoTimestamp(s), s).toBe(true);
    }
  });
});

describe("privacy letter templates and custom fields", () => {
  it("round-trips the templates and a field, refuses a bad template naming the field", async () => {
    t = openTestDb({ newBook: true, modules: ["data-brokers"] });
    const d = await t.repos.privacySettings.get();
    expect(d.letter_subject_template).toBeNull();
    const s = await t.repos.privacySettings.save({
      ...d,
      letter_subject_template: "Removal for {name}",
      letter_body_template: "{request}\n\n{signer}",
    });
    expect(s.letter_subject_template).toBe("Removal for {name}");
    expect(s.letter_body_template).toBe("{request}\n\n{signer}");
    await expect(
      t.repos.privacySettings.save({ ...s, letter_body_template: "{request} {request}" }),
    ).rejects.toThrow(/letter_body_template.*exactly once/);
    const f = await t.repos.privacyCustomFields.upsert({
      member_id: null,
      key: "case_no",
      label: "Case",
      value: "A-1",
    });
    expect(await t.repos.privacyCustomFields.list()).toEqual([
      { id: f.id, member_id: null, key: "case_no", label: "Case", value: "A-1", sort_order: 0 },
    ]);
    // a field key now exists, so a template may use it
    await t.repos.privacySettings.save({ ...s, letter_body_template: "{request}\n{case_no}" });
  });
});
