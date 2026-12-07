import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  EntityInUseError,
  ReconciledTransactionError,
  ReconciliationError,
  TransactionNotFoundError,
  finish,
  getBalances,
  getInProgress,
  getReconcileSummaries,
  hasOtherReconciledSplits,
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
import { createLedgerRepo } from "../../src/core/repositories/ledger";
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

  it("throws a readable error when every own split is y", async () => {
    const tx = await spend(checking, "2025-03-10", 500);
    await setCleared(ledger, checking.id, tx.id, true);
    await startOrResume(ledger, checking.id, "2025-03-31", -500);
    await finish(ledger, checking.id);
    const error = await setCleared(ledger, checking.id, tx.id, false).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ReconciliationError);
    expect((error as Error).message).toBe(
      "This transaction is already reconciled for this account.",
    );
    expect((error as Error).message).not.toMatch(/\d/);
  });

  it("throws a readable error when the transaction has no split in the account", async () => {
    const tx = await spend(checking, "2025-03-10", 500);
    const error = await setCleared(ledger, card.id, tx.id, true).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ReconciliationError);
    expect((error as Error).message).toBe("This transaction has no split in this account.");
    expect((error as Error).message).not.toMatch(/\d/);
  });

  it("throws TransactionNotFoundError for a missing transaction (setCleared and unreconcile)", async () => {
    for (const run of [
      () => setCleared(ledger, checking.id, 999999, true),
      () => unreconcile(ledger, checking.id, 999999),
    ]) {
      const error = await run().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(TransactionNotFoundError);
      expect((error as Error).name).toBe("TransactionNotFoundError");
      expect((error as Error).message).toBe(
        "That transaction no longer exists. Refresh and try again.",
      );
      expect((error as Error).message).not.toMatch(/\d/);
    }
  });
});

/** Seed transaction with explicit own-split states (own account split plus an expense counter-split). */
async function seedStates(account: LedgerAccount, date: string, ownStates: string[]) {
  const posted = await postTransaction(ledger, {
    date,
    splits: [
      ...ownStates.map(() => ({ account_id: account.id, amount_cents: 100 })),
      { account_id: groceries.id, amount_cents: -100 * ownStates.length },
    ],
  });
  const own = posted.splits.filter((s) => s.account_id === account.id);
  for (const [i, state] of ownStates.entries()) {
    await t.db.execute("UPDATE splits SET reconcile_state = ? WHERE id = ?", [state, own[i].id]);
  }
  return posted;
}

describe("mixed split states", () => {
  it("lists amount/state over open splits, ticks only open splits, counts only qualifying transactions", async () => {
    const t1 = await seedStates(checking, "2025-03-01", ["y", "n"]); // open: n (100)
    const t2 = await seedStates(checking, "2025-03-02", ["n", "c"]); // open: n+c (200), state n
    const t3 = await seedStates(checking, "2025-03-03", ["y", "y"]); // not a candidate
    const base = { statementDate: "2025-03-31" };
    expect(
      (await listCandidates(ledger, checking.id, base)).map((c) => [
        c.transaction_id,
        c.amount_cents,
        c.reconcile_state,
      ]),
    ).toEqual([
      [t1.id, 100, "n"],
      [t2.id, 200, "n"],
    ]);
    expect(t3.id).toBeGreaterThan(0);

    await startOrResume(ledger, checking.id, "2025-03-31", 0);
    // starting = sum of y splits (4 x 100 = 300 from t1 and t3); t2's lone c does not count.
    await setCleared(ledger, checking.id, t1.id, true);
    expect(await states(checking.id)).toEqual(["y", "c", "n", "c", "y", "y"]);
    const afterT1 = await getBalances(ledger, checking.id, 0);
    expect(afterT1.startingCents).toBe(300);
    expect(afterT1.clearedCents).toBe(300 + 100); // T1 qualifies now, T2 (n+c) does not
    expect((await listCandidates(ledger, checking.id, base))[0].reconcile_state).toBe("c");

    await setCleared(ledger, checking.id, t2.id, true);
    expect((await getBalances(ledger, checking.id, 0)).clearedCents).toBe(300 + 100 + 200);
    await startOrResume(ledger, checking.id, "2025-03-31", 600);
    const done = await finish(ledger, checking.id);
    expect(done).toMatchObject({ split_count: 3, transaction_count: 2 });
    expect(await states(checking.id)).toEqual(["y", "y", "y", "y", "y", "y"]);
  });

  it("finish converts only qualifying transactions and never n, later or other-account splits", async () => {
    const q = await seedStates(checking, "2025-03-01", ["c"]);
    const mixed = await seedStates(checking, "2025-03-02", ["n", "c"]);
    const later = await seedStates(checking, "2025-04-02", ["c"]);
    await startOrResume(ledger, checking.id, "2025-03-31", 100);
    const done = await finish(ledger, checking.id);
    expect(done).toMatchObject({ split_count: 1, transaction_count: 1 });
    const stateOf = async (id: number) =>
      (
        await t.db.select<{ s: string }>(
          "SELECT reconcile_state AS s FROM splits WHERE transaction_id = ? AND account_id = ? ORDER BY id",
          [id, checking.id],
        )
      ).map((r) => r.s);
    expect(await stateOf(q.id)).toEqual(["y"]);
    expect(await stateOf(mixed.id)).toEqual(["n", "c"]);
    expect(await stateOf(later.id)).toEqual(["c"]);
    expect(await states(groceries.id)).toEqual(["n", "n", "n"]);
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
    expect(done).toMatchObject({
      status: "finished",
      split_count: 2,
      transaction_count: 2,
      ending_balance_cents: 1500,
    });
    expect(done.finished_at).not.toBeNull();
    expect(await states(checking.id)).toEqual(["y", "y", "c"]);
    expect(await getInProgress(ledger, checking.id)).toBeNull();
    expect((await listHistory(ledger, checking.id)).map((r) => r.id)).toEqual([done.id]);
  });

  it("counts distinct transactions apart from splits", async () => {
    await seedStates(checking, "2025-03-01", ["c", "c"]);
    await seedStates(checking, "2025-03-02", ["c"]);
    await startOrResume(ledger, checking.id, "2025-03-31", 300);
    expect(await finish(ledger, checking.id)).toMatchObject({
      split_count: 3,
      transaction_count: 2,
    });
  });

  it("refuses when no transaction qualifies, even at difference 0, and stays in progress", async () => {
    await seedStates(checking, "2025-03-01", ["n"]);
    await startOrResume(ledger, checking.id, "2025-03-31", 0);
    const error = await finish(ledger, checking.id).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ReconciliationError);
    expect((error as Error).message).toMatch(/^Nothing to reconcile:/);
    expect((error as Error).message).toBe(
      "Nothing to reconcile: no cleared transactions on or before 2025-03-31.",
    );
    expect((await getInProgress(ledger, checking.id))?.status).toBe("in_progress");
  });

  it("rolls everything back when the row UPDATE matches no row (split UPDATE ran first)", async () => {
    const a = await deposit(checking, "2025-03-01", 1000);
    await setCleared(ledger, checking.id, a.id, true);
    const session = await startOrResume(ledger, checking.id, "2025-03-31", 1000);
    const splitsBefore = await t.db.select("SELECT id, reconcile_state FROM splits ORDER BY id");

    // A tx handle that, just before the row UPDATE, finishes the row inside the SAME
    // transaction, so the row UPDATE (`... AND status = 'in_progress'`) matches 0 rows.
    // The split UPDATE already ran by then, so only a rollback restores the splits.
    let injected = false;
    const hooked = {
      ...t.db,
      transaction: <T>(work: (tx: typeof t.db) => Promise<T>) =>
        t.db.transaction((tx) =>
          work({
            ...tx,
            execute: async (sql: string, params?: (string | number | null)[]) => {
              if (sql.includes("UPDATE reconciliations")) {
                injected = true;
                await tx.execute("UPDATE reconciliations SET status = 'finished' WHERE id = ?", [
                  session.id,
                ]);
              }
              return tx.execute(sql, params);
            },
          }),
        ),
    };
    const hookedLedger = createLedgerRepo(hooked);
    await expect(finish(hookedLedger, checking.id)).rejects.toThrow(ReconciliationError);
    expect(injected).toBe(true);
    expect(await t.db.select("SELECT id, reconcile_state FROM splits ORDER BY id")).toEqual(
      splitsBefore,
    );
    const [row] = await t.db.select<{
      status: string;
      split_count: number;
      transaction_count: number | null;
    }>("SELECT status, split_count, transaction_count FROM reconciliations WHERE id = ?", [
      session.id,
    ]);
    expect(row).toEqual({ status: "in_progress", split_count: 0, transaction_count: null });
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
  it("returns the number of splits changed and 0 when none were y", async () => {
    const tx = await seedStates(checking, "2025-03-01", ["y", "y", "n"]);
    expect(await unreconcile(ledger, checking.id, tx.id)).toBe(2);
    expect(await states(checking.id)).toEqual(["c", "c", "n"]);
    expect(await unreconcile(ledger, checking.id, tx.id)).toBe(0);
  });

  it("hasOtherReconciledSplits is true only for a y split in another account", async () => {
    const tx = await spend(checking, "2025-03-01", 500);
    expect(await hasOtherReconciledSplits(ledger, checking.id, tx.id)).toBe(false);
    await t.db.execute("UPDATE splits SET reconcile_state = 'y' WHERE account_id = ?", [
      checking.id,
    ]);
    expect(await hasOtherReconciledSplits(ledger, checking.id, tx.id)).toBe(false);
    expect(await hasOtherReconciledSplits(ledger, groceries.id, tx.id)).toBe(true);
    await expect(hasOtherReconciledSplits(ledger, checking.id, 999999)).rejects.toBeInstanceOf(
      TransactionNotFoundError,
    );
  });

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
    await expect(ledger.deleteAccount(checking.id)).rejects.toThrow(/reconciliations\.$/);
  });
});
