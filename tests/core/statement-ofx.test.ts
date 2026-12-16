import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isOfx, parseOfx, parseOfxAmountCents, parseOfxDate } from "../../src/core/statement-ofx";
import { decodeStatementBytes } from "../../src/core/statement-text";
import { StatementParseError } from "../../src/core/statement-types";

const dir = resolve(dirname(fileURLToPath(import.meta.url)), "../fixtures/statements/ofx");
const load = (name: string): string =>
  decodeStatementBytes(new Uint8Array(readFileSync(resolve(dir, name))));
const brief = (l: {
  line_key: string;
  date: string;
  amount_cents: number;
  payee: string | null;
  memo: string | null;
}) => [l.line_key, l.date, l.amount_cents, l.payee, l.memo];

describe("parseOfxAmountCents (R7)", () => {
  it.each([
    ["-12.5", -1250],
    ["+3", 300],
    ["12,50", 1250],
    ["1.230", 123],
    ["0", 0],
    ["-0.00", 0],
    ["  7.05 ", 705],
  ])("%s -> %d", (input, cents) => {
    expect(parseOfxAmountCents(input)).toBe(cents);
  });
  it.each(["1.234", "1e3", "", "abc", "1,234.50", ".5", "12.", "90071992547409.92"])(
    "%j is invalid",
    (input) => {
      expect(parseOfxAmountCents(input)).toBeNull();
    },
  );
});

describe("parseOfxDate (R8)", () => {
  it("accepts real dates and ignores time/tz", () => {
    expect(parseOfxDate("20240229")).toBe("2024-02-29");
    expect(parseOfxDate("20240131120000.000[-5:EST]")).toBe("2024-01-31");
  });
  it.each(["20230229", "20241301", "20240100", "20240431", "2024", "", "2024-01-01"])(
    "%j is invalid",
    (input) => {
      expect(parseOfxDate(input)).toBeNull();
    },
  );
});

describe("isOfx (R3)", () => {
  it("detects OFX in each fixture style, case-insensitively", () => {
    expect(isOfx(load("checking-v1.ofx"))).toBe(true);
    expect(isOfx(load("card-v2.ofx"))).toBe(true);
    expect(isOfx("<ofx><x></ofx>")).toBe(true);
    expect(isOfx(load("not-ofx.txt"))).toBe(false);
  });
  it("parseOfx refuses non-OFX", () => {
    expect(() => parseOfx(load("not-ofx.txt"))).toThrow(
      new StatementParseError("Not an OFX file: no <OFX> element was found."),
    );
  });
});

describe("checking-v1.ofx (SGML)", () => {
  const f = parseOfx(load("checking-v1.ofx"));
  const s = f.statements[0];
  it("reads the account and period", () => {
    expect(f.format).toBe("ofx");
    expect(f.statements).toHaveLength(1);
    expect(f.file_unparsed).toEqual([]);
    expect(s.key).toEqual({
      bank_id: "999000222",
      acct_id: "123456789",
      acct_type: "CHECKING",
      statement_key: "ofx:999000222:123456789",
    });
    expect(s.currency).toBe("USD");
    expect(s.period_start).toBe("2024-01-01");
    expect(s.period_end).toBe("2024-01-31");
    expect(s.ledger_balance).toEqual({ amount_cents: 123456, date: "2024-01-31" });
  });
  it("reads every parsed line with exact values", () => {
    expect(s.lines.map(brief)).toEqual([
      ["ofx:T001", "2024-01-05", -4567, "Café Rouge", "Lunch"],
      ["ofx:T002", "2024-01-08", 250000, "ACME PAYROLL", "Salary"],
      ["ofxh:2024-01-10|-1250|CORNER STORE||0", "2024-01-10", -1250, "CORNER STORE", null],
      ["ofx:T006", "2024-01-20", -8000, "Landlord Inc", null],
      ["ofxh:2024-01-10|-1250|CORNER STORE||1", "2024-01-10", -1250, "CORNER STORE", null],
    ]);
    expect(s.lines[3].check_number).toBe("1001");
    expect(s.lines[0].check_number).toBeNull();
    expect(s.lines[0].raw.startsWith("<STMTTRN>")).toBe(true);
    expect(s.lines[0].raw.endsWith("</STMTTRN>")).toBe(true);
  });
  it("surfaces unreadable blocks", () => {
    expect(s.unparsed.map((u) => [u.location, u.reason])).toEqual([
      ["STMTTRN #4", "missing or invalid TRNAMT"],
      ["STMTTRN #5", "missing or invalid DTPOSTED"],
    ]);
    expect(s.unparsed[0].raw).toContain("BROKEN AMOUNT");
    expect(s.unparsed[1].raw).toContain("BROKEN DATE");
  });
});

describe("card-v2.ofx (XML)", () => {
  const f = parseOfx(load("card-v2.ofx"));
  const s = f.statements[0];
  it("reads the card statement", () => {
    expect(f.statements).toHaveLength(1);
    expect(s.key).toEqual({
      bank_id: null,
      acct_id: "4111111111111111",
      acct_type: "CREDITCARD",
      statement_key: "ofx::4111111111111111",
    });
    expect(s.currency).toBe("USD");
    expect(s.period_start).toBe("2024-02-01");
    expect(s.period_end).toBe("2024-02-29");
    expect(s.ledger_balance).toEqual({ amount_cents: -123450, date: "2024-02-29" });
    expect(s.unparsed).toEqual([]);
  });
  it("decodes entities and keeps OFX signs", () => {
    expect(s.lines.map(brief)).toEqual([
      ["ofx:C001", "2024-02-03", -2340, "A&B Wireless", "Monthly bill"],
      ["ofx:C002", "2024-02-10", -450, "Café Noir", null],
      ["ofx:C003", "2024-02-20", 15000, "PAYMENT THANK YOU", null],
    ]);
  });
});

describe("quicken.qfx", () => {
  const s = parseOfx(load("quicken.qfx")).statements[0];
  it("parses QFX with INTU.BID", () => {
    expect(load("quicken.qfx")).toContain("<INTU.BID>3000");
    expect(s.key).toEqual({
      bank_id: "222333444",
      acct_id: "987654321",
      acct_type: "SAVINGS",
      statement_key: "ofx:222333444:987654321",
    });
    expect(s.period_start).toBe("2024-03-01");
    expect(s.period_end).toBe("2024-03-15");
    expect(s.ledger_balance).toEqual({ amount_cents: 500000, date: "2024-03-15" });
    expect(s.lines.map(brief)).toEqual([
      ["ofx:Q100", "2024-03-05", 307, "INTEREST PAID", null],
      ["ofx:Q101", "2024-03-10", -725, "SERVICE FEE", "Monthly fee"],
    ]);
    expect(s.unparsed).toEqual([]);
  });
});

describe("two-accounts.ofx", () => {
  const f = parseOfx(load("two-accounts.ofx"));
  it("yields one statement per STMTRS", () => {
    expect(
      f.statements.map((s) => [s.key?.statement_key, s.key?.bank_id, s.key?.acct_type, s.currency]),
    ).toEqual([
      ["ofx:111:AAA", "111", "CHECKING", "USD"],
      ["ofx::BBB", null, "MONEYMRKT", "EUR"],
    ]);
    expect(f.statements.map((s) => s.lines.map(brief))).toEqual([
      [["ofx:1", "2024-04-02", -1000, "ONE", null]],
      [["ofx:1", "2024-04-03", 2000, "TWO", null]],
    ]);
    expect(
      f.statements.map((s) => [s.period_start, s.period_end, s.ledger_balance, s.unparsed]),
    ).toEqual([
      ["2024-04-01", "2024-04-30", null, []],
      ["2024-04-01", "2024-04-30", null, []],
    ]);
    expect(f.file_unparsed).toEqual([]);
  });
});

describe("whole-file refusals and edge cases", () => {
  it("refuses investment-only files", () => {
    expect(() => parseOfx(load("investment-only.ofx"))).toThrow(
      new StatementParseError("No bank or credit-card statement was found in the OFX file."),
    );
  });
  it("reports INVSTMTRS next to a bank statement", () => {
    const f = parseOfx(
      "<OFX><STMTRS><BANKACCTFROM><ACCTID>A</ACCTID></BANKACCTFROM></STMTRS><INVSTMTRS><ACCTID>X</ACCTID></INVSTMTRS></OFX>",
    );
    expect(f.statements).toHaveLength(1);
    expect(f.statements[0].key?.acct_type).toBe("CHECKING");
    expect(f.file_unparsed.map((u) => [u.location, u.reason])).toEqual([
      ["INVSTMTRS #1", "investment statements are not supported"],
    ]);
  });
  it("surfaces a statement lacking ACCTID and refuses when none is readable", () => {
    const ok = "<STMTRS><BANKACCTFROM><ACCTID>A</ACCTID></BANKACCTFROM></STMTRS>";
    const bad = "<CCSTMTRS><CCACCTFROM></CCACCTFROM></CCSTMTRS>";
    const f = parseOfx(`<OFX>${ok}${bad}</OFX>`);
    expect(f.statements).toHaveLength(1);
    expect(f.file_unparsed.map((u) => [u.location, u.reason])).toEqual([
      ["CCSTMTRS #1", "statement has no ACCTID"],
    ]);
    expect(() => parseOfx(`<OFX>${bad}</OFX>`)).toThrow(
      new StatementParseError("No readable statement was found in the OFX file."),
    );
  });
  it("surfaces invalid ledger balance and period dates, and sub-cent amounts", () => {
    const f = parseOfx(
      `<OFX><STMTRS><BANKACCTFROM><ACCTID>A</ACCTID></BANKACCTFROM>
<BANKTRANLIST><DTSTART>20230229<DTEND>20240131
<STMTTRN><DTPOSTED>20240105<TRNAMT>1.234<FITID>F1</STMTTRN>
</BANKTRANLIST><LEDGERBAL><BALAMT>x<DTASOF>20240131</LEDGERBAL></STMTRS></OFX>`,
    );
    const s = f.statements[0];
    expect(s.period_start).toBeNull();
    expect(s.period_end).toBe("2024-01-31");
    expect(s.ledger_balance).toBeNull();
    expect(s.lines).toEqual([]);
    expect(s.unparsed.map((u) => [u.location, u.reason])).toEqual([
      ["BANKTRANLIST", "invalid DTSTART"],
      ["LEDGERBAL", "missing or invalid LEDGERBAL BALAMT/DTASOF"],
      ["STMTTRN #1", "TRNAMT has sub-cent precision"],
    ]);
  });
  it("decodes named and numeric entities in values", () => {
    const f = parseOfx(
      "<OFX><STMTRS><BANKACCTFROM><ACCTID>A</BANKACCTFROM><BANKTRANLIST><STMTTRN><DTPOSTED>20240105<TRNAMT>-1.00<FITID>E1<NAME>a &lt;b&gt; &quot;c&quot; &apos;d&apos; &#xE9;&#233; &amp;lt;<MEMO>R&D</STMTTRN></BANKTRANLIST></STMTRS></OFX>",
    );
    expect(f.statements[0].lines.map(brief)).toEqual([
      ["ofx:E1", "2024-01-05", -100, "a <b> \"c\" 'd' éé &lt;", "R&D"],
    ]);
  });
  it("keeps the payee when an empty unclosed leaf precedes NAME", () => {
    const f = parseOfx(
      "<OFX><STMTRS><BANKACCTFROM><ACCTID>A</ACCTID></BANKACCTFROM><BANKTRANLIST><STMTTRN>\n<DTPOSTED>20240105\n<TRNAMT>-1.00\n<FITID>X1\n<CHECKNUM>\n<NAME>FOO\n<MEMO>bar\n</STMTTRN></BANKTRANLIST></STMTRS></OFX>",
    );
    expect(f.statements[0].lines.map(brief)).toEqual([
      ["ofx:X1", "2024-01-05", -100, "FOO", "bar"],
    ]);
  });
  it("is case-insensitive and falls back to PAYEE NAME", () => {
    const f = parseOfx(
      "<ofx><stmtrs><bankacctfrom><acctid>A</acctid></bankacctfrom><banktranlist><stmttrn><dtposted>20240105<trnamt>-1.00<payee><name>  Foo   Bar </name></payee></stmttrn></banktranlist></stmtrs></ofx>",
    );
    expect(f.statements[0].lines.map(brief)).toEqual([
      ["ofxh:2024-01-05|-100|Foo   Bar||0", "2024-01-05", -100, "Foo   Bar", null],
    ]);
  });
  it("keeps STMTTRN blocks outside the first BANKTRANLIST", () => {
    const f = parseOfx(
      `<OFX><STMTRS><BANKACCTFROM><ACCTID>A</ACCTID></BANKACCTFROM>
<BANKTRANLIST><STMTTRN><DTPOSTED>20240105<TRNAMT>-1.00<FITID>1</STMTTRN></BANKTRANLIST>
<STMTTRN><DTPOSTED>20240106<TRNAMT>-2.00<FITID>2</STMTTRN>
<BANKTRANLIST><STMTTRN><DTPOSTED>20240107<TRNAMT>-3.00<FITID>3</STMTTRN></BANKTRANLIST>
</STMTRS></OFX>`,
    );
    expect(f.statements[0].lines.map((l) => l.line_key)).toEqual(["ofx:1", "ofx:2", "ofx:3"]);
    expect(f.statements[0].unparsed).toEqual([]);
  });
});

describe("uncertain direction", () => {
  const parse = (card: boolean, rows: [string, string][]) => {
    const trns = rows.map(
      ([type, amt], i) =>
        `<STMTTRN><TRNTYPE>${type}<DTPOSTED>20310304<TRNAMT>${amt}<FITID>Z${i}<NAME>Invented</STMTTRN>`,
    );
    const from = card
      ? "<CCACCTFROM><ACCTID>INVENTED</CCACCTFROM>"
      : "<BANKACCTFROM><BANKID>INV<ACCTID>INVENTED<ACCTTYPE>CHECKING</BANKACCTFROM>";
    const tag = card ? "CCSTMTRS" : "STMTRS";
    return parseOfx(
      `<OFX><${tag}><CURDEF>USD${from}<BANKTRANLIST>${trns.join("")}</BANKTRANLIST></${tag}></OFX>`,
    ).statements[0].lines.map((l) => [l.amount_cents, l.direction_uncertain]);
  };

  it("marks a positive amount of every money-out type and leaves it unchanged", () => {
    const types = "ATM CASH CHECK DEBIT FEE SRVCHG POS PAYMENT DIRECTDEBIT REPEATPMT cash".split(
      " ",
    );
    expect(
      parse(
        false,
        types.map((t) => [t, "41.00"]),
      ),
    ).toEqual(types.map(() => [4100, true]));
  });

  it("does not mark a negative amount, a zero or a money-in type", () => {
    expect(
      parse(false, [
        ["CASH", "-41.00"],
        ["CASH", "0.00"],
        ["CREDIT", "41.00"],
        ["DEP", "41.00"],
      ]),
    ).toEqual([
      [-4100, undefined],
      [0, undefined],
      [4100, undefined],
      [4100, undefined],
    ]);
  });

  it("treats PAYMENT as normal on a card statement only", () => {
    expect(
      parse(true, [
        ["PAYMENT", "41.00"],
        ["FEE", "41.00"],
      ]),
    ).toEqual([
      [4100, undefined],
      [4100, true],
    ]);
  });
});
