import { afterEach, describe, expect, it } from "vitest";
import {
  CONFIRM,
  DEFAULT_LETTER_BODY,
  DEFAULT_LETTER_SUBJECT,
  composeDirect,
  fillLetterTemplate,
  type LetterWording,
} from "../../src/core/privacy/data-broker-letters";
import {
  BUILTIN_PLACEHOLDERS,
  checkCustomKey,
  checkCustomValue,
  checkTemplate,
} from "../../src/core/privacy/letter-template";
import {
  loadTemplateSetup,
  nextLetters,
  templateFor,
} from "../../src/core/privacy/data-broker-queue";
import {
  sendLetterAgain,
  type LetterMessage,
  type SendLetter,
} from "../../src/core/privacy/data-broker-send";
import { previewLetters } from "../../src/core/privacy/data-broker-preview";
import {
  parseBroker,
  parseHousehold,
  type Household,
} from "../../src/core/privacy/data-broker-types";
import { openTestDb, type TestDb } from "../support/test-db";

// All values are invented: .test domains.
const HOUSEHOLD: Household = parseHousehold({
  id: "example-family",
  residence_state: "NC",
  contact_email: null,
  members: [
    {
      id: "p1",
      full_name: "Avery Example",
      addresses: [{ city: "Springfield", state: "NC" }],
      emails: ["avery@example.test"],
      consent: "self",
    },
    {
      id: "p2",
      full_name: "Jordan Example",
      addresses: [{ city: "Springfield", state: "NC" }],
      consent: "agreed",
    },
  ],
});
const SPOKEO = parseBroker({
  id: "spokeo",
  name: "Spokeo",
  domain: "spokeo.test",
  kind: "people_search",
  privacy_email: "privacy@spokeo.example.test",
});
const NOW = new Date(Date.UTC(2026, 11, 16));

/** The first letter's body exactly as it was composed before templates existed. */
function legacyBody(request: string, w: LetterWording, signer: string): string {
  const intro = w.intro ? [w.intro, ""] : [];
  const closing = w.closing ? [w.closing, ""] : [];
  return ["Hello,", "", ...intro, request, "", ...closing, signer].join("\n");
}

function requestOf(body: string): string {
  const start = body.indexOf("I am asking you");
  return body.slice(start, body.indexOf(CONFIRM) + CONFIRM.length);
}

describe("fillLetterTemplate", () => {
  it("fills in one pass: a value that looks like a placeholder is not filled again", () => {
    expect(fillLetterTemplate("A {x} B {y}", { x: "{y}", y: "2" })).toBe("A {y} B 2");
  });

  it("drops a line holding only an empty placeholder with one blank line after it", () => {
    const t = "one\n\n{a}\n\ntwo\n{b}\nthree";
    expect(fillLetterTemplate(t, { a: "", b: "" })).toBe("one\n\ntwo\nthree");
    expect(fillLetterTemplate(t, { a: "A", b: "B" })).toBe("one\n\nA\n\ntwo\nB\nthree");
  });

  it("fills a missing key as empty", () => {
    expect(fillLetterTemplate("x {nope} y", {})).toBe("x  y");
  });
});

describe("the default templates", () => {
  it("compose a letter byte-identical to the one made before templates, owner and agreed", () => {
    const w: LetterWording = { intro: "Hello again.", closing: "With thanks." };
    for (const wording of [w, { intro: null, closing: null }]) {
      for (const id of ["p1", "p2"]) {
        const plain = composeDirect(HOUSEHOLD, SPOKEO, id, wording);
        const viaTemplate = composeDirect(HOUSEHOLD, SPOKEO, id, wording, {
          subject: DEFAULT_LETTER_SUBJECT,
          body: DEFAULT_LETTER_BODY,
          now: NOW,
        });
        const person = HOUSEHOLD.members.find((m) => m.id === id)!;
        const effective = id === "p1" ? wording : { intro: null, closing: null };
        expect(viaTemplate.body).toBe(plain.body);
        expect(plain.body).toBe(legacyBody(requestOf(plain.body), effective, person.full_name));
        expect(viaTemplate.subject).toBe(plain.subject);
        expect(plain.subject).toMatch(
          /^Personal information deletion request \(Spokeo\) \[ref [0-9a-f]{10}\]$/,
        );
      }
    }
  });
});

describe("composeDirect with a template", () => {
  const body = [
    "Dear {broker} team,",
    "",
    "{intro}",
    "",
    "{request}",
    "",
    "Case: {case_no}",
    "Sent {date} for {first_name}.",
    "",
    "{signer}",
  ].join("\n");

  it("fills every placeholder and appends the ref to the subject", () => {
    const a = composeDirect(
      HOUSEHOLD,
      SPOKEO,
      "p1",
      { intro: "Hi there.", closing: null },
      {
        subject: "Request from {name} to {broker}",
        body,
        fields: { case_no: "C-42" },
        now: NOW,
      },
    );
    expect(a.subject).toMatch(/^Request from Avery Example to Spokeo \[ref [0-9a-f]{10}\]$/);
    expect(a.body.startsWith("Dear Spokeo team,\n\nHi there.\n\nI am asking you")).toBe(true);
    expect(a.body).toContain(
      `${CONFIRM}\n\nCase: C-42\nSent 16 December 2026 for Avery.\n\nAvery Example`,
    );
    expect(a.body).toContain("- Name: Avery Example");
  });

  it("applies to an agreed member too, with the owner's words left out of their letter", () => {
    const a = composeDirect(
      HOUSEHOLD,
      SPOKEO,
      "p2",
      { intro: "Hi there.", closing: null },
      {
        body,
        fields: { case_no: "D-7" },
        now: NOW,
      },
    );
    expect(a.body).not.toContain("Hi there.");
    expect(a.body).toContain("Case: D-7");
    expect(a.body.endsWith("Jordan Example")).toBe(true);
  });

  it("keeps a multi-line custom value out of the subject's single line", () => {
    const a = composeDirect(HOUSEHOLD, SPOKEO, "p1", undefined, {
      subject: "Re {case_no}",
      fields: { case_no: "line one\nline two" },
    });
    expect(a.subject).toMatch(/^Re line one line two \[ref [0-9a-f]{10}\]$/);
  });
});

describe("checkTemplate", () => {
  const OK = "Hello,\n\n{request}\n\nThank you,\n{signer}";

  it("accepts a valid body and a valid subject, and blank means the default", () => {
    expect(checkTemplate("letter_body_template", OK).errors).toEqual([]);
    expect(checkTemplate("letter_subject_template", "Deletion for {name} ({broker})").clean).toBe(
      "Deletion for {name} ({broker})",
    );
    expect(checkTemplate("letter_body_template", "  ").clean).toBeNull();
    expect(checkTemplate("letter_body_template", null).errors).toEqual([]);
  });

  it("accepts every built-in placeholder in the body", () => {
    const all = BUILTIN_PLACEHOLDERS.map((k) => `{${k}}`).join(" ");
    expect(checkTemplate("letter_body_template", all).errors).toEqual([]);
  });

  it("refuses a body without {request} or with two", () => {
    expect(checkTemplate("letter_body_template", "Hello\n{signer}").errors.join()).toMatch(
      /exactly once/,
    );
    expect(checkTemplate("letter_body_template", "{request}\n{request}").errors.join()).toMatch(
      /exactly once/,
    );
  });

  it("refuses {signer} twice but allows it once or never", () => {
    expect(
      checkTemplate("letter_body_template", "{request}\n{signer}\n{signer}").errors.join(),
    ).toMatch(/signer.*at most once/);
    expect(checkTemplate("letter_body_template", "{request}").errors).toEqual([]);
  });

  it("refuses an unknown placeholder without echoing it, and accepts a known custom key", () => {
    const bad = checkTemplate("letter_body_template", "{request}\n{nopeKey}");
    expect(bad.clean).toBeNull();
    expect(bad.errors.join()).toMatch(/unknown placeholder/);
    expect(bad.errors.join()).not.toContain("nopeKey");
    expect(
      checkTemplate("letter_body_template", "{request}\n{case_no}", ["case_no"]).errors,
    ).toEqual([]);
  });

  it("refuses a web address, an email, a header line, a listing look-alike and a legal claim", () => {
    for (const words of [
      "see http://x.test",
      "write to me at a@b.test",
      "Bcc: someone",
      "- Name: someone",
      "under the privacy law",
    ]) {
      const r = checkTemplate("letter_body_template", `${words}\n{request}`);
      expect(r.clean, words).toBeNull();
      expect(r.errors.length, words).toBeGreaterThan(0);
      expect(r.errors.join(), words).not.toContain(words);
    }
  });

  it("allows 1200 characters and 24 lines in a body and refuses more", () => {
    const line = "x".repeat(49);
    const ok = `{request}\n${Array.from({ length: 22 }, () => line).join("\n")}`;
    expect(ok.split("\n")).toHaveLength(23);
    expect(checkTemplate("letter_body_template", ok).errors).toEqual([]);
    const tooLong = `{request}\n${"y".repeat(1201)}`;
    expect(checkTemplate("letter_body_template", tooLong).errors.join()).toMatch(/1200 characters/);
    const tooMany = `{request}\n${Array.from({ length: 25 }, () => "z").join("\n")}`;
    expect(checkTemplate("letter_body_template", tooMany).errors.join()).toMatch(/24 lines/);
  });

  it("refuses a subject over one line, over 120 characters, or holding a block placeholder", () => {
    expect(checkTemplate("letter_subject_template", "one\ntwo").errors.join()).toMatch(/one line/);
    expect(checkTemplate("letter_subject_template", "a".repeat(121)).errors.join()).toMatch(/120/);
    expect(checkTemplate("letter_subject_template", "a".repeat(120)).errors).toEqual([]);
    for (const k of ["request", "intro", "closing"]) {
      expect(checkTemplate("letter_subject_template", `x {${k}}`).errors.join()).toMatch(
        /can't hold/,
      );
    }
  });

  it("refuses a stray brace", () => {
    expect(
      checkTemplate("letter_body_template", "{request}\n{ oops").errors.length,
    ).toBeGreaterThan(0);
  });
});

describe("custom field rules", () => {
  it("accepts a lowercase key and refuses bad shapes and built-in names", () => {
    expect(checkCustomKey("case_no")).toEqual([]);
    for (const bad of ["Case", "1a", "a-b", "", "a".repeat(32), "name", "request"]) {
      expect(checkCustomKey(bad).length, bad).toBeGreaterThan(0);
    }
    expect(checkCustomKey("a".repeat(31))).toEqual([]);
  });

  it("checks a value with the owner-words rules at 600 characters and 8 lines", () => {
    expect(checkCustomValue("").errors).toEqual([]);
    expect(checkCustomValue("A-12 (second)").clean).toBe("A-12 (second)");
    expect(checkCustomValue("see http://x.test").errors.length).toBeGreaterThan(0);
    expect(checkCustomValue("z".repeat(601)).errors.join()).toMatch(/600/);
    expect(checkCustomValue(Array.from({ length: 9 }, () => "z").join("\n")).errors.join()).toMatch(
      /8 lines/,
    );
  });
});

// ------------------------------------------------------------------ with a book

let t: TestDb;
afterEach(() => t?.close());

/** A book at data-brokers module version 2. */
function v2Book(): TestDb {
  return openTestDb({ newBook: true, modules: ["data-brokers"] });
}

async function settingsReady(): Promise<void> {
  const d = await t.repos.privacySettings.get();
  await t.repos.privacySettings.save({ ...d, residence_state: "NC", daily_cap: 50 });
}

const addMember = (consent: "self" | "agreed" | "none", name: string) =>
  t.repos.privacyMembers.create({
    full_name: name,
    addresses: [{ city: "Springfield", state: "NC", street: null, postal_code: null }],
    consent,
  });

describe("settings, custom fields and the queue on a version 2 book", () => {
  it("saves a valid template, refuses invalid ones naming the field, and uses it in the next letter", async () => {
    t = v2Book();
    await settingsReady();
    const avery = await addMember("self", "Avery Example");
    const d = await t.repos.privacySettings.get();
    for (const body of [
      "no request here",
      "{request}\n{request}",
      "{request}\n{nope}",
      "see http://x.test\n{request}",
    ]) {
      const err = await t.repos.privacySettings
        .save({ ...d, letter_body_template: body })
        .catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain("letter_body_template");
      expect((err as Error).message).not.toContain("nope");
    }
    await t.repos.privacySettings.save({
      ...d,
      letter_subject_template: "Removal for {name}",
      letter_body_template: "Dear {broker},\n\n{request}\n\n{signer}",
    });
    const stored = await t.repos.privacySettings.get();
    expect(stored.letter_body_template).toContain("Dear {broker}");
    const { letters, templateFallback } = await nextLetters(t.repos, NOW);
    const mine = letters.find((l) => l.member_id === avery.id)!;
    expect(mine.subject).toMatch(/^Removal for Avery Example \[ref [0-9a-f]{10}\]$/);
    expect(mine.body.startsWith("Dear ")).toBe(true);
    expect(templateFallback).toBeUndefined();
    // saving other settings leaves the templates alone
    await t.repos.privacySettings.save({ ...(await t.repos.privacySettings.get()), daily_cap: 7 });
    expect((await t.repos.privacySettings.get()).letter_subject_template).toBe(
      "Removal for {name}",
    );
    // null clears back to the default
    await t.repos.privacySettings.save({
      ...(await t.repos.privacySettings.get()),
      letter_subject_template: null,
      letter_body_template: null,
    });
    expect((await t.repos.privacySettings.get()).letter_body_template).toBeNull();
  });

  it("a person's custom field overrides the household's, in that person's queued letter only", async () => {
    t = v2Book();
    await settingsReady();
    const avery = await addMember("self", "Avery Example");
    const jordan = await addMember("agreed", "Jordan Example");
    const d = await t.repos.privacySettings.get();
    await t.repos.privacyCustomFields.upsert({
      member_id: null,
      key: "case_no",
      label: "Case",
      value: "HOUSE-1",
    });
    await t.repos.privacyCustomFields.upsert({
      member_id: avery.id,
      key: "case_no",
      label: "Case",
      value: "AVERY-2",
    });
    await t.repos.privacySettings.save({
      ...d,
      letter_body_template: "{request}\n\nCase {case_no}\n{signer}",
    });
    const { letters } = await nextLetters(t.repos, NOW);
    const mine = letters.find((l) => l.member_id === avery.id)!;
    expect(mine.body).toContain("Case AVERY-2\n");
    expect(mine.body).not.toContain("HOUSE-1");
    // the daily cap may leave the second member out of the queue; the preview shows theirs
    const previews = await previewLetters(t.repos);
    expect(previews.find((p) => p.member_id === jordan.id)!.body).toContain("Case HOUSE-1\n");
  });

  it("custom fields: validation, update by key, order, delete and cascade with the member", async () => {
    t = v2Book();
    const m = await addMember("self", "Avery Example");
    const repo = t.repos.privacyCustomFields;
    await expect(
      repo.upsert({ member_id: null, key: "Bad Key", label: "x", value: "y" }),
    ).rejects.toThrow(/key/);
    await expect(
      repo.upsert({ member_id: null, key: "name", label: "x", value: "y" }),
    ).rejects.toThrow(/built-in/);
    await expect(
      repo.upsert({ member_id: null, key: "k1", label: "x", value: "see http://x.test" }),
    ).rejects.toThrow(/value/);
    await expect(
      repo.upsert({ member_id: 9999, key: "k1", label: "x", value: "y" }),
    ).rejects.toThrow(/member/);
    const a = await repo.upsert({ member_id: null, key: "k1", label: "One", value: "v1" });
    const b = await repo.upsert({ member_id: null, key: "k2", label: "Two", value: "v2" });
    const again = await repo.upsert({ member_id: null, key: "k1", label: "One!", value: "v1b" });
    expect(again.id).toBe(a.id);
    expect(again.value).toBe("v1b");
    await repo.upsert({ member_id: m.id, key: "k1", label: "Mine", value: "mine" });
    await repo.reorder(null, [b.id, a.id]);
    const household = (await repo.list()).filter((f) => f.member_id === null);
    expect(household.map((f) => f.key)).toEqual(["k2", "k1"]);
    await expect(repo.reorder(null, [a.id])).rejects.toThrow(/each field once/);
    await repo.remove(b.id);
    expect((await repo.list()).map((f) => f.key).sort()).toEqual(["k1", "k1"]);
    await t.repos.privacyMembers.archive(m.id);
    await t.db.execute("DELETE FROM privacy_members WHERE id = ?", [m.id]);
    expect((await repo.list()).every((f) => f.member_id === null)).toBe(true);
  });

  it("falls back to the default letter, flagged, when a stored template went invalid", async () => {
    t = v2Book();
    await settingsReady();
    const avery = await addMember("self", "Avery Example");
    const d = await t.repos.privacySettings.get();
    await t.repos.privacyCustomFields.upsert({
      member_id: null,
      key: "case_no",
      label: "Case",
      value: "C-1",
    });
    await t.repos.privacySettings.save({
      ...d,
      letter_body_template: "{request}\n{case_no}\n{signer}",
    });
    const field = (await t.repos.privacyCustomFields.list())[0];
    await t.repos.privacyCustomFields.remove(field.id);
    const r = await nextLetters(t.repos, NOW);
    expect(r.templateFallback).toBe(true);
    const mine = r.letters.find((l) => l.member_id === avery.id)!;
    expect(mine.body.startsWith("Hello,\n\n")).toBe(true);
    expect(mine.body).not.toContain("C-1");
    // unrelated settings still save while the stored template is stale
    await t.repos.privacySettings.save({ ...(await t.repos.privacySettings.get()), daily_cap: 9 });
  });

  it("resend uses the templates", async () => {
    t = v2Book();
    await settingsReady();
    const avery = await addMember("self", "Avery Example");
    const d = await t.repos.privacySettings.get();
    await t.repos.privacySettings.save({ ...d, letter_subject_template: "Again for {first_name}" });
    const first = (await nextLetters(t.repos, NOW)).letters.find((l) => l.member_id === avery.id)!;
    await t.repos.privacyLetters.claim({
      member_id: avery.id,
      broker_id: first.broker_id,
      recipient: first.recipient,
      subject: first.subject,
      legal_basis: first.legal_basis,
      law_state: first.law_state,
      state: "failed",
      error_code: "offline",
    });
    const row = (await t.repos.privacyLetters.list())[0];
    const sent: LetterMessage[] = [];
    const send: SendLetter = async (m) => {
      sent.push(m);
    };
    const res = await sendLetterAgain(t.repos, row, send);
    expect(res.outcome).toBe("sent");
    expect(sent[0].subject).toMatch(/^Again for Avery \[ref [0-9a-f]{10}\]$/);
  });
});

describe("composition safety: the filled letter obeys the text rules", () => {
  const cases: {
    name: string;
    subject?: string;
    body?: string;
    key?: string;
    value?: string;
    bad: string;
  }[] = [
    { name: "broker name then .com (body)", body: "See {broker}.com\n{request}", bad: ".com" },
    {
      name: "broker name then .com (subject)",
      subject: "{broker}.com removal",
      bad: ".com removal",
    },
    {
      name: "example{x} with .com",
      body: "example{x}\n{request}",
      key: "x",
      value: ".com",
      bad: "example.com",
    },
    {
      name: "{x}: 12345",
      body: "{x}: 12345\n{request}",
      key: "x",
      value: "Reference",
      bad: "Reference: 12345",
    },
    { name: "- {x}", body: "- {x}\n{request}", key: "x", value: "Page one", bad: "- Page one" },
    {
      name: "consumer {x}",
      body: "consumer {x}\n{request}",
      key: "x",
      value: "privacy",
      bad: "consumer privacy",
    },
    { name: "tel{x}", body: "tel{x}\n{request}", key: "x", value: ":5550100", bad: "tel:5550100" },
  ];
  for (const c of cases) {
    it(`never sends ${c.name}`, async () => {
      t = v2Book();
      await settingsReady();
      const avery = await addMember("self", "Avery Example");
      const d = await t.repos.privacySettings.get();
      if (c.key !== undefined) {
        await t.repos.privacyCustomFields
          .upsert({ member_id: null, key: c.key, label: "X", value: c.value! })
          .catch(() => undefined);
      }
      let saved = true;
      await t.repos.privacySettings
        .save({
          ...d,
          letter_subject_template: c.subject ?? null,
          letter_body_template: c.body ?? null,
        })
        .catch(() => {
          saved = false;
        });
      const r = await nextLetters(t.repos, NOW);
      const mine = r.letters.find((l) => l.member_id === avery.id)!;
      expect(mine.body).not.toContain(c.bad);
      expect(mine.subject).not.toContain(c.bad);
      if (saved) {
        expect(r.templateFallback).toBe(true);
        expect(mine.body.startsWith("Hello,\n\n")).toBe(true);
      }
    });
  }

  it("flags an invalid stored custom value instead of filling it silently", async () => {
    t = v2Book();
    await settingsReady();
    await addMember("self", "Avery Example");
    await t.db.execute(
      "INSERT INTO privacy_custom_fields (member_id, key, label, value, sort_order) VALUES (NULL, 'bad', 'B', 'see http://x.test', 0)",
    );
    const setup = await loadTemplateSetup(t.repos);
    expect(setup.fellBack).toBe(true);
  });

  it("checkTemplate sees a placeholder joined to .com at save time", () => {
    const r = checkTemplate("letter_body_template", "See {broker}.com\n{request}");
    expect(r.clean).toBeNull();
    expect(r.errors.join(" ")).toContain("letter_body_template");
  });

  // The owner's wording and the member's name joined to the template's words.
  const joins: {
    name: string;
    member?: string;
    intro?: string;
    subject?: string;
    body?: string;
    bad: string;
  }[] = [
    {
      name: "A: intro then com",
      intro: "Visit example.",
      body: "{intro}com\n{request}",
      bad: "example.com",
    },
    {
      name: "B: intro then :digits",
      intro: "Call tel",
      body: "Now {intro}:5550100\n{request}",
      bad: "tel:5550100",
    },
    {
      name: "D: name then com (subject)",
      member: "Avery Ex.",
      subject: "{name}com removal",
      bad: "Ex.com",
    },
    {
      name: "G: intro then privacy",
      intro: "My consumer",
      body: "{intro} privacy matters\n{request}",
      bad: "consumer privacy",
    },
  ];
  for (const c of joins) {
    it(`falls back for ${c.name} in the queue, the preview and a resend`, async () => {
      t = v2Book();
      await settingsReady();
      const avery = await addMember("self", c.member ?? "Avery Example");
      await t.repos.privacySettings.save({
        ...(await t.repos.privacySettings.get()),
        letter_intro: c.intro ?? null,
        letter_subject_template: c.subject ?? null,
        letter_body_template: c.body ?? null,
      });
      const r = await nextLetters(t.repos, NOW);
      expect(r.templateFallback).toBe(true);
      const mine = r.letters.find((l) => l.member_id === avery.id)!;
      expect(mine.body).not.toContain(c.bad);
      expect(mine.subject).not.toContain(c.bad);
      expect(mine.body.startsWith("Hello,\n\n")).toBe(true);

      const [p] = await previewLetters(t.repos, { now: NOW });
      expect(p.status).toBe("template_fallback");
      expect(`${p.subject}\n${p.body}`).not.toContain(c.bad);

      await t.repos.privacyLetters.claim({
        member_id: avery.id,
        broker_id: mine.broker_id,
        recipient: mine.recipient,
        subject: mine.subject,
        legal_basis: mine.legal_basis,
        law_state: mine.law_state,
        state: "failed",
        error_code: "offline",
      });
      const row = (await t.repos.privacyLetters.list())[0];
      const sent: LetterMessage[] = [];
      await sendLetterAgain(t.repos, row, async (m) => {
        sent.push(m);
      });
      expect(sent).toHaveLength(1);
      expect(`${sent[0].subject}\n${sent[0].body}`).not.toContain(c.bad);
    });
  }

  it("keeps a safe custom template for the owner with their own wording", async () => {
    t = v2Book();
    await settingsReady();
    const avery = await addMember("self", "Avery Example");
    await t.repos.privacySettings.save({
      ...(await t.repos.privacySettings.get()),
      letter_intro: "I write about my records.",
      letter_body_template: "Dear {broker},\n\n{intro}\n\n{request}\n\n{signer}",
    });
    const r = await nextLetters(t.repos, NOW);
    expect(r.templateFallback).toBeUndefined();
    expect(r.letters.find((l) => l.member_id === avery.id)!.body).toContain(
      "I write about my records.",
    );
  });
});

describe("previewLetters", () => {
  const count = async (tb: string): Promise<number> =>
    (await t.db.select<{ n: number }>(`SELECT COUNT(*) AS n FROM ${tb}`))[0].n;

  it("returns one entry per member, writes nothing and uses a draft over the stored templates", async () => {
    t = v2Book();
    await settingsReady();
    const avery = await addMember("self", "Avery Example");
    const jordan = await addMember("agreed", "Jordan Example");
    const blake = await addMember("none", "Blake Example");
    const tables = [
      "privacy_letters",
      "privacy_members",
      "privacy_settings",
      "privacy_custom_fields",
    ];
    const before = await Promise.all(tables.map(count));
    const out = await previewLetters(t.repos, {
      now: NOW,
      draft: {
        subject_template: "Draft for {name}",
        body_template: "{request}\n\n{signer} {case_no}",
        fields: [{ member_id: jordan.id, key: "case_no", value: "J-9" }],
      },
    });
    expect(await Promise.all(tables.map(count))).toEqual(before);
    expect(out.map((p) => p.member_id)).toEqual([avery.id, jordan.id, blake.id]);
    const byId = new Map(out.map((p) => [p.member_id, p]));
    expect(byId.get(avery.id)!.status).toBe("letter");
    expect(byId.get(avery.id)!.subject).toMatch(/^Draft for Avery Example \[ref /);
    expect(byId.get(jordan.id)!.body).toContain("Jordan Example J-9");
    expect(byId.get(blake.id)).toMatchObject({ status: "no_consent", subject: null, body: null });
    expect(byId.get(blake.id)!.reason).toMatch(/consent/);
    expect(
      (await previewLetters(t.repos, { memberId: jordan.id })).map((p) => p.member_id),
    ).toEqual([jordan.id]);
  });

  it("shows the default letter with the failed rules when a draft breaks one", async () => {
    t = v2Book();
    await settingsReady();
    await addMember("self", "Avery Example");
    const [p] = await previewLetters(t.repos, { draft: { body_template: "no request" } });
    expect(p.status).toBe("template_fallback");
    expect(p.reason).toContain("letter_body_template");
    expect(p.body!.startsWith("Hello,")).toBe(true);
  });

  it("marks template_fallback only for the member whose own value is unsafe", async () => {
    t = v2Book();
    await settingsReady();
    const avery = await addMember("self", "Avery Example");
    const jordan = await addMember("self", "Jordan Example");
    await t.db.execute(
      "INSERT INTO privacy_custom_fields (member_id, key, label, value, sort_order) VALUES (?, 'bad', 'B', 'see http://x.test', 0)",
      [jordan.id],
    );
    const out = await previewLetters(t.repos);
    const byId = new Map(out.map((p) => [p.member_id, p]));
    expect(byId.get(avery.id)!.status).toBe("letter");
    expect(byId.get(avery.id)!.reason).toBeNull();
    expect(byId.get(jordan.id)!.status).toBe("template_fallback");
  });

  it("picks the broker asked for, else the first with an email address", async () => {
    t = v2Book();
    await settingsReady();
    await addMember("self", "Avery Example");
    const [first] = await previewLetters(t.repos);
    expect(first.broker_id).not.toBeNull();
    const [missing] = await previewLetters(t.repos, { brokerId: "no-such-broker" });
    expect(missing.status).toBe("no_broker");
  });
});

describe("a book whose data-brokers module is still at version 1", () => {
  it("reads, queues, resends and previews with defaults and refuses a template save", async () => {
    t = openTestDb(); // the legacy path records the module at version 1 without the new schema
    expect(await t.repos.moduleSchema.version("data-brokers")).toBe(1);
    await settingsReady();
    const avery = await addMember("self", "Avery Example");
    const s = await t.repos.privacySettings.get();
    expect(s.letter_subject_template).toBeNull();
    expect(s.letter_body_template).toBeNull();
    expect(await t.repos.privacyCustomFields.list()).toEqual([]);
    expect((await loadTemplateSetup(t.repos)).fellBack).toBe(false);
    expect(templateFor(await loadTemplateSetup(t.repos), avery.id).fields).toEqual({});
    const { letters } = await nextLetters(t.repos, NOW);
    expect(letters.length).toBeGreaterThan(0);
    expect(letters[0].body.startsWith("Hello,\n\n")).toBe(true);
    const [p] = await previewLetters(t.repos);
    expect(p.status).toBe("letter");
    await t.repos.privacyLetters.claim({
      member_id: avery.id,
      broker_id: letters[0].broker_id,
      recipient: letters[0].recipient,
      subject: letters[0].subject,
      legal_basis: letters[0].legal_basis,
      law_state: letters[0].law_state,
      state: "failed",
      error_code: "offline",
    });
    const sentV1: LetterMessage[] = [];
    const again = await sendLetterAgain(
      t.repos,
      (await t.repos.privacyLetters.list())[0],
      async (m) => {
        sentV1.push(m);
      },
    );
    expect(again.outcome).toBe("sent");
    expect(sentV1[0].body.startsWith("Hello,\n\n")).toBe(true);
    await expect(
      t.repos.privacySettings.save({ ...s, letter_body_template: "{request}" }),
    ).rejects.toThrow(/letter templates/);
    await expect(
      t.repos.privacyCustomFields.upsert({ member_id: null, key: "k", label: "", value: "v" }),
    ).rejects.toThrow(/custom fields/);
    await t.repos.privacyData.deleteAll(); // no custom field table to delete from
    // catching the module up makes the same calls work with templates
    await t.db.applyModuleSchema?.("data-brokers");
    await t.repos.privacySettings.save({
      ...(await t.repos.privacySettings.get()),
      letter_body_template: "{request}",
    });
    expect((await t.repos.privacySettings.get()).letter_body_template).toBe("{request}");
  });
});
