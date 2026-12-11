import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ValidationError,
  commitInvoiceXlsxImport,
  createBusiness,
  createCustomer,
  getBusiness,
  getInvoiceDetail,
  planInvoiceXlsxImport,
  planInvoiceXlsxImportBatch,
  raiseNextSeq,
  updateBusiness,
  type Business,
  type Customer,
  type InvoiceXlsxFilePlan,
  type Repositories,
  type TrackerCell,
  type TrackerSheet,
  type TrackerWorkbook,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

// ---------------------------------------------------------------- synthetic workbook builders

type V = string | number | null | { date: string } | { err: string };
type Cells = Record<string, V>; // key "row,col" (0-based)

function cellsToSheet(name: string, cells: Cells): TrackerSheet {
  const out: TrackerCell[] = [];
  for (const [k, v] of Object.entries(cells)) {
    if (v === null) continue;
    const [row, col] = k.split(",").map(Number);
    const base = { row, col, isoDate: null, formula: null };
    if (typeof v === "string") out.push({ ...base, kind: "string", text: v });
    else if (typeof v === "number") out.push({ ...base, kind: "number", text: String(v) });
    else if ("date" in v) out.push({ ...base, kind: "date", text: "46000", isoDate: v.date });
    else out.push({ ...base, kind: "error", text: v.err });
  }
  return { name, cells: out };
}

function wb(...sheets: TrackerSheet[]): TrackerWorkbook {
  return { fileSha256: "0".repeat(64), sheets };
}

interface Opts {
  number?: V;
  date?: V;
  ext?: V;
  company?: V;
  total?: V;
  lines?: V[][]; // [date, description, hours, amount]
  extra?: Cells;
}

const L_ISO = (s: string): V => ({ date: s });

function invoiceCells(o: Opts = {}): Cells {
  const lines = o.lines ?? [
    [L_ISO("2026-03-02"), "Consulting", 2.5, 250],
    [L_ISO("2026-03-09"), "Review", 5, 500],
    [L_ISO("2026-03-16"), "Planning", 5, 500],
  ];
  const c: Cells = {
    "2,1": "Acme Consulting",
    "2,3": "Invoice Date:",
    "2,4": o.date === undefined ? L_ISO("2026-03-31") : o.date,
    "3,3": "Invoice #:",
    "3,4": o.number === undefined ? 20260012 : o.number,
    "4,3": "Customer ID:",
    "4,4": o.ext === undefined ? "ACME" : o.ext,
    "5,2": "billing@globex.test",
    "6,2": o.company === undefined ? "Globex Corp" : o.company,
    "7,2": "1 Main St",
    "8,2": "Springfield",
    "9,2": "555-0100",
    "6,3": "Period Start:",
    "6,4": L_ISO("2026-03-01"),
    "7,3": "Period End:",
    "7,4": L_ISO("2026-03-31"),
    "8,3": "Rate:",
    "8,4": "$100.00",
    "11,1": "Date",
    "11,2": "Description",
    "11,3": "Hours",
    "11,4": "Amount",
  };
  lines.forEach((l, i) => {
    l.forEach((v, j) => {
      c[`${12 + i},${1 + j}`] = v;
    });
  });
  const after = 12 + lines.length;
  const sumHours = 12.5;
  c[`${after},2`] = "Total Hours:";
  c[`${after},3`] = sumHours;
  c[`${after + 1},3`] = "Total:";
  const total = o.total === undefined ? 125000 / 100 : o.total;
  c[`${after + 1},4`] = total;
  c["21,4"] = total;
  return { ...c, ...(o.extra ?? {}) };
}

const book = (o: Opts = {}, ...more: TrackerSheet[]): TrackerWorkbook =>
  wb(cellsToSheet("Invoice", invoiceCells(o)), ...more);

function nonEmpty(w: TrackerWorkbook): number {
  return w.sheets.reduce((n, s) => n + s.cells.filter((c) => c.text.trim() !== "").length, 0);
}

function expectConserved(w: TrackerWorkbook, plan: InvoiceXlsxFilePlan): void {
  expect(plan.fields.length + plan.unparsed_cells.length).toBe(nonEmpty(w));
  const seen = new Set<string>();
  for (const f of plan.fields) seen.add(`${f.row},${f.col}`);
  const dup = plan.unparsed_cells.filter(
    (u) => plan.fields.some((f) => f.row === u.row && f.col === u.col) && u.sheet === plan.sheet,
  );
  expect(dup).toEqual([]);
}

let t: TestDb;
let repos: Repositories;
let biz: Business;
let acme: Customer;

beforeEach(async () => {
  t = openTestDb();
  repos = t.repos;
  biz = await createBusiness(repos, { name: "Acme Consulting", payment_terms_days: 30 });
  acme = await createCustomer(repos, {
    business_id: biz.id,
    name: "Globex",
    company: "Globex Corp",
    external_id: "ACME",
  });
});
afterEach(() => t.close());

const plan = (w: TrackerWorkbook, extra: Record<string, unknown> = {}) =>
  planInvoiceXlsxImport(repos, w, { businessId: biz.id, sourcePath: "a.xlsx", ...extra });

// ---------------------------------------------------------------- planning

describe("planInvoiceXlsxImport", () => {
  it("plans the default layout into a new invoice (AC1)", async () => {
    const w = book();
    const p = await plan(w);
    expect(p.status).toBe("new");
    expect(p.number).toBe("20260012");
    expect(p.issue_date).toBe("2026-03-31");
    expect(p.period_start).toBe("2026-03-01");
    expect(p.hourly_rate_cents).toBe(10000);
    expect(p.lines.filter((l) => l.status === "ok")).toHaveLength(3);
    expect(p.lines[0].unit_price_cents).toBe(10000);
    expect(p.lines_total_cents).toBe(125000);
    expect(p.total_cents).toBe(125000);
    expect(p.total_mismatch).toBe(false);
    expect(p.customer_id).toBe(acme.id);
    expect(p.customer_match).toBe("external_id");
    expect(p.file_sha256).toBe("0".repeat(64));
    expect(p.sheet).toBe("Invoice");
    expectConserved(w, p);
  });

  it("accounts for every cell, including hostile variants (AC2)", async () => {
    const variants: TrackerWorkbook[] = [
      book(),
      book({ extra: { "29,7": "stray note" } }),
      book({}, cellsToSheet("Other", { "0,0": "a", "0,1": "b", "1,0": 3, "1,1": "d" })),
      book({ extra: { "13,5": { err: "#DIV/0!" } } }),
      book({ extra: { "11,7": "NOTE: paid by check" } }),
    ];
    for (const w of variants) expectConserved(w, await plan(w));

    const stray = await plan(variants[1]);
    expect(stray.unparsed_cells.find((u) => u.text === "stray note")?.reason).toBeTruthy();
    const other = await plan(variants[2]);
    expect(other.unparsed_cells.filter((u) => u.sheet === "Other")).toHaveLength(4);
    expect(other.unparsed_cells.every((u) => u.reason !== "")).toBe(true);
    const note = await plan(variants[4]);
    expect(note.unparsed_cells.find((u) => u.text === "NOTE: paid by check")?.reason).toBeTruthy();
    expect(note.fields.some((f) => f.text === "NOTE: paid by check")).toBe(false);
    const err = await plan(variants[3]);
    expect(err.unparsed_cells.find((u) => u.text === "#DIV/0!")?.reason).toBeTruthy();
  });

  it("keeps the number verbatim (AC3)", async () => {
    expect((await plan(book({ number: "INV-0007 " }))).number).toBe("INV-0007");
    expect((await plan(book({ number: 20260012 }))).number).toBe("20260012");
    const w = book({ number: 12.5 });
    const p = await plan(w);
    expect(p.number).toBeNull();
    expect(p.status).toBe("unparsed");
    expect(p.unparsed_cells.some((u) => u.text === "12.5" && u.row === 3)).toBe(true);
    expectConserved(w, p);
  });

  it("derives hourly vs fixed lines and flags bad cells (AC4)", async () => {
    const w = book({
      lines: [
        [L_ISO("2026-03-02"), "Hourly", 2.5, 250],
        [L_ISO("2026-03-03"), "Mismatch", 2, 250],
        [L_ISO("2026-03-04"), "Bad hours", "n/a", 100],
        [L_ISO("2026-03-05"), "No amount", null, null],
      ],
      total: 600,
    });
    const p = await plan(w);
    expect(p.lines[0]).toMatchObject({
      unit_price_cents: 10000,
      quantity_milli: 2500,
      status: "ok",
    });
    expect(p.lines[1]).toMatchObject({
      unit_price_cents: null,
      quantity_milli: 2000,
      status: "ok",
    });
    expect(p.warnings.some((x) => x.includes("row 14"))).toBe(true);
    expect(p.lines[2].status).toBe("ok");
    expect(p.lines[2].quantity_milli).toBeNull();
    expect(p.unparsed_cells.some((u) => u.text === "n/a")).toBe(true);
    expect(p.warnings.some((x) => x.includes("row 15"))).toBe(true);
    expect(p.lines[3].status).toBe("unparsed");
    const committed = await commitInvoiceXlsxImport(repos, biz.id, [p]);
    expect((await getInvoiceDetail(repos, committed.created[0].invoice_id))?.lines).toHaveLength(3);
    expectConserved(w, p);
  });

  it("flags a total mismatch as unparsed and never commits it (AC5)", async () => {
    const p = await plan(
      book({
        lines: [
          [L_ISO("2026-03-02"), "A", null, 100],
          [L_ISO("2026-03-03"), "B", null, 200],
        ],
        total: 310,
      }),
    );
    // Σ lines 30000 vs stated 31000
    expect(p.lines_total_cents).toBe(30000);
    expect(p.total_cents).toBe(31000);
    expect(p.total_mismatch).toBe(true);
    expect(p.status).toBe("unparsed");
    expect(p.warnings.some((x) => x.includes("does not match stated total"))).toBe(true);
    const r = await commitInvoiceXlsxImport(repos, biz.id, [p]);
    expect(r.created).toEqual([]);
    expect(r.skipped[0].reason).toBe("unparsed");
    expect(await t.db.select("SELECT id FROM invoices")).toHaveLength(0);
  });

  it("falls back to one synthetic line when only a total is stated (AC6)", async () => {
    const w = book({ lines: [], total: 450 });
    const p = await plan(w);
    const ok = p.lines.filter((l) => l.status === "ok");
    expect(ok).toHaveLength(1);
    expect(ok[0]).toMatchObject({ description: "Imported invoice", amount_cents: 45000 });
    expect(p.warnings.length).toBeGreaterThan(0);
    expect(p.status).toBe("new");
    expectConserved(w, p);
  });

  it("resolves customers by id, company, ambiguity and explicit choice (AC7)", async () => {
    expect((await plan(book({ ext: " acme " }))).customer_match).toBe("external_id");

    const byName = await plan(book({ ext: "UNKNOWN", company: "globex corp" }));
    expect(byName.customer_match).toBe("name");
    expect(byName.customer_id).toBe(acme.id);

    await createCustomer(repos, { business_id: biz.id, name: "Other", company: "Globex Corp" });
    const ambiguous = await plan(book({ ext: "UNKNOWN" }));
    expect(ambiguous.customer_id).toBeNull();
    expect(ambiguous.customer_match).toBe("none");
    expect(ambiguous.status).toBe("needs_customer");
    expect(ambiguous.warnings.some((x) => /ambiguous/.test(x))).toBe(true);

    const given = await plan(book({ ext: "UNKNOWN" }), { customerId: acme.id });
    expect(given.customer_match).toBe("given");
    expect(given.customer_id).toBe(acme.id);

    const other = await createBusiness(repos, { name: "Other Co" });
    const foreign = await createCustomer(repos, { business_id: other.id, name: "Foreign" });
    await expect(plan(book(), { customerId: foreign.id })).rejects.toBeInstanceOf(ValidationError);
    await expect(
      planInvoiceXlsxImport(repos, book(), { businessId: 9999, sourcePath: "x" }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("detects duplicates in the database and within a batch (AC8)", async () => {
    const first = await plan(book());
    await commitInvoiceXlsxImport(repos, biz.id, [first]);
    expect((await plan(book())).status).toBe("duplicate");

    const batch = await planInvoiceXlsxImportBatch(
      repos,
      [
        { sourcePath: "one.xlsx", workbook: book({ number: 20260050 }) },
        { sourcePath: "two.xlsx", workbook: book({ number: 20260050 }) },
        { sourcePath: "empty.xlsx", workbook: wb() },
      ],
      { businessId: biz.id },
    );
    expect(batch.map((p) => p.status)).toEqual(["new", "duplicate", "unparsed"]);
    expect(batch[1].warnings).toContain("duplicate of one.xlsx");
    expect(batch[2].warnings).toContain("no sheets");
  });
});

describe("planInvoiceXlsxImport edge cases", () => {
  it("accepts Excel float noise within 1e-6 of a whole cent and nothing else", async () => {
    const noisy = await plan(
      book({ lines: [[L_ISO("2026-03-02"), "Noisy", null, 110.00000000000001]], total: 110 }),
    );
    expect(noisy.lines[0]).toMatchObject({ status: "ok", amount_cents: 11000 });
    const below = await plan(
      book({ lines: [[L_ISO("2026-03-02"), "Noisy", null, 109.99999999999999]], total: 110 }),
    );
    expect(below.lines[0].amount_cents).toBe(11000);
    const half = await plan(
      book({ lines: [[L_ISO("2026-03-02"), "Half cent", null, 110.005]], total: 110 }),
    );
    expect(half.lines[0].status).toBe("unparsed");
    expect(half.unparsed_cells.some((u) => u.text === "110.005")).toBe(true);
    const str = await plan(
      book({ lines: [[L_ISO("2026-03-02"), "Text", null, "110.00000000000001"]], total: 110 }),
    );
    expect(str.lines[0].status).toBe("unparsed");
  });

  it("plans and commits a negative discount line", async () => {
    const p = await plan(
      book({
        lines: [
          [L_ISO("2026-03-02"), "Work", null, 160],
          [L_ISO("2026-03-03"), "Discount", null, -50],
        ],
        total: 110,
      }),
    );
    expect(p.status).toBe("new");
    expect(p.lines_total_cents).toBe(11000);
    const r = await commitInvoiceXlsxImport(repos, biz.id, [p]);
    const inv = await getInvoiceDetail(repos, r.created[0].invoice_id);
    expect(inv?.total_cents).toBe(11000);
    expect(inv?.lines.map((l) => l.unit_price_cents)).toEqual([16000, -5000]);
  });

  it("marks lines that net to zero or less as unparsed", async () => {
    const p = await plan(
      book({
        lines: [
          [L_ISO("2026-03-02"), "Work", null, 100],
          [L_ISO("2026-03-03"), "Credit", null, -100],
        ],
        total: null,
      }),
    );
    expect(p.lines_total_cents).toBe(0);
    expect(p.status).toBe("unparsed");
    expect(p.warnings).toContain("total must be greater than zero");
  });

  it("marks a period that starts after it ends as unparsed", async () => {
    const p = await plan(book({ extra: { "6,4": L_ISO("2026-04-01") } }));
    expect(p.status).toBe("unparsed");
    expect(p.warnings.some((x) => x.includes("period start is after period end"))).toBe(true);
    const edited = { ...(await plan(book())), period_start: "2026-04-01" };
    const r = await commitInvoiceXlsxImport(repos, biz.id, [edited]);
    expect(r.skipped[0].reason).toBe("unparsed");
  });

  it("marks a later batch file duplicate of an earlier unparsed one", async () => {
    const batch = await planInvoiceXlsxImportBatch(
      repos,
      [
        { sourcePath: "bad.xlsx", workbook: book({ number: 20260077, date: null }) },
        { sourcePath: "later.xlsx", workbook: book({ number: 20260077 }) },
      ],
      { businessId: biz.id },
    );
    expect(batch[0].status).toBe("unparsed");
    expect(batch[1].status).toBe("duplicate");
    expect(batch[1].warnings).toContain("duplicate of bad.xlsx");
  });
});

// ---------------------------------------------------------------- commit

describe("commitInvoiceXlsxImport", () => {
  it("creates issued manual_backfill invoices with the planned lines (AC9)", async () => {
    const p = await plan(
      book({
        lines: [
          [L_ISO("2026-03-02"), "Hourly", 2.5, 250],
          [L_ISO("2026-03-03"), "Mismatch", 2, 250],
        ],
        total: 500,
      }),
    );
    expect(p.status).toBe("new");
    const r = await commitInvoiceXlsxImport(repos, biz.id, [p]);
    expect(r.created).toHaveLength(1);
    expect(r.created[0]).toMatchObject({ number: "20260012", source_path: "a.xlsx" });
    const inv = await getInvoiceDetail(repos, r.created[0].invoice_id);
    expect(inv).toMatchObject({
      number: "20260012",
      source: "manual_backfill",
      status: "sent",
      total_cents: 50000,
      issue_date: "2026-03-31",
      due_date: "2026-04-30",
    });
    expect(inv?.lines.map((l) => l.kind)).toEqual(["hourly", "item"]);
    expect(inv?.lines[1].description).toBe("Mismatch (2 h)");
    expect(inv?.lines[1].unit_price_cents).toBe(25000);
  });

  it("handles customers, late duplicates, hand-edited plans and failures (AC9)", async () => {
    const needs = await plan(book({ number: 20260001, ext: "X", company: "Nobody" }));
    expect(needs.status).toBe("needs_customer");
    const chosen: InvoiceXlsxFilePlan = {
      ...needs,
      customer_id: acme.id,
      source_path: "chosen.xlsx",
    };
    const left: InvoiceXlsxFilePlan = { ...needs, source_path: "left.xlsx", number: "20260002" };
    const late = await plan(book({ number: 20260003 }));
    // the number is inserted between plan and commit
    await commitInvoiceXlsxImport(repos, biz.id, [
      { ...(await plan(book({ number: 20260003 }))), source_path: "racer.xlsx" },
    ]);
    const edited = await plan(book({ number: 20260004 }));
    edited.lines[0].amount_cents = 12.5;
    const good = await plan(book({ number: 20260005 }));
    const r = await commitInvoiceXlsxImport(repos, biz.id, [chosen, left, late, edited, good]);
    expect(r.created.map((c) => c.source_path)).toEqual(["chosen.xlsx", "a.xlsx"]);
    expect(r.created.map((c) => c.number)).toEqual(["20260001", "20260005"]);
    expect(r.skipped.map((s) => [s.source_path, s.reason])).toEqual([
      ["left.xlsx", "no_customer"],
      ["a.xlsx", "duplicate_number"],
      ["a.xlsx", "unparsed"],
    ]);
    const rows = await t.db.select<{ number: string }>(
      "SELECT number FROM invoices WHERE number = '20260004'",
    );
    expect(rows).toEqual([]);
  });

  it("skips a plan that fails inside its transaction without rolling back others", async () => {
    // Trigger: a hand-edited plan whose lines net to zero passes planning-style validation
    // and createDraft, then issueInvoice throws inside the transaction.
    const bad = await plan(book({ number: 20260021 }));
    bad.lines = [
      { ...bad.lines[0], amount_cents: 10000, unit_price_cents: null, quantity_milli: null },
      { ...bad.lines[1], amount_cents: -10000, unit_price_cents: null, quantity_milli: null },
    ];
    bad.total_cents = null;
    bad.lines_total_cents = 0;
    const good = await plan(book({ number: 20260022 }));
    const r = await commitInvoiceXlsxImport(repos, biz.id, [bad, good]);
    expect(r.created.map((c) => c.number)).toEqual(["20260022"]);
    expect(r.skipped).toHaveLength(1);
    expect(r.skipped[0]).toMatchObject({
      source_path: "a.xlsx",
      number: "20260021",
      reason: "unparsed",
    });
    expect(r.skipped[0].message).toBeTruthy();
    expect(await t.db.select("SELECT id FROM invoices WHERE number = '20260021'")).toHaveLength(0);
  });

  it("raises the counter only for the series year and never lowers it (AC10)", async () => {
    await updateBusiness(repos, biz.id, {
      number_pattern: "{YYYY}{SEQ:4}",
      seq_reset_yearly: true,
    });
    await raiseNextSeq(repos, biz.id, 5, 2026);
    const r = await commitInvoiceXlsxImport(repos, biz.id, [
      await plan(book({ number: "20260012" })),
    ]);
    expect(r.next_seq).toBe(13);
    expect((await getBusiness(repos, biz.id))?.next_seq).toBe(13);

    const old = await commitInvoiceXlsxImport(repos, biz.id, [
      await plan(book({ number: "20250099", date: L_ISO("2025-12-30") })),
    ]);
    expect(old.created).toHaveLength(1);
    expect(old.next_seq).toBe(13);

    const nonMatching = await commitInvoiceXlsxImport(repos, biz.id, [
      await plan(book({ number: "INV-7" })),
    ]);
    expect(nonMatching.next_seq).toBe(13);

    const lower = await commitInvoiceXlsxImport(repos, biz.id, [
      await plan(book({ number: "20260003" })),
    ]);
    expect(lower.next_seq).toBe(13);
  });
});
