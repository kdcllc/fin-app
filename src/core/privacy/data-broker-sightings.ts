/**
 * Sightings: where household members are listed on broker sites. One pass (`runSightings`, on
 * "Search now") builds three queries for each consenting adult's full name and one (name +
 * state) for each other name, from name, city and state only, skips listings marked "Not this
 * person", asks an
 * injected search port, keeps hits on catalog broker domains, labels them with fixed rules
 * ported from the source project's `search/match.py`, and stores URL + label per member and
 * broker (`sightings.py` `record_pass`: seen, gone after two misses once a letter was sent, back
 * when found again). No SQL (repositories only), no network, no Tauri. Everything in a hit is
 * untrusted text: it is compared as a string and never followed, and page text is never stored.
 */
import { activeCatalog, loadActiveCatalog } from "./data-broker-catalog";
import { isModuleRemoved } from "../module-install";
import { bookHousehold } from "./data-broker-queue";
import type { Broker, PersonProfile } from "./data-broker-types";
import type { Repositories } from "../index";
import type { PrivacySighting, SightingLabel } from "./repositories/privacy-sightings";

export interface SearchHit {
  url: string;
  title: string;
  content: string;
  /** Page text, for matching only; never stored. */
  rawContent: string | null;
}

export interface SearchResult {
  results: SearchHit[];
  dropped: number;
  truncated: boolean;
}

export type SearchPort = (
  query: string,
  includeDomains: readonly string[],
  maxResults: number,
) => Promise<SearchResult>;

export interface SightingQuery {
  text: string;
  includeDomains: string[];
}

export interface MatchedHit {
  brokerId: string;
  url: string;
  label: SightingLabel | "not_me";
  reason: string;
}

/** One search a pass sent: who it was for, its text, and how many sites it was limited to. */
export interface SentQuery {
  member_id: number;
  member_name: string;
  text: string;
  /** 0 = the whole web; otherwise the number of people-search sites it was limited to. */
  domains: number;
  /** How many results the search returned (before matching), or null when it failed. */
  results: number | null;
  /** Of those, how many were on a known data broker's site. */
  on_broker: number;
  /** Of those, how many matched the person and were kept (named on the page, age not off, not marked). */
  kept: number;
}

export interface SightingsReport {
  people: number;
  queries: number;
  /** Every search sent, in order. */
  sent: SentQuery[];
  kept: number;
  newSeen: number;
  gone: number;
  back: number;
  errorCode: string | null;
}

const MAX_URL_LENGTH = 2048;
const MAX_DOMAINS = 20;
const AGE_WINDOW = 40;
const MAX_RESULTS = 10;
const GONE_AFTER_MISSES = 2;
const RANK: Record<SightingLabel, number> = { possible: 0, likely: 1, confirmed: 2 };

/** Errors that end the whole pass; the others only end that person's search. */
const STOP_CODES: ReadonlySet<string> = new Set([
  "quota",
  "invalid_key",
  "no_key",
  "offline",
  "busy",
  "store_failed",
]);
const PERSON_CODES: ReadonlySet<string> = new Set(["rejected", "too_large", "invalid_request"]);

const TOKEN_SPLIT = /\/|-|_|\+|\.|%20/;
const WORD = /[a-z0-9']+/g;
const AGE_AFTER = /(?<![a-z0-9])aged?\s*:?\s*(\d{1,3})(?!\d)/;
const AGE_YEARS_OLD = /(?<![0-9])(\d{1,3})\s+years?\s+old/;

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A name as one quoted search phrase: quotes dropped, whitespace collapsed. */
function searchName(raw: string): string {
  return raw.replace(/"/g, "").split(/\s+/).filter(Boolean).join(" ");
}

/** Words added to the listing-style query. */
const LISTING_WORDS = "phone address age relatives";

/**
 * Four queries for the full name: name + city + state, name + state, the first limited to
 * people-search domains, and the first worded like a people-search listing. Then one query per
 * other name (maiden name, nickname…): name + state. Each name is searched once whatever its case.
 */
export function queriesFor(person: PersonProfile, brokers: readonly Broker[]): SightingQuery[] {
  if (person.addresses.length === 0) return [];
  const names: string[] = [];
  const seen = new Set<string>();
  for (const raw of [person.full_name, ...person.other_names]) {
    const name = searchName(raw);
    if (name === "" || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    names.push(name);
  }
  if (names.length === 0) return [];
  const address = person.addresses[0];
  const people = brokers.filter((b) => b.kind === "people_search");
  const domains: string[] = [];
  for (const host of [...people.map((b) => b.domain), ...people.flatMap((b) => [...b.aliases])]) {
    if (!domains.includes(host)) domains.push(host);
  }
  return names.flatMap((name, i) => {
    const first = `"${name}" ${address.city} ${address.state}`;
    const byState = { text: `"${name}" ${address.state}`, includeDomains: [] };
    if (i > 0) return [byState];
    return [
      { text: first, includeDomains: [] },
      byState,
      { text: first, includeDomains: domains.slice(0, MAX_DOMAINS) },
      // Worded like a people-search listing, so result titles and snippets show broker pages,
      // also on sites not in the catalog.
      { text: `${first} ${LISTING_WORDS}`, includeDomains: [] },
    ];
  });
}

function cleanHost(host: string): string {
  const h = host.toLowerCase().replace(/\.+$/, "");
  return h.startsWith("www.") ? h.slice(4) : h;
}

/** The broker whose domain or alias is the host or a dot-suffix of it (longest wins). */
export function brokerForHost(host: string, brokers: readonly Broker[]): string | null {
  const h = cleanHost(host);
  if (h === "") return null;
  let best: { len: number; id: string } | null = null;
  for (const b of brokers) {
    for (const candidate of [b.domain, ...b.aliases]) {
      if (
        (h === candidate || h.endsWith("." + candidate)) &&
        (!best || candidate.length > best.len)
      ) {
        best = { len: candidate.length, id: b.id };
      }
    }
  }
  return best ? best.id : null;
}

const words = (value: string): string[] => value.toLowerCase().match(WORD) ?? [];
const phrase = (ws: string[]): string => ws.map(escapeRe).join("\\s+");

function namePattern(ws: string[]): string {
  const first = ws[0];
  const last = ws[ws.length - 1];
  return `(?<![a-z0-9'])${escapeRe(first)}(?:\\s+[a-z0-9'.]+)?\\s+${escapeRe(last)}(?![a-z0-9'])`;
}

function nameSignal(names: readonly string[], text: string, tokens: string[]): boolean {
  for (const name of names) {
    const ws = words(name.replace(/"/g, ""));
    if (ws.length < 2) continue;
    const first = ws[0];
    const last = ws[ws.length - 1];
    if (new RegExp(namePattern(ws)).test(text)) return true;
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i] !== first) continue;
      if (i + 1 < tokens.length && tokens[i + 1] === last) return true;
      if (i + 2 < tokens.length && tokens[i + 1].length === 1 && tokens[i + 2] === last)
        return true;
    }
  }
  return false;
}

function hasSequence(tokens: string[], seq: string[]): boolean {
  for (let i = 0; i + seq.length <= tokens.length; i++) {
    if (seq.every((s, j) => tokens[i + j] === s)) return true;
  }
  return false;
}

function streetSignal(person: PersonProfile, text: string, tokens: string[]): boolean {
  for (const address of person.addresses) {
    const ws = words(address.street ?? "");
    if (ws.length < 2 || !/^\d+$/.test(ws[0])) continue;
    const seq = ws.slice(0, 2);
    if (
      hasSequence(tokens, seq) ||
      new RegExp(`(?<![a-z0-9'])${phrase(seq)}(?![a-z0-9'])`).test(text)
    ) {
      return true;
    }
  }
  return false;
}

function citySignal(person: PersonProfile, text: string, tokens: string[]): boolean {
  for (const address of person.addresses) {
    const city = words(address.city);
    const state = address.state.toLowerCase();
    if (city.length === 0) continue;
    if (hasSequence(tokens, [...city, state])) return true;
    if (
      new RegExp(`(?<![a-z0-9'])${phrase(city)}[\\s,.\\-]*${escapeRe(state)}(?![a-z0-9'])`).test(
        text,
      )
    ) {
      return true;
    }
  }
  return false;
}

/** The first age expression starting within AGE_WINDOW characters after each name phrase. */
function agesNearNames(names: readonly string[], text: string): number[] {
  const found: number[] = [];
  for (const name of names) {
    const ws = words(name.replace(/"/g, ""));
    if (ws.length < 2) continue;
    for (const m of text.matchAll(new RegExp(namePattern(ws), "g"))) {
      const rest = text.slice((m.index ?? 0) + m[0].length);
      const a = AGE_AFTER.exec(rest);
      const b = AGE_YEARS_OLD.exec(rest);
      const first = a && b ? (a.index <= b.index ? a : b) : (a ?? b);
      if (first && first.index <= AGE_WINDOW) {
        const n = Number(first[1]);
        if (n > 0 && n <= 120) found.push(n);
      }
    }
  }
  return found;
}

function relativeSignal(person: PersonProfile, text: string): boolean {
  for (const relative of person.relatives) {
    const ws = words(relative);
    if (ws.length >= 2 && new RegExp(`(?<![a-z0-9'])${phrase(ws)}(?![a-z0-9'])`).test(text)) {
      return true;
    }
  }
  return false;
}

/**
 * Label a hit as the person's listing on a catalog broker, or null. A page whose age near the
 * name is more than 2 years off comes back as `not_me` (the pass drops it).
 */
export function matchHit(
  person: PersonProfile,
  hit: SearchHit,
  brokers: readonly Broker[],
  year: number,
): MatchedHit | null {
  const url = hit.url;
  if (!/^https?:\/\//.test(url) || url.length > MAX_URL_LENGTH) return null;
  let authority = url.split("//", 2)[1] ?? "";
  for (const stop of ["/", "?", "#"]) authority = authority.split(stop, 1)[0];
  if (authority.includes("\\") || authority.includes("@")) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.hostname === "") return null;
  const brokerId = brokerForHost(parsed.hostname, brokers);
  if (brokerId === null) return matchUnlisted(person, hit, parsed, year);

  const text = [hit.title, hit.content, hit.rawContent ?? ""].join(" | ").toLowerCase();
  const tokens = parsed.pathname
    .toLowerCase()
    .split(TOKEN_SPLIT)
    .filter((t) => t !== "");
  const names = [person.full_name, ...person.other_names];

  const signals: string[] = [];
  const name = nameSignal(names, text, tokens);
  if (name) signals.push("name");
  const street = streetSignal(person, text, tokens);
  if (street) signals.push("street");
  const city = citySignal(person, text, tokens);
  if (city) signals.push("city");
  let age = false;
  let conflict = false;
  if (person.birth_year !== null) {
    const expected = year - person.birth_year;
    for (const found of agesNearNames(names, text)) {
      if (Math.abs(found - expected) > 2) conflict = true;
      else if (Math.abs(found - expected) <= 1) age = true;
    }
  }
  if (age && !conflict) signals.push("age");
  if (relativeSignal(person, text)) signals.push("relative");

  if (conflict) {
    return { brokerId, url, label: "not_me", reason: [...signals, "age_conflict"].join(",") };
  }
  const others = signals.length - (name ? 1 : 0);
  let label: SightingLabel;
  if (name && others >= 2) label = "confirmed";
  else if (name && others === 1) label = "likely";
  else if (name) label = "possible";
  else if (street && city) label = "likely";
  else return null;
  return { brokerId, url, label, reason: signals.join(",") };
}

/** Whether a hit's address is on a catalog broker's site (before any matching). */
function onBrokerSite(url: string): boolean {
  try {
    return brokerForHost(new URL(url).hostname, activeCatalog()) !== null;
  } catch {
    return false;
  }
}

/** Broker ids of sites not in the catalog that read like a people-search listing. */
export const UNLISTED_PREFIX = "unlisted:";

/** Words in a result's title or snippet that mark a people-search listing. */
const LISTING_MARKERS =
  /(?<![a-z])(?:people search|people finder|person search|background (?:check|report)s?|public records?|phone numbers?|current address|address history|past addresses|relatives|associates|lives in|resides in|age \d{1,3}|aged \d{1,3}|\d{1,3} years old)(?![a-z])/;

/**
 * A hit on a site not in the catalog, judged from the search engine's title and snippet only
 * (broker sites block crawlers, so the page text is often missing): kept when the person is
 * named, the snippet reads like a people-search listing, and at least one more detail (city,
 * street, age or a relative) fits. One more detail is Possible, two or more Likely.
 */
function matchUnlisted(
  person: PersonProfile,
  hit: SearchHit,
  parsed: URL,
  year: number,
): MatchedHit | null {
  const text = [hit.title, hit.content].join(" | ").toLowerCase();
  if (!LISTING_MARKERS.test(text)) return null;
  const tokens = parsed.pathname
    .toLowerCase()
    .split(TOKEN_SPLIT)
    .filter((t) => t !== "");
  const names = [person.full_name, ...person.other_names];
  if (!nameSignal(names, text, tokens)) return null;
  const signals = ["name"];
  if (streetSignal(person, text, tokens)) signals.push("street");
  if (citySignal(person, text, tokens)) signals.push("city");
  if (person.birth_year !== null) {
    const expected = year - person.birth_year;
    const ages = agesNearNames(names, text);
    if (ages.some((a) => Math.abs(a - expected) > 2)) return null;
    if (ages.some((a) => Math.abs(a - expected) <= 1)) signals.push("age");
  }
  if (relativeSignal(person, text)) signals.push("relative");
  const others = signals.length - 1;
  if (others === 0) return null;
  return {
    brokerId: `${UNLISTED_PREFIX}${cleanHost(parsed.hostname)}`,
    url: hit.url,
    label: others >= 2 ? "likely" : "possible",
    reason: ["unlisted", ...signals].join(","),
  };
}

let searching = false;

function codeOf(e: unknown): string {
  if (typeof e === "object" && e !== null) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && (STOP_CODES.has(code) || PERSON_CODES.has(code))) return code;
  }
  return "rejected";
}

const isoSecond = (d: Date): string => d.toISOString().replace(/\.\d{3}Z$/, "Z");

/**
 * One sightings pass for every consenting, unarchived adult (`self` or `agreed`). Throws
 * `sightings_off` (no search) while the switch or its notice is missing, and `already_searching`
 * for a second concurrent pass. Search errors are returned in `errorCode`, never thrown.
 */
export async function runSightings(
  repos: Repositories,
  search: SearchPort,
  now: Date,
): Promise<SightingsReport> {
  if (searching) throw new Error("already_searching");
  searching = true;
  try {
    if (await isModuleRemoved(repos.bookSettings, "data-brokers")) throw new Error("sightings_off");
    const sw = await repos.privacySettings.sightings();
    if (!sw.enabled || sw.notice_at === null) throw new Error("sightings_off");
    await loadActiveCatalog(repos);

    const settings = await repos.privacySettings.get();
    const members = (await repos.privacyMembers.list()).filter(
      (m) => m.consent === "self" || m.consent === "agreed",
    );
    const household = bookHousehold(settings, members);
    const at = isoSecond(now);
    const year = now.getUTCFullYear();
    const sentTo = new Map<string, Set<string>>();
    for (const l of await repos.privacyLetters.list()) {
      if (l.state !== "sent" || l.sent_at === null) continue;
      if (!(Date.parse(l.sent_at) < now.getTime())) continue;
      const key = String(l.member_id);
      sentTo.set(key, (sentTo.get(key) ?? new Set()).add(l.broker_id));
    }

    const report: SightingsReport = {
      people: 0,
      queries: 0,
      sent: [],
      kept: 0,
      newSeen: 0,
      gone: 0,
      back: 0,
      errorCode: null,
    };

    for (let i = 0; i < members.length; i++) {
      const member = members[i];
      const person = household.members[i];
      const queries = queriesFor(person, activeCatalog());
      if (queries.length === 0) {
        await repos.privacySightings.recordSearch(member.id, at, 0, "no_address");
        continue;
      }
      report.people += 1;

      const dismissed = await repos.privacySightings.dismissedUrls(member.id);
      const best = new Map<string, MatchedHit & { label: SightingLabel }>();
      let error: string | null = null;
      for (const q of queries) {
        report.queries += 1;
        const sent: SentQuery = {
          member_id: member.id,
          member_name: member.full_name,
          text: q.text,
          domains: q.includeDomains.length,
          results: null,
          on_broker: 0,
          kept: 0,
        };
        report.sent.push(sent);
        let result: SearchResult;
        try {
          result = await search(q.text, q.includeDomains, MAX_RESULTS);
        } catch (e) {
          error = codeOf(e);
          break;
        }
        sent.results = result.results.length;
        for (const hit of result.results) {
          const m = matchHit(person, hit, activeCatalog(), year);
          if (onBrokerSite(hit.url)) sent.on_broker += 1;
          if (m === null || m.label === "not_me" || dismissed.has(m.url)) continue;
          sent.kept += 1;
          const cur = best.get(m.url);
          if (!cur || RANK[m.label] > RANK[cur.label]) {
            best.set(m.url, m as MatchedHit & { label: SightingLabel });
          }
        }
      }

      if (error !== null) {
        await repos.privacySightings.recordSearch(member.id, at, 0, error);
        if (STOP_CODES.has(error)) {
          report.errorCode = error;
          break;
        }
        continue;
      }

      // One person's writes are all or nothing; the report counts apply only after the commit.
      const delta = { newSeen: 0, back: 0, gone: 0 };
      await repos.withTransaction(async (tx) => {
        const existing = await tx.privacySightings.listFor(member.id);
        const byKey = new Map<string, PrivacySighting>();
        for (const s of existing) byKey.set(`${s.broker_id}\n${s.url}`, s);
        const found = new Set<number>();
        for (const hit of best.values()) {
          const prior = byKey.get(`${hit.brokerId}\n${hit.url}`);
          let status: "seen" | "back" | "gone" = "seen";
          if (prior) {
            found.add(prior.id);
            if (prior.status === "gone") {
              status = "back";
              delta.back += 1;
            } else {
              status = prior.status;
            }
          } else {
            delta.newSeen += 1;
          }
          await tx.privacySightings.upsertSeen(
            {
              member_id: member.id,
              broker_id: hit.brokerId,
              url: hit.url,
              label: hit.label,
              status,
            },
            at,
          );
        }
        const lettered = sentTo.get(String(member.id));
        for (const s of existing) {
          if (found.has(s.id)) continue;
          if (s.label === "possible" || !lettered?.has(s.broker_id)) continue;
          const misses = await tx.privacySightings.markMissed(s.id, at);
          if (misses >= GONE_AFTER_MISSES && s.status !== "gone") {
            await tx.privacySightings.setStatus(s.id, "gone");
            delta.gone += 1;
          }
        }
        await tx.privacySightings.recordSearch(member.id, at, best.size, null);
      });
      report.newSeen += delta.newSeen;
      report.back += delta.back;
      report.gone += delta.gone;
      report.kept += best.size;
    }
    return report;
  } finally {
    searching = false;
  }
}
