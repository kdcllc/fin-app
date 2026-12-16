import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  applyCsvMapping,
  csvHeaderSignature,
  csvMappingFitsTable,
  parseCsvTable,
} from "../../src/core/statement-csv";
import { StatementParseError, type CsvMapping } from "../../src/core/statement-types";

function fixture(name: string): string {
  return readFileSync(
    fileURLToPath(new URL(`../fixtures/statements/csv/${name}`, import.meta.url)),
    "utf8",
  );
}

function mapping(over: Partial<CsvMapping> = {}): CsvMapping {
  return {
    delimiter: ",",
    has_header: true,
    date_column: 0,
    date_format: "MM/DD/YYYY",
    description_column: 1,
    memo_column: null,
    amount: { kind: "signed", column: 2 },
    invert_sign: false,
    ...over,
  };
}

/** Map a single-amount-cell table to cents (or the unparsed reason). */
function amountOf(cell: string): number | string {
  const table = parseCsvTable(`2024-01-01,x,"${cell.replace(/"/g, '""')}"\n`, ",");
  const res = applyCsvMapping(table, mapping({ has_header: false, date_format: "YYYY-MM-DD" }));
  const st = res.statements[0];
  return st.lines.length > 0 ? st.lines[0].amount_cents : st.unparsed[0].reason;
}

describe("parseCsvTable", () => {
  it("handles quotes, embedded newlines, escaped quotes, BOM and trailing newline", () => {
    const t = parseCsvTable('﻿a,b\n"x\ny","he said ""hi"""\n');
    expect(t.delimiter).toBe(",");
    expect(t.rows).toEqual([
      ["a", "b"],
      ["x\ny", 'he said "hi"'],
    ]);
    expect(t.header_signature).toBe("a|b");
  });

  it("supports CR-only and CRLF record ends and drops blank rows", () => {
    expect(parseCsvTable("a,b\rc,d\r\n\r\n , \re,f").rows).toEqual([
      ["a", "b"],
      ["c", "d"],
      ["e", "f"],
    ]);
  });

  it("keeps cell text verbatim", () => {
    expect(parseCsvTable(" a , b \n").rows).toEqual([[" a ", " b "]]);
  });

  it("auto-detects delimiters and breaks ties toward comma", () => {
    expect(parseCsvTable("a;b;c\n1;2;3").delimiter).toBe(";");
    expect(parseCsvTable("a\tb\tc,d\n").delimiter).toBe("\t");
    expect(parseCsvTable("a;b,c\n").delimiter).toBe(",");
    expect(parseCsvTable("a;b\tc\n").delimiter).toBe(",");
    expect(parseCsvTable("abc\n").delimiter).toBe(",");
    expect(parseCsvTable('"a,b,c";d\n').delimiter).toBe(";");
  });

  it("honours an explicit delimiter", () => {
    expect(parseCsvTable("a;b,c", ",").rows).toEqual([["a;b", "c"]]);
  });

  it("throws on empty text and unterminated quotes with the line number", () => {
    expect(() => parseCsvTable("  \n ")).toThrowError(
      new StatementParseError("The CSV file is empty."),
    );
    expect(() => parseCsvTable(fixture("empty.csv"))).toThrow("The CSV file is empty.");
    expect(() => parseCsvTable('a,b\nc,"d\ne')).toThrowError(
      new StatementParseError("The CSV file has an unterminated quoted field starting on line 2."),
    );
  });
});

describe("csvHeaderSignature", () => {
  it("trims, lower-cases and joins with |", () => {
    expect(csvHeaderSignature([" Date ", "AMOUNT", "Memo"])).toBe("date|amount|memo");
  });
});

describe("applyCsvMapping fixtures", () => {
  it("bank-signed.csv", () => {
    const table = parseCsvTable(fixture("bank-signed.csv"));
    expect(table.delimiter).toBe(",");
    expect(table.header_signature).toBe("date|description|memo|amount");
    const res = applyCsvMapping(
      table,
      mapping({ memo_column: 2, amount: { kind: "signed", column: 3 } }),
    );
    expect(res.format).toBe("csv");
    expect(res.file_unparsed).toEqual([]);
    const st = res.statements[0];
    expect(st.key).toBeNull();
    expect(st.currency).toBeNull();
    expect(st.ledger_balance).toBeNull();
    expect(st.period_start).toBe("2024-01-05");
    expect(st.period_end).toBe("2024-01-31");
    expect(st.unparsed).toEqual([]);
    expect(
      st.lines.map((l) => [l.line_key, l.date, l.amount_cents, l.payee, l.memo, l.check_number]),
    ).toEqual([
      [
        'csv:2024-01-05|-4510|ACME, Inc "Store"|weekly|0',
        "2024-01-05",
        -4510,
        'ACME, Inc "Store"',
        "weekly",
        null,
      ],
      ["csv:2024-01-06|-450|Coffee||0", "2024-01-06", -450, "Coffee", null, null],
      ["csv:2024-01-06|-450|Coffee||1", "2024-01-06", -450, "Coffee", null, null],
      ["csv:2024-01-31|123456|Salary||0", "2024-01-31", 123456, "Salary", null, null],
    ]);
    expect(st.lines[1].raw).toBe("01/06/2024,Coffee,,(4.50)");
  });

  it("card-debit-credit.csv", () => {
    const table = parseCsvTable(fixture("card-debit-credit.csv"));
    expect(table.delimiter).toBe(";");
    const res = applyCsvMapping(
      table,
      mapping({
        delimiter: ";",
        date_format: "DD/MM/YYYY",
        amount: { kind: "debit_credit", debit_column: 2, credit_column: 3 },
      }),
    );
    const st = res.statements[0];
    expect(st.unparsed).toEqual([]);
    expect(st.period_start).toBe("2024-02-15");
    expect(st.period_end).toBe("2024-03-20");
    expect(st.lines.map((l) => [l.line_key, l.date, l.amount_cents, l.payee, l.memo])).toEqual([
      ["csv:2024-02-15|-4025|Fuel||0", "2024-02-15", -4025, "Fuel", null],
      ["csv:2024-02-16|1250|Refund||0", "2024-02-16", 1250, "Refund", null],
      ["csv:2024-03-20|-123450|Big buy||0", "2024-03-20", -123450, "Big buy", null],
    ]);
    const inv = applyCsvMapping(
      table,
      mapping({
        delimiter: ";",
        date_format: "DD/MM/YYYY",
        amount: { kind: "debit_credit", debit_column: 2, credit_column: 3 },
        invert_sign: true,
      }),
    );
    expect(inv.statements[0].lines.map((l) => l.amount_cents)).toEqual([4025, -1250, 123450]);
  });

  it("bad-rows.csv surfaces every bad row", () => {
    const res = applyCsvMapping(
      parseCsvTable(fixture("bad-rows.csv")),
      mapping({ amount: { kind: "debit_credit", debit_column: 2, credit_column: 3 } }),
    );
    const st = res.statements[0];
    expect(st.unparsed).toEqual([
      {
        location: "row 2",
        reason: "invalid date '02/30/2024' for format MM/DD/YYYY",
        raw: "02/30/2024,Bad date,5.00,",
      },
      { location: "row 3", reason: "invalid amount 'abc'", raw: "03/01/2024,Bad amount,abc," },
      {
        location: "row 4",
        reason: "row has 2 columns; the mapping needs 4",
        raw: "03/02/2024,Short",
      },
      {
        location: "row 5",
        reason: "both debit and credit are filled",
        raw: "03/03/2024,Both,1.00,2.00",
      },
    ]);
    expect(st.lines.map((l) => [l.line_key, l.date, l.amount_cents, l.payee, l.memo])).toEqual([
      ["csv:2024-03-04|-300|Good||0", "2024-03-04", -300, "Good", null],
    ]);
    expect(st.period_start).toBe("2024-03-04");
    expect(st.period_end).toBe("2024-03-04");
  });

  it("no-header.csv (tab, M/D/YY)", () => {
    const table = parseCsvTable(fixture("no-header.csv"));
    expect(table.delimiter).toBe("\t");
    const res = applyCsvMapping(
      table,
      mapping({ delimiter: "\t", has_header: false, date_format: "M/D/YY" }),
    );
    const st = res.statements[0];
    expect(st.unparsed).toEqual([]);
    expect(
      st.lines.map((l) => [l.line_key, l.date, l.amount_cents, l.payee, l.memo, l.raw]),
    ).toEqual([
      [
        "csv:2024-01-05|-350|Coffee||0",
        "2024-01-05",
        -350,
        "Coffee",
        null,
        "1/5/24\tCoffee\t-3.50",
      ],
      [
        "csv:2024-12-31|-100000|Rent||0",
        "2024-12-31",
        -100000,
        "Rent",
        null,
        "12/31/24\tRent\t-1,000.00",
      ],
    ]);
    expect(st.period_start).toBe("2024-01-05");
    expect(st.period_end).toBe("2024-12-31");
  });

  it("empty data yields null period", () => {
    const res = applyCsvMapping(parseCsvTable("Date,Desc,Amt\n"), mapping());
    expect(res.statements[0].lines).toEqual([]);
    expect(res.statements[0].period_start).toBeNull();
    expect(res.statements[0].period_end).toBeNull();
  });

  it("trims payee and memo, nulls empties, and takes min/max period", () => {
    const table = parseCsvTable(
      "2024-03-01,  Shop  ,  note  ,1.00\n2024-01-15,   ,   ,2.00\n",
      ",",
    );
    const res = applyCsvMapping(
      table,
      mapping({
        has_header: false,
        date_format: "YYYY-MM-DD",
        memo_column: 2,
        amount: { kind: "signed", column: 3 },
      }),
    );
    const st = res.statements[0];
    expect(st.lines.map((l) => [l.line_key, l.payee, l.memo])).toEqual([
      ["csv:2024-03-01|100|Shop|note|0", "Shop", "note"],
      ["csv:2024-01-15|200|||0", null, null],
    ]);
    expect(st.period_start).toBe("2024-01-15");
    expect(st.period_end).toBe("2024-03-01");
  });
});

describe("applyCsvMapping amounts and dates", () => {
  it.each([
    ["12,5", 1250],
    ["12,50", 1250],
    ["1,234", 123400],
    ["$ 1,234.56", 123456],
    ["(4.50)", -450],
    ["4.50-", -450],
    ["-4.50", -450],
    ["12.500", 1250],
    ["0.07", 7],
  ])("amount %s -> %d", (cell, cents) => {
    expect(amountOf(cell)).toBe(cents);
  });

  it.each(["1.234,56", "abc", "1.234", "12,345,6", "1,23.45", ""])("invalid amount %j", (cell) => {
    expect(amountOf(cell)).toBe(`invalid amount '${cell}'`);
  });

  it("invert_sign negates", () => {
    const t = parseCsvTable("2024-01-01,x,5.00\n", ",");
    const res = applyCsvMapping(
      t,
      mapping({ has_header: false, date_format: "YYYY-MM-DD", invert_sign: true }),
    );
    expect(res.statements[0].lines[0].amount_cents).toBe(-500);
  });

  it("reports no amount for empty debit and credit", () => {
    const t = parseCsvTable("2024-01-01,x,,\n", ",");
    const res = applyCsvMapping(
      t,
      mapping({
        has_header: false,
        date_format: "YYYY-MM-DD",
        amount: { kind: "debit_credit", debit_column: 2, credit_column: 3 },
      }),
    );
    expect(res.statements[0].unparsed[0].reason).toBe("no amount");
  });

  it("date formats", () => {
    const run = (cell: string, fmt: CsvMapping["date_format"]): string => {
      const res = applyCsvMapping(
        parseCsvTable(`${cell},x,1.00\n`, ","),
        mapping({ has_header: false, date_format: fmt }),
      );
      const st = res.statements[0];
      return st.lines.length > 0 ? st.lines[0].date : st.unparsed[0].reason;
    };
    expect(run("2024-02-29", "YYYY-MM-DD")).toBe("2024-02-29");
    expect(run("2024-2-29", "YYYY-MM-DD")).toBe("invalid date '2024-2-29' for format YYYY-MM-DD");
    expect(run("3/4/2024", "MM/DD/YYYY")).toBe("2024-03-04");
    expect(run("3/4/2024", "DD/MM/YYYY")).toBe("2024-04-03");
    expect(run("3/4/24", "M/D/YY")).toBe("2024-03-04");
    expect(run("3/4/24", "D/M/YY")).toBe("2024-04-03");
    expect(run("3/4/2024", "M/D/YY")).toBe("invalid date '3/4/2024' for format M/D/YY");
    expect(run("2023-02-29", "YYYY-MM-DD")).toBe("invalid date '2023-02-29' for format YYYY-MM-DD");
  });
});

describe("applyCsvMapping validation", () => {
  const table = parseCsvTable("a,b,c\n1,2,3\n");
  const err = (m: CsvMapping): string => {
    try {
      applyCsvMapping(table, m);
    } catch (e) {
      expect(e).toBeInstanceOf(StatementParseError);
      return (e as Error).message;
    }
    return "no error";
  };

  it("rejects bad columns", () => {
    expect(err(mapping({ date_column: -1 }))).toMatch(/^Invalid CSV mapping: /);
    expect(err(mapping({ date_column: 0.5 }))).toMatch(/^Invalid CSV mapping: /);
    expect(err(mapping({ memo_column: 1 }))).toMatch(/^Invalid CSV mapping: /);
    expect(err(mapping({ amount: { kind: "signed", column: 0 } }))).toMatch(
      /^Invalid CSV mapping: /,
    );
    expect(
      err(mapping({ amount: { kind: "debit_credit", debit_column: 2, credit_column: 2 } })),
    ).toMatch(/^Invalid CSV mapping: /);
  });

  it("rejects a delimiter mismatch", () => {
    expect(err(mapping({ delimiter: ";" }))).toBe(
      "Invalid CSV mapping: delimiter does not match the parsed table",
    );
  });

  it("accepts a valid mapping", () => {
    expect(err(mapping())).toBe("no error");
  });
});

describe("csvMappingFitsTable", () => {
  const headed = parseCsvTable("Date,Memo,Amount\n01/05/2024,Coffee,-3.50\n");
  const bare = parseCsvTable("01/05/2024,Coffee,-3.50\n");

  it("with a header needs a non-empty equal signature", () => {
    const m = mapping({ amount: { kind: "signed", column: 2 } });
    expect(csvMappingFitsTable(headed, m, headed.header_signature)).toBe(true);
    expect(csvMappingFitsTable(headed, m, "date|memo|total")).toBe(false);
    expect(csvMappingFitsTable(headed, m, "")).toBe(false);
  });

  it("without a header needs the columns and a parsable date and amount in the first row", () => {
    const m = mapping({ has_header: false, amount: { kind: "signed", column: 2 } });
    expect(csvMappingFitsTable(bare, m, "")).toBe(true);
    // the first row of a headed file is its header: the date does not parse
    expect(csvMappingFitsTable(headed, m, "")).toBe(false);
  });

  it("without a header rejects a missing column and a wrong date format", () => {
    const base = { has_header: false } as const;
    expect(
      csvMappingFitsTable(bare, mapping({ ...base, amount: { kind: "signed", column: 3 } }), ""),
    ).toBe(false);
    expect(
      csvMappingFitsTable(
        bare,
        mapping({ ...base, memo_column: 5, amount: { kind: "signed", column: 2 } }),
        "",
      ),
    ).toBe(false);
    expect(
      csvMappingFitsTable(
        bare,
        mapping({ ...base, date_format: "YYYY-MM-DD", amount: { kind: "signed", column: 2 } }),
        "",
      ),
    ).toBe(false);
  });

  it("without a header accepts debit and credit when at least one cell is money", () => {
    const table = parseCsvTable("01/05/2024,Coffee,,3.50\n");
    const m = mapping({
      has_header: false,
      amount: { kind: "debit_credit", debit_column: 2, credit_column: 3 },
    });
    expect(csvMappingFitsTable(table, m, "")).toBe(true);
    const none = parseCsvTable("01/05/2024,Coffee,x,y\n");
    expect(csvMappingFitsTable(none, m, "")).toBe(false);
  });
});

describe("uncertain direction", () => {
  const marks = (rows: string[], over: Partial<CsvMapping> = {}) =>
    applyCsvMapping(
      parseCsvTable(`${["Date,Text,Amount,Other", ...rows].join("\n")}\n`, ","),
      mapping({ date_format: "YYYY-MM-DD", ...over }),
    ).statements[0].lines.map((l) => [l.amount_cents, l.direction_uncertain]);

  it("marks every line of an all-positive signed column and changes no amount", () => {
    expect(marks(["2031-03-04,Alpha,41.00,", "2031-03-05,Beta,7.00,"])).toEqual([
      [4100, true],
      [700, true],
    ]);
  });

  it("marks nothing for one line, a negative amount or debit and credit columns", () => {
    expect(marks(["2031-03-04,Alpha,41.00,"])).toEqual([[4100, undefined]]);
    expect(marks(["2031-03-04,Alpha,41.00,", "2031-03-05,Beta,-7.00,"])).toEqual([
      [4100, undefined],
      [-700, undefined],
    ]);
    expect(
      marks(["2031-03-04,Alpha,,41.00", "2031-03-05,Beta,,7.00"], {
        amount: { kind: "debit_credit", debit_column: 2, credit_column: 3 },
      }),
    ).toEqual([
      [4100, undefined],
      [700, undefined],
    ]);
  });

  it("sees the sign of a row whose date is unreadable", () => {
    expect(
      marks(["2031-03-04,Alpha,41.00,", "2031-03-05,Beta,7.00,", "nope,Gamma,-3.00,"]),
    ).toEqual([
      [4100, undefined],
      [700, undefined],
    ]);
  });
});

describe("check column", () => {
  const CSV =
    "Date,Description,Amount,Check\n" +
    "2024-03-05,Example Store,-45.00,1001\n" +
    "2024-03-05,Example Store,-45.00,\n" +
    "2024-03-06,Example Payroll,1200.00,0\n" +
    "2024-03-07,Example Hardware,-9.99,0012\n" +
    "2024-03-08,Example Mart,-3.00,-\n";
  const base = (over: Partial<CsvMapping> = {}) => mapping({ date_format: "YYYY-MM-DD", ...over });
  const linesOf = (csv: string, m: CsvMapping) =>
    applyCsvMapping(parseCsvTable(csv), m).statements[0].lines;

  it("reads the trimmed cell as the check number, zeros and dashes as none", () => {
    const lines = linesOf(CSV, base({ check_column: 3 }));
    expect(lines.map((l) => l.check_number)).toEqual(["1001", null, null, "0012", null]);
    expect(lines.map((l) => l.memo)).toEqual([null, null, null, null, null]);
  });

  it("gives no check number without the field, and with null", () => {
    for (const m of [base(), base({ check_column: null })]) {
      expect(linesOf(CSV, m).every((l) => l.check_number === null)).toBe(true);
      expect(linesOf(CSV, m).every((l) => l.previous_line_key === undefined)).toBe(true);
    }
  });

  it("still reads a row that ends before the check column", () => {
    const csv = "Date,Description,Amount,Check\n2024-03-05,Example Store,-45.00\n";
    const st = applyCsvMapping(parseCsvTable(csv), base({ check_column: 3 })).statements[0];
    expect(st.unparsed).toEqual([]);
    expect(st.lines).toHaveLength(1);
    expect(st.lines[0].check_number).toBeNull();
  });

  it("still needs the other columns, and a distinct check column", () => {
    const csv = "Date,Description,Amount,Check\n2024-03-05,Example Store\n";
    const st = applyCsvMapping(parseCsvTable(csv), base({ check_column: 3 })).statements[0];
    expect(st.lines).toHaveLength(0);
    expect(st.unparsed).toHaveLength(1);
    const table = parseCsvTable(CSV);
    expect(() => applyCsvMapping(table, base({ check_column: 1 }))).toThrow(StatementParseError);
    expect(() => applyCsvMapping(table, base({ check_column: 2 }))).toThrow(/distinct/);
    expect(() => applyCsvMapping(table, base({ check_column: -1 }))).toThrow(/check_column/);
    expect(() => applyCsvMapping(table, base({ memo_column: 3, check_column: 3 }))).toThrow(
      /distinct/,
    );
  });

  it("is not part of whether a saved mapping fits", () => {
    const table = parseCsvTable("Date,Description,Amount\n2024-03-05,Example Store,-45.00\n");
    const withHeader = base({ check_column: 9 });
    expect(csvMappingFitsTable(table, withHeader, "date|description|amount")).toBe(true);
    const noHeader = base({ has_header: false, check_column: 9 });
    expect(
      csvMappingFitsTable(parseCsvTable("2024-03-05,Example Store,-45.00\n"), noHeader, ""),
    ).toBe(true);
  });

  it("leaves line_key as it was, with or without the column", () => {
    const keys = ["csv:2024-03-05|-4500|Example Store||0", "csv:2024-03-05|-4500|Example Store||1"];
    const csv =
      "Date,Description,Amount,Check\n2024-03-05,Example Store,-45.00,1001\n2024-03-05,Example Store,-45.00,\n";
    expect(linesOf(csv, base()).map((l) => l.line_key)).toEqual(keys);
    expect(linesOf(csv, base({ check_column: 3 })).map((l) => l.line_key)).toEqual(keys);
  });

  it("sets previous_line_key to the key the check cell as memo gave, counted over the file", () => {
    const lines = linesOf(CSV, base({ check_column: 3 }));
    expect(lines.map((l) => l.previous_line_key)).toEqual([
      "csv:2024-03-05|-4500|Example Store|1001|0",
      "csv:2024-03-05|-4500|Example Store||0",
      "csv:2024-03-06|120000|Example Payroll|0|0",
      "csv:2024-03-07|-999|Example Hardware|0012|0",
      "csv:2024-03-08|-300|Example Mart|-|0",
    ]);
  });

  it("sets it for a row whose key does not change only when it differs", () => {
    const csv = "Date,Description,Amount,Check\n2024-03-05,Example Store,-45.00,\n";
    const [line] = linesOf(csv, base({ check_column: 3 }));
    expect(line.previous_line_key).toBeUndefined();
    expect(line.line_key).toBe("csv:2024-03-05|-4500|Example Store||0");
  });

  it("works with a real memo column mapped as well", () => {
    const csv =
      "Date,Description,Amount,Check,Memo\n2024-03-05,Example Store,-45.00,1001,groceries\n";
    const [line] = linesOf(csv, base({ check_column: 3, memo_column: 4 }));
    expect(line.memo).toBe("groceries");
    expect(line.line_key).toBe("csv:2024-03-05|-4500|Example Store|groceries|0");
    expect(line.previous_line_key).toBe("csv:2024-03-05|-4500|Example Store|1001|0");
  });
});
