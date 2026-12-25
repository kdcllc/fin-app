import { afterEach, describe, expect, it } from "vitest";
import {
  CATALOG_SOURCE_URL,
  CatalogRefreshError,
  applyCatalogRefresh,
  planCatalogRefresh,
  refreshCatalog,
  type CatalogOverlayRow,
  type CatalogRefreshRecord,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

// Invented brokers only (CLAUDE.md rule 6): .test domains and made-up names.

let t: TestDb;
afterEach(() => {
  t?.close();
  t = undefined as unknown as TestDb;
});

const row = (over: Partial<CatalogOverlayRow> = {}): CatalogOverlayRow => ({
  id: "alpha-test",
  name: "Alpha Registry Co",
  domain: "alpha.test",
  kind: "registered_broker",
  privacy_email: "privacy@alpha.test",
  opt_out_url: "https://alpha.test/optout",
  mail_domain: null,
  tier: "other",
  default_off: false,
  hurdles: ["captcha", "email_link"],
  aliases: ["alpha-sister.test"],
  status: "active",
  updated_at: "2026-12-24T10:00:00.000Z",
  ...over,
});

const record = (over: Partial<Omit<CatalogRefreshRecord, "id">> = {}) => ({
  applied_at: "2026-12-24T10:00:00.000Z",
  source_url: CATALOG_SOURCE_URL,
  registry_dates: { ca: "2026-12-01", or: "2026-12-02", tx: "2026-12-03" },
  added: 1,
  removed: 0,
  changed: 0,
  reactivated: 0,
  unchanged: 5,
  skipped: 2,
  ...over,
});

async function counts(): Promise<{ rows: number; refreshes: number }> {
  const a = await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM privacy_catalog_brokers");
  const b = await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM privacy_catalog_refreshes");
  return { rows: a[0].n, refreshes: b[0].n };
}

describe("privacy catalog repo", () => {
  it("starts empty", async () => {
    t = openTestDb();
    expect(await t.repos.privacyCatalog.list()).toEqual([]);
    expect(await t.repos.privacyCatalog.lastRefresh()).toBeNull();
  });

  it("round-trips rows including the JSON columns and nulls", async () => {
    t = openTestDb();
    const full = row();
    const bare = row({
      id: "beta-test",
      name: "Beta Data Ltd",
      domain: "beta.test",
      privacy_email: null,
      opt_out_url: null,
      mail_domain: "mail.beta-host.test",
      hurdles: [],
      aliases: [],
      default_off: true,
      status: "unregistered",
    });
    await t.repos.privacyCatalog.applyRefresh([bare, full], record());
    expect(await t.repos.privacyCatalog.list()).toEqual([full, bare]);
  });

  it("upserts an existing row and keeps one row per id", async () => {
    t = openTestDb();
    await t.repos.privacyCatalog.applyRefresh([row()], record());
    const changed = row({ privacy_email: "new@alpha.test", status: "unregistered" });
    await t.repos.privacyCatalog.applyRefresh([changed], record({ changed: 1 }));
    expect(await t.repos.privacyCatalog.list()).toEqual([changed]);
  });

  it("lastRefresh returns the newest record with its dates", async () => {
    t = openTestDb();
    await t.repos.privacyCatalog.applyRefresh([row()], record({ added: 1 }));
    await t.repos.privacyCatalog.applyRefresh(
      [],
      record({ applied_at: "2026-12-25T10:00:00.000Z", added: 0, removed: 3 }),
    );
    const last = await t.repos.privacyCatalog.lastRefresh();
    expect(last).toMatchObject({
      applied_at: "2026-12-25T10:00:00.000Z",
      removed: 3,
      registry_dates: { ca: "2026-12-01", or: "2026-12-02", tx: "2026-12-03" },
    });
    expect(last?.id).toBe(2);
  });

  it("is atomic: a row that breaks a CHECK rolls back every row and the record", async () => {
    t = openTestDb();
    await t.repos.privacyCatalog.applyRefresh([row()], record());
    const before = await counts();
    const bad = row({ id: "gamma-test", domain: "gamma.test", tier: "bogus" as never });
    await expect(
      t.repos.privacyCatalog.applyRefresh(
        [row({ id: "delta-test", domain: "delta.test" }), bad],
        record({ added: 2 }),
      ),
    ).rejects.toThrow();
    expect(await counts()).toEqual(before);
    expect((await t.repos.privacyCatalog.list()).map((r) => r.id)).toEqual(["alpha-test"]);
  });

  it("rejects an over-long mailbox and an empty domain at the database", async () => {
    t = openTestDb();
    await expect(
      t.repos.privacyCatalog.applyRefresh(
        [row({ privacy_email: `${"a".repeat(320)}@x.test` })],
        record(),
      ),
    ).rejects.toThrow();
    await expect(
      t.repos.privacyCatalog.applyRefresh([row({ domain: "" })], record()),
    ).rejects.toThrow();
    expect(await counts()).toEqual({ rows: 0, refreshes: 0 });
  });

  it("surfaces a stored row that no longer parses instead of dropping it", async () => {
    t = openTestDb();
    await t.db.execute(
      `INSERT INTO privacy_catalog_brokers
         (id, name, domain, kind, tier, default_off, hurdles, aliases, status, updated_at)
       VALUES ('broken-test', 'Broken Co', 'broken.test', 'registered_broker', 'other', 0,
               'not json', '[]', 'active', '2026-12-24T10:00:00.000Z')`,
    );
    await expect(t.repos.privacyCatalog.list()).rejects.toThrow(/hurdles/);
    await t.db.execute(
      "UPDATE privacy_catalog_brokers SET hurdles = '[]', mail_domain = 'Not A Host'",
    );
    await expect(t.repos.privacyCatalog.list()).rejects.toThrow();
  });

  it("surfaces a stored refresh record with a bad dates column", async () => {
    t = openTestDb();
    await t.db.execute(
      `INSERT INTO privacy_catalog_refreshes
         (applied_at, source_url, registry_dates, added, removed, changed, reactivated, unchanged, skipped)
       VALUES ('2026-12-24T10:00:00.000Z', 'https://x.test', '{"ca":"a"}', 0, 0, 0, 0, 0, 0)`,
    );
    await expect(t.repos.privacyCatalog.lastRefresh()).rejects.toThrow(/registry_dates/);
  });
});

describe("catalog refresh contract", () => {
  it("exports every contract name from the core barrel", () => {
    expect(CATALOG_SOURCE_URL.startsWith("https://")).toBe(true);
    expect(new CatalogRefreshError("shape", "x").code).toBe("shape");
    expect(typeof planCatalogRefresh).toBe("function");
    expect(typeof applyCatalogRefresh).toBe("function");
    expect(typeof refreshCatalog).toBe("function");
  });
});
