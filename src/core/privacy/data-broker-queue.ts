/**
 * The data-broker letter queue: which letters the next send would make, and which earlier
 * ones can be sent again. Reads repositories only; no SQL. A letter's recipient comes only
 * from the catalog (`channelFor`), never from user input or a reply.
 */
import {
  activeCatalog,
  brokersOff,
  defaultOffIds,
  loadActiveCatalog,
  unregisteredIds,
} from "./data-broker-catalog";
import {
  channelFor,
  checkWording,
  composeDirect,
  composeFollowup,
  type ThreadFacts,
} from "./data-broker-letters";
import { STATE_LAWS } from "./data-broker-legal";
import type { Broker, Household, LegalBasis, PersonProfile } from "./data-broker-types";
import type { Repositories } from "../index";
import type { PrivacyLetter } from "./repositories/privacy-letters";
import type { PrivacyMember } from "./repositories/privacy-members";
import type { PrivacySettings } from "./repositories/privacy-settings";

/** Days a broker has to answer a voluntary letter (the source project's followups value). */
export const DEFAULT_RESPONSE_DAYS = 30;

/** The error code that means the letter may already have been sent. */
export const SEND_UNKNOWN = "send_unknown";

export interface QueuedLetter {
  /** `direct` when absent. */
  kind?: "direct" | "reminder";
  member_id: number;
  broker_id: string;
  recipient: string;
  subject: string;
  body: string;
  legal_basis: LegalBasis;
  law_state: string | null;
}

export interface NextLetters {
  letters: QueuedLetter[];
  needsResidenceState: boolean;
}

export interface RetryableLetter {
  letter: PrivacyLetter;
  /** The row's kind: a failed reminder is sent again as a reminder. */
  kind: "direct" | "reminder";
  error_code: string | null;
  /** True for `send_unknown`: it may already have been sent. */
  mayAlreadyBeSent: boolean;
}

export interface RetryableLetters {
  failed: RetryableLetter[];
  /** `queued` rows left behind (a crash or a closed app); empty while a send is running. */
  staleQueued: RetryableLetter[];
}

const memberPersonId = (id: number): string => `m${id}`;

function toPerson(m: PrivacyMember): PersonProfile {
  return {
    id: memberPersonId(m.id),
    full_name: m.full_name,
    other_names: m.other_names,
    birth_year: m.birth_year,
    addresses: m.addresses,
    phones: m.phones,
    emails: m.emails,
    relatives: m.relatives,
    consent: m.consent,
  };
}

/** The book's household for the ported code. */
export function bookHousehold(
  settings: Pick<PrivacySettings, "residence_state">,
  members: readonly PrivacyMember[],
): Household {
  return {
    id: "book",
    residence_state: settings.residence_state ?? "",
    contact_email: null,
    members: members.filter((m) => !m.archived).map(toPerson),
  };
}

/** Brokers that are on and reachable by email; brokers no longer registered get no new letter. */
export function emailBrokersOn(settings: PrivacySettings): Broker[] {
  const catalog = activeCatalog();
  const gone = unregisteredIds();
  const optIns = settings.include_default_off
    ? [...defaultOffIds(catalog)]
    : settings.enabled_brokers;
  const off = brokersOff(catalog, settings.disabled_brokers, optIns);
  return catalog.filter(
    (b) => !off.has(b.id) && !gone.has(b.id) && channelFor(b).channel === "email",
  );
}

/** The local calendar day of an instant as "YYYY-MM-DD". */
export function localDay(at: Date): string {
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())}`;
}

/** Sent time plus the state law's response days, or `DEFAULT_RESPONSE_DAYS` for a voluntary letter. */
export function dueAtFor(sentAt: string, lawState: string | null): string {
  const days =
    (lawState === null ? undefined : STATE_LAWS.get(lawState)?.response_days) ??
    DEFAULT_RESPONSE_DAYS;
  const due = new Date(sentAt);
  if (Number.isNaN(due.getTime())) throw new Error("sentAt: not a valid time");
  due.setUTCDate(due.getUTCDate() + days);
  return due.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** The letters the next send would make, capped by what is left of today's allowance. */
export async function nextLetters(repos: Repositories, now: Date): Promise<NextLetters> {
  await loadActiveCatalog(repos);
  const settings = await repos.privacySettings.get();
  if (settings.residence_state === null) return { letters: [], needsResidenceState: true };
  const members = await repos.privacyMembers.list();
  const household = bookHousehold(settings, members);
  const existing = new Set(
    (await repos.privacyLetters.list())
      .filter((l) => l.kind === "direct")
      .map((l) => `${l.member_id}:${l.broker_id}`),
  );
  const sentToday = await repos.privacyLetters.sentCountOn(localDay(now));
  const room = Math.max(0, settings.daily_cap - sentToday);
  const { wording } = checkWording(settings.letter_intro, settings.letter_closing);
  const brokers = emailBrokersOn(settings);
  const letters: QueuedLetter[] = [];
  for (const m of members) {
    if (m.consent === "none") continue;
    for (const b of brokers) {
      if (letters.length >= room) return { letters, needsResidenceState: false };
      if (existing.has(`${m.id}:${b.id}`)) continue;
      const a = composeDirect(household, b, memberPersonId(m.id), wording);
      if (a.channel !== "email" || a.to === null) continue;
      letters.push({
        member_id: m.id,
        broker_id: b.id,
        recipient: a.to,
        subject: a.subject,
        body: a.body,
        legal_basis: a.legal_basis,
        law_state: a.law_state,
      });
    }
  }
  return { letters, needsResidenceState: false };
}

/**
 * Failed rows and stale queued rows, for an explicit per-letter "send again". Pass
 * `sendRunning` when a send is in progress in this app session: its queued rows are not stale.
 */
export async function retryableLetters(
  repos: Repositories,
  sendRunning = false,
): Promise<RetryableLetters> {
  await loadActiveCatalog(repos);
  const rows = await repos.privacyLetters.list();
  const wrap = (letter: PrivacyLetter): RetryableLetter => ({
    letter,
    kind: letter.kind,
    error_code: letter.error_code,
    mayAlreadyBeSent: letter.error_code === SEND_UNKNOWN,
  });
  return {
    failed: rows.filter((l) => l.state === "failed").map(wrap),
    staleQueued: sendRunning ? [] : rows.filter((l) => l.state === "queued").map(wrap),
  };
}

const REF = /\[ref ([0-9a-f]{10})\]/i;

/** The ref token of a letter subject, lowercase; null when there is none. */
export function refOf(subject: string): string | null {
  const m = REF.exec(subject);
  return m ? m[1].toLowerCase() : null;
}

/** The thread facts of a stored direct letter (key from its subject ref). Null without a ref. */
export function threadFactsOf(direct: PrivacyLetter): ThreadFacts | null {
  const key = refOf(direct.subject);
  if (key === null || direct.sent_at === null) return null;
  return {
    person_id: memberPersonId(direct.member_id),
    key,
    first_sent_at: new Date(direct.sent_at),
    law_state: direct.law_state,
    listing_url: null,
  };
}

/**
 * The reminder for a sent direct letter, recomposed from the book and the catalog; null when the
 * member may no longer be acted for, the broker is gone or has no mailbox, or no ref is stored.
 */
export async function composeReminder(
  repos: Repositories,
  direct: PrivacyLetter,
  now: Date,
): Promise<QueuedLetter | null> {
  await loadActiveCatalog(repos);
  const facts = threadFactsOf(direct);
  if (facts === null) return null;
  const settings = await repos.privacySettings.get();
  if (settings.residence_state === null) return null;
  const broker = activeCatalog().find((b) => b.id === direct.broker_id);
  if (broker === undefined) return null;
  const members = await repos.privacyMembers.list();
  const member = members.find((m) => m.id === direct.member_id);
  if (member === undefined || member.archived || member.consent === "none") return null;
  try {
    const a = composeFollowup("reminder", bookHousehold(settings, members), broker, facts, now);
    if (a.channel !== "email" || a.to === null) return null;
    return {
      kind: "reminder",
      member_id: direct.member_id,
      broker_id: direct.broker_id,
      recipient: a.to,
      subject: a.subject,
      body: a.body,
      legal_basis: a.legal_basis,
      law_state: a.law_state,
    };
  } catch {
    return null;
  }
}
