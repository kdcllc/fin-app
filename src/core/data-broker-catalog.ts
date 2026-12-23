/**
 * The broker catalog shipped with the app (data-broker-catalog.json): public facts only
 * (name, domain, kind, known hurdles) and a contact channel taken from the broker's own
 * registry data. An entry with no channel is recorded and skipped, never guessed.
 * Also the host rules shared by the inbox and confirmation links.
 */
import raw from "./data-broker-catalog.json";
import { parseBroker, type Broker } from "./data-broker-types";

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
