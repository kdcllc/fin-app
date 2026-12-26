/**
 * Removal letters: the fixed core, and the owner's own intro and closing around it.
 *
 * Letters come from fixed templates, not from a model, so they can never promise, claim or
 * cite something untrue.
 *
 * The letter's legal core is not editable and is never built from the owner's words: the
 * opener that says what the request rests on (from data-broker-legal), the listing block
 * (name, places, emails), the fixed "Please confirm by reply once it is done." and the signer all
 * come from code. The owner's intro goes after "Hello," and before the opener; the
 * closing after the fixed sentence and before the signer.
 *
 * The owner's words go only in the owner's own letters (the household's owner is its first
 * member with consent "self"). Another adult's letter is signed with that adult's name, so
 * it keeps the default wording.
 *
 * The letters follow gary23w/f-ck_data_brokers (https://github.com/gary23w/f-ck_data_brokers).
 *
 * The rules keep the words to a short, plain note that cannot pass for part of the
 * letter's core or reach anyone. The text is NFKC-normalised first, curly quotes become
 * plain ones. Then an allowlist: ASCII letters and digits, the accented Latin letters
 * U+00C0 to U+00FF (but not the signs for times and divide), space, newline and the
 * punctuation . , ; : ' " ! ? ( ) - and nothing else. Within that: no dot or @ between
 * two letters or digits, no scheme, no line that starts with a label and a colon or that
 * imitates the listing block, and no legal claims (law words, US state names, postal
 * codes in capitals). A rule that fails is named, never the text.
 */
import { ValidationError } from "../errors";
import { legalBasis, stateLaw, type StateLaw } from "./data-broker-legal";
import {
  directKey,
  householdMember,
  mayAct,
  type Broker,
  type Channel,
  type Household,
  type LegalBasis,
  type LetterKind,
  type PersonProfile,
  type RemovalAction,
} from "./data-broker-types";

export const MAX_CHARS = 600;
export const MAX_LINES = 8;

// Letters a word may hold: ASCII, and the accented Latin letters of U+00C0..U+00FF.
const LETTER = "A-Za-z0-9\\u00C0-\\u00D6\\u00D8-\\u00F6\\u00F8-\\u00FF";
// Every character the owner's words may hold, after NFKC.
const ALLOWED = new RegExp(`^[${LETTER} \\n.,;:'"!?()\\-]*$`);
const QUOTES: Readonly<Record<string, string>> = {
  "\u2018": "'",
  "\u2019": "'",
  "\u201c": '"',
  "\u201d": '"',
};
// A dot or "@" between two letters or digits: a domain, an email, an IP, a version.
const JOINED = new RegExp(`[${LETTER}][.@][${LETTER}]`);
const SCHEME = /:\/\/|\b(?:https?|ftp|file|mailto|data|javascript|tel|sms)\s*:/i;
// A line that starts with a label and a colon ("Bcc: x", "Bcc:x", "Reply-To:").
const HEADER = new RegExp(`^\\s*-?\\s*[${LETTER}][${LETTER}-]*\\s*:`, "m");
// A line that imitates a line of the listing block ("- Page", "- Page - x", "-Name").
const LISTING = /^\s*-+\s*(?:pages?|names?|places?|emails?)\b/im;
const STATES =
  "alabama|alaska|arizona|arkansas|california|colorado|connecticut|delaware|florida|" +
  "georgia|hawaii|idaho|illinois|indiana|iowa|kansas|kentucky|louisiana|maine|maryland|" +
  "massachusetts|michigan|minnesota|mississippi|missouri|montana|nebraska|nevada|" +
  "new\\s+hampshire|new\\s+jersey|new\\s+mexico|new\\s+york|north\\s+carolina|" +
  "north\\s+dakota|ohio|oklahoma|oregon|pennsylvania|rhode\\s+island|south\\s+carolina|" +
  "south\\s+dakota|tennessee|texas|utah|vermont|virginia|washington|west\\s+virginia|" +
  "wisconsin|wyoming|district\\s+of\\s+columbia";
const POSTAL =
  "AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|" +
  "NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY|DC";
// Words that would make the owner's text a legal claim. Whole words, any case...
const LEGAL = new RegExp(
  `(?<![${LETTER}])(?:laws?|legal|legally|statutes?|statutory|regulations?|` +
    "acts?|codes?|sections?|rights?|protected|protections?|privacy\\s+law|" +
    "consumer\\s+privacy|ccpa|cpra|gdpr|residents?|residency|attorneys?|lawyers?|" +
    `courts?|lawsuits?|sue|litigation|${STATES})(?![${LETTER}])`,
  "i",
);
// ... and a state's postal code, only written in capitals ("in" and "me" are words).
const POSTAL_CODE = new RegExp(`(?<![${LETTER}])(?:${POSTAL})(?![${LETTER}])`);

/** The owner's intro and closing; null means none (the default letter). */
export interface LetterWording {
  readonly intro: string | null;
  readonly closing: string | null;
}

export const NO_WORDING: LetterWording = { intro: null, closing: null };

/**
 * NFKC-normalised, curly quotes made plain, line ends made "\n", trailing spaces and
 * blank lines at either end removed.
 */
export function normalize(text: string | null | undefined): string {
  const plain = (text ?? "")
    .normalize("NFKC")
    .replace(/[\u2018\u2019\u201c\u201d]/g, (c) => QUOTES[c]);
  const lines = plain
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trimEnd());
  while (lines.length > 0 && lines[0] === "") lines.shift();
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.join("\n");
}

/**
 * text normalised, or null when blank (the default) or when a rule fails, and the rules
 * it breaks. Each error names field and the rule, never the text.
 */
export function checkText(
  field: string,
  text: string | null | undefined,
  limits: { readonly chars: number; readonly lines: number } = {
    chars: MAX_CHARS,
    lines: MAX_LINES,
  },
): { clean: string | null; errors: string[] } {
  const clean = normalize(text);
  if (!clean) return { clean: null, errors: [] };
  const errors: string[] = [];
  // JS counts UTF-16 units; count code points as Python does.
  if ([...clean].length > limits.chars) errors.push(`${field}: at most ${limits.chars} characters`);
  if (clean.split("\n").length > limits.lines)
    errors.push(`${field}: at most ${limits.lines} lines`);
  if (!ALLOWED.test(clean)) {
    // Also refuses tabs, control characters, invisible format characters (bidi controls,
    // zero-width joiners), look-alike letters from other scripts, "@", "/", "_", braces.
    errors.push(
      `${field}: letters, digits, spaces and the punctuation . , ; : ' " ! ? ( ) - ` +
        "only (accented Latin letters are fine; no other signs or scripts)",
    );
  }
  if (SCHEME.test(clean) || JOINED.test(clean)) {
    errors.push(
      `${field}: no web addresses, domain names, email addresses or numbers with ` +
        "dots (no dot or @ between two letters or digits)",
    );
  }
  if (HEADER.test(clean)) {
    errors.push(`${field}: no lines that start with a label and a colon (like a mail header)`);
  }
  if (LISTING.test(clean)) {
    errors.push(
      `${field}: no lines that look like the listing (- Page, - Name, - Places, - Email)`,
    );
  }
  if (LEGAL.test(clean) || POSTAL_CODE.test(clean)) {
    errors.push(
      `${field}: no legal claims (laws, acts, codes, rights, residency, states, ` +
        "lawyers or courts); the fixed opener already says what the request rests on",
    );
  }
  return { clean: errors.length > 0 ? null : clean, errors };
}

/** Both fields checked; the wording holds only the fields that passed. */
export function checkWording(
  intro: string | null | undefined,
  closing: string | null | undefined,
): { wording: LetterWording; errors: string[] } {
  const i = checkText("letter_intro", intro);
  const c = checkText("letter_closing", closing);
  return { wording: { intro: i.clean, closing: c.clean }, errors: [...i.errors, ...c.errors] };
}

// --- the letter -----------------------------------------------------------------------

const OPENERS: Readonly<Record<LegalBasis, string>> = {
  ccpa:
    "I am a California resident. Under the California Consumer Privacy Act I request " +
    "that you delete the personal information you hold about me and stop selling or " +
    "sharing it.",
  // fallback only: a letter that cites a state law names it (stateOpener)
  state_privacy_law:
    "Under the consumer privacy law of my state of residence I request that you " +
    "delete the personal information you hold about me and stop selling or sharing it.",
  voluntary:
    "I am asking you to remove my listing and delete the personal information you " +
    "hold about me, and to stop selling or sharing it. Thank you for honoring this " +
    "request.",
};

/** How a request reaches broker, from the catalog only. */
export function channelFor(broker: Broker): { channel: Channel; to: string | null } {
  if (broker.privacy_email) return { channel: "email", to: broker.privacy_email };
  if (broker.opt_out_url) return { channel: "web_form", to: broker.opt_out_url };
  return { channel: "none", to: null };
}

const DIRECT_VOLUNTARY_OPENER =
  "I am asking you to delete any personal information you hold about me, and not to " +
  "sell or share it. Thank you for honoring this request.";

export const CONFIRM = "Please confirm by reply once it is done.";

const STATE_NAMES: Readonly<Record<string, string>> = {
  CA: "California",
  CO: "Colorado",
  CT: "Connecticut",
  DE: "Delaware",
  IA: "Iowa",
  IN: "Indiana",
  KY: "Kentucky",
  MD: "Maryland",
  MN: "Minnesota",
  MT: "Montana",
  NE: "Nebraska",
  NH: "New Hampshire",
  NJ: "New Jersey",
  OR: "Oregon",
  RI: "Rhode Island",
  TN: "Tennessee",
  TX: "Texas",
  UT: "Utah",
  VA: "Virginia",
};

const stateOpener = (l: StateLaw): string =>
  `I am a resident of ${STATE_NAMES[l.state] ?? l.state}. Under ${l.name} I ` +
  "request that you delete the personal information you hold about me and stop " +
  "selling or sharing it.";

/** The opener for basis: a state law's names the act and the state. */
function opener(basis: LegalBasis, household: Household, person: PersonProfile): string {
  if (basis === "state_privacy_law") {
    const l = stateLaw(household.residence_state, person);
    return l !== null ? stateOpener(l) : OPENERS.voluntary;
  }
  return OPENERS[basis];
}

/** The state whose law a first letter for person cites; null for a voluntary one. */
export const lawStateFor = (household: Household, person: PersonProfile): string | null =>
  stateLaw(household.residence_state, person)?.state ?? null;

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/** A date as "16 December 2026", in UTC. */
export const dateText = (at: Date): string =>
  `${at.getUTCDate()} ${MONTHS[at.getUTCMonth()]} ${at.getUTCFullYear()}`;

/** The ref token ties a broker's reply to this request without any name. */
export const subjectFor = (broker: Broker, listingKey: string): string =>
  `Personal information deletion request (${broker.name}) [ref ${listingKey.slice(0, 10)}]`;

export function basisFor(household: Household, person: PersonProfile): LegalBasis {
  return legalBasis(household.residence_state, person);
}

/** The household's owner: its first member with consent "self"; null when none. */
export const ownerOf = (household: Household): PersonProfile | null =>
  household.members.find((m) => m.consent === "self") ?? null;

/**
 * Whether the owner signs person's letter (their own), so the owner's own words go in it.
 * Another adult's letter keeps the default wording.
 */
export function signedByOwner(household: Household, person: PersonProfile): boolean {
  const owner = ownerOf(household);
  if (owner === null) return false;
  return person.id === owner.id;
}

function baseAction(
  household: Household,
  broker: Broker,
  person: PersonProfile,
  key: string,
  channel: Channel,
  to: string | null,
  basis: LegalBasis,
  letter: LetterKind,
  lawState: string | null,
  listingUrl: string | null,
  subject: string,
): RemovalAction {
  return {
    household_id: household.id,
    person_id: person.id,
    broker_id: broker.id,
    listing_key: key,
    channel,
    legal_basis: basis,
    to,
    subject,
    body: "",
    status: "held",
    status_reason: "",
    letter,
    listing_url: listingUrl,
    law_state: lawState,
  };
}

// --- templates ------------------------------------------------------------------------

/** What a custom subject, body and field values add to a first letter; all optional. */
export interface LetterTemplate {
  /** null or absent: the default subject. */
  readonly subject?: string | null;
  /** null or absent: the default body. */
  readonly body?: string | null;
  /** Custom field values for this person (person value already over household value). */
  readonly fields?: Readonly<Record<string, string>>;
  /** The letter's date for `{date}`; now when absent. */
  readonly now?: Date;
}

export const DEFAULT_LETTER_SUBJECT = "Personal information deletion request ({broker})";

/**
 * Reproduces the letter as it was before templates existed: an empty `{intro}` or `{closing}`
 * line goes with the blank line after it.
 */
export const DEFAULT_LETTER_BODY = [
  "Hello,",
  "",
  "{intro}",
  "",
  "{request}",
  "",
  "{closing}",
  "",
  "{signer}",
].join("\n");

const PLACEHOLDER = /\{([a-z][a-z0-9_]*)\}/g;
const ONLY_PLACEHOLDER = /^\{([a-z][a-z0-9_]*)\}$/;

/**
 * template with each `{key}` replaced by its value, in one pass (a value is never scanned again).
 * A line holding only a placeholder whose value is empty is dropped together with one blank line
 * after it. A key with no value fills as empty.
 */
export function fillLetterTemplate(
  template: string,
  values: Readonly<Record<string, string>>,
): string {
  const lines = template.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const only = ONLY_PLACEHOLDER.exec(lines[i]);
    if (only !== null && (values[only[1]] ?? "") === "") {
      if (lines[i + 1] === "") i += 1;
      continue;
    }
    out.push(lines[i].replace(PLACEHOLDER, (_m, k: string) => values[k] ?? ""));
  }
  return out.join("\n");
}

// --- the direct letter ----------------------------------------------------------------

/**
 * A first letter that names no listing: it covers any record matching the person's name
 * and places (city and state only) and any of their email addresses. Throws for a person
 * with no consent.
 */
export function composeDirect(
  household: Household,
  broker: Broker,
  personId: string,
  wordingIn: LetterWording = NO_WORDING,
  template?: LetterTemplate,
): RemovalAction {
  const person = householdMember(household, personId);
  if (!mayAct(person))
    throw new ValidationError("This person hasn't given consent, so no letter is sent for them.");
  const basis = basisFor(household, person);
  const { channel, to } = channelFor(broker);
  const key = directKey(household.id, person.id, broker.id);
  const customSubject = template?.subject ? template.subject : null;
  const base = baseAction(
    household,
    broker,
    person,
    key,
    channel,
    to,
    basis,
    "direct",
    lawStateFor(household, person),
    null,
    subjectFor(broker, key),
  );
  if (channel === "none") {
    return { ...base, status: "skipped", status_reason: "no channel in catalog yet" };
  }
  const wording = signedByOwner(household, person) ? wordingIn : NO_WORDING;
  const places =
    [...new Set(person.addresses.map((a) => `${a.city}, ${a.state}`))].sort().join(", ") || "n/a";
  const emails: string[] = [];
  const seenEmails = new Set<string>();
  for (const e of person.emails) {
    const k = e.trim().toLowerCase();
    if (k === "" || seenEmails.has(k)) continue;
    seenEmails.add(k);
    emails.push(e.trim());
  }
  const open = basis === "voluntary" ? DIRECT_VOLUNTARY_OPENER : opener(basis, household, person);
  const signer = person.full_name;
  const request = [
    open,
    "",
    emails.length > 0
      ? "This request covers any record you hold that matches this name, these places and " +
        "these email addresses:"
      : "This request covers any record you hold that matches this name and these places:",
    `- Name: ${person.full_name}`,
    `- Places: ${places}`,
    ...emails.map((e) => `- Email: ${e}`),
    "",
    "Please delete any such record and do not sell or share it. Please do not let " +
      "this affect anyone else who has the same name. If nothing you hold matches, " +
      "please tell me so.",
    "",
    CONFIRM,
  ].join("\n");
  const values: Record<string, string> = {
    ...(template?.fields ?? {}),
    name: person.full_name,
    first_name: person.full_name.trim().split(/\s+/)[0] ?? "",
    broker: broker.name,
    date: dateText(template?.now ?? new Date()),
    places,
    intro: wording.intro ?? "",
    closing: wording.closing ?? "",
    request,
    signer,
  };
  const body = fillLetterTemplate(template?.body ? template.body : DEFAULT_LETTER_BODY, values);
  const subject =
    customSubject === null
      ? subjectFor(broker, key)
      : `${fillLetterTemplate(customSubject, values).replace(/\s+/g, " ").trim()} [ref ${key.slice(0, 10)}]`;
  return { ...base, subject, body };
}

// --- follow-up letters ----------------------------------------------------------------

export type FollowupKind = Extract<
  LetterKind,
  "reminder" | "answer_id" | "answer_form" | "answer_details" | "answer_refused" | "final_notice"
>;

export const FOLLOWUP_KINDS: readonly FollowupKind[] = [
  "reminder",
  "answer_id",
  "answer_form",
  "answer_details",
  "answer_refused",
  "final_notice",
];
export const FINAL_NOTICE_DAYS = 14;

/**
 * Plain values of a thread a follow-up needs: the thread's request key, the date of its
 * first letter, the state whose law it cited (null: voluntary) and the listing's page
 * while the thread is open (null: refer to date and ref only).
 */
export interface ThreadFacts {
  readonly person_id: string;
  readonly key: string;
  readonly first_sent_at: Date;
  readonly law_state: string | null;
  readonly listing_url: string | null;
}

/** The law a follow-up may cite: only the one the thread cited, and only while it applies. */
export function followupLaw(
  household: Household,
  person: PersonProfile,
  facts: ThreadFacts,
): StateLaw | null {
  const l = stateLaw(household.residence_state, person);
  if (l === null || facts.law_state !== l.state) return null;
  return l;
}

/**
 * A follow-up on a thread: "Re: " and the first letter's subject (same ref), a fixed text
 * per kind, no owner wording, no personal detail the first letter lacked. Throws for a
 * first-letter kind, a person who may not be acted for, or a final notice where no law
 * applies.
 */
export function composeFollowup(
  kind: LetterKind,
  household: Household,
  broker: Broker,
  facts: ThreadFacts,
  now: Date,
): RemovalAction {
  if (!(FOLLOWUP_KINDS as readonly string[]).includes(kind)) {
    throw new Error(`${kind} is not a follow-up`);
  }
  const person = householdMember(household, facts.person_id);
  if (!mayAct(person))
    throw new ValidationError("This person hasn't given consent, so no letter is sent for them.");
  const l = followupLaw(household, person, facts);
  if (kind === "final_notice" && l === null)
    throw new ValidationError("A final notice needs a privacy law that applies to this person.");
  const { channel, to } = channelFor(broker);
  const subject = "Re: " + subjectFor(broker, facts.key);
  if (channel === "none") {
    return {
      ...baseAction(
        household,
        broker,
        person,
        facts.key,
        channel,
        null,
        l === null ? "voluntary" : basisFor(household, person),
        kind,
        l?.state ?? null,
        facts.listing_url,
        subject,
      ),
      status: "skipped",
      status_reason: "no channel in catalog yet",
    };
  }
  const ref = facts.key.slice(0, 10);
  const first = dateText(facts.first_sent_at);
  const page = facts.listing_url ? ["", "The page is:", `- Page: ${facts.listing_url}`] : [];
  const refer = `On ${first} I sent you a request for removal (ref ${ref}).`;
  const basis = l ? [`The request rests on ${l.name}.`] : [];
  let lines: string[];
  if (kind === "reminder") {
    lines = [refer, ...page, "", "I have not received a confirmation that it is done."];
    if (l) {
      lines.push(
        `${l.name.charAt(0).toUpperCase()}${l.name.slice(1)} sets ${l.response_days} days for a reply.`,
      );
    }
    lines.push("Please confirm by reply once it is done.");
  } else if (kind === "answer_id") {
    lines = [
      "Thank you for your reply.",
      "",
      `I decline to send identity documents. Please handle the request of ` +
        `${first} (ref ${ref}) without them.`,
      ...basis,
      CONFIRM,
    ];
  } else if (kind === "answer_form") {
    lines = [
      "Thank you for your reply.",
      "",
      `Please handle the request of ${first} (ref ${ref}) by email, from this ` +
        "message, rather than through a form or portal.",
      ...basis,
      CONFIRM,
    ];
  } else if (kind === "answer_details") {
    lines = [
      "Thank you for your reply.",
      "",
      "I decline to provide additional personal information. Please handle the request " +
        `of ${first} (ref ${ref}) using the details already given and the information ` +
        "you already hold. If you need something more to verify it, please offer another " +
        "way to do so by email and tell me what is necessary.",
      ...basis,
      CONFIRM,
    ];
  } else if (kind === "answer_refused") {
    lines = [
      "Thank you for your reply.",
      "",
      `Regarding the request of ${first} (ref ${ref}): I ask that you at least stop ` +
        `publishing and selling my information, or state the reason you cannot.`,
      ...basis,
    ];
  } else {
    // final_notice: l is not null (checked above)
    const finalLaw = l as StateLaw;
    const deadline = dateText(new Date(now.getTime() + FINAL_NOTICE_DAYS * 86_400_000));
    lines = [
      refer,
      ...page,
      "",
      `I have not received a reply that settles it. The request rests on ${finalLaw.name}.`,
      `If I do not receive a reply within ${FINAL_NOTICE_DAYS} days of this letter ` +
        `(by ${deadline}), I may file a complaint with ${finalLaw.regulator}.`,
    ];
  }
  const body = ["Hello,", "", ...lines, "", person.full_name].join("\n");
  return {
    ...baseAction(
      household,
      broker,
      person,
      facts.key,
      channel,
      to,
      l === null ? "voluntary" : l.state === "CA" ? "ccpa" : "state_privacy_law",
      kind,
      l?.state ?? null,
      facts.listing_url,
      subject,
    ),
    body,
  };
}
