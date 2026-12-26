import { afterEach, describe, expect, it } from "vitest";
import { isModuleRemoved, moduleInstalledKey, setModuleInstalled } from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

// All values are invented.
let t: TestDb;
afterEach(() => t.close());

const TABLES = [
  "privacy_members",
  "privacy_settings",
  "privacy_outlook",
  "privacy_letters",
  "privacy_replies",
  "privacy_sightings",
  "privacy_sighting_dismissals",
  "privacy_searches",
  "privacy_imports",
  "privacy_custom_fields",
];

async function count(table: string): Promise<number> {
  const rows = await t.db.select<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`);
  return rows[0].n;
}

describe("module install choice", () => {
  it("is not removed by default, and set/unset round-trips", async () => {
    t = openTestDb();
    expect(await isModuleRemoved(t.repos.bookSettings, "data-brokers")).toBe(false);
    await setModuleInstalled(t.repos.bookSettings, "data-brokers", false);
    expect(await isModuleRemoved(t.repos.bookSettings, "data-brokers")).toBe(true);
    await setModuleInstalled(t.repos.bookSettings, "data-brokers", true);
    expect(await isModuleRemoved(t.repos.bookSettings, "data-brokers")).toBe(false);
  });
});

describe("privacyData.deleteAll", () => {
  it("removes every module row and nothing else", async () => {
    t = openTestDb();
    // A legacy book is at module version 1; catch up so the custom field table exists.
    await t.db.applyModuleSchema?.("data-brokers");
    const m = await t.repos.privacyMembers.create({
      full_name: "Avery Example",
      other_names: [],
      birth_year: 1980,
      addresses: [{ city: "Springfield", state: "NC", street: null, postal_code: null }],
      phones: [],
      emails: ["avery@example.test"],
      relatives: [],
      consent: "self",
    });
    await t.repos.privacySettings.save({
      residence_state: "NC",
      letter_intro: null,
      letter_closing: null,
      disabled_brokers: [],
      enabled_brokers: [],
      include_default_off: true,
      daily_cap: 5,
    });
    await t.repos.privacySettings.setSightings(true, "2026-01-01T00:00:00Z");
    await t.repos.privacyCustomFields.upsert({
      member_id: null,
      key: "case_no",
      label: "Case",
      value: "A1",
    });
    await t.repos.privacyOutlook.upsert({
      connection_id: "conn-test-1",
      address: "me@example.test",
      name: null,
    });
    await t.db.execute(
      `INSERT INTO privacy_searches (member_id, searched_at, hits) VALUES (?, '2026-01-01T00:00:00Z', 0)`,
      [m.id],
    );
    await t.db.execute(
      `INSERT INTO privacy_sightings (member_id, broker_id, url, label, status, first_seen_at, last_seen_at)
       VALUES (?, 'b1', 'https://b1.example.test/x', 'possible', 'seen', '2026-01-01', '2026-01-01')`,
      [m.id],
    );
    await t.db.execute(
      `INSERT INTO privacy_sighting_dismissals
         (member_id, url, broker_id, label, status, first_seen_at, last_seen_at, dismissed_at)
       VALUES (?, 'https://b1.example.test/y', 'b1', 'possible', 'seen', '2026-01-01', '2026-01-01', '2026-01-02')`,
      [m.id],
    );
    await t.db.execute(
      `INSERT INTO privacy_letters (member_id, broker_id, kind, recipient, subject, legal_basis, state)
       VALUES (?, 'b1', 'direct', 'privacy@b1.example.test', 'Request', 'voluntary', 'queued')`,
      [m.id],
    );
    await t.db.execute(
      `INSERT INTO privacy_replies (message_key, letter_id, received_at, sender, subject, category, decided_by, authenticated, excerpt)
       VALUES ('k1', 1, '2026-01-02', 'privacy@b1.example.test', 'Re', 'done', 'rules', 1, 'ok')`,
    );
    await t.db.execute(
      `INSERT INTO privacy_imports (imported_at, report) VALUES ('2026-01-01', '{}')`,
    );
    await t.repos.bookSettings.set("modules.data-brokers.off", true);
    await setModuleInstalled(t.repos.bookSettings, "data-brokers", true);
    await t.repos.bookSettings.set("unrelated.key", 7);
    const acct = await count("accounts");
    expect(await count("privacy_members")).toBe(1);
    expect(await count("privacy_outlook")).toBe(1);
    for (const tb of [
      "privacy_letters",
      "privacy_custom_fields",
      "privacy_replies",
      "privacy_sightings",
      "privacy_sighting_dismissals",
      "privacy_searches",
    ])
      expect(await count(tb), tb).toBe(1);

    await t.repos.privacyData.deleteAll();

    for (const table of TABLES) expect(await count(table), table).toBe(0);
    expect(await count("accounts")).toBe(acct);
    expect(await t.repos.bookSettings.get("unrelated.key")).toBe(7);
    // The legacy off key goes; the choice the user made (installed) stays.
    expect(await t.repos.bookSettings.get("modules.data-brokers.off")).toBeUndefined();
    expect(await t.repos.bookSettings.get(moduleInstalledKey("data-brokers"))).toBe(true);
  });
});
