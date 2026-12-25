import { afterEach, describe, expect, it } from "vitest";
import {
  BROKER_CATALOG,
  brokerForHost,
  matchHit,
  queriesFor,
  runSightings,
  type SearchHit,
  type SearchPort,
  type SearchResult,
} from "../../src/core";
import type { PersonProfile } from "../../src/core/privacy/data-broker-types";
import { openTestDb, type TestDb } from "../support/test-db";

// Invented people, towns and pages only (CLAUDE.md rule 6). Catalog hits use a catalog domain
// with an invented path; every other URL uses .test.

let t: TestDb;
afterEach(() => {
  t?.close();
  t = undefined as unknown as TestDb;
});

const SPOKEO = "spokeo.com";
const NOW = new Date("2026-06-01T12:00:00Z");

const person = (over: Partial<PersonProfile> = {}): PersonProfile => ({
  id: "m1",
  full_name: 'Quinn "Q" Marlowe',
  other_names: [],
  birth_year: 1980,
  addresses: [{ city: "Oakmere", state: "WA", street: "42 Birch Lane", postal_code: "99999" }],
  phones: ["555-0142"],
  emails: ["quinn@example.test"],
  relatives: ["Rowan Fennimore"],
  consent: "self",
  ...over,
});

const hit = (over: Partial<SearchHit> = {}): SearchHit => ({
  url: `https://${SPOKEO}/people/zz-9001`,
  title: "",
  content: "",
  rawContent: null,
  ...over,
});

const match = (h: Partial<SearchHit>, p = person()) => matchHit(p, hit(h), BROKER_CATALOG, 2026);

describe("queriesFor", () => {
  it("builds exactly four queries from name, city and state", () => {
    const q = queriesFor(person(), BROKER_CATALOG);
    expect(q).toHaveLength(4);
    // The fourth is worded like a people-search listing, on the whole web.
    expect(q[3]).toEqual({
      text: '"Quinn Q Marlowe" Oakmere WA phone address age relatives',
      includeDomains: [],
    });
    expect(q[0].text).toBe('"Quinn Q Marlowe" Oakmere WA');
    expect(q[1].text).toBe('"Quinn Q Marlowe" WA');
    expect(q[2].text).toBe(q[0].text);
    expect(q[0].includeDomains).toEqual([]);
    expect(q[2].includeDomains.length).toBeGreaterThan(0);
    expect(q[2].includeDomains.length).toBeLessThanOrEqual(20);
    expect(new Set(q[2].includeDomains).size).toBe(q[2].includeDomains.length);
    expect(q[2].includeDomains).toContain(SPOKEO);
  });

  it("returns none for no address or an empty name", () => {
    expect(queriesFor(person({ addresses: [] }), BROKER_CATALOG)).toEqual([]);
    expect(queriesFor(person({ full_name: ' " " ' }), BROKER_CATALOG)).toEqual([]);
  });

  it("searches each other name once by name and state, once per name whatever its case", () => {
    const q = queriesFor(
      person({ other_names: ["Quinn Avery", "  ", 'quinn  "Q" marlowe', "QUINN AVERY"] }),
      BROKER_CATALOG,
    );
    expect(q.map((x) => x.text)).toEqual([
      '"Quinn Q Marlowe" Oakmere WA',
      '"Quinn Q Marlowe" WA',
      '"Quinn Q Marlowe" Oakmere WA',
      '"Quinn Q Marlowe" Oakmere WA phone address age relatives',
      '"Quinn Avery" WA',
    ]);
    expect(q[4].includeDomains).toEqual([]);
    // With no full name the first other name gets the full set of four.
    expect(
      queriesFor(
        person({ full_name: "", other_names: ["Quinn Avery", "Q Avery"] }),
        BROKER_CATALOG,
      ).map((x) => x.text),
    ).toEqual([
      '"Quinn Avery" Oakmere WA',
      '"Quinn Avery" WA',
      '"Quinn Avery" Oakmere WA',
      '"Quinn Avery" Oakmere WA phone address age relatives',
      '"Q Avery" WA',
    ]);
  });

  it("never carries birth year, street, phone, email or relatives", () => {
    const p = person({ other_names: ["Zed Alias"] });
    const text = JSON.stringify(queriesFor(p, BROKER_CATALOG));
    for (const secret of [
      "1980",
      "Birch",
      "42",
      "99999",
      "555-0142",
      "example.test",
      "Rowan",
      "Fennimore",
    ]) {
      expect(text).not.toContain(secret);
    }
  });
});

describe("matchHit on sites not in the catalog", () => {
  const unlisted = (h: Partial<SearchHit>, p = person()) =>
    matchHit(
      p,
      hit({ url: "https://findpeople.example.test/quinn-marlowe/77", ...h }),
      BROKER_CATALOG,
      2026,
    );

  it("keeps a people-search snippet that names the person and fits one more detail", () => {
    expect(
      unlisted({
        title: "Quinn Marlowe, age 46 - Phone, Address, Relatives",
        content: "Lives in Oakmere WA",
      }),
    ).toMatchObject({ brokerId: "unlisted:findpeople.example.test", label: "likely" });
    expect(
      unlisted({ title: "Quinn Marlowe - public records", content: "Oakmere, WA" }),
    ).toMatchObject({ label: "possible" });
  });

  it("uses only the title and snippet, never the page text", () => {
    expect(
      unlisted({
        title: "Quinn Marlowe",
        content: "",
        rawContent: "phone numbers Oakmere WA age 46",
      }),
    ).toBeNull();
  });

  it("drops it without people-search wording, without the name, with only the name, or with the wrong age", () => {
    expect(unlisted({ title: "Quinn Marlowe wins award", content: "Oakmere WA" })).toBeNull();
    expect(unlisted({ title: "Phone and address lookup", content: "Oakmere WA" })).toBeNull();
    expect(unlisted({ title: "Quinn Marlowe - phone numbers", content: "" })).toBeNull();
    expect(unlisted({ title: "Quinn Marlowe, age 71, phone", content: "Oakmere WA" })).toBeNull();
  });
});

describe("brokerForHost", () => {
  it("matches domain, www, trailing dot and subdomain; rejects lookalikes", () => {
    expect(brokerForHost("spokeo.com", BROKER_CATALOG)).toBe("spokeo");
    expect(brokerForHost("WWW.Spokeo.com.", BROKER_CATALOG)).toBe("spokeo");
    expect(brokerForHost("m.spokeo.com", BROKER_CATALOG)).toBe("spokeo");
    expect(brokerForHost("spokeo.com.evil.test", BROKER_CATALOG)).toBeNull();
    expect(brokerForHost("notspokeo.com", BROKER_CATALOG)).toBeNull();
    expect(brokerForHost("", BROKER_CATALOG)).toBeNull();
  });
  it("matches an alias and prefers the longest candidate", () => {
    expect(brokerForHost("ussearch.com", BROKER_CATALOG)).toBe("intelius");
    const fake = [
      { ...BROKER_CATALOG[0], id: "a", domain: "x.test", aliases: [] },
      { ...BROKER_CATALOG[0], id: "b", domain: "deep.x.test", aliases: [] },
    ];
    expect(brokerForHost("deep.x.test", fake)).toBe("b");
    expect(brokerForHost("q.deep.x.test", fake)).toBe("b");
    expect(brokerForHost("q.x.test", fake)).toBe("a");
  });
});

describe("matchHit", () => {
  it("drops non-https, long, credential, backslash and non-catalog URLs", () => {
    expect(match({ url: "ftp://spokeo.com/a", title: "Quinn Marlowe" })).toBeNull();
    expect(
      match({ url: `https://${SPOKEO}/${"a".repeat(2100)}`, title: "Quinn Marlowe" }),
    ).toBeNull();
    expect(match({ url: "https://user@spokeo.com/a", title: "Quinn Marlowe" })).toBeNull();
    expect(match({ url: "https://spokeo.com\\@evil.test/a", title: "Quinn Marlowe" })).toBeNull();
    expect(match({ url: "https://listing.test/a", title: "Quinn Marlowe" })).toBeNull();
    expect(match({ url: "https://spokeo.com.evil.test/a", title: "Quinn Marlowe" })).toBeNull();
    expect(match({ url: "https://", title: "Quinn Marlowe" })).toBeNull();
  });

  it("possible: name only; none without a name", () => {
    expect(match({ title: "Quinn Marlowe profile" })?.label).toBe("possible");
    expect(match({ title: "Quinn Marlowe" }, person({ other_names: [] }))?.reason).toBe("name");
    expect(match({ title: "Somebody Else" })).toBeNull();
    expect(match({ title: "Quinn" })).toBeNull();
  });

  it("matches a middle initial, an other name and the URL path", () => {
    expect(match({ title: "Quinn Q. Marlowe" })?.label).toBe("possible");
    expect(match({ title: "Zed Alias" }, person({ other_names: ["Zed Alias"] }))?.label).toBe(
      "possible",
    );
    expect(match({ url: `https://${SPOKEO}/quinn-marlowe/zz` })?.label).toBe("possible");
    expect(match({ url: `https://${SPOKEO}/quinn-q-marlowe/zz` })?.label).toBe("possible");
  });

  it("likely: name plus one signal; or street plus city without a name", () => {
    expect(match({ title: "Quinn Marlowe", content: "lives in Oakmere, WA" })?.label).toBe(
      "likely",
    );
    expect(match({ title: "Quinn Marlowe", content: "42 Birch Lane" })?.label).toBe("likely");
    expect(match({ title: "Quinn Marlowe", content: "relative Rowan Fennimore" })?.label).toBe(
      "likely",
    );
    expect(match({ content: "42 Birch Lane, Oakmere WA" })?.label).toBe("likely");
    expect(match({ content: "42 Birch Lane only" })).toBeNull();
    expect(match({ content: "Oakmere WA only" })).toBeNull();
  });

  it("confirmed: name plus two signals; two signals need not include street", () => {
    expect(match({ title: "Quinn Marlowe", content: "Oakmere, WA 42 Birch Lane" })?.label).toBe(
      "confirmed",
    );
    expect(match({ title: "Quinn Marlowe, age 46", content: "Oakmere WA" })?.label).toBe(
      "confirmed",
    );
    // one signal only is not confirmed
    expect(match({ title: "Quinn Marlowe, age 46" })?.label).toBe("likely");
  });

  it("reads street and city from the page text when only rawContent has them", () => {
    const base = { title: "Quinn Marlowe" };
    expect(match(base)?.label).toBe("possible");
    expect(match({ ...base, rawContent: "42 Birch Lane Oakmere WA" })?.label).toBe("confirmed");
  });

  it("not_me when the age near the name is more than 2 years off; ages far from the name are ignored", () => {
    expect(match({ title: "Quinn Marlowe, age 60", content: "Oakmere WA" })?.label).toBe("not_me");
    expect(match({ title: "Quinn Marlowe is 60 years old" })?.label).toBe("not_me");
    expect(match({ title: "Quinn Marlowe", content: `${"x ".repeat(40)} age 60` })?.label).toBe(
      "possible",
    );
    // within 2 but not 1: no age signal, no conflict
    expect(match({ title: "Quinn Marlowe, age 48" })?.label).toBe("possible");
    // no birth year: no age rule
    expect(match({ title: "Quinn Marlowe, age 60" }, person({ birth_year: null }))?.label).toBe(
      "possible",
    );
  });
});

// ---- the pass ----

const ok = (hits: Partial<SearchHit>[]): SearchResult => ({
  results: hits.map((h) => hit(h)),
  dropped: 0,
  truncated: false,
});
const codeErr = (code: string) => Object.assign(new Error("x"), { code });

function recorder(fn: (query: string, domains: readonly string[]) => SearchResult | Error) {
  const calls: { query: string; domains: readonly string[]; max: number }[] = [];
  const port: SearchPort = async (query, domains, max) => {
    calls.push({ query, domains, max });
    const r = fn(query, domains);
    if (r instanceof Error) throw r;
    return r;
  };
  return { port, calls };
}

async function setUp(consent: "self" | "agreed" | "none" = "self", on = true) {
  t = openTestDb();
  const m = await t.repos.privacyMembers.create({
    full_name: "Quinn Marlowe",
    birth_year: 1980,
    addresses: [{ city: "Oakmere", state: "WA", street: "42 Birch Lane", postal_code: null }],
    consent,
  });
  if (on) await t.repos.privacySettings.setSightings(true, "2026-05-01T00:00:00Z");
  return m;
}

async function sendLetter(memberId: number, brokerId: string, sentAt: string) {
  await t.repos.privacyLetters.record({
    member_id: memberId,
    broker_id: brokerId,
    recipient: "privacy@spokeo.test",
    subject: "s",
    legal_basis: "voluntary",
    law_state: null,
    state: "sent",
    sent_at: sentAt,
  });
}

const FOUND = { title: "Quinn Marlowe", content: "Oakmere WA" }; // likely

describe("runSightings", () => {
  it("throws sightings_off without calling the port when off or without a notice", async () => {
    await setUp("self", false);
    const r = recorder(() => ok([]));
    await expect(runSightings(t.repos, r.port, NOW)).rejects.toThrow("sightings_off");
    expect(r.calls).toHaveLength(0);
    await t.repos.privacySettings.setSightings(true, "2026-05-01T00:00:00Z");
    await t.repos.privacySettings.setSightings(false, null);
    await expect(runSightings(t.repos, r.port, NOW)).rejects.toThrow("sightings_off");
    expect(r.calls).toHaveLength(0);
  });

  it("searches self and agreed, never none or archived; sends only name, city, state", async () => {
    await setUp("self");
    await t.repos.privacyMembers.create({
      full_name: "Agreed Person",
      consent: "agreed",
      addresses: [{ city: "Oakmere", state: "WA", street: null, postal_code: null }],
    });
    await t.repos.privacyMembers.create({
      full_name: "Declined Person",
      consent: "none",
      addresses: [{ city: "Oakmere", state: "WA", street: null, postal_code: null }],
    });
    const gone = await t.repos.privacyMembers.create({
      full_name: "Archived Person",
      consent: "self",
      addresses: [{ city: "Oakmere", state: "WA", street: null, postal_code: null }],
    });
    await t.repos.privacyMembers.archive(gone.id);
    const r = recorder(() => ok([]));
    const report = await runSightings(t.repos, r.port, NOW);
    expect(report.people).toBe(2);
    expect(report.queries).toBe(8);
    const all = r.calls.map((c) => c.query).join("\n");
    expect(all).toContain("Quinn Marlowe");
    expect(all).toContain("Agreed Person");
    for (const n of ["Declined Person", "Archived Person", "1980", "Birch"]) {
      expect(all).not.toContain(n);
    }
    expect(r.calls.every((c) => c.max === 10)).toBe(true);
    // The report lists every search sent, in order, with its person and result count.
    expect(report.sent.map((q) => q.text)).toEqual(r.calls.map((c) => c.query));
    expect(new Set(report.sent.map((q) => q.member_name))).toEqual(
      new Set(["Quinn Marlowe", "Agreed Person"]),
    );
    expect(report.sent.every((q) => q.results === 0)).toBe(true);
  });

  it("uses the full catalog, not only the brokers enabled for letters", async () => {
    await setUp();
    await t.repos.privacySettings.save({
      ...(await t.repos.privacySettings.get()),
      include_default_off: false,
      disabled_brokers: ["spokeo"],
    });
    const r = recorder(() => ok([FOUND]));
    const report = await runSightings(t.repos, r.port, NOW);
    expect(report.newSeen).toBe(1);
    expect(r.calls[2].domains).toContain(SPOKEO);
  });

  it("stores seen sightings with URL and label only, never title, content or page text", async () => {
    const m = await setUp();
    const r = recorder(() =>
      ok([
        {
          title: "Quinn Marlowe TITLEWORD",
          content: "Oakmere WA CONTENTWORD",
          rawContent: "RAWWORD",
        },
      ]),
    );
    const report = await runSightings(t.repos, r.port, NOW);
    expect(report).toMatchObject({
      people: 1,
      queries: 4,
      kept: 1,
      newSeen: 1,
      gone: 0,
      back: 0,
      errorCode: null,
    });
    const rows = await t.repos.privacySightings.listFor(m.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      broker_id: "spokeo",
      label: "likely",
      status: "seen",
      misses: 0,
    });
    const dump = JSON.stringify([
      await t.repos.privacySightings.list(),
      await t.repos.privacySightings.lastSearches(),
      await t.db.select("SELECT * FROM privacy_sightings"),
    ]);
    for (const w of ["TITLEWORD", "CONTENTWORD", "RAWWORD"]) expect(dump).not.toContain(w);
    const searches = await t.repos.privacySightings.lastSearches();
    expect(searches).toEqual([
      expect.objectContaining({ member_id: m.id, hits: 1, error_code: null }),
    ]);
  });

  it("keeps the highest label across queries and never lowers a re-found label", async () => {
    const m = await setUp();
    let n = 0;
    const r = recorder(() => {
      n += 1;
      return ok([
        n === 2
          ? { title: "Quinn Marlowe", content: "Oakmere WA 42 Birch Lane" }
          : { title: "Quinn Marlowe" },
      ]);
    });
    await runSightings(t.repos, r.port, NOW);
    expect((await t.repos.privacySightings.listFor(m.id))[0].label).toBe("confirmed");
    const low = recorder(() => ok([{ title: "Quinn Marlowe" }]));
    await runSightings(t.repos, low.port, new Date("2026-06-02T00:00:00Z"));
    const rows = await t.repos.privacySightings.listFor(m.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].label).toBe("confirmed");
  });

  it("drops not_me and non-catalog hits", async () => {
    await setUp();
    const r = recorder(() =>
      ok([
        { title: "Quinn Marlowe, age 70" },
        { url: "https://listing.test/quinn", title: "Quinn Marlowe" },
      ]),
    );
    const report = await runSightings(t.repos, r.port, NOW);
    expect(report.kept).toBe(0);
    expect(await t.repos.privacySightings.list()).toEqual([]);
  });

  it("counts, per search, what was returned, what was on a broker site and what was kept", async () => {
    await setUp();
    const r = recorder(() =>
      ok([
        FOUND, // broker site, named: kept
        { url: `https://${SPOKEO}/people/zz-9002`, title: "Someone Else", content: "" }, // broker, not named
        { url: "https://news.example.test/a", title: "Quinn Marlowe", content: "" }, // not a broker
      ]),
    );
    const report = await runSightings(t.repos, r.port, NOW);
    expect(report.sent[0]).toMatchObject({ results: 3, on_broker: 2, kept: 1 });
    expect(report.sent.every((q) => q.results === 3 && q.on_broker === 2 && q.kept === 1)).toBe(
      true,
    );
    // The same page found by every search is one listing.
    expect(await t.repos.privacySightings.list()).toHaveLength(1);
  });

  it("Not this person marks the listing, keeps it out of later passes, and Restore brings it back", async () => {
    const m = await setUp();
    await runSightings(t.repos, recorder(() => ok([FOUND])).port, new Date("2026-06-01T00:00:00Z"));
    const [row] = await t.repos.privacySightings.listFor(m.id);
    const marked = await t.repos.privacySightings.dismiss(row.id, "2026-06-02T00:00:00Z");
    expect(marked).toMatchObject({
      member_id: m.id,
      url: row.url,
      broker_id: row.broker_id,
      label: row.label,
      dismissed_at: "2026-06-02T00:00:00Z",
    });
    expect(await t.repos.privacySightings.listFor(m.id)).toEqual([]);
    expect(await t.repos.privacySightings.listDismissed()).toEqual([marked]);
    expect(await t.repos.privacySightings.dismiss(row.id, "2026-06-02T00:00:00Z")).toBeNull();

    const again = await runSightings(
      t.repos,
      recorder(() => ok([FOUND])).port,
      new Date("2026-07-01T00:00:00Z"),
    );
    expect([again.kept, again.newSeen]).toEqual([0, 0]);
    expect(await t.repos.privacySightings.listFor(m.id)).toEqual([]);

    await t.repos.privacySightings.restore(m.id, row.url);
    const [back] = await t.repos.privacySightings.listFor(m.id);
    expect(back).toMatchObject({
      url: row.url,
      broker_id: row.broker_id,
      label: row.label,
      status: row.status,
      first_seen_at: row.first_seen_at,
    });
    expect(await t.repos.privacySightings.listDismissed()).toEqual([]);
  });

  it("goes seen, gone after two misses once a letter was sent, then back; letters untouched", async () => {
    const m = await setUp();
    await runSightings(t.repos, recorder(() => ok([FOUND])).port, new Date("2026-06-01T00:00:00Z"));
    await sendLetter(m.id, "spokeo", "2026-06-02T00:00:00Z");
    const lettersBefore = JSON.stringify(await t.repos.privacyLetters.list());
    const empty = recorder(() => ok([]));
    const miss1 = await runSightings(t.repos, empty.port, new Date("2026-07-01T00:00:00Z"));
    let row = (await t.repos.privacySightings.listFor(m.id))[0];
    expect([row.status, row.misses, miss1.gone]).toEqual(["seen", 1, 0]);
    const miss2 = await runSightings(t.repos, empty.port, new Date("2026-08-01T00:00:00Z"));
    row = (await t.repos.privacySightings.listFor(m.id))[0];
    expect([row.status, row.misses, miss2.gone]).toEqual(["gone", 2, 1]);
    const back = await runSightings(
      t.repos,
      recorder(() => ok([FOUND])).port,
      new Date("2026-09-01T00:00:00Z"),
    );
    row = (await t.repos.privacySightings.listFor(m.id))[0];
    expect([row.status, row.misses, back.back]).toEqual(["back", 0, 1]);
    expect(JSON.stringify(await t.repos.privacyLetters.list())).toBe(lettersBefore);
    expect(await t.repos.privacyReplies.list()).toEqual([]);
  });

  it("counts no misses without a sent letter before now, for another broker, or for a possible label", async () => {
    const m = await setUp();
    await runSightings(
      t.repos,
      recorder(() => ok([FOUND, { url: "https://whitepages.com/p/zz", title: "Quinn Marlowe" }]))
        .port,
      new Date("2026-06-01T00:00:00Z"),
    );
    const empty = recorder(() => ok([]));
    await runSightings(t.repos, empty.port, new Date("2026-07-01T00:00:00Z"));
    expect((await t.repos.privacySightings.listFor(m.id)).map((r) => r.misses)).toEqual([0, 0]);
    await sendLetter(m.id, "radaris", "2026-06-02T00:00:00Z"); // another broker
    await sendLetter(m.id, "spokeo", "2026-12-01T00:00:00Z"); // after now
    await runSightings(t.repos, empty.port, new Date("2026-07-02T00:00:00Z"));
    expect((await t.repos.privacySightings.listFor(m.id)).map((r) => r.misses)).toEqual([0, 0]);
    await sendLetter(m.id, "whitepages", "2026-06-02T00:00:00Z");
    for (const d of ["2026-08-01", "2026-09-01"]) {
      await runSightings(t.repos, empty.port, new Date(`${d}T00:00:00Z`));
    }
    const rows = await t.repos.privacySightings.listFor(m.id);
    expect(rows[1]).toMatchObject({
      broker_id: "whitepages",
      label: "possible",
      misses: 0,
      status: "seen",
    });
  });

  it("a person with a failed query gets no upserts and no misses, only the error row", async () => {
    const m = await setUp();
    await runSightings(t.repos, recorder(() => ok([FOUND])).port, new Date("2026-06-01T00:00:00Z"));
    await sendLetter(m.id, "spokeo", "2026-06-02T00:00:00Z");
    let n = 0;
    const flaky = recorder(() => {
      n += 1;
      return n === 3 ? codeErr("rejected") : ok([]);
    });
    const report = await runSightings(t.repos, flaky.port, new Date("2026-07-01T00:00:00Z"));
    expect(report.errorCode).toBeNull();
    expect((await t.repos.privacySightings.listFor(m.id))[0].misses).toBe(0);
    expect((await t.repos.privacySightings.lastSearches())[0].error_code).toBe("rejected");
  });

  it("writes one person's sightings in one transaction: a failing write leaves nothing", async () => {
    const m = await setUp();
    const repos = t.repos;
    const orig = repos.withTransaction.bind(repos);
    (repos as { withTransaction: typeof repos.withTransaction }).withTransaction = (work) =>
      orig((tx) =>
        work({
          ...tx,
          privacySightings: {
            ...tx.privacySightings,
            recordSearch: async () => {
              throw new Error("disk full");
            },
          },
        } as typeof tx),
      );
    const r = recorder(() => ok([FOUND]));
    expect(r.calls).toHaveLength(0);
    await expect(runSightings(repos, r.port, NOW)).rejects.toThrow("disk full");
    expect(r.calls.length).toBeGreaterThan(0); // the failing write was reached
    expect(await repos.privacySightings.listFor(m.id)).toEqual([]);
    expect(await repos.privacySightings.lastSearches()).toEqual([]);
  });

  it.each(["quota", "invalid_key", "no_key", "offline", "busy", "store_failed"])(
    "%s stops the pass for everyone and keeps what was stored",
    async (code) => {
      const first = await setUp();
      const second = await t.repos.privacyMembers.create({
        full_name: "Agreed Person",
        consent: "agreed",
        addresses: [{ city: "Oakmere", state: "WA", street: null, postal_code: null }],
      });
      let n = 0;
      const r = recorder(() => {
        n += 1;
        return n === 5 ? codeErr(code) : ok(n <= 4 ? [FOUND] : []);
      });
      const report = await runSightings(t.repos, r.port, NOW);
      expect(report.errorCode).toBe(code);
      expect(r.calls).toHaveLength(5); // stopped before the next query
      expect(await t.repos.privacySightings.listFor(first.id)).toHaveLength(1);
      const searches = await t.repos.privacySightings.lastSearches();
      expect(searches.find((s) => s.member_id === second.id)?.error_code).toBe(code);
    },
  );

  it.each(["rejected", "too_large", "invalid_request"])(
    "%s records that person's error and the pass goes on",
    async (code) => {
      const first = await setUp();
      const second = await t.repos.privacyMembers.create({
        full_name: "Agreed Person",
        consent: "agreed",
        addresses: [{ city: "Oakmere", state: "WA", street: null, postal_code: null }],
      });
      const r = recorder((q) =>
        q.includes("Quinn") ? codeErr(code) : ok([{ title: "Agreed Person" }]),
      );
      const report = await runSightings(t.repos, r.port, NOW);
      expect(report.errorCode).toBeNull();
      const searches = await t.repos.privacySightings.lastSearches();
      expect(searches.find((s) => s.member_id === first.id)?.error_code).toBe(code);
      expect(searches.find((s) => s.member_id === second.id)?.error_code).toBeNull();
      expect(await t.repos.privacySightings.listFor(second.id)).toHaveLength(1);
    },
  );

  it("refuses a second concurrent pass with already_searching", async () => {
    await setUp();
    let release: () => void = () => {};
    const gate = new Promise<void>((res) => (release = res));
    const slow: SearchPort = async () => {
      await gate;
      return ok([]);
    };
    const first = runSightings(t.repos, slow, NOW);
    await new Promise((r) => setTimeout(r, 20));
    await expect(runSightings(t.repos, slow, NOW)).rejects.toThrow("already_searching");
    release();
    await first;
    await expect(runSightings(t.repos, recorder(() => ok([])).port, NOW)).resolves.toBeDefined();
  });
});
