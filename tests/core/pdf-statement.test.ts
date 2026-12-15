import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  PDF_RENDER_DPI,
  extractPdfStatement,
  isPossibleMissedLine,
  layoutFingerprint,
  pdfBalanceState,
  parsePdfText,
  parseStatementMoney,
  runPdfGate,
  savePdfLayout,
  suggestAccountForPdf,
  type AccountStatement,
  type LedgerAccount,
  type PdfPort,
  type PdfTextDocument,
  type PdfTextPage,
  type PdfTextRun,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

// ---------------------------------------------------------------------------
// Document builders (all coordinates in points, top-left origin)

function run(text: string, x: number, y: number): PdfTextRun {
  return { text, x, y, width: text.length * 6, height: 10, font_size: 10 };
}

function page(index: number, runs: PdfTextRun[]): PdfTextPage {
  return { index, width: 612, height: 792, runs };
}

function doc(pages: PdfTextPage[], hasText = true): PdfTextDocument {
  return { page_count: pages.length, pages, has_text_layer: hasText, sha256: "ab".repeat(32) };
}

const X = { date: 40, desc: 120, debit: 335, credit: 400, bal: 480, amt: 400 };

function bankHeader(y: number): PdfTextRun[] {
  return [
    run("Date", X.date, y),
    run("Description", X.desc, y),
    run("Debit", 330, y),
    run("Credit", X.credit, y),
    run("Balance", X.bal, y),
  ];
}

interface BankRow {
  date: string;
  desc: string;
  debit?: string;
  credit?: string;
  bal?: string;
}

function bankRow(y: number, r: BankRow): PdfTextRun[] {
  const out = [run(r.date, X.date, y), run(r.desc, X.desc, y)];
  if (r.debit) out.push(run(r.debit, X.debit, y));
  if (r.credit) out.push(run(r.credit, X.credit, y));
  if (r.bal) out.push(run(r.bal, X.bal, y));
  return out;
}

const BANK_TOP = (issuer = "First Example Bank", period = "01/01/2024 - 01/31/2024") => [
  run(issuer, 40, 40),
  run(`Statement Period ${period}`, 40, 80),
];

const BANK_ROWS: BankRow[] = [
  { date: "01/05/2024", desc: "COFFEE SHOP", debit: "4.50", bal: "995.50" },
  { date: "01/10/2024", desc: "PAYROLL", credit: "2,000.00", bal: "2,995.50" },
  { date: "01/15/2024", desc: "GROCERY MART", debit: "120.25", bal: "2,875.25" },
];

interface BankOpts {
  rows?: BankRow[];
  opening?: string;
  closing?: string;
  issuer?: string;
  period?: string;
  /** Extra runs added at a fixed y, e.g. noise inside the table. */
  extra?: PdfTextRun[];
}

function bankDoc(o: BankOpts = {}): PdfTextDocument {
  const runs: PdfTextRun[] = [...BANK_TOP(o.issuer, o.period)];
  if (o.period !== "none") {
    // keep period line as built
  }
  runs.push(run("Beginning Balance", X.desc, 120), run(o.opening ?? "1,000.00", X.bal, 120));
  runs.push(...bankHeader(150));
  let y = 170;
  for (const r of o.rows ?? BANK_ROWS) {
    runs.push(...bankRow(y, r));
    y += 20;
  }
  runs.push(...(o.extra ?? []));
  runs.push(run("Ending Balance", X.desc, y + 40), run(o.closing ?? "2,875.25", X.bal, y + 40));
  return doc([page(0, runs)]);
}

function parseOk(d: PdfTextDocument) {
  const out = parsePdfText(d, {});
  if (out.status !== "ok") {
    throw new Error(
      `expected ok, got ${out.status}: ${JSON.stringify(out.gate)} ${JSON.stringify(out.unparsed)}`,
    );
  }
  return out;
}

function failedIds(d: PdfTextDocument): string[] {
  const out = parsePdfText(d, {});
  return (out.gate?.checks ?? []).filter((c) => !c.ok).map((c) => c.id);
}

// ---------------------------------------------------------------------------

describe("parseStatementMoney", () => {
  it.each([
    ["$1,234.56", "bank", 123456],
    ["1234.56", "bank", 123456],
    ["-12.30", "bank", -1230],
    ["12.30-", "bank", -1230],
    ["(12.30)", "bank", -1230],
    ["12.30 CR", "bank", 1230],
    ["12.30DR", "bank", -1230],
    ["0.05", "bank", 5],
    ["12.30", "card", -1230],
    ["-12.30", "card", 1230],
    ["(12.30)", "card", 1230],
    ["12.30CR", "card", 1230],
    ["12.30 DR", "card", -1230],
    ["1,000.00", "card", -100000],
  ] as const)("%s (%s) -> %i", (text, sign, cents) => {
    expect(parseStatementMoney(text, sign)).toBe(cents);
  });

  it.each([
    "",
    "abc",
    "12",
    "12.3",
    "12.345",
    "1,23.45",
    "12.30 XX",
    "--1.00",
    "-1.00CR",
    "$",
    "1.00.00",
  ])("rejects %j", (text) => {
    expect(parseStatementMoney(text, "bank")).toBeNull();
  });

  it("never goes through floats for big values", () => {
    expect(parseStatementMoney("90,071,992,547,410.00", "bank")).toBeNull();
    expect(parseStatementMoney("9,999,999.99", "bank")).toBe(999999999);
  });
});

describe("layoutFingerprint", () => {
  it("is 16 hex chars and stable across different amounts, dates and months", () => {
    const a = layoutFingerprint(bankDoc());
    const b = layoutFingerprint(
      bankDoc({
        rows: [
          { date: "02/09/2024", desc: "COFFEE SHOP", debit: "9.99", bal: "990.01" },
          { date: "02/10/2024", desc: "PAYROLL", credit: "1.00", bal: "991.01" },
          { date: "02/11/2024", desc: "GROCERY MART", debit: "3.33", bal: "987.68" },
        ],
        period: "02/01/2024 - 02/29/2024",
      }),
    );
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(b).toBe(a);
  });

  it("changes with the issuer and ignores text below the top 30% of page 1", () => {
    const a = layoutFingerprint(bankDoc());
    expect(layoutFingerprint(bankDoc({ issuer: "Second Example Credit Union" }))).not.toBe(a);
    const low = bankDoc();
    low.pages[0].runs.push(run("zebra", 40, 700));
    expect(layoutFingerprint(low)).toBe(a);
  });
});

describe("bank layout with debit, credit and balance columns", () => {
  it("parses exact lines, balances, period and keys", () => {
    const out = parseOk(bankDoc());
    const s = out.statement;
    expect(s.period_start).toBe("2024-01-01");
    expect(s.period_end).toBe("2024-01-31");
    expect(s.ledger_balance).toEqual({ amount_cents: 287525, date: "2024-01-31" });
    expect(s.opening_balance).toEqual({ amount_cents: 100000, date: "2024-01-01" });
    expect(s.lines.map((l) => [l.date, l.amount_cents, l.payee])).toEqual([
      ["2024-01-05", -450, "COFFEE SHOP"],
      ["2024-01-10", 200000, "PAYROLL"],
      ["2024-01-15", -12025, "GROCERY MART"],
    ]);
    expect(s.lines.map((l) => l.line_key)).toEqual([
      expect.stringMatching(/^pdf:2024-01-05:-450:[0-9a-f]{8}:0$/),
      expect.stringMatching(/^pdf:2024-01-10:200000:[0-9a-f]{8}:0$/),
      expect.stringMatching(/^pdf:2024-01-15:-12025:[0-9a-f]{8}:0$/),
    ]);
    expect(out.gate.checks.map((c) => [c.id, c.ok])).toEqual([
      ["balance_equation", true],
      ["running_balance", true],
      ["coverage", true],
      ["period", true],
    ]);
    expect(out.layout.sign).toBe("bank");
    expect(out.method).toBe("text");
    expect(out.content_hash).toBe("ab".repeat(32));
    expect(s.unparsed).toEqual([]);
  });

  it("classifies every run: classified_runs equals the number of runs", () => {
    const d = bankDoc();
    const out = parseOk(d);
    expect(out.classified_runs).toBe(d.pages[0].runs.length);
  });

  it("keys are stable across re-parses and count identical rows", () => {
    const dup: BankRow = { date: "01/05/2024", desc: "COFFEE SHOP", debit: "4.50" };
    const d = bankDoc({ rows: [dup, dup], closing: "991.00" });
    const a = parseOk(d).statement.lines.map((l) => l.line_key);
    const b = parseOk(d).statement.lines.map((l) => l.line_key);
    expect(a).toEqual(b);
    expect(a[0].endsWith(":0")).toBe(true);
    expect(a[1].endsWith(":1")).toBe(true);
    expect(a[0].slice(0, -2)).toBe(a[1].slice(0, -2));
  });

  it("joins multi-line descriptions as continuations", () => {
    const d = bankDoc();
    d.pages[0].runs.push(run("STORE 42 DOWNTOWN", X.desc, 222));
    const out = parseOk(d);
    expect(out.statement.lines[2].payee).toBe("GROCERY MART STORE 42 DOWNTOWN");
    expect(out.statement.lines).toHaveLength(3);
    expect(out.statement.unparsed).toEqual([]);
  });

  it("surfaces harmless unparsed text without failing the gate", () => {
    const out = parseOk(bankDoc({ extra: [run("Interest rate is variable", X.desc, 255)] }));
    expect(out.statement.unparsed).toHaveLength(1);
    expect(out.statement.unparsed[0]).toMatchObject({
      raw: "Interest rate is variable",
      location: "page 1, line 8",
    });
    expect(out.gate.ok).toBe(true);
    expect(out.unparsed).toEqual(out.statement.unparsed);
  });

  it("treats opening/closing/period text outside the table as outside, not unparsed", () => {
    const d = bankDoc();
    d.pages[0].runs.unshift(run("Welcome to online banking", 40, 20));
    const out = parseOk(d);
    expect(out.statement.unparsed).toEqual([]);
  });
});

describe("bank layout with one signed amount column", () => {
  function singleDoc(rows: [string, string, string][], closing: string): PdfTextDocument {
    const runs: PdfTextRun[] = [
      run("Simple Savings Union", 40, 40),
      run("Statement Period 03/01/2024 - 03/31/2024", 40, 80),
      run("Opening Balance", X.desc, 120),
      run("500.00", X.bal, 120),
      run("Date", X.date, 150),
      run("Description", X.desc, 150),
      run("Amount", X.amt, 150),
    ];
    rows.forEach(([d, desc, amt], i) => {
      runs.push(
        run(d, X.date, 170 + i * 20),
        run(desc, X.desc, 170 + i * 20),
        run(amt, X.amt, 170 + i * 20),
      );
    });
    runs.push(run("Closing Balance", X.desc, 300), run(closing, X.bal, 300));
    return doc([page(0, runs)]);
  }

  it("keeps the written sign", () => {
    const out = parseOk(
      singleDoc(
        [
          ["03/02/2024", "RENT", "-300.00"],
          ["03/03/2024", "REFUND", "25.00"],
          ["03/04/2024", "FEE", "(5.00)"],
          ["03/05/2024", "TAX", "7.00-"],
        ],
        "213.00",
      ),
    );
    expect(out.statement.lines.map((l) => l.amount_cents)).toEqual([-30000, 2500, -500, -700]);
    expect(out.layout.columns.amount).not.toBeNull();
    expect(out.layout.columns.debit).toBeNull();
  });

  it("surfaces an unreadable amount and an unreadable date as unparsed", () => {
    const d = singleDoc(
      [
        ["03/02/2024", "RENT", "-300.00"],
        ["03/03/2024", "GARBLED", "12.3x"],
        ["13/45/2024", "BADDATE", "1.00"],
      ],
      "200.00",
    );
    const out = parsePdfText(d, {});
    expect(out.statement?.lines).toHaveLength(1);
    expect(out.unparsed.map((u) => u.reason)).toEqual([
      'unreadable amount "12.3x"',
      'unreadable date "13/45/2024"',
    ]);
    expect(out.status).toBe("gate_failed");
    expect(out.gate?.checks.find((c) => c.id === "coverage")?.ok).toBe(false);
  });
});

describe("card layout", () => {
  function cardDoc(closing = "450.00"): PdfTextDocument {
    const runs: PdfTextRun[] = [
      run("Example Rewards Card", 40, 40),
      run("Credit Card Statement", 40, 60),
      run("Statement Period 12/16/2023 - 01/15/2024", 40, 80),
      run("Previous Balance", X.desc, 120),
      run("500.00", X.bal, 120),
      run("Date", X.date, 150),
      run("Description", X.desc, 150),
      run("Amount", X.amt, 150),
      run("12/20", X.date, 170),
      run("HARDWARE STORE", X.desc, 170),
      run("50.00", X.amt, 170),
      run("01/05", X.date, 190),
      run("PAYMENT THANK YOU", X.desc, 190),
      run("100.00CR", X.amt, 190),
      run("New Balance", X.desc, 230),
      run(closing, X.bal, 230),
    ];
    return doc([page(0, runs)]);
  }

  it("signs charges negative, CR payments positive and infers years across the rollover", () => {
    const out = parseOk(cardDoc());
    expect(out.layout.sign).toBe("card");
    expect(out.statement.lines.map((l) => [l.date, l.amount_cents])).toEqual([
      ["2023-12-20", -5000],
      ["2024-01-05", 10000],
    ]);
    expect(out.statement.period_start).toBe("2023-12-16");
    expect(out.statement.period_end).toBe("2024-01-15");
    expect(out.statement.ledger_balance).toEqual({ amount_cents: -45000, date: "2024-01-15" });
    expect(out.statement.opening_balance).toEqual({ amount_cents: -50000, date: "2023-12-16" });
  });

  it("card equation is opening minus sum", () => {
    expect(failedIds(cardDoc("451.00"))).toEqual(["balance_equation"]);
  });
});

describe("year inference with MMM D", () => {
  it("places a December date in a January-ending period in the previous year", () => {
    const runs: PdfTextRun[] = [
      run("Mmm Bank", 40, 40),
      run("Statement Period Dec 15, 2023 - Jan 14, 2024", 40, 80),
      run("Beginning Balance", X.desc, 120),
      run("100.00", X.bal, 120),
      run("Date", X.date, 150),
      run("Description", X.desc, 150),
      run("Amount", X.amt, 150),
      run("Dec 28", X.date, 170),
      run("EARLY", X.desc, 170),
      run("-10.00", X.amt, 170),
      run("Jan 3", X.date, 190),
      run("LATE", X.desc, 190),
      run("5.00", X.amt, 190),
      run("Ending Balance", X.desc, 230),
      run("95.00", X.bal, 230),
    ];
    const out = parseOk(doc([page(0, runs)]));
    expect(out.layout.date_format).toBe("MMM D");
    expect(out.statement.lines.map((l) => l.date)).toEqual(["2023-12-28", "2024-01-03"]);
  });

  it("surfaces a month-day date as unparsed when there is no period to infer the year", () => {
    const d = bankDoc({ rows: [{ date: "01/05", desc: "X", debit: "1.00" }], closing: "999.00" });
    d.pages[0].runs = d.pages[0].runs.filter((r) => !r.text.startsWith("Statement Period"));
    const out = parsePdfText(d, {});
    expect(out.statement?.lines).toEqual([]);
    expect(out.unparsed[0].reason).toContain("cannot work out the year");
    expect(out.status).toBe("gate_failed");
  });
});

describe("multi-page statements and out-of-place rows", () => {
  function multi(): PdfTextDocument {
    const p0: PdfTextRun[] = [
      ...BANK_TOP(),
      run("Beginning Balance", X.desc, 120),
      run("1,000.00", X.bal, 120),
      ...bankHeader(150),
      ...bankRow(170, BANK_ROWS[0]),
      run("Page 1 of 2", 280, 740),
      // a transaction row after the page footer
      ...bankRow(765, BANK_ROWS[1]),
    ];
    const p1: PdfTextRun[] = [
      ...bankHeader(60),
      ...bankRow(80, BANK_ROWS[2]),
      // a repeated header between two tables, then a row under it
      ...bankHeader(120),
      ...bankRow(140, { date: "01/20/2024", desc: "LATE FEE", debit: "10.00", bal: "2,865.25" }),
      run("Ending Balance", X.desc, 180),
      run("2,865.25", X.bal, 180),
      run("Page 2 of 2", 280, 740),
    ];
    return doc([page(0, p0), page(1, p1)]);
  }

  it("finds rows after a footer, on later pages and between tables", () => {
    const out = parseOk(multi());
    expect(out.statement.lines.map((l) => l.payee)).toEqual([
      "COFFEE SHOP",
      "PAYROLL",
      "GROCERY MART",
      "LATE FEE",
    ]);
    expect(out.statement.unparsed).toEqual([]);
    expect(out.classified_runs).toBe(multi().pages.reduce((n, p) => n + p.runs.length, 0));
  });

  it("a footer-skip pattern never swallows a real row", () => {
    const out = parseOk(multi());
    expect(out.statement.lines[1].date).toBe("2024-01-10");
  });

  it("surfaces a row-like line outside the detected table band as unparsed and fails coverage", () => {
    const d = multi();
    // a row whose date is in the date band but whose amount sits far right of every band
    d.pages[1].runs.push(run("01/22/2024", X.date, 160), run("MYSTERY", X.desc, 160));
    d.pages[1].runs.push(run("77.77", 560, 160));
    const out = parsePdfText(d, {});
    expect(out.status).toBe("gate_failed");
    expect(out.gate?.checks.find((c) => c.id === "coverage")?.ok).toBe(false);
    expect(out.unparsed.some((u) => u.raw.includes("MYSTERY"))).toBe(true);
  });

  it("shows a carry-forward amount above page 2's repeated header (single amount) and passes", () => {
    const amountHeader = (y: number) => [
      run("Date", X.date, y),
      run("Description", X.desc, y),
      run("Amount", X.amt, y),
    ];
    const p0: PdfTextRun[] = [
      run("Simple Savings Union", 40, 40),
      run("Statement Period 03/01/2024 - 03/31/2024", 40, 80),
      run("Opening Balance", X.desc, 120),
      run("2,000.00", X.bal, 120),
      ...amountHeader(150),
      run("03/02/2024", X.date, 170),
      run("COFFEE", X.desc, 170),
      run("-4.50", X.amt, 170),
    ];
    const p1: PdfTextRun[] = [
      run("Balance forward", X.desc, 30),
      run("1,995.50", X.amt, 30),
      ...amountHeader(60),
      run("03/05/2024", X.date, 80),
      run("GROCERY", X.desc, 80),
      run("-95.50", X.amt, 80),
      run("Closing Balance", X.desc, 120),
      run("1,900.00", X.bal, 120),
    ];
    const out = parseOk(doc([page(0, p0), page(1, p1)]));
    expect(out.statement.lines.map((l) => l.amount_cents)).toEqual([-450, -9550]);
    expect(out.unparsed.map((u) => u.raw)).toEqual(["Balance forward 1,995.50"]);
    expect(out.unparsed[0].reason).toContain("outside the table");
    expect(out.unparsed[0].reason).not.toContain("row-like");
    expect(out.gate.ok).toBe(true);
  });

  it("shows a carry-forward amount above page 2's repeated header (credit column) and passes", () => {
    const p0: PdfTextRun[] = [
      ...BANK_TOP(),
      run("Beginning Balance", X.desc, 120),
      run("1,000.00", X.bal, 120),
      ...bankHeader(150),
      ...bankRow(170, BANK_ROWS[0]),
      ...bankRow(190, BANK_ROWS[1]),
    ];
    const p1: PdfTextRun[] = [
      run("Balance forward", X.desc, 30),
      run("1,995.50", X.credit, 30),
      ...bankHeader(60),
      ...bankRow(80, BANK_ROWS[2]),
      run("Ending Balance", X.desc, 120),
      run("2,875.25", X.bal, 120),
    ];
    const out = parseOk(doc([page(0, p0), page(1, p1)]));
    expect(out.statement.lines).toHaveLength(3);
    expect(out.unparsed.map((u) => u.raw)).toEqual(["Balance forward 1,995.50"]);
    expect(out.unparsed[0].reason).toContain("outside the table");
    expect(out.unparsed[0].reason).not.toContain("row-like");
    expect(out.gate.ok).toBe(true);
  });
});

describe("rows that must never be dropped silently", () => {
  const coverageOk = (d: PdfTextDocument) =>
    parsePdfText(d, {}).gate?.checks.find((c) => c.id === "coverage")?.ok;

  it("surfaces a dated row with an unreadable amount even when its text looks like a period", () => {
    const d = bankDoc({
      extra: [
        run("01/20/2024", X.date, 225),
        run("ACH - XFER 01/19/2024", X.desc, 225),
        run("12.3", X.debit, 225),
      ],
    });
    const out = parsePdfText(d, {});
    expect(out.unparsed.map((u) => u.reason)).toEqual(['unreadable amount "12.3"']);
    expect(out.unparsed[0].raw).toContain("ACH - XFER");
    expect(coverageOk(d)).toBe(false);
    expect(out.status).toBe("gate_failed");
  });

  it("surfaces a two-date TO row with an unreadable amount", () => {
    const d = bankDoc({
      extra: [
        run("01/20/2024", X.date, 225),
        run("XFER TO SAVINGS 01/19/2024", X.desc, 225),
        run("9.9", X.debit, 225),
      ],
    });
    const out = parsePdfText(d, {});
    expect(out.unparsed).toHaveLength(1);
    expect(out.unparsed[0].raw).toContain("XFER TO SAVINGS");
    expect(coverageOk(d)).toBe(false);
  });

  it("surfaces an amount-band row after the closing label and fails coverage", () => {
    const d = bankDoc({ extra: [] });
    d.pages[0].runs.push(run("LATE FEE", X.desc, 300), run("35.00", X.debit, 300));
    const out = parsePdfText(d, {});
    expect(out.unparsed.map((u) => u.raw)).toEqual(["LATE FEE 35.00"]);
    expect(out.unparsed[0].reason).toContain("outside the table");
    expect(coverageOk(d)).toBe(false);
  });

  it("shows amount-band text above the first header without failing coverage", () => {
    const d = bankDoc();
    d.pages[0].runs.push(run("PENDING", X.desc, 100), run("5.00", X.credit, 100));
    const out = parseOk(d);
    expect(out.unparsed.map((u) => u.raw)).toEqual(["PENDING 5.00"]);
    expect(out.unparsed[0].reason).toContain("outside the table");
    expect(out.unparsed[0].reason).not.toContain("row-like");
    expect(out.gate.ok).toBe(true);
  });

  it("shows undated money text below the closing label without failing coverage", () => {
    const d = bankDoc();
    d.pages[0].runs.push(run("Total fees this year 35.00", X.desc, 300));
    const out = parseOk(d);
    expect(out.unparsed).toHaveLength(1);
    expect(out.unparsed[0].reason).toContain("outside the table");
    expect(out.gate.ok).toBe(true);
  });

  it("B1: surfaces money in the balance band below the closing label and fails coverage", () => {
    const d = bankDoc();
    d.pages[0].runs.push(run("Prior balance", X.desc, 300), run("880.00", X.bal, 300));
    const out = parsePdfText(d, {});
    expect(out.unparsed.map((u) => u.raw)).toEqual(["Prior balance 880.00"]);
    expect(out.unparsed[0].reason).toContain("row-like");
    expect(coverageOk(d)).toBe(false);
    expect(out.status).toBe("gate_failed");
  });

  it("B2: shows a date-only line below the closing label without failing coverage", () => {
    const d = bankDoc();
    d.pages[0].runs.push(
      run("01/31/2024", X.date, 300),
      run("Statement closing date", X.desc, 300),
    );
    const out = parseOk(d);
    expect(out.statement.lines).toHaveLength(3);
    expect(out.unparsed.map((u) => u.raw)).toEqual(["01/31/2024 Statement closing date"]);
    expect(out.unparsed[0].reason).toContain("outside the table");
    expect(out.gate.ok).toBe(true);
  });

  it("B3: shows a date-only line above the header without failing coverage", () => {
    const d = bankDoc();
    d.pages[0].runs.push(run("01/31/2024", X.date, 100), run("Statement date", X.desc, 100));
    const out = parseOk(d);
    expect(out.unparsed.map((u) => u.raw)).toEqual(["01/31/2024 Statement date"]);
    expect(out.unparsed[0].reason).toContain("outside the table");
    expect(out.gate.ok).toBe(true);
  });

  it("still fails coverage on a date-only line inside the table", () => {
    const d = bankDoc({ extra: [run("01/20/2024", X.date, 225), run("MEMO", X.desc, 225)] });
    const out = parsePdfText(d, {});
    expect(out.unparsed.map((u) => u.reason)).toEqual(["date without an amount"]);
    expect(coverageOk(d)).toBe(false);
  });

  it("shows dated text above the header without failing coverage", () => {
    const d = bankDoc();
    d.pages[0].runs.push(run("Promo ends 12/31/2024", X.desc, 100));
    const out = parseOk(d);
    expect(out.unparsed.map((u) => u.raw)).toEqual(["Promo ends 12/31/2024"]);
  });

  it("finds a dated row between the closing label and a second header", () => {
    const d = bankDoc({ closing: "2,865.25" });
    d.pages[0].runs.push(
      ...bankRow(300, { date: "01/20/2024", desc: "LATE FEE", debit: "10.00", bal: "2,865.25" }),
      ...bankHeader(340),
    );
    const out = parseOk(d);
    expect(out.statement.lines.map((l) => l.payee)).toContain("LATE FEE");
    expect(out.statement.unparsed).toEqual([]);
  });

  it("treats lines above a repeated page header as outside, so a dated running header passes", () => {
    const p0: PdfTextRun[] = [
      ...BANK_TOP(),
      run("Beginning Balance", X.desc, 120),
      run("1,000.00", X.bal, 120),
      ...bankHeader(150),
      ...bankRow(170, BANK_ROWS[0]),
      ...bankRow(190, BANK_ROWS[1]),
    ];
    const p1: PdfTextRun[] = [
      run("Statement date January 31, 2024", 40, 30),
      ...bankHeader(60),
      ...bankRow(80, BANK_ROWS[2]),
      run("Ending Balance", X.desc, 120),
      run("2,875.25", X.bal, 120),
    ];
    const out = parseOk(doc([page(0, p0), page(1, p1)]));
    expect(out.statement.lines).toHaveLength(3);
    expect(out.unparsed.map((u) => u.raw)).toEqual(["Statement date January 31, 2024"]);
  });

  it("never consumes a row whose description starts with a balance label as the closing label", () => {
    const d = bankDoc({
      extra: [
        run("01/20/2024", X.date, 225),
        run("Ending Balance Adj", X.desc, 225),
        run("5.00", X.debit, 225),
      ],
    });
    const out = parsePdfText(d, {});
    expect(out.unparsed.map((u) => u.reason)).toEqual([
      "balance label on a line that also reads as a transaction row",
    ]);
    expect(coverageOk(d)).toBe(false);
    expect(out.statement?.ledger_balance?.amount_cents).toBe(287525);
  });

  // Dated opening/closing labels whose amount sits in a transaction column, no Balance column.
  function datedLabelDoc(col: "amount" | "credit" | "debit"): PdfTextDocument {
    const header =
      col === "amount"
        ? [run("Date", X.date, 150), run("Description", X.desc, 150), run("Amount", X.amt, 150)]
        : [
            run("Date", X.date, 150),
            run("Description", X.desc, 150),
            run("Debit", 330, 150),
            run("Credit", X.credit, 150),
          ];
    const labelX = col === "debit" ? X.debit : X.credit;
    const txn = (y: number, date: string, desc: string, cents: string, neg: boolean) => [
      run(date, X.date, y),
      run(desc, X.desc, y),
      col === "amount"
        ? run(neg ? `-${cents}` : cents, X.amt, y)
        : run(cents, neg ? X.debit : X.credit, y),
    ];
    const runs: PdfTextRun[] = [
      ...BANK_TOP(),
      ...header,
      run("01/01/2024", X.date, 170),
      run("Beginning Balance", X.desc, 170),
      run("1,000.00", labelX, 170),
      ...txn(190, "01/05/2024", "COFFEE SHOP", "4.50", true),
      ...txn(210, "01/10/2024", "PAYROLL", "2,000.00", false),
      ...txn(230, "01/15/2024", "GROCERY MART", "120.25", true),
      run("01/31/2024", X.date, 250),
      run("Ending Balance", X.desc, 250),
      run("2,875.25", labelX, 250),
    ];
    return doc([page(0, runs)]);
  }

  it.each(["amount", "credit", "debit"] as const)(
    "reads dated opening/closing labels with the amount in the %s column (no Balance column)",
    (col) => {
      const out = parseOk(datedLabelDoc(col));
      expect(out.status).toBe("ok");
      expect(out.layout.columns.balance).toBeNull();
      expect(out.statement.opening_balance?.amount_cents).toBe(100000);
      expect(out.statement.ledger_balance?.amount_cents).toBe(287525);
      expect(out.statement.lines.map((l) => l.amount_cents)).toEqual([-450, 200000, -12025]);
      expect(out.unparsed).toEqual([]);
    },
  );

  it("surfaces an undated line with a non-money token in the debit band outside the table", () => {
    const d = bankDoc();
    d.pages[0].runs.push(run("LATE FEE", X.desc, 300), run("35", X.debit, 300));
    const out = parsePdfText(d, {});
    expect(out.unparsed.map((u) => u.raw)).toEqual(["LATE FEE 35"]);
    expect(out.unparsed[0].reason).toContain("row-like");
    expect(coverageOk(d)).toBe(false);
    expect(out.status).toBe("gate_failed");
  });
});

describe("realistic statement furniture never fails coverage", () => {
  // Single signed amount column; the amount band reaches the page centre (x 306).
  function amountDoc(extra: PdfTextRun[] = []): PdfTextDocument {
    const runs: PdfTextRun[] = [
      run("Simple Savings Union", 40, 40),
      run("Statement Period 03/01/2024 - 03/31/2024", 40, 80),
      run("Opening Balance", X.desc, 120),
      run("500.00", X.bal, 120),
      run("Date", X.date, 150),
      run("Description", X.desc, 150),
      run("Amount", X.amt, 150),
      run("03/02/2024", X.date, 170),
      run("RENT", X.desc, 170),
      run("-300.00", X.amt, 170),
      run("03/03/2024", X.date, 190),
      run("REFUND", X.desc, 190),
      run("25.00", X.amt, 190),
      run("Closing Balance", X.desc, 230),
      run("225.00", X.bal, 230),
      ...extra,
    ];
    return doc([page(0, runs)]);
  }
  /** A run centred on x. */
  const centred = (text: string, cx: number, y: number) => run(text, cx - text.length * 3, y);

  it("C1: a centred title above the header in a single-amount layout", () => {
    const out = parseOk(amountDoc([centred("CHECKING ACCOUNT STATEMENT", 306, 60)]));
    expect(out.statement.lines).toHaveLength(2);
    expect(out.unparsed).toEqual([]);
    expect(out.gate.ok).toBe(true);
  });

  it("C8: a centred title above the header in a debit/credit/balance layout", () => {
    const d = bankDoc();
    d.pages[0].runs.push(centred("CHECKING ACCOUNT STATEMENT", 306, 60));
    const out = parseOk(d);
    expect(out.statement.lines).toHaveLength(3);
    expect(out.unparsed).toEqual([]);
    expect(out.gate.ok).toBe(true);
  });

  it("C2: a centred footer below the closing label", () => {
    const out = parseOk(amountDoc([centred("Member FDIC. Equal Housing Lender.", 306, 700)]));
    expect(out.unparsed).toEqual([]);
    expect(out.gate.ok).toBe(true);
  });

  it("C7: a thank-you line below the closing label", () => {
    const d = bankDoc();
    d.pages[0].runs.push(centred("Thank you for banking with us", 306, 700));
    const out = parseOk(d);
    expect(out.unparsed).toEqual([]);
    expect(out.gate.ok).toBe(true);
  });

  it("C3b: an account-and-page footer below the closing label", () => {
    const out = parseOk(amountDoc([centred("Account ending 0000 Page 1 of 1", 306, 740)]));
    expect(out.unparsed).toEqual([]);
    expect(out.gate.ok).toBe(true);
  });

  it("C4: a summary block above the header is shown and passes", () => {
    const d = bankDoc();
    d.pages[0].runs.push(
      run("Total Deposits", X.desc, 95),
      run("2,000.00", X.credit, 95),
      run("Total Withdrawals", X.desc, 105),
      run("124.75", X.debit, 105),
    );
    const out = parseOk(d);
    expect(out.unparsed.map((u) => u.raw)).toEqual([
      "Total Deposits 2,000.00",
      "Total Withdrawals 124.75",
    ]);
    expect(out.unparsed.every((u) => !u.reason.includes("row-like"))).toBe(true);
    expect(out.gate.ok).toBe(true);
  });

  it("C9: a zero-fee summary line above the header in a debit/credit/balance layout", () => {
    const d = bankDoc();
    d.pages[0].runs.push(run("Fees", 40, 95), run("0.00", X.debit, 95));
    const out = parseOk(d);
    expect(out.unparsed.map((u) => u.raw)).toEqual(["Fees 0.00"]);
    expect(out.unparsed[0].reason).toContain("outside the table");
    expect(out.gate.ok).toBe(true);
  });

  it("C10: a card minimum-payment line above the header is shown and passes", () => {
    const runs: PdfTextRun[] = [
      run("Example Rewards Card", 40, 40),
      run("Statement Period 12/16/2023 - 01/15/2024", 40, 80),
      run("Previous Balance", X.desc, 100),
      run("500.00", X.bal, 100),
      run("Minimum Payment Due", 40, 120),
      run("25.00", 400, 120),
      run("Trans Date", X.date, 150),
      run("Description", X.desc, 150),
      run("Amount", X.amt, 150),
      run("12/20", X.date, 170),
      run("HARDWARE STORE", X.desc, 170),
      run("50.00", X.amt, 170),
      run("01/05", X.date, 190),
      run("PAYMENT THANK YOU", X.desc, 190),
      run("100.00CR", X.amt, 190),
      run("New Balance", X.desc, 230),
      run("450.00", X.bal, 230),
    ];
    const out = parseOk(doc([page(0, runs)]));
    expect(out.statement.lines).toHaveLength(2);
    expect(out.unparsed.map((u) => u.raw)).toEqual(["Minimum Payment Due 25.00"]);
    expect(out.gate.ok).toBe(true);
  });

  it("C6: a right-aligned account number above the header", () => {
    const text = "Account Number 000012345";
    const out = parseOk(amountDoc([run(text, 572 - text.length * 6, 60)]));
    expect(out.unparsed).toEqual([]);
    expect(out.gate.ok).toBe(true);
  });
});

describe("gate checks fail alone", () => {
  it("clean case passes all", () => {
    expect(failedIds(bankDoc())).toEqual([]);
  });

  it("balance_equation", () => {
    expect(failedIds(bankDoc({ closing: "2,875.26" }))).toEqual(["balance_equation"]);
  });

  it("running_balance names the first broken row", () => {
    const rows = BANK_ROWS.map((r, i) => (i === 1 ? { ...r, bal: "2,995.51" } : r));
    const out = parsePdfText(bankDoc({ rows }), {});
    const failed = out.gate?.checks.filter((c) => !c.ok) ?? [];
    expect(failed.map((c) => c.id)).toEqual(["running_balance"]);
    expect(failed[0].detail).toContain("row 2");
    expect(failed[0].detail).toContain("PAYROLL");
  });

  it("coverage fails on an unparsed in-table line holding an amount", () => {
    const d = bankDoc({ extra: [run("Adjustment pending 5.00", X.desc, 255)] });
    expect(failedIds(d)).toEqual(["coverage"]);
  });

  it("coverage fails on an unparsed in-table line holding only a date", () => {
    const d = bankDoc({ extra: [run("Posted on 01/20/2024 pending", X.desc, 255)] });
    expect(failedIds(d)).toEqual(["coverage"]);
  });

  it("period fails for a line dated outside the period", () => {
    const rows: BankRow[] = [
      ...BANK_ROWS,
      { date: "02/05/2024", desc: "NEXT MONTH", debit: "10.00", bal: "2,865.25" },
    ];
    expect(failedIds(bankDoc({ rows, closing: "2,865.25" }))).toEqual(["period"]);
  });

  it("period fails when no period is found", () => {
    const d = bankDoc();
    d.pages[0].runs = d.pages[0].runs.filter((r) => !r.text.startsWith("Statement Period"));
    // dates carry full years so rows still parse
    const out = parsePdfText(d, {});
    const p = out.gate?.checks.find((c) => c.id === "period");
    expect(p).toMatchObject({ ok: false, detail: "no statement period found" });
    expect(out.status).toBe("gate_failed");
  });

  it("runPdfGate flags unclassified runs", () => {
    const s: AccountStatement = {
      key: null,
      currency: "USD",
      period_start: "2024-01-01",
      period_end: "2024-01-31",
      ledger_balance: null,
      lines: [],
      unparsed: [],
    };
    const g = runPdfGate(s, { opening: 0, closing: 0 }, [], {
      total_runs: 5,
      classified_runs: 4,
      unparsed: 0,
    });
    expect(g.checks.find((c) => c.id === "coverage")?.ok).toBe(false);
    expect(g.ok).toBe(false);
  });
});

describe("layout and fallbacks", () => {
  it("returns unknown_layout without a transaction header", () => {
    const d = doc([page(0, [run("Just a letter", 40, 40), run("Nothing here", 40, 80)])]);
    const out = parsePdfText(d, {});
    expect(out.status).toBe("unknown_layout");
    expect(out.statement).toBeNull();
    expect(out.message).toMatch(/header/);
  });

  it("returns no_text_layer when the document has none", () => {
    const out = parsePdfText(doc([page(0, [])], false), {});
    expect(out.status).toBe("no_text_layer");
    expect(out.message).toMatch(/OCR/);
  });

  it("uses a provided layout as-is and reports the given method", () => {
    const heuristic = parseOk(bankDoc()).layout;
    const custom = { ...heuristic, closing_labels: ["Ending Balance"] };
    const out = parsePdfText(bankDoc(), { layout: custom, method: "layout_ai" });
    expect(out.status).toBe("ok");
    expect(out.method).toBe("layout_ai");
    expect(out.layout).toEqual(custom);
  });
});

describe("extractPdfStatement", () => {
  let t: TestDb;
  let acct: LedgerAccount;
  beforeEach(async () => {
    t = openTestDb();
    const root = await t.repos.ledger.getSystemAccount("root_asset");
    acct = await t.repos.ledger.insertAccount({
      name: "Chk",
      type: "ASSET",
      subtype: "bank",
      parent_id: (root as LedgerAccount).id,
    });
  });
  afterEach(() => t.close());

  function port(d: PdfTextDocument, ocrPages: PdfTextPage[] = []) {
    const calls: [string, number, number][] = [];
    let extract = 0;
    const p: PdfPort = {
      extractText: async () => {
        extract += 1;
        return d;
      },
      renderPage: async () => new Uint8Array(),
      ocrPage: async (path, i, dpi) => {
        calls.push([path, i, dpi]);
        return ocrPages[i];
      },
      ocrStatus: async () => ({ installed: true, dir: "", models: [] }),
    };
    return { p, calls, extracts: () => extract };
  }

  it("text method parses via port.extractText", async () => {
    const { p, calls } = port(bankDoc());
    const out = await extractPdfStatement(t.repos, p, "/x.pdf");
    expect(out.status).toBe("ok");
    expect(out.method).toBe("text");
    expect(calls).toEqual([]);
  });

  it("text method without a text layer is no_text_layer", async () => {
    const { p } = port(doc([page(0, [])], false));
    const out = await extractPdfStatement(t.repos, p, "/x.pdf");
    expect(out.status).toBe("no_text_layer");
  });

  it("ocr method renders each page through ocrPage at the render dpi", async () => {
    const d = bankDoc();
    const scanned: PdfTextDocument = { ...d, has_text_layer: false, pages: [page(0, [])] };
    const { p, calls } = port(scanned, [d.pages[0]]);
    const out = await extractPdfStatement(t.repos, p, "/scan.pdf", { method: "ocr" });
    expect(calls).toEqual([["/scan.pdf", 0, PDF_RENDER_DPI]]);
    expect(out.status).toBe("ok");
    expect(out.method).toBe("ocr");
    expect(out.content_hash).toBe(d.sha256);
  });

  it("reuses a saved layout by fingerprint instead of the heuristic", async () => {
    const first = parseOk(bankDoc());
    // Drop the header row so the heuristic cannot find a layout.
    const headerless = bankDoc();
    headerless.pages[0].runs = headerless.pages[0].runs.filter((r) => r.y !== 150);
    expect(parsePdfText(headerless, {}).status).toBe("unknown_layout");

    await savePdfLayout(t.repos, {
      fingerprint: layoutFingerprint(headerless),
      account_id: acct.id,
      name: "Chk layout",
      layout: first.layout,
      source: "manual",
    });
    const { p } = port(headerless);
    const out = await extractPdfStatement(t.repos, p, "/x.pdf");
    expect(out.status).toBe("ok");
    expect(out.layout).toEqual(first.layout);
    expect(out.statement?.lines).toHaveLength(3);
  });

  it("an explicit layout option wins over the saved one", async () => {
    const first = parseOk(bankDoc());
    await savePdfLayout(t.repos, {
      fingerprint: first.fingerprint,
      account_id: null,
      name: "saved",
      layout: { ...first.layout, closing_labels: ["Nothing"] },
      source: "manual",
    });
    const { p } = port(bankDoc());
    const out = await extractPdfStatement(t.repos, p, "/x.pdf", { layout: first.layout });
    expect(out.status).toBe("ok");
  });

  it("suggestAccountForPdf returns the layout's open account, else null", async () => {
    const first = parseOk(bankDoc());
    expect(await suggestAccountForPdf(t.repos, first.fingerprint)).toBeNull();
    await savePdfLayout(t.repos, {
      fingerprint: first.fingerprint,
      account_id: acct.id,
      name: "n",
      layout: first.layout,
      source: "heuristic",
    });
    expect(await suggestAccountForPdf(t.repos, first.fingerprint)).toBe(acct.id);
    await t.repos.ledger.updateAccount(acct.id, { archived: true });
    expect(await suggestAccountForPdf(t.repos, first.fingerprint)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Footnote below a closed table (single amount column, synthetic A4 layout)

/** The synthetic footnote layout is an A4 page. */
function a4Page(runs: PdfTextRun[]): PdfTextPage {
  return { ...page(0, runs), width: 595, height: 842 };
}

function wrun(text: string, x: number, y: number, width: number): PdfTextRun {
  return { text, x, y, width, height: 10, font_size: 10 };
}

function footnoteDoc(tail: PdfTextRun[]): PdfTextDocument {
  const runs: PdfTextRun[] = [
    wrun("Example Checking Statement", 52, 56, 156),
    wrun("April 8, 2025 through May 7, 2025", 52, 90, 198),
    wrun("DATE", 52, 180, 24),
    wrun("DESCRIPTION", 112, 180, 66),
    wrun("AMOUNT", 364, 180, 36),
    wrun("BALANCE", 458, 180, 42),
    wrun("Beginning Balance", 112, 208, 102),
    wrun("$1,640.25", 446, 208, 54),
    wrun("04/17", 52, 236, 30),
    wrun("Branch Cash Deposit", 112, 236, 114),
    wrun("1,275.40", 352, 236, 48),
    wrun("2,915.65", 452, 236, 48),
    wrun("Ending Balance", 112, 264, 84),
    wrun("$2,915.65", 446, 264, 54),
    ...tail,
  ];
  return doc([a4Page(runs)]);
}

const FOOTNOTE_TEXT = "$2,750.00+ minimum monthly deposits waive the fee for the whole cycle";

describe("footnote below a closed table", () => {
  it("is listed as outside text and passes the gate", () => {
    const out = parsePdfText(
      footnoteDoc([wrun("•", 52, 320, 6), wrun(FOOTNOTE_TEXT, 70, 320, 414)]),
      {},
    );
    expect(out.status).toBe("ok");
    expect(out.statement?.lines).toHaveLength(1);
    expect(out.statement?.lines[0].amount_cents).toBe(127540);
    expect(out.statement?.lines[0].date).toBe("2025-04-17");
    const foot = out.statement?.unparsed.find((u) => u.raw.includes("minimum monthly"));
    expect(foot?.reason).toBe("text outside the table (not a transaction row)");
    expect(out.gate?.checks.find((c) => c.id === "coverage")).toEqual({
      id: "coverage",
      ok: true,
      detail: "1 other line(s) are not transactions",
    });
  });

  it.each([
    ["merged run with a date", "04/18 Branch Cash Deposit 1,275.40 4,191.05"],
    ["merged run without a date", "Branch Cash Deposit 1,275.40 4,191.05"],
  ])("still fails coverage for a %s", (_n, text) => {
    const out = parsePdfText(footnoteDoc([wrun(text, 52, 306, 452)]), {});
    const cov = out.gate?.checks.find((c) => c.id === "coverage");
    expect(cov?.ok).toBe(false);
    expect(cov?.detail).toMatch(/^1 line may be a missed transaction \(first: page 1, line \d+\)$/);
    expect(out.statement?.unparsed.some((u) => isPossibleMissedLine(u))).toBe(true);
  });

  it("still fails coverage for a digit-bearing unreadable date with an amount", () => {
    const out = parsePdfText(
      footnoteDoc([wrun("99/99", 52, 306, 30), wrun("1,275.40", 352, 306, 48)]),
      {},
    );
    expect(out.gate?.checks.find((c) => c.id === "coverage")?.ok).toBe(false);
  });

  it("passes the gate for a footnote without a bullet run", () => {
    const out = parsePdfText(footnoteDoc([wrun(FOOTNOTE_TEXT, 70, 320, 414)]), {});
    expect(out.status).toBe("ok");
    const foot = out.statement?.unparsed.find((u) => u.raw.includes("minimum monthly"));
    expect(foot?.reason).toBe("text outside the table (not a transaction row)");
  });

  it("fails coverage for a merged run with a date and trailing words", () => {
    const out = parsePdfText(
      footnoteDoc([wrun("04/18 Branch Cash Deposit 1,275.40 pending", 52, 306, 456)]),
      {},
    );
    expect(out.gate?.checks.find((c) => c.id === "coverage")?.ok).toBe(false);
  });

  it("fails coverage for a digit-bearing date band that is not date-like, with words around an amount", () => {
    const out = parsePdfText(
      footnoteDoc([
        wrun("1027", 52, 306, 24),
        wrun("Transfer fee 1,275.40 pending review", 112, 306, 392),
      ]),
      {},
    );
    expect(out.gate?.checks.find((c) => c.id === "coverage")?.ok).toBe(false);
  });

  it("reports several missed lines in the plural", () => {
    const out = parsePdfText(footnoteDoc([wrun("35", 352, 306, 12), wrun("36", 352, 334, 12)]), {});
    const cov = out.gate?.checks.find((c) => c.id === "coverage");
    expect(cov?.ok).toBe(false);
    expect(cov?.detail).toMatch(/^2 lines may be missed transactions \(first: page 1, line \d+\)$/);
  });

  it("says every line was read when nothing is unparsed", () => {
    const out = parsePdfText(footnoteDoc([]), {});
    expect(out.gate?.checks.find((c) => c.id === "coverage")).toEqual({
      id: "coverage",
      ok: true,
      detail: "every line was read",
    });
  });

  it("fails coverage when the credit column is left of the debit column and the line ends in an amount", () => {
    const d = doc([
      a4Page([
        wrun("Example Checking Statement", 52, 56, 156),
        wrun("April 8, 2025 through May 7, 2025", 52, 90, 198),
        wrun("DATE", 52, 180, 24),
        wrun("DESCRIPTION", 112, 180, 66),
        wrun("CREDITS", 290, 180, 42),
        wrun("DEBITS", 380, 180, 36),
        wrun("BALANCE", 470, 180, 42),
        wrun("Beginning Balance", 112, 208, 102),
        wrun("$1,640.25", 458, 208, 54),
        wrun("04/17", 52, 236, 30),
        wrun("Branch Cash Deposit", 112, 236, 114),
        wrun("1,275.40", 290, 236, 48),
        wrun("2,915.65", 464, 236, 48),
        wrun("Ending Balance", 112, 264, 84),
        wrun("$2,915.65", 458, 264, 54),
        wrun("Online transfer to savings account for the household repair fund", 112, 306, 384),
        wrun("1,275.40", 380, 306, 48),
      ]),
    ]);
    const out = parsePdfText(d, {});
    expect(out.statement?.lines).toHaveLength(1);
    expect(out.gate?.checks.find((c) => c.id === "coverage")?.ok).toBe(false);
  });

  it("does not pass the gate for a readable dated line with an amount", () => {
    const out = parsePdfText(
      footnoteDoc([wrun("04/18", 52, 306, 30), wrun("1,275.40", 352, 306, 48)]),
      {},
    );
    expect(out.gate?.ok).toBe(false);
  });

  it.each(["35", "35.00"])("still fails coverage for a lone amount-like token %s", (tok) => {
    const out = parsePdfText(footnoteDoc([wrun(tok, 352, 306, 6 * tok.length)]), {});
    expect(out.gate?.checks.find((c) => c.id === "coverage")?.ok).toBe(false);
  });

  it("isPossibleMissedLine matches the coverage predicate", () => {
    expect(
      isPossibleMissedLine({
        raw: "x",
        reason: "text outside the table (not a transaction row)",
        location: "l",
      }),
    ).toBe(false);
    expect(isPossibleMissedLine({ raw: "5 apples", reason: "other", location: "l" })).toBe(false);
    expect(isPossibleMissedLine({ raw: "on 04/18 pay", reason: "other", location: "l" })).toBe(
      true,
    );
    expect(
      isPossibleMissedLine({
        raw: "x",
        reason:
          "row-like line outside the table (amount, debit, credit or balance column filled after the table closed)",
        location: "l",
      }),
    ).toBe(true);
  });
});

describe("pdfBalanceState on a parsed document", () => {
  it("is mismatch when both balances were read, the equation fails and the period is missing", () => {
    const out = parsePdfText(
      bankDoc({ period: "none", opening: "1,000.00", closing: "500.00" }),
      {},
    );
    expect(out.statement?.period_start).toBeNull();
    expect(out.gate?.checks.find((c) => c.id === "balance_equation")?.ok).toBe(false);
    expect(pdfBalanceState(out)).toBe("mismatch");
  });
  it("is match for a consistent document", () => {
    expect(pdfBalanceState(parseOk(bankDoc()))).toBe("match");
  });
});
