/**
 * Per-book settings of the data-broker module (`privacy_settings`, migration 0039): one row at
 * most; a missing row means the defaults. Errors name the field and rule, never the value.
 */
import type { Database } from "../../db";
import { ValidationError } from "../../errors";
import { checkWording } from "../data-broker-letters";
import { isSlug } from "../data-broker-types";

export interface PrivacySettings {
  residence_state: string | null;
  letter_intro: string | null;
  letter_closing: string | null;
  disabled_brokers: string[];
  enabled_brokers: string[];
  include_default_off: boolean;
  daily_cap: number;
}

export const DEFAULT_DAILY_CAP = 10;
export const MIN_DAILY_CAP = 1;
export const MAX_DAILY_CAP = 50;

export const DEFAULT_PRIVACY_SETTINGS: Readonly<PrivacySettings> = {
  residence_state: null,
  letter_intro: null,
  letter_closing: null,
  disabled_brokers: [],
  enabled_brokers: [],
  include_default_off: true,
  daily_cap: DEFAULT_DAILY_CAP,
};

export interface PrivacySettingsRepo {
  /** The saved settings, or the defaults when no row exists. */
  get(): Promise<PrivacySettings>;
  /** Validate and save every setting; intro and closing are normalised by `checkWording`. */
  save(input: PrivacySettings): Promise<PrivacySettings>;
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

export function createPrivacySettingsRepo(db: Database): PrivacySettingsRepo {
  async function get(): Promise<PrivacySettings> {
    const rows = await db.select<Row>(
      `SELECT residence_state, letter_intro, letter_closing, disabled_brokers, enabled_brokers,
              include_default_off, daily_cap
         FROM privacy_settings WHERE id = 1`,
    );
    const r = rows[0];
    if (!r) return { ...DEFAULT_PRIVACY_SETTINGS, disabled_brokers: [], enabled_brokers: [] };
    return {
      residence_state: r.residence_state,
      letter_intro: r.letter_intro,
      letter_closing: r.letter_closing,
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
      if (
        noticeAt !== null &&
        (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(noticeAt) ||
          Number.isNaN(Date.parse(noticeAt)))
      ) {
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
      if (errors.length > 0) throw new ValidationError(errors.join("; "));
      const disabled = checkIds("disabled_brokers", input.disabled_brokers);
      const enabled = checkIds("enabled_brokers", input.enabled_brokers);
      await db.execute(
        `INSERT INTO privacy_settings
           (id, residence_state, letter_intro, letter_closing, disabled_brokers, enabled_brokers,
            include_default_off, daily_cap)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           residence_state = excluded.residence_state,
           letter_intro = excluded.letter_intro,
           letter_closing = excluded.letter_closing,
           disabled_brokers = excluded.disabled_brokers,
           enabled_brokers = excluded.enabled_brokers,
           include_default_off = excluded.include_default_off,
           daily_cap = excluded.daily_cap`,
        [
          state,
          wording.intro,
          wording.closing,
          JSON.stringify(disabled),
          JSON.stringify(enabled),
          input.include_default_off ? 1 : 0,
          cap,
        ],
      );
      return get();
    },
  };
}
