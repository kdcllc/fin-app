import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { TrackerWorkbook } from "../../src/core/business/business-types";
import { ValidationError } from "../../src/core/errors";
import {
  parseQuickbooksDate,
  parseQuickbooksFiles,
  parseQuickbooksMoney,
} from "../../src/core/quickbooks-parse";
import type {
  QuickbooksAccountType,
  QuickbooksBook,
  QuickbooksFileInput,
  QuickbooksRowRef,
} from "../../src/core/quickbooks-types";

const DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../fixtures/quickbooks");
const read = (name: string): string => readFileSync(resolve(DIR, name), "utf8");
const file = (name: string, body?: string): QuickbooksFileInput => ({
  name,
  kind: "text",
  text: body ?? read(name),
});
const workbook = (): QuickbooksFileInput => ({
  name: "Bakery.xlsx",
  kind: "workbook",
  workbook: JSON.parse(read("qbo-workbook.json")) as TrackerWorkbook,
});

const refKey = (r: QuickbooksRowRef): string => `${r.file}|${r.sheet ?? ""}|${r.row}`;
const unparsedOf = (book: QuickbooksBook): [string, string | null, number, string][] =>
  book.unparsed.map((u) => [u.source.file, u.source.sheet, u.source.row, u.reason]);
const outcomeOf = (book: QuickbooksBook, ref: string): string | undefined =>
  book.rows.find((r) => refKey(r.source) === ref)?.outcome;
const accountRows = (book: QuickbooksBook) =>
  book.accounts.map((a) => [a.key, a.qb_type, a.parent_key, a.number, a.balance_cents]);
const txnLines = (book: QuickbooksBook) =>
  book.transactions.map((t) => [
    t.key,
    t.date,
    t.source.row,
    t.lines.map((l) => [l.account_key, l.amount_cents, l.source.row]),
  ]);
const skippedOf = (book: QuickbooksBook) =>
  book.skipped_transactions.map((s) => [s.key, s.source.file, s.source.row, s.date, s.reason]);

/**
 * Non-blank rows computed from the raw fixture, independently of the parser: IIF rows are
 * physical line numbers; CSV rows are 1-based indexes among lines holding a non-empty
 * cell (the fixtures have no quoted line breaks); sheet rows are `cell.row + 1`.
 */
function expectedRowKeys(input: QuickbooksFileInput): string[] {
  if (input.kind === "workbook") {
    return input.workbook.sheets.flatMap((sheet) =>
      [...new Set(sheet.cells.filter((c) => c.text.trim() !== "").map((c) => c.row))]
        .sort((a, b) => a - b)
        .map((row) => `${input.name}|${sheet.name}|${row + 1}`),
    );
  }
  const lines = input.text.split(/\r\n|\r|\n/);
  if (lines.find((l) => l.trim() !== "")?.startsWith("!")) {
    return lines.flatMap((l, i) => (l.trim() === "" ? [] : [`${input.name}||${i + 1}`]));
  }
  return lines
    .filter((l) => l.replace(/[",\s]/g, "") !== "")
    .map((_, i) => `${input.name}||${i + 1}`);
}

function expectEveryRowOnce(book: QuickbooksBook, inputs: QuickbooksFileInput[]): void {
  const actual = book.rows.map((r) => refKey(r.source));
  expect(new Set(actual).size).toBe(actual.length);
  expect([...actual].sort()).toEqual(inputs.flatMap(expectedRowKeys).sort());
}

/** Reference FNV-1a 64-bit, written independently of the parser. */
function fnv(text: string): string {
  let h = 14695981039346656037n;
  for (const b of Buffer.from(text, "utf8")) {
    h = BigInt.asUintN(64, (h ^ BigInt(b)) * 1099511628211n);
  }
  return h.toString(16).padStart(16, "0");
}

// ---------------------------------------------------------------- fixtures: Desktop IIF

describe("qbd-lists.iif + qbd-transactions.iif", () => {
  const inputs = [file("qbd-lists.iif"), file("qbd-transactions.iif")];
  const book = parseQuickbooksFiles(inputs);

  it("detects both files as IIF", () => {
    expect(book.files).toEqual([
      { name: "qbd-lists.iif", detected: "iif", sheet: null },
      { name: "qbd-transactions.iif", detected: "iif", sheet: null },
    ]);
  });

  it("reads every ACCNT record with type, number, hidden flag and normal-side balance", () => {
    expect(accountRows(book)).toEqual([
      ["acct:accounts payable", "accounts_payable", null, "20000", 0],
      ["acct:accounts receivable", "accounts_receivable", null, "11000", 0],
      ["acct:bakery sales", "income", null, "40000", null],
      ["acct:business card", "credit_card", null, "21000", 45000],
      ["acct:checking", "bank", null, "10100", 1323456],
      ["acct:checking:savings", "bank", "acct:checking", "10200", 0],
      ["acct:equipment", "fixed_asset", null, "15000", 2500000],
      ["acct:equipment loan", "long_term_liability", null, "25000", 2000000],
      ["acct:farmers market sales", "income", null, "41000", null],
      ["acct:ingredients", "cost_of_goods_sold", null, "50000", null],
      ["acct:interest income", "other_income", null, "70000", null],
      ["acct:late fees", "other_expense", null, "80000", null],
      ["acct:office supplies", "expense", null, "64000", null],
      ["acct:owner's equity", "equity", null, "30000", 1700000],
      ["acct:prepaid insurance", "other_current_asset", null, "12000", 0],
      ["acct:purchase orders", "non_posting", null, "90000", null],
      ["acct:rent", "expense", null, "60000", null],
      ["acct:sales tax payable", "other_current_liability", null, "22000", 0],
      ["acct:utilities", "expense", null, "61000", null],
      ["acct:utilities:electric", "expense", "acct:utilities", "61100", null],
    ]);
    expect(book.accounts.find((a) => a.key === "acct:checking:savings")).toMatchObject({
      full_name: "Checking:Savings",
      name: "Savings",
      qb_type_label: "BANK",
      description: "Tax reserve savings",
      source: { file: "qbd-lists.iif", sheet: null, row: 3 },
    });
    expect(book.accounts.filter((a) => a.hidden).map((a) => a.key)).toEqual([
      "acct:farmers market sales",
    ]);
  });

  it("builds one transaction per balanced TRNS/SPL/ENDTRNS block", () => {
    expect(txnLines(book)).toEqual([
      [
        "trn:101",
        "2026-01-02",
        4,
        [
          ["acct:checking", 1200000, 4],
          ["acct:equipment", 2500000, 5],
          ["acct:equipment loan", -2000000, 6],
          ["acct:owner's equity", -1700000, 7],
        ],
      ],
      [
        "h:f4df7435c3da81d0",
        "2026-01-15",
        9,
        [
          ["acct:checking", 123456, 9],
          ["acct:bakery sales", -123456, 10],
        ],
      ],
      [
        "trn:103",
        "2026-01-20",
        12,
        [
          ["acct:business card", -45000, 12],
          ["acct:ingredients", 45000, 13],
        ],
      ],
    ]);
    expect(book.transactions[1]).toMatchObject({
      txn_type: "DEPOSIT",
      num: "",
      name: "Maple Street Cafe",
      memo: "Weekly wholesale order",
    });
  });

  it("skips the unbalanced block and lists the stray SPL, list sections and extra columns", () => {
    expect(skippedOf(book)).toEqual([
      ["h:bed7fce1f9b6b8f2", "qbd-transactions.iif", 14, "2026-02-10", "unbalanced by 900 cents"],
    ]);
    expect(unparsedOf(book)).toEqual([
      ["qbd-lists.iif", null, 1, 'column "REFNUM" is not imported'],
      ["qbd-lists.iif", null, 1, 'column "TIMESTAMP" is not imported'],
      ["qbd-lists.iif", null, 23, "QuickBooks CUST list is not imported"],
      ["qbd-lists.iif", null, 24, "QuickBooks CUST list is not imported"],
      ["qbd-lists.iif", null, 26, "QuickBooks VEND list is not imported"],
      ["qbd-transactions.iif", null, 1, 'column "CLEAR" is not imported'],
      ["qbd-transactions.iif", null, 1, 'column "TOPRINT" is not imported'],
      ["qbd-transactions.iif", null, 2, 'column "CLEAR" is not imported'],
      ["qbd-transactions.iif", null, 12, "transaction block missing ENDTRNS"],
      ["qbd-transactions.iif", null, 17, "SPL row outside a TRNS block"],
    ]);
    expect(book.unparsed[0].text).toBe("REFNUM | 20 non-empty cells");
  });

  it("accounts for every non-blank line exactly once", () => {
    expectEveryRowOnce(book, inputs);
    const t = "qbd-transactions.iif||";
    expect(outcomeOf(book, `${t}12`)).toBe("line"); // missing ENDTRNS is only a warning
    expect(outcomeOf(book, `${t}11`)).toBe("recognized"); // ENDTRNS of an imported block
    expect(outcomeOf(book, `${t}14`)).toBe("skipped");
    expect(outcomeOf(book, `${t}16`)).toBe("skipped"); // ENDTRNS of a skipped block
    expect(outcomeOf(book, `${t}17`)).toBe("unparsed");
    expect(outcomeOf(book, "qbd-lists.iif||1")).toBe("unparsed"); // header with extra columns
    expect(outcomeOf(book, "qbd-lists.iif||22")).toBe("recognized"); // !CUST header
  });
});

// ---------------------------------------------------------------- fixtures: Desktop reports

describe("qbd-account-listing.csv + qbd-journal.csv", () => {
  const inputs = [file("qbd-account-listing.csv"), file("qbd-journal.csv")];
  const book = parseQuickbooksFiles(inputs);

  it("detects the Account Listing and the Journal", () => {
    expect(book.files.map((f) => f.detected)).toEqual(["account_list", "journal"]);
  });

  it("reads the listing's accounts with numbers and report balances", () => {
    expect(accountRows(book)).toEqual([
      ["acct:accounts payable", "accounts_payable", null, "20000", 0],
      ["acct:accounts receivable", "accounts_receivable", null, "11000", 0],
      ["acct:bakery sales", "income", null, "40000", null],
      ["acct:business card", "credit_card", null, "21000", 45000],
      ["acct:checking", "bank", null, "10100", 1323456],
      ["acct:checking:savings", "bank", "acct:checking", "10200", 0],
      ["acct:equipment", "fixed_asset", null, "15000", 2500000],
      ["acct:equipment loan", "long_term_liability", null, "25000", 2000000],
      ["acct:ingredients", "cost_of_goods_sold", null, "50000", null],
      ["acct:interest income", "other_income", null, "70000", null],
      ["acct:late fees", "other_expense", null, "80000", null],
      ["acct:office supplies", "expense", null, "64000", null],
      ["acct:owner's equity", "equity", null, "30000", 1700000],
      ["acct:prepaid insurance", "other_current_asset", null, "12000", 0],
      ["acct:purchase orders", "non_posting", null, "90000", null],
      ["acct:rent", "expense", null, "60000", null],
      ["acct:sales tax payable", "other_current_liability", null, "22000", 0],
      ["acct:utilities", "expense", null, "61000", null],
      ["acct:utilities:electric", "expense", "acct:utilities", "61100", null],
    ]);
  });

  it("groups journal rows by Trans #, strips account numbers and parses (1,234.56)", () => {
    expect(txnLines(book)).toEqual([
      [
        "trn:1",
        "2026-01-02",
        5,
        [
          ["acct:checking", 1200000, 5],
          ["acct:equipment", 2500000, 6],
          ["acct:equipment loan", -2000000, 7],
          ["acct:owner's equity", -1700000, 8],
        ],
      ],
      [
        "trn:2",
        "2026-01-15",
        10,
        [
          ["acct:checking", 123456, 10],
          ["acct:bakery sales", -123456, 11],
        ],
      ],
      [
        "trn:3",
        "2026-01-20",
        13,
        [
          ["acct:ingredients", 45000, 13],
          ["acct:business card", -45000, 14],
        ],
      ],
      [
        "trn:4",
        "2026-02-01",
        16,
        [
          ["acct:utilities:electric", 123456, 16],
          ["acct:office supplies", 30000, 17],
          ["acct:utilities", -123456, 18],
          ["acct:rent", -30000, 19],
        ],
      ],
    ]);
    expect(book.transactions[0]).toMatchObject({
      txn_type: "General Journal",
      num: "JE-1",
      name: "",
      memo: "Opening balances",
    });
  });

  it("skips the unbalanced and the bad-total transactions; reports the row after TOTAL", () => {
    expect(skippedOf(book)).toEqual([
      ["trn:5", "qbd-journal.csv", 21, "2026-02-10", "unbalanced by 900 cents"],
      ["trn:6", "qbd-journal.csv", 24, "2026-02-20", "journal total does not match its lines"],
    ]);
    expect(unparsedOf(book)).toEqual([["qbd-journal.csv", null, 28, "row after the report total"]]);
    expect(book.unparsed[0].text).toBe("Riverbend Mills | Late adjustment | Rent | 75.00");
  });

  it("accounts for every non-blank row exactly once", () => {
    expectEveryRowOnce(book, inputs);
    const j = "qbd-journal.csv||";
    expect(outcomeOf(book, `${j}1`)).toBe("recognized"); // title
    expect(outcomeOf(book, `${j}4`)).toBe("recognized"); // header (empty Adj column is silent)
    expect(outcomeOf(book, `${j}9`)).toBe("recognized"); // per-transaction total
    expect(outcomeOf(book, `${j}26`)).toBe("skipped"); // total that triggered the skip
    expect(outcomeOf(book, `${j}27`)).toBe("recognized"); // report TOTAL
    expect(outcomeOf(book, `${j}28`)).toBe("unparsed");
    expect(outcomeOf(book, `${j}29`)).toBe("recognized"); // footer
  });
});

// ---------------------------------------------------------------- fixtures: QuickBooks Online

const QBO_KEYS = [
  "h:a1d202e05394f764",
  "h:ba65fc736b3a77ba",
  "h:ef025db260c1d8fb",
  "h:a10fd85339163a6f",
  "h:a10fd85339163a6f#2",
  "h:b6f565995b516901",
];
const QBO_ACCOUNTS = [
  ["acct:accounts payable (a/p)", "accounts_payable", null, null, 0],
  ["acct:accounts receivable (a/r)", "accounts_receivable", null, null, 0],
  ["acct:checking", "bank", null, null, 988950],
  ["acct:ingredients", "cost_of_goods_sold", null, null, null],
  ["acct:interest earned", "other_income", null, null, null],
  ["acct:owner's investment", "equity", null, null, 1000000],
  ["acct:rent", "expense", null, null, null],
  ["acct:sales", "income", null, null, null],
  ["acct:savings", "bank", null, null, 0],
  ["acct:undeposited funds", "other_current_asset", null, null, 0],
  ["acct:utilities", "expense", null, null, null],
  ["acct:utilities:electric", "expense", "acct:utilities", null, null],
  ["acct:visa card", "credit_card", null, null, 32000],
];

describe("qbo-account-list.csv + qbo-journal.csv", () => {
  const inputs = [file("qbo-account-list.csv"), file("qbo-journal.csv")];
  const book = parseQuickbooksFiles(inputs);

  it("reads the Account List with detail types and $ balances", () => {
    expect(book.files.map((f) => f.detected)).toEqual(["account_list", "journal"]);
    expect(accountRows(book)).toEqual(QBO_ACCOUNTS);
    expect(book.accounts.find((a) => a.key === "acct:ingredients")).toMatchObject({
      qb_type_label: "Cost of Goods Sold",
      detail_type: "Supplies & Materials - COGS",
    });
  });

  it("groups by Date, keys by content and numbers identical transactions #2", () => {
    expect(txnLines(book)).toEqual([
      [
        QBO_KEYS[0],
        "2026-01-03",
        5,
        [
          ["acct:checking", 1000000, 5],
          ["acct:owner's investment", -1000000, 6],
        ],
      ],
      [
        QBO_KEYS[1],
        "2026-01-08",
        8,
        [
          ["acct:checking", 125000, 8],
          ["acct:sales", -125000, 9],
        ],
      ],
      [
        QBO_KEYS[2],
        "2026-01-12",
        11,
        [
          ["acct:ingredients", 32000, 11],
          ["acct:visa card", -32000, 12],
        ],
      ],
      [
        QBO_KEYS[3],
        "2026-01-15",
        14,
        [
          ["acct:utilities:electric", 8500, 14],
          ["acct:checking", -8500, 15],
        ],
      ],
      [
        QBO_KEYS[4],
        "2026-01-15",
        17,
        [
          ["acct:utilities:electric", 8500, 17],
          ["acct:checking", -8500, 18],
        ],
      ],
      [
        QBO_KEYS[5],
        "2026-01-31",
        20,
        [
          ["acct:rent", 120000, 20],
          ["acct:checking", -119050, 21],
          ["acct:interest earned", -950, 22],
        ],
      ],
    ]);
    expect(book.transactions[1]).toMatchObject({
      txn_type: "Sales Receipt",
      num: "1001",
      name: "Maple Street Cafe",
      memo: "Wholesale bread",
    });
    expect(book.skipped_transactions).toEqual([]);
  });

  it("computes the content key as FNV-1a 64 over date|type|num|name|sorted lines", () => {
    const expected = fnv(
      "2026-01-03|Deposit|||acct:checking=1000000|acct:owner's investment=-1000000",
    );
    expect(book.transactions[0].key).toBe(`h:${expected}`);
  });

  it("reports the Class and Tax Line columns once each at their header row", () => {
    expect(book.unparsed).toEqual([
      {
        source: { file: "qbo-account-list.csv", sheet: null, row: 3 },
        text: "Tax Line | 5 non-empty cells",
        reason: 'column "Tax Line" is not imported',
      },
      {
        source: { file: "qbo-journal.csv", sheet: null, row: 4 },
        text: "Class | 3 non-empty cells",
        reason: 'column "Class" is not imported',
      },
    ]);
    expect(outcomeOf(book, "qbo-account-list.csv||3")).toBe("unparsed");
    expect(outcomeOf(book, "qbo-journal.csv||4")).toBe("unparsed");
  });

  it("accounts for every non-blank row exactly once", () => {
    expectEveryRowOnce(book, inputs);
    expect(outcomeOf(book, "qbo-journal.csv||23")).toBe("recognized"); // TOTAL
    expect(outcomeOf(book, "qbo-journal.csv||24")).toBe("recognized"); // footer
    expect(outcomeOf(book, "qbo-account-list.csv||17")).toBe("recognized"); // footer
  });
});

describe("qbo-workbook.json", () => {
  const inputs = [workbook()];
  const book = parseQuickbooksFiles(inputs);

  it("detects each sheet independently; Customers is unrecognized", () => {
    expect(book.files).toEqual([
      { name: "Bakery.xlsx", detected: "account_list", sheet: "Account List" },
      { name: "Bakery.xlsx", detected: "journal", sheet: "Journal" },
      { name: "Bakery.xlsx", detected: "unrecognized", sheet: "Customers" },
    ]);
  });

  it("matches the QBO CSVs: same accounts, balances and transaction keys", () => {
    expect(accountRows(book)).toEqual(QBO_ACCOUNTS);
    expect(book.transactions.map((t) => t.key)).toEqual(QBO_KEYS);
    expect(book.transactions.map((t) => t.date)).toEqual([
      "2026-01-03",
      "2026-01-08",
      "2026-01-12",
      "2026-01-15",
      "2026-01-15",
      "2026-01-31",
    ]);
    expect(book.transactions[5].lines.map((l) => l.amount_cents)).toEqual([120000, -119050, -950]);
    expect(book.transactions[0].source).toEqual({ file: "Bakery.xlsx", sheet: "Journal", row: 6 });
  });

  it("lists not-imported columns and every Customers row", () => {
    expect(unparsedOf(book)).toEqual([
      ["Bakery.xlsx", "Account List", 4, 'column "Tax Line" is not imported'],
      ["Bakery.xlsx", "Journal", 5, 'column "Class" is not imported'],
      ["Bakery.xlsx", "Customers", 1, "not a QuickBooks IIF, Account List or Journal export"],
      ["Bakery.xlsx", "Customers", 2, "not a QuickBooks IIF, Account List or Journal export"],
      ["Bakery.xlsx", "Customers", 3, "not a QuickBooks IIF, Account List or Journal export"],
    ]);
  });

  it("accounts for every non-blank sheet row exactly once", () => {
    expectEveryRowOnce(book, inputs);
    expect(outcomeOf(book, "Bakery.xlsx|Customers|2")).toBe("unparsed");
  });
});

// ---------------------------------------------------------------- fixture consistency (task 06)

describe("fixture consistency", () => {
  const BALANCE_SHEET: QuickbooksAccountType[] = [
    "bank",
    "accounts_receivable",
    "other_current_asset",
    "fixed_asset",
    "other_asset",
    "accounts_payable",
    "credit_card",
    "other_current_liability",
    "long_term_liability",
    "equity",
  ];
  const CREDIT: QuickbooksAccountType[] = [
    "accounts_payable",
    "credit_card",
    "other_current_liability",
    "long_term_liability",
    "equity",
  ];
  function expectBalancesMatch(list: QuickbooksBook, journal: QuickbooksBook): void {
    const sums = new Map<string, number>();
    for (const t of journal.transactions) {
      for (const l of t.lines) {
        sums.set(l.account_key, (sums.get(l.account_key) ?? 0) + l.amount_cents);
      }
    }
    const defined = new Set(list.accounts.map((a) => a.key));
    for (const key of sums.keys()) expect(defined.has(key), key).toBe(true);
    for (const a of list.accounts.filter((x) => BALANCE_SHEET.includes(x.qb_type))) {
      const debit = sums.get(a.key) ?? 0;
      const normal = CREDIT.includes(a.qb_type) ? 0 - debit : debit;
      expect(a.balance_cents, a.key).toBe(normal === 0 ? 0 : normal);
    }
  }
  const one = (...names: string[]) => parseQuickbooksFiles(names.map((n) => file(n)));

  it("Desktop lists match the Desktop journal and the IIF transactions", () => {
    const journal = one("qbd-journal.csv");
    const iif = one("qbd-transactions.iif");
    expectBalancesMatch(one("qbd-lists.iif"), journal);
    expectBalancesMatch(one("qbd-account-listing.csv"), journal);
    expectBalancesMatch(one("qbd-lists.iif"), iif);
    expectBalancesMatch(one("qbd-account-listing.csv"), iif);
    const shape = (b: QuickbooksBook) =>
      b.transactions.map((t) => [
        t.date,
        t.lines.map((l) => `${l.account_key}=${l.amount_cents}`).sort(),
      ]);
    expect(shape(iif)).toEqual(shape(journal).slice(0, 3));
  });

  it("QBO list matches the QBO journal", () => {
    expectBalancesMatch(one("qbo-account-list.csv"), one("qbo-journal.csv"));
  });

  it("qbd-journal.csv shows accounts in the '10100 · Checking' form", () => {
    expect(read("qbd-journal.csv").match(/\d+ · \w+/g)?.length).toBeGreaterThanOrEqual(2);
  });
});

// ---------------------------------------------------------------- out-of-place rows

describe("out-of-place rows are never dropped", () => {
  it("journal: a line before the first transaction and a row after TOTAL", () => {
    const csv = [
      "Date,Transaction Type,Num,Name,Memo/Description,Account,Debit,Credit",
      ",,,,,Checking,5.00,",
      "01/03/2026,Deposit,,,,Checking,10.00,",
      ",,,,,Sales,,10.00",
      "TOTAL,,,,,,10.00,10.00",
      ",,,,,Rent,1.00,",
    ].join("\n");
    const book = parseQuickbooksFiles([file("j.csv", csv)]);
    expect(unparsedOf(book)).toEqual([
      ["j.csv", null, 2, "line row outside a transaction"],
      ["j.csv", null, 6, "row after the report total"],
    ]);
    expect(outcomeOf(book, "j.csv||2")).toBe("unparsed");
    expect(outcomeOf(book, "j.csv||6")).toBe("unparsed");
    expect(book.transactions).toHaveLength(1);
    expectEveryRowOnce(book, [file("j.csv", csv)]);
  });

  it("IIF: a data row before its ! header, an SPL outside a block, a block cut off at EOF", () => {
    const iif = [
      "!ACCNT\tNAME\tACCNTTYPE",
      "ACCNT\tChecking\tBANK",
      "TRNS\t\tDEPOSIT\t01/03/2026\tChecking\t\t10.00",
      "!TRNS\tTRNSID\tTRNSTYPE\tDATE\tACCNT\tNAME\tAMOUNT",
      "!SPL\tSPLID\tTRNSTYPE\tDATE\tACCNT\tNAME\tAMOUNT",
      "!ENDTRNS",
      "SPL\t\tDEPOSIT\t01/03/2026\tSales\t\t-10.00",
      "",
      "TRNS\t\tDEPOSIT\t01/04/2026\tChecking\t\t7.00",
      "SPL\t\tDEPOSIT\t01/04/2026\tSales\t\t-7.00",
    ].join("\r\n");
    const book = parseQuickbooksFiles([file("t.iif", iif)]);
    expect(unparsedOf(book)).toEqual([
      ["t.iif", null, 3, "row before its ! header"],
      ["t.iif", null, 7, "SPL row outside a TRNS block"],
      ["t.iif", null, 9, "transaction block missing ENDTRNS"],
    ]);
    expect(outcomeOf(book, "t.iif||3")).toBe("unparsed");
    expect(outcomeOf(book, "t.iif||7")).toBe("unparsed");
    expect(outcomeOf(book, "t.iif||9")).toBe("line");
    expect(book.transactions.map((t) => [t.date, t.lines.length])).toEqual([["2026-01-04", 2]]);
    expect(book.accounts.find((a) => a.key === "acct:sales")).toMatchObject({
      qb_type: "unknown",
      qb_type_label: "",
      source: { file: "t.iif", row: 10 },
    });
    expectEveryRowOnce(book, [file("t.iif", iif)]);
  });

  it("IIF: a skipped block missing ENDTRNS marks its TRNS row skipped", () => {
    const iif = [
      "!TRNS\tTRNSID\tTRNSTYPE\tDATE\tACCNT\tAMOUNT",
      "!SPL\tSPLID\tTRNSTYPE\tDATE\tACCNT\tAMOUNT",
      "TRNS\t\tCHECK\t01/04/2026\tChecking\t-7.00",
      "SPL\t\tCHECK\t01/04/2026\tRent\t6.00",
    ].join("\n");
    const book = parseQuickbooksFiles([file("u.iif", iif)]);
    expect(skippedOf(book).map((s) => s[4])).toEqual(["unbalanced by -100 cents"]);
    expect(unparsedOf(book)).toEqual([["u.iif", null, 3, "transaction block missing ENDTRNS"]]);
    expect(outcomeOf(book, "u.iif||3")).toBe("skipped");
    expect(outcomeOf(book, "u.iif||4")).toBe("skipped");
  });
});

// ---------------------------------------------------------------- columns not imported

describe("columns not imported", () => {
  const head = "Date,Account,Debit,Credit,Location";

  it("an empty extra column produces no entry", () => {
    const rows = ["01/03/2026,Checking,10.00,,", ",Sales,,10.00,"];
    const book = parseQuickbooksFiles([file("e.csv", [head, ...rows].join("\n"))]);
    expect(book.unparsed).toEqual([]);
    expect(outcomeOf(book, "e.csv||1")).toBe("recognized");
  });

  it("an extra column with values produces one entry at the header row", () => {
    const rows = ["01/03/2026,Checking,10.00,,Downtown", ",Sales,,10.00,Downtown"];
    const book = parseQuickbooksFiles([file("e.csv", [head, ...rows].join("\n"))]);
    expect(unparsedOf(book)).toEqual([["e.csv", null, 1, 'column "Location" is not imported']]);
    expect(book.unparsed[0].text).toBe("Location | 2 non-empty cells");
    expect(outcomeOf(book, "e.csv||1")).toBe("unparsed");
    expect(book.transactions).toHaveLength(1);
  });

  it("an unnamed leading column holding more than TOTAL is reported", () => {
    const csv = [",Date,Account,Debit,Credit", "x,01/03/2026,Checking,1.00,", ",,Sales,,1.00"];
    const book = parseQuickbooksFiles([file("l.csv", csv.join("\n"))]);
    expect(unparsedOf(book)).toEqual([["l.csv", null, 1, 'column "column 1" is not imported']]);
  });
});

// ---------------------------------------------------------------- repeated keys

describe("repeated transaction keys within one parse", () => {
  it("the same Journal file twice: every second-copy transaction is already read", () => {
    const book = parseQuickbooksFiles([file("qbo-journal.csv"), file("qbo-journal.csv")]);
    expect(book.transactions.map((t) => t.key)).toEqual(QBO_KEYS);
    expect(skippedOf(book)).toEqual(
      book.transactions.map((t) => [
        t.key,
        "qbo-journal.csv",
        t.source.row,
        t.date,
        `same transaction already read from qbo-journal.csv row ${t.source.row}`,
      ]),
    );
  });

  it("the same Desktop Journal twice: Trans # keys repeat with equal content", () => {
    const book = parseQuickbooksFiles([file("qbd-journal.csv"), file("qbd-journal.csv")]);
    expect(book.transactions).toHaveLength(4);
    expect(book.skipped_transactions.slice(2).map((s) => s.reason)).toEqual([
      "same transaction already read from qbd-journal.csv row 5",
      "same transaction already read from qbd-journal.csv row 10",
      "same transaction already read from qbd-journal.csv row 13",
      "same transaction already read from qbd-journal.csv row 16",
      "unbalanced by 900 cents",
      "journal total does not match its lines",
    ]);
  });

  it("a repeated Trans # with different lines", () => {
    const head = "Trans #,Date,Account,Debit,Credit";
    const a = [head, "7,01/03/2026,Checking,10.00,", ",,Sales,,10.00"].join("\n");
    const b = [head, "7,01/03/2026,Checking,12.00,", ",,Sales,,12.00"].join("\n");
    const book = parseQuickbooksFiles([file("a.csv", a), file("b.csv", b)]);
    expect(book.transactions.map((t) => [t.key, t.source.file])).toEqual([["trn:7", "a.csv"]]);
    expect(skippedOf(book)).toEqual([
      [
        "trn:7",
        "b.csv",
        2,
        "2026-01-03",
        "QuickBooks transaction number repeated with different lines (first in a.csv row 2)",
      ],
    ]);
    expect(outcomeOf(book, "b.csv||2")).toBe("skipped");
    expect(outcomeOf(book, "b.csv||3")).toBe("skipped");
  });

  it("an IIF TRNSID equal to a Journal Trans #", () => {
    const iif = [
      "!TRNS\tTRNSID\tTRNSTYPE\tDATE\tACCNT\tAMOUNT",
      "!SPL\tSPLID\tTRNSTYPE\tDATE\tACCNT\tAMOUNT",
      "!ENDTRNS",
      "TRNS\t7\tDEPOSIT\t01/03/2026\tChecking\t10.00",
      "SPL\t\tDEPOSIT\t01/03/2026\tSales\t-10.00",
      "ENDTRNS",
    ].join("\n");
    const csv = [
      "Trans #,Date,Type,Account,Debit,Credit",
      "7,01/03/2026,DEPOSIT,Checking,10.00,",
      ",,,Sales,,10.00",
    ].join("\n");
    const book = parseQuickbooksFiles([file("t.iif", iif), file("j.csv", csv)]);
    expect(book.transactions.map((t) => t.source.file)).toEqual(["t.iif"]);
    expect(book.skipped_transactions.map((s) => s.reason)).toEqual([
      "same transaction already read from t.iif row 4",
    ]);
  });
});

// ---------------------------------------------------------------- determinism

describe("determinism", () => {
  it("parsing the same inputs twice yields identical books and keys", () => {
    const inputs = () => [
      file("qbd-lists.iif"),
      file("qbd-transactions.iif"),
      file("qbd-account-listing.csv"),
      file("qbd-journal.csv"),
      file("qbo-account-list.csv"),
      file("qbo-journal.csv"),
      workbook(),
    ];
    const first = parseQuickbooksFiles(inputs());
    const second = parseQuickbooksFiles(inputs());
    expect(second.transactions.map((t) => t.key)).toEqual(first.transactions.map((t) => t.key));
    expect(second.accounts.map((a) => a.key)).toEqual(first.accounts.map((a) => a.key));
    expect(second).toEqual(first);
  });
});

// ---------------------------------------------------------------- whole-file problems

describe("whole-file problems", () => {
  const MESSAGE =
    "Bakery.QBW is a QuickBooks company file, which fin-app can't read. Export the Account List and Journal reports instead.";

  it("refuses a company file before parsing anything", () => {
    const call = () => parseQuickbooksFiles([file("qbo-journal.csv"), file("Bakery.QBW", "x")]);
    expect(call).toThrow(ValidationError);
    expect(call).toThrow(MESSAGE);
    for (const ext of ["qbb", "QBM", "Qbx"]) {
      expect(() => parseQuickbooksFiles([file(`Book.${ext}`, "")])).toThrow(ValidationError);
    }
  });

  it.each([
    ["blank", "  \n\n "],
    ["only delimiters", ",,,\n,,,"],
  ])("an empty file (%s) is unrecognized with one entry", (_label, body) => {
    const book = parseQuickbooksFiles([file("empty.csv", body)]);
    expect(book.files).toEqual([{ name: "empty.csv", detected: "unrecognized", sheet: null }]);
    expect(book.unparsed).toEqual([
      { source: { file: "empty.csv", sheet: null, row: 1 }, text: "", reason: "file is empty" },
    ]);
    expect(book.rows).toEqual([]);
  });

  it("a CSV with an unterminated quote is listed line by line", () => {
    const body = 'Date,Account\n"01/03/2026,Checking\n02/03/2026,Sales\n';
    const book = parseQuickbooksFiles([file("broken.csv", body)]);
    expect(book.files).toEqual([{ name: "broken.csv", detected: "unrecognized", sheet: null }]);
    expect(unparsedOf(book)).toEqual([
      ["broken.csv", null, 1, "The CSV file has an unterminated quoted field starting on line 2."],
      ["broken.csv", null, 2, "file could not be read as CSV"],
      ["broken.csv", null, 3, "file could not be read as CSV"],
    ]);
    expect(book.rows.map((r) => r.outcome)).toEqual(["unparsed", "unparsed", "unparsed"]);
  });

  it("an unrecognized CSV lists every non-blank row", () => {
    const book = parseQuickbooksFiles([file("x.csv", "Item,Qty\nBagel,4\n\nMuffin,6")]);
    expect(book.files[0].detected).toBe("unrecognized");
    expect(unparsedOf(book).map((u) => u[2])).toEqual([1, 2, 3]);
    expect(book.unparsed[1].text).toBe("Bagel | 4");
  });
});

// ---------------------------------------------------------------- accounts

describe("accounts", () => {
  it("strips '<n> · ' prefixes, and '<digits> ' only when a list defines that number", () => {
    const list = ["Account,Type,Account #", "Checking,Bank,1000", "Savings,Bank,", "Rent,Expense,"];
    const journal = [
      "Trans #,Date,Account,Debit,Credit",
      "1,01/05/2026,1000 Checking,10.00,",
      ",,10100 · Checking,,4.00",
      ",,10200 · Savings,,6.00",
      "2,01/06/2026,2024 Taxes,5.00,",
      ",,62000 · Rent,,5.00",
    ];
    // The journal comes first: list numbers are read in a first pass, so order does not matter.
    const book = parseQuickbooksFiles([
      file("j.csv", journal.join("\n")),
      file("l.csv", list.join("\n")),
    ]);
    expect(book.transactions.map((t) => t.lines.map((l) => l.account_key))).toEqual([
      ["acct:checking", "acct:checking", "acct:savings"],
      ["acct:2024 taxes", "acct:rent"],
    ]);
    const byKey = new Map(book.accounts.map((a) => [a.key, a]));
    expect(byKey.get("acct:checking")?.number).toBe("1000");
    expect(byKey.get("acct:savings")?.number).toBe("10200");
    expect(byKey.get("acct:rent")?.number).toBe("62000");
    expect(byKey.get("acct:2024 taxes")).toMatchObject({
      full_name: "2024 Taxes",
      qb_type: "unknown",
      qb_type_label: "",
      number: null,
      source: { file: "j.csv", row: 5 },
    });
  });

  it("reads indented sub-accounts and Parent:Child names to the same full names", () => {
    const csv = [
      "Account,Type,Balance Total",
      "Utilities,Expense,",
      "  Electric,Expense,",
      "    Meters,Expense,",
      "  Gas,Expense,",
      "Checking,Bank,10.00",
      "Checking:Savings,Bank,5.00",
    ];
    const book = parseQuickbooksFiles([file("a.csv", csv.join("\n"))]);
    expect(book.accounts.map((a) => [a.full_name, a.parent_key])).toEqual([
      ["Checking", null],
      ["Checking:Savings", "acct:checking"],
      ["Utilities", null],
      ["Utilities:Electric", "acct:utilities"],
      ["Utilities:Electric:Meters", "acct:utilities:electric"],
      ["Utilities:Gas", "acct:utilities"],
    ]);
  });

  it("registers missing parents with the child's type and source", () => {
    const csv = ["Full name,Account Type", "Assets:Bank:Checking,Bank"];
    const book = parseQuickbooksFiles([file("a.csv", csv.join("\n"))]);
    expect(book.accounts.map((a) => [a.key, a.qb_type, a.parent_key, a.source.row])).toEqual([
      ["acct:assets", "bank", null, 2],
      ["acct:assets:bank", "bank", "acct:assets", 2],
      ["acct:assets:bank:checking", "bank", "acct:assets:bank", 2],
    ]);
  });

  it("merges the same account across files and refuses a different type", () => {
    const iif = [
      "!ACCNT\tNAME\tACCNTTYPE\tDESC",
      "ACCNT\tChecking\tBANK\t",
      "ACCNT\tRent\tEXP\tShop",
    ];
    const csv = [
      "Account,Type,Detail Type,Description,Balance",
      "Checking,Bank,Checking,Main,10.00",
      "Rent,Other Current Asset,,,",
    ];
    const book = parseQuickbooksFiles([
      file("l.iif", iif.join("\n")),
      file("l.csv", csv.join("\n")),
    ]);
    expect(book.accounts.find((a) => a.key === "acct:checking")).toMatchObject({
      qb_type_label: "BANK",
      detail_type: "Checking",
      description: "Main",
      balance_cents: 1000,
      source: { file: "l.iif", row: 2 },
    });
    expect(book.accounts.find((a) => a.key === "acct:rent")?.qb_type).toBe("expense");
    expect(unparsedOf(book)).toEqual([
      ["l.csv", null, 3, "duplicate account with a different type"],
    ]);
    expect(outcomeOf(book, "l.csv||2")).toBe("account");
    expect(outcomeOf(book, "l.csv||3")).toBe("unparsed");
  });

  it("converts IIF OBAMOUNT to the normal side and lists bad account rows", () => {
    const iif = [
      "!ACCNT\tNAME\tACCNTTYPE\tOBAMOUNT",
      "ACCNT\tLoan\tLTLIAB\t-250.00",
      "ACCNT\tSales\tINC\t-10.00",
      "ACCNT\tCash\tBANK\t(5.00)",
      "ACCNT\tOdd\tMYSTERY\t-3.00",
      "ACCNT\tBroken\tBANK\t12,34",
      "ACCNT\t\tBANK\t",
    ];
    const book = parseQuickbooksFiles([file("a.iif", iif.join("\n"))]);
    expect(book.accounts.map((a) => [a.key, a.qb_type, a.balance_cents])).toEqual([
      ["acct:cash", "bank", -500],
      ["acct:loan", "long_term_liability", 25000],
      ["acct:odd", "unknown", -300],
      ["acct:sales", "income", 1000],
    ]);
    expect(unparsedOf(book)).toEqual([
      ["a.iif", null, 6, 'invalid amount "12,34"'],
      ["a.iif", null, 7, "account row has no name"],
    ]);
  });
});

// ---------------------------------------------------------------- titles and footers

describe("titles and footers", () => {
  const listOf = (...rows: string[]) => parseQuickbooksFiles([file("a.csv", rows.join("\n"))]);

  it("a basis footer is recognized even without a blank line before it", () => {
    const book = listOf("Account,Type", "Checking,Bank", '"Cash Basis Monday, January 4, 2027"');
    expect(book.unparsed).toEqual([]);
    expect(outcomeOf(book, "a.csv||3")).toBe("recognized");
  });

  it("a lone cell is a footer only after a blank region", () => {
    const after = listOf("Account,Type", "Checking,Bank", "", "Printed by the owner");
    expect(after.unparsed).toEqual([]);
    expect(outcomeOf(after, "a.csv||3")).toBe("recognized");
    const inline = listOf("Account,Type", "Checking,Bank", "Printed by the owner");
    expect(unparsedOf(inline)).toEqual([["a.csv", null, 3, "account row has no type"]]);
  });

  it("single-cell title rows are recognized; a wider row above the header is listed", () => {
    const book = listOf(
      "Cedar Lane Bakery",
      "Prepared by,the owner",
      "Account,Type",
      "Rent,Expense",
    );
    expect(outcomeOf(book, "a.csv||1")).toBe("recognized");
    expect(unparsedOf(book)).toEqual([["a.csv", null, 2, "row above the report header"]]);
    expect(book.accounts.map((a) => a.key)).toEqual(["acct:rent"]);
  });
});

// ---------------------------------------------------------------- journal transactions

describe("journal transactions", () => {
  const head = "Date,Num,Account,Memo,Debit,Credit";
  const parse = (...rows: string[]) =>
    parseQuickbooksFiles([file("j.csv", [head, ...rows].join("\n"))]);

  it("a line with both debit and credit is unparsed and skips its transaction", () => {
    const book = parse("01/03/2026,1,Checking,,10.00,2.00", ",,Sales,,,8.00");
    expect(unparsedOf(book)).toEqual([["j.csv", null, 2, "line has both debit and credit"]]);
    expect(skippedOf(book).map((s) => s[4])).toEqual(["line has both debit and credit"]);
    expect(outcomeOf(book, "j.csv||2")).toBe("unparsed");
    expect(outcomeOf(book, "j.csv||3")).toBe("skipped");
  });

  it("an invalid amount names the amount", () => {
    const book = parse("01/03/2026,1,Checking,,1O.00,", ",,Sales,,,10.00");
    expect(unparsedOf(book)).toEqual([["j.csv", null, 2, 'invalid amount "1O.00"']]);
    expect(skippedOf(book).map((s) => s[4])).toEqual(["line has an invalid amount"]);
  });

  it("a total row with an unreadable amount is unparsed and skips its transaction", () => {
    const body = [head, "01/03/2026,1,Checking,,10.00,", ",,Sales,,,10.00", ",,,,abc,10.00"];
    const input = file("j.csv", body.join("\n"));
    const book = parseQuickbooksFiles([input]);
    expect(unparsedOf(book)).toEqual([["j.csv", null, 4, 'invalid amount "abc"']]);
    expect(skippedOf(book).map((s) => s.slice(1))).toEqual([
      ["j.csv", 2, "2026-01-03", "journal total does not match its lines"],
    ]);
    expect(book.transactions).toEqual([]);
    expectEveryRowOnce(book, [input]);
    expect(outcomeOf(book, "j.csv||1")).toBe("recognized");
    expect(outcomeOf(book, "j.csv||2")).toBe("skipped");
    expect(outcomeOf(book, "j.csv||3")).toBe("skipped");
    expect(outcomeOf(book, "j.csv||4")).toBe("unparsed");
  });

  it.each([
    [["01/03/2026,1,Checking,,10.00,"], "transaction has fewer than 2 lines"],
    [["01/03/2026,1,Checking,,0.00,", ",,Sales,,,"], "all lines of the transaction are 0"],
    [["02/30/2026,1,Checking,,1.00,", ",,Sales,,,1.00"], 'invalid date "02/30/2026"'],
    [["01/03/2026,1,Checking,,1.00,", ",,Sales,,,0.99"], "unbalanced by 1 cents"],
  ])("skips %j with %s", (rows, reason) => {
    const book = parse(...rows);
    expect(book.transactions).toEqual([]);
    expect(skippedOf(book).map((s) => s[4])).toEqual([reason]);
    expect(book.unparsed).toEqual([]);
  });

  it("keeps zero-amount lines and each line's own memo", () => {
    const book = parse(
      "1/3/26,7,Checking,first,1.00,",
      ",,Memo Only,second,,",
      ",,Sales,third,,1.00",
    );
    expect(book.transactions[0].lines.map((l) => [l.account_key, l.amount_cents, l.memo])).toEqual([
      ["acct:checking", 100, "first"],
      ["acct:memo only", 0, "second"],
      ["acct:sales", -100, "third"],
    ]);
    expect(book.transactions[0]).toMatchObject({ date: "2026-01-03", num: "7", memo: "first" });
  });

  it("a header that has Type and Account as well as Date/Debit/Credit is a Journal", () => {
    const csv = "Type,Date,Account,Debit,Credit\nCheck,01/03/2026,Checking,,1.00\n,,Rent,1.00,";
    const book = parseQuickbooksFiles([file("d.csv", csv)]);
    expect(book.files[0].detected).toBe("journal");
    expect(book.transactions[0].txn_type).toBe("Check");
  });
});

// ---------------------------------------------------------------- money & dates

describe("money and dates", () => {
  it.each([
    ["1234.56", 123456],
    ["1,234.56", 123456],
    ["$1,234.56", 123456],
    ["-1,234.56", -123456],
    ["(1,234.56)", -123456],
    ["1234.5", 123450],
    ["1234", 123400],
    ["0.00", 0],
    ["-$5.00", -500],
    [" 12.30 ", 1230],
  ])("money %j → %d cents", (text, cents) => {
    expect(parseQuickbooksMoney(text)).toBe(cents);
  });

  it.each(["", "abc", "1.234", "12,34", "1,2345.00", "--5", "(-5.00)", "$", "1e3", "12.3.4"])(
    "money %j is invalid",
    (text) => {
      expect(parseQuickbooksMoney(text)).toBeNull();
    },
  );

  it.each([
    ["01/15/2026", null, "2026-01-15"],
    ["1/5/2026", null, "2026-01-05"],
    ["01/15/26", null, "2026-01-15"],
    ["12/31/69", null, "2069-12-31"],
    ["01/01/70", null, "1970-01-01"],
    ["2026-02-28", null, "2026-02-28"],
    ["02/29/2024", null, "2024-02-29"],
    ["46025", "2026-01-03", "2026-01-03"],
  ])("date %j (iso %j) → %s", (text, iso, expected) => {
    expect(parseQuickbooksDate(text, iso)).toBe(expected);
  });

  it.each(["02/29/2026", "13/01/2026", "2026-1-5", "Jan 5, 2026", "", "01/32/2026", "1/5"])(
    "date %j is invalid",
    (text) => {
      expect(parseQuickbooksDate(text)).toBeNull();
    },
  );
});
