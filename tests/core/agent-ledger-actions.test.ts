import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentToolContext } from "../../src/core";
import { createLedgerToolCatalog, executeLedgerAction, type LedgerAction } from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

const TODAY = "2026-03-15";
let t: TestDb;
beforeEach(() => {
  t = openTestDb();
});
afterEach(() => t.close());

const ctx = (): AgentToolContext => ({ repos: t.repos, today: TODAY, sqlTool: null });
async function prepare(name: string, args: Record<string, unknown>) {
  const tool = createLedgerToolCatalog().find((x) => x.spec.name === `ledger_prepare_${name}`)!;
  return tool.run(args, ctx());
}
async function ok(name: string, args: Record<string, unknown>) {
  const r = await prepare(name, args);
  if (!r.ok) throw new Error(`${name}: ${r.error.code} ${r.error.message}`);
  return r.data as unknown as {
    action: LedgerAction;
    summary: { title: string; lines: { label: string; value: string }[]; warnings: string[] };
  };
}
const count = async (table: string) =>
  (await t.db.select<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`))[0].n;

async function seed() {
  const checking = await t.repos.accounts.insert({ name: "Main Checking", kind: "checking" });
  const savings = await t.repos.accounts.insert({ name: "Rainy Savings", kind: "savings" });
  const root = (await t.repos.ledger.getSystemAccount("root_income"))!;
  const wages = await t.repos.ledger.insertAccount({
    name: "Wages",
    type: "INCOME",
    parent_id: root.id,
  });
  const payee = await t.repos.payees.insert({ name: "Corner Store" });
  const cat = await t.repos.categories.insert({ name: "Groceries" });
  return { checking, savings, wages, payee, cat };
}

describe("ledger_prepare_create_account", () => {
  it("prepares 123456 cents with the full path and writes nothing", async () => {
    const before = await count("accounts");
    const d = await ok("create_account", {
      name: "Northwind Rewards Card",
      parent: "Liabilities",
      subtype: "credit card",
      opening_balance: 1234.56,
    });
    expect(d.action).toMatchObject({
      kind: "create_account",
      openingCents: 123456,
      type: "LIABILITY",
    });
    expect(d.summary.lines[0].value).toBe("Liabilities:Northwind Rewards Card");
    expect(await count("accounts")).toBe(before);
    expect(await count("transactions")).toBe(0);
  });

  it("executes once: account and opening balance of 123456 cents; second run is refused", async () => {
    const d = await ok("create_account", {
      name: "Northwind Rewards Card",
      parent: "Liabilities",
      opening_balance: 1234.56,
    });
    const out = await executeLedgerAction(t.repos, d.action);
    expect(out.ok).toBe(true);
    const tx = await t.db.select<{ amount_cents: number }>(
      "SELECT amount_cents FROM splits WHERE account_id = ?",
      [(out as { accountId: number }).accountId],
    );
    expect(tx.map((s) => Math.abs(s.amount_cents))).toEqual([123456]);
    const again = await executeLedgerAction(t.repos, d.action);
    expect(again.ok).toBe(false);
    expect(await count("transactions")).toBe(1);
  });

  it("refuses closed parent, duplicate name, ambiguous parent, unknown parent", async () => {
    const { checking } = await seed();
    const a = await t.repos.ledger.insertAccount({
      name: "Old Bucket",
      type: "ASSET",
      parent_id: (await t.repos.ledger.getSystemAccount("root_asset"))!.id,
    });
    await t.repos.ledger.archiveAccount(a.id);
    expect(
      (await prepare("create_account", { name: "X", parent: "Old Bucket" })) as never,
    ).toMatchObject({
      error: { code: "closed_account" },
    });
    expect(
      await prepare("create_account", { name: "Main Checking", parent: "Assets" }),
    ).toMatchObject({
      error: { code: "already_exists" },
    });
    const root = (await t.repos.ledger.getSystemAccount("root_liability"))!;
    for (const p of ["A", "B"]) {
      const g = await t.repos.ledger.insertAccount({
        name: `Group ${p}`,
        type: "LIABILITY",
        parent_id: root.id,
      });
      await t.repos.ledger.insertAccount({ name: "Same", type: "LIABILITY", parent_id: g.id });
    }
    const amb = await prepare("create_account", { name: "Y", parent: "Same" });
    expect(amb).toMatchObject({ ok: false, error: { code: "ambiguous" } });
    expect(JSON.stringify(amb)).toContain("Group A");
    expect(await prepare("create_account", { name: "Y", parent: "Nope" })).toMatchObject({
      error: { code: "not_found" },
    });
    expect(checking.id).toBeGreaterThan(0);
  });

  it("refuses an opening balance on an equity parent and warns on a name used elsewhere", async () => {
    await seed();
    expect(
      await prepare("create_account", { name: "Z", parent: "Equity", opening_balance: 5 }),
    ).toMatchObject({ error: { code: "opening_balance_not_allowed" } });
    const d = await ok("create_account", { name: "Main Checking", parent: "Liabilities" });
    expect(d.summary.warnings.join(" ")).toContain("also exists");
  });

  it("removes the new account when the opening balance fails", async () => {
    const d = await ok("create_account", { name: "Temp", parent: "Assets", opening_balance: 10 });
    const broken = {
      ...t.repos,
      ledger: { ...t.repos.ledger, getSystemAccount: async () => null },
    } as typeof t.repos;
    const before = await count("accounts");
    const out = await executeLedgerAction(broken, d.action);
    expect(out.ok).toBe(false);
    expect(await count("accounts")).toBe(before);
  });
});

describe("ledger_prepare_add_transaction", () => {
  it("posts a payment, a deposit and a transfer as balanced integer-cent splits", async () => {
    const s = await seed();
    const pay = await ok("add_transaction", {
      kind: "payment",
      payee: "Corner Store",
      amount: 12.34,
      account: "Main Checking",
      category: "Groceries",
    });
    const dep = await ok("add_transaction", {
      kind: "deposit",
      payee: "Corner Store",
      amount: 100,
      account: "Main Checking",
      category: "Wages",
    });
    const xfer = await ok("add_transaction", {
      kind: "transfer",
      amount: 50.5,
      account: "Main Checking",
      to_account: "Rainy Savings",
    });
    expect(await count("transactions")).toBe(0);
    for (const d of [pay, dep, xfer])
      expect((await executeLedgerAction(t.repos, d.action)).ok).toBe(true);
    const rows = await t.db.select<{ account_id: number; amount_cents: number; n: number }>(
      "SELECT account_id, amount_cents, transaction_id AS n FROM splits ORDER BY transaction_id, id",
    );
    const byTx = new Map<number, [number, number][]>();
    for (const r of rows) byTx.set(r.n, [...(byTx.get(r.n) ?? []), [r.account_id, r.amount_cents]]);
    const sets = [...byTx.values()].map((v) => v.sort((a, b) => a[0] - b[0]));
    expect(
      sets
        .flat()
        .map((x) => Math.abs(x[1]))
        .sort((a, b) => a - b),
    ).toEqual([1234, 1234, 5050, 5050, 10000, 10000]);
    for (const v of sets) expect(v.reduce((n, x) => n + x[1], 0)).toBe(0);
    expect(rows.some((r) => r.account_id === s.wages.id && r.amount_cents === -10000)).toBe(true);
    expect(rows.some((r) => r.account_id === s.savings.id && r.amount_cents === 5050)).toBe(true);
    expect(rows.some((r) => r.account_id === s.cat.id && r.amount_cents === 1234)).toBe(true);
  });

  it("refuses transfers to the same, a closed or a holding account", async () => {
    const s = await seed();
    const same = await prepare("add_transaction", {
      kind: "transfer",
      amount: 5,
      account: "Main Checking",
      to_account: "Main Checking",
    });
    expect(same).toMatchObject({ ok: false, error: { code: "bad_args" } });
    await t.repos.accounts.archive(s.savings.id);
    expect(
      await prepare("add_transaction", {
        kind: "transfer",
        amount: 5,
        account: "Main Checking",
        to_account: "Rainy Savings",
      }),
    ).toMatchObject({ ok: false, error: { code: "closed_account" } });
    const root = (await t.repos.ledger.getSystemAccount("root_asset"))!;
    const commodity = await t.repos.commodities.create({
      kind: "stock",
      symbol: "ZZZ",
      name: "Invented Fund",
    });
    await t.repos.ledger.insertAccount({
      name: "Fund Holding",
      type: "ASSET",
      parent_id: root.id,
      commodity_id: commodity.id,
    });
    const holding = await prepare("add_transaction", {
      kind: "transfer",
      amount: 5,
      account: "Main Checking",
      to_account: "Fund Holding",
    });
    expect(holding).toMatchObject({ ok: false, error: { code: "bad_args" } });
  });

  it("warns about a similar transaction two days apart", async () => {
    await seed();
    const first = await ok("add_transaction", {
      kind: "payment",
      payee: "Corner Store",
      amount: 20,
      account: "Main Checking",
      date: "2026-03-10",
    });
    await executeLedgerAction(t.repos, first.action);
    const second = await ok("add_transaction", {
      kind: "payment",
      payee: "Corner Store",
      amount: 20,
      account: "Main Checking",
      date: "2026-03-12",
    });
    expect(second.summary.warnings.join(" ")).toContain("already in the book");
  });
});
