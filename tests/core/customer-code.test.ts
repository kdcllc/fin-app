import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createBusiness,
  createCustomer,
  updateCustomer,
  validateCustomerInput,
  type Business,
  type Repositories,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let repos: Repositories;
let biz: Business;

beforeEach(async () => {
  t = openTestDb();
  repos = t.repos;
  biz = await createBusiness(repos, { name: "Acme" });
});
afterEach(() => t.close());

const badFormat = "customer code may use letters, digits, - and _ (max 20)";

describe("customer code", () => {
  it("trims, and stores empty as null", async () => {
    const c = await createCustomer(repos, {
      business_id: biz.id,
      name: "A",
      external_id: "  AB-1 ",
    });
    expect(c.external_id).toBe("AB-1");
    const d = await createCustomer(repos, { business_id: biz.id, name: "B", external_id: "   " });
    expect(d.external_id).toBeNull();
  });

  it("rejects bad characters and over-long codes", async () => {
    await expect(
      createCustomer(repos, { business_id: biz.id, name: "A", external_id: "bad code!" }),
    ).rejects.toThrow(badFormat);
    await expect(
      createCustomer(repos, { business_id: biz.id, name: "A", external_id: "x".repeat(21) }),
    ).rejects.toThrow(badFormat);
    const ok = await createCustomer(repos, {
      business_id: biz.id,
      name: "A",
      external_id: "x".repeat(20),
    });
    expect(ok.external_id).toHaveLength(20);
  });

  it("is unique per business, case-insensitively, naming the other customer", async () => {
    await createCustomer(repos, { business_id: biz.id, name: "Alpha", external_id: "ALP" });
    await expect(
      createCustomer(repos, { business_id: biz.id, name: "Other", external_id: "alp" }),
    ).rejects.toThrow("customer code is already used by Alpha");
    const other = await createBusiness(repos, { name: "Other biz" });
    const c = await createCustomer(repos, { business_id: other.id, name: "X", external_id: "ALP" });
    expect(c.external_id).toBe("ALP");
  });

  it("allows the customer's own code on update", async () => {
    const c = await createCustomer(repos, {
      business_id: biz.id,
      name: "Alpha",
      external_id: "ALP",
    });
    const u = await updateCustomer(repos, c.id, { name: "Alpha 2", external_id: "alp" });
    expect(u.name).toBe("Alpha 2");
  });

  it("update rejects a code used by another customer", async () => {
    await createCustomer(repos, { business_id: biz.id, name: "Alpha", external_id: "ALP" });
    const b = await createCustomer(repos, { business_id: biz.id, name: "Beta" });
    await expect(updateCustomer(repos, b.id, { external_id: "ALP" })).rejects.toThrow(
      "customer code is already used by Alpha",
    );
  });

  it("keeps legacy codes editable when unchanged", async () => {
    const c = await createCustomer(repos, { business_id: biz.id, name: "Legacy" });
    await t.db.execute("UPDATE customers SET external_id = 'bad code!' WHERE id = ?", [c.id]);
    const u = await updateCustomer(repos, c.id, { name: "Legacy 2", external_id: "bad code!" });
    expect(u.name).toBe("Legacy 2");
    expect(u.external_id).toBe("bad code!");
    await expect(updateCustomer(repos, c.id, { external_id: "also bad!" })).rejects.toThrow(
      badFormat,
    );
  });

  it("validates next_seq", async () => {
    const msg = "next sequence must be a whole number of at least 1";
    await expect(
      createCustomer(repos, { business_id: biz.id, name: "A", next_seq: 0 }),
    ).rejects.toThrow(msg);
    await expect(
      createCustomer(repos, { business_id: biz.id, name: "A", next_seq: 1.5 }),
    ).rejects.toThrow(msg);
    const c = await createCustomer(repos, { business_id: biz.id, name: "A", next_seq: 1 });
    expect(c.next_seq).toBe(1);
    await expect(updateCustomer(repos, c.id, { next_seq: -2 })).rejects.toThrow(msg);
    expect((await updateCustomer(repos, c.id, { next_seq: 12 })).next_seq).toBe(12);
  });

  it("validateCustomerInput runs create validation without writing", async () => {
    await createCustomer(repos, { business_id: biz.id, name: "Alpha", external_id: "ALP" });
    await expect(
      validateCustomerInput(repos, biz.id, { name: "N", external_id: "ALP" }),
    ).rejects.toThrow("customer code is already used by Alpha");
    await expect(validateCustomerInput(repos, biz.id, { name: "Alpha" })).rejects.toThrow(
      'a customer named "Alpha" already exists',
    );
    await expect(validateCustomerInput(repos, biz.id, { name: "" })).rejects.toThrow(
      "name must not be empty",
    );
    await expect(
      validateCustomerInput(repos, biz.id, { name: "Fine", external_id: "NEW" }),
    ).resolves.toBeUndefined();
    const rows = await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM customers");
    expect(rows[0].n).toBe(1);
  });

  it("validateCustomerInput with selfId allows own code and name", async () => {
    const c = await createCustomer(repos, {
      business_id: biz.id,
      name: "Alpha",
      external_id: "ALP",
    });
    await expect(
      validateCustomerInput(repos, biz.id, { name: "Alpha", external_id: "ALP" }, c.id),
    ).resolves.toBeUndefined();
  });
});
