import { afterEach, describe, expect, it } from "vitest";
import { createBrokerageAccount, listExportPickerAccounts, selectForExport } from "../../src/core";
import type { Repositories } from "../../src/core";
import { investmentsExporter } from "../../src/modules/investments/export";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
afterEach(() => t?.close());

async function root(repos: Repositories, role: "root_asset" | "root_expense" | "root_income") {
  const a = await repos.ledger.getSystemAccount(role);
  return a!.id;
}

interface Fixture {
  repos: Repositories;
  checking: number;
  savings: number;
  card: number;
  food: number;
  salary: number;
}

async function fixture(modules: string[] = ["investments"]): Promise<Fixture> {
  t = openTestDb({ newBook: true, modules });
  const repos = t.repos;
  const asset = await root(repos, "root_asset");
  const expense = await root(repos, "root_expense");
  const income = await root(repos, "root_income");
  const liability = (await repos.ledger.getSystemAccount("root_liability"))!.id;
  const checking = (
    await repos.ledger.insertAccount({
      name: "Sample Checking",
      type: "ASSET",
      subtype: "bank",
      parent_id: asset,
    })
  ).id;
  const savings = (
    await repos.ledger.insertAccount({
      name: "Sample Savings",
      type: "ASSET",
      subtype: "savings",
      parent_id: asset,
    })
  ).id;
  const card = (
    await repos.ledger.insertAccount({
      name: "Sample Card",
      type: "LIABILITY",
      subtype: "credit_card",
      parent_id: liability,
    })
  ).id;
  const foodParent = (
    await repos.ledger.insertAccount({ name: "Food", type: "EXPENSE", parent_id: expense })
  ).id;
  const food = (
    await repos.ledger.insertAccount({ name: "Groceries", type: "EXPENSE", parent_id: foodParent })
  ).id;
  const salary = (
    await repos.ledger.insertAccount({ name: "Pay", type: "INCOME", parent_id: income })
  ).id;
  return { repos, checking, savings, card, food, salary };
}

async function tx(
  repos: Repositories,
  date: string,
  splits: [number, number][],
  extra: { memo?: string; check?: string } = {},
) {
  return repos.ledger.insertTransaction({
    date,
    memo: extra.memo ?? null,
    check_number: extra.check ?? null,
    splits: splits.map(([account_id, amount_cents]) => ({ account_id, amount_cents })),
  });
}

describe("selectForExport", () => {
  it("includes the date range inclusively and orders by date then id", async () => {
    const f = await fixture();
    await tx(f.repos, "2025-01-31", [
      [f.food, 100],
      [f.checking, -100],
    ]);
    const b = await tx(f.repos, "2025-02-01", [
      [f.food, 200],
      [f.checking, -200],
    ]);
    const a = await tx(f.repos, "2025-02-01", [
      [f.food, 300],
      [f.checking, -300],
    ]);
    const c = await tx(f.repos, "2025-02-28", [
      [f.food, 400],
      [f.checking, -400],
    ]);
    await tx(f.repos, "2025-03-01", [
      [f.food, 500],
      [f.checking, -500],
    ]);
    const sel = await selectForExport(f.repos, {
      from: "2025-02-01",
      to: "2025-02-28",
      accountIds: "all",
    });
    expect(sel.transactions.map((x) => x.id)).toEqual([b.id, a.id, c.id]);
  });

  it("exports only transactions that touch the chosen accounts, with all their splits", async () => {
    const f = await fixture();
    const own = await tx(
      f.repos,
      "2025-02-02",
      [
        [f.food, 1250],
        [f.checking, -1250],
      ],
      {
        memo: "weekly",
        check: "1001",
      },
    );
    await tx(f.repos, "2025-02-03", [
      [f.food, 999],
      [f.card, -999],
    ]);
    const sel = await selectForExport(f.repos, {
      from: "2025-02-01",
      to: "2025-02-28",
      accountIds: [f.checking],
    });
    expect(sel.transactions).toHaveLength(1);
    const x = sel.transactions[0];
    expect(x.id).toBe(own.id);
    expect(x.memo).toBe("weekly");
    expect(x.checkNumber).toBe("1001");
    expect(x.payee).toBe("");
    // Integer cents, signed, debit-positive.
    expect(x.splits.map((s) => [s.accountId, s.amountCents])).toEqual([
      [f.food, 1250],
      [f.checking, -1250],
    ]);
    const empty = await selectForExport(f.repos, {
      from: "2025-02-01",
      to: "2025-02-28",
      accountIds: [],
    });
    expect(empty.transactions).toEqual([]);
  });

  it("names split accounts outside the chosen set with their full path and kind", async () => {
    const f = await fixture();
    await tx(f.repos, "2025-02-02", [
      [f.food, 500],
      [f.checking, -500],
    ]);
    const sel = await selectForExport(f.repos, {
      from: "2025-02-01",
      to: "2025-02-28",
      accountIds: [f.checking],
    });
    const byId = new Map(sel.accounts.map((a) => [a.id, a]));
    expect(byId.get(f.food)).toMatchObject({
      name: "Food:Groceries",
      type: "EXPENSE",
      kind: "expense",
    });
    expect(byId.get(f.checking)).toMatchObject({ name: "Sample Checking", kind: "bank" });
    expect(byId.has(f.savings)).toBe(false);
  });

  it("lists a transfer between two chosen accounts once", async () => {
    const f = await fixture();
    await tx(f.repos, "2025-02-02", [
      [f.savings, 7000],
      [f.checking, -7000],
    ]);
    const sel = await selectForExport(f.repos, {
      from: "2025-02-01",
      to: "2025-02-28",
      accountIds: [f.checking, f.savings],
    });
    expect(sel.transactions).toHaveLength(1);
  });

  it("types accounts for the writers and includes archived accounts that carry splits", async () => {
    const f = await fixture();
    await tx(f.repos, "2025-02-02", [
      [f.card, 2000],
      [f.savings, -2000],
    ]);
    await tx(f.repos, "2025-02-03", [
      [f.checking, 9000],
      [f.salary, -9000],
    ]);
    await f.repos.ledger.archiveAccount(f.savings);
    const sel = await selectForExport(f.repos, {
      from: "2025-02-01",
      to: "2025-02-28",
      accountIds: "all",
    });
    const kinds = Object.fromEntries(sel.accounts.map((a) => [a.name, a.kind]));
    expect(kinds).toEqual({
      "Sample Card": "credit_card",
      "Sample Checking": "bank",
      "Sample Savings": "bank",
      Pay: "income",
    });
    expect(sel.accounts.find((a) => a.id === f.savings)?.archived).toBe(true);
    const picker = await listExportPickerAccounts(f.repos);
    expect(picker.map((a) => a.name)).toEqual(["Sample Card", "Sample Checking"]);
  });

  it("skips transactions touching a skipped account and counts them per account (D2)", async () => {
    const f = await fixture();
    await tx(f.repos, "2025-02-02", [
      [f.food, 100],
      [f.checking, -100],
    ]);
    await tx(f.repos, "2025-02-03", [
      [f.savings, 600],
      [f.checking, -600],
    ]);
    await tx(f.repos, "2025-02-04", [
      [f.savings, 700],
      [f.card, -700],
    ]);
    const sel = await selectForExport(
      f.repos,
      { from: "2025-02-01", to: "2025-02-28", accountIds: "all" },
      [{ id: f.savings, reason: "Test skip" }],
    );
    expect(sel.transactions).toHaveLength(1);
    expect(sel.skipped).toEqual([
      { kind: "account", id: f.savings, name: "Sample Savings", reason: "Test skip", count: 2 },
    ]);
    // A skipped account that was chosen is listed even when nothing was left out.
    const none = await selectForExport(
      f.repos,
      { from: "2030-01-01", to: "2030-01-31", accountIds: [f.savings] },
      [{ id: f.savings, reason: "Test skip" }],
    );
    expect(none.skipped).toEqual([
      { kind: "account", id: f.savings, name: "Sample Savings", reason: "Test skip", count: 0 },
    ]);
  });
});

describe("export skips for Investments", () => {
  async function withHoldings() {
    const f = await fixture();
    const { account, cash } = await createBrokerageAccount(f.repos, {
      name: "Sample Brokerage",
      kind: "brokerage",
    });
    const stock = await f.repos.commodities.create({
      kind: "stock",
      name: "Example Corp",
      symbol: "EXA",
    });
    const holding = await f.repos.ledger.insertAccount({
      name: "EXA",
      type: "ASSET",
      parent_id: account.id,
      commodity_id: stock.id,
    });
    await tx(f.repos, "2025-02-02", [
      [cash.id, 5000],
      [f.checking, -5000],
    ]);
    await tx(f.repos, "2025-02-03", [
      [holding.id, 100],
      [cash.id, -100],
    ]);
    await tx(f.repos, "2025-02-04", [
      [f.food, 100],
      [f.checking, -100],
    ]);
    return { f, account, cash, holding };
  }

  it("with Investments installed, the hook skips investment accounts and holdings are skipped by core", async () => {
    const { f, cash, holding } = await withHoldings();
    const request = { from: "2025-02-01", to: "2025-02-28", accountIds: "all" as const };
    const skips = (await investmentsExporter.skipAccounts?.(f.repos)) ?? [];
    expect(skips.map((s) => s.id)).toContain(cash.id);
    const sel = await selectForExport(f.repos, request, skips);
    expect(sel.transactions).toHaveLength(1);
    const reasons = Object.fromEntries(sel.skipped.map((s) => [s.id, [s.reason, s.count]]));
    expect(reasons[cash.id]).toEqual(["Investment account (not exported)", 2]);
    expect(reasons[holding.id]).toEqual(["Holding account (shares or metals, not exported)", 1]);
  });

  it("with Investments removed (no hook), holding accounts are still skipped", async () => {
    const { f, holding, cash } = await withHoldings();
    const sel = await selectForExport(f.repos, {
      from: "2025-02-01",
      to: "2025-02-28",
      accountIds: "all",
    });
    expect(sel.skipped.map((s) => s.id)).toEqual([holding.id]);
    expect(sel.transactions.map((x) => x.splits.map((s) => s.accountId))).not.toContainEqual(
      expect.arrayContaining([holding.id]),
    );
    // The cash account is a plain asset without the hook.
    expect(sel.accounts.some((a) => a.id === cash.id)).toBe(true);
  });

  it("the Investments skip query is empty in a book without the module schema", async () => {
    const f = await fixture([]);
    expect(await f.repos.investmentExportSkips.list()).toEqual([]);
  });
});
