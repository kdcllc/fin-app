import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  StatementImportError,
  StatementParseError,
  commitStatementImport,
  listStatementImports,
  parseStatementFile,
  planStatementImport,
  suggestAccountForStatement,
  suggestCsvProfile,
  undoStatementImport,
  type AccountStatement,
  type CsvMapping,
  type LedgerAccount,
  type StatementLine,
} from "../../src/core";
import { applyCsvMapping, parseCsvTable } from "../../src/core/statement-csv";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let checking: LedgerAccount;
let card: LedgerAccount;
let groceries: LedgerAccount;
let dining: LedgerAccount;
let salary: LedgerAccount;
let uncategorized: LedgerAccount;

const MAPPING: CsvMapping = {
  delimiter: ",",
  has_header: true,
  date_column: 0,
  date_format: "YYYY-MM-DD",
  description_column: 1,
  memo_column: null,
  amount: { kind: "signed", column: 2 },
  invert_sign: false,
};

function fixture(path: string): Uint8Array {
  return new Uint8Array(readFileSync(`tests/fixtures/statements/${path}`));
}

function ln(
  key: string,
  date: string,
  cents: number,
  payee: string | null = null,
  extra: Partial<StatementLine> = {},
): StatementLine {
  return {
    line_key: key,
    date,
    amount_cents: cents,
    payee,
    memo: null,
    check_number: null,
    raw: key,
    ...extra,
  };
}

function stmt(lines: StatementLine[], extra: Partial<AccountStatement> = {}): AccountStatement {
  return {
    key: null,
    currency: "USD",
    period_start: null,
    period_end: null,
    ledger_balance: null,
    lines,
    unparsed: [],
    ...extra,
  };
}

function plan(
  statement: AccountStatement,
  accountId = checking.id,
  opts?: { dateWindowDays?: number },
) {
  return planStatementImport(
    t.repos,
    { account_id: accountId, format: "ofx", source_file: "f.ofx", content_hash: "h", statement },
    opts,
  );
}

async function addTxn(
  date: string,
  payeeId: number | null,
  splits: { account: number; amount: number; state?: string }[],
) {
  const r = await t.db.execute("INSERT INTO transactions (date, payee_id) VALUES (?, ?)", [
    date,
    payeeId,
  ]);
  for (const s of splits) {
    await t.db.execute(
      "INSERT INTO splits (transaction_id, account_id, amount_cents, reconcile_state) VALUES (?, ?, ?, ?)",
      [r.lastInsertId, s.account, s.amount, s.state ?? "n"],
    );
  }
  return r.lastInsertId;
}

async function addPayee(name: string, defaultCategory: number | null = null) {
  const r = await t.db.execute("INSERT INTO payees (name, default_category_id) VALUES (?, ?)", [
    name,
    defaultCategory,
  ]);
  return r.lastInsertId;
}

async function splitsOf(txnId: number) {
  return t.db.select<{ account_id: number; amount_cents: number; reconcile_state: string }>(
    "SELECT account_id, amount_cents, reconcile_state FROM splits WHERE transaction_id = ? ORDER BY id",
    [txnId],
  );
}

async function count(table: string): Promise<number> {
  return (await t.db.select<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`))[0].n;
}

async function root(role: "root_asset" | "root_liability" | "root_income" | "root_expense") {
  const a = await t.repos.ledger.getSystemAccount(role);
  if (a === null) throw new Error(role);
  return a;
}

beforeEach(async () => {
  t = openTestDb();
  const l = t.repos.ledger;
  checking = await l.insertAccount({
    name: "Chk",
    type: "ASSET",
    subtype: "bank",
    parent_id: (await root("root_asset")).id,
  });
  card = await l.insertAccount({
    name: "Card",
    type: "LIABILITY",
    subtype: "credit_card",
    parent_id: (await root("root_liability")).id,
  });
  groceries = await l.insertAccount({
    name: "Groceries",
    type: "EXPENSE",
    parent_id: (await root("root_expense")).id,
  });
  dining = await l.insertAccount({
    name: "Dining",
    type: "EXPENSE",
    parent_id: (await root("root_expense")).id,
  });
  salary = await l.insertAccount({
    name: "Salary",
    type: "INCOME",
    parent_id: (await root("root_income")).id,
  });
  const u = await l.getSystemAccount("uncategorized");
  if (u === null) throw new Error("uncategorized");
  uncategorized = u;
});

afterEach(() => t.close());

describe("parseStatementFile (R1)", () => {
  it("parses .ofx and hashes the bytes", async () => {
    const bytes = fixture("ofx/checking-v1.ofx");
    const r = await parseStatementFile("Jan.OFX", bytes);
    expect(r.kind).toBe("ofx");
    if (r.kind !== "ofx") return;
    expect(r.parsed.statements[0].lines).toHaveLength(5);
    expect(r.content_hash).toBe("22602796295eca77d584062a3a04a09592c8388eeaaf422306cf71c981cdf9c1");
    const again = await parseStatementFile("x.qfx", bytes);
    expect(again.content_hash).toBe(r.content_hash);
  });

  it("parses .csv into a table", async () => {
    const r = await parseStatementFile("a.csv", fixture("csv/bank-signed.csv"));
    expect(r.kind).toBe("csv");
    if (r.kind !== "csv") return;
    expect(r.table.header_signature).toBe("date|description|memo|amount");
    expect(r.table.rows).toHaveLength(5);
  });

  it("sniffs OFX behind an unknown extension and refuses non-OFX", async () => {
    const r = await parseStatementFile("download.txt", fixture("ofx/checking-v1.ofx"));
    expect(r.kind).toBe("ofx");
    await expect(parseStatementFile("notes.txt", fixture("ofx/not-ofx.txt"))).rejects.toThrow(
      new StatementParseError("Unsupported file: notes.txt is not an OFX, QFX or CSV statement."),
    );
    await expect(parseStatementFile("bad.ofx", fixture("ofx/not-ofx.txt"))).rejects.toThrow(
      new StatementParseError("bad.ofx does not contain OFX data."),
    );
  });
});

describe("planStatementImport refusals (R2)", () => {
  const ok = [ln("a", "2024-01-05", -100)];

  it("refuses unknown, non-asset/liability, placeholder and archived accounts", async () => {
    const msg =
      "Statements can be imported only into an open bank, cash, savings, card or loan account.";
    await expect(plan(stmt(ok), 99999)).rejects.toThrow(new StatementImportError(msg));
    await expect(plan(stmt(ok), groceries.id)).rejects.toThrow(msg);
    await expect(plan(stmt(ok), (await root("root_asset")).id)).rejects.toThrow(msg);
    const closed = await t.repos.ledger.insertAccount({
      name: "Old",
      type: "ASSET",
      subtype: "bank",
      parent_id: (await root("root_asset")).id,
    });
    await t.repos.ledger.archiveAccount(closed.id);
    await expect(plan(stmt(ok), closed.id)).rejects.toThrow(msg);
  });

  it("refuses non-USD, unreadable-only and empty statements", async () => {
    await expect(plan(stmt(ok, { currency: "EUR" }))).rejects.toThrow(
      new StatementImportError(
        "Statement currency EUR is not supported; only USD statements can be imported.",
      ),
    );
    const u = { raw: "r", reason: "bad", location: "x" };
    await expect(plan(stmt([], { unparsed: [u, u] }))).rejects.toThrow(
      new StatementImportError("No line of this statement could be read (2 unreadable)."),
    );
    await expect(plan(stmt([]))).rejects.toThrow(
      new StatementImportError("The statement has no transactions and no balance."),
    );
    const withBalance = await plan(
      stmt([], { ledger_balance: { amount_cents: 5, date: "2024-01-31" } }),
    );
    expect(withBalance.lines).toEqual([]);
  });

  it("validates the window", async () => {
    for (const w of [-1, 32, 1.5]) {
      await expect(plan(stmt(ok), checking.id, { dateWindowDays: w })).rejects.toThrow(
        StatementImportError,
      );
    }
    await expect(plan(stmt(ok), checking.id, { dateWindowDays: 31 })).resolves.toBeDefined();
    await expect(plan(stmt(ok), checking.id, { dateWindowDays: 0 })).resolves.toBeDefined();
  });
});

describe("planStatementImport lines (R3, R5)", () => {
  it("moves duplicate keys and zero amounts to unparsed, preserving order", async () => {
    const p = await plan(
      stmt(
        [
          ln("a", "2024-01-05", -100, "X"),
          ln("a", "2024-01-06", -200, "Y"),
          ln("z", "2024-01-07", 0, "Z"),
          ln("b", "2024-01-08", -300, "W"),
        ],
        { unparsed: [{ raw: "orig", reason: "r", location: "l" }] },
      ),
    );
    expect(p.lines.map((l) => l.line_key)).toEqual(["a", "b"]);
    expect(p.unparsed).toEqual([
      { raw: "orig", reason: "r", location: "l" },
      { raw: "a", reason: "duplicate transaction id in this file", location: "line 2024-01-06 Y" },
      { raw: "z", reason: "zero amount", location: "line 2024-01-07 Z" },
    ]);
  });

  it("carries statement fields and csv profile signature rules", async () => {
    const statement = stmt([ln("a", "2024-01-05", -100)], {
      key: { statement_key: "ofx:1:2", bank_id: "1", acct_id: "2", acct_type: "CHECKING" },
      period_start: "2024-01-01",
      period_end: "2024-01-31",
      ledger_balance: { amount_cents: 77, date: "2024-01-31" },
    });
    const p = await planStatementImport(t.repos, {
      account_id: checking.id,
      format: "csv",
      source_file: "s.csv",
      content_hash: "hh",
      statement,
      csv_profile: { header_signature: "date|x", mapping: { ...MAPPING, has_header: false } },
    });
    expect(p).toMatchObject({
      statement_key: "ofx:1:2",
      period_start: "2024-01-01",
      period_end: "2024-01-31",
      ledger_balance: { amount_cents: 77, date: "2024-01-31" },
      source_file: "s.csv",
      content_hash: "hh",
      format: "csv",
    });
    expect(p.csv_profile?.header_signature).toBe("");
    const q = await planStatementImport(t.repos, {
      account_id: checking.id,
      format: "csv",
      source_file: "s.csv",
      content_hash: "hh",
      statement,
      csv_profile: { header_signature: "date|x", mapping: MAPPING },
    });
    expect(q.csv_profile?.header_signature).toBe("date|x");
    expect((await plan(statement)).csv_profile).toBeNull();
  });

  it("matches within the window boundaries", async () => {
    const t1 = await addTxn("2024-01-02", null, [
      { account: checking.id, amount: -500 },
      { account: groceries.id, amount: 500 },
    ]);
    const p3 = await plan(stmt([ln("a", "2024-01-05", -500)]));
    expect(p3.lines[0].status).toBe("match");
    expect(p3.lines[0].match).toEqual({
      transaction_id: t1,
      date: "2024-01-02",
      payee_name: null,
      memo: null,
      reconcile_state: "n",
    });
    const p4 = await plan(stmt([ln("a", "2024-01-06", -500)]));
    expect(p4.lines[0].status).toBe("new");
    const p0 = await plan(stmt([ln("a", "2024-01-02", -500)]), checking.id, { dateWindowDays: 0 });
    expect(p0.lines[0].status).toBe("match");
    const p0b = await plan(stmt([ln("a", "2024-01-03", -500)]), checking.id, { dateWindowDays: 0 });
    expect(p0b.lines[0].status).toBe("new");
    const pw = await plan(stmt([ln("a", "2024-01-06", -500)]), checking.id, { dateWindowDays: 4 });
    expect(pw.lines[0].status).toBe("match");
    const wrongAmount = await plan(stmt([ln("a", "2024-01-02", -501)]));
    expect(wrongAmount.lines[0].status).toBe("new");
  });

  it("uses each candidate once, picking the closest then the lowest id", async () => {
    const early = await addTxn("2024-01-03", null, [
      { account: checking.id, amount: -500 },
      { account: groceries.id, amount: 500 },
    ]);
    const exact = await addTxn("2024-01-05", null, [
      { account: checking.id, amount: -500 },
      { account: groceries.id, amount: 500 },
    ]);
    const p = await plan(
      stmt([ln("a", "2024-01-05", -500), ln("b", "2024-01-05", -500), ln("c", "2024-01-05", -500)]),
    );
    expect(p.lines.map((l) => [l.status, l.match?.transaction_id ?? null])).toEqual([
      ["match", exact],
      ["match", early],
      ["new", null],
    ]);
    const tie1 = await addTxn("2024-02-04", null, [
      { account: checking.id, amount: -700 },
      { account: groceries.id, amount: 700 },
    ]);
    await addTxn("2024-02-06", null, [
      { account: checking.id, amount: -700 },
      { account: groceries.id, amount: 700 },
    ]);
    const tie = await plan(stmt([ln("t", "2024-02-05", -700)]));
    expect(tie.lines[0].match?.transaction_id).toBe(tie1);
  });

  it("processes lines in date order for candidate use", async () => {
    const only = await addTxn("2024-01-05", null, [
      { account: checking.id, amount: -500 },
      { account: groceries.id, amount: 500 },
    ]);
    const p = await plan(stmt([ln("late", "2024-01-07", -500), ln("early", "2024-01-05", -500)]));
    expect(p.lines.map((l) => [l.line_key, l.status, l.match?.transaction_id ?? null])).toEqual([
      ["late", "new", null],
      ["early", "match", only],
    ]);
  });

  it("flags already imported and ignored lines after a commit, and recreates after delete", async () => {
    const statement = stmt([
      ln("a", "2024-01-05", -100, "Shop"),
      ln("b", "2024-01-06", -200, "Other"),
    ]);
    const first = await plan(statement);
    const result = await commitStatementImport(t.repos, first, {
      lines: { b: { action: "ignore" } },
    });
    expect(result).toMatchObject({ created_count: 1, ignored_count: 1, skipped_count: 0 });
    const second = await plan(statement);
    expect(second.lines.map((l) => l.status)).toEqual(["already_imported", "ignored_before"]);
    const again = await commitStatementImport(t.repos, second, { lines: {} });
    expect(again).toMatchObject({
      created_count: 0,
      linked_count: 0,
      ignored_count: 0,
      skipped_count: 2,
    });
    expect(await count("transactions")).toBe(1);
    const created = await t.db.select<{ transaction_id: number }>(
      "SELECT transaction_id FROM statement_import_lines WHERE line_key = 'a'",
    );
    await t.repos.ledger.deleteTransaction(created[0].transaction_id);
    const third = await plan(statement);
    expect(third.lines.map((l) => l.status)).toEqual(["new", "ignored_before"]);
  });
});

describe("suggestions and payees (R4)", () => {
  it("uses payee default, then history, then uncategorized", async () => {
    const withDefault = await addPayee("Mart", groceries.id);
    const hist = await addPayee("Diner");
    await addTxn("2023-12-01", hist, [
      { account: checking.id, amount: -100 },
      { account: dining.id, amount: 100 },
    ]);
    const archivedCat = await t.repos.ledger.insertAccount({
      name: "Gone",
      type: "EXPENSE",
      parent_id: (await root("root_expense")).id,
    });
    const badDefault = await addPayee("Stale", archivedCat.id);
    await t.repos.ledger.archiveAccount(archivedCat.id);
    const p = await plan(
      stmt([
        ln("a", "2024-01-05", -100, "  mart "),
        ln("b", "2024-01-05", -101, "DINER"),
        ln("c", "2024-01-05", -102, "Unknown"),
        ln("d", "2024-01-05", -103, "   "),
        ln("e", "2024-01-05", -104, "Stale"),
      ]),
    );
    expect(p.lines.map((l) => [l.payee, l.payee_id, l.suggestion])).toEqual([
      ["mart", withDefault, { account_id: groceries.id, source: "payee_default" }],
      ["DINER", hist, { account_id: dining.id, source: "payee_history" }],
      ["Unknown", null, { account_id: uncategorized.id, source: "uncategorized" }],
      [null, null, { account_id: uncategorized.id, source: "uncategorized" }],
      ["Stale", badDefault, { account_id: uncategorized.id, source: "uncategorized" }],
    ]);
  });

  it("collapses internal whitespace in the payee", async () => {
    const p = await plan(stmt([ln("a", "2024-01-05", -100, "A   B\t C")]));
    expect(p.lines[0].payee).toBe("A B C");
  });

  it("ignores a default equal to the target account", async () => {
    await addPayee("Self", checking.id);
    const p = await plan(stmt([ln("a", "2024-01-05", -100, "Self")]));
    expect(p.lines[0].suggestion.source).toBe("uncategorized");
  });
});

describe("commitStatementImport (R6, R7)", () => {
  it("defaults: match links, new imports with suggestion and plan payee", async () => {
    const existing = await addTxn("2024-01-04", null, [
      { account: checking.id, amount: -500 },
      { account: groceries.id, amount: 500 },
    ]);
    const p = await plan(
      stmt([
        ln("m", "2024-01-05", -500, "Shop"),
        ln("n", "2024-01-06", 900, "New Co", { memo: "hi" }),
      ]),
    );
    const r = await commitStatementImport(t.repos, p, { lines: {} });
    expect(r).toMatchObject({
      created_count: 1,
      linked_count: 1,
      ignored_count: 0,
      skipped_count: 0,
      unparsed_count: 0,
    });
    expect((await splitsOf(existing))[0]).toMatchObject({
      account_id: checking.id,
      reconcile_state: "c",
    });
    const row = (
      await t.db.select<{ id: number; memo: string | null; source: string; name: string }>(
        "SELECT t.id, t.memo, t.source, p.name FROM transactions t JOIN payees p ON p.id = t.payee_id WHERE t.date = '2024-01-06'",
      )
    )[0];
    expect(row).toMatchObject({ memo: "hi", source: "manual", name: "New Co" });
    expect(await splitsOf(row.id)).toEqual([
      { account_id: checking.id, amount_cents: 900, reconcile_state: "c" },
      { account_id: uncategorized.id, amount_cents: -900, reconcile_state: "n" },
    ]);
  });

  it("writes the same sign for a liability account", async () => {
    const p = await plan(stmt([ln("a", "2024-01-05", -2500, "Store")]), card.id);
    await commitStatementImport(t.repos, p, {
      lines: { a: { action: "import", counterpart_account_id: groceries.id, payee_name: "Store" } },
    });
    const row = (await t.db.select<{ id: number }>("SELECT id FROM transactions"))[0];
    expect(await splitsOf(row.id)).toEqual([
      { account_id: card.id, amount_cents: -2500, reconcile_state: "c" },
      { account_id: groceries.id, amount_cents: 2500, reconcile_state: "n" },
    ]);
  });

  it("refuses bad decisions with the line date and payee", async () => {
    const existing = await addTxn("2024-01-05", null, [
      { account: checking.id, amount: -100 },
      { account: groceries.id, amount: 100 },
    ]);
    void existing;
    const p = await plan(
      stmt([ln("m", "2024-01-05", -100, "Shop"), ln("n", "2024-01-09", -999, "Other")]),
    );
    const bad = async (key: string, counterpart: number) =>
      commitStatementImport(t.repos, p, {
        lines: {
          [key]: { action: "import", counterpart_account_id: counterpart, payee_name: null },
        },
      });
    const archived = await t.repos.ledger.insertAccount({
      name: "Arch",
      type: "EXPENSE",
      parent_id: (await root("root_expense")).id,
    });
    await t.repos.ledger.archiveAccount(archived.id);
    for (const id of [99999, (await root("root_expense")).id, archived.id, checking.id]) {
      await expect(bad("n", id)).rejects.toThrow(/2024-01-09 Other/);
    }
    await expect(bad("n", 99999)).rejects.toBeInstanceOf(StatementImportError);
    await expect(
      commitStatementImport(t.repos, p, { lines: { n: { action: "link" } } }),
    ).rejects.toThrow(/2024-01-09 Other/);
    await expect(
      commitStatementImport(t.repos, p, { lines: { n: { action: "link" } } }),
    ).rejects.toBeInstanceOf(StatementImportError);
    expect(await count("statement_imports")).toBe(0);
  });

  it("refuses decisions on already imported lines and ineligible targets", async () => {
    const statement = stmt([ln("a", "2024-01-05", -100)]);
    await commitStatementImport(t.repos, await plan(statement), { lines: {} });
    const p = await plan(statement);
    await expect(
      commitStatementImport(t.repos, p, { lines: { a: { action: "ignore" } } }),
    ).rejects.toThrow(
      new StatementImportError("Line a was already imported and cannot be changed."),
    );
    await expect(
      commitStatementImport(t.repos, { ...p, account_id: groceries.id }, { lines: {} }),
    ).rejects.toThrow("Statements can be imported only into an open bank");
  });

  it("reuses and creates payees case-insensitively, first spelling wins", async () => {
    const existing = await addPayee("Known");
    const p = await plan(
      stmt([
        ln("a", "2024-01-05", -1, "known"),
        ln("b", "2024-01-05", -2, "Fresh Place"),
        ln("c", "2024-01-05", -3, "FRESH PLACE"),
        ln("d", "2024-01-05", -4, null),
      ]),
    );
    await commitStatementImport(t.repos, p, {
      lines: {
        c: {
          action: "import",
          counterpart_account_id: groceries.id,
          payee_name: "  FRESH   PLACE ",
        },
      },
    });
    const names = await t.db.select<{ name: string }>(
      "SELECT name FROM payees WHERE name LIKE 'fresh%' OR name LIKE 'known' ORDER BY id",
    );
    expect(names.map((n) => n.name)).toEqual(["Known", "Fresh Place"]);
    const byDate = await t.db.select<{ memo: string | null; payee_id: number | null; amt: number }>(
      "SELECT t.payee_id, s.amount_cents AS amt, t.memo FROM transactions t JOIN splits s ON s.transaction_id = t.id AND s.account_id = ? ORDER BY s.amount_cents DESC",
      [checking.id],
    );
    expect(byDate[0].payee_id).toBe(existing); // -1 known
    expect(byDate[1].payee_id).toBe(byDate[2].payee_id); // -2 and -3 share the created payee
    expect(byDate[1].payee_id).not.toBeNull();
    expect(byDate[3].payee_id).toBeNull();
    expect(await count("payees")).toBe(2);
  });

  it("keeps a 21-character check number in the memo", async () => {
    const long = "1".repeat(21);
    const p = await plan(stmt([ln("a", "2024-01-05", -1, "P", { check_number: long, memo: "m" })]));
    await commitStatementImport(t.repos, p, { lines: {} });
    const rows = await t.db.select<{ memo: string | null; check_number: string | null }>(
      "SELECT memo, check_number FROM transactions",
    );
    expect(rows).toEqual([{ memo: `Check ${long} — m`, check_number: null }]);
  });

  it("keeps the check number in the memo on a card account, nothing in the column", async () => {
    const p = await plan(
      stmt([ln("a", "2024-01-05", -1, "P", { check_number: "1001", memo: "m" })]),
      card.id,
    );
    await commitStatementImport(t.repos, p, { lines: {} });
    const rows = await t.db.select<{ memo: string | null; check_number: string | null }>(
      "SELECT memo, check_number FROM transactions",
    );
    expect(rows).toEqual([{ memo: "Check 1001 — m", check_number: null }]);
  });

  it("keeps the check number in its own column on a bank account, memo unchanged", async () => {
    const p = await plan(
      stmt([
        ln("a", "2024-01-05", -1, "P", { check_number: "1001" }),
        ln("b", "2024-01-06", -2, "P", { check_number: "1002", memo: "rent" }),
        ln("c", "2024-01-07", -3, "P", { memo: "plain" }),
      ]),
    );
    await commitStatementImport(t.repos, p, { lines: {} });
    const memos = await t.db.select<{ memo: string | null; check_number: string | null }>(
      "SELECT memo, check_number FROM transactions ORDER BY date",
    );
    expect(memos.map((m) => [m.memo, m.check_number])).toEqual([
      [null, "1001"],
      ["rent", "1002"],
      ["plain", null],
    ]);
  });

  it("counts unparsed and is atomic when failure is injected", async () => {
    const p = await plan(
      stmt([ln("a", "2024-01-05", -1, "P"), ln("b", "2024-01-05", 0)], {
        unparsed: [{ raw: "r", reason: "x", location: "y" }],
      }),
    );
    await expect(
      commitStatementImport(t.repos, p, { lines: {} }, { fail_after_statement_count: 2 }),
    ).rejects.toThrow();
    expect(await count("transactions")).toBe(0);
    expect(await count("statement_imports")).toBe(0);
    const r = await commitStatementImport(t.repos, p, { lines: {} });
    expect(r.unparsed_count).toBe(2);
  });
});

describe("history and undo (R8)", () => {
  it("lists, undoes and re-imports", async () => {
    const statement = stmt([ln("a", "2024-01-05", -100, "Shop")]);
    const r = await commitStatementImport(t.repos, await plan(statement), { lines: {} });
    const list = await listStatementImports(t.repos, checking.id);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: r.import_id,
      account_name: "Chk",
      created_count: 1,
      undone_at: null,
      undoable: true,
    });
    expect(await listStatementImports(t.repos, card.id)).toEqual([]);
    expect(await undoStatementImport(t.repos, r.import_id)).toEqual({
      deleted_transactions: 1,
      restored_links: 0,
    });
    expect(await count("transactions")).toBe(0);
    const again = await plan(statement);
    expect(again.lines[0].status).toBe("new");
    await commitStatementImport(t.repos, again, { lines: {} });
    expect(await count("transactions")).toBe(1);
  });
});

describe("suggestions (R8)", () => {
  const key = { statement_key: "ofx:1:2", bank_id: "1", acct_id: "2", acct_type: "CHECKING" };
  async function remember(accountId: number) {
    const p = await plan(stmt([ln("a", "2024-01-05", -1)], { key }), accountId);
    await commitStatementImport(t.repos, p, { lines: {} });
  }

  it("suggests the remembered account while it stays eligible", async () => {
    expect(await suggestAccountForStatement(t.repos, stmt([], { key }))).toBeNull();
    await remember(checking.id);
    expect(await suggestAccountForStatement(t.repos, stmt([], { key }))).toBe(checking.id);
    expect(await suggestAccountForStatement(t.repos, stmt([]))).toBeNull();
    await t.repos.ledger.archiveAccount(checking.id);
    expect(await suggestAccountForStatement(t.repos, stmt([], { key }))).toBeNull();
  });

  async function saveProfile(accountId: number, sig: string, hasHeader: boolean) {
    const p = await planStatementImport(t.repos, {
      account_id: accountId,
      format: "csv",
      source_file: "s.csv",
      content_hash: "h",
      statement: stmt([ln(`k${accountId}${sig}`, "2024-01-05", -1)]),
      csv_profile: { header_signature: sig, mapping: { ...MAPPING, has_header: hasHeader } },
    });
    await commitStatementImport(t.repos, p, { lines: {} });
  }
  const table = (sig: string) => ({ delimiter: "," as const, rows: [], header_signature: sig });

  it("matches by header, falls back to headerless, and drops ineligible accounts", async () => {
    expect(await suggestCsvProfile(t.repos, table("date|amt"))).toBeNull();
    await saveProfile(checking.id, "date|amt", true);
    expect(await suggestCsvProfile(t.repos, table("date|amt"))).toEqual({
      account_id: checking.id,
      mapping: MAPPING,
    });
    expect(await suggestCsvProfile(t.repos, table("other"))).toBeNull();
    await saveProfile(card.id, "ignored-sig", false);
    expect(await suggestCsvProfile(t.repos, table("other"))).toEqual({
      account_id: card.id,
      mapping: { ...MAPPING, has_header: false },
    });
    await t.repos.ledger.archiveAccount(card.id);
    expect(await suggestCsvProfile(t.repos, table("other"))).toBeNull();
  });
});

describe("fixtures end to end", () => {
  it("plans the OFX fixture with unparsed content surfaced", async () => {
    const r = await parseStatementFile("checking-v1.ofx", fixture("ofx/checking-v1.ofx"));
    if (r.kind !== "ofx") throw new Error("expected ofx");
    const s = r.parsed.statements[0];
    const p = await plan(s);
    expect(p.lines).toHaveLength(5);
    expect(p.unparsed).toHaveLength(2);
    expect(p.statement_key).toBe("ofx:999000222:123456789");
    expect(p.lines.every((l) => l.status === "new")).toBe(true);
    const c = await commitStatementImport(t.repos, p, { lines: {} });
    expect(c).toMatchObject({ created_count: 5, unparsed_count: 2 });
    expect(await suggestAccountForStatement(t.repos, s)).toBe(checking.id);
    void salary;
  });
});

describe("evaluator probes", () => {
  const pair = (amount: number) => [
    { account: checking.id, amount },
    { account: groceries.id, amount: -amount },
  ];
  // kills: `if (diff > window) continue;` -> `window + 1` and -> deleted (report's M3)
  it("P-A window is per line", async () => {
    await addTxn("2024-01-09", null, pair(-500));
    const p = await plan(stmt([ln("a", "2024-01-05", -500), ln("b", "2024-01-20", -900)]));
    expect(p.lines.map((l) => l.status)).toEqual(["new", "new"]);
  });
  // kills: toDate `shiftDate(dates[dates.length - 1], window)` -> `, 0)`
  it("P-B candidate after the line", async () => {
    const after = await addTxn("2024-03-08", null, pair(-600));
    const p3 = await plan(stmt([ln("a", "2024-03-05", -600)]));
    expect(p3.lines[0].match?.transaction_id).toBe(after);
    const p4 = await plan(stmt([ln("a", "2024-03-04", -600)]));
    expect(p4.lines[0].status).toBe("new");
  });
  // kills: tie clause `(diff === bestDiff && best !== null && c.transaction_id < best.transaction_id)` -> false
  it("P-C tie lowest id on the later date", async () => {
    const low = await addTxn("2024-04-06", null, pair(-800));
    await addTxn("2024-04-04", null, pair(-800));
    const p = await plan(stmt([ln("t", "2024-04-05", -800)]));
    expect(p.lines[0].match?.transaction_id).toBe(low);
  });
  // kills: `statement.currency !== null &&` removed (every CSV statement has currency null)
  it("P-D null currency accepted", async () => {
    const p = await plan(stmt([ln("a", "2024-01-05", -100)], { currency: null }));
    expect(p.lines.map((l) => l.status)).toEqual(["new"]);
  });
  // kills: `rec === "created" || rec === "linked"` -> `rec === "created"`
  it("P-E linked line is already_imported on re-plan", async () => {
    await addTxn("2024-01-04", null, pair(-500));
    const statement = stmt([ln("m", "2024-01-05", -500, "Shop")]);
    const r = await commitStatementImport(t.repos, await plan(statement), { lines: {} });
    expect(r).toMatchObject({ created_count: 0, linked_count: 1 });
    const again = await plan(statement);
    expect(again.lines.map((l) => l.status)).toEqual(["already_imported"]);
  });
  // kills: usableCounterpart without `!account.placeholder`
  it("P-F placeholder default is not suggested", async () => {
    await addPayee("Ph", (await root("root_expense")).id);
    const p = await plan(stmt([ln("a", "2024-01-05", -100, "Ph")]));
    expect(p.lines[0].suggestion).toEqual({
      account_id: uncategorized.id,
      source: "uncategorized",
    });
  });
  // kills: `|| ext === "qfx"` removed; `.toLowerCase()` on the extension removed
  it("P-H upper-case qfx with non-OFX body", async () => {
    await expect(parseStatementFile("BAD.QFX", fixture("ofx/not-ofx.txt"))).rejects.toThrow(
      new StatementParseError("BAD.QFX does not contain OFX data."),
    );
  });
  // kills: history checked before default; unusable default not falling through to history
  it("P-I default beats history; unusable default falls to history", async () => {
    const both = await addPayee("Both", groceries.id);
    await addTxn("2023-12-01", both, [
      { account: checking.id, amount: -100 },
      { account: dining.id, amount: 100 },
    ]);
    const gone = await t.repos.ledger.insertAccount({
      name: "Gone2",
      type: "EXPENSE",
      parent_id: (await root("root_expense")).id,
    });
    const stale = await addPayee("StaleHist", gone.id);
    await t.repos.ledger.archiveAccount(gone.id);
    await addTxn("2023-12-02", stale, [
      { account: checking.id, amount: -100 },
      { account: dining.id, amount: 100 },
    ]);
    const p = await plan(
      stmt([ln("a", "2024-01-05", -100, "Both"), ln("b", "2024-01-05", -101, "StaleHist")]),
    );
    expect(p.lines.map((l) => l.suggestion)).toEqual([
      { account_id: groceries.id, source: "payee_default" },
      { account_id: dining.id, source: "payee_history" },
    ]);
  });
});

describe("lines known under a previous key", () => {
  const OLD = "pdf:2031-03-04:700:abcdabcd:0";
  const NEW = "pdf:2031-03-04:-700:abcdabcd:0";
  const now = () => stmt([ln(NEW, "2031-03-04", -700, "Invented", { previous_line_key: OLD })]);

  it("looks up the previous key only when the new one misses", async () => {
    const fresh = await plan(now());
    expect(fresh.lines[0].status).toBe("new");
    expect(fresh.opposite_direction_count).toBeUndefined();

    await commitStatementImport(t.repos, fresh, { lines: {} });
    await commitStatementImport(t.repos, await plan(stmt([ln(OLD, "2031-03-04", 700)])), {
      lines: {},
    });
    const again = await plan(now());
    expect(again.lines[0].status).toBe("already_imported");
    expect(again.opposite_direction_count).toBeUndefined();
  });

  it("counts an earlier import only when its sign differs", async () => {
    await commitStatementImport(t.repos, await plan(stmt([ln(OLD, "2031-03-04", 700)])), {
      lines: {},
    });
    expect(await plan(now())).toMatchObject({
      opposite_direction_count: 1,
      lines: [{ status: "already_imported" }],
    });
    const sameSign = await plan(
      stmt([
        ln("pdf:2031-03-04:700:eeeeeeee:0", "2031-03-04", 700, "Invented", {
          previous_line_key: OLD,
        }),
      ]),
    );
    expect(sameSign.lines[0].status).toBe("already_imported");
    expect(sameSign.opposite_direction_count).toBeUndefined();
  });

  it("does not take another line's record for an earlier import of this one", async () => {
    // A statement read after the fix held only the deposit. A later one also holds an equal
    // withdrawal above it, whose old key is the deposit's key.
    const both = () =>
      stmt([
        ln(NEW, "2031-03-04", -700, "Invented", { previous_line_key: OLD }),
        ln(OLD, "2031-03-04", 700, "Invented", {
          previous_line_key: "pdf:2031-03-04:700:abcdabcd:1",
        }),
      ]);
    await commitStatementImport(
      t.repos,
      await plan(stmt([ln(OLD, "2031-03-04", 700, "Invented")])),
      { lines: {} },
    );
    const p = await plan(both());
    expect(p.lines.map((l) => l.status)).toEqual(["new", "already_imported"]);
    expect(p.opposite_direction_count).toBeUndefined();
    expect((await commitStatementImport(t.repos, p, { lines: {} })).created_count).toBe(1);
    const again = await plan(both());
    expect(again.lines.map((l) => l.status)).toEqual(["already_imported", "already_imported"]);
  });

  it("keeps a line ignored before as ignored", async () => {
    await commitStatementImport(t.repos, await plan(stmt([ln(OLD, "2031-03-04", 700)])), {
      lines: { [OLD]: { action: "ignore" } },
    });
    const again = await plan(now());
    expect(again.lines[0].status).toBe("ignored_before");
    expect(again.opposite_direction_count).toBeUndefined();
  });
});

describe("equal same-day lines (IMP-B25, IMP-B43)", () => {
  const three = () =>
    stmt([
      ln("pdf:2031-03-04:-500:aaaaaaaa:0", "2031-03-04", -500, "Invented Cafe"),
      ln("pdf:2031-03-04:-500:aaaaaaaa:1", "2031-03-04", -500, "Invented Cafe"),
      ln("pdf:2031-03-04:-500:aaaaaaaa:2", "2031-03-04", -500, "Invented Cafe"),
    ]);

  it("three equal lines in a later overlapping statement: the two known ones are already imported, one is new", async () => {
    const earlier = stmt(three().lines.slice(0, 2));
    await commitStatementImport(t.repos, await plan(earlier), { lines: {} });
    const p = await plan(three());
    expect(p.lines.map((l) => l.status)).toEqual(["already_imported", "already_imported", "new"]);
    expect((await commitStatementImport(t.repos, p, { lines: {} })).created_count).toBe(1);
    expect(await count("transactions")).toBe(3);
  });

  it("three equal lines against two matching transactions link two and leave one new", async () => {
    const payee = await addPayee("Invented Cafe");
    for (let i = 0; i < 2; i++) {
      await addTxn("2031-03-04", payee, [
        { account: checking.id, amount: -500 },
        { account: uncategorized.id, amount: 500 },
      ]);
    }
    const p = await plan(three());
    expect(p.lines.map((l) => l.status).sort()).toEqual(["match", "match", "new"]);
    const ids = p.lines.flatMap((l) => (l.status === "match" ? [l.match?.transaction_id] : []));
    expect(new Set(ids).size).toBe(2);
  });

  it("opposite-sign equal lines keep their records when the account kind flips", async () => {
    const asBank = stmt([
      ln("pdf:2031-03-04:700:abcdabcd:0", "2031-03-04", 700, "Invented Co"),
      ln("pdf:2031-03-04:-700:abcdabcd:0", "2031-03-04", -700, "Invented Co"),
    ]);
    await commitStatementImport(t.repos, await plan(asBank), { lines: {} });
    expect(await count("transactions")).toBe(2);
    const asCard = stmt([
      ln("pdf:2031-03-04:-700:abcdabcd:0", "2031-03-04", -700, "Invented Co", {
        previous_line_key: "pdf:2031-03-04:700:abcdabcd:0",
      }),
      ln("pdf:2031-03-04:700:abcdabcd:0", "2031-03-04", 700, "Invented Co", {
        previous_line_key: "pdf:2031-03-04:-700:abcdabcd:0",
      }),
    ]);
    const p = await plan(asCard);
    expect(p.lines.map((l) => l.status)).toEqual(["already_imported", "already_imported"]);
    expect((await commitStatementImport(t.repos, p, { lines: {} })).created_count).toBe(0);
    expect(await count("transactions")).toBe(2);
  });
});

describe("a matched payee that is no longer live", () => {
  it("is not used by a plan made before it was archived", async () => {
    const id = await addPayee("Invented Bakery");
    const p = await plan(stmt([ln("k1", "2031-03-04", -700, "Invented Bakery")]));
    expect(p.lines[0].payee_id).toBe(id);
    await t.repos.payees.archive(id);
    await commitStatementImport(t.repos, p, { lines: {} });
    const [txn] = await t.db.select<{ payee_id: number | null }>(
      "SELECT payee_id FROM transactions",
    );
    expect(txn.payee_id).not.toBeNull();
    expect(txn.payee_id).not.toBe(id);
  });
});

describe("check numbers (linked line, re-import after migration 25)", () => {
  it("stores no number on a transaction a line is linked to", async () => {
    const id = await addTxn("2024-01-04", null, [
      { account: checking.id, amount: -500 },
      { account: groceries.id, amount: 500 },
    ]);
    const r = await commitStatementImport(
      t.repos,
      await plan(stmt([ln("m", "2024-01-05", -500, "Shop", { check_number: "1042", memo: "x" })])),
      { lines: {} },
    );
    expect(r).toMatchObject({ created_count: 0, linked_count: 1 });
    const [row] = await t.db.select<{ memo: string | null; check_number: string | null }>(
      "SELECT memo, check_number FROM transactions WHERE id = ?",
      [id],
    );
    expect(row).toEqual({ memo: null, check_number: null });
  });

  it("finds a line imported as `Check 1042 — Sample` by its key, with no new row", async () => {
    t.close();
    // Raw SQL: the version 24 schema predates the code's column lists.
    t = openTestDb({ upToVersion: 24 });
    const rootOf = (role: string) => `(SELECT id FROM accounts WHERE system_role = '${role}')`;
    await t.db.execute(
      `INSERT INTO accounts (id, name, type, subtype, parent_id) VALUES
       (201, 'Chk', 'ASSET', 'bank', ${rootOf("root_asset")}),
       (203, 'Misc', 'EXPENSE', NULL, ${rootOf("root_expense")})`,
    );
    await t.db.execute(
      "INSERT INTO transactions (id, date, memo, source) VALUES (1, '2024-01-05', 'Check 1042 — Sample', 'manual')",
    );
    await t.db.execute(
      "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (1, 203, 100), (1, 201, -100)",
    );
    await t.db.execute(
      "INSERT INTO statement_imports (id, account_id, format, source_file, content_hash) VALUES (1, 201, 'ofx', 'f.ofx', 'h')",
    );
    await t.db.execute(
      "INSERT INTO statement_import_lines (import_id, account_id, line_key, action, transaction_id) VALUES (1, 201, 'a', 'created', 1)",
    );
    t.applyRemainingMigrations();
    const [migrated] = await t.db.select<{ memo: string | null; check_number: string | null }>(
      "SELECT memo, check_number FROM transactions WHERE id = 1",
    );
    expect(migrated).toEqual({ memo: "Sample", check_number: "1042" });

    const p = await plan(
      stmt([ln("a", "2024-01-05", -100, "P", { check_number: "1042", memo: "Sample" })]),
      201,
    );
    expect(p.lines.map((l) => l.status)).toEqual(["already_imported"]);
    expect(await count("transactions")).toBe(1);
  });
});

describe("check numbers (R4, R5)", () => {
  const stored = () =>
    t.db.select<{ memo: string | null; check_number: string | null }>(
      "SELECT memo, check_number FROM transactions ORDER BY date, id",
    );

  it("keeps the OFX number over the description and fills one that is missing, memo untouched", async () => {
    const p = await plan(
      stmt([
        ln("a", "2024-01-05", -100, "CHECK 1045", { check_number: "2045" }),
        ln("b", "2024-01-06", -200, "CHECK 1045"),
        ln("c", "2024-01-07", -300, "CHECK 1046", { check_number: "  " }),
      ]),
    );
    expect(p.lines.map((l) => l.check_number)).toEqual(["2045", "1045", "1046"]);
    await commitStatementImport(t.repos, p, { lines: {} });
    expect(await stored()).toEqual([
      { memo: null, check_number: "2045" },
      { memo: null, check_number: "1045" },
      { memo: null, check_number: "1046" },
    ]);
  });

  it("reads descriptions of money-out lines only, and not bare digits outside PDF", async () => {
    const p = await plan(
      stmt([ln("a", "2024-01-05", 100, "CHECK 1045"), ln("b", "2024-01-06", -200, "1043*")]),
    );
    expect(p.lines.map((l) => l.check_number)).toEqual([null, null]);
  });

  it("fills a savings account, and nothing on a card", async () => {
    const savings = await t.repos.ledger.insertAccount({
      name: "Sav",
      type: "ASSET",
      subtype: "savings",
      parent_id: (await root("root_asset")).id,
    });
    const lines = [ln("a", "2024-01-05", -100, "CHECK 1045")];
    expect((await plan(stmt(lines), savings.id)).lines[0].check_number).toBe("1045");
    expect((await plan(stmt(lines), card.id)).lines[0].check_number).toBeNull();
  });

  describe("line keys of CSV statements", () => {
    // Keys recorded from the code before the check column existed.
    const CSV =
      "Date,Description,Amount,Check\n" +
      "2024-03-05,Example Store,-45.00,1001\n" +
      "2024-03-05,Example Store,-45.00,\n" +
      "2024-03-06,Example Payroll,1200.00,0\n" +
      "2024-03-07,Example Hardware,-9.99,\n";
    const asMemo: CsvMapping = {
      ...MAPPING,
      memo_column: 3,
    };
    const parsed = (m: CsvMapping) => {
      const statement = applyCsvMapping(parseCsvTable(CSV), m).statements[0];
      return statement;
    };
    const planCsv = (m: CsvMapping) =>
      planStatementImport(t.repos, {
        account_id: checking.id,
        format: "csv",
        source_file: "f.csv",
        content_hash: "h",
        statement: parsed(m),
      });

    it("keeps the literal line keys recorded before the change", () => {
      const keys = [
        "csv:2024-03-05|-4500|Example Store||0",
        "csv:2024-03-05|-4500|Example Store||1",
        "csv:2024-03-06|120000|Example Payroll||0",
        "csv:2024-03-07|-999|Example Hardware||0",
      ];
      expect(parsed(MAPPING).lines.map((l) => l.line_key)).toEqual(keys);
      expect(parsed({ ...MAPPING, check_column: 3 }).lines.map((l) => l.line_key)).toEqual(keys);
    });

    it("recognises records under the literal old keys, with the column mapped or not", async () => {
      await commitStatementImport(
        t.repos,
        await plan(
          stmt([
            ln("csv:2024-03-05|-4500|Example Store||0", "2024-03-05", -4500, "Example Store"),
            ln("csv:2024-03-05|-4500|Example Store||1", "2024-03-05", -4500, "Example Store"),
          ]),
        ),
        { lines: {} },
      );
      for (const m of [MAPPING, { ...MAPPING, check_column: 3 }]) {
        const p = await planCsv(m);
        expect(p.lines.map((l) => l.status).slice(0, 2)).toEqual([
          "already_imported",
          "already_imported",
        ]);
      }
    });

    it.each([
      ["no memo column", null],
      ["a real memo column", 4],
    ])(
      "recognises lines imported while the check column was the memo, with %s",
      async (_name, realMemo) => {
        // The earlier import: the check column was mapped as the memo.
        const before = await planCsv(asMemo);
        await commitStatementImport(t.repos, before, { lines: {} });
        expect(await count("transactions")).toBe(4);
        const csv =
          realMemo === null
            ? CSV
            : CSV.replace(/\n/g, ",note\n").replace("Check,note", "Check,Memo");
        const after = applyCsvMapping(parseCsvTable(csv), {
          ...MAPPING,
          memo_column: realMemo,
          check_column: 3,
        }).statements[0];
        const p = await planStatementImport(t.repos, {
          account_id: checking.id,
          format: "csv",
          source_file: "f.csv",
          content_hash: "h2",
          statement: after,
        });
        expect(p.lines.map((l) => l.status)).toEqual(Array(4).fill("already_imported"));
        expect(p.lines.map((l) => l.check_number)).toEqual(["1001", null, null, null]);
      },
    );

    it("recognises a file where two rows share date, amount and payee and only the first has a number", async () => {
      await commitStatementImport(t.repos, await planCsv(asMemo), { lines: {} });
      const p = await planCsv({ ...MAPPING, check_column: 3 });
      // Rows 1 and 2 share date, amount and payee; row 1 has the number.
      expect(p.lines[0].check_number).toBe("1001");
      expect(p.lines[1].check_number).toBeNull();
      expect(p.lines[0].status).toBe("already_imported");
      expect(p.lines[1].status).toBe("already_imported");
    });

    it("recognises a row whose check cell is 0", async () => {
      await commitStatementImport(t.repos, await planCsv(asMemo), { lines: {} });
      const p = await planCsv({ ...MAPPING, check_column: 3 });
      expect(p.lines[2].payee).toBe("Example Payroll");
      expect(p.lines[2].check_number).toBeNull();
      expect(p.lines[2].status).toBe("already_imported");
    });

    it("imports every line as new when nothing was imported before", async () => {
      const p = await planCsv({ ...MAPPING, check_column: 3 });
      expect(p.lines.map((l) => l.status)).toEqual(Array(4).fill("new"));
      await commitStatementImport(t.repos, p, { lines: {} });
      expect(await stored()).toEqual([
        { memo: null, check_number: "1001" },
        { memo: null, check_number: null },
        { memo: null, check_number: null },
        { memo: null, check_number: null },
      ]);
    });
  });
});

describe("one record answers for one line (check column)", () => {
  type Variant = "unmapped" | "mapped" | "as memo";
  const VARIANTS: Variant[] = ["unmapped", "mapped", "as memo"];
  const mappingFor = (variant: Variant): CsvMapping => ({
    ...MAPPING,
    memo_column: variant === "as memo" ? 3 : null,
    check_column: variant === "mapped" ? 3 : null,
  });
  const csvOf = (rows: string[][]) =>
    "Date,Description,Amount,Check\n" + rows.map((r) => r.join(",")).join("\n") + "\n";
  const planRows = (rows: string[][], mapping: CsvMapping, hash: string) =>
    planStatementImport(t.repos, {
      account_id: checking.id,
      format: "csv",
      source_file: "f.csv",
      content_hash: hash,
      statement: applyCsvMapping(parseCsvTable(csvOf(rows)), mapping).statements[0],
    });
  const row = (payee: string, check: string) => ["2024-03-05", payee, "-45.00", check];

  it.each(VARIANTS)(
    "offers the third equal row as new after two were imported (first import: %s)",
    async (variant) => {
      const first = [row("Example Store", "1042"), row("Example Store", "")];
      await commitStatementImport(t.repos, await planRows(first, mappingFor(variant), "h1"), {
        lines: {},
      });
      const longer = [...first, row("Example Store", "")];
      const p = await planRows(longer, { ...MAPPING, check_column: 3 }, "h2");
      expect(p.lines.map((l) => l.status === "already_imported")).toEqual([true, true, false]);
      expect(p.lines.map((l) => l.check_number)).toEqual(["1042", null, null]);
    },
  );

  it("skips no new line and offers no old line again over 120 seeded file pairs", async () => {
    let seed = 20241101;
    const random = (n: number): number => {
      // mulberry32
      seed = (seed + 0x6d2b79f5) | 0;
      let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
      return Math.floor((((x ^ (x >>> 14)) >>> 0) / 4294967296) * n);
    };
    const checks = ["", "1042", "0", "-", "7", ""];
    const dates = ["2024-03-05", "2024-03-06"];
    let skipped = 0;
    let duplicated = 0;
    let pairs = 0;
    for (const variant of VARIANTS) {
      for (let i = 0; i < 40; i += 1) {
        const payee = `Example Store ${variant.replace(" ", "-")} ${i}`;
        const rows = (n: number) =>
          Array.from({ length: n }, () => [
            dates[random(2)],
            payee,
            "-45.00",
            checks[random(checks.length)],
          ]);
        const first = rows(1 + random(4));
        const extra = rows(1 + random(3));
        await commitStatementImport(
          t.repos,
          await planRows(first, mappingFor(variant), `a${variant}${i}`),
          { lines: {} },
        );
        const p = await planRows([...first, ...extra], { ...MAPPING, check_column: 3 }, `b${i}`);
        // Which lines are old depends on the order the new keys fall: count, not position.
        const already = p.lines.filter((l) => l.status === "already_imported").length;
        skipped += Math.max(0, already - first.length);
        duplicated += Math.max(0, first.length - already);
        pairs += 1;
      }
    }
    expect(pairs).toBe(120);
    expect({ skipped, duplicated }).toEqual({ skipped: 0, duplicated: 0 });
  }, 60_000);
});
