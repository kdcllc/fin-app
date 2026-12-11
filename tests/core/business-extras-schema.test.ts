import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;

beforeEach(() => {
  t = openTestDb();
});
afterEach(() => {
  t.close();
});

async function biz(name = "Biz", extra = ""): Promise<number> {
  const cols = extra === "" ? "name" : `name, ${extra.split("=")[0]}`;
  const vals = extra === "" ? "?" : `?, ${extra.split("=")[1]}`;
  return (await t.db.execute(`INSERT INTO businesses (${cols}) VALUES (${vals})`, [name]))
    .lastInsertId;
}
async function cust(businessId: number, name = "Cust", extra = ""): Promise<number> {
  const cols = extra === "" ? "business_id, name" : `business_id, name, ${extra.split("=")[0]}`;
  const vals = extra === "" ? "?, ?" : `?, ?, ${extra.split("=")[1]}`;
  return (
    await t.db.execute(`INSERT INTO customers (${cols}) VALUES (${vals})`, [businessId, name])
  ).lastInsertId;
}
async function inv(businessId: number, customerId: number, extra = ""): Promise<number> {
  const cols =
    extra === "" ? "business_id, customer_id" : `business_id, customer_id, ${extra.split("=")[0]}`;
  const vals = extra === "" ? "?, ?" : `?, ?, ${extra.split("=")[1]}`;
  return (
    await t.db.execute(`INSERT INTO invoices (${cols}) VALUES (${vals})`, [businessId, customerId])
  ).lastInsertId;
}
async function est(
  businessId: number,
  customerId: number,
  extra: { number?: string | null; status?: string; converted?: number | null } = {},
): Promise<number> {
  return (
    await t.db.execute(
      "INSERT INTO estimates (business_id, customer_id, number, status, converted_invoice_id) VALUES (?, ?, ?, ?, ?)",
      [
        businessId,
        customerId,
        extra.number ?? null,
        extra.status ?? "draft",
        extra.converted ?? null,
      ],
    )
  ).lastInsertId;
}
async function sched(b: number, c: number, i: number, frequency = "monthly", active = 1) {
  return (
    await t.db.execute(
      "INSERT INTO recurring_schedules (business_id, customer_id, source_invoice_id, frequency, next_run_date, active) VALUES (?, ?, ?, ?, '2026-05-01', ?)",
      [b, c, i, frequency, active],
    )
  ).lastInsertId;
}
async function count(table: string, where = "1=1"): Promise<number> {
  return (await t.db.select<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`))[0]
    .n;
}

describe("migration 0020 constraints", () => {
  it("creates every new table", async () => {
    const names = (
      await t.db.select<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
    ).map((r) => r.name);
    for (const n of [
      "estimates",
      "estimate_lines",
      "estimate_custom_fields",
      "estimate_documents",
      "recurring_schedules",
      "time_entries",
      "invoice_reminders",
      "customer_1099",
    ]) {
      expect(names).toContain(n);
    }
  });

  it("estimate checks and unique number", async () => {
    const b = await biz();
    const c = await cust(b);
    await expect(est(b, c, { status: "expired" })).rejects.toThrow();
    await est(b, c, { number: "Q-1" });
    await expect(est(b, c, { number: "Q-1" })).rejects.toThrow();
    await est(b, c, { number: null });
    await est(b, c, { number: null });
    const b2 = await biz("Other");
    const c2 = await cust(b2);
    await est(b2, c2, { number: "Q-1" });
    const row = (await t.db.select<Record<string, unknown>>("SELECT * FROM estimates LIMIT 1"))[0];
    expect(row).toMatchObject({
      status: "draft",
      tax_rate_bp: 0,
      discount_kind: "none",
      discount_value: 0,
      subtotal_cents: 0,
      total_cents: 0,
    });
    await expect(
      t.db.execute("UPDATE estimates SET hourly_rate_cents = -1 WHERE id = ?", [row.id as number]),
    ).rejects.toThrow();
    await expect(
      t.db.execute("UPDATE estimates SET tax_rate_bp = -1 WHERE id = ?", [row.id as number]),
    ).rejects.toThrow();
  });

  it("estimate_documents kind, recurring frequency and active", async () => {
    const b = await biz();
    const c = await cust(b);
    const e = await est(b, c);
    await expect(
      t.db.execute(
        "INSERT INTO estimate_documents (estimate_id, kind, archived_path, sha256) VALUES (?, 'attachment', 'p', 's')",
        [e],
      ),
    ).rejects.toThrow();
    await t.db.execute(
      "INSERT INTO estimate_documents (estimate_id, kind, archived_path, sha256) VALUES (?, 'pdf', 'p', 's')",
      [e],
    );
    const i = await inv(b, c);
    await expect(sched(b, c, i, "daily")).rejects.toThrow();
    await expect(sched(b, c, i, "monthly", 2)).rejects.toThrow();
    await sched(b, c, i);
  });

  it("time entries, reminders and 1099 checks", async () => {
    const b = await biz();
    const c = await cust(b);
    const i = await inv(b, c);
    const te = (h: number, rate: number | null) =>
      t.db.execute(
        "INSERT INTO time_entries (business_id, customer_id, work_date, hours_milli, rate_cents) VALUES (?, ?, '2026-01-01', ?, ?)",
        [b, c, h, rate],
      );
    await expect(te(0, null)).rejects.toThrow();
    await expect(te(-1, null)).rejects.toThrow();
    await expect(te(1000, -1)).rejects.toThrow();
    await te(1000, null);
    await expect(
      t.db.execute(
        "INSERT INTO invoice_reminders (invoice_id, reminded_at, channel) VALUES (?, '2026-01-01', 'sms')",
        [i],
      ),
    ).rejects.toThrow();
    await t.db.execute(
      "INSERT INTO invoice_reminders (invoice_id, reminded_at) VALUES (?, '2026-01-01')",
      [i],
    );
    expect(
      (await t.db.select<{ channel: string }>("SELECT channel FROM invoice_reminders"))[0].channel,
    ).toBe("email");
    const ins = (year: number, cents: number) =>
      t.db.execute(
        "INSERT INTO customer_1099 (customer_id, year, reported_cents) VALUES (?, ?, ?)",
        [c, year, cents],
      );
    await ins(2026, 100);
    await expect(ins(2026, 200)).rejects.toThrow();
    await expect(ins(2025, -1)).rejects.toThrow();
    await expect(ins(1899, 1)).rejects.toThrow();
  });

  it("business and customer column checks and defaults", async () => {
    await expect(biz("X", "late_fee_kind='x'")).rejects.toThrow();
    await expect(biz("X", "late_fee_value=-1")).rejects.toThrow();
    await expect(biz("X", "estimate_next_seq=0")).rejects.toThrow();
    await expect(biz("X", "estimate_valid_days=-1")).rejects.toThrow();
    const b = await biz("Ok");
    const row = (
      await t.db.select<Record<string, unknown>>("SELECT * FROM businesses WHERE id = ?", [b])
    )[0];
    expect(row).toMatchObject({
      estimate_number_pattern: "Q-{YYYY}{SEQ:4}",
      estimate_next_seq: 1,
      estimate_seq_year: null,
      estimate_valid_days: 30,
      invoice_email_subject: null,
      invoice_email_body: null,
      reminder_email_subject: null,
      reminder_email_body: null,
      estimate_email_subject: null,
      estimate_email_body: null,
      late_fee_kind: "none",
      late_fee_value: 0,
      late_fee_after_days: 30,
    });
    await expect(cust(b, "Bad", "late_fee_override=2")).rejects.toThrow();
    const c = await cust(b);
    const crow = (
      await t.db.select<Record<string, unknown>>("SELECT * FROM customers WHERE id = ?", [c])
    )[0];
    expect(crow).toMatchObject({
      late_fee_override: 0,
      late_fee_kind: null,
      late_fee_value: null,
      late_fee_after_days: null,
    });
    const i = await inv(b, c);
    const irow = (
      await t.db.select<Record<string, unknown>>("SELECT * FROM invoices WHERE id = ?", [i])
    )[0];
    expect(irow).toMatchObject({ recurring_schedule_id: null, late_fee_for_invoice_id: null });
  });

  it("FK actions", async () => {
    const b = await biz();
    const c = await cust(b);
    const e = await est(b, c);
    await t.db.execute(
      "INSERT INTO estimate_lines (estimate_id, kind, quantity_milli, unit_price_cents, amount_cents) VALUES (?, 'item', 1000, 100, 100)",
      [e],
    );
    await t.db.execute("INSERT INTO estimate_custom_fields (estimate_id, label) VALUES (?, 'L')", [
      e,
    ]);
    await t.db.execute(
      "INSERT INTO estimate_documents (estimate_id, kind, archived_path, sha256) VALUES (?, 'pdf', 'p', 's')",
      [e],
    );
    await t.db.execute("DELETE FROM estimates WHERE id = ?", [e]);
    expect(await count("estimate_lines")).toBe(0);
    expect(await count("estimate_custom_fields")).toBe(0);
    expect(await count("estimate_documents")).toBe(0);

    // converted invoice deletion nulls the pointer
    const i1 = await inv(b, c);
    const e2 = await est(b, c, { converted: i1 });
    await t.db.execute("DELETE FROM invoices WHERE id = ?", [i1]);
    expect(
      (
        await t.db.select<{ c: number | null }>(
          "SELECT converted_invoice_id AS c FROM estimates WHERE id = ?",
          [e2],
        )
      )[0].c,
    ).toBeNull();

    // source invoice cascades schedule; schedule deletion nulls invoices.recurring_schedule_id
    const src = await inv(b, c);
    const s = await sched(b, c, src);
    const gen = await inv(b, c);
    await t.db.execute("UPDATE invoices SET recurring_schedule_id = ? WHERE id = ?", [s, gen]);
    await t.db.execute(
      "UPDATE recurring_schedules SET last_generated_invoice_id = ? WHERE id = ?",
      [gen, s],
    );
    await t.db.execute("DELETE FROM recurring_schedules WHERE id = ?", [s]);
    expect(
      (
        await t.db.select<{ r: number | null }>(
          "SELECT recurring_schedule_id AS r FROM invoices WHERE id = ?",
          [gen],
        )
      )[0].r,
    ).toBeNull();
    const s2 = await sched(b, c, src);
    await t.db.execute("DELETE FROM invoices WHERE id = ?", [src]);
    expect(await count("recurring_schedules", `id = ${s2}`)).toBe(0);

    // invoice deletion: time entries kept with null invoice, late fee link nulled, reminders cascade
    const target = await inv(b, c);
    const fee = await inv(b, c);
    await t.db.execute("UPDATE invoices SET late_fee_for_invoice_id = ? WHERE id = ?", [
      target,
      fee,
    ]);
    await t.db.execute(
      "INSERT INTO time_entries (business_id, customer_id, work_date, hours_milli, invoice_id) VALUES (?, ?, '2026-01-01', 1000, ?)",
      [b, c, target],
    );
    await t.db.execute(
      "INSERT INTO invoice_reminders (invoice_id, reminded_at) VALUES (?, '2026-01-02')",
      [target],
    );
    await t.db.execute("DELETE FROM invoices WHERE id = ?", [target]);
    expect(await count("time_entries", "invoice_id IS NULL")).toBe(1);
    expect(await count("invoices", `id = ${fee} AND late_fee_for_invoice_id IS NULL`)).toBe(1);
    expect(await count("invoice_reminders")).toBe(0);

    // customer deletion cascades 1099
    await t.db.execute(
      "INSERT INTO customer_1099 (customer_id, year, reported_cents) VALUES (?, 2026, 5)",
      [c],
    );
    await t.db.execute("DELETE FROM recurring_schedules");
    await t.db.execute("DELETE FROM time_entries");
    await t.db.execute("DELETE FROM estimates");
    await t.db.execute("DELETE FROM invoices");
    await t.db.execute("DELETE FROM customers WHERE id = ?", [c]);
    expect(await count("customer_1099")).toBe(0);
  });

  it("uses no REAL/FLOAT/DOUBLE/BLOB columns and indexes every FK column", async () => {
    const tables = [
      "estimates",
      "estimate_lines",
      "estimate_custom_fields",
      "estimate_documents",
      "recurring_schedules",
      "time_entries",
      "invoice_reminders",
      "customer_1099",
    ];
    for (const table of tables) {
      const cols = await t.db.select<{ name: string; type: string }>(`PRAGMA table_info(${table})`);
      for (const col of cols) expect(col.type).not.toMatch(/REAL|FLOA|DOUB|BLOB/i);
      const fks = await t.db.select<{ from: string }>(`PRAGMA foreign_key_list(${table})`);
      const idx = await t.db.select<{ name: string }>(`PRAGMA index_list(${table})`);
      const indexed = new Set<string>();
      for (const ix of idx) {
        const first = (await t.db.select<{ name: string }>(`PRAGMA index_info(${ix.name})`))[0];
        indexed.add(first.name);
      }
      const pk = cols.filter((c) => c.name === "customer_id" && table === "customer_1099");
      for (const fk of fks) {
        if (pk.length > 0 && fk.from === "customer_id") continue; // leading PK column
        expect(indexed.has(fk.from), `${table}.${fk.from}`).toBe(true);
      }
    }
    for (const [table, cols] of [
      ["businesses", ["estimate_number_pattern", "estimate_next_seq", "late_fee_value"]],
      ["customers", ["late_fee_override", "late_fee_value"]],
      ["invoices", ["recurring_schedule_id", "late_fee_for_invoice_id"]],
    ] as const) {
      const info = await t.db.select<{ name: string; type: string }>(`PRAGMA table_info(${table})`);
      for (const name of cols) {
        expect(info.find((c) => c.name === name)?.type).toMatch(/INTEGER|TEXT/);
      }
    }
    const invIdx = (await t.db.select<{ name: string }>("PRAGMA index_list(invoices)")).map(
      (r) => r.name,
    );
    expect(invIdx).toContain("idx_invoices_recurring_schedule");
    expect(invIdx).toContain("idx_invoices_late_fee_for");
  });
});

describe("schema 19 -> 20 upgrade", () => {
  it("keeps rows and defaults the new columns", async () => {
    t.close();
    t = openTestDb({ upToVersion: 19 });
    const b = (
      await t.db.execute("INSERT INTO businesses (name, payment_terms_days) VALUES ('Acme', 45)")
    ).lastInsertId;
    const c = (
      await t.db.execute(
        "INSERT INTO customers (business_id, name, notes) VALUES (?, 'Globex', 'n')",
        [b],
      )
    ).lastInsertId;
    const i = (
      await t.db.execute(
        "INSERT INTO invoices (business_id, customer_id, number, status, issue_date, total_cents) VALUES (?, ?, '20260001', 'sent', '2026-01-05', 5000)",
        [b, c],
      )
    ).lastInsertId;
    await t.db.execute(
      "INSERT INTO invoice_lines (invoice_id, kind, description, quantity_milli, unit_price_cents, amount_cents) VALUES (?, 'item', 'Work', 1000, 5000, 5000)",
      [i],
    );
    await t.db.execute(
      "INSERT INTO invoice_payments (invoice_id, amount_cents, paid_date, source) VALUES (?, 2000, '2026-02-01', 'manual')",
      [i],
    );
    const before = {
      b: (await t.db.select<Record<string, unknown>>("SELECT * FROM businesses"))[0],
      c: (await t.db.select<Record<string, unknown>>("SELECT * FROM customers"))[0],
      i: (await t.db.select<Record<string, unknown>>("SELECT * FROM invoices"))[0],
      l: await t.db.select<Record<string, unknown>>("SELECT * FROM invoice_lines"),
      p: await t.db.select<Record<string, unknown>>("SELECT * FROM invoice_payments"),
    };
    t.applyRemainingMigrations();
    // The TS adapter does not set PRAGMA user_version (the Rust v19->v20 test covers it), so assert
    // the upgrade through the database: every new table exists after applyRemainingMigrations.
    const tables = (
      await t.db.select<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
    ).map((r) => r.name);
    for (const n of [
      "estimates",
      "estimate_lines",
      "estimate_custom_fields",
      "estimate_documents",
      "recurring_schedules",
      "time_entries",
      "invoice_reminders",
      "customer_1099",
    ]) {
      expect(tables).toContain(n);
    }
    expect(await count("estimates")).toBe(0);
    const after = {
      b: (await t.db.select<Record<string, unknown>>("SELECT * FROM businesses"))[0],
      c: (await t.db.select<Record<string, unknown>>("SELECT * FROM customers"))[0],
      i: (await t.db.select<Record<string, unknown>>("SELECT * FROM invoices"))[0],
      l: await t.db.select<Record<string, unknown>>("SELECT * FROM invoice_lines"),
      p: await t.db.select<Record<string, unknown>>("SELECT * FROM invoice_payments"),
    };
    const pickOld = (row: Record<string, unknown>, old: Record<string, unknown>) =>
      Object.fromEntries(Object.keys(old).map((k) => [k, row[k]]));
    expect(pickOld(after.b, before.b)).toEqual(before.b);
    expect(pickOld(after.c, before.c)).toEqual(before.c);
    expect(pickOld(after.i, before.i)).toEqual(before.i);
    expect(after.l).toEqual(before.l);
    expect(after.p).toEqual(before.p);
    expect(after.b).toMatchObject({
      estimate_number_pattern: "Q-{YYYY}{SEQ:4}",
      estimate_next_seq: 1,
      estimate_seq_year: null,
      estimate_valid_days: 30,
      invoice_email_subject: null,
      invoice_email_body: null,
      reminder_email_subject: null,
      reminder_email_body: null,
      estimate_email_subject: null,
      estimate_email_body: null,
      late_fee_kind: "none",
      late_fee_value: 0,
      late_fee_after_days: 30,
    });
    expect(after.c).toMatchObject({
      late_fee_override: 0,
      late_fee_kind: null,
      late_fee_value: null,
      late_fee_after_days: null,
    });
    expect(after.i).toMatchObject({ recurring_schedule_id: null, late_fee_for_invoice_id: null });
  });
});
