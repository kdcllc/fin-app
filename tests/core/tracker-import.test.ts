import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ValidationError,
  commitTrackerImport,
  createBusiness,
  createCustomer,
  detectColumnMap,
  detectTrackerSheets,
  getBusiness,
  getInvoiceDetail,
  ignoreDeposit,
  listInvoices,
  planTrackerImport,
  receivablesSummary,
  setDepositAccounts,
  updateBusiness,
  type Business,
  type Customer,
  type Repositories,
  type TrackerCell,
  type TrackerSheet,
  type TrackerWorkbook,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

// ---------------------------------------------------------------- synthetic workbook builders

type V = string | number | null | { date: string; serial?: number } | { f: string; v?: number };

function sheet(name: string, rows: V[][], startRow = 0): TrackerSheet {
  const cells: TrackerCell[] = [];
  rows.forEach((row, r) =>
    row.forEach((v, c) => {
      if (v === null) return;
      const base = { row: startRow + r, col: c };
      if (typeof v === "string") {
        cells.push({ ...base, kind: "string", text: v, isoDate: null, formula: null });
      } else if (typeof v === "number") {
        cells.push({ ...base, kind: "number", text: String(v), isoDate: null, formula: null });
      } else if ("date" in v) {
        cells.push({
          ...base,
          kind: "date",
          text: String(v.serial ?? 46000),
          isoDate: v.date,
          formula: null,
        });
      } else {
        cells.push({
          ...base,
          kind: "number",
          text: String(v.v ?? 0),
          isoDate: null,
          formula: v.f,
        });
      }
    }),
  );
  return { name, cells };
}

function wb(...sheets: TrackerSheet[]): TrackerWorkbook {
  return { fileSha256: "0".repeat(64), sheets };
}

const d = (iso: string): V => ({ date: iso });
const HEADER: V[] = ["Invoice Date", "Amount", "Invoice #", "Paid Date", "Deposit"];

let t: TestDb;
let repos: Repositories;
let biz: Business;
let cust: Customer;
let checking: number;
let income: number;

async function ledgerDeposit(date: string, cents: number): Promise<number> {
  const txn = await t.db.execute("INSERT INTO transactions (date) VALUES (?)", [date]);
  await t.db.execute(
    "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (?, ?, ?), (?, ?, ?)",
    [txn.lastInsertId, checking, cents, txn.lastInsertId, income, -cents],
  );
  return txn.lastInsertId;
}

async function acct(name: string, type: string, role: string): Promise<number> {
  const root = await t.db.select<{ id: number }>("SELECT id FROM accounts WHERE system_role = ?", [
    role,
  ]);
  return (
    await t.db.execute("INSERT INTO accounts (name, type, parent_id) VALUES (?, ?, ?)", [
      name,
      type,
      root[0].id,
    ])
  ).lastInsertId;
}

beforeEach(async () => {
  t = openTestDb();
  repos = t.repos;
  biz = await createBusiness(repos, { name: "Acme Consulting", payment_terms_days: 30 });
  cust = await createCustomer(repos, { business_id: biz.id, name: "Globex" });
  checking = await acct("Biz Checking", "ASSET", "root_asset");
  income = await acct("Consulting", "INCOME", "root_income");
});
afterEach(() => t.close());

const opts = (extra: Record<string, unknown> = {}) => ({
  business_id: biz.id,
  customer_id: cust.id,
  year: null as number | null,
  ...extra,
});

// ---------------------------------------------------------------- detection

describe("detectColumnMap", () => {
  it("detects columns by header text, case-insensitively, and reports the header row", () => {
    const s = sheet(
      "Whatever",
      [
        ["Notes only"],
        ["deposit amount?", "DATE PAID", "invoice no. number", "AMOUNT invoiced", "invoice date"],
      ],
      0,
    );
    // "Notes only" is a single string cell -> not a header; row 1 is.
    const { map, header_row } = detectColumnMap(s);
    expect(header_row).toBe(1);
    expect(map).toEqual({
      invoice_date: 4,
      amount: 3,
      number: 2,
      paid_date: 1,
      deposit_amount: 0,
    });
  });

  it("falls back to the positional example-tracker layout when there is no header row", () => {
    const s = sheet("Sheet1", [[d("2026-01-05"), 5875, 2026010, d("2026-02-01"), 5875]]);
    expect(detectColumnMap(s)).toEqual({
      header_row: null,
      map: { invoice_date: 0, amount: 1, number: 2, paid_date: 3, deposit_amount: 4 },
    });
  });

  it("never maps a required field the header does not name onto another field's column", () => {
    const s = sheet("S", [["Invoice #", "Date", "Deposit"]]);
    const { map } = detectColumnMap(s);
    const cols = Object.values(map).filter((c) => c !== null);
    expect(new Set(cols).size).toBe(cols.length);
    expect(map).toMatchObject({ number: 0, invoice_date: 1, deposit_amount: 2 });
    expect(map.amount).toBeGreaterThan(2);
  });

  it("handles a sheet with hundreds of thousands of cells without throwing", () => {
    const rows: V[][] = [["Invoice #", "Date", "Deposit"]];
    for (let i = 0; i < 90_000; i += 1) rows.push([`N${i}`, d("2026-01-05"), 100]);
    const big = sheet("Big", rows);
    expect(big.cells.length).toBeGreaterThanOrEqual(250_000);
    const { map, header_row } = detectColumnMap(big);
    expect(header_row).toBe(0);
    expect(map.amount).toBe(3);
    expect(detectTrackerSheets(wb(big))[0].name).toBe("Big");
  });

  it("leaves optional columns null when a header row omits them", () => {
    const s = sheet("S", [["Date", "Amount", "Invoice #"]]);
    const { map, header_row } = detectColumnMap(s);
    expect(header_row).toBe(0);
    expect(map).toEqual({
      invoice_date: 0,
      amount: 1,
      number: 2,
      paid_date: null,
      deposit_amount: null,
    });
  });
});

describe("detectTrackerSheets", () => {
  const tracker = sheet("2026 Invoices", [
    HEADER,
    [d("2026-01-05"), 5875, "2026001", null, null],
    [d("2026-01-20"), 4500, "2026002", null, null],
  ]);
  const notes = sheet("Sheet1", [["Remember to invoice"], ["call bob"]]);
  const summary = sheet("Summary", [["Total", { f: "SUM(B2:B3)", v: 10375 }]]);

  it("scores by content, never by name, sorted desc with workbook order for ties", () => {
    const scores = detectTrackerSheets(wb(notes, tracker, summary));
    expect(scores.map((s) => s.name)).toEqual(["2026 Invoices", "Sheet1", "Summary"]);
    expect(scores[0]).toMatchObject({ score: 2, candidate_rows: 2, non_empty_cells: 11 });
    expect(scores[1].score).toBe(0);
    expect(scores[2].non_empty_cells).toBe(2);
  });

  it("does not favour a sheet named Track and accepts a non-first tracker sheet", () => {
    const fakeTrack = sheet("Track", [["nothing here"]]);
    const scores = detectTrackerSheets(wb(fakeTrack, tracker));
    expect(scores[0].name).toBe("2026 Invoices");
    expect(scores[1]).toMatchObject({ name: "Track", score: 0 });
  });
});

// ---------------------------------------------------------------- planning

describe("planTrackerImport", () => {
  const tracker = sheet("2026 Invoices", [
    HEADER,
    [d("2026-01-05"), 5875, "2026001", d("2026-03-25"), null],
    [d("2026-01-20"), 4500, "2026002", d("2026-03-25"), 10375],
    [d("2026-02-02"), "$2,340", "2026003", null, null],
  ]);

  it("defaults to the single highest-scoring sheet even when it is not first", async () => {
    const other = sheet("Sheet1", [["just notes"]]);
    const plan = await planTrackerImport(repos, wb(other, tracker), opts());
    expect(plan.rows.map((r) => r.sheet)).toEqual(Array(3).fill("2026 Invoices"));
    expect(plan.warnings.some((w) => w.includes("Sheet1") && w.includes("1"))).toBe(true);
    expect(plan.rows[2]).toMatchObject({
      status: "new",
      amount_cents: 234000,
      number: "2026003",
      invoice_date: "2026-02-02",
      paid_date: null,
    });
  });

  it("falls back to the first sheet with a warning when no sheet looks like a tracker", async () => {
    const a = sheet("A", [["x"]]);
    const b = sheet("B", [["y"]]);
    const plan = await planTrackerImport(repos, wb(a, b), opts());
    expect(plan.warnings).toContain("no tracker-like rows found");
    expect(plan.unparsed_cells.map((c) => c.sheet)).toEqual(["A"]);
  });

  it("plans no new rows when the header names no amount column, warns, and conserves cells", async () => {
    const s = sheet("S", [
      ["Invoice #", "Date", "Deposit"],
      ["N1", d("2026-01-05"), 500],
      ["N2", d("2026-01-06"), 600],
    ]);
    const plan = await planTrackerImport(repos, wb(s), opts());
    expect(plan.rows.filter((r) => r.status === "new")).toHaveLength(0);
    expect(plan.rows.map((r) => r.status)).toEqual(["unparsed", "unparsed"]);
    expect(plan.warnings.some((w) => w.includes("amount"))).toBe(true);
    const fieldCells = plan.rows.reduce(
      (n, r) =>
        n +
        [r.invoice_date, r.amount_cents, r.number, r.paid_date, r.deposit_cents].filter(
          (x) => x !== null,
        ).length,
      0,
    );
    expect(fieldCells + plan.header_cells.length + plan.unparsed_cells.length).toBe(s.cells.length);
  });

  it("rejects a caller column_map that reuses a column", async () => {
    const s = sheet("S", [[d("2026-01-05"), 100, "U1"]]);
    await expect(
      planTrackerImport(
        repos,
        wb(s),
        opts({
          sheets: [
            {
              name: "S",
              column_map: {
                invoice_date: 0,
                amount: 1,
                number: 1,
                paid_date: null,
                deposit_amount: null,
              },
            },
          ],
        }),
      ),
    ).rejects.toThrow(ValidationError);
  });

  it("reports 1-based row numbers in warnings", async () => {
    const a = sheet("A", [HEADER, [d("2025-05-05"), 100, "X1", null, null]]);
    const b = sheet("B", [[d("2026-01-01"), 250, "X1"]]);
    const plan = await planTrackerImport(
      repos,
      wb(a, b),
      opts({ sheets: [{ name: "A" }, { name: "B" }] }),
    );
    expect(
      plan.warnings.some((w) => w.includes('sheet "A" row 2') && w.includes("row 1 duplicates")),
    ).toBe(true);
  });

  it("rejects a requested sheet that does not exist", async () => {
    await expect(
      planTrackerImport(repos, wb(tracker), opts({ sheets: [{ name: "nope" }] })),
    ).rejects.toThrow(ValidationError);
  });

  it("parses amounts to integer cents without floats and dates from isoDate, text and serials", async () => {
    const s = sheet("S", [
      [d("2026-01-05"), "1,950.50", "A1", null, null],
      ["1/9/2026", "5875", "A2", null, null],
      ["2026-02-03", 100, "A3", null, null],
      [46017, "$2,340", "A4", null, null],
      [d("2026-01-05"), "12.3", "A5", null, null],
    ]);
    const plan = await planTrackerImport(repos, wb(s), opts());
    expect(plan.rows.map((r) => [r.amount_cents, r.invoice_date])).toEqual([
      [195050, "2026-01-05"],
      [587500, "2026-01-09"],
      [10000, "2026-02-03"],
      [234000, "2025-12-26"],
      [1230, "2026-01-05"],
    ]);
    for (const r of plan.rows) expect(Number.isInteger(r.amount_cents)).toBe(true);
  });

  it("keeps invoice numbers verbatim (legacy 7-digit and text numbers)", async () => {
    const s = sheet("S", [[d("2026-01-05"), 100, 2026010, null, null]]);
    const plan = await planTrackerImport(repos, wb(s), opts());
    expect(plan.rows[0].number).toBe("2026010");
  });

  it("classifies unparsed cells with reasons and conserves every cell per sheet", async () => {
    const s = sheet("2026 Invoices", [
      ["Invoice tracker 2026"], // before header
      HEADER,
      [d("2026-01-05"), 5875, "2026001", d("2026-03-25"), 5875], // ok
      [d("2026-01-06"), null, "2026002", null, null], // missing amount
      ["not a date", 100, "2026003", null, null], // bad date
      [d("2026-01-07"), "abc", "2026004", null, null], // bad amount
      [d("2026-01-08"), 100, "2026005", null, null, "stray note"], // extra column
      ["Total", { f: "SUM(B3:B8)", v: 6075 }], // summary
      [null, { f: "subtotal(B3:B4)", v: 1 }], // summary by formula only
      ["Unpaid", 100],
      [d("2026-01-09"), 100, null], // missing number
      [d("2026-01-10"), 100, "2026006", "oops", null], // bad paid date
    ]);
    const plan = await planTrackerImport(repos, wb(s), opts());
    const reasons = new Map<string, number>();
    for (const c of plan.unparsed_cells) reasons.set(c.reason, (reasons.get(c.reason) ?? 0) + 1);
    expect(reasons.get("summary_row")).toBe(5); // Total+SUM, subtotal, Unpaid+100
    expect(reasons.get("missing_required")).toBeGreaterThanOrEqual(2);
    expect(reasons.get("bad_date")).toBe(2);
    expect(reasons.get("bad_amount")).toBe(1);
    expect(reasons.get("extra_column")).toBe(1);
    expect(plan.unparsed_cells.find((c) => c.reason === "extra_column")).toMatchObject({
      row: 6,
      col: 5,
      text: "stray note",
    });
    expect(plan.header_cells).toHaveLength(5);
    expect(plan.rows.filter((r) => r.status === "new").map((r) => r.number)).toEqual([
      "2026001",
      "2026005",
    ]);
    expect(plan.rows.filter((r) => r.status === "unparsed").length).toBeGreaterThanOrEqual(5);

    const fieldCells = plan.rows.reduce(
      (n, r) =>
        n +
        [r.invoice_date, r.amount_cents, r.number, r.paid_date, r.deposit_cents].filter(
          (x) => x !== null,
        ).length,
      0,
    );
    const nonEmpty = s.cells.filter((c) => c.text.trim() !== "" || c.formula !== null).length;
    expect(fieldCells + plan.header_cells.length + plan.unparsed_cells.length).toBe(nonEmpty);
    // every unparsed/header cell points at a real cell of the sheet
    for (const c of [...plan.unparsed_cells, ...plan.header_cells]) {
      expect(s.cells.some((x) => x.row === c.row && x.col === c.col)).toBe(true);
    }
  });

  it("matches summary formulas with or without a leading '=' and text total/year/unpaid", async () => {
    const s = sheet("S", [
      [d("2026-01-05"), 100, "N1"],
      [null, { f: "=SUM(B1:B1)" }],
      ["Year 2026", 100],
      ["TOTAL UNPAID", 5],
    ]);
    const plan = await planTrackerImport(repos, wb(s), opts());
    expect(plan.rows).toHaveLength(1);
    expect(plan.unparsed_cells.every((c) => c.reason === "summary_row")).toBe(true);
    expect(plan.unparsed_cells).toHaveLength(5);
  });

  it("does not treat a data row as a summary because a description mentions total", async () => {
    const s = sheet("S", [
      ["Invoice Date", "Amount", "Invoice #", "Paid Date", "Deposit", "Description"],
      [d("2026-01-05"), 100, "N1", null, null, "Total site rebuild"],
      ["TOTAL", 100],
    ]);
    const plan = await planTrackerImport(repos, wb(s), opts());
    expect(plan.rows).toHaveLength(1);
    expect(plan.rows[0]).toMatchObject({ number: "N1", status: "new" });
    expect(plan.unparsed_cells.filter((c) => c.reason === "summary_row")).toHaveLength(2);
    expect(plan.unparsed_cells.some((c) => c.text === "Total site rebuild")).toBe(true);
    expect(plan.unparsed_cells.find((c) => c.text === "Total site rebuild")?.reason).toBe(
      "extra_column",
    );
  });

  it("classifies a summary row whose label is not the first non-empty cell", async () => {
    const s = sheet("S", [
      [d("2026-01-05"), 100, "N1"],
      [null, 100, null, null, null, "Total"],
      [null, 100, "Unpaid"],
    ]);
    const plan = await planTrackerImport(repos, wb(s), opts());
    expect(plan.rows).toHaveLength(1);
    expect(plan.rows[0].number).toBe("N1");
    expect(plan.unparsed_cells.filter((c) => c.reason === "summary_row")).toHaveLength(4);
  });

  it("detects the header row even when a column title is a numeric year", () => {
    const s = sheet("S", [
      ["Invoice Date", "Amount", "Invoice #", 2024],
      [d("2024-01-05"), 100, "N1"],
    ]);
    expect(detectColumnMap(s).header_row).toBe(0);
  });

  it("parses float-text amounts cents-exactly and rejects sub-cent precision", async () => {
    const s = sheet("S", [
      [d("2026-01-05"), "12.5", "F1"],
      [d("2026-01-06"), "12.345", "F2"],
    ]);
    const plan = await planTrackerImport(repos, wb(s), opts());
    expect(plan.rows[0]).toMatchObject({ amount_cents: 1250, status: "new" });
    expect(plan.rows[1].status).toBe("unparsed");
    expect(plan.unparsed_cells.find((c) => c.text === "12.345")?.reason).toBe("bad_amount");
  });

  it("still groups the deposit of a year-excluded row with its same-day paid rows", async () => {
    const s = sheet("S", [
      HEADER,
      [d("2025-12-20"), 100, "X1", d("2026-01-10"), null],
      [d("2026-01-02"), 200, "X2", d("2026-01-10"), 300],
    ]);
    const plan = await planTrackerImport(repos, wb(s), opts({ year: 2026 }));
    expect(plan.rows.map((r) => r.status)).toEqual(["excluded_year", "new"]);
    expect(plan.groups).toHaveLength(1);
    expect(plan.groups[0]).toMatchObject({
      invoices_sum_cents: 30000,
      deposit_cents: 30000,
      mismatch: false,
    });
    expect(plan.groups[0].row_refs).toHaveLength(2);
    expect(plan.rows.every((r) => r.group_id === plan.groups[0].id)).toBe(true);
  });

  it("creates no group for year-excluded rows alone", async () => {
    const s = sheet("S", [HEADER, [d("2025-12-20"), 100, "X1", d("2026-01-10"), 100]]);
    const plan = await planTrackerImport(repos, wb(s), opts({ year: 2026 }));
    expect(plan.groups).toEqual([]);
  });

  it("applies the year filter (default current year, null = all) before status new", async () => {
    const s = sheet("S", [
      [d("2025-12-30"), 100, "O1"],
      [d("2026-01-02"), 200, "N1"],
    ]);
    const y2026 = await planTrackerImport(repos, wb(s), opts({ year: 2026 }));
    expect(y2026.rows.map((r) => r.status)).toEqual(["excluded_year", "new"]);
    const all = await planTrackerImport(repos, wb(s), opts({ year: null }));
    expect(all.rows.map((r) => r.status)).toEqual(["new", "new"]);
    const dflt = await planTrackerImport(repos, wb(s), {
      business_id: biz.id,
      customer_id: cust.id,
    });
    const cur = new Date().getFullYear();
    expect(dflt.rows.map((r) => r.status)).toEqual(
      [2025, 2026].map((y) => (y === cur ? "new" : "excluded_year")),
    );
  });

  it("marks numbers already imported for the business as duplicate", async () => {
    const s = sheet("S", [
      [d("2026-01-02"), 200, "D1"],
      [d("2026-01-03"), 300, "D2"],
    ]);
    const first = await planTrackerImport(repos, wb(s), opts());
    await commitTrackerImport(repos, first);
    const again = await planTrackerImport(repos, wb(s), opts());
    expect(again.rows.map((r) => r.status)).toEqual(["duplicate", "duplicate"]);
    expect(again.groups).toEqual([]);
  });

  it("plans several selected sheets together with per-sheet maps and cross-sheet duplicates", async () => {
    const a = sheet("2025", [HEADER, [d("2025-05-05"), 100, "X1", null, null]]);
    // second sheet uses a custom column order and no header
    const b = sheet("2026", [
      ["X1", d("2026-01-01"), 250],
      ["X2", d("2026-01-02"), 350],
    ]);
    const plan = await planTrackerImport(
      repos,
      wb(a, b),
      opts({
        sheets: [
          { name: "2025" },
          {
            name: "2026",
            column_map: {
              number: 0,
              invoice_date: 1,
              amount: 2,
              paid_date: null,
              deposit_amount: null,
            },
          },
        ],
      }),
    );
    expect(plan.rows.map((r) => [r.sheet, r.number, r.status])).toEqual([
      ["2025", "X1", "new"],
      ["2026", "X1", "duplicate"],
      ["2026", "X2", "new"],
    ]);
    expect(plan.rows[1].duplicate_of).toBe(1);
    expect(plan.warnings.some((w) => w.includes("X1") && w.includes("2025"))).toBe(true);
  });

  it("groups paid rows by paid date and sums deposit cells; flags mismatch and missing deposit", async () => {
    const s = sheet("S", [
      HEADER,
      [d("2026-01-05"), 5875, "G1", d("2026-03-25"), null],
      [d("2026-01-20"), 4500, "G2", d("2026-03-25"), 10375],
      [d("2026-02-01"), 1000, "G3", d("2026-04-01"), 900],
      [d("2026-02-02"), 2000, "G4", d("2026-05-01"), null],
      [d("2026-02-03"), 3000, "G5", null, null],
    ]);
    const plan = await planTrackerImport(repos, wb(s), opts());
    expect(plan.groups.map((g) => g.paid_date)).toEqual(["2026-03-25", "2026-04-01", "2026-05-01"]);
    const [g1, g2, g3] = plan.groups;
    expect(g1).toMatchObject({
      invoices_sum_cents: 1037500,
      deposit_cents: 1037500,
      mismatch: false,
      proposed_transaction_id: null,
    });
    expect(g1.row_refs).toHaveLength(2);
    expect(g2).toMatchObject({ invoices_sum_cents: 100000, deposit_cents: 90000, mismatch: true });
    expect(g3).toMatchObject({ invoices_sum_cents: 200000, deposit_cents: 200000, mismatch: true });
    expect(plan.rows.filter((r) => r.group_id === g1.id)).toHaveLength(2);
    expect(plan.rows[4].group_id).toBeNull();
  });

  it("sums several deposit cells in one group", async () => {
    const s = sheet("S", [
      [d("2026-01-05"), 100, "H1", d("2026-03-25"), 60],
      [d("2026-01-06"), 100, "H2", d("2026-03-25"), 140],
    ]);
    const plan = await planTrackerImport(repos, wb(s), opts());
    expect(plan.groups[0]).toMatchObject({ deposit_cents: 20000, mismatch: false });
  });

  it("proposes the closest unignored ledger deposit within ±7 days, lowest id on ties", async () => {
    await setDepositAccounts(repos, biz.id, [checking]);
    const far = await ledgerDeposit("2026-03-18", 10000); // 7 days before: in window
    const near = await ledgerDeposit("2026-03-26", 10000); // 1 day after: closest
    const tie = await ledgerDeposit("2026-03-24", 10000); // 1 day before: ties with near, lower... higher id
    await ledgerDeposit("2026-04-10", 10000); // 16 days: outside window
    await ledgerDeposit("2026-03-25", 9999); // wrong amount
    const ign = await ledgerDeposit("2026-03-25", 10000);
    await ignoreDeposit(repos, ign);
    const s = sheet("S", [[d("2026-01-05"), 100, "P1", d("2026-03-25"), null]]);
    const plan = await planTrackerImport(repos, wb(s), opts());
    expect(plan.groups[0].candidate_transaction_ids).toEqual([near, tie, far]);
    expect(plan.groups[0].proposed_transaction_id).toBe(near);
  });

  it("does not propose a deposit outside ±7 days, with a different amount, or ignored/exhausted", async () => {
    await setDepositAccounts(repos, biz.id, [checking]);
    await ledgerDeposit("2026-04-02", 10000); // 8 days after
    await ledgerDeposit("2026-03-25", 10001);
    const s = sheet("S", [[d("2026-01-05"), 100, "P1", d("2026-03-25"), null]]);
    const plan = await planTrackerImport(repos, wb(s), opts());
    expect(plan.groups[0].proposed_transaction_id).toBeNull();
    expect(plan.groups[0].candidate_transaction_ids).toEqual([]);
  });

  it("never proposes one deposit for two groups; each group gets its own (multi-group window check)", async () => {
    await setDepositAccounts(repos, biz.id, [checking]);
    const a = await ledgerDeposit("2026-03-25", 10000);
    const b = await ledgerDeposit("2026-03-30", 10000);
    const s = sheet("S", [
      [d("2026-01-05"), 100, "P1", d("2026-03-25"), null],
      [d("2026-01-06"), 100, "P2", d("2026-03-30"), null],
      [d("2026-01-07"), 100, "P3", d("2026-04-30"), null], // far from both
    ]);
    const plan = await planTrackerImport(repos, wb(s), opts());
    expect(plan.groups.map((g) => g.proposed_transaction_id)).toEqual([a, b, null]);
  });

  it("does not propose the same single deposit for two groups of the same amount", async () => {
    await setDepositAccounts(repos, biz.id, [checking]);
    const only = await ledgerDeposit("2026-03-26", 10000);
    const s = sheet("S", [
      [d("2026-01-05"), 100, "Q1", d("2026-03-25"), null],
      [d("2026-01-06"), 100, "Q2", d("2026-03-27"), null],
    ]);
    const plan = await planTrackerImport(repos, wb(s), opts());
    expect(plan.groups.map((g) => g.proposed_transaction_id)).toEqual([only, null]);
  });

  it("still proposes a deposit partly consumed by year-excluded rows for the new rows", async () => {
    await setDepositAccounts(repos, biz.id, [checking]);
    const txn = await ledgerDeposit("2026-01-10", 100000);
    // an earlier link (another invoice) already consumed 600 of the 1000 deposit
    const prior = sheet("P", [[d("2025-11-01"), 600, "Z1", d("2026-01-10"), 600]]);
    const first = await planTrackerImport(repos, wb(prior), opts());
    await commitTrackerImport(repos, first, { acceptGroups: { [first.groups[0].id]: txn } });
    const s = sheet("S", [
      HEADER,
      [d("2025-12-20"), 600, "Y1", d("2026-01-10"), null],
      [d("2026-01-02"), 400, "Y2", d("2026-01-10"), null],
    ]);
    const plan = await planTrackerImport(repos, wb(s), opts({ year: 2026 }));
    expect(plan.rows.map((r) => r.status)).toEqual(["excluded_year", "new"]);
    expect(plan.groups[0].proposed_transaction_id).toBe(txn);
  });

  it("does not propose a deposit smaller than the invoices it would be allocated to", async () => {
    await setDepositAccounts(repos, biz.id, [checking]);
    await ledgerDeposit("2026-03-25", 9000);
    const s = sheet("S", [[d("2026-01-05"), 100, "P1", d("2026-03-25"), 90]]);
    const plan = await planTrackerImport(repos, wb(s), opts());
    expect(plan.groups[0]).toMatchObject({ deposit_cents: 9000, mismatch: true });
    expect(plan.groups[0].proposed_transaction_id).toBeNull();
  });
});

// ---------------------------------------------------------------- commit

describe("commitTrackerImport", () => {
  const YEAR = new Date().getFullYear();
  const sheetFor = () =>
    sheet("2026 Invoices", [
      HEADER,
      [d(`${YEAR}-01-05`), 5875, `${YEAR}001`, d(`${YEAR}-03-25`), null],
      [d(`${YEAR}-01-20`), 4500, `${YEAR}012`, d(`${YEAR}-03-25`), 10375],
      [d(`${YEAR}-02-02`), 2340, `${YEAR}003`, null, null],
      [d(`${YEAR}-02-09`), 1000, `${YEAR}004`, d(`${YEAR}-04-09`), null],
    ]);

  async function proposalSetup() {
    await updateBusiness(repos, biz.id, { number_pattern: "{YYYY}{SEQ:3}" });
    await setDepositAccounts(repos, biz.id, [checking]);
    return ledgerDeposit(`${YEAR}-03-27`, 1037500);
  }

  it("imports invoices as sent tracker_import with source_ref, terms due date and payments", async () => {
    const txn = await proposalSetup();
    const plan = await planTrackerImport(repos, wb(sheetFor()), opts({ year: YEAR }));
    expect(plan.groups[0].proposed_transaction_id).toBe(txn);
    const result = await commitTrackerImport(repos, plan);
    expect(result).toMatchObject({
      imported: 4,
      duplicates: 0,
      payments_linked: 2,
      payments_unlinked: 1,
    });

    const list = await listInvoices(repos, { business_id: biz.id });
    expect(list).toHaveLength(4);
    const inv = list.find((i) => i.number === `${YEAR}001`)!;
    const detail = (await getInvoiceDetail(repos, inv.id))!;
    expect(detail).toMatchObject({
      status: "sent",
      source: "tracker_import",
      source_ref: "2026 Invoices!R2",
      issue_date: `${YEAR}-01-05`,
      sent_at: `${YEAR}-01-05`,
      due_date: `${YEAR}-02-04`, // +30 days
      total_cents: 587500,
      display_status: "paid",
    });
    expect(detail.lines).toHaveLength(1);
    expect(detail.lines[0]).toMatchObject({
      kind: "item",
      description: "Imported from tracker",
      amount_cents: 587500,
    });
    expect(detail.payments[0]).toMatchObject({
      source: "tracker_import",
      amount_cents: 587500,
      paid_date: `${YEAR}-03-25`,
      transaction_id: txn,
    });
  });

  it("imports unpaid rows as open invoices visible in receivables; unlinked payments surface", async () => {
    await proposalSetup();
    const plan = await planTrackerImport(repos, wb(sheetFor()), opts({ year: YEAR }));
    await commitTrackerImport(repos, plan);
    const summary = await receivablesSummary(repos, biz.id, `${YEAR}-12-31`);
    expect(summary.open_count).toBe(1);
    expect(summary.open_cents).toBe(234000);
    expect(summary.unlinked_payment_count).toBe(1);
    expect(summary.unlinked_payment_cents).toBe(100000);
  });

  it("honours acceptGroups overrides (null forces unlinked, an id links)", async () => {
    const txn = await proposalSetup();
    const plan = await planTrackerImport(repos, wb(sheetFor()), opts({ year: YEAR }));
    const g = plan.groups.find((x) => x.proposed_transaction_id === txn)!;
    const result = await commitTrackerImport(repos, plan, { acceptGroups: { [g.id]: null } });
    expect(result.payments_linked).toBe(0);
    expect(result.payments_unlinked).toBe(3);
  });

  it("is idempotent: re-running the same commit imports 0 new invoices and 0 payments", async () => {
    await proposalSetup();
    const plan = await planTrackerImport(repos, wb(sheetFor()), opts({ year: YEAR }));
    await commitTrackerImport(repos, plan);
    const again = await commitTrackerImport(repos, plan);
    expect(again).toMatchObject({
      imported: 0,
      duplicates: 4,
      payments_linked: 0,
      payments_unlinked: 0,
    });
    const rows = await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM invoice_payments");
    expect(rows[0].n).toBe(3);
  });

  it("only imports 'new' rows (excluded_year and unparsed rows are skipped)", async () => {
    const s = sheet("S", [
      [d("2020-01-05"), 100, "OLD1"],
      [d(`${YEAR}-01-05`), 200, "NEW1"],
      [d(`${YEAR}-01-06`), "bad", "NEW2"],
    ]);
    const plan = await planTrackerImport(repos, wb(s), opts({ year: YEAR }));
    const result = await commitTrackerImport(repos, plan);
    expect(result.imported).toBe(1);
    const nums = (await listInvoices(repos, { business_id: biz.id })).map((i) => i.number);
    expect(nums).toEqual(["NEW1"]);
  });

  it("raises next_seq to max(seq)+1 for current-year numbers, never lowers it", async () => {
    await proposalSetup();
    const plan = await planTrackerImport(repos, wb(sheetFor()), opts({ year: YEAR }));
    const result = await commitTrackerImport(repos, plan);
    expect(result.next_seq).toBe(13);
    const b = (await getBusiness(repos, biz.id))!;
    expect(b.next_seq).toBe(13);
    expect(b.seq_year).toBe(YEAR);

    // a later import with lower numbers does not lower it
    const s2 = sheet("S", [[d(`${YEAR}-05-05`), 100, `${YEAR}002`]]);
    const plan2 = await planTrackerImport(repos, wb(s2), opts({ year: YEAR }));
    const r2 = await commitTrackerImport(repos, plan2);
    expect(r2.next_seq).toBe(13);
  });

  it("leaves next_seq alone when numbers do not parse under the pattern", async () => {
    const s = sheet("S", [[d(`${YEAR}-05-05`), 100, "LEGACY-9"]]);
    const plan = await planTrackerImport(repos, wb(s), opts({ year: YEAR }));
    const result = await commitTrackerImport(repos, plan);
    expect(result.next_seq).toBe(1);
  });

  it("rolls back everything when a payment cannot be recorded", async () => {
    await setDepositAccounts(repos, biz.id, [checking]);
    const txn = await ledgerDeposit(`${YEAR}-03-25`, 5000);
    const s = sheet("S", [[d(`${YEAR}-01-05`), 100, "R1", d(`${YEAR}-03-25`), null]]);
    const plan = await planTrackerImport(repos, wb(s), opts({ year: YEAR }));
    // forcing a link to a deposit that is too small must fail atomically
    await expect(
      commitTrackerImport(repos, plan, { acceptGroups: { [plan.groups[0].id]: txn } }),
    ).rejects.toThrow();
    expect(await listInvoices(repos, { business_id: biz.id })).toHaveLength(0);
  });

  it("rejects a plan that does not carry its business and customer", async () => {
    const s = sheet("S", [[d(`${YEAR}-01-05`), 100, "Z1"]]);
    const plan = await planTrackerImport(repos, wb(s), opts());
    const stripped = { ...plan } as Record<string, unknown>;
    delete stripped.business_id;
    await expect(commitTrackerImport(repos, stripped as never)).rejects.toThrow(ValidationError);
  });
});
