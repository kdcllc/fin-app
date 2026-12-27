/**
 * Goal-B business hardening: the CSV formula guard (BIE-6), the deposit proposal's importable-only
 * decrement (BIE-7) and the shared late-fee rule (BIE-14). Invented values; in-memory books.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  activeLateFeeOf,
  createBusiness,
  createCustomer,
  hasActiveLateFee,
  planTrackerImport,
  reportTableToCsv,
  setDepositAccounts,
  type Business,
  type Customer,
  type Repositories,
  type TrackerCell,
  type TrackerSheet,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

describe("BIE-6 CSV formula guard", () => {
  const csvOf = (value: string) =>
    reportTableToCsv({
      sheetName: "x",
      headers: ["a"],
      rows: [{ cells: [{ kind: "text", value }] }],
    });

  it("prefixes a quote for = + - @ and also for a leading tab or carriage return", () => {
    expect(csvOf("=1+1")).toBe("a\r\n'=1+1\r\n");
    expect(csvOf("+1")).toBe("a\r\n'+1\r\n");
    expect(csvOf("-1")).toBe("a\r\n'-1\r\n");
    expect(csvOf("@x")).toBe("a\r\n'@x\r\n");
    expect(csvOf("\t=1")).toBe("a\r\n'\t=1\r\n");
    expect(csvOf("\rcmd")).toBe('a\r\n"\'\rcmd"\r\n');
  });

  it("leaves ordinary text alone", () => {
    expect(csvOf("Plain note")).toBe("a\r\nPlain note\r\n");
    expect(csvOf("a\tb")).toBe("a\r\na\tb\r\n");
  });
});

describe("BIE-14 late-fee rule shared with the UI", () => {
  const rows = [
    { id: 1, number: "INV-1", status: "open", late_fee_for_invoice_id: null },
    { id: 2, number: "INV-2", status: "void", late_fee_for_invoice_id: 1 },
    { id: 3, number: "INV-3", status: "open", late_fee_for_invoice_id: 1 },
    { id: 4, number: null, status: "draft", late_fee_for_invoice_id: 9 },
  ];

  it("ignores void late fees and other parents", () => {
    expect(activeLateFeeOf(rows, 1)?.id).toBe(3);
    expect(hasActiveLateFee(rows, 1)).toBe(true);
    expect(hasActiveLateFee(rows, 2)).toBe(false);
    expect(activeLateFeeOf(rows, 7)).toBeNull();
    expect(
      hasActiveLateFee(
        rows.filter((r) => r.id !== 3),
        1,
      ),
    ).toBe(false);
  });

  it("counts a draft late fee as active", () => {
    expect(hasActiveLateFee(rows, 9)).toBe(true);
  });
});

// ---------------------------------------------------------------- BIE-7

function sheet(rows: (string | number | { date: string } | null)[][]): TrackerSheet {
  const cells: TrackerCell[] = [];
  rows.forEach((row, r) =>
    row.forEach((v, c) => {
      if (v === null) return;
      const base = { row: r, col: c, formula: null };
      if (typeof v === "string") cells.push({ ...base, kind: "string", text: v, isoDate: null });
      else if (typeof v === "number")
        cells.push({ ...base, kind: "number", text: String(v), isoDate: null });
      else cells.push({ ...base, kind: "date", text: "46000", isoDate: v.date });
    }),
  );
  return { name: "S", cells };
}

describe("BIE-7 proposeDeposits consumes only the importable rows", () => {
  let t: TestDb;
  let repos: Repositories;
  let biz: Business;
  let cust: Customer;
  let checking: number;

  beforeEach(async () => {
    t = openTestDb();
    repos = t.repos;
    biz = await createBusiness(repos, { name: "Sample Studio", payment_terms_days: 30 });
    cust = await createCustomer(repos, { business_id: biz.id, name: "Sample Client" });
    const root = await t.db.select<{ id: number }>(
      "SELECT id FROM accounts WHERE system_role = 'root_asset'",
    );
    checking = (
      await t.db.execute("INSERT INTO accounts (name, type, parent_id) VALUES (?, ?, ?)", [
        "Biz Checking",
        "ASSET",
        root[0].id,
      ])
    ).lastInsertId;
    const txn = await t.db.execute("INSERT INTO transactions (date) VALUES ('2026-01-10')");
    await t.db.execute(
      "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (?, ?, ?)",
      [txn.lastInsertId, checking, 100000],
    );
    await setDepositAccounts(repos, biz.id, [checking]);
  });
  afterEach(() => t.close());

  const d = (iso: string) => ({ date: iso });

  it("two groups of 1000 whose importable rows total 400 each can both be matched to one 1000 deposit", async () => {
    // each group: 600 in 2025 (excluded by the year filter) + 400 in 2026 (importable)
    const s = sheet([
      ["Invoice Date", "Amount", "Invoice #", "Paid Date", "Deposit"],
      [d("2025-12-01"), 600, "A1", d("2026-01-10"), 1000],
      [d("2026-01-02"), 400, "A2", d("2026-01-10"), null],
      [d("2025-12-02"), 600, "B1", d("2026-01-12"), 1000],
      [d("2026-01-03"), 400, "B2", d("2026-01-12"), null],
    ]);
    const plan = await planTrackerImport(
      repos,
      { fileSha256: "0".repeat(64), sheets: [s] },
      { business_id: biz.id, customer_id: cust.id, year: 2026 },
    );
    expect(plan.rows.map((r) => r.status)).toEqual([
      "excluded_year",
      "new",
      "excluded_year",
      "new",
    ]);
    expect(plan.groups).toHaveLength(2);
    const ids = plan.groups.map((g) => g.proposed_transaction_id);
    expect(ids[0]).not.toBeNull();
    // the first group used 400 of 1000 (not its full 1000), so 600 remain for the second
    expect(ids[1]).toBe(ids[0]);
  });
});
