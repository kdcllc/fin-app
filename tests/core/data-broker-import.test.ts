import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyImport,
  dueFollowups,
  nextLetters,
  planImport,
  refOf,
  readSourceExport,
  sendNextLetters,
  type ImportPlan,
  type LetterMessage,
  type SourceExport,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

// Invented people only (CLAUDE.md rule 6); the fixture folder is invented too.
const DIR = resolve(__dirname, "../fixtures/data-broker-export");

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}
function fixture(): SourceExport {
  return {
    files: walk(DIR).map((p) => ({
      path: relative(DIR, p).split("\\").join("/"),
      text: readFileSync(p, "utf8"),
    })),
    skipped: [{ path: "huge.bin", reason: "too large" }],
  };
}

let t: TestDb;
beforeEach(() => {
  t = openTestDb();
});
afterEach(() => t.close());

const NOW = new Date("2026-03-01T10:00:00Z");
const find = (plan: ImportPlan, id: string) => plan.people.find((p) => p.source.id === id)!;
const letter = (plan: ImportPlan, person: string, broker: string, kind = "direct") =>
  plan.letters.find((l) => l.person === person && l.broker_id === broker && l.kind === kind)!;

describe("readSourceExport", () => {
  it("reports every file: used, malformed, unsupported, skipped", () => {
    const p = readSourceExport(fixture());
    expect(p.household?.path).toBe("testfam.yaml");
    expect(p.settings?.path).toBe("settings/testfam.yaml");
    expect(p.ledger?.path).toBe("requests/testfam.json");
    const by = new Map(p.notImported.map((n) => [n.item, n.reason]));
    expect(by.get("broken.yaml")).toBe("not valid YAML");
    expect(by.get("sightings/testfam.json")).toBe("not supported");
    expect(by.get("huge.bin")).toBe("too large");
  });

  it("refuses two households and files of another id", () => {
    const f = fixture();
    f.files.push({ path: "other.yaml", text: "id: other\nresidence_state: OR\nmembers: []\n" });
    const p = readSourceExport(f);
    expect(p.household).toBeNull();
    expect(p.message).toMatch(/more than one household/);
    // settings and ledger files are not blamed on a missing household file
    const manyReasons = p.notImported.filter((n) => /^(settings|requests)\//.test(n.item));
    expect(manyReasons.length).toBe(2);
    for (const n of manyReasons) {
      expect(n.reason).toBe(
        "This folder has more than one household; import one household at a time",
      );
    }
    const g = fixture();
    g.files.push({ path: "settings/zzz.yaml", text: "a: 1\n" });
    expect(readSourceExport(g).notImported).toContainEqual({
      where: "file",
      item: "settings/zzz.yaml",
      reason: "belongs to another household",
    });
  });

  it("logs no warning for an unresolved YAML tag", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const emit = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    try {
      const f = fixture();
      f.files = f.files.map((x) =>
        x.path === "testfam.yaml"
          ? { ...x, text: x.text.replace("id: testfam", "id: !mystery testfam") }
          : x,
      );
      expect(f.files.find((x) => x.path === "testfam.yaml")?.text).toContain("!mystery");
      readSourceExport(f);
      expect(warn).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      emit.mockRestore();
    }
  });

  it("reports a malformed ledger per file without throwing", () => {
    const f = fixture();
    f.files = f.files.map((x) => (x.path.startsWith("requests/") ? { ...x, text: "{nope" } : x));
    const p = readSourceExport(f);
    expect(p.ledger).toBeNull();
    expect(p.notImported).toContainEqual({
      where: "file",
      item: "requests/testfam.json",
      reason: "not valid JSON",
    });
  });
});

describe("planImport", () => {
  it("plans people with reasons and writes nothing", async () => {
    const before = t.calls.filter((c) => c.kind === "execute").length;
    const plan = await planImport(t.repos, readSourceExport(fixture()));
    expect(t.calls.filter((c) => c.kind === "execute").length).toBe(before);
    expect(find(plan, "alex-t").action).toBe("add");
    expect(find(plan, "alex-t").reasons).toContain("not imported: nickname");
    expect(find(plan, "alex-t").reasons).toContain("not imported: id");
    expect(find(plan, "alex-t").reasons).toContain("not imported: addresses[0].county");
    expect(find(plan, "bea-t").action).toBe("not_imported");
    expect(find(plan, "bea-t").reasons.join()).toContain("person.birth_year");
    expect(plan.notImported.map((n) => n.item)).toContain("broken.yaml");
  });

  it("maps a guardian person to consent none with a reason, never dropping it", async () => {
    const src = fixture();
    const file = src.files.find((f) => f.path === "testfam.yaml")!;
    file.text = file.text.replace(
      "birth_year: 1990\n    consent: agreed",
      "birth_year: 1990\n    consent: guardian",
    );
    expect(file.text).toContain("consent: guardian");
    const plan = await planImport(t.repos, readSourceExport(src));
    const cy = find(plan, "cy-t");
    expect(cy.action).not.toBe("not_imported");
    expect(cy.fields?.consent).toBe("none");
    expect(cy.reasons.join()).toContain("minors get no letters");
  });

  it("finds a conflict by name and birth year, or by name alone", async () => {
    await t.repos.privacyMembers.create({
      full_name: "  alex   TESTPERSON ",
      birth_year: 1980,
      consent: "self",
    });
    await t.repos.privacyMembers.create({ full_name: "Cy Testperson", consent: "self" });
    const archived = await t.repos.privacyMembers.create({
      full_name: "Bea Testperson",
      consent: "self",
    });
    await t.repos.privacyMembers.archive(archived.id);
    const plan = await planImport(t.repos, readSourceExport(fixture()));
    expect(find(plan, "alex-t")).toMatchObject({ action: "conflict", existingId: 1 });
    expect(find(plan, "cy-t").action).toBe("conflict");
    expect(find(plan, "cy-t").reasons.join()).toContain("name alone");
    expect(find(plan, "bea-t").action).toBe("not_imported");
    // different birth years on both sides: not a match
    await t.repos.privacyMembers.create({
      full_name: "Dee Testperson",
      birth_year: 1970,
      consent: "self",
    });
    const f = fixture();
    f.files = f.files.map((x) =>
      x.path === "testfam.yaml"
        ? { ...x, text: x.text.replace("Cy Testperson", "Dee Testperson") }
        : x,
    );
    expect(find(await planImport(t.repos, readSourceExport(f)), "cy-t").action).toBe("add");
  });

  it("does not match an archived member", async () => {
    const m = await t.repos.privacyMembers.create({
      full_name: "Alex Testperson",
      birth_year: 1980,
      consent: "self",
    });
    await t.repos.privacyMembers.archive(m.id);
    // a repository that hands back archived members too: the plan itself must skip them
    const repos = {
      ...t.repos,
      privacyMembers: {
        ...t.repos.privacyMembers,
        list: () => t.repos.privacyMembers.list(true),
      },
    };
    const plan = await planImport(repos, readSourceExport(fixture()));
    expect(find(plan, "alex-t").action).toBe("add");
  });

  it("imports the residence state and checked wording; lists the rest", async () => {
    const plan = await planImport(t.repos, readSourceExport(fixture()));
    expect(plan.settings.values.residence_state).toBe("OR");
    expect(plan.settings.values.letter_intro).toBe("Thank you for your help.");
    expect(plan.settings.values.letter_closing).toBeUndefined();
    expect(plan.settings.values.disabled_brokers).toEqual(["whitepages"]);
    const nots = plan.settings.notImported.map((n) => n.item);
    expect(nots).toEqual(
      expect.arrayContaining([
        "id",
        "contact_email",
        "schedule",
        "search_requested",
        "letter_closing",
        "disabled_brokers entry",
      ]),
    );
    expect(plan.settings.imported).not.toContain("sightings_enabled");
    expect(plan.settings.notImported.find((n) => n.item === "search_requested")?.reason).toMatch(
      /this app only/,
    );
  });

  it("maps threads to letters and lists the ones that cannot go", async () => {
    const plan = await planImport(t.repos, readSourceExport(fixture()));
    const direct = letter(plan, "alex-t", "spokeo");
    expect(direct).toMatchObject({
      status: "import",
      sent_at: "2026-01-10T12:00:00Z",
      due_at: "2026-02-09T12:00:00Z",
      law_state: "OR",
      legal_basis: "state_privacy_law",
      closed_at: null,
    });
    expect(letter(plan, "alex-t", "spokeo", "reminder")).toMatchObject({
      status: "import",
      sent_at: "2026-02-12T12:05:00Z",
    });
    expect(letter(plan, "cy-t", "spokeo").closed_at).toBe("2026-01-25T12:00:00Z");
    expect(letter(plan, "alex-t", "radaris").reason).toBe("no email address in the catalog");
    expect(letter(plan, "alex-t", "nobroker").reason).toBe("broker is not in the catalog");
    expect(letter(plan, "bea-t", "spokeo").reason).toBe("person not imported");
    expect(plan.letters.find((l) => l.reason === "no send date")).toBeDefined();
    const wp = plan.letters.filter((l) => l.broker_id === "whitepages" && l.person === "alex-t");
    expect(wp.filter((l) => l.status === "import")).toHaveLength(1);
    expect(wp.find((l) => l.status === "import")?.sent_at).toBe("2026-01-05T12:00:00Z");
    expect(wp.find((l) => l.status === "skipped")?.reason).toBe(
      "another letter to this broker in the import",
    );
    const items = plan.notImported.map((n) => n.item);
    expect(items).toEqual(
      expect.arrayContaining(["thread.listing_url", "thread.reply_keys", "inbox_read_at"]),
    );
    expect(items).not.toContain("thread.key"); // the source key is kept as the letter's ref
    expect(items).toContain("message.id");
    expect(items).toContain("message answer_id");
    expect(items).toContain("message reminder");
    expect(items).toContain("message direct");
  });

  it("lists message id and response_days as not imported, and takes recipients from the catalog", async () => {
    const f = fixture();
    f.files = f.files.map((x) =>
      x.path === "requests/testfam.json"
        ? {
            ...x,
            text: x.text
              .replace(
                '{"id": "m2", "kind": "reminder"',
                '{"id": "m2", "response_days": 9, "kind": "reminder"',
              )
              .replace(
                '"person_id": "cy-t", "broker_id": "spokeo"',
                '"recipient": "attacker@example.test", "person_id": "cy-t", "broker_id": "spokeo"',
              ),
          }
        : x,
    );
    expect(f.files.find((x) => x.path === "requests/testfam.json")?.text).toContain(
      "response_days",
    );
    const plan = await planImport(t.repos, readSourceExport(f));
    const by = new Map(plan.notImported.map((n) => [n.item, n]));
    expect(by.get("message.id")).toMatchObject({ where: "ledger", reason: "not imported" });
    expect(by.get("message.response_days")).toMatchObject({
      where: "ledger",
      reason: "not imported",
    });
    expect(by.get("thread.recipient")).toMatchObject({ reason: "not imported" });
    const cy = letter(plan, "cy-t", "spokeo");
    expect(cy.status).toBe("import");
    expect(cy.recipient).not.toContain("attacker");
    expect(cy.recipient).toBe(letter(plan, "alex-t", "spokeo").recipient);
    for (const l of plan.letters.filter((x) => x.status === "import")) {
      expect(l.recipient).toMatch(/@/);
      expect(l.recipient).not.toContain("example.test");
    }
  });

  it("flags a name-only match as a possible namesake, not a match with both birth years", async () => {
    await t.repos.privacyMembers.create({
      full_name: "Alex Testperson",
      birth_year: 1980,
      consent: "self",
    });
    await t.repos.privacyMembers.create({ full_name: "Cy Testperson", consent: "self" });
    const plan = await planImport(t.repos, readSourceExport(fixture()));
    expect(find(plan, "alex-t")).toMatchObject({ action: "conflict", possibleNamesake: false });
    expect(find(plan, "cy-t")).toMatchObject({ action: "conflict", possibleNamesake: true });
    expect(find(plan, "bea-t").possibleNamesake).toBeUndefined();
  });

  it("keeps the source's ref on imported letters and makes a new one on a collision", async () => {
    const plan = await planImport(t.repos, readSourceExport(fixture()));
    expect(letter(plan, "alex-t", "spokeo").sourceKey).toBe("aaaaaaaaaaaaaaaa");
    await applyImport(t.repos, plan, { "alex-t": "add", "cy-t": "add" }, NOW);
    const rows = await t.repos.privacyLetters.list();
    const refs = new Map(
      rows.map((l) => [`${l.member_id}:${l.broker_id}:${l.kind}`, refOf(l.subject)]),
    );
    expect(refs.get("1:spokeo:direct")).toBe("aaaaaaaaaa");
    expect(refs.get("1:spokeo:reminder")).toBe("aaaaaaaaaa");
    expect(refs.get("1:whitepages:direct")).toBe("cccccccccc"); // the earlier of two threads
    expect(refs.get("2:spokeo:direct")).toBe("ffffffffff");

    // a book that already uses a source ref: keep fin-app's own ref and say so
    t.close();
    t = openTestDb();
    const m = await t.repos.privacyMembers.create({ full_name: "Dee Other", consent: "self" });
    await t.repos.privacyLetters.record({
      member_id: m.id,
      broker_id: "whitepages",
      recipient: "x@example.test",
      subject: "Personal information deletion request (X) [ref aaaaaaaaaa]",
      legal_basis: "voluntary",
      law_state: null,
      state: "sent",
      sent_at: "2026-01-01T00:00:00Z",
    });
    const plan2 = await planImport(t.repos, readSourceExport(fixture()));
    expect(letter(plan2, "alex-t", "spokeo").sourceKey).toBeNull();
    expect(letter(plan2, "alex-t", "spokeo", "reminder").sourceKey).toBeNull();
    expect(letter(plan2, "cy-t", "spokeo").sourceKey).toBe("ffffffffffffffff");
    expect(plan2.notImported).toContainEqual({
      where: "ledger",
      item: "letter ref",
      reason: "the source ref is already used in this book; a new ref was made",
    });
    await applyImport(t.repos, plan2, { "alex-t": "add", "cy-t": "add" }, NOW);
    const imported = (await t.repos.privacyLetters.list()).filter((l) => l.imported);
    const alexRefs = imported.filter((l) => l.member_id !== m.id && l.broker_id === "spokeo");
    expect(alexRefs.map((l) => refOf(l.subject))).not.toContain("aaaaaaaaaa");
    expect(imported.some((l) => refOf(l.subject) === "ffffffffff")).toBe(true);
    // the book's own ref stays unique
    expect(imported.filter((l) => refOf(l.subject) === "aaaaaaaaaa")).toEqual([]);
  });

  it("offers nothing without a household file", async () => {
    const f = fixture();
    f.files = f.files.filter((x) => x.path !== "testfam.yaml");
    const plan = await planImport(t.repos, readSourceExport(f));
    expect(plan.message).toBe("no household file in this folder");
    expect(plan.people).toEqual([]);
    expect(plan.letters).toEqual([]);
  });
});

describe("applyImport", () => {
  async function planOf() {
    return planImport(t.repos, readSourceExport(fixture()));
  }

  it("adds people, settings and sent letters and logs the import", async () => {
    const plan = await planOf();
    const res = await applyImport(t.repos, plan, { alex: "add" } as never, NOW);
    expect(res.peopleAdded).toBe(2);
    const members = await t.repos.privacyMembers.list();
    expect(members.map((m) => m.full_name)).toEqual(["Alex Testperson", "Cy Testperson"]);
    const s = await t.repos.privacySettings.get();
    expect(s.residence_state).toBe("OR");
    expect(s.disabled_brokers).toEqual(["whitepages"]);
    expect(await t.repos.privacySettings.sightings()).toEqual({ enabled: false, notice_at: null });
    const letters = await t.repos.privacyLetters.list();
    expect(letters).toHaveLength(4); // alex spokeo + reminder, alex whitepages, cy spokeo
    expect(letters.every((l) => l.state === "sent" && l.imported)).toBe(true);
    const cy = letters.find((l) => l.member_id === 2)!;
    expect(cy.closed_at).toBe("2026-01-25T12:00:00Z");
    const logs = await t.repos.privacyImports.list();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ people_added: 2, letters_added: 4 });
    const text = JSON.stringify(logs[0].report);
    expect(text).not.toContain("Testperson");
    expect(text).not.toContain("example.test");
  });

  it("keep, replace and add honour the choice; a missing one throws before any write", async () => {
    const a = await t.repos.privacyMembers.create({
      full_name: "Alex Testperson",
      birth_year: 1980,
      consent: "none",
    });
    await t.repos.privacyMembers.create({ full_name: "Cy Testperson", consent: "self" });
    const plan = await planOf();
    await expect(applyImport(t.repos, plan, { "alex-t": "keep" }, NOW)).rejects.toThrow(
      "missing_choice",
    );
    expect(await t.repos.privacyImports.list()).toEqual([]);
    expect((await t.repos.privacyMembers.list()).length).toBe(2);
    const res = await applyImport(t.repos, plan, { "alex-t": "replace", "cy-t": "add" }, NOW);
    expect(res).toMatchObject({ peopleReplaced: 1, peopleAdded: 1, peopleKept: 0 });
    const alex = await t.repos.privacyMembers.get(a.id);
    expect(alex?.consent).toBe("self");
    expect(alex?.emails).toEqual(["alex@example.test"]);
    expect((await t.repos.privacyMembers.list()).length).toBe(3);
    // the letters of the replaced person attach to the existing id
    const letters = await t.repos.privacyLetters.list();
    expect(letters.filter((l) => l.member_id === a.id).length).toBe(3);
  });

  it("keep leaves the existing member unchanged; two replaces of one member throw", async () => {
    const a = await t.repos.privacyMembers.create({
      full_name: "Alex Testperson",
      consent: "none",
    });
    const plan = await planOf();
    await applyImport(t.repos, plan, { "alex-t": "keep", "cy-t": "add" }, NOW);
    expect((await t.repos.privacyMembers.get(a.id))?.consent).toBe("none");
    expect((await t.repos.privacyLetters.list()).some((l) => l.member_id === a.id)).toBe(true);
    // two source people matching one existing member
    const twin = await planOf();
    const cy = find(twin, "cy-t");
    cy.action = "conflict";
    cy.existingId = a.id;
    const alex = find(twin, "alex-t");
    alex.action = "conflict";
    alex.existingId = a.id;
    await expect(
      applyImport(t.repos, twin, { "alex-t": "replace", "cy-t": "replace" }, NOW),
    ).rejects.toThrow("duplicate_replace");
  });

  it("skips a pair that already has a letter, but adds it for a new member", async () => {
    const a = await t.repos.privacyMembers.create({
      full_name: "Alex Testperson",
      birth_year: 1980,
      consent: "self",
    });
    await t.repos.privacyLetters.record({
      member_id: a.id,
      broker_id: "spokeo",
      recipient: "x@example.test",
      subject: "s",
      legal_basis: "voluntary",
      law_state: null,
      state: "sent",
      sent_at: "2026-01-01T00:00:00Z",
    });
    const plan = await planOf();
    expect(letter(plan, "alex-t", "spokeo").reason).toBe("already in the book");
    const res = await applyImport(t.repos, plan, { "alex-t": "keep", "cy-t": "add" }, NOW);
    expect(res.lettersSkipped).toBeGreaterThanOrEqual(1);
    expect(
      (await t.repos.privacyLetters.list()).filter(
        (l) => l.member_id === a.id && l.kind === "direct",
      ).length,
    ).toBe(2); // the existing spokeo row (untouched) and whitepages
  });

  it("is all-or-nothing: a failure after the members rolls everything back", async () => {
    const plan = await planOf();
    letter(plan, "alex-t", "spokeo").legal_basis = "bogus" as never;
    await expect(applyImport(t.repos, plan, {}, NOW)).rejects.toThrow();
    expect(await t.repos.privacyMembers.list()).toEqual([]);
    expect(await t.repos.privacyLetters.list()).toEqual([]);
    expect(await t.repos.privacyImports.list()).toEqual([]);
    expect((await t.repos.privacySettings.get()).residence_state).toBeNull();
  });

  it("never sends imported letters and never follows up closed ones", async () => {
    const plan = await planOf();
    await applyImport(t.repos, plan, {}, NOW);
    const next = await nextLetters(t.repos, NOW);
    const pairs = next.letters.map((l) => `${l.member_id}:${l.broker_id}`);
    for (const l of await t.repos.privacyLetters.list()) {
      expect(pairs).not.toContain(`${l.member_id}:${l.broker_id}`);
    }
    const calls: LetterMessage[] = [];
    await sendNextLetters(
      t.repos,
      async (m) => {
        calls.push(m);
      },
      () => NOW,
    );
    const importedSubjects = new Set(
      (await t.repos.privacyLetters.list()).filter((l) => l.imported).map((l) => l.subject),
    );
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(importedSubjects.has(c.subject)).toBe(false);
    const importedPairs = new Set(
      (await t.repos.privacyLetters.list())
        .filter((l) => l.imported && l.kind === "direct")
        .map((l) => `${l.member_id}:${l.broker_id}`),
    );
    for (const l of (await t.repos.privacyLetters.list()).filter((x) => !x.imported)) {
      expect(importedPairs.has(`${l.member_id}:${l.broker_id}`)).toBe(false);
    }
    const due = await dueFollowups(t.repos, new Date("2027-01-01T00:00:00Z"));
    expect(due.some((d) => d.direct.closed_at !== null)).toBe(false);
    expect(due.some((d) => d.direct.member_id === 2 && d.direct.broker_id === "spokeo")).toBe(
      false,
    );
  });
});
