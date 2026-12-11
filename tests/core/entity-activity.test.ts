import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ValidationError,
  createTransfer,
  listActivityYears,
  listEntityActivity,
  periodBounds,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let acme: number;
let idle: number;
let food: number;
let fun: number;

beforeEach(async () => {
  t = openTestDb();
  const checking = (await t.repos.accounts.insert({ name: "Checking", kind: "checking" })).id;
  const savings = (await t.repos.accounts.insert({ name: "Savings", kind: "savings" })).id;
  acme = (await t.repos.payees.insert({ name: "Acme" })).id;
  idle = (await t.repos.payees.insert({ name: "Idle" })).id;
  food = (await t.repos.categories.insert({ name: "Food" })).id;
  fun = (await t.repos.categories.insert({ name: "Fun" })).id;
  const pay = (date: string, cents: number, category: number) =>
    t.repos.payments.insert({
      payee_id: acme,
      account_id: checking,
      category_id: category,
      date,
      amount_cents: cents,
      source: "manual",
    });
  await pay("2026-01-10", 1000, food);
  await pay("2026-03-05", 2050, food);
  await pay("2025-06-01", 700, fun);
  await createTransfer(t.repos.ledger, {
    date: "2026-02-01",
    fromAccountId: checking,
    toAccountId: savings,
    amount_cents: 5000,
  });
});
afterEach(() => t.close());

describe("periodBounds", () => {
  it("maps each period kind", () => {
    expect(periodBounds({ kind: "year", year: 2026 })).toEqual({
      from: "2026-01-01",
      to: "2026-12-31",
    });
    expect(periodBounds({ kind: "range", from: "2026-02-01", to: "2026-03-01" })).toEqual({
      from: "2026-02-01",
      to: "2026-03-01",
    });
    expect(periodBounds({ kind: "all" })).toEqual({ from: null, to: null });
  });
});

describe("listEntityActivity", () => {
  it("summarizes a year", async () => {
    const r = await listEntityActivity(t.repos, { kind: "year", year: 2026 });
    expect(r.from).toBe("2026-01-01");
    expect(r.payees).toEqual([{ id: acme, txCount: 2, totalCents: 3050, lastDate: "2026-03-05" }]);
    expect(r.categories).toEqual([
      { id: food, txCount: 2, totalCents: 3050, lastDate: "2026-03-05" },
    ]);
  });

  it("summarizes all time, excluding transfer-only transactions from categories", async () => {
    const r = await listEntityActivity(t.repos, { kind: "all" });
    expect(r.from).toBeNull();
    expect(r.payees).toEqual([{ id: acme, txCount: 3, totalCents: 3750, lastDate: "2026-03-05" }]);
    expect(r.categories.map((c) => c.id).sort()).toEqual([food, fun].sort());
    expect(r.categories.find((c) => c.id === fun)).toEqual({
      id: fun,
      txCount: 1,
      totalCents: 700,
      lastDate: "2025-06-01",
    });
    expect(r.payees.find((p) => p.id === idle)).toBeUndefined();
  });

  it("summarizes a range inclusively", async () => {
    const r = await listEntityActivity(t.repos, {
      kind: "range",
      from: "2026-01-10",
      to: "2026-01-10",
    });
    expect(r.payees).toEqual([{ id: acme, txCount: 1, totalCents: 1000, lastDate: "2026-01-10" }]);
    const none = await listEntityActivity(t.repos, { kind: "year", year: 2020 });
    expect(none.payees).toEqual([]);
    expect(none.categories).toEqual([]);
  });

  it("uses at most 2 SQL statements", async () => {
    const before = t.calls.length;
    await listEntityActivity(t.repos, { kind: "all" });
    expect(t.calls.length - before).toBeLessThanOrEqual(2);
  });

  it("rejects invalid periods", async () => {
    const bad = [
      { kind: "year", year: 1899 },
      { kind: "year", year: 2201 },
      { kind: "year", year: 2026.5 },
      { kind: "range", from: "2026-02-30", to: "2026-03-01" },
      { kind: "range", from: "2026-01-01", to: "nope" },
      { kind: "range", from: "2026-03-02", to: "2026-03-01" },
    ] as const;
    for (const period of bad) {
      await expect(listEntityActivity(t.repos, period)).rejects.toBeInstanceOf(ValidationError);
    }
  });
});

describe("listActivityYears", () => {
  it("returns distinct years descending", async () => {
    expect(await listActivityYears(t.repos)).toEqual([2026, 2025]);
  });

  it("returns [] for an empty book", async () => {
    const e = openTestDb();
    expect(await listActivityYears(e.repos)).toEqual([]);
    e.close();
  });
});
