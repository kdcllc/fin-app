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
