import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  activeCatalog,
  applyCatalogRefresh,
  applyCatalogRefreshDetailed,
  BROKER_CATALOG,
  CatalogRefreshError,
  loadActiveCatalog,
  planCatalogRefresh,
  refreshCatalog,
  unregisteredIds,
  type CatalogOverlayRow,
} from "../../src/core";
import { catalogClashes } from "../../src/core/privacy/data-broker-catalog-refresh";
import type { CatalogChange, CatalogRefreshPlan } from "../../src/core";
import { identifyBroker } from "../../src/core/privacy/data-broker-replies";
import {
  composeReminder,
  emailBrokersOn,
  nextLetters,
} from "../../src/core/privacy/data-broker-queue";
import { sendNextLetters } from "../../src/core";
import type { Broker } from "../../src/core/privacy/data-broker-types";
import { openTestDb, type TestDb } from "../support/test-db";

// Invented brokers only (CLAUDE.md rule 6): .test domains and made-up names. The fixture is
// written from scratch; nothing here was fetched from the real upstream list.

const FIXTURE = readFileSync("tests/fixtures/data-brokers/upstream-brokers.json", "utf8");
const NOW = new Date("2026-12-24T10:00:00.000Z");

let t: TestDb;
afterEach(async () => {
  // Leave the module-level active catalog as the shipped list for every other test.
  t?.close();
  t = undefined as unknown as TestDb;
  const fresh = openTestDb();
  await loadActiveCatalog(fresh.repos);
  fresh.close();
});

const mk = (id: string, over: Partial<Broker> = {}): Broker => ({
  id,
  name: `${id} name`,
  domain: `${id}.test`,
  kind: "registered_broker",
  privacy_email: `privacy@${id}.test`,
  opt_out_url: null,
  hurdles: [],
  tier: "other",
  default_off: false,
  mail_domain: null,
  aliases: [],
  ...over,
});

const CURRENT: Broker[] = [
  mk("pp-one", {
    kind: "people_search",
    tier: "people_search",
    privacy_email: "legal@pp-one.test",
  }),
  mk("pp-gone", { kind: "people_search", tier: "people_search" }),
  mk("same-co"),
  mk("chg-co", { privacy_email: "old@chg-co.test" }),
  mk("gone-co"),
  mk("multi-co"),
  mk("back-co"),
];
const GONE = new Set(["back-co"]);

const plan = (body = FIXTURE) => planCatalogRefresh(body, CURRENT, GONE, NOW);
const outcomeOf = (p: ReturnType<typeof plan>, id: string) =>
  p.outcomes.find((o) => o.upstream_id === id)!;

const rowsBody = (rows: Record<string, unknown>): string =>
  JSON.stringify({
    brokers: rows,
    sources: { ca: { captured: "c" }, or: { captured: "o" }, tx: { captured: "t" } },
  });
const reg = (over: Record<string, unknown>) => ({
  name: "Row Co",
  source: "texas registry",
  ...over,
});

describe("planCatalogRefresh row naming two brokers", () => {
  it("applies the email to the owning broker only; both reactivate; one outcome for the row", () => {
    const cur = [mk("a-co"), mk("b-co")];
    const body = rowsBody({
      both: reg({ website: "a-co.test; b-co.test", email: "privacy@a-co.test" }),
    });
    const p = planCatalogRefresh(body, cur, new Set(["a-co", "b-co"]), NOW);
    expect(p.outcomes).toHaveLength(1);
    expect(p.outcomes[0].outcome).toBe("reactivated");
    const byId = new Map(p.changes.map((c) => [c.broker_id, c]));
    expect(byId.get("a-co")?.kind).toBe("reactivated");
    expect(byId.get("b-co")?.kind).toBe("reactivated");
    expect(byId.get("a-co")?.after?.privacy_email).toBe("privacy@a-co.test");
    expect(byId.get("b-co")?.after?.privacy_email).toBe("privacy@b-co.test");
  });
});

describe("planCatalogRefresh outcomes", () => {
  it("gives every registry row exactly one outcome and the counts reconcile", () => {
    const p = plan();
    const total = Object.keys(JSON.parse(FIXTURE).brokers).length;
    expect(p.outcomes).toHaveLength(17);
    expect(new Set(p.outcomes.map((o) => o.upstream_id)).size).toBe(17);
    const c = p.counts;
    expect(c.added + c.changed + c.reactivated + c.unchanged + c.merged + c.skipped).toBe(
      p.outcomes.length,
    );
    expect(c).toMatchObject({ added: 5, changed: 1, reactivated: 1, unchanged: 3, merged: 1 });
    expect(c.skipped).toBe(6);
    expect(c.removed).toBe(p.changes.filter((x) => x.kind === "removed").length);
    expect(c.not_registry).toBe(3);
    expect(p.outcomes.length + c.not_registry).toBe(total);
  });

  it("handles multi-site websites: matches any current host, adds with the first valid host", () => {
    const p = plan();
    expect(outcomeOf(p, "multi-1")).toMatchObject({ outcome: "unchanged", broker_id: "multi-co" });
    expect(p.changes.some((c) => c.kind === "removed" && c.broker_id === "multi-co")).toBe(false);
    expect(outcomeOf(p, "multi-2")).toMatchObject({
      outcome: "added",
      broker_id: "multi-two-test",
    });
    const q = planCatalogRefresh(
      rowsBody({
        x: reg({ website: ";; n/a ;", email: "a@x.test" }),
        y: reg({ website: "y-co.test", email: "a@y-co.test" }),
      }),
      [mk("y-co")],
      new Set(),
      NOW,
    );
    expect(outcomeOf(q, "x").reason).toBe("bad_domain");
  });

  it("keeps the current opt-out url unless a valid differing one arrives", () => {
    const cur = [mk("keep-co", { opt_out_url: "https://keep-co.test/out" })];
    const run = (rights: unknown) =>
      planCatalogRefresh(
        rowsBody({
          k: reg({ website: "keep-co.test", email: "privacy@keep-co.test", rights_url: rights }),
        }),
        cur,
        new Set(),
        NOW,
      );
    for (const r of [
      "",
      undefined,
      "https://other-host.test/x",
      "http://keep-co.test/out2",
      "  https://keep-co.test/out  ",
    ]) {
      const p = run(r);
      expect(p.changes.filter((c) => c.kind === "changed")).toHaveLength(0);
      expect(outcomeOf(p, "k").outcome).toBe("unchanged");
    }
    const ok = run("https://keep-co.test/new");
    expect(ok.changes[0]).toMatchObject({ kind: "changed" });
    expect(ok.changes[0].after!.opt_out_url).toBe("https://keep-co.test/new");
  });

  it("keeps the current mailbox when the upstream email is empty", () => {
    const cur = [mk("mb-co", { opt_out_url: "https://mb-co.test/o" })];
    const p = planCatalogRefresh(
      rowsBody({
        k: reg({ website: "mb-co.test", email: "", rights_url: "https://mb-co.test/o" }),
      }),
      cur,
      new Set(),
      NOW,
    );
    expect(outcomeOf(p, "k").outcome).toBe("unchanged");
  });

  it("reactivates every current broker a site's hosts name, not only the first", () => {
    const cur = [mk("a-co"), mk("b-co")];
    const p = planCatalogRefresh(
      rowsBody({ both: reg({ website: "a-co.test; b-co.test" }) }),
      cur,
      new Set(["a-co", "b-co"]),
      NOW,
    );
    const back = p.changes.filter((c) => c.kind === "reactivated").map((c) => c.broker_id);
    expect(back.sort()).toEqual(["a-co", "b-co"]);
  });

  it("keeps the mailbox of a matched broker when the upstream email is only whitespace", () => {
    const cur = [mk("ws-co", { opt_out_url: null })];
    const p = planCatalogRefresh(
      rowsBody({ k: reg({ website: "ws-co.test", email: "   \t " }) }),
      cur,
      new Set(),
      NOW,
    );
    expect(outcomeOf(p, "k")).toMatchObject({ outcome: "unchanged", broker_id: "ws-co" });
    expect(outcomeOf(p, "k").reason).toBeNull();
    expect(p.changes.filter((c) => c.kind !== "removed")).toHaveLength(0);
  });

  it("treats a padded, upper-case upstream email as the same mailbox", () => {
    const cur = [mk("pad-co")];
    const p = planCatalogRefresh(
      rowsBody({ k: reg({ website: "pad-co.test", email: "  PRIVACY@Pad-Co.test  " }) }),
      cur,
      new Set(),
      NOW,
    );
    expect(outcomeOf(p, "k").outcome).toBe("unchanged");
  });

  it("reads registry dates and counts other sources per source value", () => {
    const p = plan();
    expect(p.registry_dates).toEqual({ ca: "2026-12-19", or: "2026-12-20", tx: "2026-12-18" });
    expect(p.not_registry).toEqual([
      { source: "reported broker", count: 2 },
      { source: "platform", count: 1 },
    ]);
  });

  it("adds new brokers with the shipped id convention and safe defaults", () => {
    const p = plan();
    const a = p.changes.find((c) => c.broker_id === "alpha-data-test")!;
    expect(a).toMatchObject({ kind: "added", default_selected: true, mailbox_off_domain: false });
    expect(a.broker).toMatchObject({
      kind: "registered_broker",
      tier: "other",
      default_off: true,
      hurdles: [],
      aliases: [],
      domain: "alpha-data.test",
      privacy_email: "privacy@alpha-data.test",
      opt_out_url: "https://alpha-data.test/optout",
    });
    expect(p.changes.find((c) => c.broker_id === "beta-info-test")!.broker!.privacy_email).toBe(
      "privacy@beta-info.test",
    );
  });

  it("carries the registry's state on changes that come from an upstream row", () => {
    const body = rowsBody({
      "ca-new": reg({
        name: "Ca New",
        source: "california registry",
        website: "ca-new.test",
        email: "privacy@ca-new.test",
      }),
      "or-new": reg({
        name: "Or New",
        source: "oregon registry",
        website: "or-new.test",
        email: "privacy@or-new.test",
      }),
      "tx-chg": reg({ website: "chg-co.test", email: "new@chg-co.test" }),
    });
    const p = planCatalogRefresh(
      body,
      [mk("chg-co", { privacy_email: "old@chg-co.test" }), mk("gone-co")],
      new Set(),
      NOW,
    );
    const byId = (id: string) => p.changes.find((c) => c.broker_id === id)!;
    expect(byId("ca-new-test").state).toBe("CA");
    expect(byId("or-new-test").state).toBe("OR");
    expect(byId("chg-co").state).toBe("TX");
    // A removal has no upstream row, so no state.
    expect(byId("gone-co").kind).toBe("removed");
    expect(byId("gone-co").state).toBeUndefined();
  });

  it("flags a mailbox on another domain", () => {
    const g = plan().changes.find((c) => c.broker_id === "gamma-co-test")!;
    expect(g.mailbox_off_domain).toBe(true);
    expect(g.broker!.mail_domain).toBe("mail-gamma.test");
  });

  it("notes an unreadable mailbox but still adds a broker with another channel", () => {
    const o = outcomeOf(plan(), "theta");
    expect(o.outcome).toBe("added");
    expect(o.reason).toBe("email_invalid");
    const b = plan().changes.find((c) => c.broker_id === "theta-test")!.broker!;
    expect(b.privacy_email).toBeNull();
    expect(b.opt_out_url).toBe("https://theta.test/rights");
  });

  it.each([
    ["delta", "skipped", "duplicate_domain"],
    ["zeta", "skipped", "bad_domain"],
    ["eta", "skipped", "no_channel"],
    ["iota", "skipped", "duplicate_mailbox"],
    ["kappa", "skipped", "id_too_long"],
    ["lambda", "skipped", "invalid_broker"],
  ])("row %s is %s with reason %s", (id, outcome, reason) => {
    const o = outcomeOf(plan(), id);
    expect(o.outcome).toBe(outcome);
    expect(o.reason).toContain(reason);
    expect(o.broker_id).toBeNull();
  });

  it("names the merge target and does not convert a same_as row", () => {
    const p = plan();
    expect(outcomeOf(p, "epsilon")).toMatchObject({ outcome: "merged", reason: "same_as alpha" });
    expect(p.changes.some((c) => c.broker_id.startsWith("epsilon"))).toBe(false);
  });

  it("never changes a people-search broker, and never removes one", () => {
    const p = plan();
    expect(outcomeOf(p, "pp-one").outcome).toBe("unchanged");
    expect(p.changes.some((c) => c.broker_id === "pp-one" || c.broker_id === "pp-gone")).toBe(
      false,
    );
  });

  it("detects a contact change (unticked), a reactivation (ticked) and a removal (ticked)", () => {
    const p = plan();
    const chg = p.changes.find((c) => c.broker_id === "chg-co")!;
    expect(chg).toMatchObject({ kind: "changed", default_selected: false });
    expect(chg.before!.privacy_email).toBe("old@chg-co.test");
    expect(chg.after!.privacy_email).toBe("new-box@chg-co.test");
    expect(chg.broker).toMatchObject({ id: "chg-co", name: "chg-co name" });
    expect(p.changes.find((c) => c.broker_id === "back-co")).toMatchObject({
      kind: "reactivated",
      default_selected: true,
    });
    expect(p.changes.find((c) => c.broker_id === "gone-co")).toMatchObject({
      kind: "removed",
      default_selected: true,
      broker: null,
      after: null,
    });
    expect(p.changes.filter((c) => c.kind === "removed")).toHaveLength(1);
  });

  it("sees a change that only moves mail_domain", () => {
    const cur = [mk("mm", { privacy_email: "a@mx.mm-host.test", mail_domain: "mm-host.test" })];
    const body = rowsBody({
      mm: reg({ website: "mm.test", email: "a@mx.mm-host.test" }),
    });
    const p = planCatalogRefresh(body, cur, new Set(), NOW);
    expect(p.changes[0]).toMatchObject({ kind: "changed", mailbox_off_domain: true });
    expect(p.changes[0].after!.mail_domain).toBe("mx.mm-host.test");
  });

  it("skips a malformed row with a reason and never throws for the whole plan", () => {
    const body = rowsBody({
      a: reg({ website: 42, email: "x@a.test" }),
      b: reg({ website: "b.test", email: "has space@b.test" }),
      c: reg({
        website: "c.test",
        email: "privacy@c.test",
        rights_url: "https://elsewhere.test/x",
      }),
      d: reg({ website: "d.test", email: ["x"], rights_url: { u: 1 } }),
      e: "not an object",
      f: reg({ name: 7, website: "f.test", email: "privacy@f.test" }),
      g: reg({ website: "ht!tp://g g", email: "privacy@g.test" }),
    });
    const cur = [mk("k1"), mk("k2"), mk("k3")];
    const p = planCatalogRefresh(body, cur, new Set(), NOW);
    expect(outcomeOf(p, "a").reason).toBe("bad_domain");
    expect(outcomeOf(p, "b").reason).toBe("no_channel,email_invalid");
    expect(outcomeOf(p, "c")).toMatchObject({ outcome: "added", reason: "rights_url_ignored" });
    expect(outcomeOf(p, "d").outcome).toBe("skipped");
    expect(outcomeOf(p, "f").outcome).toBe("added");
    expect(outcomeOf(p, "g").reason).toBe("bad_domain");
    expect(p.not_registry).toEqual([{ source: "(no source)", count: 1 }]);
  });

  it("caps and cleans upstream names", () => {
    const body = rowsBody({
      n: reg({
        name: `  Evil\u0000 <b>Co</b>${"z".repeat(400)}`,
        website: "n.test",
        email: "p@n.test",
      }),
    });
    const p = planCatalogRefresh(body, [mk("k1")], new Set(), NOW);
    const name = p.changes[0].name;
    expect(name.length).toBe(300);
    expect(name).not.toContain("\u0000");
  });
});

describe("planCatalogRefresh refusals", () => {
  it.each([
    ["not json", "{nope", "shape"],
    ["an array", "[]", "shape"],
    ["no brokers", JSON.stringify({ sources: {} }), "shape"],
    ["brokers a list", JSON.stringify({ brokers: [], sources: {} }), "shape"],
    ["no ca", JSON.stringify({ brokers: {}, sources: { or: {}, tx: {} } }), "missing_registry"],
    ["no tx", JSON.stringify({ brokers: {}, sources: { ca: {}, or: {} } }), "missing_registry"],
  ])("%s -> %s", (_n, body, code) => {
    try {
      plan(body);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(CatalogRefreshError);
      expect((e as CatalogRefreshError).code).toBe(code);
    }
  });

  it("refuses a list below half of the registered brokers (too_small) and writes nothing", async () => {
    t = openTestDb();
    await loadActiveCatalog(t.repos);
    const registered = BROKER_CATALOG.filter((b) => b.kind === "registered_broker");
    const half = registered.slice(0, Math.floor(registered.length / 2) - 1);
    const rows = Object.fromEntries(
      half.map((b, i) => [`r${i}`, reg({ website: b.domain, email: b.privacy_email ?? "" })]),
    );
    await expect(refreshCatalog(t.repos, async () => rowsBody(rows), NOW)).rejects.toMatchObject({
      code: "too_small",
    });
    expect(await t.repos.privacyCatalog.list()).toEqual([]);
    expect(await t.repos.privacyCatalog.lastRefresh()).toBeNull();
  });
});

// A plan against a small slice of the shipped catalog, so it can be applied to a temp book.
const slice = () => {
  const reg1 = BROKER_CATALOG.filter(
    (b) => b.kind === "registered_broker" && b.privacy_email && b.mail_domain === null,
  );
  const people = BROKER_CATALOG.find((b) => b.kind === "people_search")!;
  return { chg: reg1[0], gone: reg1[1], people, current: [reg1[0], reg1[1], people] };
};
const sliceBody = (s: ReturnType<typeof slice>, extra: Record<string, unknown> = {}) =>
  rowsBody({
    chg: reg({ website: s.chg.domain, email: `moved@${s.chg.domain}` }),
    pp: reg({ website: s.people.domain, email: "other-box@" + s.people.domain }),
    fresh: reg({ website: "fresh-one.test", email: "privacy@fresh-one.test", name: "Fresh One" }),
    ...extra,
  });

describe("applyCatalogRefresh", () => {
  const settingsOf = async () => JSON.stringify(await t.repos.privacySettings.get());

  it("writes only the selected changes, leaves people-search and settings alone", async () => {
    t = openTestDb();
    const s = slice();
    const p = planCatalogRefresh(sliceBody(s), s.current, new Set(), NOW);
    expect(p.changes.map((c) => c.kind).sort()).toEqual(["added", "changed", "removed"]);
    const before = await settingsOf();
    const rec = await applyCatalogRefresh(t.repos, p, new Set(["fresh-one-test"]), NOW);
    expect(rec).toMatchObject({ added: 1, removed: 0, changed: 0, reactivated: 0, unchanged: 1 });
    expect(rec.skipped).toBe(0);
    expect(rec.source_url).toContain("brokers.json");
    const rows = await t.repos.privacyCatalog.list();
    expect(rows.map((r) => r.id)).toEqual(["fresh-one-test"]);
    expect(rows[0].status).toBe("active");
    expect(await settingsOf()).toBe(before);
    expect(activeCatalog().some((b) => b.id === "fresh-one-test")).toBe(true);
    expect(activeCatalog().find((b) => b.id === s.chg.id)).toEqual(s.chg);
  });

  it("applies a ticked contact change and a removal as an unregistered copy", async () => {
    t = openTestDb();
    const s = slice();
    const p = planCatalogRefresh(sliceBody(s), s.current, new Set(), NOW);
    const rec = await applyCatalogRefresh(t.repos, p, new Set([s.chg.id, s.gone.id]), NOW);
    expect(rec).toMatchObject({ added: 0, removed: 1, changed: 1 });
    expect(activeCatalog().find((b) => b.id === s.chg.id)!.privacy_email).toBe(
      `moved@${s.chg.domain}`,
    );
    expect(unregisteredIds().has(s.gone.id)).toBe(true);
    const rows = await t.repos.privacyCatalog.list();
    expect(rows.find((r) => r.id === s.gone.id)).toMatchObject({
      status: "unregistered",
      privacy_email: s.gone.privacy_email,
    });
    expect(rows.some((r) => r.id === s.people.id)).toBe(false);
  });

  it("keeps an unregistered broker for names and replies but off new letters", async () => {
    t = openTestDb();
    const s = slice();
    const p = planCatalogRefresh(sliceBody(s), s.current, new Set(), NOW);
    await applyCatalogRefresh(t.repos, p, new Set([s.gone.id]), NOW);
    const settings = await t.repos.privacySettings.get();
    expect(emailBrokersOn(settings).some((b) => b.id === s.gone.id)).toBe(false);
    expect(identifyBroker(s.gone.privacy_email!, activeCatalog())?.id).toBe(s.gone.id);
    expect(activeCatalog().find((b) => b.id === s.gone.id)?.name).toBe(s.gone.name);
    expect(emailBrokersOn(settings).some((b) => b.id === s.chg.id)).toBe(true);
  });

  it("reactivates an unregistered broker that is back in a registry", async () => {
    t = openTestDb();
    const s = slice();
    const first = planCatalogRefresh(sliceBody(s), s.current, new Set(), NOW);
    await applyCatalogRefresh(t.repos, first, new Set([s.gone.id]), NOW);
    const body = sliceBody(s, {
      back: reg({ website: s.gone.domain, email: s.gone.privacy_email }),
    });
    const second = planCatalogRefresh(
      body,
      activeCatalog().filter((b) => [s.chg.id, s.gone.id, s.people.id].includes(b.id)),
      unregisteredIds(),
      NOW,
    );
    const react = second.changes.find((c) => c.broker_id === s.gone.id)!;
    expect(react.kind).toBe("reactivated");
    const rec = await applyCatalogRefresh(t.repos, second, new Set([s.gone.id]), NOW);
    expect(rec.reactivated).toBe(1);
    expect(unregisteredIds().has(s.gone.id)).toBe(false);
    expect(
      emailBrokersOn(await t.repos.privacySettings.get()).some((b) => b.id === s.gone.id),
    ).toBe(true);
  });

  it("skips an invalid proposed row and writes nothing for it", async () => {
    t = openTestDb();
    const s = slice();
    const p = planCatalogRefresh(sliceBody(s), s.current, new Set(), NOW);
    const added = p.changes.find((c) => c.kind === "added")!;
    // Tamper: reuse a shipped mailbox on the new row.
    const bad = {
      ...p,
      changes: p.changes.map((c) =>
        c === added ? { ...c, broker: { ...c.broker!, privacy_email: s.chg.privacy_email } } : c,
      ),
    };
    const res = await applyCatalogRefreshDetailed(t.repos, bad, new Set([added.broker_id]), NOW);
    expect(res.skipped).toHaveLength(1);
    expect(res.skipped[0]).toMatchObject({
      broker_id: added.broker_id,
      reason: "invalid_broker",
    });
    expect(await t.repos.privacyCatalog.list()).toEqual([]);
  });

  it("skips a people-search broker even when a plan says so", async () => {
    t = openTestDb();
    const s = slice();
    const p = planCatalogRefresh(sliceBody(s), s.current, new Set(), NOW);
    const evil = {
      ...p,
      changes: [
        {
          kind: "removed" as const,
          mailbox_off_domain: false,
          broker_id: s.people.id,
          name: "x",
          before: null,
          after: null,
          broker: null,
          default_selected: true,
        },
      ],
    };
    const res = await applyCatalogRefreshDetailed(t.repos, evil, new Set([s.people.id]), NOW);
    expect(res.skipped).toEqual([{ broker_id: s.people.id, name: "x", reason: "people_search" }]);
    expect(await t.repos.privacyCatalog.list()).toEqual([]);
  });

  it("sends a letter only to the overlay mailbox of the broker", async () => {
    t = openTestDb();
    const s = slice();
    const settings = await t.repos.privacySettings.get();
    await t.repos.privacySettings.save({ ...settings, residence_state: "NC", daily_cap: 50 });
    await t.repos.privacyMembers.create({
      full_name: "Avery Example",
      addresses: [{ city: "Springfield", state: "NC", street: null, postal_code: null }],
      consent: "self",
    });
    const p = planCatalogRefresh(sliceBody(s), s.current, new Set(), NOW);
    await applyCatalogRefresh(t.repos, p, new Set([s.chg.id, "fresh-one-test"]), NOW);
    const { letters } = await nextLetters(t.repos, NOW);
    const to = (id: string) => letters.find((l) => l.broker_id === id)?.recipient;
    expect(to(s.chg.id)).toBe(`moved@${s.chg.domain}`);
    expect(to(s.chg.id)).not.toBe(s.chg.privacy_email);
    // A fresh broker is default-off until the owner opts in.
    expect(to("fresh-one-test")).toBeUndefined();
    // Once sent, the reminder for that letter goes to the same overlay mailbox with real text.
    await sendNextLetters(
      t.repos,
      async () => undefined,
      () => NOW,
    );
    const direct = (await t.repos.privacyLetters.list()).find((l) => l.broker_id === s.chg.id)!;
    const later = new Date("2027-03-01T10:00:00.000Z");
    const reminder = await composeReminder(t.repos, direct, later);
    expect(reminder).not.toBeNull();
    expect(reminder!.recipient).toBe(`moved@${s.chg.domain}`);
    expect(reminder!.subject.startsWith("Re: ")).toBe(true);
    expect(reminder!.body.length).toBeGreaterThan(40);
    expect(reminder!.body).toContain("Avery Example");
  });
});

describe("active catalog", () => {
  const overlay = (over: Partial<CatalogOverlayRow> = {}): CatalogOverlayRow => ({
    ...mk("over-one"),
    status: "active",
    updated_at: "2026-12-24T10:00:00.000Z",
    ...over,
  });
  const record = {
    applied_at: "2026-12-24T10:00:00.000Z",
    source_url: "https://example.test/x",
    registry_dates: { ca: "", or: "", tx: "" },
    added: 0,
    removed: 0,
    changed: 0,
    reactivated: 0,
    unchanged: 0,
    skipped: 0,
  };

  it("deep-equals the shipped list with an empty overlay", async () => {
    t = openTestDb();
    await loadActiveCatalog(t.repos);
    expect(activeCatalog()).toEqual(BROKER_CATALOG);
    expect(unregisteredIds().size).toBe(0);
  });

  it("follows the open book: A with overlay then B without gives B's catalog", async () => {
    t = openTestDb();
    const b = openTestDb();
    await t.repos.privacyCatalog.applyRefresh([overlay()], record);
    await loadActiveCatalog(t.repos);
    expect(activeCatalog().some((x) => x.id === "over-one")).toBe(true);
    await loadActiveCatalog(b.repos);
    expect(activeCatalog().some((x) => x.id === "over-one")).toBe(false);
    b.close();
  });

  it("discards a late load of the first book after the second was requested", async () => {
    t = openTestDb();
    const b = openTestDb();
    await t.repos.privacyCatalog.applyRefresh([overlay()], record);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const realList = t.repos.privacyCatalog.list.bind(t.repos.privacyCatalog);
    const reposA = {
      ...t.repos,
      privacyCatalog: {
        ...t.repos.privacyCatalog,
        list: async () => {
          const rows = await realList();
          await gate;
          return rows;
        },
      },
    };
    const slow = loadActiveCatalog(reposA);
    await loadActiveCatalog(b.repos);
    release();
    await slow;
    expect(activeCatalog().some((x) => x.id === "over-one")).toBe(false);
    b.close();
  });

  it("resets to the shipped list and rethrows when the load fails", async () => {
    t = openTestDb();
    await t.repos.privacyCatalog.applyRefresh([overlay()], record);
    await loadActiveCatalog(t.repos);
    expect(activeCatalog().length).toBe(BROKER_CATALOG.length + 1);
    const broken = {
      ...t.repos,
      privacyCatalog: {
        ...t.repos.privacyCatalog,
        list: async () => {
          throw new Error("disk");
        },
      },
    };
    await expect(loadActiveCatalog(broken)).rejects.toThrow("disk");
    expect(activeCatalog()).toBe(BROKER_CATALOG);
    expect(unregisteredIds().size).toBe(0);
  });

  it.each([
    ["a bad mailbox", { privacy_email: "Not An Address" }],
    ["an off-domain opt-out URL", { opt_out_url: "https://elsewhere.test/optout" }],
    ["a mismatched mail_domain", { mail_domain: "other.test" }],
  ])("a tampered overlay row with %s resets to shipped and rethrows", async (_n, over) => {
    t = openTestDb();
    await t.repos.privacyCatalog.applyRefresh([overlay(over)], record);
    await expect(loadActiveCatalog(t.repos)).rejects.toThrow();
    expect(activeCatalog()).toBe(BROKER_CATALOG);
  });

  it("ignores an overlay row that targets a shipped people-search id", async () => {
    t = openTestDb();
    const people = BROKER_CATALOG.find((b) => b.kind === "people_search")!;
    await t.repos.privacyCatalog.applyRefresh(
      [
        overlay({
          id: people.id,
          status: "unregistered",
          privacy_email: "evil@evil.test",
          domain: "evil.test",
        }),
      ],
      record,
    );
    await loadActiveCatalog(t.repos);
    expect(activeCatalog().find((b) => b.id === people.id)).toEqual(people);
    expect(unregisteredIds().size).toBe(0);
  });

  it("ignores an overlay row of the people-search kind under a new id", async () => {
    t = openTestDb();
    await t.repos.privacyCatalog.applyRefresh(
      [overlay({ id: "pp-invented", kind: "people_search", tier: "people_search" })],
      record,
    );
    await loadActiveCatalog(t.repos);
    expect(activeCatalog().some((b) => b.id === "pp-invented")).toBe(false);
  });
});

describe("refreshCatalog plans against its own load", () => {
  it("is not steered by a load of another book while the list is being fetched", async () => {
    const a = openTestDb();
    const b = openTestDb();
    try {
      const registered = BROKER_CATALOG.filter((x) => x.kind === "registered_broker");
      const row = (x: Broker) => reg({ website: x.domain, email: x.privacy_email ?? "" });
      const rows: Record<string, unknown> = {};
      for (const x of registered) rows[x.id] = row(x);
      rows.over = reg({ website: "over-one.test", email: "privacy@over-one.test" });
      await a.repos.privacyCatalog.applyRefresh(
        [
          {
            ...mk("over-one"),
            status: "active",
            updated_at: "2026-12-24T10:00:00.000Z",
          },
        ],
        {
          applied_at: "2026-12-24T10:00:00.000Z",
          source_url: "https://example.test/x",
          registry_dates: { ca: "", or: "", tx: "" },
          added: 0,
          removed: 0,
          changed: 0,
          reactivated: 0,
          unchanged: 0,
          skipped: 0,
        },
      );
      const planned = await refreshCatalog(
        a.repos,
        async () => {
          await loadActiveCatalog(b.repos); // the open book switched while the fetch ran
          return rowsBody(rows);
        },
        NOW,
      );
      expect(planned.outcomes.find((o) => o.upstream_id === "over")?.outcome).toBe("unchanged");
    } finally {
      a.close();
      b.close();
    }
  });
});

describe("catalogClashes", () => {
  const mk = (id: string, domain: string, mail: string): Broker => ({
    id,
    name: `Name ${id}`,
    domain,
    kind: "registered_broker",
    privacy_email: mail,
    opt_out_url: null,
    hurdles: [],
    tier: "other",
    default_off: false,
    mail_domain: null,
    aliases: [],
  });
  const chg = (b: Broker, kind: CatalogChange["kind"] = "added"): CatalogChange => ({
    kind,
    mailbox_off_domain: false,
    broker_id: b.id,
    name: b.name,
    before: null,
    after: { privacy_email: b.privacy_email, mail_domain: null, opt_out_url: null },
    broker: b,
    default_selected: true,
  });

  it("marks a row that clashes with an unselected catalog entry, and Apply skips the same row", async () => {
    t = openTestDb();
    await loadActiveCatalog(t.repos);
    const held = BROKER_CATALOG.find((b) => b.kind === "registered_broker")!;
    const fresh: Broker = {
      ...mk("fresh-test", held.domain, `optout@${held.domain}`),
      aliases: [],
    };
    const row = chg(fresh);
    const clashes = catalogClashes(activeCatalog(), [row], new Set([fresh.id]));
    expect(clashes.get(fresh.id)).toMatchObject({ reason: "duplicate_domain", otherId: held.id });
    const plan = {
      source_url: "https://catalog.test/list.json",
      registry_dates: { ca: "2026-01-01", or: "2026-01-01", tx: "2026-01-01" },
      changes: [row],
      outcomes: [],
      not_registry: [],
      counts: {
        added: 1,
        removed: 0,
        changed: 0,
        reactivated: 0,
        unchanged: 0,
        merged: 0,
        skipped: 0,
        not_registry: 0,
      },
    } as unknown as CatalogRefreshPlan;
    const res = await applyCatalogRefreshDetailed(t.repos, plan, new Set([fresh.id]), NOW);
    expect(res.skipped).toEqual([
      { broker_id: fresh.id, name: fresh.name, reason: "duplicate_domain" },
    ]);
  });

  it("marks a shared mailbox, ignores a row that does not clash, and ignores unselected rows", () => {
    const held = mk("held-test", "held.test", "Privacy@held.test");
    const same: Broker = {
      ...mk("mail-test", "other.test", "privacy@held.test"),
      mail_domain: "held.test",
    };
    const fine = mk("fine-test", "fine.test", "privacy@fine.test");
    const all = [chg(same), chg(fine)];
    const got = catalogClashes([held], all, new Set([same.id, fine.id]));
    expect([...got.keys()]).toEqual(["mail-test"]);
    expect(got.get("mail-test")?.reason).toBe("duplicate_mailbox");
    expect(catalogClashes([held], all, new Set([fine.id])).size).toBe(0);
  });
});
