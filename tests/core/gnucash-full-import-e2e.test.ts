/**
 * Full GnuCash import, end to end (goal gnucash-full-import, task 07): the
 * reviewed golden reader output drives plan -> commit through the real core on an
 * in-memory book that already holds payments. All data is placeholder fixture data.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  commitFullGnucashImport,
  mappingStatus,
  planFullGnucashImport,
  summarizeFullImport,
  type GnucashAccount,
  runReportQuery,
  type FullImportPlan,
  type GnucashBook,
  type LedgerAccount,
  type Payment,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

const GOLDEN_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../fixtures/gnucash/full-book-output.json",
);

/** A fresh deep copy of the golden book (tests never share mutable state). */
function golden(): GnucashBook {
  return JSON.parse(readFileSync(GOLDEN_PATH, "utf8")) as GnucashBook;
}

/** Account guid a0...0<hex>. */
function A(hex: string): string {
  return `a${hex.padStart(31, "0")}`;
}
/** Transaction guid e0...0<hex>. */
function E(hex: string): string {
  return `e${hex.padStart(31, "0")}`;
}

const CHECKING = A("2");
const SAVINGS = A("4");
const VISA = A("7");
const ELECTRIC = A("d");
const GROCERIES = A("e");
const MISC = A("10");
const REFUNDS = A("11");
const OPENING = A("13");
const BROKERAGE = A("5");
const EURO = A("14");
const TOP_LEVEL: Record<string, string> = {
  [A("1")]: "root_asset",
  [A("6")]: "root_liability",
  [A("9")]: "root_income",
  [A("b")]: "root_expense",
  [A("12")]: "root_equity",
};

const ELECTRIC_FEB = E("d");
const GROCERY_MAR = E("e");

const RECONCILE_EXPECTED: Record<string, string> = { n: "n", c: "c", y: "y", f: "y", v: "n" };

let t: TestDb;

beforeEach(() => {
  t = openTestDb();
});

afterEach(() => {
  t.close();
});

// ---------------------------------------------------------------------------
// Seeding (R1)
// ---------------------------------------------------------------------------

interface Seed {
  checkingId: number;
  electricId: number;
  groceriesId: number;
  visaId: number;
  xlsxPayment: Payment;
  manualPayment: Payment;
  visaBill: Payment;
}

async function seed(): Promise<Seed> {
  const checking = await t.repos.accounts.insert({ name: "Checking", kind: "checking" });
  await t.repos.ledger.updateAccount(checking.id, { gnucash_guid: CHECKING });
  const electric = await t.repos.categories.insert({ name: "Electric" });
  await t.repos.ledger.updateAccount(electric.id, { gnucash_guid: ELECTRIC });
  const groceries = await t.repos.categories.insert({ name: "Groceries" });
  const hardware = await t.repos.categories.insert({ name: "Hardware" });
  const visa = await t.repos.accounts.insert({ name: "Visa", kind: "credit", last4: "4417" });
  const power = await t.repos.payees.insert({ name: "Power Co" });
  const grocer = await t.repos.payees.insert({ name: "Corner Grocer" });
  const xlsxPayment = await t.repos.payments.insert({
    payee_id: power.id,
    account_id: checking.id,
    category_id: electric.id,
    date: "2026-02-13",
    amount_cents: 4567,
    source: "xlsx",
    source_sheet: "2026",
    source_row: 2,
    source_col: 3,
    occurrence_index: 1,
  });
  const manualPayment = await t.repos.payments.insert({
    payee_id: grocer.id,
    account_id: checking.id,
    category_id: hardware.id,
    date: "2026-04-01",
    amount_cents: 1234,
    source: "manual",
  });
  const visaBill = await t.repos.payments.insert({
    payee_id: grocer.id,
    account_id: visa.id,
    category_id: groceries.id,
    date: "2026-03-04",
    amount_cents: 2345,
    source: "manual",
  });
  return {
    checkingId: checking.id,
    electricId: electric.id,
    groceriesId: groceries.id,
    visaId: visa.id,
    xlsxPayment,
    manualPayment,
    visaBill,
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function tableNames(): Promise<string[]> {
  const rows = await t.db.select<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  );
  return rows.map((row) => row.name);
}

async function snapshot(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const name of await tableNames()) {
    const [row] = await t.db.select<{ n: number }>(`SELECT COUNT(*) AS n FROM "${name}"`);
    out[name] = row.n;
  }
  return out;
}

async function expenseSplitCount(amountCents: number): Promise<number> {
  const [row] = await t.db.select<{ n: number }>(
    `SELECT COUNT(*) AS n FROM splits s JOIN accounts a ON a.id = s.account_id
     WHERE a.type = 'EXPENSE' AND s.amount_cents = ?`,
    [amountCents],
  );
  return row.n;
}

async function linkRow(guid: string): Promise<number | null> {
  const rows = await t.db.select<{ transaction_id: number }>(
    "SELECT transaction_id FROM gnucash_import_links WHERE txn_guid = ?",
    [guid],
  );
  return rows.length === 0 ? null : rows[0].transaction_id;
}

function planOf(plan: FullImportPlan, guid: string) {
  const found = plan.accounts.find((account) => account.guid === guid);
  if (found === undefined) throw new Error(`no account plan for ${guid}`);
  return found;
}

async function accountByGuid(guid: string): Promise<LedgerAccount> {
  const found = (await t.repos.ledger.listAccounts()).find((a) => a.gnucash_guid === guid);
  if (found === undefined) throw new Error(`no ledger account holds ${guid}`);
  return found;
}

async function balances(): Promise<Map<number, number>> {
  const rows = await t.repos.ledger.sumSplitsByAccount();
  return new Map(rows.map((row) => [row.account_id, row.balance_cents]));
}

const LINK_ALL = { overlapActions: {} };

// ---------------------------------------------------------------------------
// R2 — plan accounting
// ---------------------------------------------------------------------------

describe("R2 plan accounting over the golden book", () => {
  it("plans every account once and routes every transaction and skipped item exactly once", async () => {
    await seed();
    const book = golden();
    const plan = await planFullGnucashImport(t.repos, book);

    const expectedGuids = book.accounts
      .filter((a) => a.account_type !== "ROOT")
      .map((a) => a.guid)
      .sort();
    expect(plan.accounts.map((a) => a.guid).sort()).toEqual(expectedGuids);
    expect(expectedGuids).toHaveLength(21);

    for (const txn of book.transactions) {
      const hits = [
        plan.new.some((n) => n.txn_guid === txn.txn_guid),
        plan.already_imported.some((n) => n.txn_guid === txn.txn_guid),
        plan.overlaps.some((n) => n.txn.txn_guid === txn.txn_guid),
        plan.not_imported.some((n) => n.kind === "transaction" && n.guid === txn.txn_guid),
      ].filter(Boolean);
      expect(hits, `txn ${txn.txn_guid} routed exactly once`).toHaveLength(1);
    }

    for (const item of book.skipped) {
      const found = plan.not_imported.find(
        (n) => n.kind === item.kind && n.guid === item.guid && n.label === item.description,
      );
      expect(found, `skipped ${item.kind} ${item.guid ?? item.description}`).toBeDefined();
      expect(
        found?.reason.length ?? 0,
        `reason for ${item.guid ?? item.description}`,
      ).toBeGreaterThan(0);
    }
  });

  it("reports Brokerage, Euro Cash and their transactions as not imported with reasons", async () => {
    await seed();
    const plan = await planFullGnucashImport(t.repos, golden());
    for (const guid of [BROKERAGE, EURO]) {
      expect(planOf(plan, guid).action, guid).toBe("skip");
      const entry = plan.not_imported.find((n) => n.kind === "account" && n.guid === guid);
      expect(entry?.reason, guid).toBeTruthy();
    }
    for (const guid of [E("7"), E("8")]) {
      const entry = plan.not_imported.find((n) => n.kind === "transaction" && n.guid === guid);
      expect(entry?.reason, guid).toBeTruthy();
    }
  });

  it("points the STOCK account at the Investments import and keeps its transaction not imported", async () => {
    await seed();
    const plan = await planFullGnucashImport(t.repos, golden());
    const account = plan.not_imported.find((n) => n.kind === "account" && n.guid === BROKERAGE);
    expect(account?.reason).toBe(
      "investment account — import it from the Import page with Investments (needs the Investments module)",
    );
    // The brokerage purchase touches the skipped account, so neither leg is half-imported.
    const txn = plan.not_imported.find((n) => n.kind === "transaction" && n.guid === E("7"));
    expect(txn?.reason).toBe("split on not-imported account Assets:Brokerage");
    const imported = [...plan.new, ...plan.overlaps.map((o) => o.txn)].map((n) => n.txn_guid);
    expect(imported).not.toContain(E("7"));
  });

  it("re-parents Refunds, archives Savings, creates Misc as a non-placeholder", async () => {
    await seed();
    const plan = await planFullGnucashImport(t.repos, golden());
    const refunds = planOf(plan, REFUNDS);
    expect(refunds.action).toBe("create");
    expect(refunds.ledger_type).toBe("INCOME");
    expect(refunds.reparented, REFUNDS).toBe(true);
    expect(planOf(plan, SAVINGS).archived, SAVINGS).toBe(true);
    const misc = planOf(plan, MISC);
    expect(misc.action).toBe("create");
    expect(misc.placeholder, MISC).toBe(false);
  });

  it("maps top-level placeholders and Opening Balances onto system accounts", async () => {
    await seed();
    const plan = await planFullGnucashImport(t.repos, golden());
    for (const [guid, role] of Object.entries(TOP_LEVEL)) {
      const system = await t.repos.ledger.getSystemAccount(role as never);
      const p = planOf(plan, guid);
      expect(p.action, guid).toBe("map");
      expect(p.ledger_account_id, guid).toBe(system?.id);
    }
    const opening = await t.repos.ledger.getSystemAccount("opening_balances");
    expect(planOf(plan, OPENING).action).toBe("map");
    expect(planOf(plan, OPENING).ledger_account_id).toBe(opening?.id);
  });
});

// ---------------------------------------------------------------------------
// R3 / R4b — commit with default decisions
// ---------------------------------------------------------------------------

describe("R2 literal oracle (independent of the plan's own accounting)", () => {
  it("not-imported accounts and transactions are exactly the expected guids; all others import", async () => {
    await seed();
    const book = golden();
    const plan = await planFullGnucashImport(t.repos, book);
    const kindGuids = (kind: string) =>
      plan.not_imported
        .filter((n) => n.kind === kind)
        .map((n) => n.guid)
        .sort();
    expect(kindGuids("account")).toEqual([BROKERAGE, EURO].sort());
    // Brokerage purchase and Euro cash opening; the inexact txn e..09 comes via `skipped`.
    expect(kindGuids("transaction")).toEqual([E("7"), E("8"), E("9")]);
    expect(planOf(plan, A("15")).action).toBe("create");
    const imported = [...plan.new, ...plan.overlaps.map((o) => o.txn)]
      .map((n) => n.txn_guid)
      .sort();
    expect(imported).toEqual(
      ["1", "2", "3", "4", "5", "6", "a", "b", "c", "d", "e", "f"].map(E).sort(),
    );
    expect(plan.already_imported).toEqual([]);
  });
});

describe("R3 default commit", () => {
  it("balances like GnuCash, keeps reconcile states, links the overlaps and leaves seeded payments", async () => {
    const s = await seed();
    const book = golden();
    const systemBefore = (await t.repos.ledger.listAccounts()).filter((a) => a.system_role);
    const before = await balances();
    const plan = await planFullGnucashImport(t.repos, book);
    const seededBefore = await Promise.all(
      [s.xlsxPayment, s.manualPayment, s.visaBill].map((p) => t.repos.payments.get(p.id)),
    );

    const result = await commitFullGnucashImport(t.repos, book, LINK_ALL);
    expect(result.transactions_inserted).toBe(plan.new.length);

    expect(await t.db.select("PRAGMA foreign_key_check")).toEqual([]);
    const unbalanced = await t.db.select<{ transaction_id: number; s: number }>(
      "SELECT transaction_id, SUM(amount_cents) AS s FROM splits GROUP BY transaction_id HAVING s != 0",
    );
    expect(unbalanced).toEqual([]);

    // Ledger raw balance == pre-import balance + golden value_cents of the imported splits.
    const goldenByGuid = new Map(book.transactions.map((txn) => [txn.txn_guid, txn]));
    const idByGuid = new Map<string, number>();
    for (const account of await t.repos.ledger.listAccounts()) {
      if (account.gnucash_guid !== null) idByGuid.set(account.gnucash_guid, account.id);
    }
    for (const p of plan.accounts) {
      if (p.action === "map" && p.ledger_account_id !== null)
        idByGuid.set(p.guid, p.ledger_account_id);
    }
    const expected = new Map<number, number>();
    for (const n of plan.new) {
      for (const split of goldenByGuid.get(n.txn_guid)?.splits ?? []) {
        const id = idByGuid.get(split.account_guid);
        expect(id, `account ${split.account_guid} of txn ${n.txn_guid}`).toBeDefined();
        expected.set(id as number, (expected.get(id as number) ?? 0) + split.value_cents);
      }
    }
    const after = await balances();
    expect(expected.size).toBeGreaterThan(8);
    for (const [id, delta] of expected) {
      const guids = [...idByGuid].filter(([, v]) => v === id).map(([k]) => k);
      expect(after.get(id) ?? 0, `ledger account ${id} (${guids.join(",")})`).toBe(
        (before.get(id) ?? 0) + delta,
      );
    }
    // Independent literal oracle: Money Market holds exactly the 10,673.91 transfer.
    const moneyMarket = await accountByGuid(A("15"));
    expect(moneyMarket.gnucash_guid).toBe(A("15"));
    expect(after.get(moneyMarket.id), "Money Market").toBe(1067391);
    // Accounts the import did not post to are untouched.
    for (const [id, cents] of before) {
      if (!expected.has(id)) expect(after.get(id) ?? 0, `untouched account ${id}`).toBe(cents);
    }
    // Imported total activity equals the golden sum of the imported transactions (net zero).
    expect([...expected.values()].reduce((a, b) => a + b, 0)).toBe(0);

    // Reconcile states per split follow the f->y / v->n map.
    const reconciles = new Map<string, string>();
    for (const n of plan.new) {
      for (const split of goldenByGuid.get(n.txn_guid)?.splits ?? []) {
        const rows = await t.db.select<{ reconcile_state: string }>(
          `SELECT s.reconcile_state FROM splits s JOIN transactions x ON x.id = s.transaction_id
           WHERE x.source = 'gnucash' AND x.external_ref = ? AND s.account_id = ?`,
          [n.txn_guid, idByGuid.get(split.account_guid) as number],
        );
        expect(rows, `split ${split.split_guid}`).toHaveLength(1);
        expect(rows[0].reconcile_state, `split ${split.split_guid}`).toBe(
          RECONCILE_EXPECTED[split.reconcile_state],
        );
        reconciles.set(split.split_guid, `${split.reconcile_state}->${rows[0].reconcile_state}`);
      }
    }
    expect(reconciles.get("f0000000000000000000000000000003")).toBe("y->y");
    expect(new Set(reconciles.values())).toEqual(new Set(["n->n", "c->c", "y->y", "f->y", "v->n"]));

    // Overlap linked, not duplicated.
    expect(await expenseSplitCount(4567)).toBe(1);
    expect(await linkRow(ELECTRIC_FEB)).toBe(s.xlsxPayment.id);
    expect(plan.overlaps.map((o) => o.txn.txn_guid).sort()).toEqual([ELECTRIC_FEB, GROCERY_MAR]);
    const feb = plan.overlaps.find((o) => o.txn.txn_guid === ELECTRIC_FEB);
    expect(feb?.existing_source).toBe("xlsx");

    // Seeded payments unchanged.
    const seededAfter = await Promise.all(
      [s.xlsxPayment, s.manualPayment, s.visaBill].map((p) => t.repos.payments.get(p.id)),
    );
    expect(seededAfter).toEqual(seededBefore);
    expect(seededAfter.map((p) => p?.source)).toEqual(["xlsx", "manual", "manual"]);

    // System accounts were mapped, not duplicated.
    const systemAfter = (await t.repos.ledger.listAccounts()).filter((a) => a.system_role);
    expect(systemAfter.map((a) => a.id).sort()).toEqual(systemBefore.map((a) => a.id).sort());
    const names = (await t.repos.ledger.listAccounts()).map((a) => a.name);
    expect(names.filter((n) => n === "Opening Balances")).toHaveLength(1);
  });
});

describe("R4 reports see imported payments", () => {
  it("category totals include imported payment-shaped transactions with exact cents", async () => {
    await seed();
    const book = golden();
    await commitFullGnucashImport(t.repos, book, LINK_ALL);
    const rows = await runReportQuery(t.repos, {
      dimension: "category",
      grain: "all",
      filter: { from: "2026-01-01", to: "2026-12-31" },
    });
    const byKey = new Map(rows.map((r) => [r.groupKey, r]));
    const electric = await accountByGuid(ELECTRIC);
    const groceries = await accountByGuid(GROCERIES);
    const misc = await accountByGuid(MISC);

    // Electric: Jan bill 48.58 imported + the linked Feb bill 45.67 (single transaction).
    expect(byKey.get(electric.id)?.total_cents, "Electric").toBe(4858 + 4567);
    expect(byKey.get(electric.id)?.count).toBe(2);
    // Groceries: frozen 15.00 + voided-reconcile 8.00 imported + the linked Visa bill 23.45.
    expect(byKey.get(groceries.id)?.total_cents, "Groceries").toBe(1500 + 800 + 2345);
    expect(byKey.get(groceries.id)?.count).toBe(3);
    expect(byKey.get(misc.id)?.total_cents, "Misc").toBe(999);
  });
});

describe("R4b account matching", () => {
  it("matches the fixture Visa to the unlinked card by default and links the shared bill", async () => {
    const s = await seed();
    const book = golden();
    const plan = await planFullGnucashImport(t.repos, book);
    const visa = planOf(plan, VISA);
    expect(visa.action).toBe("match");
    expect(visa.match?.account_id).toBe(s.visaId);
    expect(visa.match?.source).toBe("suggested");
    const overlap = plan.overlaps.find((o) => o.txn.txn_guid === GROCERY_MAR);
    expect(overlap?.existing_transaction_id).toBe(s.visaBill.id);
    expect(overlap?.funding_account_id).toBe(s.visaId);

    await commitFullGnucashImport(t.repos, book, LINK_ALL);
    const visas = (await t.repos.ledger.listAccounts()).filter((a) => a.name.startsWith("Visa"));
    expect(visas).toHaveLength(1);
    expect(visas[0].id).toBe(s.visaId);
    expect(visas[0].gnucash_guid).toBe(VISA);
    expect(await linkRow(GROCERY_MAR)).toBe(s.visaBill.id);
    expect(await expenseSplitCount(2345)).toBe(1);
  });

  it("creates a new account instead when the choice is create, and no overlap is found", async () => {
    const s = await seed();
    const book = golden();
    const options = { accountMatches: { [VISA]: "create" as const } };
    const plan = await planFullGnucashImport(t.repos, book, options);
    expect(planOf(plan, VISA).action).toBe("create");
    expect(plan.overlaps.map((o) => o.txn.txn_guid)).toEqual([ELECTRIC_FEB]);
    expect(plan.new.some((n) => n.txn_guid === GROCERY_MAR)).toBe(true);

    await commitFullGnucashImport(t.repos, book, LINK_ALL, options);
    const created = await accountByGuid(VISA);
    expect(created.id).not.toBe(s.visaId);
    expect(created.type).toBe("LIABILITY");
    expect((await t.repos.ledger.getAccount(s.visaId))?.gnucash_guid).toBeNull();
    expect(await expenseSplitCount(2345)).toBe(2);
    expect(await linkRow(GROCERY_MAR)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// R5 — idempotency
// ---------------------------------------------------------------------------

describe("R5 idempotency", () => {
  it("a second plan is empty of new work and a second commit writes nothing", async () => {
    await seed();
    const book = golden();
    const first = await planFullGnucashImport(t.repos, book);
    const created = first.accounts.filter((a) => a.action === "create").map((a) => a.guid);
    expect(created.length).toBeGreaterThan(5);
    await commitFullGnucashImport(t.repos, book, LINK_ALL);

    const second = await planFullGnucashImport(t.repos, book);
    expect(second.new).toEqual([]);
    expect(second.overlaps).toEqual([]);
    for (const guid of created) expect(planOf(second, guid).action, guid).toBe("reuse");
    expect(planOf(second, VISA).action).toBe("reuse");
    const importedGuids = second.already_imported.map((a) => a.txn_guid);
    expect(importedGuids).toContain(ELECTRIC_FEB);
    expect(importedGuids).toContain(GROCERY_MAR);

    const counts = await snapshot();
    const result = await commitFullGnucashImport(t.repos, book, LINK_ALL);
    expect(result.transactions_inserted).toBe(0);
    expect(result.accounts_created).toBe(0);
    expect(result.links_created).toBe(0);
    expect(await snapshot()).toEqual(counts);
  });
});

// ---------------------------------------------------------------------------
// R6 — import-as-new
// ---------------------------------------------------------------------------

describe("R6 import-as-new overlap decision", () => {
  it("inserts a separate gnucash transaction and re-plans it as already imported by external_ref", async () => {
    const s = await seed();
    const book = golden();
    await commitFullGnucashImport(t.repos, book, { overlapActions: { [ELECTRIC_FEB]: "import" } });

    expect(await expenseSplitCount(4567)).toBe(2);
    expect(await linkRow(ELECTRIC_FEB)).toBeNull();
    const rows = await t.db.select<{ id: number; source: string }>(
      "SELECT id, source FROM transactions WHERE external_ref = ?",
      [ELECTRIC_FEB],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].source).toBe("gnucash");
    expect(rows[0].id).not.toBe(s.xlsxPayment.id);

    const replan = await planFullGnucashImport(t.repos, book);
    const entry = replan.already_imported.find((a) => a.txn_guid === ELECTRIC_FEB);
    expect(entry).toEqual({
      txn_guid: ELECTRIC_FEB,
      transaction_id: rows[0].id,
      via: "external_ref",
    });
    expect(replan.overlaps.map((o) => o.txn.txn_guid)).not.toContain(ELECTRIC_FEB);
  });
});

// ---------------------------------------------------------------------------
// R7 — atomicity
// ---------------------------------------------------------------------------

describe("R7 atomicity", () => {
  it.each([1, 12, 40])("fail_after_statement_count=%i leaves every table unchanged", async (n) => {
    const s = await seed();
    const book = golden();
    const counts = await snapshot();
    const accountsBefore = await t.repos.ledger.listAccounts();

    await expect(
      commitFullGnucashImport(t.repos, book, LINK_ALL, { fail_after_statement_count: n }),
    ).rejects.toThrow();

    expect(await snapshot()).toEqual(counts);
    expect(await t.repos.ledger.listAccounts()).toEqual(accountsBefore);
    expect((await t.repos.ledger.getAccount(s.visaId))?.gnucash_guid).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Polish — mapping status, summary == commit, nothing_to_write
// ---------------------------------------------------------------------------

describe("polish: mappingStatus after the default commit", () => {
  it("reports only Euro Cash (eligible CASH skipped as EUR); never ROOT, placeholder, INCOME or EQUITY; the held ASSET Savings is not reported", async () => {
    await seed();
    const book = golden();
    await commitFullGnucashImport(t.repos, book, LINK_ALL);

    const gnucashAccounts = book.accounts as GnucashAccount[];
    const status = mappingStatus(
      await t.repos.accounts.list({ includeArchived: true }),
      await t.repos.categories.list({ includeArchived: true }),
      gnucashAccounts,
    );
    const guids = status.unmappedGnucashAccounts.map((a) => a.guid);
    expect(guids).toEqual([A("14")]);
    expect(guids).not.toContain(SAVINGS);
    for (const guid of [
      A("0"), // ROOT
      A("1"), // Assets (placeholder)
      A("9"), // Income (placeholder)
      A("a"), // Salary INCOME
      A("11"), // Refunds INCOME
      A("12"), // Equity (placeholder)
      OPENING, // EQUITY
      SAVINGS, // held ASSET
    ]) {
      expect(guids, `account ${guid} must never be reported`).not.toContain(guid);
    }
  });
});

describe("polish: summarizeFullImport equals the commit result", () => {
  it("default decisions: literal counts from the golden book and seeding", async () => {
    await seed();
    const book = golden();
    const plan = await planFullGnucashImport(t.repos, book);
    const summary = summarizeFullImport(plan, LINK_ALL);
    const result = await commitFullGnucashImport(t.repos, book, LINK_ALL);

    // 12 imported transactions, 2 of them overlap seeded payments and are linked.
    expect(summary.transactions_to_insert, "transactions").toBe(10);
    expect(summary.overlaps_to_link, "links").toBe(2);
    expect(summary.overlaps_to_import).toBe(0);
    expect(summary.nothing_to_write).toBe(false);

    expect(result.transactions_inserted).toBe(summary.transactions_to_insert);
    expect(result.links_created).toBe(summary.overlaps_to_link);
    expect(result.accounts_created).toBe(summary.accounts_to_create);
    expect(result.accounts_linked).toBe(summary.accounts_to_match);
    expect(result.payees_created).toBe(summary.payees_to_create.length);
    expect(result.transactions_inserted).toBe(10);
    expect(result.links_created).toBe(2);
    // 21 non-root accounts - 6 system-mapped - 2 skipped = 13: 9 created, 2 matched, 2 already guid-linked (reused).
    expect(summary.accounts_to_create, "accounts created").toBe(9);
    expect(summary.accounts_to_match, "accounts matched").toBe(2);
    // One new payee per non-overlap imported transaction (10 distinct descriptions).
    expect(summary.payees_to_create).toHaveLength(10);
    expect(result.accounts_created).toBe(9);
    expect(result.accounts_linked).toBe(2);
    expect(result.payees_created).toBe(10);
  });

  it("one overlap switched to import on a fresh DB: counts shift by one and still equal the commit", async () => {
    await seed();
    const book = golden();
    const decisions = { overlapActions: { [ELECTRIC_FEB]: "import" as const } };
    const plan = await planFullGnucashImport(t.repos, book);
    const summary = summarizeFullImport(plan, decisions);
    const result = await commitFullGnucashImport(t.repos, book, decisions);

    expect(summary.transactions_to_insert).toBe(11);
    expect(summary.overlaps_to_link).toBe(1);
    expect(summary.overlaps_to_import).toBe(1);
    expect(result.transactions_inserted, "transactions").toBe(11);
    expect(result.links_created, "links").toBe(1);
    expect(result.accounts_created).toBe(summary.accounts_to_create);
    expect(result.accounts_linked).toBe(summary.accounts_to_match);
    expect(result.payees_created).toBe(summary.payees_to_create.length);
  });
});

describe("polish: re-plan after the default commit", () => {
  it("summary reports nothing_to_write, and the first plan's summary does not", async () => {
    await seed();
    const book = golden();
    const first = await planFullGnucashImport(t.repos, book);
    expect(summarizeFullImport(first, LINK_ALL).nothing_to_write).toBe(false);
    await commitFullGnucashImport(t.repos, book, LINK_ALL);

    const second = await planFullGnucashImport(t.repos, book);
    const summary = summarizeFullImport(second, LINK_ALL);
    expect(summary).toEqual({
      transactions_to_insert: 0,
      payees_to_create: [],
      accounts_to_create: 0,
      accounts_to_match: 0,
      overlaps_to_link: 0,
      overlaps_to_import: 0,
      nothing_to_write: true,
    });
  });
});
