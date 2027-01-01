import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { matchImportPayees, statementNameKey } from "../../src/core";
import { aliasUpsertStatement } from "../../src/core/repositories/payee-aliases";
import { openTestDb, type TestDb } from "../support/test-db";

describe("statementNameKey apostrophes", () => {
  it("gives WENDY'S and WENDYS one key, straight or curly apostrophe", () => {
    const plain = statementNameKey("WENDYS");
    expect(plain).toBe("wendys");
    expect(statementNameKey("WENDY'S")).toBe(plain);
    expect(statementNameKey("Wendy\u2019s")).toBe(plain);
    expect(statementNameKey("WENDY'S 0412")).toBe(plain);
  });
});

describe("statementNameKey", () => {
  it("gives one key to the same store with different numbers", () => {
    const a = statementNameKey("ACME STORE 0412");
    expect(a).toBe("acme store");
    expect(statementNameKey("Acme Store #0977")).toBe(a);
  });

  it("keeps generic numbered names apart", () => {
    const pairs = [
      ["CHECK 1001", "CHECK 1002"],
      ["CHECK NO 1001", "CHECK NO 1002"],
      ["TRANSFER TO 1111", "TRANSFER TO 2222"],
      ["QXZ 101", "QXZ 102"],
    ];
    for (const [x, y] of pairs) {
      expect(statementNameKey(x)).not.toBe(statementNameKey(y));
      expect(statementNameKey(x)).toContain("1");
    }
  });

  it("returns null for empty input", () => {
    expect(statementNameKey(null)).toBeNull();
    expect(statementNameKey("")).toBeNull();
    expect(statementNameKey(" -- # ")).toBeNull();
  });
});

describe("payee aliases repository", () => {
  let t: TestDb;
  beforeEach(() => (t = openTestDb()));
  afterEach(() => t.close());

  it("upserts, replacing the payee of an existing key", async () => {
    const a = await t.repos.payees.insert({ name: "Acme" });
    const b = await t.repos.payees.insert({ name: "Bolt" });
    await t.repos.batch([aliasUpsertStatement("acme store", { payee_id: a.id })]);
    await t.repos.batch([aliasUpsertStatement("acme store", { payee_id: b.id })]);
    const found = await t.repos.payeeAliases.findByKeys(["acme store", "other"]);
    expect(found).toEqual([
      {
        alias_key: "acme store",
        payee_id: b.id,
        payee_name: "Bolt",
        default_category_id: null,
      },
    ]);
  });

  it("issues no SQL for an empty key list", async () => {
    t.calls.length = 0;
    expect(await t.repos.payeeAliases.findByKeys([])).toEqual([]);
    expect(t.calls).toEqual([]);
  });

  it("finds every key of a list longer than one chunk", async () => {
    const a = await t.repos.payees.insert({ name: "Acme" });
    const keys = Array.from({ length: 501 }, (_, i) => "store " + i);
    await t.repos.batch(keys.map((key) => aliasUpsertStatement(key, { payee_id: a.id })));
    expect(await t.repos.payeeAliases.findByKeys(keys)).toHaveLength(501);
  });

  it("hides archived payees", async () => {
    const a = await t.repos.payees.insert({ name: "Acme" });
    await t.repos.batch([aliasUpsertStatement("acme store", { payee_id: a.id })]);
    await t.repos.payees.archive(a.id);
    expect(await t.repos.payeeAliases.findByKeys(["acme store"])).toEqual([]);
  });

  it("removes aliases when the payee is deleted", async () => {
    const a = await t.repos.payees.insert({ name: "Acme" });
    await t.repos.batch([aliasUpsertStatement("acme store", { payee_id: a.id })]);
    await t.repos.payees.delete(a.id);
    const rows = await t.db.select("SELECT * FROM payee_aliases");
    expect(rows).toEqual([]);
  });

  it("moves aliases to the survivor on merge", async () => {
    const a = await t.repos.payees.insert({ name: "Acme" });
    const b = await t.repos.payees.insert({ name: "Bolt" });
    await t.repos.batch([aliasUpsertStatement("acme store", { payee_id: b.id })]);
    await t.repos.payees.merge(a.id, b.id);
    const found = await t.repos.payeeAliases.findByKeys(["acme store"]);
    expect(found.map((r) => r.payee_id)).toEqual([a.id]);
  });

  it("remembers the merged payee's own name for the survivor", async () => {
    const survivor = await t.repos.payees.insert({ name: "Bolt" });
    const source = await t.repos.payees.insert({ name: "Acme Store #0412" });
    await t.repos.payees.merge(survivor.id, source.id);
    const found = await t.repos.payeeAliases.findByKeys(["acme store"]);
    expect(found.map((r) => r.payee_id)).toEqual([survivor.id]);
  });

  it("keeps an alias another payee already has for the merged payee's name", async () => {
    const survivor = await t.repos.payees.insert({ name: "Bolt" });
    const source = await t.repos.payees.insert({ name: "Acme Store" });
    const other = await t.repos.payees.insert({ name: "Cedar" });
    await t.repos.batch([aliasUpsertStatement("acme store", { payee_id: other.id })]);
    await t.repos.payees.merge(survivor.id, source.id);
    const found = await t.repos.payeeAliases.findByKeys(["acme store"]);
    expect(found.map((r) => r.payee_id)).toEqual([other.id]);
  });

  it("adds no alias when another live payee has the same key", async () => {
    const one = await t.repos.payees.insert({ name: "Birch Loan 1111" });
    const two = await t.repos.payees.insert({ name: "Birch Loan 2222" });
    const three = await t.repos.payees.insert({ name: "Birch Loan 3333" });
    await t.repos.payees.merge(two.id, one.id);
    expect(await t.db.select("SELECT * FROM payee_aliases")).toEqual([]);
    const [match] = await matchImportPayees(t.repos, ["BIRCH LOAN 3333"]);
    expect([match.kind, match.payee_id]).toEqual(["exact", three.id]);
  });

  it("adds the alias when only the survivor or an archived payee has the same key", async () => {
    const one = await t.repos.payees.insert({ name: "Birch Loan 1111" });
    const two = await t.repos.payees.insert({ name: "Birch Loan 2222" });
    const old = await t.repos.payees.insert({ name: "Birch Loan 3333" });
    await t.repos.payees.archive(old.id);
    await t.repos.payees.merge(two.id, one.id);
    const found = await t.repos.payeeAliases.findByKeys(["birch loan"]);
    expect(found.map((r) => r.payee_id)).toEqual([two.id]);
  });

  it("adds no alias when the merged payee's name has no key", async () => {
    const survivor = await t.repos.payees.insert({ name: "Bolt" });
    const source = await t.repos.payees.insert({ name: "--" });
    expect(statementNameKey(source.name)).toBeNull();
    await t.repos.payees.merge(survivor.id, source.id);
    expect((await t.repos.payees.get(source.id))?.archived).toBe(true);
    expect(await t.db.select("SELECT * FROM payee_aliases")).toEqual([]);
  });

  it("points a by-name alias at the payee created in the batch, not an archived namesake", async () => {
    const old = await t.repos.payees.insert({ name: "Acme" });
    await t.repos.payees.archive(old.id);
    await t.repos.batch([
      { sql: "INSERT INTO payees (name) VALUES (?)", params: ["Acme"] },
      aliasUpsertStatement("acme store", { name: "Acme" }),
    ]);
    const found = await t.repos.payeeAliases.findByKeys(["acme store"]);
    expect(found).toHaveLength(1);
    expect(found[0].payee_id).not.toBe(old.id);
  });
});

describe("alias keys stored under the old apostrophe rule", () => {
  let t: TestDb;
  beforeEach(() => (t = openTestDb()));
  afterEach(() => t.close());

  it("a stored alias keyed 'zelda s' still matches a ZELDA'S line", async () => {
    const p = await t.repos.payees.insert({ name: "Zelda Diner Group" });
    await t.repos.batch([aliasUpsertStatement("zelda s", { payee_id: p.id })]);
    const [m] = await matchImportPayees(t.repos, ["ZELDA'S"]);
    expect(m).toMatchObject({ kind: "remembered", payee_id: p.id });
  });
});
