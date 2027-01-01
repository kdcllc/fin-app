import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  PDF_RENDER_DPI,
  commitStatementImport,
  extractPdfStatement,
  isPossibleMissedLine,
  layoutFingerprint,
  pdfBalanceState,
  parsePdfText,
  parseStatementMoney,
  planStatementImport,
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

describe("card layout: headings and saved layouts", () => {
  function sectionedCard(): PdfTextDocument {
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
      run("Credits", X.desc, 190),
      run("Date", X.date, 210),
      run("Description", X.desc, 210),
      run("Amount", X.amt, 210),
      run("01/05", X.date, 230),
      run("PAYMENT THANK YOU", X.desc, 230),
      run("100.00CR", X.amt, 230),
      run("New Balance", X.desc, 270),
      run("450.00", X.bal, 270),
    ];
    return doc([page(0, runs)]);
  }

  it("IMP-B22: a section heading under a charge is not part of the payee", () => {
    const out = parseOk(sectionedCard());
    expect(out.layout.sign).toBe("card");
    expect(out.statement.lines.map((l) => l.payee)).toEqual([
      "HARDWARE STORE",
      "PAYMENT THANK YOU",
    ]);
  });

  it("IMP-B23: a saved layout with the wrong card kind is re-checked and read as a bank", () => {
    const heuristic = parseOk(bankDoc()).layout;
    const wrong = { ...heuristic, sign: "card" as const };
    const out = parsePdfText(bankDoc(), { layout: wrong });
    expect(out.status).toBe("ok");
    expect(out.layout?.sign).toBe("bank");
    expect(out.statement?.lines.map((l) => l.amount_cents)).toEqual([-450, 200000, -12025]);
  });

  it("IMP-B21: a failed gate carries its sign kind as a field", () => {
    const st = parseOk(bankDoc()).statement;
    const gate = runPdfGate(st, { opening: 100000, closing: 1, sign: "card" }, [], {
      total_runs: 0,
      classified_runs: 0,
      unparsed: 0,
    });
    expect(gate.sign).toBe("card");
    expect(
      runPdfGate(st, { opening: 1, closing: 1 }, [], {
        total_runs: 0,
        classified_runs: 0,
        unparsed: 0,
      }).sign,
    ).toBe("bank");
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
    if (out.status === "ok") throw new Error("expected a failed outcome");
    expect(out.message).toMatch(/header/);
  });

  it("returns no_text_layer when the document has none", () => {
    const out = parsePdfText(doc([page(0, [])], false), {});
    expect(out.status).toBe("no_text_layer");
    if (out.status === "ok") throw new Error("expected a failed outcome");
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

// ---------------------------------------------------------------------------
// Section headings and line direction (every value invented)

/** A line of the sketch: "gap" adds space, strings are placed by column. */
type Sketch =
  | { row: [date: string, desc: string, amount: string, bal?: string] }
  | { text: string; x?: number; amount?: string; close?: boolean }
  | { header: true }
  | { label: string; value: string }
  | { newPage: true };

const H: Sketch = { header: true };
const row = (date: string, desc: string, amount: string, bal?: string): Sketch => ({
  row: [date, desc, amount, bal],
});

function sketch(lines: Sketch[], o: { title?: string; balCol?: boolean; drcr?: boolean } = {}) {
  const pages: PdfTextRun[][] = [
    [
      run(o.title ?? "Invented Harbor Bank", 40, 20),
      run("Statement Period 03/01/2031 - 03/31/2031", 40, 50),
    ],
  ];
  let y = 90;
  for (const l of lines) {
    const runs = pages[pages.length - 1];
    if ("newPage" in l) {
      pages.push([]);
      y = 40;
      continue;
    }
    // A "close" text stands where a description continuation would, right under the line above.
    if ("text" in l && l.close) y -= 25;
    if ("header" in l) {
      runs.push(run("Date", X.date, y), run("Description", X.desc, y));
      if (o.drcr) runs.push(run("Debit", 330, y), run("Credit", X.credit, y));
      else runs.push(run("Amount", X.amt, y));
      if (o.balCol) runs.push(run("Balance", X.bal, y));
    } else if ("row" in l) {
      const [date, desc, amount, bal] = l.row;
      runs.push(run(date, X.date, y), run(desc, X.desc, y), run(amount, X.amt, y));
      if (bal) runs.push(run(bal, X.bal, y));
    } else if ("label" in l) {
      runs.push(run(l.label, X.desc, y), run(l.value, X.bal, y));
    } else {
      runs.push(run(l.text, l.x ?? X.desc, y));
      if (l.amount) runs.push(run(l.amount, X.amt, y));
    }
    y += 40;
  }
  return doc(pages.map((runs, i) => page(i, runs)));
}

const read = (lines: Sketch[], o?: Parameters<typeof sketch>[1]) =>
  parsePdfText(sketch(lines, o), {});
const amounts = (out: ReturnType<typeof parsePdfText>) =>
  out.statement?.lines.map((l) => l.amount_cents);
const uncertain = (out: ReturnType<typeof parsePdfText>) =>
  out.statement?.lines.map((l) => l.direction_uncertain === true);
const opening = (value: string): Sketch => ({ label: "Beginning Balance", value });
const closing = (value: string): Sketch => ({ label: "Ending Balance", value });

const TWO_SECTIONS: Sketch[] = [
  { text: "Deposits and Additions" },
  H,
  row("03/04/2031", "ALPHA PAY", "90.00"),
  { text: "ATM and Cash Withdrawals", close: true },
  H,
  row("03/06/2031", "CORNER MACHINE", "40.00"),
];

describe("sections decide the direction of unsigned bank amounts", () => {
  it("reads deposits as money in and withdrawals as money out", () => {
    const out = read([opening("100.00"), ...TWO_SECTIONS, closing("150.00")]);
    expect(amounts(out)).toEqual([9000, -4000]);
    expect(out.status).toBe("ok");
    expect(uncertain(out)).toEqual([false, false]);
  });

  it("never adds a heading to the payee above it, and remembers the old key", () => {
    const out = read([opening("100.00"), ...TWO_SECTIONS, closing("150.00")]);
    expect(out.statement?.lines.map((l) => l.payee)).toEqual(["ALPHA PAY", "CORNER MACHINE"]);
    const [deposit, withdrawal] = out.statement?.lines ?? [];
    // The old rule's key: the description with the heading, i.e. that of a row written that way.
    const old = read([H, row("03/04/2031", "ALPHA PAY ATM and Cash Withdrawals", "90.00")]);
    expect(deposit.previous_line_key).toBe(old.statement?.lines[0].line_key);
    expect(deposit.previous_line_key).not.toBe(deposit.line_key);
    expect(withdrawal.previous_line_key).toBe(withdrawal.line_key.replace(":-4000:", ":4000:"));
  });

  it("treats headings in the date column and with a table directly below the same", () => {
    const out = read([
      opening("100.00"),
      H,
      { text: "Deposits", x: X.date },
      row("03/04/2031", "ALPHA PAY", "90.00"),
      { text: "Checks Paid", x: X.date },
      row("03/06/2031", "BETA", "40.00"),
      closing("150.00"),
    ]);
    expect(amounts(out)).toEqual([9000, -4000]);
    expect(out.status).toBe("ok");
  });

  it("a heading naming both directions gives no direction", () => {
    const out = read([
      { text: "Withdrawals" },
      H,
      row("03/04/2031", "ALPHA", "90.00"),
      { text: "Deposits and Withdrawals" },
      H,
      row("03/06/2031", "BETA", "40.00"),
    ]);
    expect(amounts(out)).toEqual([-9000, 4000]);
    expect(uncertain(out)).toEqual([true, true]);
  });

  it("reads a subtractions section as money out", () => {
    const out = read([
      opening("100.00"),
      { text: "Deposits and Other Additions" },
      H,
      row("03/04/2031", "ALPHA", "90.00"),
      { text: "Withdrawals and Other Subtractions" },
      H,
      row("03/06/2031", "BETA", "40.00"),
      closing("150.00"),
    ]);
    expect(amounts(out)).toEqual([9000, -4000]);
    expect(out.status).toBe("ok");
  });

  it("reads a continued withdrawals heading on page 2 after a deposits section", () => {
    const out = read([
      { text: "Withdrawals" },
      H,
      row("03/04/2031", "ALPHA", "10.00"),
      { text: "Deposits" },
      H,
      row("03/05/2031", "BETA", "90.00"),
      { newPage: true },
      { text: "Invented Harbor Bank" },
      { text: "Withdrawals - continued" },
      H,
      row("03/06/2031", "GAMMA", "40.00"),
    ]);
    expect(amounts(out)).toEqual([-1000, 9000, -4000]);
  });

  it.each(["Cash Withdrawal Fee Refund", "Cash Withdrawals Fees Refund"])(
    "keeps %s in a deposit section as money in",
    (name) => {
      const oneLine = read([
        opening("100.00"),
        { text: "Deposits" },
        H,
        row("03/04/2031", name, "90.00"),
        row("03/05/2031", "BETA", "5.00"),
        closing("195.00"),
      ]);
      expect(amounts(oneLine)).toEqual([9000, 500]);
      const twoLines = read([
        opening("100.00"),
        { text: "Deposits" },
        H,
        row("03/04/2031", "ALPHA", "90.00"),
        { text: name, close: true },
        row("03/05/2031", "BETA", "5.00"),
        closing("195.00"),
      ]);
      expect(amounts(twoLines)).toEqual([9000, 500]);
      expect(twoLines.statement?.lines[0].payee).toBe(`ALPHA ${name}`);
    },
  );

  it("a heading word directly under a row counts only above a row or a header", () => {
    const out = read([
      { text: "Deposits" },
      H,
      row("03/04/2031", "ALPHA", "90.00"),
      { text: "Fees", close: true },
      { text: "more detail", close: true },
      row("03/05/2031", "BETA", "5.00"),
    ]);
    expect(out.statement?.lines[0].payee).toBe("ALPHA Fees more detail");
    expect(amounts(out)).toEqual([9000, 500]);
  });

  it("continues a section on page 2 under a page header and a repeated column header", () => {
    const out = read([
      opening("100.00"),
      { text: "Cash Withdrawals" },
      H,
      row("03/04/2031", "ALPHA", "10.00"),
      { text: "Page 1 of 2" },
      { newPage: true },
      { text: "Invented Harbor Bank" },
      { text: "Customer service by mail" },
      H,
      row("03/05/2031", "BETA", "20.00"),
      { text: "Page 2 of 2" },
      H,
      row("03/06/2031", "GAMMA", "30.00"),
      closing("40.00"),
    ]);
    expect(amounts(out)).toEqual([-1000, -2000, -3000]);
    expect(out.status).toBe("ok");
  });

  it("ends a section at other text above a further table, and at the closing balance", () => {
    const other = read([
      { text: "Cash Withdrawals" },
      H,
      row("03/04/2031", "ALPHA", "10.00"),
      { text: "Account Activity" },
      H,
      row("03/05/2031", "BETA", "20.00"),
    ]);
    expect(amounts(other)).toEqual([-1000, 2000]);
    const closed = read([
      { text: "Cash Withdrawals" },
      H,
      row("03/04/2031", "ALPHA", "10.00"),
      closing("40.00"),
      H,
      row("03/05/2031", "BETA", "20.00"),
    ]);
    expect(amounts(closed)).toEqual([-1000, 2000]);
  });

  it("applies no section of a summary box to a mixed table", () => {
    const out = read([
      { text: "Deposits and Additions", amount: "900.00" },
      { text: "Fees", amount: "12.00" },
      { text: "Transaction Detail" },
      H,
      row("03/04/2031", "ALPHA", "900.00"),
      row("03/05/2031", "BETA", "12.00"),
    ]);
    expect(amounts(out)).toEqual([90000, 1200]);
    expect(uncertain(out)).toEqual([true, true]);
    expect(out.unparsed.map((u) => u.raw)).toEqual(["Deposits and Additions 900.00", "Fees 12.00"]);
  });

  it("lists the amount of a counted heading as text outside the table", () => {
    const out = read([
      opening("100.00"),
      { text: "Deposits" },
      H,
      row("03/04/2031", "ALPHA", "90.00"),
      { text: "Cash Withdrawals", amount: "40.00" },
      row("03/06/2031", "BETA", "40.00"),
      { text: "Total Withdrawals", x: X.date },
      closing("150.00"),
    ]);
    expect(amounts(out)).toEqual([9000, -4000]);
    expect(out.unparsed[0]).toMatchObject({
      raw: "Cash Withdrawals 40.00",
      reason: "text outside the table (not a transaction row)",
    });
    expect(out.status).toBe("ok");
  });
});

describe("when sections are not trusted", () => {
  it("marks a section result that nothing confirms", () => {
    const out = read(TWO_SECTIONS);
    expect(amounts(out)).toEqual([9000, -4000]);
    expect(uncertain(out)).toEqual([true, true]);
  });

  it("drops sections when only the result without them follows the running balance", () => {
    const rows = (second: string): Sketch[] => [
      opening("100.00"),
      { text: "Withdrawals" },
      H,
      row("03/04/2031", "ALPHA", "90.00", "190.00"),
      row("03/05/2031", "BETA", "40.00", second),
    ];
    const out = read(rows("230.00"), { balCol: true });
    expect(amounts(out)).toEqual([9000, 4000]);
    expect(uncertain(out)).toEqual([false, false]);
    // Neither way follows: the sections stay and the lines are uncertain.
    const neither = read(rows("777.00"), { balCol: true });
    expect(amounts(neither)).toEqual([-9000, -4000]);
    expect(uncertain(neither)).toEqual([true, true]);
  });

  it("drops sections when only the result without them balances", () => {
    const out = read([opening("100.00"), ...TWO_SECTIONS, closing("230.00")]);
    expect(amounts(out)).toEqual([9000, 4000]);
    expect(out.status).toBe("ok");
  });

  it("confirms by running balance only the lines between two known balances", () => {
    const out = read(
      [
        { text: "Withdrawals" },
        H,
        row("03/04/2031", "ALPHA", "90.00", "500.00"),
        row("03/05/2031", "BETA", "40.00"),
        row("03/06/2031", "GAMMA", "10.00", "450.00"),
        row("03/07/2031", "DELTA", "5.00"),
      ],
      { balCol: true },
    );
    expect(amounts(out)).toEqual([-9000, -4000, -1000, -500]);
    expect(uncertain(out)).toEqual([true, false, false, true]);
  });

  it.each(["-5.00", "(5.00)", "5.00-"])("one written %s makes the column signed", (written) => {
    const out = read([...TWO_SECTIONS, row("03/07/2031", "GAMMA", written)]);
    expect(amounts(out)).toEqual([9000, 4000, -500]);
    expect(uncertain(out)).toEqual([true, true, false]);
  });

  it("a written CR or DR wins over the section and does not make the column signed", () => {
    const out = read([
      { text: "Withdrawals" },
      H,
      row("03/04/2031", "ALPHA", "90.00CR"),
      row("03/05/2031", "BETA", "40.00DR"),
      row("03/06/2031", "GAMMA", "10.00"),
    ]);
    expect(amounts(out)).toEqual([9000, -4000, -1000]);
    expect(uncertain(out)).toEqual([false, false, true]);
  });

  it("debit and credit columns and card statements ignore sections", () => {
    const drcr = read([{ text: "Withdrawals" }, H, row("03/04/2031", "ALPHA", "90.00")], {
      drcr: true,
    });
    expect(amounts(drcr)).toEqual([9000]);
    expect(uncertain(drcr)).toEqual([false]);
    const card = read(TWO_SECTIONS, { title: "Credit Card Statement" });
    expect(amounts(card)).toEqual([-9000, -4000]);
    expect(uncertain(card)).toEqual([false, false]);
    // A heading never joins the payee above it (IMP-B22); the old key, with the heading, is remembered.
    expect(card.statement?.lines.map((l) => l.payee)).toEqual(["ALPHA PAY", "CORNER MACHINE"]);
    expect(card.statement?.lines.some((l) => l.previous_line_key !== undefined)).toBe(true);
  });
});

describe("bank or card", () => {
  const ROWS: Sketch[] = [
    H,
    row("03/04/2031", "ALPHA PAY", "90.00"),
    row("03/06/2031", "CREDIT CARD PAYMENT", "-40.00"),
  ];

  it.each([
    ["with balances", [opening("100.00"), ...ROWS, closing("150.00")]],
    ["without balances", ROWS],
  ])("a checking statement mentioning a credit card is a bank statement, %s", (_n, lines) => {
    const out = read(lines, { title: "Invented Checking" });
    expect(amounts(out)).toEqual([9000, -4000]);
    expect(out.layout?.sign).toBe("bank");
    const [first] = out.statement?.lines ?? [];
    expect(first.previous_line_key).toBe(first.line_key.replace(":9000:", ":-9000:"));
  });

  it("a credit card statement with a new balance stays a card statement", () => {
    const out = read(
      [
        { label: "Previous Balance", value: "100.00" },
        ...ROWS,
        { label: "New Balance", value: "150.00" },
      ],
      { title: "Credit Card Statement savings offer" },
    );
    expect(out.layout?.sign).toBe("card");
    expect(amounts(out)).toEqual([-9000, 4000]);
    expect(out.status).toBe("ok");
  });

  it("a card statement that passes as a card is never tried as a bank statement", () => {
    // With one unsigned column the equation passes both ways, so only the order keeps the card.
    const out = read(
      [
        { label: "Previous Balance", value: "100.00" },
        { text: "Payments Made" },
        H,
        row("03/04/2031", "PAYMENT", "-30.00"),
        { text: "Purchases" },
        H,
        row("03/06/2031", "BETA", "20.00"),
        { label: "New Balance", value: "90.00" },
      ],
      { title: "Invented Rewards" },
    );
    expect(out.layout?.sign).toBe("card");
    expect(amounts(out)).toEqual([3000, -2000]);
  });

  it("a detected card with debit and credit columns that only balances as a bank is a bank", () => {
    const lines: Sketch[] = [
      { label: "Previous Balance", value: "100.00" },
      H,
      row("03/04/2031", "ALPHA", "90.00"),
      { label: "New Balance", value: "190.00" },
    ];
    const out = read(lines, { title: "Invented Account", drcr: true });
    expect(out.layout?.sign).toBe("bank");
    expect(amounts(out)).toEqual([9000]);
    expect(out.status).toBe("ok");
    // A given layout with the wrong kind is re-checked: the kind that balances is the one used.
    if (out.layout === null) throw new Error("no layout");
    const given = parsePdfText(sketch(lines, { title: "Invented Account", drcr: true }), {
      layout: { ...out.layout, sign: "card" },
    });
    expect(given.layout?.sign).toBe("bank");
    expect(given.status).toBe("ok");
  });

  it.each(["Deposits and Additions", "Deposits 90.00"])(
    "a checking statement with a %s heading is a bank statement whatever its balance labels",
    (heading) => {
      const out = read(
        [
          { label: "Previous Balance", value: "100.00" },
          { text: heading },
          H,
          row("03/04/2031", "ALPHA", "90.00"),
          { label: "New Balance", value: "190.00" },
        ],
        { title: "Invented Checking" },
      );
      expect(out.layout?.sign).toBe("bank");
      expect(amounts(out)).toEqual([9000]);
      expect(out.status).toBe("ok");
    },
  );

  it("a card statement that mentions a checking account stays a card statement", () => {
    const out = read(
      [
        { label: "Previous Balance", value: "100.00" },
        { text: "Pay from your checking account" },
        // Not a counted heading: an amount with no table directly below it.
        { text: "Deposits", amount: "0.00" },
        { text: "Activity" },
        { text: "Purchases" },
        H,
        row("03/04/2031", "ALPHA", "90.00"),
        { label: "New Balance", value: "190.00" },
      ],
      { title: "Credit Card Statement" },
    );
    expect(out.layout?.sign).toBe("card");
    expect(amounts(out)).toEqual([-9000]);
  });

  it.each(["Minimum Payment", "Card Account"])(
    "a card statement printing %s stays a card statement with a withdrawals section",
    (phrase) => {
      const out = read(
        [
          { text: phrase + " details" },
          { text: "Pay from your checking account" },
          { label: "Previous Balance", value: "100.00" },
          { text: "Cash Withdrawals" },
          H,
          row("03/04/2031", "ALPHA", "90.00"),
          { label: "New Balance", value: "190.00" },
        ],
        { title: "Invented Rewards" },
      );
      expect(out.layout?.sign).toBe("card");
      expect(amounts(out)).toEqual([-9000]);
      expect(out.status).toBe("ok");
    },
  );

  it("a deposits heading without the words checking or savings does not make a bank", () => {
    const out = read([{ text: "Deposits" }, H, row("03/04/2031", "ALPHA", "90.00")], {
      title: "Credit Card Statement",
    });
    expect(out.layout?.sign).toBe("card");
  });

  it("a bank layout saved after the change still knows the keys of the card reading", () => {
    const d = sketch(ROWS, { title: "Invented Checking" });
    const detected = parsePdfText(d, {});
    const saved = parsePdfText(d, { layout: detected.layout ?? undefined });
    expect(saved.statement?.lines).toEqual(detected.statement?.lines);
  });
});

describe("statements imported before headings were recognised", () => {
  let t: TestDb;
  beforeEach(() => {
    t = openTestDb();
  });
  afterEach(() => t.close());

  async function replan(d: PdfTextDocument) {
    const out = parsePdfText(d, {});
    const statement = out.statement as AccountStatement;
    const rootAsset = await t.repos.ledger.getSystemAccount("root_asset");
    if (!rootAsset) throw new Error("no root");
    const account = await t.repos.ledger.insertAccount({
      name: "Invented Checking",
      type: "ASSET",
      subtype: "bank",
      parent_id: rootAsset.id,
    });
    const plan = (s: AccountStatement) =>
      planStatementImport(t.repos, {
        account_id: account.id,
        format: "pdf",
        source_file: "invented.pdf",
        content_hash: "invented",
        statement: s,
        pdf: {
          method: "text",
          opening_balance_cents: null,
          opening_balance_date: null,
          checks: { ok: true, checks: [] },
        },
      });
    // The old reading: old keys, and the sign those keys hold.
    const old: AccountStatement = {
      ...statement,
      lines: statement.lines.map(({ previous_line_key, ...l }) => {
        const key = previous_line_key ?? l.line_key;
        return { ...l, line_key: key, amount_cents: Number(key.split(":")[2]) };
      }),
    };
    expect(new Set(old.lines.map((l) => l.line_key)).size).toBe(old.lines.length);
    const oldPlan = await plan(old);
    expect((await commitStatementImport(t.repos, oldPlan, { lines: {} })).created_count).toBe(
      old.lines.length,
    );
    const again = await plan(statement);
    const result = await commitStatementImport(t.repos, again, { lines: {} });
    return { again, result, old, statement };
  }

  it("are not posted twice, also when the old payee held the next heading", async () => {
    const { again, result, old, statement } = await replan(sketch(TWO_SECTIONS));
    expect(old.lines.map((l) => l.amount_cents)).toEqual([9000, 4000]);
    expect(statement.lines.every((l) => l.previous_line_key !== undefined)).toBe(true);
    expect(again.lines.map((l) => l.status)).toEqual(["already_imported", "already_imported"]);
    expect(again.opposite_direction_count).toBe(1);
    expect(result).toMatchObject({ created_count: 0, skipped_count: 2 });
  });

  it.each([
    ["deposit first", "Deposits", "Withdrawals"],
    ["withdrawal first", "Withdrawals", "Deposits"],
  ])("are not posted twice for equal lines on one day, %s", async (_n, a, b) => {
    const { again, result, old } = await replan(
      sketch([
        { text: a },
        H,
        row("03/04/2031", "BRANCH", "50.00"),
        { text: b },
        H,
        row("03/04/2031", "BRANCH", "50.00"),
      ]),
    );
    expect(old.lines.map((l) => l.line_key.split(":")[4])).toEqual(["0", "1"]);
    expect(again.lines.map((l) => l.status)).toEqual(["already_imported", "already_imported"]);
    expect(again.opposite_direction_count).toBe(1);
    expect(result.created_count).toBe(0);
  });
});

describe("default page-footer skip patterns (F23)", () => {
  const withFooter = (text: string) => bankDoc({ extra: [run(text, 280, 232)] });

  it("detects the two footer patterns as the default skip list", () => {
    expect(parsePdfText(bankDoc(), {}).layout?.skip_patterns).toEqual([
      "^page \\d+ of \\d+$",
      "^page \\d+$",
    ]);
  });

  it.each(["Page 1 of 2", "PAGE 12 OF 30", "Page 2"])(
    "hides the footer line %j inside the table band",
    (text) => {
      const out = parseOk(withFooter(text));
      expect(out.unparsed).toEqual([]);
      expect(out.statement.lines.map((l) => l.payee)).toEqual([
        "COFFEE SHOP",
        "PAYROLL",
        "GROCERY MART",
      ]);
    },
  );

  it("is the skip pattern that hides it: without the patterns the same footer is surfaced", () => {
    const d = withFooter("Page 1 of 2");
    const layout = parsePdfText(d, {}).layout!;
    const out = parsePdfText(d, { layout: { ...layout, skip_patterns: [] } });
    expect(out.unparsed.map((u) => u.raw)).toEqual(["Page 1 of 2"]);
  });

  it("does not hide other text that merely mentions a page", () => {
    const out = parseOk(withFooter("Continued on next page"));
    expect(out.unparsed.map((u) => u.raw)).toEqual(["Continued on next page"]);
  });
});
