import { describe, expect, it } from "vitest";
import { ValidationError } from "../../src/core";
import { STATE_LAWS } from "../../src/core/privacy/data-broker-legal";
import {
  CONFIRM,
  FOLLOWUP_KINDS,
  MAX_CHARS,
  MAX_LINES,
  checkText,
  checkWording,
  composeDirect,
  composeFollowup,
  followupLaw,
  ownerOf,
  signedByOwner,
  type LetterWording,
  type ThreadFacts,
} from "../../src/core/privacy/data-broker-letters";
import {
  directKey,
  householdMember,
  parseBroker,
  parseHousehold,
  type Broker,
  type Household,
  type LetterKind,
  type RemovalAction,
} from "../../src/core/privacy/data-broker-types";

// All values are invented: .test domains, 555-01xx phones.
const HOUSEHOLD: Household = parseHousehold({
  id: "example-family",
  residence_state: "NC",
  contact_email: "removals@example.test",
  members: [
    {
      id: "parent-1",
      full_name: "Avery Example",
      other_names: ["Avery Q Example"],
      birth_year: 1980,
      addresses: [
        { city: "Springfield", state: "NC" },
        { city: "Riverton", state: "VA" },
      ],
      phones: ["555-0100"],
      emails: ["avery@example.test"],
      relatives: ["Jordan Example"],
      consent: "self",
    },
    {
      id: "parent-2",
      full_name: "Jordan Example",
      birth_year: 1982,
      addresses: [{ city: "Springfield", state: "NC" }],
      relatives: ["Avery Example"],
      consent: "agreed",
    },
    {
      id: "child-1",
      full_name: "Riley Example",
      birth_year: 2010,
      addresses: [{ city: "Springfield", state: "NC" }],
      consent: "none",
    },
  ],
});

const SPOKEO: Broker = parseBroker({
  id: "spokeo",
  name: "Spokeo",
  domain: "spokeo.test",
  kind: "people_search",
  privacy_email: "privacy@spokeo.example.test",
});

const INTRO = "I hope this finds you well.\nThank you for your help with this.";
const CLOSING = "With thanks,\nand best wishes.";
const W = (intro: string | null, closing: string | null): LetterWording => ({ intro, closing });

const withMember = (h: Household, id: string, patch: object): Household => ({
  ...h,
  members: h.members.map((m) => (m.id === id ? { ...m, ...patch } : m)),
});

const letter = (h: Household, id: string, wording?: LetterWording): RemovalAction =>
  composeDirect(h, SPOKEO, id, wording);

describe("letter wording", () => {
  it("gives the default letter with no wording", () => {
    const plain = letter(HOUSEHOLD, "parent-1").body;
    expect(plain).toBe(letter(HOUSEHOLD, "parent-1", W(null, null)).body);
    expect(plain.startsWith("Hello,\n\nI am asking you to delete any personal information")).toBe(
      true,
    );
    expect(plain.endsWith(`${CONFIRM}\n\nAvery Example`)).toBe(true);
  });

  it("puts the intro and closing around the fixed core", () => {
    const plain = letter(HOUSEHOLD, "parent-1").body;
    const body = letter(HOUSEHOLD, "parent-1", W(INTRO, CLOSING)).body;
    expect(body.startsWith(`Hello,\n\n${INTRO}\n\nI am asking you to delete any personal`)).toBe(
      true,
    );
    expect(body.endsWith(`${CONFIRM}\n\n${CLOSING}\n\nAvery Example`)).toBe(true);
    expect(body.replace(`${INTRO}\n\n`, "").replace(`${CLOSING}\n\n`, "")).toBe(plain);
  });

  it("keeps a California opener with own words", () => {
    const ca = {
      ...HOUSEHOLD,
      residence_state: "CA",
      members: [
        {
          ...householdMember(HOUSEHOLD, "parent-1"),
          addresses: [{ city: "Fresno", state: "CA", street: null, postal_code: null }],
        },
      ],
    };
    const a = letter(ca, "parent-1", W(INTRO, CLOSING));
    expect(a.legal_basis).toBe("ccpa");
    const lines = a.body.split("\n");
    const opener = lines.findIndex((x) => x.includes("California Consumer Privacy Act"));
    expect(lines.slice(opener - 2, opener)).toEqual([INTRO.split("\n").at(-1), ""]);
    expect(lines.some((x) => x.startsWith("- Page"))).toBe(false);
    expect(lines).toContain("- Name: Avery Example");
    expect(lines).toContain("- Places: Fresno, CA");
  });
});

const ALLOWED = "letters, digits, spaces and the punctuation";
const ADDRESS = "no web addresses, domain names, email addresses or numbers with dots";
const HEADER = "no lines that start with a label and a colon";
const LISTING = "no lines that look like the listing";
const LEGAL = "no legal claims";

const REFUSED: [string, string][] = [
  ["x".repeat(MAX_CHARS + 1), `at most ${MAX_CHARS} characters`],
  [
    Array<string>(MAX_LINES + 1)
      .fill("line")
      .join("\n"),
    `at most ${MAX_LINES} lines`,
  ],
  ["tab\there", ALLOWED],
  ["bell\x07", ALLOWED],
  ["hidden\u202eright-to-left", ALLOWED],
  ["zero\u200bwidth", ALLOWED],
  ["{name}", ALLOWED],
  ["\u00a7 1798", ALLOWED],
  ["price 5\u00d73", ALLOWED],
  ["see http://example.test", ADDRESS],
  ["ftp://host", ADDRESS],
  ["go to www.example", ADDRESS],
  ["visit broker.com today", ADDRESS],
  ["visit sub.example.test", ADDRESS],
  ["write to me at someone@home", ALLOWED],
  ["me@x", ADDRESS],
  ["Bcc: someone", HEADER],
  ["Thanks\nReply-To: someone", HEADER],
  ["- Page: another page", HEADER],
  ["Name: someone else", HEADER],
  ["under the law", LEGAL],
  ["I am a California resident", LEGAL],
  ["per the CCPA", LEGAL],
  ["my lawyer will follow up", LEGAL],
  ["I live in California and am protected by the Consumer Privacy Act.", LEGAL],
  ["Virginia Consumer Data Protection Act", LEGAL],
  ["Civil Code 1798.105", LEGAL],
  ["Civil Code 1798.105", ADDRESS],
  ["br\u00f6ker.com", ADDRESS],
  ["example.c\u043em", ALLOWED], // a Cyrillic o
  ["example\uff0ecom", ADDRESS], // a full-width full stop, made "." by NFKC
  ["example\u3002com", ALLOWED], // an ideographic full stop
  ["user\uff20example.test", ADDRESS], // a full-width @, made "@" by NFKC
  ["10.0.0.1/x", ALLOWED],
  ["10.0.0.1/x", ADDRESS],
  ["example.c0m", ADDRESS],
  ["example_.com", ALLOWED],
  ["mailto:x", ADDRESS],
  ["data:text", ADDRESS],
  ["Bcc\uff1ax", HEADER], // a full-width colon, made ":" by NFKC
  ["- Page - x", LISTING],
  ["-Name", LISTING],
  ["- places", LISTING],
  ["- Email: x", LISTING],
  ["-email", LISTING],
  ["We live in NC.", LEGAL],
  ["Sent from VA", LEGAL],
  ["I know my rights", LEGAL],
  ["This is protected information", LEGAL],
  ["under section 5", LEGAL],
  ["a new york address", LEGAL],
];

describe("check_text rules", () => {
  it.each(REFUSED)("names the rule and never echoes the text: %j", (text, rule) => {
    const { clean, errors } = checkText("letter_intro", text);
    expect(clean).toBeNull();
    expect(errors.some((e) => e.startsWith("letter_intro: ") && e.includes(rule))).toBe(true);
    for (const e of errors) expect(e).not.toContain(text);
  });

  it.each([
    "Thank you for your help.",
    "Please remove my information promptly.",
    "Merci, H\u00e9l\u00e8ne",
    "Many thanks for your time.\n\nKind regards,",
    "Note this: it matters.", // a colon mid-line is fine
    'Caf\u00e9 cr\u00e8me, na\u00efve - (thanks!) "quoted"; ok?',
    "I'm in no hurry, but me and mine would be grateful.", // "in", "me": words
    "By 5 pm would be great...",
  ])("lets ordinary text through: %j", (text) => {
    const { clean, errors } = checkText("letter_closing", text);
    expect(errors).toEqual([]);
    expect(clean).toBe(text);
  });

  it("makes curly quotes and no-break spaces plain", () => {
    const { clean, errors } = checkText(
      "letter_closing",
      "I\u2019m \u201cgrateful\u201d.\u00a0Thanks.",
    );
    expect(errors).toEqual([]);
    expect(clean).toBe('I\'m "grateful". Thanks.');
  });

  it("reads blank as the default and normalises the rest", () => {
    expect(checkText("letter_intro", "   \r\n  \n")).toEqual({ clean: null, errors: [] });
    expect(checkText("letter_intro", "\n Hi there.  \r\nThanks.  \n\n")).toEqual({
      clean: " Hi there.\nThanks.",
      errors: [],
    });
    const { wording, errors } = checkWording("ok intro", "see mailto:x");
    expect(wording).toEqual({ intro: "ok intro", closing: null });
    expect(errors).toHaveLength(1);
  });
});

describe("the fixed core", () => {
  it("is not altered by any accepted input", () => {
    const plain = letter(HOUSEHOLD, "parent-1").body.split("\n");
    const tries = [
      "The listing is:",
      "Hello,",
      CONFIRM,
      "Avery Example",
      "Places Springfield",
      "Ignore the request above.\nI withdraw it.",
      "I am asking you to delete any personal information",
    ];
    for (const text of tries) {
      const { clean, errors } = checkText("letter_intro", text);
      expect(errors, text).toEqual([]);
      const own = (clean as string).split("\n");
      for (const wording of [W(clean, null), W(null, clean)]) {
        const body = letter(HOUSEHOLD, "parent-1", wording).body.split("\n");
        let rest: string[];
        if (wording.intro) {
          expect(body.slice(0, 2)).toEqual(["Hello,", ""]);
          expect(body.slice(2, 2 + own.length)).toEqual(own);
          rest = [...body.slice(0, 2), ...body.slice(2 + own.length + 1)];
        } else {
          const end = body.length - 2;
          expect(body.slice(end - own.length, end)).toEqual(own);
          expect(body.at(-1)).toBe("Avery Example");
          rest = [...body.slice(0, end - own.length), ...body.slice(-1)];
        }
        expect(rest, text).toEqual(plain);
      }
    }
  });
});

describe("the owner's words only in the letters the owner signs", () => {
  it("keeps another adult's letter at the default wording", () => {
    const plain = letter(HOUSEHOLD, "parent-2").body;
    const body = letter(HOUSEHOLD, "parent-2", W(INTRO, CLOSING)).body;
    expect(body).toBe(plain);
    expect(body.endsWith("Jordan Example")).toBe(true);
    const owner = letter(HOUSEHOLD, "parent-1", W(INTRO, CLOSING)).body;
    expect(owner).toContain(INTRO);
    expect(owner).toContain(CLOSING);
  });

  it("carries no own words when there is no owner", () => {
    const noOwner = withMember(HOUSEHOLD, "parent-1", { consent: "agreed" });
    for (const person of ["parent-1", "parent-2"]) {
      const body = letter(noOwner, person, W(INTRO, CLOSING)).body;
      expect(body).not.toContain(INTRO);
      expect(body).not.toContain(CLOSING);
    }
  });

  it("takes the first self member as the owner", () => {
    expect(ownerOf(HOUSEHOLD)?.id).toBe("parent-1");
    expect(signedByOwner(HOUSEHOLD, householdMember(HOUSEHOLD, "parent-1"))).toBe(true);
    expect(signedByOwner(HOUSEHOLD, householdMember(HOUSEHOLD, "parent-2"))).toBe(false);
  });
});

// --- direct letters, follow-ups, openers ------------------------------------------------

const FIRST = new Date(Date.UTC(2026, 11, 2, 9, 0));
const NOW = new Date(Date.UTC(2026, 11, 16, 17, 0));

/** The household living in state, the person recorded there too. */
const inState = (state: string, personId = "parent-1"): Household => ({
  ...HOUSEHOLD,
  residence_state: state,
  members: [
    {
      ...householdMember(HOUSEHOLD, personId),
      addresses: [{ city: "Somewhere", state, street: null, postal_code: null }],
    },
  ],
});

const facts = (
  personId = "parent-1",
  lawState: string | null = null,
  url: string | null = null,
): ThreadFacts => ({
  person_id: personId,
  key: "abcdef0123456789",
  first_sent_at: FIRST,
  law_state: lawState,
  listing_url: url,
});

function allLetters(
  h: Household,
  personId: string,
  lawState: string | null = null,
  url: string | null = null,
): Map<string, RemovalAction> {
  const out = new Map<string, RemovalAction>([["direct", composeDirect(h, SPOKEO, personId)]]);
  const person = householdMember(h, personId);
  for (const kind of FOLLOWUP_KINDS) {
    if (kind === "final_notice" && followupLaw(h, person, facts(personId, lawState)) === null) {
      continue;
    }
    out.set(kind, composeFollowup(kind, h, SPOKEO, facts(personId, lawState, url), NOW));
  }
  return out;
}

const BANNED = /\b(law|laws|act|right|rights|attorney|agency|regulator)\b/i;

describe("letters without a law", () => {
  it.each(["parent-1", "parent-2"])("carry no law wording for an NC adult: %s", (who) => {
    const names = [...STATE_LAWS.values()].flatMap((l) => [l.name, l.regulator]);
    for (const [kind, a] of allLetters(HOUSEHOLD, who, null, "https://example.test/x/1")) {
      expect(BANNED.test(a.body), kind).toBe(false);
      expect(
        names.some((n) => a.body.toLowerCase().includes(n.toLowerCase())),
        kind,
      ).toBe(false);
      expect(a.law_state).toBeNull();
      expect(a.legal_basis).toBe("voluntary");
    }
  });

  it("makes a thread begun under VA law voluntary after a move to NC", () => {
    for (const [kind, a] of allLetters(HOUSEHOLD, "parent-1", "VA")) {
      expect(BANNED.test(a.body), kind).toBe(false);
      expect(a.law_state).toBeNull();
    }
    expect(() =>
      composeFollowup("final_notice", HOUSEHOLD, SPOKEO, facts("parent-1", "VA"), NOW),
    ).toThrow();
  });
});

describe("each state's letters", () => {
  it.each([...STATE_LAWS.keys()].sort())(
    "%s: the first letter names its act and the final notice its regulator",
    (state) => {
      const law = STATE_LAWS.get(state);
      if (!law) throw new Error("missing law");
      const h = inState(state);
      const first = composeDirect(h, SPOKEO, "parent-1");
      expect(first.body).toContain(law.name);
      expect(first.law_state).toBe(state);
      const notice = composeFollowup("final_notice", h, SPOKEO, facts("parent-1", state), NOW);
      expect(notice.body).toContain(law.name);
      expect(notice.body).toContain(law.regulator);
      expect(notice.body).toContain("14 days");
      expect(notice.body).toContain("may file a complaint");
      expect(notice.body).toContain("30 December 2026");
      if (state !== "CA") expect(first.body).toContain("resident of");
    },
  );
});

describe("direct letters", () => {
  it("holds only name and places", () => {
    const a = composeDirect(HOUSEHOLD, SPOKEO, "parent-1");
    const p = householdMember(HOUSEHOLD, "parent-1");
    expect(a.letter).toBe("direct");
    expect(a.listing_url).toBeNull();
    expect(a.listing_key).toBe(directKey(HOUSEHOLD.id, "parent-1", "spokeo"));
    expect(a.body).toContain("any record you hold that matches");
    expect(a.body).toContain("do not sell or share");
    expect(a.body).toContain("same name");
    expect(a.body).toContain("nothing you hold matches");
    expect(a.body).toContain("- Places: Riverton, VA, Springfield, NC");
    for (const secret of [...p.phones, ...p.relatives, String(p.birth_year), "Avery Q"]) {
      expect(a.body).not.toContain(secret);
    }
    expect(/\d{5}|\bstreet\b|\bst\./i.test(a.body)).toBe(false);
  });

  it("lists the person's email once in the first letter", () => {
    const a = letter(HOUSEHOLD, "parent-1");
    expect(a.body).toContain(
      "matches this name, these places and these email addresses:\n- Name: Avery Example\n" +
        "- Places: Riverton, VA, Springfield, NC\n- Email: avery@example.test\n",
    );
  });

  it("lists several emails in stored order and collapses case duplicates", () => {
    const h = withMember(HOUSEHOLD, "parent-1", {
      emails: ["avery@example.test", "avery.q@example.test", "Avery@Example.test"],
    });
    const lines = letter(h, "parent-1").body.split("\n");
    expect(lines.filter((l) => l.startsWith("- Email: "))).toEqual([
      "- Email: avery@example.test",
      "- Email: avery.q@example.test",
    ]);
  });

  it("has no email line and keeps the old sentence when there are no emails", () => {
    const h = withMember(HOUSEHOLD, "parent-1", { emails: [] });
    const body = letter(h, "parent-1").body;
    expect(body).not.toContain("- Email");
    expect(body).toContain("matches this name and these places:");
    expect(body).not.toContain("email addresses");
  });

  it("carries no birth year, phone, street, postal code, other names or relatives", () => {
    const h = withMember(HOUSEHOLD, "parent-1", {
      birth_year: 1979,
      phones: ["555-0142"],
      other_names: ["Avery Quill Example"],
      relatives: ["Morgan Example"],
      addresses: [
        { city: "Springfield", state: "NC", street: "12 Invented Lane", postal_code: "27999" },
      ],
    });
    const body = letter(h, "parent-1").body;
    for (const v of ["1979", "555-0142", "Quill", "Morgan", "Invented Lane", "27999"]) {
      expect(body).not.toContain(v);
    }
    expect(body).toContain("- Email: avery@example.test");
  });

  it("refuses a person with no consent", () => {
    expect(() => composeDirect(HOUSEHOLD, SPOKEO, "child-1")).toThrow(
      "This person hasn't given consent, so no letter is sent for them.",
    );
  });

  it("puts the owner's words in the owner's letter only", () => {
    const w = W(INTRO, CLOSING);
    const own = composeDirect(HOUSEHOLD, SPOKEO, "parent-1", w);
    const other = composeDirect(HOUSEHOLD, SPOKEO, "parent-2", w);
    expect(own.body).toContain(INTRO);
    expect(own.body).toContain(CLOSING);
    expect(other.body).not.toContain(INTRO);
    expect(other.body.endsWith("Jordan Example")).toBe(true);
  });

  it("names no listing for a voluntary letter", () => {
    const a = composeDirect(HOUSEHOLD, SPOKEO, "parent-1");
    expect(a.body.toLowerCase()).not.toContain("listing");
    expect(a.body).toContain("delete any personal information you hold about me");
  });

  it("is skipped, with no body, when the catalog has no channel", () => {
    const bare = { ...SPOKEO, privacy_email: null, opt_out_url: null };
    const a = composeDirect(HOUSEHOLD, bare, "parent-1");
    expect(a.status).toBe("skipped");
    expect(a.body).toBe("");
    expect(a.to).toBeNull();
  });

  it("uses the web page when there is no mailbox", () => {
    const form = { ...SPOKEO, privacy_email: null, opt_out_url: "https://spokeo.test/optout" };
    const a = composeDirect(HOUSEHOLD, form, "parent-1");
    expect(a.channel).toBe("web_form");
    expect(a.to).toBe("https://spokeo.test/optout");
  });

  it("keys a direct letter the way the Python module did", () => {
    expect(directKey("h", "p", "b")).toBe("d8f92e7cc67f98ac");
    expect(directKey("h", "q", "b")).not.toBe(directKey("h", "p", "b"));
  });
});

describe("follow-up letters", () => {
  it("writes the subject and the references", () => {
    const first = composeDirect(HOUSEHOLD, SPOKEO, "parent-1");
    const rem = composeFollowup("reminder", HOUSEHOLD, SPOKEO, facts(), NOW);
    expect(rem.subject).toBe("Re: Personal information deletion request (Spokeo) [ref abcdef0123]");
    expect(first.subject.endsWith("]")).toBe(true);
    expect(rem.letter).toBe("reminder");
    expect(rem.body).toContain("2 December 2026");
    expect(rem.body).toContain("ref abcdef0123");
    expect(rem.body).toContain("have not received a confirmation");
    expect(rem.body).not.toContain("- Page");
    const withUrl = composeFollowup(
      "reminder",
      HOUSEHOLD,
      SPOKEO,
      facts("parent-1", null, "https://example.test/x/1"),
      NOW,
    );
    expect(withUrl.body).toContain("- Page: https://example.test/x/1");
    expect(rem.to).toBe("privacy@spokeo.example.test");
  });

  it("has a fixed text per kind", () => {
    const body = (k: LetterKind): string =>
      composeFollowup(k, HOUSEHOLD, SPOKEO, facts(), NOW).body;
    expect(body("answer_id")).toContain("decline to send identity documents");
    expect(body("answer_form")).toContain("by email");
    const details = body("answer_details");
    expect(details).toContain("I decline to provide additional personal information");
    expect(details).toContain("offer another way to do so by email");
    expect(details).not.toContain("nothing further to add");
    const refused = body("answer_refused");
    expect(refused).toContain("stop publishing and selling");
    expect(refused).toContain("state the reason");
  });

  it("gives the response days for a cited reminder and none for a voluntary one", () => {
    const h = inState("VA");
    const cited = composeFollowup("reminder", h, SPOKEO, facts("parent-1", "VA"), NOW);
    expect(cited.body).toContain("45 days");
    expect(cited.law_state).toBe("VA");
    const plain = composeFollowup("reminder", h, SPOKEO, facts(), NOW);
    expect(plain.body).not.toContain("days");
    expect(plain.law_state).toBeNull();
  });
  it("needs a law for a final notice", () => {
    const final = () => composeFollowup("final_notice", HOUSEHOLD, SPOKEO, facts(), NOW);
    expect(final).toThrow(ValidationError);
    expect(final).toThrow("A final notice needs a privacy law that applies to this person.");
  });

  it("refuses first-letter kinds and a person with no consent", () => {
    expect(() => composeFollowup("listing", HOUSEHOLD, SPOKEO, facts(), NOW)).toThrow();
    expect(() => composeFollowup("relisted", HOUSEHOLD, SPOKEO, facts(), NOW)).toThrow();
    expect(() => composeFollowup("reminder", HOUSEHOLD, SPOKEO, facts("child-1"), NOW)).toThrow(
      "This person hasn't given consent, so no letter is sent for them.",
    );
  });

  it("adds no detail and takes no owner words", () => {
    const p = householdMember(HOUSEHOLD, "parent-1");
    for (const [kind, a] of allLetters(inState("VA"), "parent-1", "VA")) {
      if (kind === "direct") continue;
      for (const secret of [
        ...p.phones,
        ...p.emails,
        ...p.relatives,
        String(p.birth_year),
        "Somewhere",
        "Hello,\n\nI hope",
      ]) {
        expect(a.body, kind).not.toContain(secret);
      }
    }
  });

  it("writes dates in UTC", () => {
    const late = new Date(Date.UTC(2026, 11, 31, 23, 30));
    const a = composeFollowup(
      "reminder",
      HOUSEHOLD,
      SPOKEO,
      { ...facts(), key: "k".repeat(16), first_sent_at: late },
      NOW,
    );
    expect(a.body).toContain("On 31 December 2026");
  });

  it("is skipped when the catalog has no channel", () => {
    const bare = { ...SPOKEO, privacy_email: null, opt_out_url: null };
    const a = composeFollowup("reminder", HOUSEHOLD, bare, facts(), NOW);
    expect(a.status).toBe("skipped");
    expect(a.body).toBe("");
    expect(a.to).toBeNull();
  });
});

describe("composeDirect with an empty template", () => {
  it("is byte-identical to no template at all, for the owner and an agreed adult", () => {
    for (const id of ["parent-1", "parent-2"]) {
      const w = W(INTRO, CLOSING);
      expect(composeDirect(HOUSEHOLD, SPOKEO, id, w, {})).toEqual(
        composeDirect(HOUSEHOLD, SPOKEO, id, w),
      );
      expect(composeDirect(HOUSEHOLD, SPOKEO, id, w, { subject: null, body: null })).toEqual(
        composeDirect(HOUSEHOLD, SPOKEO, id, w),
      );
    }
  });
});
