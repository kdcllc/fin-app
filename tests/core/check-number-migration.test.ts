/**
 * Migration 0025: check_number backfill from importer memo texts, business tax columns,
 * business_accounts seeding. All values are invented placeholders.
 */
import { afterEach, describe, expect, it } from "vitest";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
afterEach(() => t.close());

const root = (role: string) => `(SELECT id FROM accounts WHERE system_role = '${role}')`;

async function seed24(): Promise<void> {
  t = openTestDb({ upToVersion: 24 });
  await t.db.execute(
    `INSERT INTO accounts (id, name, type, subtype, parent_id) VALUES
       (101, 'Bank', 'ASSET', 'bank', ${root("root_asset")}),
       (102, 'Card', 'LIABILITY', 'credit_card', ${root("root_liability")}),
       (103, 'Fees', 'EXPENSE', NULL, ${root("root_expense")}),
       (104, 'Savings', 'ASSET', 'savings', ${root("root_asset")}),
       (105, 'Cash box', 'ASSET', 'cash', ${root("root_asset")})`,
  );
}

async function txn(id: number, memo: string, source = "manual"): Promise<void> {
  await t.db.execute(
    "INSERT INTO transactions (id, date, memo, source) VALUES (?, '2026-01-05', ?, ?)",
    [id, memo, source],
  );
}

async function split(id: number, account: number): Promise<void> {
  await t.db.execute(
    "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (?, ?, -100)",
    [id, account],
  );
}

async function read(id: number): Promise<{ check_number: string | null; memo: string | null }> {
  const rows = await t.db.select<{ check_number: string | null; memo: string | null }>(
    "SELECT check_number, memo FROM transactions WHERE id = ?",
    [id],
  );
  return rows[0];
}

describe("migration 25 check-number backfill", () => {
  it("rewrites each importer shape and leaves every other memo untouched", async () => {
    await seed24();
    await t.db.execute(
      "INSERT INTO statement_imports (id, account_id, format, source_file, content_hash) VALUES (1, 101, 'csv', 'a.csv', 'h1'), (2, 102, 'csv', 'b.csv', 'h2')",
    );
    const long = "1".repeat(21);
    const cases: [number, string, string][] = [
      [10, "Check 1001", "manual"],
      [11, "Check 1002 — Rent", "manual"],
      [12, "Check 1003", "manual"], // statement line on a credit card
      [13, "Check 12", "manual"], // hand typed, no provenance
      [14, `Check ${long}`, "manual"], // 21 digits
      [15, "Check 1005 - Rent", "manual"], // hyphen, not em dash
      [16, "Check " + "9".repeat(20), "manual"], // exactly 20 digits
      [20, "(#2001)", "gnucash"],
      [21, "Lunch (#2002)", "gnucash"],
      [22, "(#DEP)", "gnucash"],
      [23, "(#2003)", "gnucash"], // only credit-card splits
      [24, "Gift (#7) (#2004)", "gnucash"],
      [30, "Check #3001", "manual"],
      [31, "check #3002: Rent", "manual"],
      [32, "Check #12", "manual"], // linked = 1
      [33, "Bill Pmt -Check #3003: Rent", "manual"],
      [34, "Paycheck #3004", "manual"],
      [35, "Deposit #3005", "manual"],
      [36, "Bill Payment (Check) #3006: Rent", "manual"],
      [37, "BILLPMT #3007: Rent", "manual"],
      [17, "Check 1007", "manual"], // statement line on a savings account
      [18, "Check 1008", "manual"], // statement line only linked, not created
    ];
    for (const [id, memo, source] of cases) await txn(id, memo, source);
    await t.db.execute(
      `INSERT INTO statement_import_lines (import_id, account_id, line_key, action, transaction_id)
       VALUES (1, 101, 'k1', 'created', 10), (1, 101, 'k2', 'created', 11), (2, 102, 'k3', 'created', 12),
              (1, 101, 'k4', 'created', 14), (1, 101, 'k5', 'created', 15), (1, 101, 'k6', 'created', 16)`,
    );
    await t.db.execute(
      `INSERT INTO statement_import_lines (import_id, account_id, line_key, action, transaction_id, prior_state)
       VALUES (1, 104, 'k7', 'created', 17, NULL), (1, 101, 'k8', 'linked', 18, 'n')`,
    );
    for (const id of [20, 21, 22, 24]) await split(id, 101);
    await split(21, 104);
    await split(23, 102);
    await t.db.execute(
      `INSERT INTO quickbooks_import_txns (txn_key, transaction_id, linked) VALUES
       ('q1', 30, 0), ('q2', 31, 0), ('q3', 32, 1), ('q4', 33, 0), ('q5', 34, 0), ('q6', 35, 0), ('q7', 36, 0), ('q8', 37, 0)`,
    );

    t.applyRemainingMigrations();

    const out = Object.fromEntries(
      await Promise.all(cases.map(async ([id]) => [id, await read(id)] as const)),
    );
    expect(out[10]).toEqual({ check_number: "1001", memo: null });
    expect(out[11]).toEqual({ check_number: "1002", memo: "Rent" });
    expect(out[12]).toEqual({ check_number: null, memo: "Check 1003" });
    expect(out[13]).toEqual({ check_number: null, memo: "Check 12" });
    expect(out[14]).toEqual({ check_number: null, memo: `Check ${long}` });
    expect(out[15]).toEqual({ check_number: null, memo: "Check 1005 - Rent" });
    expect(out[16]).toEqual({ check_number: "9".repeat(20), memo: null });
    expect(out[20]).toEqual({ check_number: "2001", memo: null });
    expect(out[21]).toEqual({ check_number: "2002", memo: "Lunch" });
    expect(out[22]).toEqual({ check_number: null, memo: "(#DEP)" });
    expect(out[23]).toEqual({ check_number: null, memo: "(#2003)" });
    expect(out[24]).toEqual({ check_number: "2004", memo: "Gift (#7)" });
    expect(out[30]).toEqual({ check_number: "3001", memo: "Check" });
    expect(out[31]).toEqual({ check_number: "3002", memo: "check: Rent" });
    expect(out[32]).toEqual({ check_number: null, memo: "Check #12" });
    expect(out[33]).toEqual({ check_number: "3003", memo: "Bill Pmt -Check: Rent" });
    expect(out[34]).toEqual({ check_number: "3004", memo: "Paycheck" });
    expect(out[35]).toEqual({ check_number: null, memo: "Deposit #3005" });
    expect(out[36]).toEqual({ check_number: "3006", memo: "Bill Payment (Check): Rent" });
    expect(out[37]).toEqual({ check_number: "3007", memo: "BILLPMT: Rent" });
    expect(out[17]).toEqual({ check_number: "1007", memo: null });
    expect(out[18]).toEqual({ check_number: null, memo: "Check 1008" });
  });

  it("rejects empty and over-long check numbers", async () => {
    await seed24();
    t.applyRemainingMigrations();
    await txn(1, "x");
    await expect(
      t.db.execute("UPDATE transactions SET check_number = '' WHERE id = 1"),
    ).rejects.toThrow();
    await expect(
      t.db.execute("UPDATE transactions SET check_number = ? WHERE id = 1", ["1".repeat(21)]),
    ).rejects.toThrow();
  });
});

describe("migration 25 business setup", () => {
  it("seeds business_accounts only for accounts used by exactly one business and leaves new columns null", async () => {
    await seed24();
    await t.db.execute("INSERT INTO businesses (id, name) VALUES (1, 'Alpha'), (2, 'Beta')");
    await t.db.execute(
      "INSERT INTO business_deposit_accounts (business_id, account_id) VALUES (1, 101), (1, 104), (2, 104)",
    );
    t.applyRemainingMigrations();
    expect(await t.repos.businessFinance.listAllBusinessAccounts()).toEqual([
      { account_id: 101, business_id: 1 },
    ]);
    const [b] = await t.db.select<{ legal_structure: string | null; tax_treatment: string | null }>(
      "SELECT legal_structure, tax_treatment FROM businesses WHERE id = 1",
    );
    expect(b).toEqual({ legal_structure: null, tax_treatment: null });
    await expect(
      t.db.execute("UPDATE businesses SET legal_structure = 'bogus' WHERE id = 1"),
    ).rejects.toThrow();
    await expect(
      t.db.execute("UPDATE businesses SET tax_treatment = 'bogus' WHERE id = 1"),
    ).rejects.toThrow();
  });
});
