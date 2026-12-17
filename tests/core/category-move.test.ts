/**
 * Moving transactions between categories and merging categories (goal manage-entities-redesign,
 * task 01). Every name, date and amount is invented; the database is in memory.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ValidationError,
  closeAccount,
  createRepositories,
  loadMergeRedirects,
  mergeCategories,
  moveToCategory,
  planCategoryMerge,
  planCategoryMove,
  reopenAccount,
  undoCategoryMerge,
  undoCategoryMove,
  type Repositories,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let bank: number;
let card: number;
let uncategorized: number;
let supplies: number;
let tools: number;
let fuel: number;
let acme: number;
let beta: number;

beforeEach(async () => {
  t = openTestDb();
  const rootExpense = (await t.repos.ledger.getSystemAccount("root_expense"))?.id as number;
  uncategorized = (await t.repos.ledger.getSystemAccount("uncategorized"))?.id as number;
  bank = (await t.repos.accounts.insert({ name: "Everyday", kind: "checking", last4: null })).id;
  card = (await t.repos.accounts.insert({ name: "Blue card", kind: "credit", last4: null })).id;
  supplies = await category("Supplies", rootExpense);
  tools = await category("Tools", rootExpense);
  fuel = await category("Fuel", rootExpense);
  acme = (await t.repos.payees.insert({ name: "Acme Hardware" })).id;
  beta = (await t.repos.payees.insert({ name: "Beta Fuel Stop" })).id;
});

afterEach(() => t.close());

async function category(name: string, parentId: number): Promise<number> {
  return (await t.repos.ledger.insertAccount({ name, type: "EXPENSE", parent_id: parentId })).id;
}

async function expense(
  date: string,
  categoryId: number,
  cents: number,
  options: { payee?: number; funding?: number; state?: "n" | "c" | "y" } = {},
): Promise<{ transaction: number; split: number }> {
  const tx = await t.repos.ledger.insertTransaction({
    date,
    payee_id: options.payee ?? null,
    splits: [
      { account_id: categoryId, amount_cents: cents },
      {
        account_id: options.funding ?? bank,
        amount_cents: -cents,
        reconcile_state: options.state ?? "n",
      },
    ],
  });
  return { transaction: tx.id, split: tx.splits[0].id };
}

async function splitsOf(): Promise<Record<string, unknown>[]> {
  return t.db.select("SELECT * FROM splits ORDER BY id");
}

async function book() {
  return {
    splits: await splitsOf(),
    transactions: await t.db.select("SELECT * FROM transactions ORDER BY id"),
    accounts: await t.db.select("SELECT * FROM accounts ORDER BY id"),
    payees: await t.db.select("SELECT * FROM payees ORDER BY id"),
    merges: await t.db.select("SELECT * FROM category_merges ORDER BY source_id"),
  };
}

async function accountOfSplit(splitId: number): Promise<number> {
  const [row] = await t.db.select<{ account_id: number }>(
    "SELECT account_id FROM splits WHERE id = ?",
    [splitId],
  );
  return row.account_id;
}

async function defaultOf(payeeId: number): Promise<number | null> {
  const [row] = await t.db.select<{ d: number | null }>(
    "SELECT default_category_id AS d FROM payees WHERE id = ?",
    [payeeId],
  );
  return row.d;
}

/** Repositories whose every batch fails after `at` statements, to prove the write is atomic. */
function failingRepos(at: number): Repositories {
  const db = {
    ...t.db,
    batch: (statements: Parameters<typeof t.db.batch>[0]) =>
      t.db.batch([
        ...statements.slice(0, at),
        { sql: 'INSERT INTO "no_such_table" DEFAULT VALUES', params: [] },
        ...statements.slice(at),
      ]),
  };
  return createRepositories(db);
}

describe("planCategoryMove", () => {
  it("plans by split: duplicates once, every id moved or skipped with a reason", async () => {
    const a = await expense("2025-02-01", supplies, 1000, { payee: acme });
    const b = await expense("2026-03-01", supplies, 2500, { payee: acme, state: "y" });
    const c = await expense("2026-03-05", uncategorized, 700, { payee: beta });
    const d = await expense("2026-03-06", tools, 300);
    const bankSplit = (await t.repos.ledger.getTransaction(a.transaction))?.splits[1].id as number;

    const plan = await planCategoryMove(
      t.repos,
      { splitIds: [a.split, a.split, b.split, c.split, d.split, bankSplit, 999999] },
      tools,
    );

    expect(plan.items.map((i) => i.split_id)).toEqual([a.split, b.split, c.split]);
    expect(plan.count).toBe(3);
    expect(plan.split_count).toBe(3);
    expect(plan.total_cents).toBe(1000 + 2500 + 700);
    expect(plan.years).toEqual([2025, 2026]);
    expect(plan.reconciled_count).toBe(1);
    expect(plan.payee_ids).toEqual([acme, beta]);
    expect(plan.skipped).toEqual([
      { id: d.split, kind: "split", reason: "already_there" },
      { id: bankSplit, kind: "split", reason: "no_category" },
      { id: 999999, kind: "split", reason: "missing" },
    ]);
    expect(plan.items.length + plan.skipped.length).toBe(6);
  });

  it("plans by transaction: split payments, no category, missing and already there are skipped", async () => {
    const a = await expense("2026-01-10", supplies, 1000, { payee: acme });
    const many = await t.repos.ledger.insertTransaction({
      date: "2026-01-11",
      payee_id: beta,
      splits: [
        { account_id: supplies, amount_cents: 300 },
        { account_id: fuel, amount_cents: 400 },
        { account_id: bank, amount_cents: -700 },
      ],
    });
    const transfer = await t.repos.ledger.insertTransaction({
      date: "2026-01-12",
      splits: [
        { account_id: card, amount_cents: 500 },
        { account_id: bank, amount_cents: -500 },
      ],
    });
    const there = await expense("2026-01-13", tools, 200);

    const plan = await planCategoryMove(
      t.repos,
      { transactionIds: [a.transaction, many.id, transfer.id, there.transaction, 424242] },
      tools,
    );

    expect(plan.items.map((i) => i.transaction_id)).toEqual([a.transaction]);
    expect(plan.skipped).toEqual([
      { id: many.id, kind: "transaction", reason: "split_payment" },
      { id: transfer.id, kind: "transaction", reason: "no_category" },
      { id: there.transaction, kind: "transaction", reason: "already_there" },
      { id: 424242, kind: "transaction", reason: "missing" },
    ]);
    expect(plan.total_cents).toBe(1000);
  });

  it("refuses a target that is not an open, non-system expense category", async () => {
    const x = await expense("2026-01-10", supplies, 100);
    const root = (await t.repos.ledger.getSystemAccount("root_expense"))?.id as number;
    const placeholder = (
      await t.repos.ledger.insertAccount({
        name: "Heading",
        type: "EXPENSE",
        parent_id: root,
        placeholder: true,
      })
    ).id;
    await closeAccount(t.repos, fuel, "category");
    for (const [target, words] of [
      [bank, /not an expense category/],
      [uncategorized, /system category/],
      [root, /system category/],
      [placeholder, /heading/],
      [fuel, /closed/],
      [987654, /does not exist/],
    ] as const) {
      await expect(planCategoryMove(t.repos, { splitIds: [x.split] }, target)).rejects.toThrow(
        words,
      );
    }
    await expect(planCategoryMove(t.repos, { splitIds: [x.split] }, bank)).rejects.toBeInstanceOf(
      ValidationError,
    );
  });
});

describe("moveToCategory and undoCategoryMove", () => {
  it("changes only the split's account, moves reconciled transactions, sets payee defaults", async () => {
    const open = await expense("2026-02-01", supplies, 1000, { payee: acme });
    const reconciled = await expense("2026-02-02", supplies, 2500, { payee: acme, state: "y" });
    const archivedPayee = (await t.repos.payees.insert({ name: "Old Vendor" })).id;
    const third = await expense("2026-02-03", supplies, 400, { payee: archivedPayee });
    await t.repos.payees.archive(archivedPayee);
    const before = await book();

    const result = await moveToCategory(
      t.repos,
      { splitIds: [open.split, reconciled.split, third.split] },
      tools,
      { setPayeeDefaults: true },
    );

    expect(result.moved_splits).toBe(3);
    expect(result.moved_transactions).toBe(3);
    const after = await book();
    const unchanged = (rows: Record<string, unknown>[]) =>
      rows.map((row) =>
        Object.fromEntries(Object.entries(row).filter(([k]) => k !== "account_id")),
      );
    expect(unchanged(after.splits)).toEqual(unchanged(before.splits));
    expect(after.transactions).toEqual(before.transactions);
    expect(await accountOfSplit(open.split)).toBe(tools);
    expect(await accountOfSplit(reconciled.split)).toBe(tools);
    const [state] = await t.db.select<{ s: string }>(
      "SELECT reconcile_state AS s FROM splits WHERE transaction_id = ? AND account_id = ?",
      [reconciled.transaction, bank],
    );
    expect(state.s).toBe("y");
    expect(await defaultOf(acme)).toBe(tools);
    expect(await defaultOf(archivedPayee)).toBeNull();
    expect(result.payee_defaults_set).toBe(1);
  });

  it("without the payee option leaves payee defaults alone", async () => {
    const x = await expense("2026-02-01", supplies, 1000, { payee: acme });
    await moveToCategory(t.repos, { splitIds: [x.split] }, tools, { setPayeeDefaults: false });
    expect(await defaultOf(acme)).toBeNull();
  });

  it("moves by transaction and reports what it skipped", async () => {
    const x = await expense("2026-02-01", supplies, 1000);
    const there = await expense("2026-02-02", tools, 50);
    const result = await moveToCategory(
      t.repos,
      { transactionIds: [x.transaction, there.transaction] },
      tools,
      { setPayeeDefaults: false },
    );
    expect(result.moved_splits).toBe(1);
    expect(result.skipped).toEqual([
      { id: there.transaction, kind: "transaction", reason: "already_there" },
    ]);
    expect(await accountOfSplit(x.split)).toBe(tools);
  });

  it("undo restores the account and the payee default", async () => {
    const x = await expense("2026-02-01", supplies, 1000, { payee: acme });
    await t.repos.payees.update(acme, { default_category_id: fuel });
    const before = await book();
    const result = await moveToCategory(t.repos, { splitIds: [x.split] }, tools, {
      setPayeeDefaults: true,
    });
    expect(await defaultOf(acme)).toBe(tools);

    expect(await undoCategoryMove(t.repos, result.undo)).toEqual({ restored: 1, changed_since: 0 });
    expect(await book()).toEqual(before);
  });

  it("undo skips a split that changed since: moved again, edited, or a reused id", async () => {
    const moved = await expense("2026-02-01", supplies, 1000, { payee: acme });
    const edited = await expense("2026-02-02", supplies, 2000);
    const kept = await expense("2026-02-04", supplies, 4000);
    const reused = await expense("2026-02-03", supplies, 3000);
    const result = await moveToCategory(
      t.repos,
      { splitIds: [moved.split, edited.split, kept.split, reused.split] },
      tools,
      { setPayeeDefaults: true },
    );
    // moved again
    await t.db.execute("UPDATE splits SET account_id = ? WHERE id = ?", [fuel, moved.split]);
    // amount edited
    await t.db.execute("UPDATE splits SET amount_cents = 2100 WHERE id = ?", [edited.split]);
    await t.db.execute("UPDATE splits SET amount_cents = -2100 WHERE id = ? AND account_id = ?", [
      edited.split + 1,
      bank,
    ]);
    // the transaction is deleted and a new one reuses its ids in the target, on another date
    await t.repos.ledger.deleteTransaction(reused.transaction);
    const again = await t.repos.ledger.insertTransaction({
      date: "2026-05-05",
      splits: [
        { account_id: tools, amount_cents: 3000 },
        { account_id: bank, amount_cents: -3000 },
      ],
    });
    expect(again.splits[0].id).toBe(reused.split);
    // a payee default changed since
    await t.repos.payees.update(acme, { default_category_id: fuel });

    const undone = await undoCategoryMove(t.repos, result.undo);

    expect(undone).toEqual({ restored: 1, changed_since: 3 });
    expect(await accountOfSplit(kept.split)).toBe(supplies);
    expect(await accountOfSplit(moved.split)).toBe(fuel);
    expect(await accountOfSplit(edited.split)).toBe(tools);
    expect(await accountOfSplit(reused.split)).toBe(tools);
    expect(await defaultOf(acme)).toBe(fuel);
  });

  it("leaves the book unchanged when the write fails in the middle", async () => {
    const a = await expense("2026-02-01", supplies, 1000, { payee: acme });
    const b = await expense("2026-02-02", supplies, 2000, { payee: acme });
    const before = await book();
    await expect(
      moveToCategory(failingRepos(1), { splitIds: [a.split, b.split] }, tools, {
        setPayeeDefaults: true,
      }),
    ).rejects.toThrow();
    expect(await book()).toEqual(before);
  });
});

describe("categories merge", () => {
  it("plans the same figures as a move plus the payee defaults it would repoint", async () => {
    await expense("2025-02-01", supplies, 1000, { payee: acme });
    await expense("2026-03-01", supplies, 2500, { payee: acme, state: "y" });
    await t.repos.payees.update(acme, { default_category_id: supplies });
    await t.repos.payees.update(beta, { default_category_id: supplies });

    const plan = await planCategoryMerge(t.repos, [supplies], tools);

    expect(plan).toMatchObject({
      count: 2,
      split_count: 2,
      total_cents: 3500,
      years: [2025, 2026],
      reconciled_count: 1,
      payee_ids: [acme],
      payee_default_count: 2,
      source_ids: [supplies],
      skipped: [],
    });
  });

  it("moves every split, repoints payee defaults, closes the sources and records the merge", async () => {
    const a = await expense("2026-03-01", supplies, 1000, { payee: acme });
    const b = await expense("2026-03-02", fuel, 2000, { payee: beta, state: "y" });
    await t.repos.payees.update(acme, { default_category_id: supplies });
    await t.repos.payees.update(beta, { default_category_id: fuel });
    await t.repos.payees.archive(beta);

    const result = await mergeCategories(t.repos, [supplies, fuel], tools);

    expect(result.moved_splits).toBe(2);
    expect(await accountOfSplit(a.split)).toBe(tools);
    expect(await accountOfSplit(b.split)).toBe(tools);
    expect(await defaultOf(acme)).toBe(tools);
    expect(await defaultOf(beta)).toBe(tools);
    expect((await t.repos.ledger.getAccount(supplies))?.archived).toBe(true);
    expect((await t.repos.ledger.getAccount(fuel))?.archived).toBe(true);
    expect((await t.repos.ledger.getAccount(tools))?.archived).toBe(false);
    expect(await t.db.select("SELECT * FROM category_merges ORDER BY source_id")).toEqual([
      { source_id: supplies, target_id: tools },
      { source_id: fuel, target_id: tools },
    ]);
  });

  it("repoints earlier merges into a source so there are no chains, and clears a stale row of the target", async () => {
    const root = (await t.repos.ledger.getSystemAccount("root_expense"))?.id as number;
    const parts = await category("Parts", root);
    await mergeCategories(t.repos, [supplies], tools);
    await mergeCategories(t.repos, [tools], fuel);
    expect(await t.db.select("SELECT * FROM category_merges ORDER BY source_id")).toEqual(
      [
        { source_id: tools, target_id: fuel },
        { source_id: supplies, target_id: fuel },
      ].sort((x, y) => x.source_id - y.source_id),
    );

    // A stale row whose source is the new target would point the target at itself.
    await t.db.execute("INSERT INTO category_merges (source_id, target_id) VALUES (?, ?)", [
      parts,
      fuel,
    ]);
    await mergeCategories(t.repos, [fuel], parts);
    const rows = await t.db.select<{ source_id: number; target_id: number }>(
      "SELECT * FROM category_merges ORDER BY source_id",
    );
    expect(rows.every((r) => r.target_id === parts)).toBe(true);
    expect(rows.map((r) => r.source_id).sort()).toEqual([supplies, tools, fuel].sort());
  });

  it("allows a closed source", async () => {
    await expense("2026-03-01", supplies, 1000);
    await closeAccount(t.repos, supplies, "category");
    const result = await mergeCategories(t.repos, [supplies], tools);
    expect(result.moved_splits).toBe(1);
    expect(result.undo.sources_archived_before).toEqual([{ account_id: supplies, archived: true }]);
  });

  it("refuses bad merges with a plain message", async () => {
    const sub = await category("Screws", supplies);
    await closeAccount(t.repos, fuel, "category");
    const cases: [number[], number, RegExp][] = [
      [[uncategorized], tools, /system category/],
      [[987654], tools, /does not exist/],
      [[tools], tools, /into itself/],
      [[supplies], tools, /open subcategories.*Screws/],
      [[supplies, sub], sub, /into itself/],
      [[supplies], sub, /inside "Supplies"/],
      [[tools], fuel, /closed/],
      [[], tools, /at least one/],
      [[bank], tools, /not an expense category/],
    ];
    for (const [sources, target, words] of cases) {
      await expect(planCategoryMerge(t.repos, sources, target)).rejects.toThrow(words);
    }
    const before = await book();
    await expect(mergeCategories(t.repos, [supplies], tools)).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(await book()).toEqual(before);
    // with the subcategory included the merge goes through
    await expect(mergeCategories(t.repos, [supplies, sub], tools)).resolves.toBeDefined();
  });

  it("leaves the book unchanged when the write fails in the middle", async () => {
    await expense("2026-03-01", supplies, 1000, { payee: acme });
    await t.repos.payees.update(acme, { default_category_id: supplies });
    const before = await book();
    for (const at of [0, 2, 4]) {
      await expect(mergeCategories(failingRepos(at), [supplies], tools)).rejects.toThrow();
      expect(await book()).toEqual(before);
    }
  });

  it("undo restores splits, payee defaults, closed states and earlier merge rows", async () => {
    const a = await expense("2026-03-01", supplies, 1000, { payee: acme });
    const b = await expense("2026-03-02", tools, 2000);
    await t.repos.payees.update(acme, { default_category_id: supplies });
    await mergeCategories(t.repos, [supplies], tools);
    await closeAccount(t.repos, fuel, "category");
    const parts = await category(
      "Parts",
      (await t.repos.ledger.getSystemAccount("root_expense"))?.id as number,
    );
    const before = await book();

    const merged = await mergeCategories(t.repos, [tools, fuel], parts);
    expect(await accountOfSplit(a.split)).not.toBe(supplies);
    expect(await accountOfSplit(b.split)).not.toBe(tools);

    const result = await undoCategoryMerge(t.repos, merged.undo);
    expect(result).toEqual({ restored: 2, changed_since: 0 });
    const after = await book();
    expect(after.splits).toEqual(before.splits);
    expect(after.payees).toEqual(before.payees);
    expect(after.merges).toEqual(before.merges);
    expect((await t.repos.ledger.getAccount(tools))?.archived).toBe(false);
    expect((await t.repos.ledger.getAccount(fuel))?.archived).toBe(true);
  });

  it("undo counts a split that changed since as changed", async () => {
    const a = await expense("2026-03-01", supplies, 1000);
    const merged = await mergeCategories(t.repos, [supplies], tools);
    await t.db.execute("UPDATE splits SET account_id = ? WHERE id = ?", [fuel, a.split]);
    expect(await undoCategoryMerge(t.repos, merged.undo)).toEqual({
      restored: 0,
      changed_since: 1,
    });
    expect(await accountOfSplit(a.split)).toBe(fuel);
    expect((await t.repos.ledger.getAccount(supplies))?.archived).toBe(false);
  });
});

describe("reopening a merged category", () => {
  it("makes imports use it again, and a later plain close does not revive the merge", async () => {
    await mergeCategories(t.repos, [supplies], tools);
    expect([...(await loadMergeRedirects(t.repos)).keys()]).toEqual([supplies]);

    await reopenAccount(t.repos, supplies);
    expect((await loadMergeRedirects(t.repos)).size).toBe(0);
    expect(await t.db.select("SELECT * FROM category_merges")).toEqual([]);

    await closeAccount(t.repos, supplies, "category");
    expect((await loadMergeRedirects(t.repos)).size).toBe(0);
  });

  it("is also true for updateAccount with archived false", async () => {
    await mergeCategories(t.repos, [supplies], tools);
    await t.repos.ledger.updateAccount(supplies, { archived: false });
    expect(await t.db.select("SELECT * FROM category_merges")).toEqual([]);
  });

  it("follows a merge only while the target is open", async () => {
    await mergeCategories(t.repos, [supplies], tools);
    await closeAccount(t.repos, tools, "category");
    expect((await loadMergeRedirects(t.repos)).size).toBe(0);
  });
});

describe("undo after a later merge or a deleted category", () => {
  it("undoing the earlier of two merges first keeps the later merge, and undoing both leaves no stray row", async () => {
    const a = await expense("2026-02-01", supplies, 1100);
    const first = await mergeCategories(t.repos, [supplies], tools);
    const second = await mergeCategories(t.repos, [tools], fuel);
    const merged = await book();

    expect(await undoCategoryMerge(t.repos, first.undo)).toEqual({ restored: 0, changed_since: 1 });
    expect(await book()).toEqual(merged);

    await undoCategoryMerge(t.repos, second.undo);
    expect(await accountOfSplit(a.split)).toBe(tools);
    expect((await book()).merges).toEqual([{ source_id: supplies, target_id: tools }]);
    expect((await t.repos.ledger.getAccount(supplies))?.archived).toBe(true);
    expect((await t.repos.ledger.getAccount(tools))?.archived).toBe(false);
  });

  it("undo of a move counts a split whose earlier category was deleted and restores the rest", async () => {
    const gone = await expense("2026-02-01", supplies, 1100);
    const kept = await expense("2026-02-02", fuel, 1200);
    const { undo } = await moveToCategory(t.repos, { splitIds: [gone.split, kept.split] }, tools, {
      setPayeeDefaults: false,
    });
    await t.repos.ledger.deleteAccount(supplies);
    expect(await undoCategoryMove(t.repos, undo)).toEqual({ restored: 1, changed_since: 1 });
    expect(await accountOfSplit(gone.split)).toBe(tools);
    expect(await accountOfSplit(kept.split)).toBe(fuel);
  });
});
