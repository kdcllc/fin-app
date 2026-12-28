import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentToolContext } from "../../src/core";
import {
  ALLOWED_SUBTYPES,
  createLedgerToolCatalog,
  executeLedgerAction,
  isLedgerWriteRequest,
  type LedgerAction,
} from "../../src/core";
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

describe("fallback account checks", () => {
  it("a closed usual account asks instead of proposing", async () => {
    const s = await seed();
    await t.repos.payees.update(s.payee.id, { default_account_id: s.savings.id });
    await t.repos.accounts.archive(s.savings.id);
    const r = await prepare("add_transaction", {
      kind: "payment",
      payee: "Corner Store",
      amount: 9,
    });
    expect(r).toMatchObject({ ok: false, error: { code: "needs_input" } });
    expect(JSON.stringify(r)).toContain("is closed");
  });

  it("a holding usual account asks instead of proposing", async () => {
    const s = await seed();
    const root = (await t.repos.ledger.getSystemAccount("root_asset"))!;
    const commodity = await t.repos.commodities.create({
      kind: "stock",
      symbol: "ZZZ",
      name: "Invented Fund",
    });
    const holding = await t.repos.ledger.insertAccount({
      name: "Fund Holding",
      type: "ASSET",
      parent_id: root.id,
      commodity_id: commodity.id,
    });
    await t.repos.payees.update(s.payee.id, { default_account_id: holding.id });
    const r = await prepare("add_transaction", {
      kind: "payment",
      payee: "Corner Store",
      amount: 9,
    });
    expect(r).toMatchObject({ ok: false, error: { code: "needs_input" } });
    expect(JSON.stringify(r)).toContain("holding account");
  });

  it("an open usual account is still used", async () => {
    const s = await seed();
    await t.repos.payees.update(s.payee.id, { default_account_id: s.savings.id });
    const d = await ok("add_transaction", { kind: "payment", payee: "Corner Store", amount: 9 });
    expect((d.action as { accountId: number }).accountId).toBe(s.savings.id);
  });
});

describe("deposit income account", () => {
  it("prefills the payee's most-used income account and says so on the card", async () => {
    const s = await seed();
    const root = (await t.repos.ledger.getSystemAccount("root_income"))!;
    const gifts = await t.repos.ledger.insertAccount({
      name: "Gifts",
      type: "INCOME",
      parent_id: root.id,
    });
    const dep = (income: number) => ({
      kind: "deposit",
      payee: "Corner Store",
      amount: 10,
      account: "Main Checking",
      category: income === gifts.id ? "Gifts" : "Wages",
    });
    for (const [income, date] of [
      [s.wages.id, "2026-01-01"],
      [s.wages.id, "2026-01-08"],
      [gifts.id, "2026-01-20"],
    ] as const) {
      const d = await ok("add_transaction", { ...dep(income), date });
      await executeLedgerAction(t.repos, d.action);
    }
    const before = await count("transactions");
    const d = await ok("add_transaction", {
      kind: "deposit",
      payee: "Corner Store",
      amount: 33,
      account: "Main Checking",
    });
    expect((d.action as { categoryId: number }).categoryId).toBe(s.wages.id);
    expect(d.summary.lines.find((l) => l.label === "Income account")?.value).toBe(
      "Wages, usual for this payee",
    );
    expect(await count("transactions")).toBe(before);
  });

  it("still asks when the payee has no deposit history", async () => {
    await seed();
    expect(
      await prepare("add_transaction", {
        kind: "deposit",
        payee: "Corner Store",
        amount: 5,
        account: "Main Checking",
      }),
    ).toMatchObject({ ok: false, error: { code: "needs_input" } });
  });
});

describe("create_account name and subtype checks", () => {
  it("refuses a ':' in the name and creates nothing", async () => {
    const before = await count("accounts");
    const r = await prepare("create_account", { name: "A:B", parent: "Assets" });
    expect(r).toMatchObject({ ok: false, error: { code: "needs_input" } });
    expect(JSON.stringify(r)).toContain("separates account levels");
    expect(await count("accounts")).toBe(before);
  });

  it("refuses a subtype that does not fit the kind and lists the allowed ones", async () => {
    const before = await count("accounts");
    const r = await prepare("create_account", {
      name: "Odd One",
      parent: "Liabilities",
      subtype: "checking",
    });
    expect(r).toMatchObject({ ok: false, error: { code: "needs_input" } });
    expect(JSON.stringify(r)).toContain("credit card, loan");
    const r2 = await prepare("create_account", {
      name: "Odd Two",
      parent: "Assets",
      subtype: "credit card",
    });
    expect(r2).toMatchObject({ ok: false, error: { code: "needs_input" } });
    expect(JSON.stringify(r2)).toContain("checking / bank, cash, savings");
    expect(await count("accounts")).toBe(before);
  });

  it("accepts one valid subtype per kind from the shared table", async () => {
    for (const [parent, subtype] of [
      ["Assets", "savings"],
      ["Liabilities", "loan"],
    ] as const) {
      const d = await ok("create_account", { name: `New ${subtype}`, parent, subtype });
      expect(d.action).toMatchObject({ kind: "create_account" });
    }
    expect(ALLOWED_SUBTYPES.ASSET).toEqual(["bank", "cash", "savings"]);
    expect(ALLOWED_SUBTYPES.LIABILITY).toEqual(["credit_card", "loan"]);
    expect(ALLOWED_SUBTYPES.EXPENSE).toBeUndefined();
  });
});

describe("executeLedgerAction with a claim key", () => {
  it("runs one add_transaction twice and writes one transaction", async () => {
    const s = await seed();
    const d = await ok("add_transaction", {
      kind: "payment",
      payee: "Corner Store",
      amount: 12.5,
      account: "Main Checking",
      category: "Groceries",
    });
    const [a, b] = await Promise.all([
      executeLedgerAction(t.repos, d.action, "call-1"),
      executeLedgerAction(t.repos, d.action, "call-1"),
    ]);
    const c = await executeLedgerAction(t.repos, d.action, "call-1");
    expect(a.ok).toBe(true);
    expect(b).toEqual(a);
    expect(c).toEqual(a);
    expect(await count("transactions")).toBe(1);
    expect(s.cat.id).toBeGreaterThan(0);
  });
});

describe("isLedgerWriteRequest", () => {
  const none: never[] = [];
  it.each([
    "Add a $20 payment to Corner Store",
    "I paid the water bill",
    "CREATE a savings account",
    "Record a deposit from the market",
    "I bought lunch for 12 dollars",
    "transfer 50 to savings",
    "Please open a new account called Trips",
    "Set up a credit card",
    "deposited my check today",
    "Make a payment of $80 to Example Gas",
    "Log a $40 payment to Acme Power today",
    "Move $100 from checking to savings",
    "Make a new savings account under Assets",
    "Can you enter the deposits from today",
    "I received $500 from Sample Corp",
    "Could you put $45 toward Example Phone?",
  ])("is true for %s", (q) => expect(isLedgerWriteRequest(q, none)).toBe(true));

  it.each([
    "What did I spend on groceries last month?",
    "Show my balance",
    "List the biggest transactions this year",
    "Which payees have unusual amounts?",
    "How does the budget report work?",
    "Compare March and April income",
    "How much did I spend over $50 last month?",
    "Show payments above $100",
  ])("is false for %s", (q) => expect(isLedgerWriteRequest(q, none)).toBe(false));

  it("is true for a follow-up to a ledger tool call, false after another tool", () => {
    const after = (name: string) => [
      { role: "user" },
      { role: "assistant", toolCalls: [{ name }] },
    ];
    expect(isLedgerWriteRequest("the checking one", after("ledger_prepare_add_transaction"))).toBe(
      true,
    );
    expect(isLedgerWriteRequest("the checking one", after("sum_by"))).toBe(false);
  });
});
