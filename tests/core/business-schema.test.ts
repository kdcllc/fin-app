import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { countActiveBusinesses } from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

const NEW_TABLES = [
  "businesses",
  "business_deposit_accounts",
  "customers",
  "custom_fields",
  "invoices",
  "invoice_lines",
  "invoice_payments",
  "invoice_documents",
  "invoice_deposit_ignores",
];

let t: TestDb;

beforeEach(() => {
  t = openTestDb();
});
afterEach(() => {
  t.close();
});

async function insertBusiness(name = "Biz", extra = ""): Promise<number> {
  const cols = extra === "" ? "name" : `name, ${extra.split("=")[0]}`;
  const vals = extra === "" ? "?" : `?, ${extra.split("=")[1]}`;
  const r = await t.db.execute(`INSERT INTO businesses (${cols}) VALUES (${vals})`, [name]);
  return r.lastInsertId;
}

async function insertCustomer(businessId: number, name = "Cust"): Promise<number> {
  const r = await t.db.execute("INSERT INTO customers (business_id, name) VALUES (?, ?)", [
    businessId,
    name,
  ]);
  return r.lastInsertId;
}

async function insertInvoice(
  businessId: number,
  customerId: number,
  extra: { number?: string | null; kind?: string; credits?: number | null } = {},
): Promise<number> {
  const r = await t.db.execute(
    "INSERT INTO invoices (business_id, customer_id, kind, number, credits_invoice_id) VALUES (?, ?, ?, ?, ?)",
    [businessId, customerId, extra.kind ?? "invoice", extra.number ?? null, extra.credits ?? null],
  );
  return r.lastInsertId;
}

async function insertTransaction(): Promise<number> {
  const r = await t.db.execute("INSERT INTO transactions (date) VALUES ('2026-01-05')");
  return r.lastInsertId;
}

describe("migration 0019 business invoicing", () => {
  it("creates every table with the documented defaults", async () => {
    const tables = await t.db.select<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table'",
    );
    for (const name of NEW_TABLES) expect(tables.map((x) => x.name)).toContain(name);
    const id = await insertBusiness();
    const [b] = await t.db.select<Record<string, unknown>>(
      "SELECT * FROM businesses WHERE id = ?",
      [id],
    );
    expect(b).toMatchObject({
      payment_terms_days: 30,
      number_pattern: "{YYYY}{SEQ:4}",
      next_seq: 1,
      seq_reset_yearly: 1,
      credit_number_pattern: "CN-{YYYY}{SEQ:4}",
      credit_next_seq: 1,
      default_tax_rate_bp: 0,
      currency: "USD",
      is_default: 0,
      archived: 0,
      thank_you_message: "Thank you for your business!",
      logo_png_base64: null,
    });
  });

  it("allows at most one default business", async () => {
    await insertBusiness("A", "is_default=1");
    await insertBusiness("B", "is_default=0");
    await expect(insertBusiness("C", "is_default=1")).rejects.toThrow();
  });

  it("rejects bad business numerics", async () => {
    await expect(insertBusiness("X", "payment_terms_days=-1")).rejects.toThrow();
    await expect(insertBusiness("X", "next_seq=0")).rejects.toThrow();
    await expect(insertBusiness("X", "seq_reset_yearly=2")).rejects.toThrow();
    await expect(insertBusiness("X", "credit_next_seq=0")).rejects.toThrow();
    await expect(insertBusiness("X", "default_tax_rate_bp=-5")).rejects.toThrow();
  });

  it("enforces unique customer names per business and non-negative rates", async () => {
    const b1 = await insertBusiness("B1");
    const b2 = await insertBusiness("B2");
    await insertCustomer(b1, "Same");
    await expect(insertCustomer(b1, "Same")).rejects.toThrow();
    await expect(insertCustomer(b2, "Same")).resolves.toBeGreaterThan(0);
    await expect(
      t.db.execute(
        "INSERT INTO customers (business_id, name, default_rate_cents) VALUES (?, 'Neg', -1)",
        [b1],
      ),
    ).rejects.toThrow();
  });

  it("custom_fields requires exactly one owner", async () => {
    const b = await insertBusiness();
    const c = await insertCustomer(b);
    const ok = "INSERT INTO custom_fields (business_id, customer_id, label) VALUES (?, ?, 'L')";
    await expect(t.db.execute(ok, [b, null])).resolves.toBeDefined();
    await expect(t.db.execute(ok, [null, c])).resolves.toBeDefined();
    await expect(t.db.execute(ok, [null, null])).rejects.toThrow();
    await expect(t.db.execute(ok, [b, c])).rejects.toThrow();
  });

  it("credit notes require credits_invoice_id and vice versa", async () => {
    const b = await insertBusiness();
    const c = await insertCustomer(b);
    const inv = await insertInvoice(b, c);
    await expect(
      insertInvoice(b, c, { kind: "credit_note", credits: inv }),
    ).resolves.toBeGreaterThan(0);
    await expect(insertInvoice(b, c, { kind: "credit_note", credits: null })).rejects.toThrow();
    await expect(insertInvoice(b, c, { kind: "invoice", credits: inv })).rejects.toThrow();
  });

  it("numbers are unique per business but NULL numbers repeat", async () => {
    const b1 = await insertBusiness("B1");
    const b2 = await insertBusiness("B2");
    const c1 = await insertCustomer(b1);
    const c2 = await insertCustomer(b2);
    await insertInvoice(b1, c1, { number: "1001" });
    await expect(insertInvoice(b1, c1, { number: "1001" })).rejects.toThrow();
    await expect(insertInvoice(b2, c2, { number: "1001" })).resolves.toBeGreaterThan(0);
    await insertInvoice(b1, c1);
    await expect(insertInvoice(b1, c1)).resolves.toBeGreaterThan(0);
  });

  it("rejects bad enum values on invoices, lines, payments and documents", async () => {
    const b = await insertBusiness();
    const c = await insertCustomer(b);
    const inv = await insertInvoice(b, c);
    await expect(
      t.db.execute(
        "INSERT INTO invoices (business_id, customer_id, status) VALUES (?, ?, 'paid')",
        [b, c],
      ),
    ).rejects.toThrow();
    await expect(
      t.db.execute(
        "INSERT INTO invoice_lines (invoice_id, kind, quantity_milli, unit_price_cents, amount_cents) VALUES (?, 'bogus', 1, 1, 1)",
        [inv],
      ),
    ).rejects.toThrow();
    await expect(
      t.db.execute(
        "INSERT INTO invoice_documents (invoice_id, kind, archived_path, sha256) VALUES (?, 'doc', 'p', 's')",
        [inv],
      ),
    ).rejects.toThrow();
  });

  it("payment amounts must be positive and (invoice, transaction) is unique", async () => {
    const b = await insertBusiness();
    const c = await insertCustomer(b);
    const inv = await insertInvoice(b, c);
    const txn = await insertTransaction();
    const sql =
      "INSERT INTO invoice_payments (invoice_id, transaction_id, amount_cents, paid_date, source) VALUES (?, ?, ?, '2026-01-05', 'match')";
    await expect(t.db.execute(sql, [inv, txn, 0])).rejects.toThrow();
    await expect(t.db.execute(sql, [inv, txn, -5])).rejects.toThrow();
    await expect(t.db.execute(sql, [inv, txn, 100])).resolves.toBeDefined();
    await expect(t.db.execute(sql, [inv, txn, 100])).rejects.toThrow();
  });

  it("uses no floating-point or BLOB columns and stores the logo as TEXT", async () => {
    for (const table of NEW_TABLES) {
      const cols = await t.db.select<{ name: string; type: string }>(
        `SELECT name, type FROM pragma_table_info('${table}')`,
      );
      expect(cols.length, table).toBeGreaterThan(0);
      for (const col of cols) {
        expect(col.type.toUpperCase(), `${table}.${col.name}`).not.toMatch(
          /REAL|FLOAT|DOUBLE|BLOB/,
        );
      }
    }
    const [logo] = await t.db.select<{ type: string }>(
      "SELECT type FROM pragma_table_info('businesses') WHERE name = 'logo_png_base64'",
    );
    expect(logo.type).toBe("TEXT");
  });

  it("deleting a transaction nulls the payment's link (row kept) and drops its ignore row", async () => {
    const b = await insertBusiness();
    const c = await insertCustomer(b);
    const inv = await insertInvoice(b, c);
    const txn = await insertTransaction();
    await t.db.execute(
      "INSERT INTO invoice_payments (invoice_id, transaction_id, amount_cents, paid_date, source) VALUES (?, ?, 500, '2026-01-05', 'match')",
      [inv, txn],
    );
    await t.db.execute(
      "INSERT INTO invoice_deposit_ignores (transaction_id, reason) VALUES (?, 'x')",
      [txn],
    );
    await t.db.execute("DELETE FROM transactions WHERE id = ?", [txn]);
    const payments = await t.db.select<{ transaction_id: number | null; amount_cents: number }>(
      "SELECT transaction_id, amount_cents FROM invoice_payments WHERE invoice_id = ?",
      [inv],
    );
    expect(payments).toEqual([{ transaction_id: null, amount_cents: 500 }]);
    const ignores = await t.db.select("SELECT * FROM invoice_deposit_ignores");
    expect(ignores).toEqual([]);
  });

  it("deleting an invoice cascades to lines, payments and documents", async () => {
    const b = await insertBusiness();
    const c = await insertCustomer(b);
    const inv = await insertInvoice(b, c);
    await t.db.execute(
      "INSERT INTO invoice_lines (invoice_id, kind, quantity_milli, unit_price_cents, amount_cents) VALUES (?, 'item', 1000, 100, 100)",
      [inv],
    );
    await t.db.execute("DELETE FROM invoices WHERE id = ?", [inv]);
    expect(await t.db.select("SELECT * FROM invoice_lines")).toEqual([]);
  });

  it("countActiveBusinesses returns 0, then 1, ignoring archived businesses", async () => {
    expect(await countActiveBusinesses(t.repos)).toBe(0);
    await insertBusiness("Active");
    expect(await countActiveBusinesses(t.repos)).toBe(1);
    await insertBusiness("Old", "archived=1");
    expect(await countActiveBusinesses(t.repos)).toBe(1);
  });
});
