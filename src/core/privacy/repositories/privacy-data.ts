/**
 * Removes everything the data-broker module keeps in the book (migrations 0039-0041 and 0043) in one
 * batch, and its off switch. Touches no other table. Secrets outside the book (Tavily key,
 * Outlook sign-in) are cleared by the caller.
 */
import type { Database } from "../../db";

export interface PrivacyDataRepo {
  /** Delete every data-broker row in ONE transaction; all or nothing. */
  deleteAll(): Promise<void>;
}

/** Child tables first, so no foreign key blocks a later delete. */
const TABLES = [
  "privacy_replies",
  "privacy_sighting_dismissals",
  "privacy_sightings",
  "privacy_searches",
  "privacy_imports",
  "privacy_letters",
  "privacy_members",
  "privacy_settings",
  "privacy_outlook",
] as const;

export function createPrivacyDataRepo(db: Database): PrivacyDataRepo {
  return {
    async deleteAll() {
      await db.batch([
        ...TABLES.map((t) => ({ sql: `DELETE FROM ${t}`, params: [] })),
        { sql: "DELETE FROM book_settings WHERE key = ?", params: ["modules.data-brokers.off"] },
      ]);
    },
  };
}
