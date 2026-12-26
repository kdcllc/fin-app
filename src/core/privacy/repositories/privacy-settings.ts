/**
 * Per-book settings of the data-broker module (`privacy_settings`, migration 0039): one row at
 * most; a missing row means the defaults. Errors name the field and rule, never the value.
 */
import type { Database } from "../../db";
import { ValidationError } from "../../errors";
import { isIsoTimestamp } from "../iso-time";
import { checkWording } from "../data-broker-letters";
import { checkTemplate } from "../letter-template";
import { isSlug } from "../data-broker-types";

export interface PrivacySettings {
  residence_state: string | null;
  letter_intro: string | null;
  letter_closing: string | null;
  /** Owner's subject template; null = the default subject. */
  letter_subject_template: string | null;
  /** Owner's body template; null = the default body. */
  letter_body_template: string | null;
  disabled_brokers: string[];
  enabled_brokers: string[];
  include_default_off: boolean;
  daily_cap: number;
}

/** What `save` takes: the templates may be left out, which keeps the stored ones. */
export type PrivacySettingsInput = Omit<
  PrivacySettings,
  "letter_subject_template" | "letter_body_template"
> &
  Partial<Pick<PrivacySettings, "letter_subject_template" | "letter_body_template">>;

export const DEFAULT_DAILY_CAP = 10;
export const MIN_DAILY_CAP = 1;
export const MAX_DAILY_CAP = 50;

export const DEFAULT_PRIVACY_SETTINGS: Readonly<PrivacySettings> = {
  residence_state: null,
  letter_intro: null,
  letter_closing: null,
  letter_subject_template: null,
  letter_body_template: null,
  disabled_brokers: [],
  enabled_brokers: [],
  include_default_off: true,
  daily_cap: DEFAULT_DAILY_CAP,
};

export interface PrivacySettingsRepo {
  /** The saved settings, or the defaults when no row exists. */
  get(): Promise<PrivacySettings>;
  /**
   * Validate and save every setting; intro and closing are normalised by `checkWording`, the
   * templates checked by `checkTemplate` against the book's custom field keys. A template on a
   * book whose data-broker schema is still at version 1 is refused.
   */
  save(input: PrivacySettingsInput): Promise<PrivacySettings>;
  /** When replies were last checked (newest mail time seen, ISO UTC); null = never. */
  repliesCheckedAt(): Promise<string | null>;
  setRepliesCheckedAt(at: string): Promise<void>;
  /** The sightings switch and when its notice was accepted; `save` never changes them. */
  sightings(): Promise<{ enabled: boolean; notice_at: string | null }>;
  /**
   * Turn sightings on or off. Turning on needs the time the notice was accepted; turning off
   * keeps the earlier notice time unless a new one is given.
   */
  setSightings(enabled: boolean, noticeAt: string | null): Promise<void>;
}

interface Row {
  residence_state: string | null;
  letter_intro: string | null;
  letter_closing: string | null;
  letter_subject_template?: string | null;
  letter_body_template?: string | null;
  disabled_brokers: string;
  enabled_brokers: string;
  include_default_off: number;
  daily_cap: number;
}

function idList(text: string): string[] {
  try {
    const v: unknown = JSON.parse(text);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function checkIds(field: string, ids: unknown): string[] {
  if (!Array.isArray(ids)) throw new ValidationError(`${field}: must be a list`);
  const out: string[] = [];
  for (const id of ids) {
    if (typeof id !== "string" || !isSlug(id)) {
      throw new ValidationError(`${field}: every entry must be a lowercase broker id`);
    }
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

const isMissingSchema = (e: unknown): boolean =>
  /no such (column|table)/i.test(e instanceof Error ? e.message : String(e));

export function createPrivacySettingsRepo(db: Database): PrivacySettingsRepo {
  // A book whose data-brokers schema is at version 1 has no template columns or custom field
  // table; reads then give the defaults. A positive answer is kept, a negative one is asked again
  // (the module may be upgraded while the app runs).
  let v2 = false;
  async function hasTemplateColumns(): Promise<boolean> {
    if (v2) return true;
    try {
      await db.select("SELECT letter_subject_template FROM privacy_settings LIMIT 0");
      v2 = true;
    } catch (e) {
      if (!isMissingSchema(e)) throw e;
    }
    return v2;
  }

  async function customKeys(): Promise<string[]> {
    try {
      const rows = await db.select<{ key: string }>(
        "SELECT DISTINCT key FROM privacy_custom_fields",
      );
      return rows.map((r) => r.key);
    } catch (e) {
      if (isMissingSchema(e)) return [];
      throw e;
    }
  }

  async function get(): Promise<PrivacySettings> {
    const templates = (await hasTemplateColumns())
      ? "letter_subject_template, letter_body_template,"
      : "";
    const rows = await db.select<Row>(
      `SELECT residence_state, letter_intro, letter_closing, ${templates} disabled_brokers,
              enabled_brokers, include_default_off, daily_cap
         FROM privacy_settings WHERE id = 1`,
    );
    const r = rows[0];
    if (!r) return { ...DEFAULT_PRIVACY_SETTINGS, disabled_brokers: [], enabled_brokers: [] };
    return {
      residence_state: r.residence_state,
      letter_intro: r.letter_intro,
      letter_closing: r.letter_closing,
      letter_subject_template: r.letter_subject_template ?? null,
      letter_body_template: r.letter_body_template ?? null,
      disabled_brokers: idList(r.disabled_brokers),
      enabled_brokers: idList(r.enabled_brokers),
      include_default_off: r.include_default_off === 1,
      daily_cap: r.daily_cap,
    };
  }

  return {
    get,

    async repliesCheckedAt() {
      const rows = await db.select<{ at: string | null }>(
        "SELECT replies_checked_at AS at FROM privacy_settings WHERE id = 1",
      );
      return rows[0]?.at ?? null;
    },

    async setRepliesCheckedAt(at) {
      await db.execute(
        `INSERT INTO privacy_settings (id, replies_checked_at) VALUES (1, ?)
         ON CONFLICT(id) DO UPDATE SET replies_checked_at = excluded.replies_checked_at`,
        [at],
      );
    },

    async sightings() {
      const rows = await db.select<{ enabled: number; notice_at: string | null }>(
        "SELECT sightings_enabled AS enabled, sightings_notice_at AS notice_at FROM privacy_settings WHERE id = 1",
      );
      const r = rows[0];
      return { enabled: r?.enabled === 1, notice_at: r?.notice_at ?? null };
    },

    async setSightings(enabled, noticeAt) {
      if (noticeAt !== null && (typeof noticeAt !== "string" || noticeAt.trim() === "")) {
        throw new ValidationError("noticeAt: must be a time or empty");
      }
      if (noticeAt !== null && !isIsoTimestamp(noticeAt)) {
        throw new ValidationError("noticeAt: must be an ISO timestamp");
      }
      if (enabled && noticeAt === null) {
        throw new ValidationError("noticeAt: sightings need the time the notice was accepted");
      }
      await db.execute(
        `INSERT INTO privacy_settings (id, sightings_enabled, sightings_notice_at) VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           sightings_enabled = excluded.sightings_enabled,
           sightings_notice_at = COALESCE(excluded.sightings_notice_at, privacy_settings.sightings_notice_at)`,
        [enabled ? 1 : 0, noticeAt],
      );
    },

    async save(input) {
      const state = input.residence_state;
      if (state !== null && !/^[A-Z]{2}$/.test(state)) {
        throw new ValidationError("residence_state: must be two capital letters or empty");
      }
      const cap = input.daily_cap;
      if (!Number.isInteger(cap) || cap < MIN_DAILY_CAP || cap > MAX_DAILY_CAP) {
        throw new ValidationError(
          `daily_cap: must be a whole number from ${MIN_DAILY_CAP} to ${MAX_DAILY_CAP}`,
        );
      }
      const { wording, errors } = checkWording(input.letter_intro, input.letter_closing);
      const current = await get();
      const wantSubject =
        input.letter_subject_template === undefined
          ? current.letter_subject_template
          : input.letter_subject_template;
      const wantBody =
        input.letter_body_template === undefined
          ? current.letter_body_template
          : input.letter_body_template;
      const keys = await customKeys();
      // A template left as it is isn't checked again: one that a deleted custom field has made
      // invalid must not block saving the other settings (letters then use the default).
      const subject =
        wantSubject === current.letter_subject_template
          ? { clean: wantSubject, errors: [] as string[] }
          : checkTemplate("letter_subject_template", wantSubject, keys);
      const body =
        wantBody === current.letter_body_template
          ? { clean: wantBody, errors: [] as string[] }
          : checkTemplate("letter_body_template", wantBody, keys);
      errors.push(...subject.errors, ...body.errors);
      if (errors.length > 0) throw new ValidationError(errors.join("; "));
      const disabled = checkIds("disabled_brokers", input.disabled_brokers);
      const enabled = checkIds("enabled_brokers", input.enabled_brokers);
      const withTemplates = await hasTemplateColumns();
      if (!withTemplates && (subject.clean !== null || body.clean !== null)) {
        throw new ValidationError(
          "letter templates: this book's data-broker module needs its update first (reopen the book)",
        );
      }
      const cols = withTemplates ? ", letter_subject_template, letter_body_template" : "";
      const marks = withTemplates ? ", ?, ?" : "";
      const sets = withTemplates
        ? `,
           letter_subject_template = excluded.letter_subject_template,
           letter_body_template = excluded.letter_body_template`
        : "";
      await db.execute(
        `INSERT INTO privacy_settings
           (id, residence_state, letter_intro, letter_closing, disabled_brokers, enabled_brokers,
            include_default_off, daily_cap${cols})
         VALUES (1, ?, ?, ?, ?, ?, ?, ?${marks})
         ON CONFLICT(id) DO UPDATE SET
           residence_state = excluded.residence_state,
           letter_intro = excluded.letter_intro,
           letter_closing = excluded.letter_closing,
           disabled_brokers = excluded.disabled_brokers,
           enabled_brokers = excluded.enabled_brokers,
           include_default_off = excluded.include_default_off,
           daily_cap = excluded.daily_cap${sets}`,
        [
          state,
          wording.intro,
          wording.closing,
          JSON.stringify(disabled),
          JSON.stringify(enabled),
          input.include_default_off ? 1 : 0,
          cap,
          ...(withTemplates ? [subject.clean, body.clean] : []),
        ],
      );
      return get();
    },
  };
}
