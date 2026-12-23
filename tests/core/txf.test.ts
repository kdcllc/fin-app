import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildTxfExport, formatTxfAmount, listTxfTaxYears } from "../../src/core/txf";
import { openTestDb, type TestDb } from "../support/test-db";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "../fixtures/txf");
const GENERATED_ON = "2026-02-03";

describe("formatTxfAmount", () => {
  it("formats integer cents without floats", () => {
    expect(formatTxfAmount(123456)).toBe("1234.56");
    expect(formatTxfAmount(-123456)).toBe("-1234.56");
    expect(formatTxfAmount(0)).toBe("0.00");
    expect(formatTxfAmount(5)).toBe("0.05");
    expect(formatTxfAmount(-99)).toBe("-0.99");
    expect(formatTxfAmount(100)).toBe("1.00");
    expect(formatTxfAmount(123456789012)).toBe("1234567890.12");
  });
});

describe("TXF export", () => {
  let t: TestDb;
  beforeEach(() => {
    t = openTestDb();
  });
  afterEach(() => t.close());

  async function root(role: string): Promise<number> {
    const rows = await t.db.select<{ id: number }>(
      "SELECT id FROM accounts WHERE system_role = ?",
      [role],
    );
    return rows[0].id;
  }
  async function account(
    name: string,
    type: "INCOME" | "EXPENSE",
    parentId?: number,
  ): Promise<number> {
    const parent = parentId ?? (await root(type === "INCOME" ? "root_income" : "root_expense"));
    const r = await t.db.execute("INSERT INTO accounts (name, type, parent_id) VALUES (?, ?, ?)", [
      name,
      type,
      parent,
    ]);
    return r.lastInsertId;
  }
  async function mapLine(accountId: number, code: string): Promise<void> {
    await t.db.execute(
      "INSERT INTO account_tax_lines (account_id, tax_line_id) VALUES (?, (SELECT id FROM tax_lines WHERE code = ?))",
      [accountId, code],
    );
  }
  async function payee(name: string): Promise<number> {
    return (await t.db.execute("INSERT INTO payees (name) VALUES (?)", [name])).lastInsertId;
  }

  let bank: number;
  /** `cents` is the tax account's debit-positive amount; the bank takes the opposite side. */
  async function post(
    accountId: number,
    date: string,
    cents: number,
    opts: { payeeId?: number | null; memo?: string | null } = {},
  ): Promise<void> {
    const tx = await t.db.execute(
      "INSERT INTO transactions (date, payee_id, memo) VALUES (?, ?, ?)",
      [date, opts.payeeId ?? null, opts.memo ?? null],
    );
    await t.db.execute(
      "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (?, ?, ?), (?, ?, ?)",
      [tx.lastInsertId, accountId, cents, tx.lastInsertId, bank, -cents],
    );
  }

  async function buildBook(): Promise<void> {
    bank = (
      await t.db.execute(
        "INSERT INTO accounts (name, type, subtype, parent_id) VALUES ('Checking', 'ASSET', 'bank', (SELECT id FROM accounts WHERE system_role = 'root_asset'))",
      )
    ).lastInsertId;
    const acme = await payee("Acme Corp");
    const bankPayee = await payee("First Bank");
    const dr = await payee("Dr. Smith");
    const county = await payee("County");
    const church = await payee("Church");

    // Income lines (credits are negative debit-positive amounts).
    const salary = await account("Salary", "INCOME");
    await mapLine(salary, "W2_WAGES");
    await post(salary, "2025-01-01", -500000, { payeeId: acme, memo: "Jan pay" });
    await post(salary, "2025-12-31", -250050, { payeeId: acme, memo: "Dec\r\npay ^bonus" });
    await post(salary, "2024-12-31", -111100, { payeeId: acme, memo: "prev year" });
    await post(salary, "2026-01-01", -222200, { payeeId: acme, memo: "next year" });
    const interest = await account("Interest", "INCOME");
    await mapLine(interest, "F1099_INT");
    await post(interest, "2025-06-30", -5, { payeeId: bankPayee });

    // Deduction lines, one inherited through a parent account.
    const doctor = await account("Doctor", "EXPENSE");
    await mapLine(doctor, "SCH_A_MEDICAL");
    await post(doctor, "2025-03-15", 12345, { payeeId: dr, memo: "Checkup" });
    await post(doctor, "2025-04-01", -2345, { payeeId: dr, memo: "Refund" });
    const taxes = await account("Property Taxes", "EXPENSE");
    await mapLine(taxes, "SCH_A_REAL_ESTATE_TAX");
    const taxesQ1 = await account("Q1", "EXPENSE", taxes);
    await post(taxesQ1, "2025-04-10", 100000, { payeeId: county });
    await post(taxes, "2025-10-10", 100001, { payeeId: county });
    const charity = await account("Charity", "EXPENSE");
    await mapLine(charity, "SCH_A_CHARITY_CASH");
    await post(charity, "2025-12-25", 5000, { payeeId: church });

    // Archived line, line without a TXF code, and a mapped line with no activity in the year.
    await t.db.execute("UPDATE tax_lines SET archived = 1 WHERE code = 'SCH_C_ADVERTISING'");
    const ads = await account("Ads", "EXPENSE");
    await mapLine(ads, "SCH_C_ADVERTISING");
    await post(ads, "2025-05-05", 999);
    await t.db.execute("UPDATE tax_lines SET txf_code = NULL WHERE code = 'SCH_C_OFFICE'");
    const office = await account("Office", "EXPENSE");
    await mapLine(office, "SCH_C_OFFICE");
    await post(office, "2025-05-06", 777);
    const idle = await account("Idle", "EXPENSE");
    await mapLine(idle, "SCH_A_MORTGAGE_INTEREST");
    await post(idle, "2024-05-06", 4242);
  }

  const options = (mode: "summary" | "detail") => ({
    tax_year: 2025,
    mode,
    generated_on: GENERATED_ON,
  });

  it("summary export matches the golden file byte-for-byte", async () => {
    await buildBook();
    const result = await buildTxfExport(t.repos, options("summary"));
    expect(result.text).toBe(readFileSync(join(FIXTURES, "summary-2025.txf"), "utf8"));
    expect(result.records).toBe(5);
  });

  it("detail export matches the golden file byte-for-byte", async () => {
    await buildBook();
    const result = await buildTxfExport(t.repos, options("detail"));
    expect(result.text).toBe(readFileSync(join(FIXTURES, "detail-2025.txf"), "utf8"));
    expect(result.records).toBe(8);
  });

  it("signs, boundaries, inheritance, skips and totals are exact", async () => {
    await buildBook();
    const summary = await buildTxfExport(t.repos, options("summary"));
    expect(summary.total_cents_by_code).toEqual({
      SCH_A_MEDICAL: -10000, // net debits 123.45 - 23.45 -> expense exports negative
      SCH_A_REAL_ESTATE_TAX: -200001, // inherited Q1 child + parent
      SCH_A_CHARITY_CASH: -5000,
      W2_WAGES: 750050, // Jan 1 and Dec 31 included; 2024-12-31 / 2026-01-01 excluded
      F1099_INT: 5, // income exports positive
    });
    expect(summary.skipped).toEqual([{ tax_line_code: "SCH_C_OFFICE", reason: "no TXF code" }]);
    expect(summary.text.endsWith("\r\n")).toBe(true);
    expect(summary.text).not.toMatch(/(^|[^\r])\n/);
    // archived (SCH_C_ADVERTISING) and idle (SCH_A_MORTGAGE_INTEREST) lines are absent
    expect(Object.keys(summary.total_cents_by_code)).not.toContain("SCH_C_ADVERTISING");
    expect(Object.keys(summary.total_cents_by_code)).not.toContain("SCH_A_MORTGAGE_INTEREST");
    expect(summary.text.split("\r\n").filter((l) => l === "TS")).toHaveLength(5);
    // The exported TXF refs are exactly the five active, coded, busy lines (T@16): no record for
    // the archived, uncoded or idle lines, whatever their numbers are.
    expect(summary.text.split("\r\n").filter((l) => /^N\d+$/.test(l))).toEqual([
      "N484",
      "N276",
      "N280",
      "N460",
      "N287",
    ]);
    const detail = await buildTxfExport(t.repos, options("detail"));
    expect(detail.total_cents_by_code).toEqual(summary.total_cents_by_code);
    expect(detail.text).toContain("XDecpay bonus\r\n");
    expect(detail.text.split("\r\n").filter((l) => l === "^")).toHaveLength(9);
  });

  it("skips informational lines that carry a TXF code", async () => {
    const hsa = await account("HSA", "EXPENSE");
    bank = (
      await t.db.execute(
        "INSERT INTO accounts (name, type, subtype, parent_id) VALUES ('Checking', 'ASSET', 'bank', (SELECT id FROM accounts WHERE system_role = 'root_asset'))",
      )
    ).lastInsertId;
    await t.db.execute("UPDATE tax_lines SET txf_code = '999' WHERE code = 'HSA_CONTRIB'");
    await mapLine(hsa, "HSA_CONTRIB");
    await post(hsa, "2025-02-02", 100);
    const result = await buildTxfExport(t.repos, options("summary"));
    expect(result.skipped).toEqual([{ tax_line_code: "HSA_CONTRIB", reason: "informational" }]);
    expect(result.records).toBe(0);
  });

  it("omits zero-valued lines and zero-cent splits (taxtxf.scm:459-460)", async () => {
    bank = (
      await t.db.execute(
        "INSERT INTO accounts (name, type, subtype, parent_id) VALUES ('Checking', 'ASSET', 'bank', (SELECT id FROM accounts WHERE system_role = 'root_asset'))",
      )
    ).lastInsertId;
    const doctor = await account("Doctor", "EXPENSE");
    await mapLine(doctor, "SCH_A_MEDICAL");
    await post(doctor, "2025-03-15", 5000);
    await post(doctor, "2025-04-01", -5000);
    const charity = await account("Charity", "EXPENSE");
    await mapLine(charity, "SCH_A_CHARITY_CASH");
    await post(charity, "2025-05-01", 0);
    await post(charity, "2025-06-01", 700);

    const summary = await buildTxfExport(t.repos, options("summary"));
    expect(summary.total_cents_by_code).toEqual({ SCH_A_CHARITY_CASH: -700 });
    expect(summary.records).toBe(1);
    expect(summary.text.split("\r\n").filter((l) => l === "TS")).toHaveLength(1);

    const detail = await buildTxfExport(t.repos, options("detail"));
    const tds = detail.text.split("\r\n").filter((l) => l === "TD");
    // medical: two nonzero splits; charity: only the 700 split (0-cent split skipped)
    expect(tds).toHaveLength(3);
    expect(detail.text).not.toContain("D05/01/2025");
    expect(detail.text).toContain("D06/01/2025");
  });

  it("lists tax years newest first and [] for an empty book", async () => {
    expect(await listTxfTaxYears(t.repos)).toEqual([]);
    await buildBook();
    // 2026 salary, 2025 many, 2024 salary; the 2024 idle mortgage account counts too;
    // office (no TXF code) and archived ads do not add years beyond 2025.
    expect(await listTxfTaxYears(t.repos)).toEqual([2026, 2025, 2024]);
  });

  it("ignores years that only have splits in unmapped or uncoded accounts", async () => {
    await buildBook();
    const office = (
      await t.db.select<{ id: number }>("SELECT id FROM accounts WHERE name = 'Office'")
    )[0].id;
    await post(office, "2019-01-01", 1);
    const misc = await account("Misc", "EXPENSE");
    await post(misc, "2018-01-01", 1);
    expect(await listTxfTaxYears(t.repos)).toEqual([2026, 2025, 2024]);
  });
});
