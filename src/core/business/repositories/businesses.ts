/**
 * Businesses, customers, deposit accounts and custom fields repository. All SQL for those
 * tables lives here. The interface is declared by task 01 and extended by task 02.
 */
import type { BatchStatement, Database, SqlValue } from "../../db";
import type {
  Business,
  CustomField,
  CustomFieldOwner,
  Customer,
  NewCustomField,
} from "../business-types";

/** Column -> value map; only whitelisted columns are written. */
export type FieldMap = Record<string, SqlValue | boolean | undefined>;

const BUSINESS_COLUMNS = [
  "name",
  "legal_name",
  "address",
  "email",
  "phone",
  "website",
  "tax_id",
  "slogan",
  "logo_png_base64",
  "payment_terms_days",
  "payment_instructions",
  "remit_to",
  "default_notes",
  "thank_you_message",
  "number_pattern",
  "seq_reset_yearly",
  "credit_number_pattern",
  "default_tax_rate_bp",
  "currency",
  "estimate_number_pattern",
  "estimate_valid_days",
  "invoice_email_subject",
  "invoice_email_body",
  "reminder_email_subject",
  "reminder_email_body",
  "estimate_email_subject",
  "estimate_email_body",
  "late_fee_kind",
  "late_fee_value",
  "late_fee_after_days",
  "seq_scope",
  "legal_structure",
  "tax_treatment",
] as const;

const CUSTOMER_COLUMNS = [
  "business_id",
  "name",
  "company",
  "billing_emails",
  "address",
  "phone",
  "external_id",
  "default_rate_cents",
  "payment_terms_days",
  "line_prefix",
  "payer_match",
  "notes",
  "late_fee_override",
  "late_fee_kind",
  "late_fee_value",
  "late_fee_after_days",
  "next_seq",
] as const;

type BusinessRow = Omit<Business, "seq_reset_yearly" | "is_default" | "archived"> & {
  seq_reset_yearly: number;
  is_default: number;
  archived: number;
};
type CustomerRow = Omit<Customer, "archived" | "late_fee_override"> & {
  archived: number;
  late_fee_override: number;
};
type CustomFieldRow = Omit<CustomField, "print_on_invoice"> & { print_on_invoice: number };

function toBusiness(row: BusinessRow): Business {
  return {
    ...row,
    seq_reset_yearly: row.seq_reset_yearly === 1,
    is_default: row.is_default === 1,
    archived: row.archived === 1,
  };
}

function toCustomer(row: CustomerRow): Customer {
  return { ...row, archived: row.archived === 1, late_fee_override: row.late_fee_override === 1 };
}

function toCustomField(row: CustomFieldRow): CustomField {
  return { ...row, print_on_invoice: row.print_on_invoice === 1 };
}

function sqlValue(value: SqlValue | boolean): SqlValue {
  if (typeof value === "boolean") return value ? 1 : 0;
  return value;
}

/** Whitelisted, defined entries of `fields` as parallel column/value lists. */
function pick(
  columns: readonly string[],
  fields: FieldMap,
): { cols: string[]; values: SqlValue[] } {
  const cols: string[] = [];
  const values: SqlValue[] = [];
  for (const col of columns) {
    const value = fields[col];
    if (value === undefined) continue;
    cols.push(col);
    values.push(sqlValue(value));
  }
  return { cols, values };
}

function ownerColumn(owner: CustomFieldOwner): { column: string; id: number } {
  if ("business_id" in owner) return { column: "business_id", id: owner.business_id };
  if ("customer_id" in owner) return { column: "customer_id", id: owner.customer_id };
  return { column: "invoice_id", id: owner.invoice_id };
}

export interface BusinessesRepo {
  /** COUNT of non-archived businesses. */
  countActive(): Promise<number>;
  /** Archived last, then by name. */
  listBusinesses(includeArchived: boolean): Promise<Business[]>;
  getBusiness(id: number): Promise<Business | null>;
  getDefaultBusiness(): Promise<Business | null>;
  insertBusiness(fields: FieldMap, makeDefault: boolean): Promise<number>;
  updateBusiness(id: number, fields: FieldMap): Promise<void>;
  clearDefault(): Promise<void>;
  markDefault(id: number): Promise<void>;
  /** COUNT of non-archived businesses other than `id`. */
  countActiveExcluding(id: number): Promise<number>;
  setBusinessArchived(id: number, archived: boolean): Promise<void>;
  /** Overwrites the sequence counter and year for the invoice or credit-note series. */
  setNextSeq(id: number, kind: "invoice" | "credit_note", seq: number, year: number): Promise<void>;
  listDepositAccountIds(businessId: number): Promise<number[]>;
  /** One batch (atomic): delete the set, insert the new one. */
  replaceDepositAccounts(businessId: number, accountIds: number[]): Promise<void>;
  accountInfo(ids: number[]): Promise<{ id: number; type: string; placeholder: boolean }[]>;
  listCustomers(businessId: number, includeArchived: boolean): Promise<Customer[]>;
  getCustomer(id: number): Promise<Customer | null>;
  /** Case-insensitive name lookup within one business. */
  findCustomerByName(
    businessId: number,
    name: string,
    excludeId?: number,
  ): Promise<Customer | null>;
  insertCustomer(fields: FieldMap): Promise<number>;
  updateCustomer(id: number, fields: FieldMap): Promise<void>;
  setCustomerArchived(id: number, archived: boolean): Promise<void>;
  /** Overwrites the per-customer invoice counter and its year (customer-scope numbering). */
  setCustomerNextSeq(customerId: number, seq: number, year: number | null): Promise<void>;
  listCustomFields(owner: CustomFieldOwner): Promise<CustomField[]>;
  /** One batch (atomic): delete the owner's set, insert the new one. */
  replaceCustomFields(owner: CustomFieldOwner, fields: NewCustomField[]): Promise<void>;
}

export function createBusinessesRepo(db: Database): BusinessesRepo {
  return {
    async countActive() {
      const rows = await db.select<{ n: number }>(
        "SELECT COUNT(*) AS n FROM businesses WHERE archived = 0",
      );
      return rows[0]?.n ?? 0;
    },

    async listBusinesses(includeArchived) {
      const rows = await db.select<BusinessRow>(
        `SELECT * FROM businesses ${includeArchived ? "" : "WHERE archived = 0"}
         ORDER BY archived, name COLLATE NOCASE, id`,
      );
      return rows.map(toBusiness);
    },

    async getBusiness(id) {
      const rows = await db.select<BusinessRow>("SELECT * FROM businesses WHERE id = ?", [id]);
      return rows[0] ? toBusiness(rows[0]) : null;
    },

    async getDefaultBusiness() {
      const rows = await db.select<BusinessRow>(
        "SELECT * FROM businesses WHERE is_default = 1 AND archived = 0",
      );
      return rows[0] ? toBusiness(rows[0]) : null;
    },

    async insertBusiness(fields, makeDefault) {
      const { cols, values } = pick(BUSINESS_COLUMNS, fields);
      cols.push("is_default");
      values.push(makeDefault ? 1 : 0);
      const result = await db.execute(
        `INSERT INTO businesses (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
        values,
      );
      return result.lastInsertId;
    },

    async updateBusiness(id, fields) {
      const { cols, values } = pick(BUSINESS_COLUMNS, fields);
      const sets = [...cols.map((col) => `${col} = ?`), "updated_at = datetime('now')"];
      await db.execute(`UPDATE businesses SET ${sets.join(", ")} WHERE id = ?`, [...values, id]);
    },

    async clearDefault() {
      await db.execute("UPDATE businesses SET is_default = 0 WHERE is_default = 1");
    },

    async markDefault(id) {
      await db.execute(
        "UPDATE businesses SET is_default = 1, updated_at = datetime('now') WHERE id = ?",
        [id],
      );
    },

    async countActiveExcluding(id) {
      const rows = await db.select<{ n: number }>(
        "SELECT COUNT(*) AS n FROM businesses WHERE archived = 0 AND id != ?",
        [id],
      );
      return rows[0]?.n ?? 0;
    },

    async setBusinessArchived(id, archived) {
      await db.execute(
        "UPDATE businesses SET archived = ?, updated_at = datetime('now') WHERE id = ?",
        [archived ? 1 : 0, id],
      );
    },

    async setNextSeq(id, kind, seq, year) {
      const sql =
        kind === "credit_note"
          ? "UPDATE businesses SET credit_next_seq = ?, credit_seq_year = ?, updated_at = datetime('now') WHERE id = ?"
          : "UPDATE businesses SET next_seq = ?, seq_year = ?, updated_at = datetime('now') WHERE id = ?";
      await db.execute(sql, [seq, year, id]);
    },

    async listDepositAccountIds(businessId) {
      const rows = await db.select<{ account_id: number }>(
        "SELECT account_id FROM business_deposit_accounts WHERE business_id = ? ORDER BY account_id",
        [businessId],
      );
      return rows.map((row) => row.account_id);
    },

    async replaceDepositAccounts(businessId, accountIds) {
      const statements: BatchStatement[] = [
        {
          sql: "DELETE FROM business_deposit_accounts WHERE business_id = ?",
          params: [businessId],
        },
        ...accountIds.map((accountId) => ({
          sql: "INSERT INTO business_deposit_accounts (business_id, account_id) VALUES (?, ?)",
          params: [businessId, accountId],
        })),
      ];
      await db.batch(statements);
    },

    async accountInfo(ids) {
      if (ids.length === 0) return [];
      const rows = await db.select<{ id: number; type: string; placeholder: number }>(
        `SELECT id, type, placeholder FROM accounts WHERE id IN (${ids.map(() => "?").join(", ")})`,
        ids,
      );
      return rows.map((row) => ({
        id: row.id,
        type: row.type,
        placeholder: row.placeholder === 1,
      }));
    },

    async listCustomers(businessId, includeArchived) {
      const rows = await db.select<CustomerRow>(
        `SELECT * FROM customers WHERE business_id = ? ${includeArchived ? "" : "AND archived = 0"}
         ORDER BY name COLLATE NOCASE, id`,
        [businessId],
      );
      return rows.map(toCustomer);
    },

    async getCustomer(id) {
      const rows = await db.select<CustomerRow>("SELECT * FROM customers WHERE id = ?", [id]);
      return rows[0] ? toCustomer(rows[0]) : null;
    },

    async findCustomerByName(businessId, name, excludeId) {
      const rows = await db.select<CustomerRow>(
        "SELECT * FROM customers WHERE business_id = ? AND lower(name) = lower(?) AND id != ?",
        [businessId, name, excludeId ?? -1],
      );
      return rows[0] ? toCustomer(rows[0]) : null;
    },

    async insertCustomer(fields) {
      const { cols, values } = pick(CUSTOMER_COLUMNS, fields);
      const result = await db.execute(
        `INSERT INTO customers (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
        values,
      );
      return result.lastInsertId;
    },

    async updateCustomer(id, fields) {
      const { cols, values } = pick(CUSTOMER_COLUMNS, { ...fields, business_id: undefined });
      const sets = [...cols.map((col) => `${col} = ?`), "updated_at = datetime('now')"];
      await db.execute(`UPDATE customers SET ${sets.join(", ")} WHERE id = ?`, [...values, id]);
    },

    async setCustomerNextSeq(customerId, seq, year) {
      await db.execute(
        "UPDATE customers SET next_seq = ?, seq_year = ?, updated_at = datetime('now') WHERE id = ?",
        [seq, year, customerId],
      );
    },

    async setCustomerArchived(id, archived) {
      await db.execute(
        "UPDATE customers SET archived = ?, updated_at = datetime('now') WHERE id = ?",
        [archived ? 1 : 0, id],
      );
    },

    async listCustomFields(owner) {
      const { column, id } = ownerColumn(owner);
      const rows = await db.select<CustomFieldRow>(
        `SELECT * FROM custom_fields WHERE ${column} = ? ORDER BY sort_order, id`,
        [id],
      );
      return rows.map(toCustomField);
    },

    async replaceCustomFields(owner, fields) {
      const { column, id } = ownerColumn(owner);
      const statements: BatchStatement[] = [
        { sql: `DELETE FROM custom_fields WHERE ${column} = ?`, params: [id] },
        ...fields.map((field, index) => ({
          sql: `INSERT INTO custom_fields (${column}, label, value, sort_order, print_on_invoice)
                VALUES (?, ?, ?, ?, ?)`,
          params: [
            id,
            field.label.trim(),
            field.value,
            field.sort_order ?? index,
            field.print_on_invoice === false ? 0 : 1,
          ] as SqlValue[],
        })),
      ];
      await db.batch(statements);
    },
  };
}
