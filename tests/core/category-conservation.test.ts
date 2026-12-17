/**
 * Conservation over a seeded pseudo-random series of moves, merges and undos (goal
 * manage-entities-redesign, task 05). Whatever the series, a category change only re-points
 * splits: transactions balance, non-expense balances and total expense are unchanged, and
 * undoing everything (last in, first out) gives back the exact starting rows.
 * Every name, date and amount is invented; the database is in memory.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  mergeCategories,
  moveToCategory,
  undoCategoryMerge,
  undoCategoryMove,
  type CategoryMergeUndo,
  type CategoryMoveUndo,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;

beforeEach(() => {
  t = openTestDb();
});
afterEach(() => t.close());

/** Small fixed-seed generator (mulberry32), so every run draws the same series. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

type Rows = Record<string, unknown>[];

interface Book {
  splits: Rows;
  transactions: Rows;
  accounts: Rows;
  payees: Rows;
  merges: Rows;
}

async function snapshot(): Promise<Book> {
  return {
    splits: await t.db.select("SELECT * FROM splits ORDER BY id"),
    transactions: await t.db.select("SELECT * FROM transactions ORDER BY id"),
    accounts: await t.db.select("SELECT * FROM accounts ORDER BY id"),
    payees: await t.db.select("SELECT * FROM payees ORDER BY id"),
    merges: await t.db.select("SELECT * FROM category_merges ORDER BY source_id"),
  };
}

/** Everything about a split except which account it is on. */
async function splitFacts(): Promise<unknown[]> {
  return t.db.select(
    `SELECT s.id, s.transaction_id, s.amount_cents, s.reconcile_state, s.memo, tx.date
       FROM splits s JOIN transactions tx ON tx.id = s.transaction_id ORDER BY s.id`,
  );
}

async function balances(): Promise<{ other: unknown[]; expense: number }> {
  const other = await t.db.select(
    `SELECT a.id, COALESCE(SUM(s.amount_cents), 0) AS cents
       FROM accounts a LEFT JOIN splits s ON s.account_id = a.id
      WHERE a.type <> 'EXPENSE' GROUP BY a.id ORDER BY a.id`,
  );
  const [row] = await t.db.select<{ cents: number | null }>(
    `SELECT SUM(s.amount_cents) AS cents FROM splits s
       JOIN accounts a ON a.id = s.account_id WHERE a.type = 'EXPENSE'`,
  );
  return { other, expense: row.cents ?? 0 };
}

async function unbalanced(): Promise<unknown[]> {
  return t.db.select(
    "SELECT transaction_id, SUM(amount_cents) AS cents FROM splits GROUP BY transaction_id HAVING SUM(amount_cents) <> 0",
  );
}

interface Seeded {
  categories: number[];
  splitIds: number[];
  start: Book;
}

async function seedBook(random: () => number): Promise<Seeded> {
  const root = (await t.repos.ledger.getSystemAccount("root_expense"))?.id as number;
  const bank = (await t.repos.accounts.insert({ name: "Everyday", kind: "checking", last4: null }))
    .id;
  const card = (await t.repos.accounts.insert({ name: "Blue card", kind: "credit", last4: null }))
    .id;
  const categories: number[] = [];
  for (const name of ["Supplies", "Tools", "Fuel", "Rent", "Fees", "Paper", "Parts"]) {
    categories.push(
      (await t.repos.ledger.insertAccount({ name, type: "EXPENSE", parent_id: root })).id,
    );
  }
  const payees: number[] = [];
  for (const [i, name] of ["Acme Hardware", "Beta Fuel Stop", "Corner Paper"].entries()) {
    payees.push((await t.repos.payees.insert({ name, default_category_id: categories[i] })).id);
  }
  const pick = <T>(list: T[]): T => list[Math.floor(random() * list.length)];
  const states = ["n", "n", "c", "y"] as const;
  for (let i = 0; i < 24; i += 1) {
    const date = `2026-${String(1 + Math.floor(random() * 12)).padStart(2, "0")}-${String(
      1 + Math.floor(random() * 28),
    ).padStart(2, "0")}`;
    const funding = pick([bank, card]);
    const first = 100 + Math.floor(random() * 90000);
    const splitPayment = i % 6 === 5;
    const second = splitPayment ? 100 + Math.floor(random() * 5000) : 0;
    const splits = [
      { account_id: pick(categories), amount_cents: first, reconcile_state: pick([...states]) },
      ...(splitPayment
        ? [
            {
              account_id: pick(categories),
              amount_cents: second,
              reconcile_state: pick([...states]),
            },
          ]
        : []),
      {
        account_id: funding,
        amount_cents: -(first + second),
        reconcile_state: pick([...states]),
      },
    ];
    await t.repos.ledger.insertTransaction({ date, payee_id: pick(payees), splits });
  }
  const splitIds = (
    await t.db.select<{ id: number }>(
      "SELECT s.id FROM splits s JOIN accounts a ON a.id = s.account_id WHERE a.type = 'EXPENSE' ORDER BY s.id",
    )
  ).map((r) => r.id);
  return { categories, splitIds, start: await snapshot() };
}

async function openCategories(all: number[]): Promise<number[]> {
  const open = await t.db.select<{ id: number }>(
    `SELECT id FROM accounts WHERE archived = 0 AND id IN (${all.join(",")}) ORDER BY id`,
  );
  return open.map((r) => r.id);
}

describe("category moves, merges and undos conserve the book", () => {
  it.each([1, 7, 42, 2026, 31337])("seed %i: invariants hold at every step", async (seed) => {
    const random = rng(seed);
    const { categories, splitIds, start } = await seedBook(random);
    const startFacts = await splitFacts();
    const startBalances = await balances();
    expect(await unbalanced()).toEqual([]);
    const undos: (CategoryMoveUndo | CategoryMergeUndo)[] = [];
    const kinds = { move: 0, merge: 0, undo: 0 };

    const check = async () => {
      expect(await unbalanced()).toEqual([]);
      expect(await splitFacts()).toEqual(startFacts);
      expect(await balances()).toEqual(startBalances);
    };

    for (let step = 0; step < 30; step += 1) {
      const open = await openCategories(categories);
      const roll = random();
      if (roll < 0.25 && undos.length > 0) {
        const undo = undos.pop() as CategoryMoveUndo | CategoryMergeUndo;
        const result =
          undo.kind === "move"
            ? await undoCategoryMove(t.repos, undo)
            : await undoCategoryMerge(t.repos, undo);
        expect(result.changed_since).toBe(0);
        kinds.undo += 1;
      } else if (roll < 0.65 || open.length < 3) {
        const count = 1 + Math.floor(random() * 5);
        const chosen = Array.from(
          { length: count },
          () => splitIds[Math.floor(random() * splitIds.length)],
        );
        const target = open[Math.floor(random() * open.length)];
        const result = await moveToCategory(t.repos, { splitIds: chosen }, target, {
          setPayeeDefaults: random() < 0.5,
        });
        undos.push(result.undo);
        kinds.move += 1;
      } else {
        const source = open[Math.floor(random() * open.length)];
        const targets = open.filter((id) => id !== source);
        const target = targets[Math.floor(random() * targets.length)];
        undos.push((await mergeCategories(t.repos, [source], target)).undo);
        kinds.merge += 1;
      }
      await check();
    }

    // The series really exercised all three operations.
    expect(kinds.move).toBeGreaterThan(0);
    expect(kinds.merge).toBeGreaterThan(0);
    expect(kinds.undo).toBeGreaterThan(0);

    while (undos.length > 0) {
      const undo = undos.pop() as CategoryMoveUndo | CategoryMergeUndo;
      if (undo.kind === "move") await undoCategoryMove(t.repos, undo);
      else await undoCategoryMerge(t.repos, undo);
      await check();
    }
    expect(await snapshot()).toEqual(start);
  });

  it("a merged category ends closed with all its splits on the target, and nothing else moves", async () => {
    const random = rng(99);
    const { categories, start } = await seedBook(random);
    const [source, target] = categories;
    const before = await t.db.select<{ id: number }>(
      "SELECT id FROM splits WHERE account_id = ? ORDER BY id",
      [source],
    );
    const targetBefore = await t.db.select<{ id: number }>(
      "SELECT id FROM splits WHERE account_id = ? ORDER BY id",
      [target],
    );

    await mergeCategories(t.repos, [source], target);

    const onTarget = await t.db.select<{ id: number }>(
      "SELECT id FROM splits WHERE account_id = ? ORDER BY id",
      [target],
    );
    expect(onTarget.map((r) => r.id).sort((a, b) => a - b)).toEqual(
      [...before, ...targetBefore].map((r) => r.id).sort((a, b) => a - b),
    );
    expect(await t.db.select("SELECT id FROM splits WHERE account_id = ?", [source])).toEqual([]);
    const after = await snapshot();
    expect(after.accounts.find((a) => a.id === source)?.archived).toBe(1);
    const untouched = (rows: Rows) =>
      rows.filter((r) => r.account_id !== source && r.account_id !== target);
    expect(untouched(after.splits)).toEqual(untouched(start.splits));
  });
});
