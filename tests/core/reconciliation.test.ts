import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  EntityInUseError,
  ReconciledTransactionError,
  ReconciliationError,
  finish,
  getBalances,
  getInProgress,
  getReconcileSummaries,
  isReconcilable,
  listCandidates,
  listHistory,
  postTransaction,
  setCleared,
  startOrResume,
  unreconcile,
  updateTransaction,
  type LedgerAccount,
  type LedgerRepo,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let ledger: LedgerRepo;
let checking: LedgerAccount;
let card: LedgerAccount;
let groceries: LedgerAccount;

async function root(role: "root_asset" | "root_liability" | "root_expense") {
  const account = await ledger.getSystemAccount(role);
  if (account === null) throw new Error(`missing ${role}`);
  return account;
}

beforeEach(async () => {
  t = openTestDb();
  ledger = t.repos.ledger;
  checking = await ledger.insertAccount({
    name: "Checking R",
    type: "ASSET",
    subtype: "bank",
    parent_id: (await root("root_asset")).id,
  });
  card = await ledger.insertAccount({
    name: "Card R",
    type: "LIABILITY",
    subtype: "credit_card",
    parent_id: (await root("root_liability")).id,
  });
  groceries = await ledger.insertAccount({
    name: "Groceries R",
    type: "EXPENSE",
    parent_id: (await root("root_expense")).id,
  });
});

afterEach(() => t.close());

/** Money leaves `account` (raw -cents) into groceries. */
function spend(account: LedgerAccount, date: string, cents: number) {
  return postTransaction(ledger, {
    date,
    splits: [
      { account_id: groceries.id, amount_cents: cents },
      { account_id: account.id, amount_cents: -cents },
    ],
  });
}

/** Money enters `account` (raw +cents) from groceries (refund-style). */
function deposit(account: LedgerAccount, date: string, cents: number) {
  return postTransaction(ledger, {
    date,
    splits: [
      { account_id: account.id, amount_cents: cents },
      { account_id: groceries.id, amount_cents: -cents },
    ],
  });
}

async function states(accountId: number): Promise<string[]> {
  const rows = await t.db.select<{ s: string }>(
    "SELECT reconcile_state AS s FROM splits WHERE account_id = ? ORDER BY id",
    [accountId],
  );
  return rows.map((r) => r.s);
}

describe("isReconcilable", () => {
  it("is true only for ASSET and LIABILITY", () => {
    expect(isReconcilable("ASSET")).toBe(true);
    expect(isReconcilable("LIABILITY")).toBe(true);
    expect(isReconcilable("EXPENSE")).toBe(false);
    expect(isReconcilable("INCOME")).toBe(false);
    expect(isReconcilable("EQUITY")).toBe(false);
  });
});

describe("startOrResume", () => {
  it("creates an in-progress row and resumes the same row with updated values", async () => {
    const first = await startOrResume(ledger, checking.id, "2025-03-31", 1000);
    expect(first).toMatchObject({
      account_id: checking.id,
      statement_date: "2025-03-31",
      ending_balance_cents: 1000,
      status: "in_progress",
      split_count: 0,
      finished_at: null,
    });
    const again = await startOrResume(ledger, checking.id, "2025-04-30", 2500);
    expect(again.id).toBe(first.id);
    expect(again).toMatchObject({ statement_date: "2025-04-30", ending_balance_cents: 2500 });
    expect(await getInProgress(ledger, checking.id)).toEqual(again);
    const [count] = await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM reconciliations");
    expect(count.n).toBe(1);
  });

  it("returns null from getInProgress when none", async () => {
    expect(await getInProgress(ledger, checking.id)).toBeNull();
  });

  it("throws for a non-reconcilable account", async () => {
    await expect(startOrResume(ledger, groceries.id, "2025-03-31", 0)).rejects.toThrow(
      ReconciliationError,
    );
  });

  it("throws for a placeholder account", async () => {
    const root1 = await root("root_asset");
    await expect(startOrResume(ledger, root1.id, "2025-03-31", 0)).rejects.toThrow(
      ReconciliationError,
    );
  });
});

describe("candidates and ticking", () => {
  it("filters later-dated rows unless includeLater", async () => {
    await spend(checking, "2025-03-10", 500);
    await spend(checking, "2025-04-10", 700);
    const base = { statementDate: "2025-03-31" };
    const onTime = await listCandidates(ledger, checking.id, base);
    expect(onTime.map((c) => [c.date, c.amount_cents, c.reconcile_state])).toEqual([
      ["2025-03-10", -500, "n"],
    ]);
    const all = await listCandidates(ledger, checking.id, { ...base, includeLater: true });
    expect(all.map((c) => c.date)).toEqual(["2025-03-10", "2025-04-10"]);
  });

  it("persists tick and untick", async () => {
    const tx = await spend(checking, "2025-03-10", 500);
    await setCleared(ledger, checking.id, tx.id, true);
    expect(await states(checking.id)).toEqual(["c"]);
    // The other account's split is untouched.
    expect(await states(groceries.id)).toEqual(["n"]);
    const [c] = await listCandidates(ledger, checking.id, { statementDate: "2025-03-31" });
    expect(c.reconcile_state).toBe("c");
    await setCleared(ledger, checking.id, tx.id, false);
    expect(await states(checking.id)).toEqual(["n"]);
  });

  it("throws when setCleared touches a y split", async () => {
    const tx = await spend(checking, "2025-03-10", 500);
    await setCleared(ledger, checking.id, tx.id, true);
    await startOrResume(ledger, checking.id, "2025-03-31", -500);
    await finish(ledger, checking.id);
    await expect(setCleared(ledger, checking.id, tx.id, false)).rejects.toThrow(
      ReconciliationError,
    );
  });
});

describe("getBalances", () => {
  it("uses natural sign for an ASSET", async () => {
    const a = await deposit(checking, "2025-03-01", 10000);
    const b = await spend(checking, "2025-03-05", 2500);
    await startOrResume(ledger, checking.id, "2025-03-31", 7500);
    await setCleared(ledger, checking.id, a.id, true);
    expect(await getBalances(ledger, checking.id, 7500)).toEqual({
      startingCents: 0,
      clearedCents: 10000,
      differenceCents: -2500,
    });
    await setCleared(ledger, checking.id, b.id, true);
    expect((await getBalances(ledger, checking.id, 7500)).differenceCents).toBe(0);
  });

  it("uses natural sign for a LIABILITY", async () => {
    // A charge on the card: raw -4000, natural owed +4000.
    const charge = await spend(card, "2025-03-02", 4000);
    await startOrResume(ledger, card.id, "2025-03-31", 4000);
    await setCleared(ledger, card.id, charge.id, true);
    expect(await getBalances(ledger, card.id, 4000)).toEqual({
      startingCents: 0,
      clearedCents: 4000,
      differenceCents: 0,
    });
  });

  it("uses the passed ending balance for the difference and throws without a session", async () => {
    await expect(getBalances(ledger, checking.id, 0)).rejects.toThrow(ReconciliationError);
    await startOrResume(ledger, checking.id, "2025-03-31", 100);
    expect((await getBalances(ledger, checking.id, 999)).differenceCents).toBe(999);
  });

  it("excludes a later-dated c split from cleared", async () => {
    const early = await deposit(checking, "2025-03-01", 1000);
    const late = await deposit(checking, "2025-04-15", 400);
    await startOrResume(ledger, checking.id, "2025-03-31", 1000);
    await setCleared(ledger, checking.id, early.id, true);
    await setCleared(ledger, checking.id, late.id, true);
    expect((await getBalances(ledger, checking.id, 1000)).clearedCents).toBe(1000);
  });
});

describe("finish", () => {
  it("refuses at a non-zero difference and changes nothing", async () => {
    const tx = await deposit(checking, "2025-03-01", 1000);
    await startOrResume(ledger, checking.id, "2025-03-31", 900);
    await setCleared(ledger, checking.id, tx.id, true);
    await expect(finish(ledger, checking.id)).rejects.toThrow(ReconciliationError);
    expect(await states(checking.id)).toEqual(["c"]);
    expect((await getInProgress(ledger, checking.id))?.status).toBe("in_progress");
  });

  it("throws without a session", async () => {
    await expect(finish(ledger, checking.id)).rejects.toThrow(ReconciliationError);
  });

  it("at zero converts c to y up to the statement date, records split_count, leaves later c", async () => {
    const a = await deposit(checking, "2025-03-01", 1000);
    const b = await deposit(checking, "2025-03-20", 500);
    const late = await deposit(checking, "2025-04-15", 400);
    await startOrResume(ledger, checking.id, "2025-03-31", 1500);
    for (const tx of [a, b, late]) await setCleared(ledger, checking.id, tx.id, true);
    const done = await finish(ledger, checking.id);
    expect(done).toMatchObject({ status: "finished", split_count: 2, ending_balance_cents: 1500 });
    expect(done.finished_at).not.toBeNull();
    expect(await states(checking.id)).toEqual(["y", "y", "c"]);
    expect(await getInProgress(ledger, checking.id)).toBeNull();
    expect((await listHistory(ledger, checking.id)).map((r) => r.id)).toEqual([done.id]);
  });

  it("starts the next session from the reconciled balance", async () => {
    const a = await deposit(checking, "2025-03-01", 1000);
    await startOrResume(ledger, checking.id, "2025-03-31", 1000);
    await setCleared(ledger, checking.id, a.id, true);
    await finish(ledger, checking.id);
    await startOrResume(ledger, checking.id, "2025-04-30", 1000);
    expect(await getBalances(ledger, checking.id, 1000)).toEqual({
      startingCents: 1000,
      clearedCents: 1000,
      differenceCents: 0,
    });
  });
});

describe("unreconcile", () => {
  it("moves y back to c so updateTransaction works again", async () => {
    const tx = await deposit(checking, "2025-03-01", 1000);
    await setCleared(ledger, checking.id, tx.id, true);
    await startOrResume(ledger, checking.id, "2025-03-31", 1000);
    await finish(ledger, checking.id);
    const input = {
      date: "2025-03-01",
      splits: [
        { account_id: checking.id, amount_cents: 1200 },
        { account_id: groceries.id, amount_cents: -1200 },
      ],
    };
    await expect(updateTransaction(ledger, tx.id, input)).rejects.toThrow(
      ReconciledTransactionError,
    );
    await unreconcile(ledger, checking.id, tx.id);
    expect(await states(checking.id)).toEqual(["c"]);
    await expect(updateTransaction(ledger, tx.id, input)).resolves.not.toBeNull();
  });
});

describe("summaries and deleteAccount", () => {
  it("reports natural reconciled balance and last statement date", async () => {
    const dep = await deposit(checking, "2025-03-01", 1000);
    const charge = await spend(card, "2025-03-02", 300);
    await setCleared(ledger, checking.id, dep.id, true);
    await setCleared(ledger, card.id, charge.id, true);
    await startOrResume(ledger, checking.id, "2025-03-31", 1000);
    await finish(ledger, checking.id);
    await startOrResume(ledger, card.id, "2025-03-15", 300);
    await finish(ledger, card.id);
    const summaries = await getReconcileSummaries(ledger);
    expect(summaries.get(checking.id)).toEqual({
      reconciledCents: 1000,
      lastStatementDate: "2025-03-31",
    });
    expect(summaries.get(card.id)).toEqual({
      reconciledCents: 300,
      lastStatementDate: "2025-03-15",
    });
    expect(summaries.get(groceries.id)).toEqual({ reconciledCents: 0, lastStatementDate: null });
  });

  it("deleteAccount refuses an account with a reconciliation row", async () => {
    await startOrResume(ledger, checking.id, "2025-03-31", 0);
    await expect(ledger.deleteAccount(checking.id)).rejects.toThrow(EntityInUseError);
  });
});
