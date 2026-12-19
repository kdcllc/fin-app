import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createReceiptToolCatalog,
  executeReceiptAction,
  type AgentToolContext,
  type PreparedReceiptAction,
  type ToolResult,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

const TODAY = "2026-06-30";

let t: TestDb;
beforeEach(() => {
  t = openTestDb();
});
afterEach(() => t.close());

const ctx = (): AgentToolContext => ({ repos: t.repos, today: TODAY, sqlTool: null });

async function prepare(args: Record<string, unknown>): Promise<ToolResult> {
  const tool = createReceiptToolCatalog().find((x) => x.spec.name === "receipts_prepare_record");
  if (tool === undefined) throw new Error("tool missing");
  return tool.run(args, ctx());
}

async function prepared(args: Record<string, unknown>): Promise<PreparedReceiptAction> {
  const r = await prepare(args);
  if (!r.ok) throw new Error(`prepare failed: ${r.error.code} ${r.error.message}`);
  return r.data as unknown as PreparedReceiptAction;
}

async function seed() {
  const card = await t.repos.accounts.insert({ name: "Blue Card", kind: "credit" });
  const groceries = await t.repos.categories.insert({ name: "Groceries" });
  const household = await t.repos.categories.insert({ name: "Household" });
  const store = await t.repos.payees.insert({
    name: "Northwind Market",
    default_account_id: card.id,
  });
  return { card, groceries, household, store };
}

const txCount = async (): Promise<number> =>
  (await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM transactions"))[0].n;

/** Expense splits of a transaction as [category id, cents], sorted. */
async function expenseSplits(id: number): Promise<[number, number][]> {
  const tx = await t.repos.ledger.getTransaction(id);
  const out: [number, number][] = [];
  for (const s of tx?.splits ?? []) {
    const a = await t.repos.ledger.getAccount(s.account_id);
    if (a?.type === "EXPENSE") out.push([s.account_id, s.amount_cents]);
  }
  return out.sort((a, b) => a[0] - b[0]);
}

describe("receipts_prepare_record", () => {
  it("creates a split transaction from the payee's default account when none matches", async () => {
    const { card, groceries, household } = await seed();
    const p = await prepared({
      payee: "Northwind Market",
      date: "2026-06-12",
      total: 87.4,
      items: [
        { category: "groceries", amount: 52.15 },
        { category: "Household", amount: 30 },
        { category: "Groceries", amount: 5.25 },
      ],
    });
    expect(p.action.target).toEqual({ create: { accountId: card.id } });
    expect(p.action.splits).toEqual([
      { categoryId: groceries.id, amountCents: 5740, memo: null },
      { categoryId: household.id, amountCents: 3000, memo: null },
    ]);
    // nothing written by prepare
    expect(await txCount()).toBe(0);

    const out = await executeReceiptAction(t.repos, p.action);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.createdTransaction).toBe(true);
    expect(await expenseSplits(out.transactionId)).toEqual(
      [
        [groceries.id, 5740],
        [household.id, 3000],
      ].sort((a, b) => a[0] - b[0]),
    );
    const tx = await t.repos.ledger.getTransaction(out.transactionId);
    expect(tx?.splits.find((s) => s.account_id === card.id)?.amount_cents).toBe(-8740);
  });

  it("re-splits a matching imported transaction and keeps its funding side", async () => {
    const { card, groceries, household, store } = await seed();
    const imported = await t.repos.payments.insert({
      payee_id: store.id,
      account_id: card.id,
      category_id: null,
      date: "2026-06-13",
      amount_cents: 8740,
      memo: null,
      source: "manual",
    });
    const p = await prepared({
      payee: "Northwind Market",
      date: "2026-06-12",
      total: 87.4,
      items: [
        { category: "Groceries", amount: 57.4 },
        { category: "Household", amount: 30 },
      ],
    });
    expect(p.action.target).toEqual({ existingTransactionId: imported.id });
    expect(p.summary.lines.find((l) => l.label === "Currently")?.value).toContain("Uncategorized");

    const out = await executeReceiptAction(t.repos, p.action);
    expect(out).toMatchObject({ ok: true, transactionId: imported.id, createdTransaction: false });
    expect(await expenseSplits(imported.id)).toEqual(
      [
        [groceries.id, 5740],
        [household.id, 3000],
      ].sort((a, b) => a[0] - b[0]),
    );
    expect(await txCount()).toBe(1);

    // Asking again for the same split is refused.
    const again = await prepare({
      payee: "Northwind Market",
      date: "2026-06-12",
      total: 87.4,
      items: [
        { category: "Groceries", amount: 57.4 },
        { category: "Household", amount: 30 },
      ],
    });
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.error.code).toBe("already_recorded");
  });

  it("refuses items that do not add up, and asks about unknown categories and payees", async () => {
    await seed();
    const off = await prepare({
      payee: "Northwind Market",
      date: "2026-06-12",
      total: 87.4,
      items: [{ category: "Groceries", amount: 80 }],
    });
    expect(off.ok).toBe(false);
    if (!off.ok) expect(off.error.message).toMatch(/add up to \$80\.00 but the total is \$87\.40/);

    const cat = await prepare({
      payee: "Northwind Market",
      date: "2026-06-12",
      total: 10,
      items: [{ category: "Pets", amount: 10 }],
    });
    expect(cat.ok).toBe(false);
    if (!cat.ok) expect(cat.error.code).toBe("needs_input");

    const who = await prepare({ payee: "Fourth Coffee", date: "2026-06-12", total: 4.5 });
    expect(who.ok).toBe(false);
    if (!who.ok) expect(who.error.code).toBe("needs_input");
  });

  it("fails cleanly when the matched transaction changed after preparing", async () => {
    const { card, store } = await seed();
    const imported = await t.repos.payments.insert({
      payee_id: store.id,
      account_id: card.id,
      category_id: null,
      date: "2026-06-12",
      amount_cents: 2000,
      memo: null,
      source: "manual",
    });
    const p = await prepared({
      payee: "Northwind Market",
      date: "2026-06-12",
      total: 20,
      category: "Groceries",
    });
    await t.repos.payments.update(imported.id, { amount_cents: 2500 });
    const out = await executeReceiptAction(t.repos, p.action);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.message).toMatch(/changed since/);
  });
});
