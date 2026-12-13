/**
 * QuickBooks import edge cases (goal quickbooks-import, task 06): nothing silently
 * dropped, integer cents, skipped/unknown/non-posting accounts, encoding, company files,
 * atomicity, repeated files and out-of-place records. Fixtures are read from
 * tests/fixtures/quickbooks/ (never modified); extra inputs are built inline here. Every
 * database is a fresh in-memory book.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  QUICKBOOKS_TYPE_MAP,
  ValidationError,
  commitQuickbooksImport,
  decodeStatementBytes,
  parseQuickbooksFiles,
  planQuickbooksImport,
  type AccountType,
  type LedgerAccount,
  type QuickbooksBook,
  type QuickbooksDecisions,
  type QuickbooksFileInput,
  type QuickbooksImportOptions,
  type QuickbooksRowRef,
  type TrackerCell,
  type TrackerWorkbook,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

const DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../fixtures/quickbooks");
const read = (name: string): string => readFileSync(resolve(DIR, name), "utf8");
const fixture = (name: string): QuickbooksFileInput => ({ name, kind: "text", text: read(name) });
const inline = (name: string, body: string): QuickbooksFileInput => ({
  name,
  kind: "text",
  text: body,
});
const fixtureWorkbook = (): QuickbooksFileInput => ({
  name: "qbo-workbook.xlsx",
  kind: "workbook",
  workbook: JSON.parse(read("qbo-workbook.json")) as TrackerWorkbook,
});

const NO_DECISIONS: QuickbooksDecisions = { accountActions: {}, duplicateActions: {} };
const FULL: QuickbooksImportOptions = { mode: "full_history" };

let t: TestDb;

beforeEach(() => {
  t = openTestDb();
});

afterEach(() => {
  t.close();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const refKey = (r: QuickbooksRowRef): string => `${r.file}|${r.sheet ?? ""}|${r.row}`;

/**
 * Non-blank rows computed from the raw input, independently of the parser: IIF rows are
 * physical 1-based line numbers; CSV rows are 1-based indexes among lines holding a
 * non-empty cell (no fixture has a quoted line break); sheet rows are `cell.row + 1`.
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

function rowKeysOf(book: QuickbooksBook): string[] {
  return book.rows.map((r) => refKey(r.source));
}

function rowsWith(book: QuickbooksBook, outcome: string): QuickbooksRowRef[] {
  return book.rows.filter((r) => r.outcome === outcome).map((r) => r.source);
}

/** Start row of the transaction (imported or skipped) that contains `ref`. */
function containingStart(
  book: QuickbooksBook,
  ref: QuickbooksRowRef,
): { kind: "imported" | "skipped"; key: string } | null {
  const starts = [
    ...book.transactions.map((txn) => ({ kind: "imported" as const, source: txn.source })),
    ...book.skipped_transactions.map((s) => ({ kind: "skipped" as const, source: s.source })),
  ].filter(
    (s) => s.source.file === ref.file && s.source.sheet === ref.sheet && s.source.row <= ref.row,
  );
  if (starts.length === 0) return null;
  const best = starts.reduce((a, b) => (b.source.row > a.source.row ? b : a));
  return { kind: best.kind, key: refKey(best.source) };
}

async function system(role: Parameters<TestDb["repos"]["ledger"]["getSystemAccount"]>[0]) {
  const account = await t.repos.ledger.getSystemAccount(role);
  if (account === null) throw new Error(`missing ${role}`);
  return account;
}

async function userAccounts(): Promise<LedgerAccount[]> {
  return (await t.repos.ledger.listAccounts()).filter((a) => a.system_role === null);
}

async function accountNamed(name: string): Promise<LedgerAccount> {
  const found = (await userAccounts()).filter((a) => a.name === name);
  if (found.length !== 1) throw new Error(`expected one ${name}, got ${found.length}`);
  return found[0];
}

async function balanceOf(accountId: number): Promise<number> {
  const row = (await t.repos.ledger.sumSplitsByAccount()).find((r) => r.account_id === accountId);
  return row?.balance_cents ?? 0;
}

async function count(table: string): Promise<number> {
  const rows = await t.db.select<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`);
  return rows[0].n;
}

const TABLES = [
  "accounts",
  "transactions",
  "splits",
  "payees",
  "quickbooks_imports",
  "quickbooks_import_accounts",
  "quickbooks_import_txns",
];

async function tableCounts(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const table of TABLES) out[table] = await count(table);
  return out;
}

function cell(row: number, col: number, text: string, kind: TrackerCell["kind"] = "string") {
  return { row, col, kind, text, isoDate: null, formula: null } satisfies TrackerCell;
}

// ---------------------------------------------------------------------------
// Row accounting
// ---------------------------------------------------------------------------

describe("row accounting over every fixture", () => {
  const combos: [string, () => QuickbooksFileInput[], number][] = [
    // label, inputs, literal count of rows with outcome `skipped`
    [
      "qbd-lists.iif + qbd-transactions.iif",
      () => [fixture("qbd-lists.iif"), fixture("qbd-transactions.iif")],
      3, // the unbalanced CHECK block: TRNS, SPL, ENDTRNS
    ],
    [
      "qbd-account-listing.csv + qbd-journal.csv",
      () => [fixture("qbd-account-listing.csv"), fixture("qbd-journal.csv")],
      6, // Trans # 5 and 6: first line, second line, total row each
    ],
    [
      "qbo-account-list.csv + qbo-journal.csv",
      () => [fixture("qbo-account-list.csv"), fixture("qbo-journal.csv")],
      0,
    ],
    ["qbo-workbook.json", () => [fixtureWorkbook()], 0],
  ];

  it.each(combos)("%s: every non-blank row is listed exactly once", (_label, inputs) => {
    const files = inputs();
    const keys = rowKeysOf(parseQuickbooksFiles(files));
    expect(new Set(keys).size).toBe(keys.length);
    expect([...keys].sort()).toEqual(files.flatMap(expectedRowKeys).sort());
  });

  it.each(combos)("%s: the `line` rows are exactly the imported lines", (_label, inputs) => {
    const book = parseQuickbooksFiles(inputs());
    const lineRows = rowsWith(book, "line").map(refKey).sort();
    const imported = book.transactions.flatMap((txn) => txn.lines.map((l) => refKey(l.source)));
    expect(lineRows.length).toBeGreaterThan(0);
    expect(lineRows).toEqual([...imported].sort());
  });

  it.each(combos)(
    "%s: every `skipped` row lies inside a skipped transaction",
    (_label, inputs, skippedRows) => {
      const book = parseQuickbooksFiles(inputs());
      const skipped = rowsWith(book, "skipped");
      expect(skipped.length).toBe(skippedRows);
      for (const ref of skipped) {
        expect(containingStart(book, ref)?.kind, refKey(ref)).toBe("skipped");
      }
    },
  );

  it.each(combos)("%s: every `unparsed` row is listed in book.unparsed", (_label, inputs) => {
    const book = parseQuickbooksFiles(inputs());
    const listed = new Set(book.unparsed.map((u) => refKey(u.source)));
    for (const ref of rowsWith(book, "unparsed")) {
      expect(listed.has(refKey(ref)), refKey(ref)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Money
// ---------------------------------------------------------------------------

describe("money parses to exact integer cents", () => {
  // CSV rows are 1-based among non-blank lines: header = 1.
  const MONEY_CSV = [
    "Date,Transaction Type,Num,Name,Memo/Description,Account,Debit,Credit",
    '01/05/2026,Journal Entry,,,thousands,Checking,"1,234.56",',
    ',,,,thousands,Sales,,"1,234.56"',
    "01/06/2026,Journal Entry,,,parens,Checking,(45.00),",
    ",,,,parens,Rent,45.00,",
    "01/07/2026,Journal Entry,,,negative,Checking,-0.10,",
    ",,,,negative,Rent,0.10,",
    "01/08/2026,Journal Entry,,,dollar,Checking,$7,",
    ",,,,dollar,Sales,,$7",
    "01/09/2026,Journal Entry,,,three decimals,Checking,1.234,", // row 10
    ",,,,three decimals,Sales,,1.234", // row 11
    "01/10/2026,Journal Entry,,,text,Checking,12abc,", // row 12
    ",,,,text,Sales,,12abc", // row 13
  ].join("\n");
  const book = parseQuickbooksFiles([inline("money.csv", MONEY_CSV)]);
  const checkingLine = (date: string): number | undefined =>
    book.transactions
      .find((txn) => txn.date === date)
      ?.lines.find((l) => l.account_key === "acct:checking")?.amount_cents;

  it.each([
    ["1,234.56", "2026-01-05", 123456],
    ["(45.00)", "2026-01-06", -4500],
    ["-0.10", "2026-01-07", -10],
    ["$7", "2026-01-08", 700],
  ])("debit %s -> %i cents", (_text, date, cents) => {
    expect(checkingLine(date)).toBe(cents);
  });

  it("an Excel numeric cell 1234.5 -> 123450 cents", () => {
    const wb: TrackerWorkbook = {
      fileSha256: "0".repeat(64),
      sheets: [
        {
          name: "Journal",
          cells: [
            cell(0, 0, "Date"),
            cell(0, 1, "Transaction Type"),
            cell(0, 2, "Account"),
            cell(0, 3, "Debit"),
            cell(0, 4, "Credit"),
            { ...cell(1, 0, "46031", "date"), isoDate: "2026-01-09" },
            cell(1, 1, "Deposit"),
            cell(1, 2, "Checking"),
            cell(1, 3, "1234.5", "number"),
            cell(2, 2, "Sales"),
            cell(2, 4, "1234.5", "number"),
          ],
        },
      ],
    };
    const parsed = parseQuickbooksFiles([{ name: "money.xlsx", kind: "workbook", workbook: wb }]);
    expect(
      parsed.transactions.map((txn) => [txn.date, txn.lines.map((l) => l.amount_cents)]),
    ).toEqual([["2026-01-09", [123450, -123450]]]);
  });

  it.each([
    ["1.234", 10],
    ["1.234", 11],
    ["12abc", 12],
    ["12abc", 13],
  ])("%s lands in unparsed at row %i with its text, never rounded", (bad, row) => {
    expect(book.unparsed).toContainEqual(
      expect.objectContaining({
        source: { file: "money.csv", sheet: null, row },
        reason: `invalid amount "${bad}"`,
      }),
    );
    expect(book.rows.find((r) => r.source.row === row)?.outcome).toBe("unparsed");
  });

  it("transactions holding a bad amount are skipped, not imported with a rounded value", () => {
    expect(book.transactions.map((txn) => txn.date)).toEqual([
      "2026-01-05",
      "2026-01-06",
      "2026-01-07",
      "2026-01-08",
    ]);
    expect(book.skipped_transactions.map((s) => [s.date, s.source.row, s.reason])).toEqual([
      ["2026-01-09", 10, "line has an invalid amount"],
      ["2026-01-10", 12, "line has an invalid amount"],
    ]);
    const amounts = book.transactions.flatMap((txn) => txn.lines.map((l) => l.amount_cents));
    expect(amounts.every((a) => Number.isSafeInteger(a))).toBe(true);
    expect(amounts.filter((a) => [123, -123, 1200, -1200].includes(a))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Unbalanced journal transaction
// ---------------------------------------------------------------------------

describe("unbalanced journal transaction (qbd-journal.csv Trans # 5)", () => {
  const inputs = (): QuickbooksFileInput[] => [
    fixture("qbd-lists.iif"),
    fixture("qbd-journal.csv"),
  ];

  it("is reported as skipped with a reason", async () => {
    const plan = await planQuickbooksImport(t.repos, parseQuickbooksFiles(inputs()), FULL);
    expect(plan.not_importable).toContainEqual(
      expect.objectContaining({
        key: "trn:5",
        date: "2026-02-10",
        reason: "unbalanced by 900 cents",
      }),
    );
    expect(plan.new_transactions.map((txn) => txn.key)).not.toContain("trn:5");
  });

  it("nothing is committed for it while the other transactions commit", async () => {
    const plan = await planQuickbooksImport(t.repos, parseQuickbooksFiles(inputs()), FULL);
    const summary = await commitQuickbooksImport(t.repos, plan, NO_DECISIONS);
    expect(summary.transactions_imported).toBe(4);
    expect(await count("transactions")).toBe(4);
    const [dated] = await t.db.select<{ n: number }>(
      "SELECT COUNT(*) AS n FROM transactions WHERE date = '2026-02-10'",
    );
    expect(dated.n).toBe(0);
    const links = await t.repos.quickbooks.listTxnLinks(["trn:5", "trn:1", "trn:4"]);
    expect(links.map((l) => l.txn_key)).toEqual(["trn:1", "trn:4"]);
    // Electric holds only Trans # 4's 123,456 — Trans # 5's 21,000 was not posted.
    expect(await balanceOf((await accountNamed("Electric")).id)).toBe(123456);
  });
});

// ---------------------------------------------------------------------------
// Unknown QuickBooks account type
// ---------------------------------------------------------------------------

describe("unknown QuickBooks account type", () => {
  const LIST = [
    "Account,Type,Description",
    "Mystery Fund,Crypto Wallet,Something QuickBooks never shipped",
    "Checking,Bank,Main account",
  ].join("\n");
  const book = (): QuickbooksBook => parseQuickbooksFiles([inline("accounts.csv", LIST)]);

  it("defaults to the QUICKBOOKS_TYPE_MAP fallback and is flagged for review", async () => {
    expect(QUICKBOOKS_TYPE_MAP.unknown).toBeNull();
    const plan = await planQuickbooksImport(t.repos, book(), FULL);
    expect(plan.accounts.find((a) => a.key === "acct:mystery fund")).toMatchObject({
      qb_type: "unknown",
      qb_type_label: "Crypto Wallet",
      action: "create",
      ledger_type: null,
      subtype: null,
      reason: "choose a type",
    });
  });

  it("cannot be committed until a type is chosen", async () => {
    const plan = await planQuickbooksImport(t.repos, book(), FULL);
    await expect(commitQuickbooksImport(t.repos, plan, NO_DECISIONS)).rejects.toThrow(
      /Choose a type for Mystery Fund/,
    );
    expect(await userAccounts()).toEqual([]);
  });

  it.each(["ASSET", "EXPENSE"] as AccountType[])(
    "a create decision with %s creates the account with that type",
    async (type) => {
      const plan = await planQuickbooksImport(t.repos, book(), FULL);
      await commitQuickbooksImport(t.repos, plan, {
        accountActions: {
          "acct:mystery fund": { action: "create", ledger_type: type, subtype: null },
        },
        duplicateActions: {},
      });
      const created = await accountNamed("Mystery Fund");
      expect(created.type).toBe(type);
      const root = await system(type === "ASSET" ? "root_asset" : "root_expense");
      expect(created.parent_id).toBe(root.id);
    },
  );
});

// ---------------------------------------------------------------------------
// Non-posting accounts
// ---------------------------------------------------------------------------

describe("non-posting accounts", () => {
  it.each([
    ["qbd-lists.iif", "acct:purchase orders"],
    ["qbd-account-listing.csv", "acct:purchase orders"],
  ])("%s: %s is planned as skip with the stated reason", async (name, key) => {
    const plan = await planQuickbooksImport(t.repos, parseQuickbooksFiles([fixture(name)]), FULL);
    expect(plan.accounts.find((a) => a.key === key)).toMatchObject({
      qb_type: "non_posting",
      action: "skip",
      ledger_type: null,
      reason: "non-posting accounts hold no balance",
    });
  });

  it("an inline Estimates account is skipped too", async () => {
    const list = "Account,Type\nEstimates,Non-Posting\nChecking,Bank\n";
    const plan = await planQuickbooksImport(
      t.repos,
      parseQuickbooksFiles([inline("list.csv", list)]),
      FULL,
    );
    expect(plan.accounts.find((a) => a.key === "acct:estimates")).toMatchObject({
      action: "skip",
      reason: "non-posting accounts hold no balance",
    });
  });

  it("no fin-app account is created for them", async () => {
    const plan = await planQuickbooksImport(
      t.repos,
      parseQuickbooksFiles([fixture("qbd-lists.iif"), fixture("qbd-journal.csv")]),
      FULL,
    );
    const summary = await commitQuickbooksImport(t.repos, plan, NO_DECISIONS);
    expect(summary.accounts_created).toBe(19);
    const names = (await userAccounts()).map((a) => a.name);
    expect(names.length).toBe(19);
    expect(names).not.toContain("Purchase Orders");
    const links = await t.repos.quickbooks.listAccountLinks();
    expect(links.map((l) => l.qb_key)).not.toContain("acct:purchase orders");
  });
});

// ---------------------------------------------------------------------------
// Encoding
// ---------------------------------------------------------------------------

describe("encoding", () => {
  it("a windows-1252 Account List decodes Café Supplies via the shared decoder", () => {
    const body = "Account,Type,Description\r\nCafé Supplies,Expense,Crème and café beans\r\n";
    // Latin-1 bytes equal windows-1252 for these characters: é = 0xE9, è = 0xE8.
    const bytes = new Uint8Array(Buffer.from(body, "latin1"));
    expect(bytes.includes(0xe9)).toBe(true);
    expect(() => new TextDecoder("utf-8", { fatal: true }).decode(bytes)).toThrow();
    const decoded = decodeStatementBytes(bytes);
    const book = parseQuickbooksFiles([inline("accounts.csv", decoded)]);
    expect(book.accounts.map((a) => [a.key, a.full_name, a.description, a.qb_type])).toEqual([
      ["acct:café supplies", "Café Supplies", "Crème and café beans", "expense"],
    ]);
    expect(book.unparsed).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Company files
// ---------------------------------------------------------------------------

describe("QuickBooks company files", () => {
  const message =
    "Bakery.QBW is a QuickBooks company file, which fin-app can't read. Export the Account List and Journal reports instead.";

  it("a .QBW input throws ValidationError telling the user to export the reports", () => {
    const qbw: QuickbooksFileInput = { name: "Bakery.QBW", kind: "text", text: "\u0000\u0001QBW" };
    expect(() => parseQuickbooksFiles([qbw])).toThrow(ValidationError);
    expect(() => parseQuickbooksFiles([qbw])).toThrow(message);
  });

  it("is refused even when it comes after a valid export", () => {
    const qbw: QuickbooksFileInput = { name: "Bakery.QBW", kind: "text", text: "anything" };
    expect(() => parseQuickbooksFiles([fixture("qbd-lists.iif"), qbw])).toThrow(message);
  });
});

// ---------------------------------------------------------------------------
// Atomicity
// ---------------------------------------------------------------------------

describe("atomicity", () => {
  // The Desktop commit is 1 import row + 19 x 2 account statements + 2 payees + 4
  // transactions (6 + 4 + 4 + 6 statements) = 61; 60 fails after nearly all of them.
  it.each([5, 60])(
    "fail_after_statement_count %i throws and leaves zero new rows",
    async (failAt) => {
      const plan = await planQuickbooksImport(
        t.repos,
        parseQuickbooksFiles([fixture("qbd-lists.iif"), fixture("qbd-journal.csv")]),
        FULL,
      );
      expect(plan.payees.map((p) => [p.name, p.action])).toEqual([
        ["Maple Street Cafe", "create"],
        ["Riverbend Mills", "create"],
      ]);
      const before = await tableCounts();
      await expect(
        commitQuickbooksImport(t.repos, plan, NO_DECISIONS, { fail_after_statement_count: failAt }),
      ).rejects.toThrow();
      expect(await tableCounts()).toEqual(before);
      expect(before.quickbooks_imports + before.transactions + before.payees).toBe(0);
    },
  );
});

// ---------------------------------------------------------------------------
// Same file twice in one parse
// ---------------------------------------------------------------------------

describe("the same file twice in one parse", () => {
  const inputs = (): QuickbooksFileInput[] => [
    fixture("qbo-account-list.csv"),
    fixture("qbo-journal.csv"),
    fixture("qbo-journal.csv"),
  ];

  it("skips every transaction of the second copy as already read", () => {
    const book = parseQuickbooksFiles(inputs());
    expect(book.transactions.length).toBe(6);
    // First copy's transactions start at non-blank rows 5, 8, 11, 14, 17, 20.
    expect(book.skipped_transactions.map((s) => [s.source.row, s.reason])).toEqual(
      [5, 8, 11, 14, 17, 20].map((row) => [
        row,
        `same transaction already read from qbo-journal.csv row ${row}`,
      ]),
    );
    expect(book.skipped_transactions.map((s) => s.key)).toEqual(
      book.transactions.map((txn) => txn.key),
    );
  });

  it("the commit imports each transaction once", async () => {
    const plan = await planQuickbooksImport(t.repos, parseQuickbooksFiles(inputs()), FULL);
    const summary = await commitQuickbooksImport(t.repos, plan, NO_DECISIONS);
    expect(summary.transactions_imported).toBe(6);
    expect(await count("transactions")).toBe(6);
    expect(await count("quickbooks_import_txns")).toBe(6);
    // Checking ends at the QBO list balance $9,889.50, not twice the activity.
    expect(await balanceOf((await accountNamed("Checking")).id)).toBe(988950);
  });
});

// ---------------------------------------------------------------------------
// Out-of-place records, end to end
// ---------------------------------------------------------------------------

describe("out-of-place records end to end", () => {
  // IIF: a second !ACCNT section after the transactions (rows 10-11).
  const IIF = [
    "!ACCNT\tNAME\tACCNTTYPE\tOBAMOUNT",
    "ACCNT\tChecking\tBANK\t100.00",
    "ACCNT\tSales\tINC\t",
    "!TRNS\tTRNSID\tTRNSTYPE\tDATE\tACCNT\tNAME\tAMOUNT\tMEMO",
    "!SPL\tTRNSID\tTRNSTYPE\tDATE\tACCNT\tNAME\tAMOUNT\tMEMO",
    "!ENDTRNS",
    "TRNS\t1\tDEPOSIT\t03/01/2026\tChecking\t\t100.00\tSale",
    "SPL\t\tDEPOSIT\t03/01/2026\tSales\t\t-100.00\tSale",
    "ENDTRNS",
    "!ACCNT\tNAME\tACCNTTYPE\tOBAMOUNT",
    "ACCNT\tPetty Cash\tBANK\t25.00",
  ].join("\r\n");
  // Journal CSV: a line row after the report TOTAL (non-blank row 5).
  const JOURNAL = [
    "Date,Transaction Type,Num,Name,Memo/Description,Account,Debit,Credit",
    "03/02/2026,Deposit,,,Market,Checking,$50.00,",
    ",,,,Market,Sales,,$50.00",
    "TOTAL,,,,,,$50.00,$50.00",
    ",,,,Late adjustment,Sales,$5.00,",
  ].join("\n");
  const inputs = (): QuickbooksFileInput[] => [
    inline("late.iif", IIF),
    inline("late.csv", JOURNAL),
  ];

  it("the late ACCNT account is planned", async () => {
    const plan = await planQuickbooksImport(t.repos, parseQuickbooksFiles(inputs()), FULL);
    expect(plan.accounts.find((a) => a.key === "acct:petty cash")).toMatchObject({
      action: "create",
      ledger_type: "ASSET",
      subtype: "bank",
    });
  });

  it("the late ACCNT account is created by the commit", async () => {
    const plan = await planQuickbooksImport(t.repos, parseQuickbooksFiles(inputs()), FULL);
    await commitQuickbooksImport(t.repos, plan, NO_DECISIONS);
    expect(await accountNamed("Petty Cash")).toMatchObject({ type: "ASSET", subtype: "bank" });
  });

  it("the late Journal line is in unparsed with its row ref", () => {
    const book = parseQuickbooksFiles(inputs());
    expect(book.unparsed).toContainEqual(
      expect.objectContaining({
        source: { file: "late.csv", sheet: null, row: 5 },
        reason: "row after the report total",
      }),
    );
    expect(book.rows.find((r) => refKey(r.source) === "late.csv||5")?.outcome).toBe("unparsed");
  });

  it("nothing is dropped: row accounting holds", () => {
    const files = inputs();
    const book = parseQuickbooksFiles(files);
    const keys = rowKeysOf(book);
    expect(new Set(keys).size).toBe(keys.length);
    expect([...keys].sort()).toEqual(files.flatMap(expectedRowKeys).sort());
    expect(book.rows.find((r) => refKey(r.source) === "late.iif||11")?.outcome).toBe("account");
  });

  it("the late line is not posted: Sales holds only the two deposits", async () => {
    const plan = await planQuickbooksImport(t.repos, parseQuickbooksFiles(inputs()), FULL);
    const summary = await commitQuickbooksImport(t.repos, plan, NO_DECISIONS);
    expect(summary.transactions_imported).toBe(2);
    expect(summary.unparsed).toBe(plan.unparsed.length);
    // 10,000 (IIF deposit) + 5,000 (journal deposit); the late $5.00 is not applied.
    expect(await balanceOf((await accountNamed("Sales")).id)).toBe(-15000);
    expect(await balanceOf((await accountNamed("Checking")).id)).toBe(15000);
  });
});

// ---------------------------------------------------------------------------
// Hidden account and account-number prefixes
// ---------------------------------------------------------------------------

describe("Desktop list details", () => {
  const inputs = (): QuickbooksFileInput[] => [
    fixture("qbd-lists.iif"),
    fixture("qbd-journal.csv"),
  ];

  it("the HIDDEN=Y account is created archived; the others are not", async () => {
    const plan = await planQuickbooksImport(t.repos, parseQuickbooksFiles(inputs()), FULL);
    await commitQuickbooksImport(t.repos, plan, NO_DECISIONS);
    expect((await userAccounts()).filter((a) => a.archived).map((a) => a.name)).toEqual([
      "Farmers Market Sales",
    ]);
  });

  it("account-number prefixed names in qbd-journal.csv land on the list accounts", async () => {
    const book = parseQuickbooksFiles(inputs());
    expect(book.accounts.length).toBe(20);
    expect(book.accounts.filter((a) => a.qb_type === "unknown")).toEqual([]);
    const plan = await planQuickbooksImport(t.repos, book, FULL);
    await commitQuickbooksImport(t.repos, plan, NO_DECISIONS);
    const names = (await userAccounts()).map((a) => a.name);
    expect(names.filter((n) => /\d|·/.test(n))).toEqual([]);
    // "10100 · Checking" lines (1,200,000 and 123,456) are on the list's Checking account.
    expect(await balanceOf((await accountNamed("Checking")).id)).toBe(1323456);
    // "61000 · Utilities:61100 · Electric" lands on Utilities:Electric.
    expect(await balanceOf((await accountNamed("Electric")).id)).toBe(123456);
  });
});
