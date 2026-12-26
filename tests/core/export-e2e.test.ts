/**
 * End-to-end export tests over one small invented book: QIF, IIF (with and without Business) and
 * the QuickBooks Online CSV, written through the Export page's own `runExport` with the installed
 * modules' hooks. Golden files live in tests/fixtures/export/ (invented data only).
 * Set UPDATE_GOLDEN=1 to rewrite them after an intended change.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  archiveCustomer,
  createBrokerageAccount,
  createBusiness,
  createCustomer,
  type ExportFormat,
  type ExportRequest,
  type Repositories,
} from "../../src/core";
import { BUILT_IN_MODULES } from "../../src/modules/built-in";
import { exporters, installedOnly } from "../../src/modules/registry";
import { runExport, type ExportKind } from "../../src/pages/export/export-run";
import { openTestDb, type TestDb } from "../support/test-db";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "../fixtures/export");
const YEAR: ExportRequest = { from: "2025-01-01", to: "2025-12-31", accountIds: "all" };

let t: TestDb;
let repos: Repositories;
const id: Record<string, number> = {};

async function payee(name: string): Promise<number> {
  return (await repos.payees.insert({ name })).id;
}

async function post(
  date: string,
  splits: [string, number][],
  extra: { payee?: string; check?: string; memo?: string } = {},
) {
  return repos.ledger.insertTransaction({
    date,
    payee_id: extra.payee ? await payee(extra.payee) : null,
    memo: extra.memo ?? null,
    check_number: extra.check ?? null,
    splits: splits.map(([key, amount_cents]) => ({ account_id: id[key], amount_cents })),
  });
}

beforeEach(async () => {
  t = openTestDb({ newBook: true, modules: ["business", "investments"] });
  repos = t.repos;
  const root = async (k: "root_asset" | "root_liability" | "root_expense" | "root_income") =>
    (await repos.ledger.getSystemAccount(k))!.id;
  const [asset, liability, expense, income] = await Promise.all([
    root("root_asset"),
    root("root_liability"),
    root("root_expense"),
    root("root_income"),
  ]);
  const add = async (
    key: string,
    name: string,
    type: "ASSET" | "LIABILITY" | "INCOME" | "EXPENSE",
    parent_id: number,
    subtype?: string,
  ) => {
    id[key] = (
      await repos.ledger.insertAccount({
        name,
        type,
        parent_id,
        ...(subtype ? { subtype } : {}),
      } as Parameters<typeof repos.ledger.insertAccount>[0])
    ).id;
  };
  await add("checking", "Sample Checking", "ASSET", asset, "bank");
  await add("savings", "Sample Savings", "ASSET", asset, "savings");
  await add("card", "Sample Card", "LIABILITY", liability, "credit_card");
  await add("salary", "Salary", "INCOME", income);
  await add("groceries", "Groceries", "EXPENSE", expense);
  await add("fuel", "Fuel", "EXPENSE", expense);
  await add("rent", "Rent", "EXPENSE", expense);

  const brokerage = await createBrokerageAccount(repos, {
    name: "Sample Brokerage",
    kind: "brokerage",
  });
  id.cash = brokerage.cash.id;
  const stock = await repos.commodities.create({
    kind: "stock",
    name: "Example Corp",
    symbol: "EXA",
  });
  id.holding = (
    await repos.ledger.insertAccount({
      name: "EXA",
      type: "ASSET",
      parent_id: brokerage.account.id,
      commodity_id: stock.id,
    })
  ).id;

  // Out of range.
  await post("2024-12-31", [
    ["groceries", 700],
    ["checking", -700],
  ]);
  await post("2026-01-02", [
    ["groceries", 900],
    ["checking", -900],
  ]);
  // In range: 6 exported, 2 skipped (brokerage cash and holding).
  await post(
    "2025-01-05",
    [
      ["checking", 300000],
      ["salary", -300000],
    ],
    { payee: "Example Employer", memo: "January pay" },
  );
  await post(
    "2025-01-10",
    [
      ["groceries", 4500],
      ["card", -4500],
    ],
    { payee: "Corner Market" },
  );
  await post(
    "2025-02-01",
    [
      ["savings", 50000],
      ["checking", -50000],
    ],
    { memo: "Move to savings" },
  );
  await post(
    "2025-02-03",
    [
      ["rent", 120000],
      ["checking", -120000],
    ],
    { payee: "Example Landlord", check: "1042" },
  );
  await post(
    "2025-03-04",
    [
      ["groceries", 3000],
      ["fuel", 2000],
      ["checking", -5000],
    ],
    { payee: "Big Store" },
  );
  await post("2025-04-01", [
    ["cash", 10000],
    ["checking", -10000],
  ]);
  await post("2025-04-02", [
    ["holding", 500],
    ["cash", -500],
  ]);
  await post(
    "2025-05-01",
    [
      ["card", 4500],
      ["checking", -4500],
    ],
    { memo: "Card payment" },
  );

  const b = await createBusiness(repos, { name: "Sample Studio" });
  await createCustomer(repos, { business_id: b.id, name: "Alpha Customer" });
  await createCustomer(repos, {
    business_id: b.id,
    name: "Beta Customer",
    billing_emails: "beta@example.test",
  });
  const old = await createCustomer(repos, { business_id: b.id, name: "Retired Customer" });
  await archiveCustomer(repos, old.id, true);
});

afterEach(() => t.close());

function hooksFor(installed: string[]) {
  return exporters(installedOnly(BUILT_IN_MODULES, new Set(installed)));
}

async function runKind(kind: ExportKind, installed: string[], csvAccountId?: number) {
  const writes: { text: string; format: ExportFormat }[] = [];
  const result = await runExport({
    repos,
    kind,
    request: YEAR,
    hooks: hooksFor(installed),
    csvAccountId,
    pickSavePath: async (name) => `/tmp/out/${name}`,
    writeFile: async (_p, text, format) => {
      writes.push({ text, format });
    },
  });
  if (result.status !== "saved") throw new Error(`export ${result.status}`);
  return { result, text: writes[0].text };
}

// --- independent ledger view (raw SQL in the test DB; the writers are not involved) ---

async function ledgerChange(): Promise<Map<string, number>> {
  const names = new Map((await repos.exportData.listAccounts()).map((a) => [a.id, a.name]));
  const skippedIds = [id.cash, id.holding];
  const rows = await t.db.select<{ account_id: number; amount_cents: number; skipped: number }>(
    `SELECT s.account_id, s.amount_cents,
            EXISTS (SELECT 1 FROM splits k WHERE k.transaction_id = s.transaction_id
                    AND k.account_id IN (${skippedIds.join(",")})) AS skipped
       FROM splits s JOIN transactions x ON x.id = s.transaction_id
      WHERE x.date >= ? AND x.date <= ?`,
    [YEAR.from, YEAR.to],
  );
  const out = new Map<string, number>();
  for (const r of rows) {
    if (r.skipped) continue; // left out of the export: the ledger change minus the skipped transactions
    const n = names.get(r.account_id)!;
    out.set(n, (out.get(n) ?? 0) + r.amount_cents);
  }
  return out;
}

async function skippedTxCount(): Promise<number> {
  const rows = await t.db.select<{ n: number }>(
    `SELECT COUNT(DISTINCT s.transaction_id) AS n FROM splits s JOIN transactions x ON x.id = s.transaction_id
      WHERE x.date >= ? AND x.date <= ? AND s.account_id IN (?, ?)`,
    [YEAR.from, YEAR.to, id.cash, id.holding],
  );
  return rows[0].n;
}

function cents(text: string): number {
  const m = /^(-?)(\d+)\.(\d{2})$/.exec(text);
  if (!m) throw new Error(`not an amount: ${text}`);
  return (m[1] ? -1 : 1) * (Number(m[2]) * 100 + Number(m[3]));
}

function add(map: Map<string, number>, name: string, amount: number) {
  map.set(name, (map.get(name) ?? 0) + amount);
}

/** Rebuilds each account's change from the QIF: the home side by T, the counter side by L or S/$. */
function qifTotals(text: string): { totals: Map<string, number>; txCount: number } {
  const totals = new Map<string, number>();
  let txCount = 0;
  let home = "";
  let inTx = false;
  let amount = 0;
  let single: string | null = null;
  let lastS = "";
  const label = (l: string) => l.replace(/^\[(.*)\]$/, "$1");
  for (const line of text.split("\n")) {
    if (line.startsWith("!Type:") && line !== "!Type:Cat") {
      inTx = true;
    } else if (line.startsWith("!")) {
      inTx = false;
    } else if (!inTx) {
      if (line.startsWith("N")) home = line.slice(1);
    } else if (line.startsWith("D")) {
      single = null;
      amount = 0;
    } else if (line.startsWith("T")) {
      amount = cents(line.slice(1));
      add(totals, home, amount);
      txCount++;
    } else if (line.startsWith("L")) {
      single = label(line.slice(1));
    } else if (line.startsWith("S")) {
      lastS = label(line.slice(1));
    } else if (line.startsWith("$")) {
      add(totals, lastS, -cents(line.slice(1)));
    } else if (line === "^" && single !== null) {
      add(totals, single, -amount);
    }
  }
  return { totals, txCount };
}

interface IifGroup {
  rows: string[][];
}

function iifParse(text: string) {
  const lines = text.split("\r\n");
  expect(lines.at(-1)).toBe("");
  const rows = lines.slice(0, -1).map((l) => l.split("\t"));
  const groups: IifGroup[] = [];
  let cur: IifGroup | null = null;
  for (const r of rows) {
    if (r[0] === "TRNS") {
      cur = { rows: [r] };
      groups.push(cur);
    } else if (r[0] === "SPL") cur?.rows.push(r);
  }
  const totals = new Map<string, number>();
  for (const g of groups) for (const r of g.rows) add(totals, r[3], cents(r[4]));
  return { rows, groups, totals };
}

function expectTotals(actual: Map<string, number>, expected: Map<string, number>) {
  const clean = (m: Map<string, number>) =>
    Object.fromEntries([...m].filter(([, v]) => v !== 0).sort(([a], [b]) => a.localeCompare(b)));
  expect(clean(actual)).toEqual(clean(expected));
}

function golden(name: string, actual: string) {
  const file = join(FIXTURES, name);
  if (process.env.UPDATE_GOLDEN === "1") {
    writeFileSync(file, actual.replace(/\r\n/g, "\n"));
  }
  const expected = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
  expect(actual.replace(/\r\n/g, "\n")).toBe(expected);
}

const BOTH = ["business", "investments"];

describe("export end to end", () => {
  it("precondition: the book has the expected in-range, out-of-range and skipped transactions", async () => {
    expect(await skippedTxCount()).toBe(2);
    const rows = await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM transactions");
    expect(rows[0].n).toBe(10);
  });

  it("QIF: each transaction once, transfers not doubled, skipped listed, totals match the ledger", async () => {
    const { result, text } = await runKind("qif", BOTH);
    expect(result.transactions).toBe(6);
    const { totals, txCount } = qifTotals(text);
    expect(txCount).toBe(6);
    expectTotals(totals, await ledgerChange());
    // The savings transfer is written once, under the register account that sorts first.
    expect(text.match(/^PExample Employer$/gm)).toHaveLength(1);
    expect(text.match(/^MMove to savings$/gm)).toHaveLength(1);
    expect(text).not.toContain("EXA");
    expect(text).not.toContain("Sample Brokerage");
    const counts = Object.fromEntries(result.skipped.map((s) => [s.id, s.count]));
    expect(counts[id.cash]).toBe(2);
    expect(counts[id.holding]).toBe(1);
    expect(result.skipped).toHaveLength(2);
    expect(await skippedTxCount()).toBe(2);
    golden("year.qif", text);
  });

  it("IIF with Business: accounts, active customers only, balanced groups, totals match the ledger", async () => {
    const { result, text } = await runKind("iif", BOTH);
    expect(text.replace(/\r\n/g, "")).not.toContain("\n");
    expect(text.split("\n").every((l, i, a) => i === a.length - 1 || l.endsWith("\r"))).toBe(true);
    expect(text.startsWith("!ACCNT\tNAME\tACCNTTYPE\r\n")).toBe(true);
    const { rows, groups, totals } = iifParse(text);
    expect(rows.some((r) => r[0] === "ACCNT" && r[1] === "Sample Checking")).toBe(true);
    const cust = rows.filter((r) => r[0] === "CUST").map((r) => r[1]);
    expect(cust).toEqual(["Alpha Customer", "Beta Customer"]);
    expect(rows.findIndex((r) => r[0] === "!CUST")).toBeGreaterThan(
      rows.findIndex((r) => r[0] === "ACCNT"),
    );
    expect(groups).toHaveLength(6);
    for (const g of groups) {
      expect(g.rows.reduce((sum, r) => sum + cents(r[4]), 0)).toBe(0);
    }
    // Deposits (the salary) are included.
    expect(groups.some((g) => g.rows[0][1] === "DEPOSIT")).toBe(true);
    expect(groups.some((g) => g.rows[0][1] === "CHECK" && g.rows[0][5] === "1042")).toBe(true);
    expectTotals(totals, await ledgerChange());
    expect(result.notes).toContain("2 customers exported");
    expect(result.skipped).toHaveLength(2);
    golden("year.iif", text);
  });

  it("IIF without Business: no customer list; the holding account is still skipped", async () => {
    const { result, text } = await runKind("iif", ["investments"]);
    expect(text).not.toContain("!CUST");
    expect(result.skipped.some((s) => s.id === id.holding && s.count === 1)).toBe(true);
    expect(text).not.toContain("EXA");
    expect(iifParse(text).groups).toHaveLength(6);
    // With neither module installed only the holding account is skipped; brokerage cash is exported.
    const bare = await runKind("iif", []);
    expect(bare.text).not.toContain("!CUST");
    expect(bare.result.skipped.map((s) => s.id)).toEqual([id.holding]);
    expect(bare.text).not.toContain("EXA");
    expect(bare.result.transactions).toBe(7);
  });

  it("QuickBooks Online CSV: one row per checking split in range, signs from the account's view", async () => {
    const { result, text } = await runKind("csv", BOTH, id.checking);
    expect(result.transactions).toBe(6);
    const lines = text.split("\r\n");
    expect(lines[0]).toBe("Date,Description,Amount");
    expect(lines.at(-1)).toBe("");
    expect(lines.slice(1, -1)).toEqual([
      "01/05/2025,Example Employer,3000.00",
      "02/01/2025,Move to savings,-500.00",
      "02/03/2025,Example Landlord,-1200.00",
      "03/04/2025,Big Store,-50.00",
      "05/01/2025,Card payment,-45.00",
    ]);
    // Cross-check the count against the ledger: checking splits in range, minus the skipped ones.
    const rows = await t.db.select<{ n: number }>(
      `SELECT COUNT(*) AS n FROM splits s JOIN transactions x ON x.id = s.transaction_id
        WHERE s.account_id = ? AND x.date >= ? AND x.date <= ?
          AND NOT EXISTS (SELECT 1 FROM splits k WHERE k.transaction_id = s.transaction_id AND k.account_id IN (?, ?))`,
      [id.checking, YEAR.from, YEAR.to, id.cash, id.holding],
    );
    expect(lines.length - 2).toBe(rows[0].n);
  });
});
