/**
 * Refreshing the data-broker catalog from the upstream list (contract). Types, constants and
 * signatures are frozen for the planner and the review dialog; the bodies come with the core
 * refresh task. Upstream content is untrusted data: validated, never followed.
 */
import { ValidationError } from "../errors";
import type { Repositories } from "../index";
import {
  checkRefreshedBroker,
  HOST_RE,
  hostAllowed,
  loadActiveCatalog,
  mailDomainFor,
  plainEmailHost,
  validateCatalog,
} from "./data-broker-catalog";
import { isSlug, parseBroker, type Broker } from "./data-broker-types";

/** The one upstream address (the Rust command fetches exactly this; it is never a parameter). */
export const CATALOG_SOURCE_URL =
  "https://raw.githubusercontent.com/gary23w/f-ck_data_brokers/main/src/fuck_data_brokers/data/brokers.json";

export type CatalogStatus = "active" | "unregistered";

/** A broker of the book's overlay: the catalog fields plus whether it is still registered. */
export type CatalogOverlayRow = Broker & {
  readonly status: CatalogStatus;
  readonly updated_at: string;
};

export interface CatalogRegistryDates {
  readonly ca: string;
  readonly or: string;
  readonly tx: string;
}

/** One applied refresh, as kept in the book. */
export interface CatalogRefreshRecord {
  readonly id: number;
  readonly applied_at: string;
  readonly source_url: string;
  readonly registry_dates: CatalogRegistryDates;
  readonly added: number;
  readonly removed: number;
  readonly changed: number;
  readonly reactivated: number;
  readonly unchanged: number;
  readonly skipped: number;
}

export type UpstreamOutcomeKind =
  "added" | "changed" | "reactivated" | "unchanged" | "merged" | "skipped";

/** What happened to one upstream registry row (one per row; none disappears silently). */
export interface UpstreamOutcome {
  readonly upstream_id: string;
  readonly name: string;
  readonly outcome: UpstreamOutcomeKind;
  readonly broker_id: string | null;
  readonly reason: string | null;
}

/** Upstream rows outside the three registries, counted per `source` value. */
export interface NotRegistryCount {
  readonly source: string;
  readonly count: number;
}

export interface CatalogContact {
  readonly privacy_email: string | null;
  readonly mail_domain: string | null;
  readonly opt_out_url: string | null;
}

/** The state registry an upstream row came from. */
export type CatalogState = "CA" | "OR" | "TX";

export interface CatalogChange {
  /** The registry (CA/OR/TX) of the upstream row; absent for `removed` (no row) and old plans. */
  readonly state?: CatalogState;
  readonly kind: "added" | "removed" | "changed" | "reactivated";
  /** The new mailbox is on a host other than the broker's domain. */
  readonly mailbox_off_domain: boolean;
  readonly broker_id: string;
  readonly name: string;
  readonly before: CatalogContact | null;
  readonly after: CatalogContact | null;
  /** The full proposed row (what apply writes); null for `removed`. */
  readonly broker: Broker | null;
  /** Ticked by default in the review. */
  readonly default_selected: boolean;
}

export interface CatalogRefreshCounts {
  readonly added: number;
  readonly removed: number;
  readonly changed: number;
  readonly reactivated: number;
  readonly unchanged: number;
  readonly merged: number;
  readonly skipped: number;
  readonly not_registry: number;
}

export interface CatalogRefreshPlan {
  readonly source_url: string;
  readonly registry_dates: CatalogRegistryDates;
  readonly changes: readonly CatalogChange[];
  readonly outcomes: readonly UpstreamOutcome[];
  readonly not_registry: readonly NotRegistryCount[];
  readonly counts: CatalogRefreshCounts;
}

export type CatalogRefreshErrorCode = "shape" | "missing_registry" | "too_small";

/** The upstream file cannot be used; nothing is staged. */
export class CatalogRefreshError extends Error {
  readonly code: CatalogRefreshErrorCode;

  constructor(code: CatalogRefreshErrorCode, message: string) {
    super(message);
    this.name = "CatalogRefreshError";
    this.code = code;
  }
}

const REGISTRY_SOURCES: Record<string, keyof CatalogRegistryDates> = {
  "california registry": "ca",
  "oregon registry": "or",
  "texas registry": "tx",
};

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);

/** Display text from upstream: control characters removed, trimmed, capped. */
function clean(v: unknown, max: number): string {
  if (typeof v !== "string") return "";
  return (
    v
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, "")
      .trim()
      .slice(0, max)
  );
}

const dateOf = (v: unknown): string => (typeof v === "string" && v.length <= 64 ? v : "");

/** The registered domain of a website: host, lowercase, no trailing dots, no leading `www.`. */
function domainOf(website: unknown): string | null {
  if (typeof website !== "string") return null;
  const w = website.trim();
  // eslint-disable-next-line no-control-regex
  if (w === "" || /[\s\\\u0000-\u001f\u007f]/.test(w) || /^[^/?#]*:\/\/[^/?#]*%/.test(w))
    return null;
  let host: string;
  try {
    host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(w) ? w : `https://${w}`).hostname;
  } catch {
    return null;
  }
  host = host
    .toLowerCase()
    .replace(/\.+$/, "")
    .replace(/^www\./, "");
  return HOST_RE.test(host) && host.includes(".") ? host : null;
}

/** Every valid domain of a website field (one or several hosts split on `;`, `,` or whitespace). */
function domainsOf(website: unknown): string[] {
  if (typeof website !== "string") return [];
  const out: string[] = [];
  for (const part of website.split(/[;,\s]+/)) {
    const d = domainOf(part);
    if (d !== null && !out.includes(d)) out.push(d);
  }
  return out;
}

const contactOf = (b: Broker): CatalogContact => ({
  privacy_email: b.privacy_email,
  mail_domain: b.mail_domain,
  opt_out_url: b.opt_out_url,
});

const sameContact = (a: Broker, b: Broker): boolean =>
  a.privacy_email === b.privacy_email &&
  a.mail_domain === b.mail_domain &&
  a.opt_out_url === b.opt_out_url;

/**
 * Turn the upstream body into a plan against the current catalog. Throws `CatalogRefreshError`
 * (`shape`, `missing_registry`, `too_small`). Every registry row gets exactly one outcome; rows of
 * other sources are only counted. Upstream text is data: it is validated and capped, never followed.
 */
export function planCatalogRefresh(
  body: string,
  current: readonly Broker[],
  unregistered: ReadonlySet<string>,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- part of the frozen contract
  _now: Date,
): CatalogRefreshPlan {
  let doc: unknown;
  try {
    doc = JSON.parse(body);
  } catch {
    throw new CatalogRefreshError("shape", "The upstream list is not valid JSON.");
  }
  if (!isRec(doc) || !isRec(doc.brokers) || !isRec(doc.sources)) {
    throw new CatalogRefreshError("shape", "The upstream list does not have the expected shape.");
  }
  const sources = doc.sources;
  for (const k of ["ca", "or", "tx"]) {
    if (!isRec(sources[k])) {
      throw new CatalogRefreshError(
        "missing_registry",
        "A registry is missing from the upstream list.",
      );
    }
  }
  const dateFor = (k: string): string => {
    const src = sources[k] as Rec;
    return typeof src.last_modified === "string" ? dateOf(src.last_modified) : dateOf(src.captured);
  };
  const registry_dates: CatalogRegistryDates = {
    ca: dateFor("ca"),
    or: dateFor("or"),
    tx: dateFor("tx"),
  };

  // Working index of the merged catalog: who owns each domain/alias and each mailbox.
  const working = new Map<string, Broker>(current.map((b) => [b.id, b]));
  const tokenOwner = new Map<string, string>();
  const mailOwner = new Map<string, string>();
  const index = (b: Broker): void => {
    for (const t of [b.domain, ...b.aliases]) tokenOwner.set(t, b.id);
    if (b.privacy_email) mailOwner.set(b.privacy_email.toLowerCase(), b.id);
  };
  const unindex = (b: Broker): void => {
    for (const t of [b.domain, ...b.aliases]) if (tokenOwner.get(t) === b.id) tokenOwner.delete(t);
    if (b.privacy_email && mailOwner.get(b.privacy_email.toLowerCase()) === b.id) {
      mailOwner.delete(b.privacy_email.toLowerCase());
    }
  };
  current.forEach(index);
  const byDomain = new Map<string, Broker>();
  for (const b of current) for (const t of [b.domain, ...b.aliases]) byDomain.set(t, b);

  const outcomes: UpstreamOutcome[] = [];
  const changes: CatalogChange[] = [];
  const notRegistry = new Map<string, number>();
  const presentDomains = new Set<string>();
  const acceptedDomains = new Set<string>();
  const matchedIds = new Set<string>();
  let unchangedRegistered = 0;

  for (const [key, raw] of Object.entries(doc.brokers)) {
    const row: Rec = isRec(raw) ? raw : {};
    const source = clean(row.source, 80) || "(no source)";
    if (REGISTRY_SOURCES[typeof row.source === "string" ? row.source : ""] === undefined) {
      notRegistry.set(source, (notRegistry.get(source) ?? 0) + 1);
      continue;
    }
    const state = REGISTRY_SOURCES[row.source as string]?.toUpperCase() as CatalogState;
    const upstream_id = clean(key, 100);
    const name = clean(row.name, 300) || upstream_id;
    const out = (
      outcome: UpstreamOutcomeKind,
      broker_id: string | null,
      reason: string | null,
    ): void => {
      outcomes.push({ upstream_id, name, outcome, broker_id, reason });
    };
    const skip = (reason: string): void => out("skipped", null, reason);

    const hosts = domainsOf(row.website);
    for (const h of hosts) presentDomains.add(h);
    // Every current broker the site's hosts name is updated; with none, the first host is new.
    const targets: string[] = [];
    const seen = new Set<string>();
    for (const h of hosts) {
      const m = byDomain.get(h);
      if (m === undefined || seen.has(m.id)) continue;
      seen.add(m.id);
      targets.push(h);
    }
    const domainFirst: string | null = targets[0] ?? hosts[0] ?? null;
    if (row.same_as !== undefined && row.same_as !== null && row.same_as !== "") {
      out("merged", null, `same_as ${clean(row.same_as, 100) || "?"}`);
      continue;
    }
    if (domainFirst === null) {
      skip("bad_domain");
      continue;
    }

    const domains = targets.length > 0 ? targets : [domainFirst];
    // A row naming several brokers: the upstream mailbox goes to the one whose own domain owns it
    // (else the first); the others keep their stored mailbox. One outcome is kept for the row.
    const rowEmail =
      typeof row.email === "string" ? plainEmailHost(row.email.trim().toLowerCase()) : null;
    const ownsMail = (d: string): boolean => {
      const own = byDomain.get(d)?.domain ?? d;
      return rowEmail !== null && (rowEmail === own || rowEmail.endsWith(`.${own}`));
    };
    const mailTarget =
      domains.length > 1 ? (domains.find(ownsMail) ?? domains[0]) : (domains[0] ?? null);
    const rowStart = outcomes.length;
    for (const domain of domains) {
      const match = byDomain.get(domain);
      // Contact rules are judged against the broker's own domain (an alias row maps onto it).
      const own = match?.domain ?? domain;
      const notes: string[] = [];
      let email: string | null = null;
      if (
        domain === mailTarget &&
        row.email !== undefined &&
        row.email !== null &&
        row.email !== ""
      ) {
        const e = typeof row.email === "string" ? row.email.trim().toLowerCase() : "";
        // A blank (whitespace-only) address is no address, like an empty one.
        if (e === "") email = null;
        else if (plainEmailHost(e) !== null) email = e;
        else notes.push("email_invalid");
      }
      let optOut: string | null = null;
      if (typeof row.rights_url === "string" && row.rights_url.trim() !== "") {
        const u = row.rights_url.trim();
        if (hostAllowed(u, own)) optOut = u;
        else notes.push("rights_url_ignored");
      }
      // An empty, unreadable or rejected upstream channel never erases the one the catalog has.
      if (match !== undefined) {
        if (email === null) email = match.privacy_email;
        if (optOut === null) optOut = match.opt_out_url;
      }
      if (email === null && optOut === null) {
        skip(["no_channel", ...notes].join(","));
        continue;
      }
      const mail_domain = mailDomainFor(email, own);
      const contact = { privacy_email: email, mail_domain, opt_out_url: optOut };
      const after: CatalogContact = contact;
      const noteText = notes.length > 0 ? notes.join(",") : null;

      if (acceptedDomains.has(domain) || (match !== undefined && matchedIds.has(match.id))) {
        skip("duplicate_domain");
        continue;
      }
      const mailboxTaken = (ownId: string | null): boolean => {
        if (email === null) return false;
        const owner = mailOwner.get(email);
        return owner !== undefined && owner !== ownId;
      };

      if (match === undefined) {
        const id = domain.replace(/\./g, "-");
        if (id.length > 63) {
          skip("id_too_long");
          continue;
        }
        if (working.has(id) || !isSlug(id)) {
          skip(working.has(id) ? "id_collision" : "invalid_broker");
          continue;
        }
        if (tokenOwner.has(domain)) {
          skip("duplicate_domain");
          continue;
        }
        if (mailboxTaken(null)) {
          skip("duplicate_mailbox");
          continue;
        }
        let broker: Broker;
        try {
          broker = parseBroker({
            id,
            name,
            domain,
            kind: "registered_broker",
            ...contact,
            hurdles: [],
            tier: "other",
            default_off: true,
            aliases: [],
          });
          checkRefreshedBroker(broker);
        } catch {
          skip("invalid_broker");
          continue;
        }
        working.set(id, broker);
        index(broker);
        acceptedDomains.add(domain);
        changes.push({
          state,
          kind: "added",
          mailbox_off_domain: mail_domain !== null,
          broker_id: id,
          name,
          before: null,
          after,
          broker,
          default_selected: true,
        });
        out("added", id, noteText);
        continue;
      }

      // Matched an existing broker (by domain or alias).
      matchedIds.add(match.id);
      acceptedDomains.add(domain);
      if (match.kind === "people_search") {
        if (!unregistered.has(match.id)) {
          out("unchanged", match.id, null);
          continue;
        }
      }
      const reactivating = unregistered.has(match.id);
      const proposed = { ...match, ...contact };
      if (!reactivating && sameContact(match, proposed)) {
        unchangedRegistered += 1;
        out("unchanged", match.id, noteText);
        continue;
      }
      if (mailboxTaken(match.id)) {
        matchedIds.delete(match.id);
        acceptedDomains.delete(domain);
        skip("duplicate_mailbox");
        continue;
      }
      let broker: Broker;
      try {
        broker = parseBroker(proposed);
        checkRefreshedBroker(broker);
      } catch {
        matchedIds.delete(match.id);
        acceptedDomains.delete(domain);
        skip("invalid_broker");
        continue;
      }
      unindex(match);
      working.set(broker.id, broker);
      index(broker);
      changes.push({
        state,
        kind: reactivating ? "reactivated" : "changed",
        mailbox_off_domain: mail_domain !== null,
        broker_id: match.id,
        name: match.name,
        before: contactOf(match),
        after,
        broker,
        default_selected: reactivating,
      });
      out(reactivating ? "reactivated" : "changed", match.id, noteText);
    }
    // One outcome per registry row: the first target that changed the catalog, else the first.
    if (outcomes.length - rowStart > 1) {
      const mine = outcomes.splice(rowStart);
      const applied = (o: UpstreamOutcome): boolean =>
        o.outcome === "added" || o.outcome === "changed" || o.outcome === "reactivated";
      outcomes.push(mine.find(applied) ?? mine[0]);
    }
  }

  // Registered brokers no registry row mentions any more.
  for (const b of current) {
    if (b.kind !== "registered_broker" || unregistered.has(b.id)) continue;
    if (presentDomains.has(b.domain) || b.aliases.some((a) => presentDomains.has(a))) continue;
    changes.push({
      kind: "removed",
      mailbox_off_domain: false,
      broker_id: b.id,
      name: b.name,
      before: contactOf(b),
      after: null,
      broker: null,
      default_selected: true,
    });
  }

  const tally = (k: UpstreamOutcomeKind): number => outcomes.filter((o) => o.outcome === k).length;
  const not_registry: NotRegistryCount[] = [...notRegistry].map(([source, count]) => ({
    source,
    count,
  }));
  const counts: CatalogRefreshCounts = {
    added: tally("added"),
    removed: changes.filter((c) => c.kind === "removed").length,
    changed: tally("changed"),
    reactivated: tally("reactivated"),
    unchanged: tally("unchanged"),
    merged: tally("merged"),
    skipped: tally("skipped"),
    not_registry: not_registry.reduce((n, r) => n + r.count, 0),
  };
  const currentRegistered = current.filter(
    (b) => b.kind === "registered_broker" && !unregistered.has(b.id),
  ).length;
  const converted = counts.added + counts.changed + counts.reactivated + unchangedRegistered;
  if (converted < currentRegistered / 2) {
    throw new CatalogRefreshError(
      "too_small",
      "The upstream list has far fewer registered brokers than the catalog; nothing was changed.",
    );
  }
  return {
    source_url: CATALOG_SOURCE_URL,
    registry_dates,
    changes,
    outcomes,
    not_registry,
    counts,
  };
}

/** A selected change the apply left out, with the broker's name and a plain reason code. */
export interface CatalogApplySkip {
  readonly broker_id: string;
  readonly name: string;
  readonly reason: string;
}

export interface CatalogApplyResult {
  readonly record: CatalogRefreshRecord;
  readonly skipped: readonly CatalogApplySkip[];
}

/** Removed rows first (they stay in the catalog, unregistered), then changed/reactivated, then added. */
const APPLY_ORDER: Record<CatalogChange["kind"], number> = {
  removed: 0,
  changed: 1,
  reactivated: 1,
  added: 2,
};

/** Selected changes in the order Apply handles them. */
function selectedInApplyOrder(
  changes: readonly CatalogChange[],
  selectedBrokerIds: ReadonlySet<string>,
): CatalogChange[] {
  return changes
    .filter((c) => selectedBrokerIds.has(c.broker_id))
    .sort((x, y) => APPLY_ORDER[x.kind] - APPLY_ORDER[y.kind]);
}

/** Who holds each site/alias and mailbox in a running merged catalog, and whether a row clashes. */
function mergeIndex(current: readonly Broker[]) {
  const tokenOwner = new Map<string, string>();
  const mailOwner = new Map<string, string>();
  const index = (b: Broker): void => {
    for (const t of [b.domain, ...b.aliases]) tokenOwner.set(t, b.id);
    if (b.privacy_email) mailOwner.set(b.privacy_email.toLowerCase(), b.id);
  };
  const unindex = (b: Broker): void => {
    for (const t of [b.domain, ...b.aliases]) if (tokenOwner.get(t) === b.id) tokenOwner.delete(t);
    const m = b.privacy_email?.toLowerCase();
    if (m !== undefined && mailOwner.get(m) === b.id) mailOwner.delete(m);
  };
  current.forEach(index);
  /** The other broker holding this row's site, alias or mailbox, and which of them it is. */
  const clashOf = (
    broker: Broker,
  ): { reason: "duplicate_domain" | "duplicate_mailbox"; otherId: string } | null => {
    for (const t of [broker.domain, ...broker.aliases]) {
      const o = tokenOwner.get(t);
      if (o !== undefined && o !== broker.id) return { reason: "duplicate_domain", otherId: o };
    }
    const mail = broker.privacy_email?.toLowerCase();
    const mo = mail === undefined ? undefined : mailOwner.get(mail);
    if (mo !== undefined && mo !== broker.id) return { reason: "duplicate_mailbox", otherId: mo };
    return null;
  };
  return { index, unindex, clashOf };
}

/** A selected change Apply would refuse for a shared site, alias or mailbox, and who it clashes with. */
export interface CatalogClash {
  readonly reason: "duplicate_domain" | "duplicate_mailbox";
  readonly otherId: string;
  readonly otherName: string;
}

/**
 * The selected changes Apply would skip as duplicates, keyed by broker id: the same check, in the
 * same order, against the current catalog and the other selected rows (an unselected catalog
 * entry counts). Apply and the review dialog both use it.
 */
export function catalogClashes(
  current: readonly Broker[],
  changes: readonly CatalogChange[],
  selectedBrokerIds: ReadonlySet<string>,
): Map<string, CatalogClash> {
  const out = new Map<string, CatalogClash>();
  const merged = new Map<string, Broker>(current.map((b) => [b.id, b]));
  const { index, unindex, clashOf } = mergeIndex(current);
  for (const c of selectedInApplyOrder(changes, selectedBrokerIds)) {
    const existing = merged.get(c.broker_id);
    if (existing?.kind === "people_search" || c.kind === "removed" || c.broker === null) continue;
    let broker: Broker;
    try {
      broker = parseBroker(c.broker);
      if (broker.kind !== "registered_broker") throw new Error("kind");
      checkRefreshedBroker(broker);
    } catch {
      continue;
    }
    if (c.kind === "added" && existing !== undefined) continue;
    if (existing !== undefined) unindex(existing);
    const found = clashOf(broker);
    if (found !== null) {
      if (existing !== undefined) index(existing);
      out.set(c.broker_id, {
        ...found,
        otherName: merged.get(found.otherId)?.name ?? found.otherId,
      });
      continue;
    }
    merged.set(broker.id, broker);
    index(broker);
  }
  return out;
}

/**
 * Write the ticked changes and the refresh record in one transaction, then reload the active
 * catalog. A selected change that cannot be applied (a people-search broker, a missing row, a row
 * the checks reject, or a domain or mailbox another broker holds once the unticked changes are
 * left out) is skipped with a reason and never fails the others. Stored counts: `added`/`removed`/
 * `changed`/`reactivated` are what was actually applied; `unchanged` is the plan's count; `skipped`
 * counts the plan's skipped outcomes plus the changes skipped here. Owner settings are never read
 * or written here.
 */
export async function applyCatalogRefreshDetailed(
  repos: Repositories,
  plan: CatalogRefreshPlan,
  selectedBrokerIds: ReadonlySet<string>,
  now: Date,
): Promise<CatalogApplyResult> {
  const current = await loadActiveCatalog(repos);
  const stamp = now.toISOString();
  const rows: CatalogOverlayRow[] = [];
  const skipped: CatalogApplySkip[] = [];
  const applied = { added: 0, removed: 0, changed: 0, reactivated: 0 };

  // Running merged state, and the clashes the review dialog shows (one shared check).
  const merged = new Map<string, Broker>(current.map((b) => [b.id, b]));
  const clashes = catalogClashes(current, plan.changes, selectedBrokerIds);

  const selected = selectedInApplyOrder(plan.changes, selectedBrokerIds);
  for (const c of selected) {
    const skip = (reason: string): void => {
      skipped.push({ broker_id: c.broker_id, name: c.name, reason });
    };
    const existing = merged.get(c.broker_id);
    if (existing?.kind === "people_search") {
      skip("people_search");
      continue;
    }
    if (c.kind === "removed") {
      if (existing === undefined) {
        skip("not_in_catalog");
        continue;
      }
      rows.push({ ...existing, status: "unregistered", updated_at: stamp });
      applied.removed += 1;
      continue;
    }
    if (c.broker === null) {
      skip("invalid_broker");
      continue;
    }
    let broker: Broker;
    try {
      broker = parseBroker(c.broker);
      if (broker.kind !== "registered_broker") throw new Error("kind");
      checkRefreshedBroker(broker);
    } catch {
      skip("invalid_broker");
      continue;
    }
    if (c.kind === "added" && existing !== undefined) {
      skip("id_collision");
      continue;
    }
    const clash = clashes.get(c.broker_id);
    if (clash !== undefined) {
      skip(clash.reason);
      continue;
    }
    merged.set(broker.id, broker);
    rows.push({ ...broker, status: "active", updated_at: stamp });
    applied[c.kind] += 1;
  }
  // Defence in depth: the merged result must be a valid catalog before anything is written.
  try {
    validateCatalog({ brokers: [...merged.values()] });
  } catch {
    const all = [...merged.values()];
    const culprit = rows.find((r) => {
      const mail = r.privacy_email?.toLowerCase();
      return all.some(
        (o) =>
          o.id !== r.id &&
          ([r.domain, ...r.aliases].some((t) => o.domain === t || o.aliases.includes(t)) ||
            (mail !== undefined && o.privacy_email?.toLowerCase() === mail)),
      );
    });
    throw new ValidationError(
      culprit === undefined
        ? "The selected changes would leave the broker list with a repeated site or mailbox. Nothing was changed."
        : `${culprit.name}: shares a site or mailbox with another broker. Nothing was changed.`,
    );
  }

  await repos.privacyCatalog.applyRefresh(rows, {
    applied_at: stamp,
    source_url: plan.source_url,
    registry_dates: plan.registry_dates,
    ...applied,
    unchanged: plan.counts.unchanged,
    skipped: plan.outcomes.filter((o) => o.outcome === "skipped").length + skipped.length,
  });
  await loadActiveCatalog(repos);
  const record = await repos.privacyCatalog.lastRefresh();
  if (record === null) throw new ValidationError("The catalog update was not saved.");
  return { record, skipped };
}

/** As `applyCatalogRefreshDetailed`, returning only the stored record. */
export async function applyCatalogRefresh(
  repos: Repositories,
  plan: CatalogRefreshPlan,
  selectedBrokerIds: ReadonlySet<string>,
  now: Date,
): Promise<CatalogRefreshRecord> {
  return (await applyCatalogRefreshDetailed(repos, plan, selectedBrokerIds, now)).record;
}

/** Fetch the upstream body and plan the refresh (nothing is written). */
export async function refreshCatalog(
  repos: Repositories,
  fetchBody: () => Promise<string>,
  now: Date,
): Promise<CatalogRefreshPlan> {
  const current = await loadActiveCatalog(repos);
  // The unregistered set comes from the same load, so a book switch mid-fetch cannot mix lists.
  const off = new Set(
    (await repos.privacyCatalog.list())
      .filter((r) => r.status === "unregistered")
      .map((r) => r.id)
      .filter((id) => current.some((b) => b.id === id && b.kind !== "people_search")),
  );
  const body = await fetchBody();
  return planCatalogRefresh(body, current, off, now);
}
