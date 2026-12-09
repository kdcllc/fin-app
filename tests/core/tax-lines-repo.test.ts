import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ValidationError } from "../../src/core";
import { resolveEffectiveTaxLines } from "../../src/core/repositories/tax-lines";
import { openTestDb, type TestDb } from "../support/test-db";

describe("tax lines repo", () => {
  let t: TestDb;
  beforeEach(() => {
    t = openTestDb();
  });
  afterEach(() => t.close());

  async function newAccount(name: string): Promise<number> {
    const r = await t.db.execute(
      "INSERT INTO accounts (name, type, subtype, parent_id) VALUES (?, 'ASSET', 'bank', (SELECT id FROM accounts WHERE system_role = 'root_asset'))",
      [name],
    );
    return r.lastInsertId;
  }

  it("lists the 30 seeded lines in sort order, excluding archived by default", async () => {
    const lines = await t.repos.taxLines.list();
    expect(lines).toHaveLength(30);
    expect(lines.map((l) => l.sortOrder)).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
    expect(lines[0]).toMatchObject({
      code: "SCH_A_MEDICAL",
      line: "1",
      txfCode: "484",
      archived: false,
    });
    expect(lines[24].line).toBeNull();

    await t.db.execute("UPDATE tax_lines SET archived = 1 WHERE id = ?", [lines[0].id]);
    expect(await t.repos.taxLines.list()).toHaveLength(29);
    const all = await t.repos.taxLines.list({ includeArchived: true });
    expect(all).toHaveLength(30);
    expect(all[0].archived).toBe(true);
  });

  it("upserts, replaces and clears an account mapping", async () => {
    const { taxLines } = t.repos;
    const [l1, l2] = await taxLines.list();
    const acc = await newAccount("Doctor");
    expect(await taxLines.getAccountTaxLine(acc)).toBeNull();
    await taxLines.setAccountTaxLine(acc, l1.id);
    expect(await taxLines.getAccountTaxLine(acc)).toBe(l1.id);
    await taxLines.setAccountTaxLine(acc, l2.id);
    expect(await taxLines.getAccountTaxLine(acc)).toBe(l2.id);
    expect(await taxLines.listMappings()).toEqual([{ accountId: acc, taxLineId: l2.id }]);
    await taxLines.setAccountTaxLine(acc, null);
    expect(await taxLines.getAccountTaxLine(acc)).toBeNull();
    expect(await taxLines.listMappings()).toEqual([]);
    // clearing an unmapped account is a no-op
    await taxLines.setAccountTaxLine(acc, null);
  });

  it("rejects unknown tax line and unknown account ids without writing", async () => {
    const { taxLines } = t.repos;
    const [l1] = await taxLines.list();
    const acc = await newAccount("Doctor");
    await expect(taxLines.setAccountTaxLine(acc, 99999)).rejects.toBeInstanceOf(ValidationError);
    await expect(taxLines.setAccountTaxLine(99999, l1.id)).rejects.toBeInstanceOf(ValidationError);
    await expect(taxLines.setAccountTaxLine(99999, null)).rejects.toBeInstanceOf(ValidationError);
    expect(await taxLines.listMappings()).toEqual([]);
  });

  it("removes the mapping when the account is deleted (cascade)", async () => {
    const { taxLines } = t.repos;
    const [l1] = await taxLines.list();
    const acc = await newAccount("Temp");
    await taxLines.setAccountTaxLine(acc, l1.id);
    await t.db.execute("DELETE FROM accounts WHERE id = ?", [acc]);
    expect(await taxLines.listMappings()).toEqual([]);
  });
});

describe("resolveEffectiveTaxLines", () => {
  const tree = [
    { id: 1, parentId: null },
    { id: 2, parentId: 1 },
    { id: 3, parentId: 2 },
    { id: 4, parentId: null },
  ];

  it("inherits from the nearest mapped ancestor, own mapping wins, unmapped is null", () => {
    const r = resolveEffectiveTaxLines(tree, [
      { accountId: 1, taxLineId: 10 },
      { accountId: 2, taxLineId: 20 },
    ]);
    expect(r.get(1)).toBe(10);
    expect(r.get(2)).toBe(20);
    expect(r.get(3)).toBe(20);
    expect(r.get(4)).toBeNull();
  });

  it("falls through to the root when only the root is mapped", () => {
    const r = resolveEffectiveTaxLines(tree, [{ accountId: 1, taxLineId: 10 }]);
    expect([r.get(1), r.get(2), r.get(3), r.get(4)]).toEqual([10, 10, 10, null]);
  });

  it("returns null everywhere with no mappings", () => {
    const r = resolveEffectiveTaxLines(tree, []);
    expect([...r.values()].every((v) => v === null)).toBe(true);
    expect(r.size).toBe(4);
  });

  it("is cycle safe and ignores dangling parents", () => {
    const cyc = [
      { id: 1, parentId: 2 },
      { id: 2, parentId: 1 },
      { id: 3, parentId: 3 },
      { id: 4, parentId: 99 },
    ];
    // An unguarded parent cycle spins synchronously forever, which hangs the run
    // instead of failing it (a test timeout cannot interrupt it). Cap the lookups
    // the walk may make so a missing guard throws and the test FAILS.
    const realGet = Map.prototype.get;
    let lookups = 0;
    Map.prototype.get = function (this: Map<unknown, unknown>, key: unknown) {
      lookups += 1;
      if (lookups > 1000) throw new Error("ancestor walk did not terminate");
      return realGet.call(this, key);
    };
    let none: Map<number, number | null>;
    let some: Map<number, number | null>;
    try {
      none = resolveEffectiveTaxLines(cyc, []);
      some = resolveEffectiveTaxLines(cyc, [{ accountId: 2, taxLineId: 7 }]);
    } finally {
      Map.prototype.get = realGet;
    }
    expect([none.get(1), none.get(2), none.get(3), none.get(4)]).toEqual([null, null, null, null]);
    expect([some.get(1), some.get(2)]).toEqual([7, 7]);
  });
});
