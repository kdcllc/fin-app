/**
 * Custom fields of the data-broker module (`privacy_custom_fields`, module version 2): named
 * values an owner's letter templates can use as `{key}`. A field with no member is household-wide;
 * one with a member belongs to that person and overrides the household field of the same key in
 * that person's letters. A member's fields go with the member. Errors name the field and the rule,
 * never the value.
 *
 * On a book whose data-brokers schema is still at version 1 the table is missing: reads give an
 * empty list and writes are refused with a clear message.
 */
import type { Database } from "../../db";
import { ValidationError } from "../../errors";
import {
  checkCustomKey,
  checkCustomLabel,
  checkCustomValue,
  MAX_CUSTOM_FIELDS_PER_SCOPE,
} from "../letter-template";

export interface PrivacyCustomField {
  id: number;
  /** null = household-wide. */
  member_id: number | null;
  key: string;
  label: string;
  value: string;
  sort_order: number;
}

export interface PrivacyCustomFieldInput {
  member_id: number | null;
  key: string;
  label: string;
  value: string;
}

export interface PrivacyCustomFieldsRepo {
  /** Every field: household-wide first, then by member; each scope in its own order. */
  list(): Promise<PrivacyCustomField[]>;
  /** Add the field, or update the label and value of the one with this scope and key. */
  upsert(input: PrivacyCustomFieldInput): Promise<PrivacyCustomField>;
  remove(id: number): Promise<void>;
  /** Put the fields of one scope (null = household) in the order of `ids`. */
  reorder(memberId: number | null, ids: number[]): Promise<void>;
}

const MISSING =
  "custom fields: this book's data-broker module needs its update first (reopen the book)";

const COLUMNS = "id, member_id, key, label, value, sort_order";

const isMissingTable = (e: unknown): boolean =>
  /no such table/i.test(e instanceof Error ? e.message : String(e));

export function createPrivacyCustomFieldsRepo(db: Database): PrivacyCustomFieldsRepo {
  async function list(): Promise<PrivacyCustomField[]> {
    try {
      return await db.select<PrivacyCustomField>(
        `SELECT ${COLUMNS} FROM privacy_custom_fields
          ORDER BY member_id IS NOT NULL, member_id, sort_order, id`,
      );
    } catch (e) {
      if (isMissingTable(e)) return [];
      throw e;
    }
  }

  async function write<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (e) {
      if (isMissingTable(e)) throw new ValidationError(MISSING);
      throw e;
    }
  }

  return {
    list,

    upsert(input) {
      return write(async () => {
        const errors = [
          ...checkCustomKey(input.key),
          ...checkCustomLabel(input.label).errors,
          ...checkCustomValue(input.value).errors,
        ];
        if (errors.length > 0) throw new ValidationError(errors.join("; "));
        const label = checkCustomLabel(input.label).clean;
        const value = checkCustomValue(input.value).clean;
        const memberId = input.member_id;
        if (memberId !== null) {
          const m = await db.select("SELECT 1 FROM privacy_members WHERE id = ?", [memberId]);
          if (m.length === 0) throw new ValidationError("member: no member with that id");
        }
        const scope = memberId === null ? "member_id IS NULL" : "member_id = ?";
        const scopeParams = memberId === null ? [] : [memberId];
        const same = await db.select<PrivacyCustomField>(
          `SELECT ${COLUMNS} FROM privacy_custom_fields WHERE ${scope} AND key = ?`,
          [...scopeParams, input.key],
        );
        let id: number;
        if (same[0]) {
          id = same[0].id;
          await db.execute("UPDATE privacy_custom_fields SET label = ?, value = ? WHERE id = ?", [
            label,
            value,
            id,
          ]);
        } else {
          const stats = await db.select<{ n: number; top: number | null }>(
            `SELECT COUNT(*) AS n, MAX(sort_order) AS top FROM privacy_custom_fields WHERE ${scope}`,
            scopeParams,
          );
          if ((stats[0]?.n ?? 0) >= MAX_CUSTOM_FIELDS_PER_SCOPE) {
            throw new ValidationError(
              `custom fields: at most ${MAX_CUSTOM_FIELDS_PER_SCOPE} in one place`,
            );
          }
          const res = await db.execute(
            `INSERT INTO privacy_custom_fields (member_id, key, label, value, sort_order)
             VALUES (?, ?, ?, ?, ?)`,
            [memberId, input.key, label, value, (stats[0]?.top ?? -1) + 1],
          );
          id = Number(res.lastInsertId);
        }
        const rows = await db.select<PrivacyCustomField>(
          `SELECT ${COLUMNS} FROM privacy_custom_fields WHERE id = ?`,
          [id],
        );
        if (!rows[0]) throw new Error("custom field was not saved");
        return rows[0];
      });
    },

    async remove(id) {
      await write(() => db.execute("DELETE FROM privacy_custom_fields WHERE id = ?", [id]));
    },

    reorder(memberId, ids) {
      return write(async () => {
        const scope = memberId === null ? "member_id IS NULL" : "member_id = ?";
        const scopeParams = memberId === null ? [] : [memberId];
        const have = await db.select<{ id: number }>(
          `SELECT id FROM privacy_custom_fields WHERE ${scope}`,
          scopeParams,
        );
        const same =
          ids.length === have.length &&
          new Set(ids).size === ids.length &&
          have.every((r) => ids.includes(r.id));
        if (!same) throw new ValidationError("custom fields: the order must list each field once");
        await db.batch(
          ids.map((id, i) => ({
            sql: "UPDATE privacy_custom_fields SET sort_order = ? WHERE id = ?",
            params: [i, id],
          })),
        );
      });
    },
  };
}
