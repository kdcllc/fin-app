/**
 * The broker catalog shipped with the app (data-broker-catalog.json): public facts only
 * (name, domain, kind, known hurdles) and a contact channel taken from the broker's own
 * registry data. An entry with no channel is recorded and skipped, never guessed.
 * Also the host rules shared by the inbox and confirmation links.
 */
import raw from "./data-broker-catalog.json";
import { parseBroker, type Broker } from "./data-broker-types";
import type { Repositories } from "../index";

function unique(label: string, values: readonly string[]): void {
  const seen = new Set<string>();
  for (const v of values) {
    if (seen.has(v)) throw new Error(`broker ${label} must be unique`);
    seen.add(v);
  }
}

/** Validate a catalog document ({ brokers: [...] }): every broker, then the uniqueness
 * of ids, domains, domains with aliases, and mailboxes (case-insensitive). */
export function validateCatalog(doc: unknown): Broker[] {
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
    throw new Error("catalog: must be an object");
  }
  const rows = (doc as { brokers?: unknown }).brokers ?? [];
  if (!Array.isArray(rows)) throw new Error("catalog.brokers: must be a list");
  const brokers = rows.map((b, i) => parseBroker(b, `catalog.brokers[${i}]`));
  unique(
    "ids",
    brokers.map((b) => b.id),
  );
  unique(
    "domains",
    brokers.map((b) => b.domain),
  );
  unique(
    "domains and aliases",
    brokers.flatMap((b) => [b.domain, ...b.aliases]),
  );
  unique(
    "mailboxes",
    brokers.flatMap((b) => (b.privacy_email ? [b.privacy_email.toLowerCase()] : [])),
  );
  return brokers;
}

/** The bundled catalog, validated once at load. */
export const BROKER_CATALOG: readonly Broker[] = validateCatalog(raw);

/** Ids of the brokers that are off until the owner opts in. */
export const defaultOffIds = (brokers: readonly Broker[]): Set<string> =>
  new Set(brokers.filter((b) => b.default_off).map((b) => b.id));

/**
 * The brokers that are off: the owner's disabled list, and each default_off broker the
 * owner has not opted into.
 */
export function brokersOff(
  brokers: readonly Broker[],
  disabled: readonly string[],
  enabledOptIns: readonly string[],
): Set<string> {
  const optedIn = new Set(enabledOptIns);
  const off = new Set(disabled);
  for (const id of defaultOffIds(brokers)) {
    if (!optedIn.has(id)) off.add(id);
  }
  return off;
}

/** The brokers that are on for a household. */
export const enabledBrokers = (
  brokers: readonly Broker[],
  disabled: readonly string[],
  enabledOptIns: readonly string[],
): Broker[] => {
  const off = brokersOff(brokers, disabled, enabledOptIns);
  return brokers.filter((b) => !off.has(b.id));
};

// A plain ASCII hostname. Anything else (backslashes, spaces, control characters,
// percent-escapes) is rejected, because browsers and URL parsers can disagree on the host.
export const HOST_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

function unsafeChars(url: string): boolean {
  for (const c of url) {
    const code = c.codePointAt(0) ?? 0;
    if (c === "\\" || /\s/u.test(c) || code < 32 || code === 127) return true;
  }
  return false;
}

/** True when url is https on domain or one of its subdomains. */
export function hostAllowed(url: string, domain: string): boolean {
  if (unsafeChars(url)) return false;
  // The URL parser decodes percent-escapes in a host; urlsplit does not. Refuse them.
  if (/^[^/?#]*:\/\/[^/?#]*%/.test(url)) return false;
  let parts: URL;
  try {
    parts = new URL(url);
  } catch {
    return false;
  }
  const host = parts.hostname.toLowerCase().replace(/\.+$/, "");
  if (!HOST_RE.test(host)) return false;
  const d = domain.toLowerCase().trim().replace(/\.+$/, "");
  if (parts.protocol !== "https:" || !host || !d || parts.username || parts.password) return false;
  return host === d || host.endsWith("." + d);
}

/** The host of a plain address (one "@", host matching HOST_RE, at most 320 characters). */
export function plainEmailHost(email: string): string | null {
  if (email.length > 320) return null;
  const parts = email.split("@");
  if (parts.length !== 2) return null;
  const [local, host] = parts;
  if (!/^[a-z0-9._+%'-]+$/i.test(local) || !HOST_RE.test(host.toLowerCase())) return null;
  return host.toLowerCase();
}

/** The `mail_domain` a mailbox needs: its host when not the domain or a subdomain, else null. */
export function mailDomainFor(email: string | null, domain: string): string | null {
  if (email === null) return null;
  const host = plainEmailHost(email);
  if (host === null) return null;
  return host === domain || host.endsWith("." + domain) ? null : host;
}

/**
 * The field rules a refreshed (overlay) broker must meet, beyond `parseBroker`. Throws an Error
 * that names the rule, never the value.
 */
export function checkRefreshedBroker(b: Broker): void {
  if (!HOST_RE.test(b.domain)) throw new Error("catalog overlay: domain must be a plain host");
  if (b.privacy_email !== null) {
    if (
      b.privacy_email !== b.privacy_email.toLowerCase() ||
      plainEmailHost(b.privacy_email) === null
    ) {
      throw new Error("catalog overlay: privacy_email must be a plain lowercase address");
    }
  }
  if (b.mail_domain !== mailDomainFor(b.privacy_email, b.domain)) {
    throw new Error("catalog overlay: mail_domain does not match the mailbox");
  }
  if (b.opt_out_url !== null && !hostAllowed(b.opt_out_url, b.domain)) {
    throw new Error("catalog overlay: opt_out_url must be https on the broker's domain");
  }
}

// The active catalog: the shipped list with the open book's reviewed overlay on top. Tied to the
// book (keyed by its repositories object); a failed or late load never leaves another book's rows.
let active: readonly Broker[] = BROKER_CATALOG;
let unregistered: ReadonlySet<string> = new Set();
let latestRequested: Repositories | null = null;

/** The catalog every core flow reads: the shipped list until a book's overlay is loaded. */
export function activeCatalog(): readonly Broker[] {
  return active;
}

/** Ids of brokers that are no longer registered (kept for names and replies, off new letters). */
export function unregisteredIds(): ReadonlySet<string> {
  return unregistered;
}

function resetActive(): void {
  active = BROKER_CATALOG;
  unregistered = new Set();
}

/**
 * Read the book's overlay, merge it over the shipped list, validate, and make it the active
 * catalog. Overlay rows aimed at a shipped people-search broker (or of that kind) are ignored; any
 * other row that fails the field rules, or a merged list that fails `validateCatalog`, resets the
 * active catalog to the shipped list and rethrows. A load that is no longer the latest requested
 * is discarded (its result is returned but not stored).
 */
export async function loadActiveCatalog(repos: Repositories): Promise<readonly Broker[]> {
  latestRequested = repos;
  try {
    const rows = await repos.privacyCatalog.list();
    const protectedIds = new Set(
      BROKER_CATALOG.filter((b) => b.kind === "people_search").map((b) => b.id),
    );
    const byId = new Map<string, Broker>(BROKER_CATALOG.map((b) => [b.id, b]));
    const off = new Set<string>();
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- drop the overlay-only field
    for (const { status, updated_at: _at, ...broker } of rows) {
      if (broker.kind === "people_search" || protectedIds.has(broker.id)) continue;
      checkRefreshedBroker(broker);
      byId.set(broker.id, broker);
      if (status === "unregistered") off.add(broker.id);
    }
    const merged = validateCatalog({ brokers: [...byId.values()] });
    if (latestRequested === repos) {
      active = merged;
      unregistered = off;
    }
    return merged;
  } catch (e) {
    if (latestRequested === repos) resetActive();
    throw e;
  }
}
