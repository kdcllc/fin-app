import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isInvestmentOfx, parseInvestmentOfx } from "../../src/core/investments/import-ofx";
import { parseOfx } from "../../src/core/statement-ofx";

const dir = resolve(dirname(fileURLToPath(import.meta.url)), "../fixtures/investments-import/ofx");
const load = (name: string): string => readFileSync(resolve(dir, name), "utf8");
const sgml = load("invented-sgml.ofx");
const xml = load("invented-xml.ofx");

/** Elements of every INVTRANLIST in the fixture text (aggregates directly under the list). */
const ELEMENT_TAGS = [
  "BUYSTOCK", "BUYMF", "BUYOTHER", "BUYOPT", "SELLSTOCK", "SELLMF", "SELLOTHER", "INCOME",
  "REINVEST", "INVBANKTRAN", "INVEXPENSE", "SPLIT", "RETOFCAP", "TRANSFER", "JRNLSEC",
  "MARGININTEREST", "CLOSUREOPT",
]; // prettier-ignore
const elementCount = (text: string): number =>
  (text.match(new RegExp(`<(${ELEMENT_TAGS.join("|")})>`, "g")) ?? []).length;

describe("parseInvestmentOfx", () => {
  const parsed = parseInvestmentOfx(sgml);
  const byKey = (k: string) => parsed.lines.find((l) => l.line_key === `fitid:${k}`);

  it("detects investment statements", () => {
    expect(isInvestmentOfx(sgml)).toBe(true);
    expect(isInvestmentOfx(xml)).toBe(true);
    expect(isInvestmentOfx("<OFX><BANKMSGSRSV1></BANKMSGSRSV1></OFX>")).toBe(false);
    expect(isInvestmentOfx("not ofx")).toBe(false);
  });

  it("maps every kind with signed quantity and net cash", () => {
    expect(byKey("B1001")).toMatchObject({
      kind: "buy",
      quantity: "10000000",
      amount_cents: -26000,
      fees_cents: 500,
      date: "2024-01-02",
    });
    expect(byKey("S1002")).toMatchObject({
      kind: "sell",
      quantity: "-4500000",
      amount_cents: 9000,
    });
    expect(byKey("D1003")).toMatchObject({ kind: "dividend", quantity: "0", amount_cents: 1234 });
    expect(byKey("I1004")).toMatchObject({ kind: "interest", amount_cents: 110 });
    expect(byKey("R1006")).toMatchObject({
      kind: "reinvested_dividend",
      quantity: "480000",
      amount_cents: 1234,
    });
    expect(byKey("C1007")).toMatchObject({ kind: "cash_in", amount_cents: 50000, security: null });
    expect(byKey("E1008")).toMatchObject({ kind: "fee", amount_cents: -325 });
    expect(byKey("P1009")).toMatchObject({ kind: "split", quantity: "10480000", amount_cents: 0 });
    expect(byKey("S2001")).toMatchObject({ kind: "sell", amount_cents: 5100 });
    expect(byKey("B2002")).toMatchObject({ kind: "buy", security: { kind: "other" } });
    expect(byKey("C2003")).toMatchObject({ kind: "cash_out", amount_cents: -4000 });
    expect(byKey("B2004")).toMatchObject({
      kind: "buy",
      security: { kind: "mutual_fund", symbol: "IGRFX" },
    });
    expect(byKey("S2005")?.kind).toBe("sell");
    expect(byKey("B1001")?.content_hash).toMatch(/^c:[0-9a-f]{16}$/);
    expect(byKey("B1001")?.security).toMatchObject({
      cusip: "FAKE00001",
      name: "Invented Widgets Inc",
      kind: "stock",
    });
  });

  it("reads the second INVSTMTRS", () => {
    expect(byKey("S2001")).toBeDefined();
    expect(parsed.positions).toHaveLength(2);
  });

  it("drops nothing: lines plus unparsed cover every element", () => {
    const notes = parsed.unparsed.filter((u) => u.content.includes("not in the SECLIST"));
    expect(notes).toHaveLength(1);
    const accountNotes = parsed.unparsed.filter((u) => u.content.includes("differs from"));
    expect(accountNotes).toHaveLength(1);
    const otherChildren = (sgml.match(/<(INVBAL|INVOOLIST|INV401K|INV401KBAL|MKTGINFO)>/g) ?? [])
      .length;
    const secEntries = (sgml.match(/<(STOCKINFO|MFINFO|OTHERINFO|DEBTINFO|OPTINFO)>/g) ?? [])
      .length;
    expect(otherChildren).toBe(2);
    expect(secEntries).toBe(4);
    const secUnparsed = parsed.unparsed.filter((u) => u.location.startsWith("SECLIST"));
    expect(secUnparsed).toHaveLength(1);
    expect(secUnparsed[0].content).toContain("Invented Nameless Corp");
    const stmtOther = parsed.unparsed.filter((u) =>
      /^INVSTMTRS #\d+ (INVBAL|INVOOLIST)$/.test(u.location),
    );
    expect(stmtOther).toHaveLength(otherChildren);
    expect(stmtOther.map((u) => u.content).join("\n")).toContain("OOBUYSTOCK");
    expect(
      parsed.unparsed.length -
        notes.length -
        accountNotes.length -
        otherChildren -
        secUnparsed.length +
        parsed.lines.length,
    ).toBe(elementCount(sgml));
    expect(elementCount(sgml)).toBe(23);
    for (const name of [
      "CGLONG",
      "CGSHORT",
      "RETOFCAP",
      "TRANSFER",
      "JRNLSEC",
      "MARGININTEREST",
      "CLOSUREOPT",
      "BUYOPT",
    ]) {
      expect(
        parsed.unparsed.some((u) => u.content.includes(name)),
        name,
      ).toBe(true);
    }
  });

  it("notes a differing account without leaking the full id", () => {
    const note = parsed.unparsed.find((u) => u.content.includes("differs from"));
    expect(note?.content).toContain("4321");
    expect(JSON.stringify(parsed.unparsed)).not.toContain("ACCT987654321");
    expect(JSON.stringify(parsed.unparsed)).not.toContain("987654321");
  });

  it("leaves a malformed entry out of lines with a reason", () => {
    expect(byKey("B1013")).toBeUndefined();
    expect(parsed.unparsed.some((u) => u.content.startsWith("invalid DTTRADE"))).toBe(true);
    const noUnits = parseInvestmentOfx(
      "<OFX><INVSTMTRS><INVTRANLIST><BUYSTOCK><INVBUY><INVTRAN><FITID>Q1<DTTRADE>20240102</INVTRAN><SECID><UNIQUEID>FAKE1<UNIQUEIDTYPE>CUSIP</SECID><TOTAL>-5.00</INVBUY></BUYSTOCK></INVTRANLIST></INVSTMTRS></OFX>",
    );
    expect(noUnits.lines).toHaveLength(0);
    expect(noUnits.unparsed.some((u) => u.content.startsWith("missing UNITS"))).toBe(true);
  });

  it("stages a line whose security is missing from the SECLIST as Unknown", () => {
    const line = byKey("D2007");
    expect(line?.security?.name).toBe("Unknown (CUSIP FAKE99999)");
  });

  it("masks the account id to its last 4 characters", () => {
    expect(parsed.account_hint).toBe("6789");
    expect(JSON.stringify(parsed)).not.toContain("ACCT12345");
    expect(JSON.stringify(parsed)).not.toContain("987654321");
  });

  it("gives the same staged lines for SGML and XML", () => {
    const x = parseInvestmentOfx(xml);
    const strip = (p: typeof parsed) => p.lines.map((l) => ({ ...l, source_location: "" }));
    expect(strip(x)).toEqual(strip(parsed));
    expect(x.unparsed).toHaveLength(parsed.unparsed.length);
    expect(x.account_hint).toBe(parsed.account_hint);
  });

  it("throws only when the file is not OFX", () => {
    expect(() => parseInvestmentOfx("hello")).toThrow();
  });

  it("lists bank and card statements of a combined file as not imported", () => {
    const mixed =
      "<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>USD<BANKACCTFROM><ACCTID>000111</BANKACCTFROM></STMTRS></STMTTRNRS></BANKMSGSRSV1>" +
      "<CREDITCARDMSGSRSV1><CCSTMTTRNRS><CCSTMTRS><CURDEF>USD<CCACCTFROM><ACCTID>000222</CCACCTFROM></CCSTMTRS></CCSTMTTRNRS></CREDITCARDMSGSRSV1>" +
      "<INVSTMTMSGSRSV1><INVSTMTTRNRS><INVSTMTRS><INVTRANLIST></INVTRANLIST></INVSTMTRS></INVSTMTTRNRS></INVSTMTMSGSRSV1></OFX>";
    const p = parseInvestmentOfx(mixed);
    const locs = p.unparsed.map((u) => u.location);
    expect(locs).toContain("STMTRS #1");
    expect(locs).toContain("CCSTMTRS #1");
    expect(p.unparsed.find((u) => u.location === "STMTRS #1")?.content).toMatch(
      /^bank\/card statement is not imported by the investments import: /,
    );
  });

  it("leaves the bank statement importer untouched", () => {
    expect(() => parseOfx(sgml)).toThrow(/No bank or credit-card/);
  });
});
