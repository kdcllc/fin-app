/**
 * Removes everything the data-broker module keeps in the book (migrations 0039-0041 and 0043, module version 2) in one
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
  // Household fields have no member, so the members' delete doesn't cascade to them.
  "privacy_custom_fields",
  "privacy_members",
  "privacy_settings",
  "privacy_outlook",
] as const;

export function createPrivacyDataRepo(db: Database): PrivacyDataRepo {
  return {
    async deleteAll() {
      // A book still at module version 1 has no custom field table.
      const present = new Set(
        (
          await db.select<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
        ).map((r) => r.name),
      );
      await db.batch([
        ...TABLES.filter((t) => present.has(t)).map((t) => ({
          sql: `DELETE FROM ${t}`,
          params: [],
        })),
        { sql: "DELETE FROM book_settings WHERE key = ?", params: ["modules.data-brokers.off"] },
      ]);
    },
  };
}
