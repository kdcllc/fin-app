import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createBrokerageAccount,
  createBusiness,
  createCustomer,
  createMetalProduct,
  getModuleInstalled,
  moduleInstalledKey,
  setModuleInstalled,
} from "../../src/core";
import { BUILT_IN_MODULES } from "../../src/modules/built-in";
import { openTestDb, type TestDb } from "../support/test-db";

// Invented data only; every book is a temporary in-memory database.
let t: TestDb;
beforeEach(() => {
  t = openTestDb();
});
afterEach(() => t.close());

function moduleOf(id: string) {
  const m = BUILT_IN_MODULES.find((x) => x.id === id);
  if (m?.install === undefined) throw new Error(`no installable module ${id}`);
  return m.install;
}

/** Installed state of a module as the shell computes it, with the module's real probe. */
function installed(id: string): Promise<boolean> {
  const install = moduleOf(id);
  return getModuleInstalled(t.repos.bookSettings, id, () => install.hasData(t.repos));
}

async function states(): Promise<Record<string, boolean>> {
  return {
    business: await installed("business"),
    investments: await installed("investments"),
    "data-brokers": await installed("data-brokers"),
  };
}

async function addMember(): Promise<void> {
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
}

async function addMetalProduct(): Promise<void> {
  await createMetalProduct(t.repos, {
    name: "Sample silver round",
    metal: "silver",
    form: "round",
    finenessPpm: 999_000,
    weightUnit: "troy_oz",
    fineWeight: 1,
  });
}

async function count(table: string): Promise<number> {
  const rows = await t.db.select<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`);
  return rows[0].n;
}

const NONE = { business: false, investments: false, "data-brokers": false };

describe("seeding of an existing book (no stored choice)", () => {
  it("derives all three modules as not installed on a fresh book", async () => {
    expect(await states()).toEqual(NONE);
  });

  it("derives only Business installed when the book has one business", async () => {
    await createBusiness(t.repos, { name: "Acme Sample", next_seq: 1 });
    expect(await states()).toEqual({ ...NONE, business: true });
  });

  it("derives Investments installed from one brokerage", async () => {
    await createBrokerageAccount(t.repos, { name: "Sample Brokerage", kind: "brokerage" });
    expect(await states()).toEqual({ ...NONE, investments: true });
  });

  it("derives Investments installed from one metal product", async () => {
    await addMetalProduct();
    expect(await states()).toEqual({ ...NONE, investments: true });
  });

  it("derives Privacy installed from one household member", async () => {
    await addMember();
    expect(await states()).toEqual({ ...NONE, "data-brokers": true });
  });

  it("derives Privacy not installed when the legacy off switch is set, even with members", async () => {
    await addMember();
    await t.repos.bookSettings.set("modules.data-brokers.off", true);
    expect(await states()).toEqual(NONE);
  });

  it("never writes a derived value to book_settings", async () => {
    await createBusiness(t.repos, { name: "Acme Sample", next_seq: 1 });
    await addMember();
    await states();
    await states();
    for (const id of ["business", "investments", "data-brokers"]) {
      expect(await t.repos.bookSettings.get(moduleInstalledKey(id))).toBeUndefined();
    }
    const rows = await t.db.select<{ key: string }>(
      "SELECT key FROM book_settings WHERE key LIKE 'modules.%'",
    );
    expect(rows).toEqual([]);
  });

  it("reveals Investments when a first brokerage is added to a book with no stored choice", async () => {
    expect(await installed("investments")).toBe(false);
    await createBrokerageAccount(t.repos, { name: "First Brokerage", kind: "brokerage" });
    expect(await installed("investments")).toBe(true);
  });

  it("lets a stored false win over existing data", async () => {
    await createBusiness(t.repos, { name: "Acme Sample", next_seq: 1 });
    await setModuleInstalled(t.repos.bookSettings, "business", false);
    expect(await installed("business")).toBe(false);
    expect(await t.repos.bookSettings.get(moduleInstalledKey("business"))).toBe(false);
  });

  it("lets a stored true win over a book with no data", async () => {
    await setModuleInstalled(t.repos.bookSettings, "investments", true);
    expect(await installed("investments")).toBe(true);
    expect(await states()).toEqual({ ...NONE, investments: true });
  });

  it("keeps the stored choice when data is added later", async () => {
    await setModuleInstalled(t.repos.bookSettings, "investments", false);
    await createBrokerageAccount(t.repos, { name: "Sample Brokerage", kind: "brokerage" });
    expect(await installed("investments")).toBe(false);
  });
});

describe("Remove then Install keeps every row", () => {
  async function seedAll() {
    const biz = await createBusiness(t.repos, { name: "Acme Sample", next_seq: 1 });
    await createCustomer(t.repos, { business_id: biz.id, name: "Globex Sample" });
    await createBrokerageAccount(t.repos, { name: "Sample Brokerage", kind: "brokerage" });
    await addMetalProduct();
    await addMember();
  }

  const TABLES: Record<string, string[]> = {
    business: ["businesses", "customers"],
    investments: ["investment_accounts", "metal_products"],
    "data-brokers": ["privacy_members"],
  };

  async function counts(id: string): Promise<number[]> {
    return Promise.all(TABLES[id].map(count));
  }

  /** What the module's own list query returns, as comparable plain values. */
  async function listing(id: string): Promise<unknown> {
    if (id === "business") {
      const businesses = await t.repos.businesses!.listBusinesses(true);
      const customers = await t.repos.businesses!.listCustomers(businesses[0].id, true);
      return [businesses.map((b) => b.name), customers.map((c) => c.name)];
    }
    if (id === "investments") {
      return [
        (await t.repos.investmentAccounts!.list()).length,
        (await t.repos.metalProducts.list()).map((p) => p.name),
      ];
    }
    return (await t.repos.privacyMembers.list()).map((m) => m.full_name);
  }

  it.each(["business", "investments", "data-brokers"])(
    "%s: Remove deletes nothing and Install shows the same rows again",
    async (id) => {
      await seedAll();
      expect(await states()).toEqual({ business: true, investments: true, "data-brokers": true });
      const before = await counts(id);
      const listBefore = await listing(id);
      expect(before.every((n) => n > 0)).toBe(true);

      await setModuleInstalled(t.repos.bookSettings, id, false);
      expect(await installed(id)).toBe(false);
      expect(await counts(id)).toEqual(before);
      // The other two modules are untouched.
      const others = Object.keys(TABLES).filter((x) => x !== id);
      for (const o of others) expect(await installed(o)).toBe(true);

      await setModuleInstalled(t.repos.bookSettings, id, true);
      expect(await installed(id)).toBe(true);
      expect(await counts(id)).toEqual(before);
      expect(await listing(id)).toEqual(listBefore);
    },
  );

  it("removing all three leaves every table's rows in place", async () => {
    await seedAll();
    const all = Object.keys(TABLES);
    const before = await Promise.all(all.map(counts));
    for (const id of all) await setModuleInstalled(t.repos.bookSettings, id, false);
    expect(await states()).toEqual(NONE);
    expect(await Promise.all(all.map(counts))).toEqual(before);
  });
});
