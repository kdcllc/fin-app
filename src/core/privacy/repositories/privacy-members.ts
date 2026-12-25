/**
 * Household members of the data-broker module (`privacy_members`, migration 0039). Writes are
 * validated with the ported `parsePersonProfile` rules; errors name the field and the rule,
 * never the value. The JSON columns have no CHECK, so reads parse defensively.
 */
import type { Database, SqlValue } from "../../db";
import { ValidationError } from "../../errors";
import {
  parsePersonProfile,
  type Address,
  type Consent,
  type PersonProfile,
} from "../data-broker-types";

export interface PrivacyMember {
  id: number;
  full_name: string;
  other_names: string[];
  birth_year: number | null;
  addresses: Address[];
  phones: string[];
  emails: string[];
  relatives: string[];
  consent: Consent;
  created_at: string;
  archived: boolean;
}

export interface PrivacyMemberInput {
  full_name: string;
  other_names?: string[];
  birth_year?: number | null;
  addresses?: Address[];
  phones?: string[];
  emails?: string[];
  relatives?: string[];
  consent: Consent;
}

export interface PrivacyMembersRepo {
  /** Members ordered by id; archived ones only with `includeArchived`. */
  list(includeArchived?: boolean): Promise<PrivacyMember[]>;
  get(id: number): Promise<PrivacyMember | null>;
  create(input: PrivacyMemberInput): Promise<PrivacyMember>;
  /** Replace every field of a member; throws when there is no such member. */
  update(id: number, input: PrivacyMemberInput): Promise<PrivacyMember>;
  /**
   * Overwrite every field of an existing member with another person's (an import's "replace");
   * the id, creation time and archive flag stay. Throws when there is no such member.
   */
  replace(id: number, fields: PrivacyMemberInput): Promise<PrivacyMember>;
  archive(id: number): Promise<void>;
}

interface Row {
  id: number;
  full_name: string;
  other_names: string;
  birth_year: number | null;
  addresses: string;
  phones: string;
  emails: string;
  relatives: string;
  consent: Consent;
  created_at: string;
  archived: number;
}

const COLUMNS =
  "id, full_name, other_names, birth_year, addresses, phones, emails, relatives, consent, created_at, archived";

function parseList<T>(text: string): T[] {
  try {
    const v: unknown = JSON.parse(text);
    return Array.isArray(v) ? (v as T[]) : [];
  } catch {
    return [];
  }
}

function toMember(r: Row): PrivacyMember {
  return {
    id: r.id,
    full_name: r.full_name,
    other_names: parseList<string>(r.other_names),
    birth_year: r.birth_year,
    addresses: parseList<Address>(r.addresses),
    phones: parseList<string>(r.phones),
    emails: parseList<string>(r.emails),
    relatives: parseList<string>(r.relatives),
    consent: r.consent,
    created_at: r.created_at,
    archived: r.archived === 1,
  };
}

/** Validate with the ported rules; the throw names the field and rule only. */
function validate(input: PrivacyMemberInput): PersonProfile {
  let person: PersonProfile;
  try {
    person = parsePersonProfile({ ...input, id: "m0" }, "member");
  } catch (e) {
    throw new ValidationError(e instanceof Error ? e.message : "member: not valid");
  }
  if (input.consent === undefined) throw new ValidationError("member.consent: is required");
  if (person.full_name.trim() === "") {
    throw new ValidationError("member.full_name: must not be empty");
  }
  return person;
}

function params(p: PersonProfile): SqlValue[] {
  return [
    p.full_name,
    JSON.stringify(p.other_names),
    p.birth_year,
    JSON.stringify(p.addresses),
    JSON.stringify(p.phones),
    JSON.stringify(p.emails),
    JSON.stringify(p.relatives),
    p.consent,
  ];
}

export function createPrivacyMembersRepo(db: Database): PrivacyMembersRepo {
  async function get(id: number): Promise<PrivacyMember | null> {
    const rows = await db.select<Row>(`SELECT ${COLUMNS} FROM privacy_members WHERE id = ?`, [id]);
    return rows[0] ? toMember(rows[0]) : null;
  }

  async function overwrite(id: number, input: PrivacyMemberInput): Promise<PrivacyMember> {
    const p = validate(input);
    const res = await db.execute(
      `UPDATE privacy_members
          SET full_name = ?, other_names = ?, birth_year = ?, addresses = ?, phones = ?,
              emails = ?, relatives = ?, consent = ?
        WHERE id = ?`,
      [...params(p), id],
    );
    if (res.rowsAffected === 0) throw new ValidationError("member: no member with that id");
    const updated = await get(id);
    if (!updated) throw new Error("privacy member was not saved");
    return updated;
  }

  return {
    async list(includeArchived = false) {
      const rows = await db.select<Row>(
        `SELECT ${COLUMNS} FROM privacy_members ${includeArchived ? "" : "WHERE archived = 0"} ORDER BY id`,
      );
      return rows.map(toMember);
    },

    get,

    async create(input) {
      const p = validate(input);
      const res = await db.execute(
        `INSERT INTO privacy_members
           (full_name, other_names, birth_year, addresses, phones, emails, relatives, consent)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        params(p),
      );
      const created = await get(Number(res.lastInsertId));
      if (!created) throw new Error("privacy member was not saved");
      return created;
    },

    update: overwrite,

    replace: overwrite,

    async archive(id) {
      await db.execute("UPDATE privacy_members SET archived = 1 WHERE id = ?", [id]);
    },
  };
}
