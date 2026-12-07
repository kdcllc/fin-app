/**
 * End-to-end statement import against a real temp book (better-sqlite3 + production migrations):
 * fixture bytes -> parse -> plan -> commit -> re-import -> reconcile prefill/finish -> undo -> re-import.
 * Every expected value is a literal read off the fixtures in tests/fixtures/statements/e2e/.
 * The tests run in order and share one book on purpose (each step builds on the previous one).
 */
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  StatementImportError,
  applyCsvMapping,
  commitStatementImport,
  finish,
  getBalances,
  getStatementPrefill,
  naturalBalance,
  parseStatementFile,
  planStatementImport,
  setCleared,
  startOrResume,
  suggestAccountForStatement,
  suggestCsvProfile,
  undoStatementImport,
  unreconcile,
  type CsvMapping,
  type LedgerAccount,
  type StatementImportPlan,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

const DIR = "tests/fixtures/statements/e2e";
const bytes = (name: string) => new Uint8Array(readFileSync(`${DIR}/${name}`));
const utf8 = (text: string) => new TextEncoder().encode(text);

const CARD_MAPPING: CsvMapping = {
  delimiter: ",",
  has_header: true,
  date_column: 0,
  date_format: "YYYY-MM-DD",
  description_column: 1,
  memo_column: null,
  amount: { kind: "debit_credit", debit_column: 2, credit_column: 3 },
  invert_sign: false,
};

let t: TestDb;
let checking: LedgerAccount;
let card: LedgerAccount;
let groceries: LedgerAccount;
let utilities: LedgerAccount;
let uncategorized: LedgerAccount;
let handPaymentId: number; // 2024-01-14 -120.00, within 2 days of Jan line J003
let handSameAmountId: number; // 2024-01-25 -30.00, 5 days from Jan line J004
let janImportId = 0;

async function sys(role: "root_asset" | "root_liability" | "root_expense") {
  const a = await t.repos.ledger.getSystemAccount(role);
  if (a === null) throw new Error(role);
  return a;
}

async function addTxn(date: string, from: LedgerAccount, to: LedgerAccount, cents: number) {
  const r = await t.db.execute("INSERT INTO transactions (date) VALUES (?)", [date]);
  for (const [account, amount] of [
    [from, cents],
    [to, -cents],
  ] as const) {
    await t.db.execute(
      "INSERT INTO splits (transaction_id, account_id, amount_cents, reconcile_state) VALUES (?, ?, ?, 'n')",
      [r.lastInsertId, account.id, amount],
    );
  }
  return r.lastInsertId;
}

/** The checking account's splits dated on or before `through`, as [date, cents, state]. */
async function checkingLedger(through: string): Promise<[string, number, string][]> {
  const rows = await t.db.select<{ date: string; amount_cents: number; reconcile_state: string }>(
    `SELECT t.date AS date, s.amount_cents AS amount_cents, s.reconcile_state AS reconcile_state
       FROM splits s JOIN transactions t ON t.id = s.transaction_id
      WHERE s.account_id = ? AND t.date <= ? ORDER BY t.date, s.id`,
    [checking.id, through],
  );
  return rows.map((r) => [r.date, r.amount_cents, r.reconcile_state]);
}

async function rawSum(accountId: number): Promise<number> {
  const r = await t.db.select<{ n: number | null }>(
    "SELECT SUM(amount_cents) AS n FROM splits WHERE account_id = ?",
    [accountId],
  );
  return r[0].n ?? 0;
}

async function stateOf(txnId: number, accountId: number): Promise<string> {
  const r = await t.db.select<{ s: string }>(
    "SELECT reconcile_state AS s FROM splits WHERE transaction_id = ? AND account_id = ?",
    [txnId, accountId],
  );
  return r[0].s;
}

async function planOfx(name: string) {
  const parsed = await parseStatementFile(name, bytes(name));
  if (parsed.kind !== "ofx") throw new Error("expected ofx");
  const statement = parsed.parsed.statements[0];
  const accountId = (await suggestAccountForStatement(t.repos, statement)) ?? checking.id;
  const plan = await planStatementImport(t.repos, {
    account_id: accountId,
    format: "ofx",
    source_file: name,
    content_hash: parsed.content_hash,
    statement,
  });
  return { plan, statement };
}

async function planCard(name: string, data: Uint8Array) {
  const parsed = await parseStatementFile(name, data);
  if (parsed.kind !== "csv") throw new Error("expected csv");
  const file = applyCsvMapping(parsed.table, CARD_MAPPING);
  return {
    table: parsed.table,
    plan: await planStatementImport(t.repos, {
      account_id: card.id,
      format: "csv",
      source_file: name,
      content_hash: parsed.content_hash,
      statement: file.statements[0],
      csv_profile: { header_signature: parsed.table.header_signature, mapping: CARD_MAPPING },
    }),
  };
}

const statuses = (plan: StatementImportPlan) =>
  plan.lines.map((l) => [l.line_key.slice(-4), l.status] as const);

const JAN_LEDGER: [string, number, string][] = [
  ["2024-01-05", -4567, "c"],
  ["2024-01-10", 250000, "c"],
  ["2024-01-14", -12000, "c"], // hand-entered payment, linked
  ["2024-01-20", -3000, "c"], // new line created beside the hand-entered same amount
  ["2024-01-25", -3000, "n"], // hand-entered same amount, 5 days away: untouched
  ["2024-01-28", -6000, "c"],
];

beforeAll(async () => {
  t = openTestDb();
  const l = t.repos.ledger;
  checking = await l.insertAccount({
    name: "Checking",
    type: "ASSET",
    subtype: "bank",
    parent_id: (await sys("root_asset")).id,
  });
  card = await l.insertAccount({
    name: "Visa",
    type: "LIABILITY",
    subtype: "credit_card",
    parent_id: (await sys("root_liability")).id,
  });
  groceries = await l.insertAccount({
    name: "Groceries",
    type: "EXPENSE",
    parent_id: (await sys("root_expense")).id,
  });
  utilities = await l.insertAccount({
    name: "Utilities",
    type: "EXPENSE",
    parent_id: (await sys("root_expense")).id,
  });
  const u = await l.getSystemAccount("uncategorized");
  if (u === null) throw new Error("uncategorized");
  uncategorized = u;
  await t.db.execute("INSERT INTO payees (name, default_category_id) VALUES (?, ?)", [
    "Corner Grocer",
    groceries.id,
  ]);
  handPaymentId = await addTxn("2024-01-14", checking, utilities, -12000);
  handSameAmountId = await addTxn("2024-01-25", checking, utilities, -3000);
});

afterAll(() => t.close());

describe("statement import end to end", () => {
  it("(a) January OFX with default decisions", async () => {
    const { plan, statement } = await planOfx("checking-jan.ofx");
    expect(statement.ledger_balance).toEqual({ amount_cents: 224433, date: "2024-01-31" });
    expect(statuses(plan)).toEqual([
      ["J001", "new"],
      ["J002", "new"],
      ["J003", "match"],
      ["J004", "new"],
      ["J005", "new"],
    ]);
    expect(plan.lines[2].match?.transaction_id).toBe(handPaymentId);
    expect(plan.lines[3].match).toBeNull();

    const result = await commitStatementImport(t.repos, plan, { lines: {} });
    janImportId = result.import_id;
    expect(result).toMatchObject({
      created_count: 4,
      linked_count: 1,
      ignored_count: 0,
      skipped_count: 0,
      unparsed_count: 0,
    });

    expect(await checkingLedger("2024-01-31")).toEqual(JAN_LEDGER);
    expect(await rawSum(checking.id)).toBe(221433);
    expect(await stateOf(handPaymentId, checking.id)).toBe("c");
    expect(await stateOf(handSameAmountId, checking.id)).toBe("n");

    // counterpart splits of the created transactions are never cleared
    const cp = await t.db.select<{ account_id: number; amount_cents: number; s: string }>(
      `SELECT s.account_id AS account_id, s.amount_cents AS amount_cents, s.reconcile_state AS s
         FROM splits s JOIN transactions t ON t.id = s.transaction_id
        WHERE s.account_id IN (?, ?) AND t.date <= '2024-01-31' ORDER BY t.date, s.id`,
      [groceries.id, uncategorized.id],
    );
    expect(cp).toEqual([
      { account_id: groceries.id, amount_cents: 4567, s: "n" }, // payee default category
      { account_id: uncategorized.id, amount_cents: -250000, s: "n" },
      { account_id: uncategorized.id, amount_cents: 3000, s: "n" },
      { account_id: uncategorized.id, amount_cents: 6000, s: "n" },
    ]);
  });

  it("(b) February OFX: overlap is already imported and the account is preselected", async () => {
    const parsed = await parseStatementFile("checking-feb.ofx", bytes("checking-feb.ofx"));
    if (parsed.kind !== "ofx") throw new Error("ofx");
    expect(await suggestAccountForStatement(t.repos, parsed.parsed.statements[0])).toBe(
      checking.id,
    );
    const { plan } = await planOfx("checking-feb.ofx");
    expect(plan.account_id).toBe(checking.id);
    expect(statuses(plan)).toEqual([
      ["J003", "already_imported"],
      ["J004", "already_imported"],
      ["J005", "already_imported"],
      ["F001", "new"],
      ["F002", "new"],
      ["F003", "new"],
    ]);
    const f003 = plan.lines[5].line_key;
    const result = await commitStatementImport(t.repos, plan, {
      lines: { [f003]: { action: "ignore" } },
    });
    expect(result).toMatchObject({ created_count: 2, ignored_count: 1, skipped_count: 3 });
    expect(await checkingLedger("2024-02-29")).toEqual([
      ...JAN_LEDGER,
      ["2024-02-03", -20000, "c"],
      ["2024-02-14", -1500, "c"],
    ]);
  });

  it("(c) the skipped February line is ignored_before on a re-plan", async () => {
    const { plan } = await planOfx("checking-feb.ofx");
    expect(statuses(plan)).toEqual([
      ["J003", "already_imported"],
      ["J004", "already_imported"],
      ["J005", "already_imported"],
      ["F001", "already_imported"],
      ["F002", "already_imported"],
      ["F003", "ignored_before"],
    ]);
  });

  it("(d) card CSV saves a profile that suggestCsvProfile reuses; liability balance is literal", async () => {
    const { table, plan } = await planCard("card-jan.csv", bytes("card-jan.csv"));
    expect(table.header_signature).toBe("date|description|debit|credit");
    expect(plan.lines.map((l) => l.amount_cents)).toEqual([-3500, 5000, -6425]);
    const result = await commitStatementImport(t.repos, plan, { lines: {} });
    expect(result).toMatchObject({ created_count: 3, linked_count: 0 });
    expect(await rawSum(card.id)).toBe(-4925);
    expect(naturalBalance("LIABILITY", await rawSum(card.id))).toBe(4925);

    const febCsv = utf8("Date,Description,Debit,Credit\n2024-02-02,Online Books,12.00,\n");
    const next = await parseStatementFile("card-feb.csv", febCsv);
    if (next.kind !== "csv") throw new Error("csv");
    expect(await suggestCsvProfile(t.repos, next.table)).toEqual({
      account_id: card.id,
      mapping: CARD_MAPPING,
    });
    const second = await planCard("card-feb.csv", febCsv);
    await commitStatementImport(t.repos, second.plan, { lines: {} });
    expect(await rawSum(card.id)).toBe(-6125);
    expect(naturalBalance("LIABILITY", await rawSum(card.id))).toBe(6125);
  });

  it("(e) prefill returns February's natural balance and reconcile finishes at difference 0", async () => {
    expect(await getStatementPrefill(t.repos, checking.id)).toEqual({
      statement_date: "2024-02-29",
      ending_balance_cents: 200433,
      source_file: "checking-feb.ofx",
    });
    // The CSV card statement carries no balance.
    expect(await getStatementPrefill(t.repos, card.id)).toBeNull();

    // The skipped February line was entered by hand and is ticked in the session.
    const handFeb = await addTxn("2024-02-20", checking, utilities, -2500);
    await setCleared(t.repos.ledger, checking.id, handFeb, true);
    await startOrResume(t.repos.ledger, checking.id, "2024-02-29", 200433);
    expect(await getBalances(t.repos.ledger, checking.id, 200433)).toEqual({
      startingCents: 0,
      clearedCents: 200433,
      differenceCents: 0,
    });
    const done = await finish(t.repos.ledger, checking.id);
    expect(done).toMatchObject({
      statement_date: "2024-02-29",
      ending_balance_cents: 200433,
      transaction_count: 8,
      split_count: 8,
    });
    expect(await stateOf(handPaymentId, checking.id)).toBe("y");
    expect(await stateOf(handSameAmountId, checking.id)).toBe("n");
    expect(await getStatementPrefill(t.repos, checking.id)).toBeNull();
  });

  it("(f) undo of January is refused while reconciled and succeeds after unreconcile", async () => {
    await expect(undoStatementImport(t.repos, janImportId)).rejects.toBeInstanceOf(
      StatementImportError,
    );
    expect((await checkingLedger("2024-01-31"))[2]).toEqual(["2024-01-14", -12000, "y"]);

    const janTxns = await t.db.select<{ id: number }>(
      `SELECT t.id AS id FROM transactions t JOIN splits s ON s.transaction_id = t.id
        WHERE s.account_id = ? AND t.date <= '2024-01-31' AND s.reconcile_state = 'y' ORDER BY t.date`,
      [checking.id],
    );
    expect(janTxns).toHaveLength(5);
    for (const { id } of janTxns) {
      expect(await unreconcile(t.repos.ledger, checking.id, id)).toBe(1);
    }

    expect(await undoStatementImport(t.repos, janImportId)).toEqual({
      deleted_transactions: 4,
      restored_links: 1,
    });
    expect(await stateOf(handPaymentId, checking.id)).toBe("n");
    expect(await checkingLedger("2024-01-31")).toEqual([
      ["2024-01-14", -12000, "n"],
      ["2024-01-25", -3000, "n"],
    ]);
  });

  it("(g) re-importing January recreates the same transactions", async () => {
    const { plan } = await planOfx("checking-jan.ofx");
    expect(statuses(plan)).toEqual([
      ["J001", "new"],
      ["J002", "new"],
      ["J003", "match"],
      ["J004", "new"],
      ["J005", "new"],
    ]);
    const result = await commitStatementImport(t.repos, plan, { lines: {} });
    expect(result).toMatchObject({ created_count: 4, linked_count: 1 });
    expect(await checkingLedger("2024-01-31")).toEqual(JAN_LEDGER);
    expect(await stateOf(handPaymentId, checking.id)).toBe("c");
    expect(await stateOf(handSameAmountId, checking.id)).toBe("n");
  });
});
