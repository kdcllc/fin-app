import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ReconciliationError,
  finish,
  getInProgress,
  getStatementPrefill,
  listHistory,
  postTransaction,
  startOrResume,
  setCleared,
  type LedgerAccount,
} from "../../src/core";
import type { StatementCommitInput } from "../../src/core/repositories/statements";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let checking: LedgerAccount;
let card: LedgerAccount;
let groceries: LedgerAccount;

async function root(role: "root_asset" | "root_liability" | "root_expense") {
  const account = await t.repos.ledger.getSystemAccount(role);
  if (account === null) throw new Error(`missing ${role}`);
  return account;
}

beforeEach(async () => {
  t = openTestDb();
  const ledger = t.repos.ledger;
  checking = await ledger.insertAccount({
    name: "Checking X",
    type: "ASSET",
    subtype: "bank",
    parent_id: (await root("root_asset")).id,
  });
  card = await ledger.insertAccount({
    name: "Card X",
    type: "LIABILITY",
    subtype: "credit_card",
    parent_id: (await root("root_liability")).id,
  });
  groceries = await ledger.insertAccount({
    name: "Groceries X",
    type: "EXPENSE",
    parent_id: (await root("root_expense")).id,
  });
});

afterEach(() => t.close());

async function states(accountId: number): Promise<string[]> {
  const rows = await t.db.select<{ s: string }>(
    "SELECT reconcile_state AS s FROM splits WHERE account_id = ? ORDER BY id",
    [accountId],
  );
  return rows.map((r) => r.s);
}

function importInput(
  accountId: number,
  cents: number | null,
  date: string | null,
  file: string,
  hash: string,
): StatementCommitInput {
  return {
    account_id: accountId,
    format: "ofx",
    source_file: file,
    content_hash: hash,
    period_start: null,
    period_end: null,
    ledger_balance: cents === null || date === null ? null : { amount_cents: cents, date },
    statement_key: null,
    csv_profile: null,
    payees_to_create: [],
    created: [],
    linked: [],
    ignored: [],
    skipped_count: 0,
    unparsed_count: 0,
  };
}

describe("finish allowEmpty", () => {
  it("default refuses a zero-qualifying period", async () => {
    await startOrResume(t.repos.ledger, checking.id, "2021-01-31", 0);
    await expect(finish(t.repos.ledger, checking.id)).rejects.toThrow(
      "Nothing to reconcile: no cleared transactions on or before 2021-01-31.",
    );
    expect(await getInProgress(t.repos.ledger, checking.id)).not.toBeNull();
  });

  it("allowEmpty records a 0/0 finished row without touching splits", async () => {
    const posted = await postTransaction(t.repos.ledger, {
      date: "2021-03-01",
      splits: [
        { account_id: groceries.id, amount_cents: 500 },
        { account_id: checking.id, amount_cents: -500 },
      ],
    });
    expect(posted).toBeTruthy();
    await startOrResume(t.repos.ledger, checking.id, "2021-01-31", 0);
    const before = await states(checking.id);
    const row = await finish(t.repos.ledger, checking.id, { allowEmpty: true });
    expect(row.status).toBe("finished");
    expect(row.split_count).toBe(0);
    expect(row.transaction_count).toBe(0);
    expect(await states(checking.id)).toEqual(before);
    expect(await getInProgress(t.repos.ledger, checking.id)).toBeNull();
    expect((await listHistory(t.repos.ledger, checking.id)).length).toBe(1);
  });

  it("allowEmpty still refuses a non-zero difference", async () => {
    await startOrResume(t.repos.ledger, checking.id, "2021-01-31", 100);
    await expect(finish(t.repos.ledger, checking.id, { allowEmpty: true })).rejects.toThrow(
      "Cannot finish: difference is 100 cents, expected 0.",
    );
    expect(await getInProgress(t.repos.ledger, checking.id)).not.toBeNull();
  });

  it("allowEmpty has no effect when transactions qualify", async () => {
    const txn = await postTransaction(t.repos.ledger, {
      date: "2021-01-10",
      splits: [
        { account_id: checking.id, amount_cents: 700 },
        { account_id: groceries.id, amount_cents: -700 },
      ],
    });
    await startOrResume(t.repos.ledger, checking.id, "2021-01-31", 700);
    await setCleared(t.repos.ledger, checking.id, txn.id, true);
    const row = await finish(t.repos.ledger, checking.id, { allowEmpty: true });
    expect(row.transaction_count).toBe(1);
    expect(row.split_count).toBe(1);
    expect(await states(checking.id)).toEqual(["y"]);
  });
});

describe("getStatementPrefill", () => {
  it("is null without an import", async () => {
    expect(await getStatementPrefill(t.repos, checking.id)).toBeNull();
  });

  it("is null when the latest import has no balance", async () => {
    await t.repos.statements.commitImport(importInput(checking.id, null, null, "a.ofx", "h1"));
    expect(await getStatementPrefill(t.repos, checking.id)).toBeNull();
  });

  it("returns an asset balance as-is", async () => {
    await t.repos.statements.commitImport(
      importInput(checking.id, 54321, "2021-02-28", "chk.ofx", "h2"),
    );
    expect(await getStatementPrefill(t.repos, checking.id)).toEqual({
      statement_date: "2021-02-28",
      ending_balance_cents: 54321,
      source_file: "chk.ofx",
    });
  });

  it("negates a liability balance to natural sign", async () => {
    await t.repos.statements.commitImport(
      importInput(card.id, -12345, "2021-02-28", "card.ofx", "h3"),
    );
    expect(await getStatementPrefill(t.repos, card.id)).toEqual({
      statement_date: "2021-02-28",
      ending_balance_cents: 12345,
      source_file: "card.ofx",
    });
  });

  it("is null once a finished reconciliation covers the balance date (boundary equal)", async () => {
    await t.repos.statements.commitImport(
      importInput(checking.id, 0, "2021-02-28", "chk.ofx", "h4"),
    );
    await startOrResume(t.repos.ledger, checking.id, "2021-02-28", 0);
    // precondition: the prefill exists before the reconciliation is finished
    expect(await getStatementPrefill(t.repos, checking.id)).not.toBeNull();
    await finish(t.repos.ledger, checking.id, { allowEmpty: true });
    expect(await getStatementPrefill(t.repos, checking.id)).toBeNull();
  });

  it("is kept when the finished reconciliation is older than the balance date", async () => {
    await t.repos.statements.commitImport(
      importInput(checking.id, 0, "2021-02-28", "chk.ofx", "h5"),
    );
    await startOrResume(t.repos.ledger, checking.id, "2021-02-27", 0);
    await finish(t.repos.ledger, checking.id, { allowEmpty: true });
    expect(await getStatementPrefill(t.repos, checking.id)).not.toBeNull();
  });

  it("ignores an undone import", async () => {
    const result = await t.repos.statements.commitImport(
      importInput(checking.id, 100, "2021-02-28", "chk.ofx", "h6"),
    );
    expect(await getStatementPrefill(t.repos, checking.id)).not.toBeNull();
    await t.repos.statements.undoImport(result.import_id);
    expect(await getStatementPrefill(t.repos, checking.id)).toBeNull();
  });

  it("rejects an unknown account", async () => {
    await expect(getStatementPrefill(t.repos, 999999)).rejects.toBeInstanceOf(ReconciliationError);
  });
});
