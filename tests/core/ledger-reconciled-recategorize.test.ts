import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ReconciledTransactionError,
  balanceAsOf,
  getTransaction,
  postTransaction,
  updateTransaction,
  type LedgerAccount,
  type LedgerRepo,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let ledger: LedgerRepo;
let checking: LedgerAccount;
let savings: LedgerAccount;
let groceries: LedgerAccount;
let dining: LedgerAccount;
let payeeId: number;

const RECONCILED_MESSAGE =
  'Transaction on 2025-03-01 "Weekly" is reconciled: only the category, payee, memo and check number can change. Un-reconcile it in the Register to change the amount, date or reconciled account.';

async function expenseAccount(name: string): Promise<LedgerAccount> {
  const root = await ledger.getSystemAccount("root_expense");
  return ledger.insertAccount({ name, type: "EXPENSE", parent_id: root!.id });
}

beforeEach(async () => {
  t = openTestDb();
  ledger = t.repos.ledger;
  const rootAsset = (await ledger.getSystemAccount("root_asset"))!;
  checking = await ledger.insertAccount({
    name: "Checking",
    type: "ASSET",
    subtype: "bank",
    parent_id: rootAsset.id,
  });
  savings = await ledger.insertAccount({
    name: "Savings",
    type: "ASSET",
    subtype: "savings",
    parent_id: rootAsset.id,
  });
  groceries = await expenseAccount("Groceries");
  dining = await expenseAccount("Dining");
  payeeId = (await t.db.execute("INSERT INTO payees (name) VALUES (?)", ["Shop"])).lastInsertId;
});

afterEach(() => t.close());

/** Post expense 1000 / checking -1000 and mark the checking split with `state`. */
async function reconciledTx(state: "y" | "c" = "y") {
  const tx = await postTransaction(ledger, {
    date: "2025-03-01",
    memo: "Weekly",
    splits: [
      { account_id: groceries.id, amount_cents: 1000 },
      { account_id: checking.id, amount_cents: -1000 },
    ],
  });
  const funding = tx.splits.find((s) => s.account_id === checking.id)!;
  await t.db.execute("UPDATE splits SET reconcile_state = ? WHERE id = ?", [state, funding.id]);
  return tx;
}

function edit(over: {
  date?: string;
  expense?: number;
  expenseCents?: number;
  fundingCents?: number;
  funding?: number;
  memo?: string | null;
  payee_id?: number | null;
}) {
  return {
    date: over.date ?? "2025-03-01",
    memo: over.memo === undefined ? "Weekly" : over.memo,
    payee_id: over.payee_id ?? null,
    splits: [
      { account_id: over.expense ?? groceries.id, amount_cents: over.expenseCents ?? 1000 },
      { account_id: over.funding ?? checking.id, amount_cents: over.fundingCents ?? -1000 },
    ],
  };
}

async function states(id: number): Promise<[number, string][]> {
  const tx = (await getTransaction(ledger, id))!;
  return [...tx.splits]
    .sort((a, b) => a.id - b.id)
    .map((s) => [s.account_id, s.reconcile_state] as [number, string]);
}

describe("updateTransaction on a reconciled transaction", () => {
  it("allows recategorize, payee and memo changes and keeps the y split", async () => {
    const tx = await reconciledTx();
    const balanceBefore = await balanceAsOf(ledger, checking.id, "2025-12-31");
    const reconciledBefore = await ledger.sumReconciledRaw(checking.id);
    expect(reconciledBefore).toBe(-1000);
    const stored = await updateTransaction(
      ledger,
      tx.id,
      edit({ expense: dining.id, payee_id: payeeId, memo: "Lunch" }),
    );
    expect(stored?.memo).toBe("Lunch");
    expect(stored?.payee_id).toBe(payeeId);
    expect(await states(tx.id)).toEqual([
      [dining.id, "n"],
      [checking.id, "y"],
    ]);
    expect(await balanceAsOf(ledger, checking.id, "2025-12-31")).toBe(balanceBefore);
    expect(await ledger.sumReconciledRaw(checking.id)).toBe(reconciledBefore);
  });

  it("ignores a reconcile_state supplied in the input", async () => {
    const tx = await reconciledTx();
    await updateTransaction(ledger, tx.id, {
      date: "2025-03-01",
      splits: [
        { account_id: dining.id, amount_cents: 1000, reconcile_state: "y" },
        { account_id: checking.id, amount_cents: -1000, reconcile_state: "n" },
      ],
    });
    expect(await states(tx.id)).toEqual([
      [dining.id, "n"],
      [checking.id, "y"],
    ]);
  });

  it.each([
    ["amount", () => edit({ expenseCents: 900, fundingCents: -900 })],
    ["date", () => edit({ date: "2025-03-02" })],
    ["reconciled account", () => edit({ funding: savings.id })],
  ])("rejects a changed %s with the new message", async (_label, build) => {
    const tx = await reconciledTx();
    const error = await updateTransaction(ledger, tx.id, build()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ReconciledTransactionError);
    expect((error as Error).message).toBe(RECONCILED_MESSAGE);
    expect(await states(tx.id)).toEqual([
      [groceries.id, "n"],
      [checking.id, "y"],
    ]);
  });

  it("rejects a changed split count", async () => {
    const tx = await reconciledTx();
    await expect(
      updateTransaction(ledger, tx.id, {
        date: "2025-03-01",
        splits: [
          { account_id: groceries.id, amount_cents: 600 },
          { account_id: dining.id, amount_cents: 400 },
          { account_id: checking.id, amount_cents: -1000 },
        ],
      }),
    ).rejects.toBeInstanceOf(ReconciledTransactionError);
  });

  it("omits the memo from the message when there is none", async () => {
    const tx = await postTransaction(ledger, edit({ memo: null }));
    const funding = tx.splits.find((x) => x.account_id === checking.id)!;
    await t.db.execute("UPDATE splits SET reconcile_state = 'y' WHERE id = ?", [funding.id]);
    await expect(
      updateTransaction(ledger, tx.id, edit({ memo: null, date: "2025-03-02" })),
    ).rejects.toThrow(
      "Transaction on 2025-03-01 is reconciled: only the category, payee, memo and check number can change.",
    );
  });

  it("preserves c when the account is unchanged on a non-y split and resets it to n when changed", async () => {
    const tx = await reconciledTx();
    const expense = tx.splits.find((s) => s.account_id === groceries.id)!;
    await t.db.execute("UPDATE splits SET reconcile_state = 'c' WHERE id = ?", [expense.id]);
    await updateTransaction(ledger, tx.id, edit({ memo: "same account" }));
    expect(await states(tx.id)).toEqual([
      [groceries.id, "c"],
      [checking.id, "y"],
    ]);
    await updateTransaction(ledger, tx.id, edit({ expense: dining.id }));
    expect(await states(tx.id)).toEqual([
      [dining.id, "n"],
      [checking.id, "y"],
    ]);
  });

  it("matches deterministically when two splits share an amount", async () => {
    const tx = await postTransaction(ledger, {
      date: "2025-03-01",
      splits: [
        { account_id: groceries.id, amount_cents: 500 },
        { account_id: dining.id, amount_cents: 500 },
        { account_id: checking.id, amount_cents: -1000 },
      ],
    });
    const dSplit = tx.splits.find((s) => s.account_id === dining.id)!;
    const chk = tx.splits.find((s) => s.account_id === checking.id)!;
    await t.db.execute("UPDATE splits SET reconcile_state = 'y' WHERE id = ?", [chk.id]);
    await t.db.execute("UPDATE splits SET reconcile_state = 'c' WHERE id = ?", [dSplit.id]);
    // Swap the two expense accounts: both amounts match, both accounts change.
    await updateTransaction(ledger, tx.id, {
      date: "2025-03-01",
      splits: [
        { account_id: dining.id, amount_cents: 500 },
        { account_id: groceries.id, amount_cents: 500 },
        { account_id: checking.id, amount_cents: -1000 },
      ],
    });
    // The unchanged-account preference keeps Dining's `c` on the Dining split.
    expect((await states(tx.id)).sort()).toEqual(
      [
        [dining.id, "c"],
        [groceries.id, "n"],
        [checking.id, "y"],
      ].sort(),
    );
  });

  it("keeps each tick on its own split when two splits share account and amount (position first)", async () => {
    const tx = await postTransaction(ledger, {
      date: "2025-03-01",
      memo: "Weekly",
      splits: [
        { account_id: checking.id, amount_cents: -500, memo: "a" },
        { account_id: checking.id, amount_cents: -500, memo: "b" },
        { account_id: groceries.id, amount_cents: 1000 },
      ],
    });
    const [a, b] = [...tx.splits].sort((x, y) => x.id - y.id);
    await t.db.execute("UPDATE splits SET reconcile_state = 'y' WHERE id = ?", [b.id]);
    const reconciledBefore = await ledger.sumReconciledRaw(checking.id);
    expect(reconciledBefore).toBe(-500);
    // Precondition: the two twins are distinct rows and only b is ticked before the edit.
    expect(a.id).not.toBe(b.id);
    const seeded = new Map(
      (await getTransaction(ledger, tx.id))!.splits.map((s) => [s.memo, s.reconcile_state]),
    );
    expect([seeded.get("a"), seeded.get("b")]).toEqual(["n", "y"]);
    await updateTransaction(ledger, tx.id, {
      date: "2025-03-01",
      memo: "Edited",
      splits: [
        { account_id: checking.id, amount_cents: -500, memo: "a" },
        { account_id: checking.id, amount_cents: -500, memo: "b" },
        { account_id: groceries.id, amount_cents: 1000 },
      ],
    });
    const stored = (await getTransaction(ledger, tx.id))!;
    const byMemo = new Map(stored.splits.map((s) => [s.memo, s.reconcile_state]));
    expect(byMemo.get("a")).toBe("n");
    expect(byMemo.get("b")).toBe("y");
    // The tick stays on the one split it was on and is not copied to its same-amount twin.
    expect(
      stored.splits.filter((s) => s.account_id === checking.id && s.reconcile_state === "y"),
    ).toHaveLength(1);
    expect(await ledger.sumReconciledRaw(checking.id)).toBe(reconciledBefore);
  });

  it("keeps non-reconciled transactions fully editable", async () => {
    const tx = await postTransaction(ledger, edit({}));
    const stored = await updateTransaction(
      ledger,
      tx.id,
      edit({ date: "2025-04-01", expenseCents: 5, fundingCents: -5 }),
    );
    expect(stored?.date).toBe("2025-04-01");
  });
});

describe("payments repo update on a reconciled payment", () => {
  it("accepts a new category and keeps the funding split y", async () => {
    const payment = await t.repos.payments.insert({
      payee_id: payeeId,
      account_id: checking.id,
      category_id: groceries.id,
      date: "2025-03-01",
      amount_cents: 1000,
      source: "manual",
    });
    await t.db.execute(
      "UPDATE splits SET reconcile_state = 'y' WHERE transaction_id = ? AND account_id = ?",
      [payment.id, checking.id],
    );
    const updated = await t.repos.payments.update(payment.id, { category_id: dining.id });
    expect(updated?.category_id).toBe(dining.id);
    expect(await states(payment.id)).toEqual([
      [dining.id, "n"],
      [checking.id, "y"],
    ]);
  });
});
