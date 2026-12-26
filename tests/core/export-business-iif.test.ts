import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  archiveCustomer,
  buildIifCustomers,
  createBusiness,
  createCustomer,
  toIif,
  type ExportSelection,
  type Repositories,
} from "../../src/core";
import { businessExporter } from "../../src/modules/business/export";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let repos: Repositories;
beforeEach(() => {
  t = openTestDb();
  repos = t.repos;
});
afterEach(() => t.close());

const empty: ExportSelection = { accounts: [], transactions: [], skipped: [] };
const req = { from: "2026-01-01", to: "2026-12-31", accountIds: "all" as const };

describe("buildIifCustomers", () => {
  it("writes exact !CUST rows", async () => {
    const b = await createBusiness(repos, { name: "Zeta Studio" });
    await createCustomer(repos, {
      business_id: b.id,
      name: "Alpha\tLtd",
      company: "Alpha Limited",
      billing_emails: "a@example.test; b@example.test",
      address: "1 Main St\n\nSuite 2\nTown\nState\nZip\nCountry",
      phone: "555-0100",
    });
    await createCustomer(repos, { business_id: b.id, name: "Beta: Co" });
    const r = await buildIifCustomers(repos);
    expect(r.notes).toEqual(["2 customers exported"]);
    expect(r.lists).toEqual([
      {
        header: [
          "!CUST",
          "NAME",
          "COMPANYNAME",
          "BADDR1",
          "BADDR2",
          "BADDR3",
          "BADDR4",
          "BADDR5",
          "EMAIL",
          "PHONE1",
        ],
        rows: [
          [
            "CUST",
            "Alpha Ltd",
            "Alpha Limited",
            "1 Main St",
            "Suite 2",
            "Town",
            "State",
            "Zip, Country",
            "a@example.test",
            "555-0100",
          ],
          ["CUST", "Beta- Co", "", "", "", "", "", "", "", ""],
        ],
      },
    ]);
  });

  it("disambiguates duplicate names and truncates to 41 characters", async () => {
    const b1 = await createBusiness(repos, { name: "One" });
    const b2 = await createBusiness(repos, { name: "Two" });
    await createCustomer(repos, { business_id: b1.id, name: "Same" });
    await createCustomer(repos, { business_id: b2.id, name: "same" });
    const long = "L".repeat(50);
    await createCustomer(repos, { business_id: b1.id, name: long });
    await createCustomer(repos, { business_id: b2.id, name: long });
    const rows = (await buildIifCustomers(repos)).lists[0].rows;
    const names = rows.map((r) => r[1]);
    expect(names).toContain("Same");
    expect(names).toContain("same (Two)");
    expect(names).toContain("L".repeat(41));
    expect(names).toContain("L".repeat(35) + " (Two)");
    expect(names.every((n) => n.length <= 41)).toBe(true);
    expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(names.length);
  });

  it("includes archived customers only on request", async () => {
    const b = await createBusiness(repos, { name: "Biz" });
    const c = await createCustomer(repos, { business_id: b.id, name: "Old" });
    await createCustomer(repos, { business_id: b.id, name: "New" });
    await archiveCustomer(repos, c.id, true);
    expect((await buildIifCustomers(repos)).lists[0].rows.map((r) => r[1])).toEqual(["New"]);
    const all = await buildIifCustomers(repos, { includeArchived: true });
    expect(all.lists[0].rows.map((r) => r[1])).toEqual(["New", "Old"]);
  });
});

describe("businessExporter.iifLists", () => {
  it("places !CUST after !ACCNT in the IIF", async () => {
    const b = await createBusiness(repos, { name: "Biz" });
    await createCustomer(repos, { business_id: b.id, name: "Gamma" });
    const extra = await businessExporter.iifLists!(repos, req);
    const lines = toIif(empty, extra).text.split("\r\n");
    const accnt = lines.findIndex((l) => l.startsWith("!ACCNT"));
    const cust = lines.findIndex((l) => l.startsWith("!CUST"));
    const trns = lines.findIndex((l) => l.startsWith("!TRNS"));
    expect(accnt).toBeLessThan(cust);
    expect(cust).toBeLessThan(trns);
    expect(lines[cust + 1].split("\t")[1]).toBe("Gamma");
    expect(extra.notes).toEqual(["1 customers exported"]);
  });

  it("returns nothing without the Business schema", async () => {
    const bare = { ...repos, businesses: undefined } as unknown as Repositories;
    expect(await businessExporter.iifLists!(bare, req)).toEqual({ lists: [], notes: [] });
  });
});
