/**
 * Records of the data-broker removal module: people, households, brokers and the letters
 * written for them, with plain validators (no schema library). A validator throws an Error
 * that names the field and the rule, never the value: the values are personal details.
 * Field names are snake_case, as in the catalog file. Every record carries household_id
 * where it belongs to one (the tenant key).
 */

export type Consent = "self" | "agreed" | "guardian" | "none";
export const CONSENTS: readonly Consent[] = ["self", "agreed", "guardian", "none"];

export type BrokerKind = "people_search" | "registered_broker";
export const BROKER_KINDS: readonly BrokerKind[] = ["people_search", "registered_broker"];

export type Hurdle = "captcha" | "phone" | "id_upload" | "email_link" | "account";
export const HURDLES: readonly Hurdle[] = [
  "captcha",
  "phone",
  "id_upload",
  "email_link",
  "account",
];

export type BrokerTier = "people_search" | "largest" | "other";
export const BROKER_TIERS: readonly BrokerTier[] = ["people_search", "largest", "other"];

export type LegalBasis = "ccpa" | "state_privacy_law" | "voluntary";

export type Channel = "email" | "web_form" | "none";

export type ActionStatus = "held" | "sent" | "skipped" | "failed";

export type LetterKind =
  | "listing"
  | "direct"
  | "reminder"
  | "answer_id"
  | "answer_form"
  | "answer_details"
  | "answer_refused"
  | "final_notice"
  | "relisted";

export interface Address {
  readonly city: string;
  readonly state: string;
  readonly street: string | null;
  readonly postal_code: string | null;
}

export interface PersonProfile {
  readonly id: string;
  readonly full_name: string;
  readonly other_names: readonly string[];
  readonly birth_year: number | null;
  readonly addresses: readonly Address[];
  readonly phones: readonly string[];
  readonly emails: readonly string[];
  readonly relatives: readonly string[];
  readonly consent: Consent;
}

export interface Household {
  readonly id: string;
  readonly residence_state: string;
  readonly contact_email: string | null;
  readonly members: readonly PersonProfile[];
}

export interface Broker {
  readonly id: string;
  readonly name: string;
  readonly domain: string;
  readonly kind: BrokerKind;
  readonly privacy_email: string | null;
  readonly opt_out_url: string | null;
  readonly hurdles: readonly Hurdle[];
  readonly tier: BrokerTier;
  readonly default_off: boolean;
  /** Domain of privacy_email when it is not the domain or a subdomain of it. */
  readonly mail_domain: string | null;
  /** Other hosts this broker's listings appear on (sister sites): hosts only. */
  readonly aliases: readonly string[];
}

/** A letter ready to hold for the send gate. */
export interface RemovalAction {
  readonly household_id: string;
  readonly person_id: string;
  readonly broker_id: string;
  readonly listing_key: string;
  readonly channel: Channel;
  readonly legal_basis: LegalBasis;
  /** Email address or form URL. */
  readonly to: string | null;
  readonly subject: string;
  readonly body: string;
  readonly status: ActionStatus;
  readonly status_reason: string;
  readonly letter: LetterKind;
  readonly listing_url: string | null;
  /** State whose law the letter cites; null = voluntary. */
  readonly law_state: string | null;
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const STATE_RE = /^[A-Z]{2}$/;
/** A lowercase host name with at least one dot and an alphabetic last label. */
export const HOST_NAME_RE =
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;

const fail = (path: string, rule: string): never => {
  throw new Error(`${path}: ${rule}`);
};

function asRecord(v: unknown, path: string, allowed: readonly string[]): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v))
    return fail(path, "must be an object");
  const rec = v as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (!allowed.includes(key)) fail(`${path}.${key}`, "unknown field");
  }
  return rec;
}

function str(v: unknown, path: string): string {
  return typeof v === "string" ? v : fail(path, "must be a string");
}

function optStr(v: unknown, path: string): string | null {
  return v === undefined || v === null ? null : str(v, path);
}

function strList(v: unknown, path: string): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) return fail(path, "must be a list");
  return v.map((x, i) => str(x, `${path}[${i}]`));
}

function pattern(v: unknown, path: string, re: RegExp, rule: string): string {
  const s = str(v, path);
  return re.test(s) ? s : fail(path, rule);
}

function oneOf<T extends string>(v: unknown, path: string, values: readonly T[]): T {
  const s = str(v, path);
  return (values as readonly string[]).includes(s) ? (s as T) : fail(path, "not an allowed value");
}

export const isSlug = (s: string): boolean => SLUG_RE.test(s);

export function parseAddress(v: unknown, path = "address"): Address {
  const r = asRecord(v, path, ["city", "state", "street", "postal_code"]);
  return {
    city: str(r.city, `${path}.city`),
    state: pattern(r.state, `${path}.state`, STATE_RE, "must be two capital letters"),
    street: optStr(r.street, `${path}.street`),
    postal_code: optStr(r.postal_code, `${path}.postal_code`),
  };
}

export function parsePersonProfile(v: unknown, path = "person"): PersonProfile {
  const r = asRecord(v, path, [
    "id",
    "full_name",
    "other_names",
    "birth_year",
    "addresses",
    "phones",
    "emails",
    "relatives",
    "consent",
  ]);
  let birth: number | null = null;
  if (r.birth_year !== undefined && r.birth_year !== null) {
    const y = r.birth_year;
    if (typeof y !== "number" || !Number.isInteger(y) || y < 1900 || y > 2100) {
      fail(`${path}.birth_year`, "must be a whole year from 1900 to 2100");
    }
    birth = y as number;
  }
  const addrs = r.addresses ?? [];
  if (!Array.isArray(addrs)) fail(`${path}.addresses`, "must be a list");
  return {
    id: pattern(r.id, `${path}.id`, SLUG_RE, "must be a lowercase slug"),
    full_name: str(r.full_name, `${path}.full_name`),
    other_names: strList(r.other_names, `${path}.other_names`),
    birth_year: birth,
    addresses: (addrs as unknown[]).map((a, i) => parseAddress(a, `${path}.addresses[${i}]`)),
    phones: strList(r.phones, `${path}.phones`),
    emails: strList(r.emails, `${path}.emails`),
    relatives: strList(r.relatives, `${path}.relatives`),
    consent: r.consent === undefined ? "none" : oneOf(r.consent, `${path}.consent`, CONSENTS),
  };
}

/** Whether the agents may act for this person: any consent but "none". */
export const mayAct = (p: PersonProfile): boolean => p.consent !== "none";

/** The states a person has an address in. */
export const personStates = (p: PersonProfile): Set<string> =>
  new Set(p.addresses.map((a) => a.state));

export function parseHousehold(v: unknown, path = "household"): Household {
  const r = asRecord(v, path, ["id", "residence_state", "contact_email", "members"]);
  if (!Array.isArray(r.members)) fail(`${path}.members`, "must be a list");
  const members = (r.members as unknown[]).map((m, i) =>
    parsePersonProfile(m, `${path}.members[${i}]`),
  );
  if (new Set(members.map((m) => m.id)).size !== members.length) {
    fail(`${path}.members`, "member ids must be unique");
  }
  return {
    id: pattern(r.id, `${path}.id`, SLUG_RE, "must be a lowercase slug"),
    residence_state: pattern(
      r.residence_state,
      `${path}.residence_state`,
      STATE_RE,
      "must be two capital letters",
    ),
    contact_email: optStr(r.contact_email, `${path}.contact_email`),
    members,
  };
}

/** The member with this id; throws when there is none. */
export function householdMember(household: Household, personId: string): PersonProfile {
  const found = household.members.find((m) => m.id === personId);
  if (!found) throw new Error("household.members: no member with that id");
  return found;
}

export function parseBroker(v: unknown, path = "broker"): Broker {
  const r = asRecord(v, path, [
    "id",
    "name",
    "domain",
    "kind",
    "privacy_email",
    "opt_out_url",
    "hurdles",
    "tier",
    "default_off",
    "mail_domain",
    "aliases",
  ]);
  const kind = oneOf(r.kind, `${path}.kind`, BROKER_KINDS);
  const tier: BrokerTier =
    r.tier === undefined || r.tier === null
      ? kind === "people_search"
        ? "people_search"
        : "other"
      : oneOf(r.tier, `${path}.tier`, BROKER_TIERS);
  const domain = str(r.domain, `${path}.domain`);
  const mailDomain = optStr(r.mail_domain, `${path}.mail_domain`);
  if (mailDomain !== null && !HOST_NAME_RE.test(mailDomain)) {
    fail(`${path}.mail_domain`, "mail_domain must be a lowercase host name");
  }
  const aliases = strList(r.aliases, `${path}.aliases`);
  const seen = new Set<string>();
  for (const alias of aliases) {
    if (!HOST_NAME_RE.test(alias)) fail(`${path}.aliases`, "aliases must be lowercase host names");
    if (alias === domain) fail(`${path}.aliases`, "an alias must not repeat the domain");
    if (seen.has(alias)) fail(`${path}.aliases`, "aliases must not repeat");
    seen.add(alias);
  }
  const hurdles = r.hurdles === undefined || r.hurdles === null ? [] : r.hurdles;
  if (!Array.isArray(hurdles)) fail(`${path}.hurdles`, "must be a list");
  if (r.default_off !== undefined && typeof r.default_off !== "boolean") {
    fail(`${path}.default_off`, "must be true or false");
  }
  return {
    id: pattern(r.id, `${path}.id`, SLUG_RE, "must be a lowercase slug"),
    name: str(r.name, `${path}.name`),
    domain,
    kind,
    privacy_email: optStr(r.privacy_email, `${path}.privacy_email`),
    opt_out_url: optStr(r.opt_out_url, `${path}.opt_out_url`),
    hurdles: (hurdles as unknown[]).map((h, i) => oneOf(h, `${path}.hurdles[${i}]`, HURDLES)),
    tier,
    default_off: r.default_off === true,
    mail_domain: mailDomain,
    aliases,
  };
}

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

/** SHA-256 of a UTF-8 string as lowercase hex (pure, synchronous). */
function sha256Hex(text: string): string {
  const msg = new TextEncoder().encode(text);
  const total = Math.ceil((msg.length + 9) / 64) * 64;
  const buf = new Uint8Array(total);
  buf.set(msg);
  buf[msg.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(total - 8, Math.floor((msg.length * 8) / 0x100000000));
  view.setUint32(total - 4, (msg.length * 8) >>> 0);
  const h = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ];
  const w = new Array<number>(64).fill(0);
  const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const t1 =
        (hh +
          (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) +
          ((e & f) ^ (~e & g)) +
          SHA256_K[i] +
          w[i]) >>>
        0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    const add = [a, b, c, d, e, f, g, hh];
    for (let i = 0; i < 8; i++) h[i] = (h[i] + add[i]) >>> 0;
  }
  return h.map((x) => x.toString(16).padStart(8, "0")).join("");
}

/** Request key of a direct letter: 16 hex characters of a SHA-256 over the three ids. */
export const directKey = (householdId: string, personId: string, brokerId: string): string =>
  sha256Hex(`direct|${householdId}|${personId}|${brokerId}`).slice(0, 16);
