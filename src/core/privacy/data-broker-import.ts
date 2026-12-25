/**
 * Import of a data-broker-removal export folder (household YAML, settings YAML, request ledger
 * JSON, as text read by the shell). Three steps: `readSourceExport` parses the files (a syntax
 * error is reported per file, never thrown), `planImport` lists every person, setting and ledger
 * thread as importable or not with a reason (pure: no writes), and `applyImport` writes the plan
 * with the owner's per-person choices in one transaction and logs it in `privacy_imports`.
 *
 * Everything read is untrusted data. Recipients come from the bundled catalog, never from the
 * ledger; imported letters are recorded as already sent and are never sent again. The stored
 * report holds paths, counts and reasons only: no file text, no names.
 */
import { parse as parseYaml } from "yaml";
import { activeCatalog, loadActiveCatalog } from "./data-broker-catalog";
import { basisFor, checkText, lawStateFor, subjectFor } from "./data-broker-letters";
import { dueAtFor, refOf } from "./data-broker-queue";
import {
  directKey,
  parsePersonProfile,
  type Household,
  type LegalBasis,
  type PersonProfile,
} from "./data-broker-types";
import type { Repositories } from "../index";
import type { PrivacyImport } from "./repositories/privacy-imports";
import type { PrivacyLetterKind } from "./repositories/privacy-letters";
import type { PrivacyMemberInput } from "./repositories/privacy-members";

// --- reading -------------------------------------------------------------------------------

/** What the shell's folder reader returns (same shape as `ExportRead`). */
export interface SourceExport {
  files: { path: string; text: string }[];
  skipped: { path: string; reason: string }[];
}

export interface NotImportedItem {
  /** Which part of the export: a file, the household, the settings, the ledger. */
  where: "file" | "household" | "settings" | "ledger";
  /** A path or a field name (never a value). */
  item: string;
  reason: string;
  /** How many times it occurred, when it was grouped. */
  count?: number;
}

export interface ParsedFile {
  path: string;
  doc: unknown;
}

export interface ParsedExport {
  household: ParsedFile | null;
  settings: ParsedFile | null;
  ledger: ParsedFile | null;
  /** Files and fields that cannot be imported. */
  notImported: NotImportedItem[];
  /** Why there is nothing to apply, when there is none. */
  message: string | null;
}

const NO_HOUSEHOLD = "no household file in this folder";
const MANY_HOUSEHOLDS = "This folder has more than one household; import one household at a time";
const YAML_OPTIONS = {
  maxAliasCount: 20,
  strict: true,
  prettyErrors: false,
  logLevel: "error",
} as const;

type Parsed = { ok: true; doc: unknown } | { ok: false };

function tryYaml(text: string): Parsed {
  try {
    return { ok: true, doc: parseYaml(text, YAML_OPTIONS) as unknown };
  } catch {
    return { ok: false };
  }
}

function tryJson(text: string): Parsed {
  try {
    return { ok: true, doc: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const has = (r: Record<string, unknown>, k: string): boolean =>
  Object.prototype.hasOwnProperty.call(r, k);

/** A name from an untrusted file, cut and cleaned so it can sit in a reason. */
function safeName(name: string): string {
  return name.replace(/[^\p{L}\p{N}_.[\]-]/gu, "?").slice(0, 60);
}

/** Parse the folder's files. Every file of `read` appears in the result, used or not. */
export function readSourceExport(read: SourceExport): ParsedExport {
  const out: ParsedExport = {
    household: null,
    settings: null,
    ledger: null,
    notImported: [],
    message: null,
  };
  const note = (path: string, reason: string): void => {
    out.notImported.push({ where: "file", item: path, reason });
  };
  for (const s of read.skipped) note(s.path, s.reason);

  // The household file: a top-level YAML with `members`.
  const households: ParsedFile[] = [];
  const rest: { path: string; text: string }[] = [];
  for (const f of read.files) {
    if (/^[^/]+\.ya?ml$/i.test(f.path)) {
      const p = tryYaml(f.text);
      if (!p.ok) {
        note(f.path, "not valid YAML");
      } else if (isRecord(p.doc) && Array.isArray(p.doc.members)) {
        households.push({ path: f.path, doc: p.doc });
      } else {
        note(f.path, "not a household file");
      }
    } else {
      rest.push(f);
    }
  }
  if (households.length > 1) {
    for (const h of households) note(h.path, "more than one household file in this folder");
    out.message = "more than one household file in this folder";
  } else if (households.length === 1) {
    const h = households[0];
    const id = (h.doc as Record<string, unknown>).id;
    if (typeof id === "string" && id !== "") out.household = h;
    else {
      note(h.path, "the household file has no id");
      out.message = "the household file has no id";
    }
  } else {
    out.message = NO_HOUSEHOLD;
  }
  const householdId =
    out.household === null ? null : String((out.household.doc as Record<string, unknown>).id);

  for (const f of rest) {
    const settings = /^settings\/([^/]+)\.ya?ml$/i.exec(f.path);
    const requests = /^requests\/([^/]+)\.json$/i.exec(f.path);
    if (settings === null && requests === null) {
      note(f.path, "not supported");
      continue;
    }
    const id = (settings ?? requests)?.[1] ?? "";
    if (householdId === null) {
      note(f.path, households.length > 1 ? MANY_HOUSEHOLDS : NO_HOUSEHOLD);
      continue;
    }
    if (id !== householdId) {
      note(f.path, "belongs to another household");
      continue;
    }
    const p = settings !== null ? tryYaml(f.text) : tryJson(f.text);
    if (!p.ok) {
      note(f.path, settings !== null ? "not valid YAML" : "not valid JSON");
    } else if (settings !== null) {
      if (out.settings === null) out.settings = { path: f.path, doc: p.doc };
      else note(f.path, "a second settings file for this household");
    } else if (out.ledger === null) {
      out.ledger = { path: f.path, doc: p.doc };
    } else {
      note(f.path, "a second ledger file for this household");
    }
  }
  return out;
}

// --- the plan ------------------------------------------------------------------------------

export type PersonAction = "add" | "conflict" | "not_imported";

export interface PlannedPerson {
  /** Position in the source household (0-based). */
  index: number;
  /** The source's person id (a slug) and full name, for showing the choice to the owner. */
  source: { id: string; full_name: string };
  action: PersonAction;
  existingId?: number;
  /**
   * A conflict matched by name alone (a birth year is missing on one side): it may be a
   * different person with the same name. The owner's Keep/Replace/Add choice is the guard.
   */
  possibleNamesake?: boolean;
  /** The member fields to write, when the person is importable. */
  fields: PrivacyMemberInput | null;
  reasons: string[];
}

export interface PlannedSettings {
  /** The values to write; a field absent here is not imported. */
  values: {
    residence_state?: string;
    letter_intro?: string | null;
    letter_closing?: string | null;
    disabled_brokers?: string[];
    enabled_brokers?: string[];
  };
  imported: string[];
  notImported: NotImportedItem[];
}

export type LetterStatus = "import" | "skipped" | "not_imported";

export interface PlannedLetter {
  /** The source person's id (a slug) and its position in the household. */
  person: string;
  personIndex: number;
  broker_id: string;
  kind: PrivacyLetterKind;
  status: LetterStatus;
  reason: string | null;
  sent_at: string | null;
  due_at: string | null;
  closed_at: string | null;
  law_state: string | null;
  legal_basis: LegalBasis;
  /** From the catalog, never from the ledger. */
  recipient: string;
  /** The existing member already has a letter of this kind to this broker. */
  inBook: boolean;
  /**
   * The request key the source project gave this thread (`key`, 16 hex characters; its first ten are
   * the subject ref). Null when fin-app makes the ref (no usable source key, or a collision).
   */
  sourceKey: string | null;
}

export interface ImportPlan {
  people: PlannedPerson[];
  settings: PlannedSettings;
  letters: PlannedLetter[];
  notImported: NotImportedItem[];
  /** Why there is nothing to apply, when there is none. */
  message: string | null;
}

const FIRST_LETTER_KINDS = new Set(["direct", "listing", "relisted"]);
const OPEN_STATES = new Set(["sent", "uncertain"]);
const CLOSED_STATES = new Set(["confirmed", "no_record", "no_answer", "refused", "unresolved"]);
const BASES: readonly string[] = ["ccpa", "state_privacy_law", "voluntary"];
const PERSON_FIELDS = [
  "id",
  "full_name",
  "other_names",
  "birth_year",
  "addresses",
  "phones",
  "emails",
  "relatives",
  "consent",
];
const ADDRESS_FIELDS = ["city", "state", "street", "postal_code"];
const SETTING_REASONS: [RegExp, string][] = [
  [/^household_id$/, "identifies the source household"],
  [/^search_requested/, "sightings are switched on in this app only"],
  [/^sending_/, "sending is decided in this app"],
  [/^(run|inbox)_requested_at$/, "a run request of the source project"],
  [/^last_/, "run history of the source project"],
  [/^schedule$/, "this app has no schedule"],
];

const normName = (s: string): string =>
  s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

function isoOf(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = new Date(v);
  return Number.isNaN(t.getTime()) ? null : t.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function planPeople(
  parsed: ParsedExport,
  existing: readonly { id: number; full_name: string; birth_year: number | null }[],
): PlannedPerson[] {
  const doc = parsed.household?.doc;
  if (!isRecord(doc) || !Array.isArray(doc.members)) return [];
  const seen = new Set<string>();
  return (doc.members as unknown[]).map((raw, index): PlannedPerson => {
    const unnamed = { id: "", full_name: "" };
    if (!isRecord(raw)) {
      return {
        index,
        source: unnamed,
        action: "not_imported",
        fields: null,
        reasons: ["member: must be an object"],
      };
    }
    const reasons: string[] = [];
    for (const k of Object.keys(raw)) {
      if (!PERSON_FIELDS.includes(k)) reasons.push(`not imported: ${safeName(k)}`);
    }
    reasons.push("not imported: id");
    const clean: Record<string, unknown> = {};
    for (const k of PERSON_FIELDS) if (has(raw, k)) clean[k] = raw[k];
    if (Array.isArray(clean.addresses)) {
      clean.addresses = clean.addresses.map((a: unknown, i: number) => {
        if (!isRecord(a)) return a;
        const kept: Record<string, unknown> = {};
        for (const k of Object.keys(a)) {
          if (ADDRESS_FIELDS.includes(k)) kept[k] = a[k];
          else reasons.push(`not imported: addresses[${i}].${safeName(k)}`);
        }
        return kept;
      });
    }
    const id = typeof raw.id === "string" ? raw.id : "";
    const name = typeof raw.full_name === "string" ? raw.full_name : "";
    const source = { id: safeName(id), full_name: name };
    let person: PersonProfile;
    if (clean.consent === "guardian") {
      // minors get no letters: the consent is imported as none, and the reason is shown
      clean.consent = "none";
      reasons.push("minors get no letters, so the consent was imported as none");
    }
    try {
      person = parsePersonProfile(clean, "person");
    } catch (e) {
      reasons.push(e instanceof Error ? e.message : "person: not valid");
      return { index, source, action: "not_imported", fields: null, reasons };
    }
    if (person.full_name.trim() === "") {
      reasons.push("person.full_name: must not be empty");
      return { index, source, action: "not_imported", fields: null, reasons };
    }
    if (seen.has(person.id)) {
      reasons.push("person.id: repeated in the household");
      return { index, source, action: "not_imported", fields: null, reasons };
    }
    seen.add(person.id);
    const fields: PrivacyMemberInput = {
      full_name: person.full_name,
      other_names: [...person.other_names],
      birth_year: person.birth_year,
      addresses: person.addresses.map((a) => ({ ...a })),
      phones: [...person.phones],
      emails: [...person.emails],
      relatives: [...person.relatives],
      consent: person.consent,
    };
    const match = existing.find(
      (m) =>
        normName(m.full_name) === normName(person.full_name) &&
        (m.birth_year === null || person.birth_year === null || m.birth_year === person.birth_year),
    );
    if (match === undefined) return { index, source, action: "add", fields, reasons };
    reasons.push(
      match.birth_year !== null && person.birth_year !== null
        ? "matches an existing member by name and birth year"
        : "matches an existing member by name alone (a birth year is missing on one side)",
    );
    const namesake = match.birth_year === null || person.birth_year === null;
    return {
      index,
      source,
      action: "conflict",
      existingId: match.id,
      possibleNamesake: namesake,
      fields,
      reasons,
    };
  });
}

function planSettings(parsed: ParsedExport, items: NotImportedItem[]): PlannedSettings {
  const out: PlannedSettings = { values: {}, imported: [], notImported: [] };
  const miss = (item: string, reason: string, where: "household" | "settings"): void => {
    out.notImported.push({ where, item, reason });
  };
  const hh = parsed.household?.doc;
  if (isRecord(hh)) {
    const state = hh.residence_state;
    if (typeof state === "string" && /^[A-Z]{2}$/.test(state)) {
      out.values.residence_state = state;
      out.imported.push("residence_state");
    } else {
      miss("residence_state", "must be two capital letters", "household");
    }
    miss("id", "identifies the source household", "household");
    if (has(hh, "contact_email")) {
      miss("contact_email", "this app sends from your own mailbox", "household");
    }
    for (const k of Object.keys(hh)) {
      if (!["id", "residence_state", "contact_email", "members"].includes(k)) {
        miss(safeName(k), "not supported", "household");
      }
    }
  }
  const doc = parsed.settings?.doc;
  if (parsed.settings !== null && !isRecord(doc)) {
    items.push({ where: "file", item: parsed.settings.path, reason: "not a settings document" });
    return out;
  }
  if (!isRecord(doc)) return out;
  if (isRecord(hh) && has(doc, "household_id") && doc.household_id !== hh.id) {
    items.push({
      where: "file",
      item: parsed.settings?.path ?? "settings",
      reason: "belongs to another household",
    });
    return out;
  }
  const catalog = new Set(activeCatalog().map((b) => b.id));
  for (const k of Object.keys(doc)) {
    if (k === "letter_intro" || k === "letter_closing") {
      const v = doc[k];
      if (v === null || v === undefined) continue;
      const checked =
        typeof v === "string" ? checkText(k, v) : { clean: null, errors: [`${k}: must be text`] };
      if (checked.errors.length > 0) {
        miss(k, checked.errors.join("; "), "settings");
      } else {
        out.values[k] = checked.clean;
        out.imported.push(k);
      }
    } else if (k === "disabled_brokers" || k === "enabled_brokers") {
      const v = doc[k];
      if (!Array.isArray(v)) {
        miss(k, "must be a list", "settings");
        continue;
      }
      const ok: string[] = [];
      for (const id of v as unknown[]) {
        if (typeof id === "string" && catalog.has(id)) {
          if (!ok.includes(id)) ok.push(id);
        } else {
          miss(`${k} entry`, "broker is not in the catalog", "settings");
        }
      }
      out.values[k] = ok;
      out.imported.push(k);
    } else {
      const hit = SETTING_REASONS.find(([re]) => re.test(k));
      miss(safeName(k), hit?.[1] ?? "not supported", "settings");
    }
  }
  return out;
}

interface RawMessage {
  kind: unknown;
  epoch: unknown;
  status: unknown;
  done_at: unknown;
  reserved_at: unknown;
}

const SOURCE_KEY = /^[0-9a-f]{16}$/i;

const THREAD_MAPPED = new Set([
  "person_id",
  "broker_id",
  "kind",
  "state",
  "sent_at",
  "due_at",
  "closed_at",
  "law_state",
  "legal_basis",
  "epoch",
  "messages",
]);

function planLetters(
  parsed: ParsedExport,
  people: PlannedPerson[],
  residenceState: string,
  existingLetters: ReadonlySet<string>,
  items: NotImportedItem[],
  existingRefs: ReadonlySet<string>,
): PlannedLetter[] {
  const doc = parsed.ledger?.doc;
  if (!isRecord(doc)) {
    if (parsed.ledger !== null) {
      items.push({ where: "file", item: parsed.ledger.path, reason: "not a ledger document" });
    }
    return [];
  }
  const group = new Map<string, NotImportedItem>();
  const miss = (item: string, reason: string): void => {
    const key = `${item}|${reason}`;
    const g = group.get(key);
    if (g) g.count = (g.count ?? 1) + 1;
    else group.set(key, { where: "ledger", item, reason });
  };
  for (const k of Object.keys(doc)) {
    if (k !== "threads") miss(safeName(k), "not imported");
  }
  const flush = (): void => {
    for (const g of group.values()) items.push(g);
  };
  if (doc.version !== 1) {
    miss("document", "unknown ledger version");
    flush();
    return [];
  }
  if (isRecord(parsed.household?.doc) && doc.household_id !== parsed.household.doc.id) {
    miss("document", "belongs to another household");
    flush();
    return [];
  }
  if (!Array.isArray(doc.threads)) {
    miss("threads", "must be a list");
    flush();
    return [];
  }
  const bySlug = new Map(people.filter((p) => p.fields !== null).map((p) => [p.source.id, p]));
  const out: PlannedLetter[] = [];
  const direct: { letter: PlannedLetter; reminders: PlannedLetter[]; at: number }[] = [];
  const catalog = new Map(activeCatalog().map((b) => [b.id, b]));

  for (const raw of doc.threads as unknown[]) {
    if (!isRecord(raw)) {
      miss("thread", "must be an object");
      continue;
    }
    for (const k of Object.keys(raw)) {
      if (THREAD_MAPPED.has(k)) continue;
      if (k === "key" && SOURCE_KEY.test(String(raw.key))) continue; // kept as the letter's ref
      const v = raw[k];
      if (v === null || v === undefined || (Array.isArray(v) && v.length === 0)) continue;
      miss(`thread.${safeName(k)}`, "not imported");
    }
    const slug = typeof raw.person_id === "string" ? safeName(raw.person_id) : "";
    const brokerId = typeof raw.broker_id === "string" ? safeName(raw.broker_id) : "";
    const person = bySlug.get(typeof raw.person_id === "string" ? raw.person_id : "");
    const base = {
      person: slug,
      personIndex: person?.index ?? -1,
      broker_id: brokerId,
      kind: "direct" as PrivacyLetterKind,
      sent_at: null,
      due_at: null,
      closed_at: null,
      law_state: null,
      legal_basis: "voluntary" as LegalBasis,
      recipient: "",
      inBook: false,
      sourceKey: null,
    };
    const reject = (reason: string): void => {
      out.push({ ...base, status: "not_imported", reason });
    };
    const kind = typeof raw.kind === "string" ? raw.kind : "";
    if (!FIRST_LETTER_KINDS.has(kind)) {
      reject("thread kind is not a first letter");
      continue;
    }
    const state = typeof raw.state === "string" ? raw.state : "";
    if (!OPEN_STATES.has(state) && !CLOSED_STATES.has(state)) {
      reject("thread state is not imported");
      continue;
    }
    if (raw.sent_at === null || raw.sent_at === undefined) {
      reject("no send date");
      continue;
    }
    const sentAt = isoOf(raw.sent_at);
    if (sentAt === null) {
      reject("sent_at is not a valid time");
      continue;
    }
    if (person === undefined || person.fields === null) {
      reject("person not imported");
      continue;
    }
    const broker = catalog.get(brokerId);
    if (broker === undefined) {
      reject("broker is not in the catalog");
      continue;
    }
    if (!broker.privacy_email) {
      reject("no email address in the catalog");
      continue;
    }
    const profile: PersonProfile = { ...parsePersonProfile({ ...person.fields, id: "p0" }) };
    const household: Household = {
      id: "book",
      residence_state: residenceState,
      contact_email: null,
      members: [profile],
    };
    let basis: LegalBasis;
    if (raw.legal_basis === null || raw.legal_basis === undefined) {
      basis = basisFor(household, profile);
    } else if (typeof raw.legal_basis === "string" && BASES.includes(raw.legal_basis)) {
      basis = raw.legal_basis as LegalBasis;
    } else {
      reject("legal_basis is not valid");
      continue;
    }
    let lawState: string | null;
    if (raw.law_state === null || raw.law_state === undefined) {
      lawState = lawStateFor(household, profile);
    } else if (typeof raw.law_state === "string" && /^[A-Z]{2}$/.test(raw.law_state)) {
      lawState = raw.law_state;
    } else {
      reject("law_state is not valid");
      continue;
    }
    const dueAt = isoOf(raw.due_at) ?? dueAtFor(sentAt, lawState);
    const closedAt = CLOSED_STATES.has(state) ? (isoOf(raw.closed_at) ?? sentAt) : null;
    const letter: PlannedLetter = {
      ...base,
      status: "import",
      reason: null,
      kind: "direct",
      sent_at: sentAt,
      due_at: dueAt,
      closed_at: closedAt,
      law_state: lawState,
      legal_basis: basis,
      recipient: broker.privacy_email,
      inBook:
        person.existingId !== undefined &&
        existingLetters.has(`${person.existingId}:${brokerId}:direct`),
      sourceKey: SOURCE_KEY.test(String(raw.key)) ? String(raw.key).toLowerCase() : null,
    };
    const epoch = typeof raw.epoch === "number" ? raw.epoch : 0;
    const reminders: PlannedLetter[] = [];
    const messages = Array.isArray(raw.messages) ? (raw.messages as unknown[]) : [];
    const reminderPicks: { m: RawMessage; at: string }[] = [];
    for (const mr of messages) {
      if (!isRecord(mr)) {
        miss("thread.messages", "entry is not an object");
        continue;
      }
      for (const f of ["id", "response_days"]) {
        if (mr[f] !== null && mr[f] !== undefined) miss(`message.${f}`, "not imported");
      }
      const m = mr as unknown as RawMessage;
      const mkind = typeof m.kind === "string" ? m.kind : "";
      if (mkind !== "reminder") {
        if (mkind === "direct" || mkind === "listing" || mkind === "relisted") {
          if (
            (typeof m.epoch === "number" ? m.epoch : 0) !== epoch ||
            (m.status !== "sent" && m.status !== "uncertain")
          )
            miss(`message ${safeName(mkind)}`, "an earlier or unsent first letter is not imported");
          continue;
        }
        miss(`message ${safeName(mkind)}`, "message kind is not imported");
        continue;
      }
      if ((typeof m.epoch === "number" ? m.epoch : 0) !== epoch) {
        miss("message reminder", "belongs to an earlier epoch");
        continue;
      }
      if (m.status !== "sent" && m.status !== "uncertain") {
        miss("message reminder", "message status is not imported");
        continue;
      }
      const at = isoOf(m.done_at) ?? isoOf(m.reserved_at);
      if (at === null) {
        miss("message reminder", "no valid time");
        continue;
      }
      reminderPicks.push({ m, at });
    }
    reminderPicks.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    reminderPicks.forEach((pick, i) => {
      const r: PlannedLetter = {
        ...letter,
        kind: "reminder",
        sent_at: pick.at,
        due_at: null,
        closed_at: null,
        status: i === 0 ? "import" : "skipped",
        reason: i === 0 ? null : "another reminder to this broker in the import",
        inBook:
          person.existingId !== undefined &&
          existingLetters.has(`${person.existingId}:${brokerId}:reminder`),
      };
      reminders.push(r);
    });
    direct.push({ letter, reminders, at: Date.parse(sentAt) });
  }

  // One direct row per (person, broker): the earliest send date wins.
  const best = new Map<string, number>();
  direct.forEach((d, i) => {
    const key = `${d.letter.person}|${d.letter.broker_id}`;
    const at = best.get(key);
    if (at === undefined || d.at < direct[at].at) best.set(key, i);
  });
  const usedRefs = new Set<string>();
  direct.forEach((d, i) => {
    const key = `${d.letter.person}|${d.letter.broker_id}`;
    if (best.get(key) !== i) {
      d.letter.status = "skipped";
      d.letter.reason = "another letter to this broker in the import";
      for (const r of d.reminders) {
        r.status = "skipped";
        r.reason = "another letter to this broker in the import";
      }
    } else if (d.letter.inBook) {
      d.letter.status = "skipped";
      d.letter.reason = "already in the book";
    } else if (d.letter.sourceKey !== null) {
      // keep the source's ref unless another letter already uses it
      const ref = d.letter.sourceKey.slice(0, 10).toLowerCase();
      if (existingRefs.has(ref) || usedRefs.has(ref)) {
        miss("letter ref", "the source ref is already used in this book; a new ref was made");
        d.letter.sourceKey = null;
        for (const r of d.reminders) r.sourceKey = null;
      } else {
        usedRefs.add(ref);
      }
    }
    for (const r of d.reminders) {
      if (r.status === "import" && r.inBook) {
        r.status = "skipped";
        r.reason = "already in the book";
      }
    }
    out.push(d.letter, ...d.reminders);
  });
  flush();
  return out;
}

/** Plan an import. Reads the book, writes nothing. */
export async function planImport(repos: Repositories, parsed: ParsedExport): Promise<ImportPlan> {
  await loadActiveCatalog(repos);
  const notImported: NotImportedItem[] = [...parsed.notImported];
  if (parsed.household === null) {
    return {
      people: [],
      settings: { values: {}, imported: [], notImported: [] },
      letters: [],
      notImported,
      message: parsed.message ?? NO_HOUSEHOLD,
    };
  }
  const members = (await repos.privacyMembers.list()).filter((m) => !m.archived);
  const people = planPeople(parsed, members);
  const settings = planSettings(parsed, notImported);
  const book = await repos.privacySettings.get();
  const residence = settings.values.residence_state ?? book.residence_state ?? "";
  const existingList = await repos.privacyLetters.list();
  const existingLetters = new Set(
    existingList.map((l) => `${l.member_id}:${l.broker_id}:${l.kind}`),
  );
  const existingRefs = new Set(
    existingList.flatMap((l) => {
      const ref = refOf(l.subject);
      return ref === null ? [] : [ref];
    }),
  );
  const letters = planLetters(
    parsed,
    people,
    residence,
    existingLetters,
    notImported,
    existingRefs,
  );
  return { people, settings, letters, notImported, message: null };
}

// --- applying ------------------------------------------------------------------------------

export type ConflictChoice = "keep" | "replace" | "add";

/** The choice for each conflict, keyed by the source person's id. */
export type ImportChoices = Readonly<Record<string, ConflictChoice>>;

export interface ImportResult {
  peopleAdded: number;
  peopleReplaced: number;
  peopleKept: number;
  lettersAdded: number;
  lettersSkipped: number;
  notImported: number;
  record: PrivacyImport;
}

const CHOICES: readonly string[] = ["keep", "replace", "add"];

/** The counts and reasons of a plan and its choices; no file text, no names. */
function reportOf(
  plan: ImportPlan,
  choices: ImportChoices,
  skipped: ReadonlySet<PlannedLetter>,
): unknown {
  return {
    message: plan.message,
    people: plan.people.map((p) => ({
      index: p.index,
      action: p.action,
      choice: p.action === "conflict" ? (choices[p.source.id] ?? null) : null,
      reasons: p.reasons,
    })),
    settings: {
      imported: plan.settings.imported,
      notImported: plan.settings.notImported,
    },
    letters: plan.letters.map((l) => ({
      person: l.personIndex,
      broker_id: l.broker_id,
      kind: l.kind,
      status: l.status === "import" && skipped.has(l) ? "skipped" : l.status,
      reason: l.status === "import" && skipped.has(l) ? "already in the book" : l.reason,
    })),
    notImported: plan.notImported,
  };
}

/**
 * Write a plan in one transaction: members, settings, letters, then one `privacy_imports` row.
 * Throws `missing_choice` (a conflict with no choice) or `duplicate_replace` (two replaces of
 * one member) before any write; any other failure rolls everything back.
 */
export async function applyImport(
  repos: Repositories,
  plan: ImportPlan,
  choices: ImportChoices,
  now: Date,
): Promise<ImportResult> {
  await loadActiveCatalog(repos);
  const replaced = new Set<number>();
  for (const p of plan.people) {
    if (p.action !== "conflict") continue;
    const c = choices[p.source.id];
    if (c === undefined || !CHOICES.includes(c)) throw new Error("missing_choice");
    if (c === "replace") {
      if (p.existingId !== undefined && replaced.has(p.existingId)) {
        throw new Error("duplicate_replace");
      }
      if (p.existingId !== undefined) replaced.add(p.existingId);
    }
  }
  return repos.withTransaction(async (tx) => {
    let added = 0;
    let replacedCount = 0;
    let kept = 0;
    const memberOf = new Map<number, { id: number; existing: boolean }>();
    for (const p of plan.people) {
      if (p.action === "not_imported" || p.fields === null) continue;
      const choice = p.action === "conflict" ? choices[p.source.id] : "add";
      if (choice === "keep" && p.existingId !== undefined) {
        memberOf.set(p.index, { id: p.existingId, existing: true });
        kept += 1;
      } else if (choice === "replace" && p.existingId !== undefined) {
        await tx.privacyMembers.replace(p.existingId, p.fields);
        memberOf.set(p.index, { id: p.existingId, existing: true });
        replacedCount += 1;
      } else {
        const m = await tx.privacyMembers.create(p.fields);
        memberOf.set(p.index, { id: m.id, existing: false });
        added += 1;
      }
    }
    if (plan.settings.imported.length > 0) {
      const cur = await tx.privacySettings.get();
      const v = plan.settings.values;
      const union = (a: string[], b: string[] | undefined): string[] => [
        ...new Set([...a, ...(b ?? [])]),
      ];
      await tx.privacySettings.save({
        ...cur,
        residence_state: v.residence_state ?? cur.residence_state,
        letter_intro: v.letter_intro !== undefined ? v.letter_intro : cur.letter_intro,
        letter_closing: v.letter_closing !== undefined ? v.letter_closing : cur.letter_closing,
        disabled_brokers: union(cur.disabled_brokers, v.disabled_brokers),
        enabled_brokers: union(cur.enabled_brokers, v.enabled_brokers),
      });
    }
    let lettersAdded = 0;
    let lettersSkipped = 0;
    const skippedNow = new Set<PlannedLetter>();
    for (const l of plan.letters) {
      if (l.status === "skipped") {
        lettersSkipped += 1;
        continue;
      }
      if (l.status !== "import") continue;
      const who = memberOf.get(l.personIndex);
      const broker = activeCatalog().find((b) => b.id === l.broker_id);
      if (who === undefined || broker === undefined || l.sent_at === null) {
        lettersSkipped += 1;
        skippedNow.add(l);
        continue;
      }
      if (who.existing && l.inBook) {
        lettersSkipped += 1;
        skippedNow.add(l);
        continue;
      }
      const inserted = await tx.privacyLetters.recordImported({
        member_id: who.id,
        broker_id: l.broker_id,
        kind: l.kind,
        recipient: broker.privacy_email ?? l.recipient,
        subject: subjectFor(broker, l.sourceKey ?? directKey("book", `m${who.id}`, broker.id)),
        legal_basis: l.legal_basis,
        law_state: l.law_state,
        sent_at: l.sent_at,
        due_at: l.due_at,
        closed_at: l.closed_at,
      });
      if (inserted) lettersAdded += 1;
      else {
        lettersSkipped += 1;
        skippedNow.add(l);
      }
    }
    const notImportedCount =
      plan.notImported.length +
      plan.settings.notImported.length +
      plan.people.filter((p) => p.action === "not_imported").length +
      plan.letters.filter((l) => l.status === "not_imported").length;
    const record = await tx.privacyImports.record({
      imported_at: now.toISOString().replace(/\.\d{3}Z$/, "Z"),
      people_added: added,
      people_replaced: replacedCount,
      people_kept: kept,
      letters_added: lettersAdded,
      letters_skipped: lettersSkipped,
      not_imported: notImportedCount,
      report: reportOf(plan, choices, skippedNow),
    });
    return {
      peopleAdded: added,
      peopleReplaced: replacedCount,
      peopleKept: kept,
      lettersAdded,
      lettersSkipped,
      notImported: notImportedCount,
      record,
    };
  });
}
