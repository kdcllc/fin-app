import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeStagedLine, parseCsvTable, type StagedInvestmentLine } from "../../src/core";
import {
  guessInvestmentCsvMapping,
  investmentCsvHeaderSignature,
  loadInvestmentCsvMapping,
  parseInvestmentCsv,
  loadInvestmentCsvMappingChecked,
  saveInvestmentCsvMapping,
  validateInvestmentCsvMapping,
  type InvestmentCsvMapping,
} from "../../src/core/investments/import-csv";
import { openTestDb, type TestDb } from "../support/test-db";

// Invented brokers, FAKE tickers, quantities and prices only (CLAUDE.md rule 6).
const dir = "tests/fixtures/investments-import/csv/";
const read = (name: string): string => readFileSync(dir + name, "utf8");

function guessed(text: string, extra: Partial<InvestmentCsvMapping["actions"]> = {}) {
  const table = parseCsvTable(text);
  const m = guessInvestmentCsvMapping(table.rows[0], table.rows.slice(1));
  return { table, mapping: { ...m, actions: { ...m.actions, ...extra } } as InvestmentCsvMapping };
}

/** Cells that are non-empty in the data rows, and how many of them the parser must have used. */
function accounting(text: string, mapping: InvestmentCsvMapping) {
  const table = parseCsvTable(text);
  const parsed = parseInvestmentCsv(text, mapping);
  const mapped = new Set(Object.values(mapping.columns).filter((c): c is number => c !== null));
  const lineRows = new Set(parsed.lines.map((l) => l.source_location));
  let total = 0;
  let used = 0;
  table.rows.slice(1).forEach((row, i) => {
    row.forEach((cell, c) => {
      if (cell.trim() === "") return;
      total++;
      if (lineRows.has(`row ${i + 2}`) && mapped.has(c)) used++;
    });
  });
  return { parsed, total, used };
}

describe("investment CSV: guess and parse", () => {
  it("guesses the columns and action words of broker A", () => {
    const { mapping } = guessed(read("broker-a.csv"));
    expect(mapping.columns).toMatchObject({
      date: 0,
      action: 1,
      symbol: 2,
      description: 3,
      quantity: 4,
      price: 5,
      fees: 6,
      amount: 7,
      transaction_id: 8,
    });
    expect(mapping.date_format).toBe("YYYY-MM-DD");
    expect(mapping.actions["you bought"]).toBe("buy");
    expect(mapping.actions["reinvestment"]).toBe("reinvested_dividend");
    expect(mapping.actions["margin interest adj"]).toBe("interest");
  });

  it("parses broker A (comma, ISO dates, positive buy amounts) to the net-cash convention", () => {
    const { mapping } = guessed(read("broker-a.csv"), { "margin interest adj": "ignore" });
    const { parsed } = accounting(read("broker-a.csv"), mapping);
    const by = (k: string) => parsed.lines.find((l) => l.kind === k) as StagedInvestmentLine;
    expect(by("buy")).toMatchObject({
      date: "2024-03-01",
      quantity: "10000000",
      amount_cents: -25600,
      fees_cents: 100,
      line_key: "csvid:A-1001",
    });
    expect(by("sell")).toMatchObject({ quantity: "-4000000", amount_cents: 10750 });
    expect(by("dividend")).toMatchObject({ quantity: "0", amount_cents: 320 });
    expect(by("reinvested_dividend")).toMatchObject({ quantity: "123400", amount_cents: 320 });
    expect(by("cash_in")).toMatchObject({ amount_cents: 50000, security: null });
  });

  it("parses broker B (semicolon, DD/MM/YY style, comma decimals, parentheses)", () => {
    const { mapping } = guessed(read("broker-b.csv"));
    expect(mapping.number_style).toBe("eu");
    expect(mapping.date_format).toBe("D/M/YY");
    const { parsed } = accounting(read("broker-b.csv"), mapping);
    expect(parsed.lines.map((l) => [l.kind, l.date, l.quantity, l.amount_cents])).toEqual([
      ["buy", "2024-04-15", "1250000", -1250],
      ["cash_out", "2024-04-16", "0", -4000],
      ["fee", "2024-04-17", "0", -200],
    ]);
    expect(parsed.lines[0].security?.symbol).toBe("exb");
    expect(parsed.lines[0].line_key).toMatch(/^h:/);
  });

  it("a CSV buy hashes like its OFX twin (same content hash)", () => {
    const { mapping } = guessed(read("broker-a.csv"));
    const csv = parseInvestmentCsv(read("broker-a.csv"), mapping).lines.find(
      (l) => l.kind === "buy",
    ) as StagedInvestmentLine;
    const ofx = makeStagedLine({
      line_key: "fitid:OFX-77",
      kind: "buy",
      date: "2024-03-01",
      security: { cusip: null, symbol: "EXA", name: "Example Alpha Corp", kind: "stock" },
      quantity: "10000000",
      amount_cents: -25600,
      source_location: "INVBUY",
    });
    expect(csv.content_hash).toBe(ofx.content_hash);
  });

  it("accounts for every cell: used + unparsed = all non-empty cells", () => {
    for (const name of ["broker-a.csv", "broker-b.csv", "broker-a-later.csv"]) {
      const { mapping } = guessed(read(name));
      const { parsed, total, used } = accounting(read(name), mapping);
      expect(used + parsed.unparsed.length).toBe(total);
    }
    // Unmapped action word, an ignored word, a footer row and an unmapped column are all listed.
    const { mapping } = guessed(read("broker-a.csv"), { "margin interest adj": "ignore" });
    const { parsed } = accounting(read("broker-a.csv"), mapping);
    const text = parsed.unparsed.map((u) => `${u.location} ${u.content}`).join("\n");
    expect(text).toContain("Odd item");
    expect(text).toContain("Total");
    expect(text).toContain("(Note)");
    expect(parsed.lines).toHaveLength(5);
  });

  it("lists a row with a bad date or amount whole, with the reason", () => {
    const text = "Date,Action,Symbol,Amount\n2024-13-45,Buy,EXA,10.00\n2024-01-02,Buy,EXA,abc\n";
    const { mapping } = guessed(text);
    const { parsed, total, used } = accounting(text, mapping);
    expect(parsed.lines).toHaveLength(0);
    expect(parsed.unparsed.map((u) => u.content).join("|")).toContain("invalid date");
    expect(parsed.unparsed.map((u) => u.content).join("|")).toContain("invalid amount");
    expect(used + parsed.unparsed.length).toBe(total);
  });

  it("keeps the line keys of shared rows when the mapping changes or the file overlaps", () => {
    const first = guessed(read("broker-a.csv"), { "margin interest adj": "ignore" }).mapping;
    const later = parseInvestmentCsv(read("broker-a-later.csv"), first);
    const earlier = parseInvestmentCsv(read("broker-a.csv"), first);
    // The overlapping file has no transaction id column: use a mapping without it for both.
    const noId = { ...first, columns: { ...first.columns, transaction_id: null } };
    const keysA = parseInvestmentCsv(read("broker-a.csv"), noId).lines;
    const keysB = parseInvestmentCsv(read("broker-a-later.csv"), noId).lines;
    const keyOf = (ls: StagedInvestmentLine[], kind: string) =>
      ls.find((l) => l.kind === kind)?.line_key;
    expect(keyOf(keysA, "sell")).toBeDefined();
    expect(keyOf(keysA, "sell")).toBe(keyOf(keysB, "sell"));
    expect(keyOf(keysA, "dividend")).toBe(keyOf(keysB, "dividend"));
    // A mapping change that leaves the key fields alone (describe the memo column differently,
    // add an action word) must not change any key.
    const changed = { ...noId, actions: { ...noId.actions, "some other word": "ignore" as const } };
    expect(parseInvestmentCsv(read("broker-a.csv"), changed).lines.map((l) => l.line_key)).toEqual(
      keysA.map((l) => l.line_key),
    );
    expect(earlier.lines.length).toBeGreaterThan(later.lines.length);
  });
});

describe("investment CSV: E-items", () => {
  const header = "Date,Action,Symbol,Quantity,Price,Fees,Amount,ID\n";
  const mapFor = (text: string, extra: Partial<InvestmentCsvMapping> = {}): InvestmentCsvMapping =>
    ({ ...guessed(text).mapping, ...extra }) as InvestmentCsvMapping;

  it("E9: amountExcludesFees adds the fee to a buy and takes it off a sell", () => {
    const text = `${header}2024-05-01,Buy,EXA,2,10.00,1.50,20.00,\n2024-05-02,Sell,EXA,1,12.00,0.50,12.00,\n`;
    const plain = parseInvestmentCsv(text, mapFor(text));
    expect(plain.lines.map((l) => l.amount_cents)).toEqual([-2000, 1200]);
    const on = parseInvestmentCsv(text, mapFor(text, { amountExcludesFees: true }));
    expect(on.lines.map((l) => l.amount_cents)).toEqual([-2150, 1150]);
    expect(on.lines.map((l) => l.fees_cents)).toEqual([150, 50]);
  });

  it("E11: keeps the symbol of interest, fee and cash rows and stages the price of trades", () => {
    const text = `${header}2024-05-01,Interest,CASHX,,,,1.25,\n2024-05-02,Fee,EXA,,,,2.00,\n2024-05-03,Deposit,CASHX,,,,50.00,\n2024-05-04,Buy,EXA,2,10.25,,20.50,\n`;
    const p = parseInvestmentCsv(text, mapFor(text));
    expect(p.lines.map((l) => l.security?.symbol ?? null)).toEqual([
      "CASHX",
      "EXA",
      "CASHX",
      "EXA",
    ]);
    expect(p.prices).toMatchObject([
      { date: "2024-05-04", price: 10_250_000, source: "import", security: { symbol: "EXA" } },
    ]);
    const noPrice = `${header}2024-05-04,Buy,EXA,2,,,20.50,\n`;
    expect(parseInvestmentCsv(noPrice, mapFor(noPrice)).prices).toBeUndefined();
  });

  it("E23: a CSV transaction id and an OFX FITID do not share a key", () => {
    const text = `${header}2024-05-01,Buy,EXA,1,10.00,,10.00,77\n`;
    const [line] = parseInvestmentCsv(text, mapFor(text)).lines;
    expect(line.line_key).toBe("csvid:77");
    expect(line.line_key).not.toBe("fitid:77");
  });

  it("E12: a malformed saved mapping is ignored with a note, a good one loads", async () => {
    const t = openTestDb({ newBook: true, modules: ["investments"] });
    try {
      const good = mapFor(`${header}2024-05-01,Buy,EXA,1,10.00,,10.00,77\n`);
      expect(validateInvestmentCsvMapping(good)).toEqual(good);
      for (const bad of [
        null,
        {},
        { ...good, columns: { ...good.columns, date: "x" } },
        { ...good, actions: { buy: "explode" } },
        { ...good, date_format: "YY-MM" },
        { ...good, number_style: "fr" },
        { ...good, amountExcludesFees: "yes" },
      ]) {
        expect(validateInvestmentCsvMapping(bad)).toBeNull();
      }
      await t.repos.bookSettings.set("investments.csvMappings", {
        sigGood: good,
        sigBad: { columns: { date: "x" } },
      });
      expect((await loadInvestmentCsvMappingChecked(t.repos, "sigGood")).mapping).toEqual(good);
      const bad = await loadInvestmentCsvMappingChecked(t.repos, "sigBad");
      expect(bad.mapping).toBeNull();
      expect(bad.note).toMatch(/could not be read/);
      expect(await loadInvestmentCsvMapping(t.repos, "sigBad")).toBeNull();
      expect(await loadInvestmentCsvMappingChecked(t.repos, "none")).toEqual({
        mapping: null,
        note: null,
      });
    } finally {
      t.close();
    }
  });
});

describe("investment CSV: saved mappings", () => {
  let t: TestDb;
  beforeEach(() => {
    t = openTestDb({ newBook: true, modules: ["investments"] });
  });
  afterEach(() => t.close());

  it("offers the saved mapping for the same header and nothing for another", async () => {
    const { table, mapping } = guessed(read("broker-a.csv"));
    const sig = investmentCsvHeaderSignature(table.rows[0]);
    expect(await loadInvestmentCsvMapping(t.repos, sig)).toBeNull();
    await saveInvestmentCsvMapping(t.repos, sig, mapping);
    // Header case and spacing do not matter.
    const again = investmentCsvHeaderSignature(table.rows[0].map((h) => ` ${h.toUpperCase()} `));
    expect(again).toBe(sig);
    expect(await loadInvestmentCsvMapping(t.repos, again)).toEqual(mapping);
    const b = parseCsvTable(read("broker-b.csv"));
    expect(
      await loadInvestmentCsvMapping(t.repos, investmentCsvHeaderSignature(b.rows[0])),
    ).toBeNull();
    // A second save keeps the first.
    await saveInvestmentCsvMapping(t.repos, investmentCsvHeaderSignature(b.rows[0]), mapping);
    expect(await loadInvestmentCsvMapping(t.repos, sig)).toEqual(mapping);
  });
});
