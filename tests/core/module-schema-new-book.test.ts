/**
 * New-style books (core baseline only) end to end: no module tables at the start, install creates
 * them, Remove keeps them, and legacy books keep every module's schema. All values are invented;
 * databases are in memory.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));

import {
  buildTxfExport,
  getModuleInstalled,
  installModule,
  moveToCategory,
  postTransaction,
  setModuleInstalled,
  type Repositories,
} from "../../src/core";
import { dataBrokersModule } from "../../src/modules/data-brokers";
import { investmentsModule } from "../../src/modules/investments";
import { businessModule } from "../../src/modules/business";
import type { AppModule } from "../../src/modules/types";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
afterEach(() => t?.close());

const MODULE_TABLES: Record<string, string[]> = {
  business: ["customers", "invoices", "estimates", "invoice_lines", "time_entries"],
  investments: ["investment_accounts", "lots", "lot_assignments", "metal_products"],
  "data-brokers": ["privacy_searches", "privacy_replies", "privacy_outlook", "privacy_settings"],
};

async function tableExists(name: string): Promise<boolean> {
  const rows = await t.db.select("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", [
    name,
  ]);
  return rows.length > 0;
}

async function count(table: string): Promise<number> {
  const rows = await t.db.select<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`);
  return rows[0].n;
}

async function account(
  repos: Repositories,
  name: string,
  type: "ASSET" | "EXPENSE",
  role: "root_asset" | "root_expense",
) {
  const root = (await repos.ledger.getSystemAccount(role))!;
  return repos.ledger.insertAccount({ name, type, parent_id: root.id });
}

describe("a new book is core-only", () => {
  it("has no module-owned table and no module_schema row", async () => {
    t = openTestDb({ newBook: true });
    for (const tables of Object.values(MODULE_TABLES)) {
      for (const name of tables) expect(await tableExists(name), name).toBe(false);
    }
    expect(await tableExists("module_schema")).toBe(true);
    expect(await count("module_schema")).toBe(0);
  });

  it("runs the core flows: accounts, transactions, category move, receipt, bill, TXF", async () => {
    t = openTestDb({ newBook: true });
    const checking = await account(t.repos, "Test Checking", "ASSET", "root_asset");
    const food = await account(t.repos, "Test Food", "EXPENSE", "root_expense");
    const fuel = await account(t.repos, "Test Fuel", "EXPENSE", "root_expense");
    const posted = await postTransaction(t.repos.ledger, {
      date: "2031-05-06",
      payee_id: null,
      memo: "groceries",
      splits: [
        { account_id: food.id, amount_cents: 2500 },
        { account_id: checking.id, amount_cents: -2500 },
      ],
    });
    const edited = await t.repos.ledger.replaceTransaction(posted.id, {
      date: "2031-05-07",
      payee_id: null,
      memo: "groceries 2",
      splits: [
        { account_id: food.id, amount_cents: 2600 },
        { account_id: checking.id, amount_cents: -2600 },
      ],
    });
    expect(edited?.date).toBe("2031-05-07");
    expect(edited?.splits.map((s) => s.amount_cents).sort((a, b) => a - b)).toEqual([-2600, 2600]);

    const moved = await moveToCategory(t.repos, { transactionIds: [posted.id] }, fuel.id, {
      setPayeeDefaults: false,
    });
    expect(moved.moved_splits).toBe(1);

    const receipt = await t.repos.receipts.insert({
      business_id: null,
      merchant: "Sample Shop",
      receipt_date: "2031-05-06",
      total_cents: 1999,
      archived_path: "receipts/sample.pdf",
      sha256: "a".repeat(64),
      original_name: "sample.pdf",
    });
    expect(receipt.added).toBe(true);
    expect(receipt.receipt.business_id).toBeNull();
    expect((await t.repos.receipts.get(receipt.receipt.id))?.total_cents).toBe(1999);

    const payee = await t.repos.payees.insert({ name: "Sample Utility" });
    const bill = await t.repos.bills.createBill(payee.id, "2031-05");
    expect((await t.repos.bills.getBill(bill.id))?.payee_id).toBe(payee.id);

    const txf = await buildTxfExport(t.repos, {
      tax_year: 2031,
      mode: "summary",
      generated_on: "2032-01-15",
    });
    expect(txf).toBeDefined();
  });
});

describe("installing each module on a new book", () => {
  const representative: Record<string, () => Promise<number>> = {
    business: async () => {
      const businessId = await t.repos.businesses.insertBusiness({ name: "Sample Studio" }, true);
      await t.repos.businesses.insertCustomer({ business_id: businessId, name: "Test Client" });
      return count("customers");
    },
    investments: async () => {
      const fund = await t.repos.commodities.create({
        kind: "stock",
        name: "Test Fund",
        symbol: "TSTF",
      });
      const root = (await t.repos.ledger.getSystemAccount("root_asset"))!;
      const acct = await t.repos.ledger.insertAccount({
        name: "Test Brokerage",
        type: "ASSET",
        parent_id: root.id,
        commodity_id: fund.id,
      });
      await t.repos.investmentAccounts.set(acct.id, { kind: "brokerage" });
      const cash = await account(t.repos, "Test Cash", "ASSET", "root_asset");
      const tx = await postTransaction(t.repos.ledger, {
        date: "2031-02-03",
        payee_id: null,
        memo: null,
        splits: [
          { account_id: acct.id, amount_cents: 5000, commodity_id: fund.id, quantity: 10 },
          { account_id: cash.id, amount_cents: -5000 },
        ],
      } as never);
      const split = tx.splits.find((s) => s.account_id === acct.id)!;
      await t.repos.lots.create({
        account_id: acct.id,
        commodity_id: fund.id,
        open_split_id: split.id,
        open_date: "2031-02-03",
        quantity: 10,
        cost_cents: 5000,
      });
      return (await t.repos.lots.listByAccount(acct.id)).length;
    },
    "data-brokers": async () => {
      await t.repos.privacyMembers.create({
        full_name: "Avery Example",
        consent: "self",
        addresses: [],
        phones: [],
        emails: [],
        relatives: [],
        other_names: [],
        birth_year: null,
      });
      return (await t.repos.privacyMembers.list()).length;
    },
  };

  for (const id of ["business", "investments", "data-brokers"]) {
    it(`${id}: install creates tables, a write works, Remove keeps rows, reinstall keeps them`, async () => {
      t = openTestDb({ newBook: true });
      const settings = t.repos.bookSettings;
      const yes = async () => true;
      expect(await getModuleInstalled(settings, id, yes, t.repos.moduleSchema)).toBe(false);
      for (const name of MODULE_TABLES[id]) expect(await tableExists(name), name).toBe(false);

      await installModule(t.repos, id);
      for (const name of MODULE_TABLES[id]) expect(await tableExists(name), name).toBe(true);
      expect(await t.repos.moduleSchema.version(id)).toBe(1);
      expect(await getModuleInstalled(settings, id, yes, t.repos.moduleSchema)).toBe(true);

      expect(await representative[id]()).toBe(1);

      await setModuleInstalled(settings, id, false);
      expect(await getModuleInstalled(settings, id, yes, t.repos.moduleSchema)).toBe(false);
      for (const name of MODULE_TABLES[id]) expect(await tableExists(name), name).toBe(true);
      const anchor = MODULE_TABLES[id][0];
      const rowsAfterRemove = await count(anchor);

      // Re-applying must not rerun the baseline: a spy-free proof is an unchanged version row
      // and surviving data (a rerun of CREATE TABLE would fail on the existing tables).
      await installModule(t.repos, id);
      expect(await getModuleInstalled(settings, id, yes, t.repos.moduleSchema)).toBe(true);
      expect(await t.repos.moduleSchema.version(id)).toBe(1);
      expect(await count(anchor)).toBe(rowsAfterRemove);
    });
  }

  it("installing one module leaves the others' tables absent", async () => {
    t = openTestDb({ newBook: true });
    await installModule(t.repos, "investments");
    expect(await tableExists("lots")).toBe(true);
    expect(await tableExists("customers")).toBe(false);
    expect(await tableExists("privacy_searches")).toBe(false);
    expect(await t.repos.moduleSchema.version("business")).toBeNull();
  });
});

describe("hasData probes on a new book", () => {
  const modules: [string, AppModule][] = [
    ["business", businessModule],
    ["investments", investmentsModule],
    ["data-brokers", dataBrokersModule],
  ];

  for (const [id, module] of modules) {
    it(`${id}: the probe returns false (or fails closed) and getModuleInstalled does not throw`, async () => {
      t = openTestDb({ newBook: true });
      const probe = module.install!.hasData;
      // The probe itself either resolves false or rejects for the missing tables; either way the
      // installed check must resolve false without throwing.
      const direct = await probe(t.repos).catch(() => false);
      expect(direct).toBe(false);
      await expect(
        getModuleInstalled(t.repos.bookSettings, id, () => probe(t.repos)),
      ).resolves.toBe(false);
      await expect(
        getModuleInstalled(t.repos.bookSettings, id, () => probe(t.repos), t.repos.moduleSchema),
      ).resolves.toBe(false);
    });
  }
});

describe("a legacy book", () => {
  it("reports every module schema applied at version 1", async () => {
    t = openTestDb();
    for (const tables of Object.values(MODULE_TABLES)) {
      for (const name of tables) expect(await tableExists(name), name).toBe(true);
    }
    for (const id of Object.keys(MODULE_TABLES)) {
      expect(await t.repos.moduleSchema.version(id), id).toBe(1);
    }
  });

  it("keeps the goal 1 installed-state rules: data, legacy off, stored flag", async () => {
    t = openTestDb();
    const settings = t.repos.bookSettings;
    const yes = async () => true;
    const no = async () => false;
    expect(await getModuleInstalled(settings, "business", yes)).toBe(true);
    expect(await getModuleInstalled(settings, "business", no)).toBe(false);
    await settings.set("modules.business.off", true);
    expect(await getModuleInstalled(settings, "business", yes)).toBe(false);
    await setModuleInstalled(settings, "business", true);
    expect(await getModuleInstalled(settings, "business", no)).toBe(true);
    await setModuleInstalled(settings, "business", false);
    expect(await getModuleInstalled(settings, "business", yes)).toBe(false);
  });
});
