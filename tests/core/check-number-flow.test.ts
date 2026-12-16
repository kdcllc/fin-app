/**
 * Check-number flow on the real schema: a version 24 book is migrated, a statement with a check
 * is imported, the check is edited in the register, found by number and the statement is
 * imported again without duplicates. Every name and amount is invented.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  commitStatementImport,
  getRegister,
  getTransaction,
  planStatementImport,
  updateTransaction,
  type AccountStatement,
  type StatementLine,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
afterEach(() => t.close());

const root = (role: string) => `(SELECT id FROM accounts WHERE system_role = '${role}')`;
const BANK = 101;
const SUPPLIES = 103;

function line(key: string, date: string, cents: number, extra: Partial<StatementLine>) {
  return {
    line_key: key,
    date,
    amount_cents: cents,
    payee: null,
    memo: null,
    check_number: null,
    raw: key,
    ...extra,
  } as StatementLine;
}

function statement(lines: StatementLine[]): AccountStatement {
  return {
    key: null,
    currency: "USD",
    period_start: null,
    period_end: null,
    ledger_balance: null,
    lines,
    unparsed: [],
  };
}

async function importOnce(stmt: AccountStatement) {
  const plan = await planStatementImport(t.repos, {
    account_id: BANK,
    format: "ofx",
    source_file: "invented.ofx",
    content_hash: "hash-1",
    statement: stmt,
  });
  return { plan, result: await commitStatementImport(t.repos, plan, { lines: {} }) };
}

async function search(text: string): Promise<number[]> {
  const { rows } = await t.repos.agentQueries.listSplits({ textQuery: text }, 50, 0);
  return [...new Set(rows.map((r) => r.transactionId))].sort((a, b) => a - b);
}

async function count(): Promise<number> {
  return (await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM transactions"))[0].n;
}

async function seedVersion24(): Promise<void> {
  t = openTestDb({ upToVersion: 24 });
  await t.db.execute(
    `INSERT INTO accounts (id, name, type, subtype, parent_id) VALUES
       (${BANK}, 'Operating', 'ASSET', 'bank', ${root("root_asset")}),
       (${SUPPLIES}, 'Supplies', 'EXPENSE', NULL, ${root("root_expense")})`,
  );
  await t.db.execute(
    "INSERT INTO statement_imports (id, account_id, format, source_file, content_hash) VALUES (1, ?, 'csv', 'old.csv', 'old-hash')",
    [BANK],
  );
  // A statement line from before the upgrade, with the number still in the memo.
  await t.db.execute(
    "INSERT INTO transactions (id, date, memo, source) VALUES (1, '2026-01-05', 'Check 1001 — Paper', 'manual')",
  );
  await t.db.execute(
    "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (1, ?, -2500), (1, ?, 2500)",
    [BANK, SUPPLIES],
  );
  await t.db.execute(
    "INSERT INTO statement_import_lines (import_id, account_id, line_key, action, transaction_id) VALUES (1, ?, 'old-1', 'created', 1)",
    [BANK],
  );
}

describe("check number flow (R1)", () => {
  it("migrates, imports, edits, searches by number and re-imports without duplicates", async () => {
    await seedVersion24();
    t.applyRemainingMigrations();

    // Migration moved the number out of the memo.
    const migrated = await getTransaction(t.repos.ledger, 1);
    expect(migrated).toMatchObject({ check_number: "1001", memo: "Paper" });

    // Import a statement with a check line and a plain line.
    const stmt = statement([
      line("n-1", "2026-02-03", -4800, { check_number: "2002", memo: "Toner", payee: "Copy Shop" }),
      line("n-2", "2026-02-04", -900, { memo: "Stamps", payee: "Post Office" }),
    ]);
    const first = await importOnce(stmt);
    expect(first.result).toMatchObject({ created_count: 2, skipped_count: 0 });
    expect(await count()).toBe(3);

    const rows = await getRegister(t.repos.ledger, BANK);
    const imported = rows.find((r) => r.amount_cents === -4800);
    expect(imported).toMatchObject({ check_number: "2002", memo: "Toner" });
    expect(rows.find((r) => r.amount_cents === -900)?.check_number).toBeNull();

    // Search by number finds migrated and imported checks, not others.
    expect(await search("1001")).toEqual([1]);
    expect(await search("2002")).toEqual([imported?.transaction_id]);
    expect(await search("9999")).toEqual([]);

    // Edit the number in the register; the old number stops matching, the new one matches.
    const id = imported?.transaction_id as number;
    const stored = await getTransaction(t.repos.ledger, id);
    expect(stored).not.toBeNull();
    await updateTransaction(t.repos.ledger, id, {
      date: stored!.date,
      payee_id: stored!.payee_id,
      memo: stored!.memo,
      check_number: "2003",
      splits: stored!.splits.map((s) => ({
        account_id: s.account_id,
        amount_cents: s.amount_cents,
        memo: s.memo,
        reconcile_state: s.reconcile_state,
      })),
    });
    expect((await getTransaction(t.repos.ledger, id))?.check_number).toBe("2003");
    expect(await search("2002")).toEqual([]);
    expect(await search("2003")).toEqual([id]);

    // Re-import the same statement: every line is known, nothing is added, the edit stays.
    const second = await importOnce(stmt);
    expect(second.plan.lines.map((l) => l.status)).toEqual([
      "already_imported",
      "already_imported",
    ]);
    expect(second.result).toMatchObject({ created_count: 0, linked_count: 0, skipped_count: 2 });
    expect(await count()).toBe(3);
    expect((await getTransaction(t.repos.ledger, id))?.check_number).toBe("2003");
  });

  it("keeps a number too long for the column in the memo, so nothing is dropped", async () => {
    await seedVersion24();
    t.applyRemainingMigrations();
    const long = "7".repeat(25);
    const { result } = await importOnce(
      statement([line("long-1", "2026-03-01", -100, { check_number: long, memo: "Odd" })]),
    );
    expect(result.created_count).toBe(1);
    const row = (await getRegister(t.repos.ledger, BANK)).find((r) => r.amount_cents === -100);
    expect(row?.check_number).toBeNull();
    expect(row?.memo).toBe(`Check ${long} — Odd`);
    expect(await search(long)).toEqual([row?.transaction_id]);
  });
});
