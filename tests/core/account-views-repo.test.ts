import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_ACCOUNT_VIEW_STATE,
  EMPTY_ACCOUNT_VIEW_CRITERIA,
  ValidationError,
  type AccountViewCriteria,
  type AccountViewInput,
  type AccountViewsRepo,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let repo: AccountViewsRepo;

const crit = (over: Partial<AccountViewCriteria> = {}): AccountViewCriteria => ({
  ...EMPTY_ACCOUNT_VIEW_CRITERIA,
  types: [],
  subtypes: [],
  accountIds: [],
  ...over,
});
const input = (name: string, over: Partial<AccountViewCriteria> = {}): AccountViewInput => ({
  name,
  criteria: crit(over),
  sort: { key: "name", direction: "desc" },
});

beforeEach(async () => {
  t = await openTestDb();
  repo = t.repos.accountViews;
});
afterEach(() => t.close());

describe("account views repo", () => {
  it("round-trips create, get and list ordered case-insensitively", async () => {
    const b = await repo.create(
      input("  beta ", { types: ["ASSET"], search: " x ", accountIds: [3, 1, 3] }),
    );
    const a = await repo.create(input("Alpha"));
    expect(b.name).toBe("beta");
    expect(b.criteria.types).toEqual(["ASSET"]);
    expect(b.sort).toEqual({ key: "name", direction: "desc" });
    const stored = await t.db.select<{ criteria_json: string }>(
      "SELECT criteria_json FROM account_views WHERE id = ?",
      [b.id],
    );
    expect(JSON.parse(stored[0].criteria_json)).toMatchObject({ search: "x", accountIds: [1, 3] });
    expect(await repo.get(b.id)).toEqual(b);
    expect((await repo.list()).map((v) => v.id)).toEqual([a.id, b.id]);
    expect(await repo.get(9999)).toBeNull();
  });

  it("orders list case-insensitively, not by code point", async () => {
    const apple = await repo.create(input("apple"));
    const banana = await repo.create(input("Banana"));
    expect((await repo.list()).map((v) => v.id)).toEqual([apple.id, banana.id]);
  });

  it("rejects blank, too long, preset-named and duplicate names", async () => {
    await repo.create(input("Bank"));
    await expect(repo.create(input("   "))).rejects.toBeInstanceOf(ValidationError);
    await expect(repo.create(input("x".repeat(81)))).rejects.toBeInstanceOf(ValidationError);
    await expect(repo.create(input("x".repeat(80)))).resolves.toBeDefined();
    await expect(repo.create(input("Expenses"))).rejects.toBeInstanceOf(ValidationError);
    await expect(repo.create(input("expenses"))).rejects.toBeInstanceOf(ValidationError);
    await expect(repo.create(input("bank"))).rejects.toThrow('A view named "bank" already exists.');
    await expect(repo.create(input("bank"))).rejects.toBeInstanceOf(ValidationError);
  });

  it("rejects invalid criteria and sort", async () => {
    const bad = { ...input("Bad"), criteria: { types: [] } } as unknown as AccountViewInput;
    await expect(repo.create(bad)).rejects.toBeInstanceOf(ValidationError);
    const badSort = {
      ...input("Bad"),
      sort: { key: "x", direction: "asc" },
    } as unknown as AccountViewInput;
    await expect(repo.create(badSort)).rejects.toBeInstanceOf(ValidationError);
    expect(await t.db.select("SELECT 1 FROM account_views")).toHaveLength(0);
  });

  it("updates, allows keeping or case-changing own name, and returns null for unknown id", async () => {
    const v = await repo.create(input("Bank"));
    await t.db.execute("UPDATE account_views SET updated_at = '2000-01-01 00:00:00' WHERE id = ?", [
      v.id,
    ]);
    const same = await repo.update(v.id, input("Bank", { search: "q" }));
    expect(same?.criteria.search).toBe("q");
    expect(same?.updated_at).not.toBe("2000-01-01 00:00:00");
    expect((await repo.update(v.id, input("bank")))?.name).toBe("bank");
    await repo.create(input("Other"));
    await expect(repo.update(v.id, input("OTHER"))).rejects.toThrow(
      'A view named "OTHER" already exists.',
    );
    await expect(repo.update(v.id, input("Loans"))).rejects.toBeInstanceOf(ValidationError);
    expect(await repo.update(9999, input("Zed"))).toBeNull();
  });

  it("delete returns true then false", async () => {
    const v = await repo.create(input("Bank"));
    expect(await repo.delete(v.id)).toBe(true);
    expect(await repo.delete(v.id)).toBe(false);
  });

  it("getState defaults, and setState upserts one row", async () => {
    expect(await repo.getState()).toEqual(DEFAULT_ACCOUNT_VIEW_STATE);
    const sort = { key: "balance", direction: "desc" } as const;
    await repo.setState({ ref: { kind: "preset", id: "loans" }, sort });
    await repo.setState({ ref: { kind: "preset", id: "income" }, sort });
    expect(await repo.getState()).toEqual({ ref: { kind: "preset", id: "income" }, sort });
    const rows = await t.db.select<{ view_ref: string }>("SELECT view_ref FROM account_view_state");
    expect(rows).toEqual([{ view_ref: "preset:income" }]);
    const v = await repo.create(input("Bank"));
    await repo.setState({ ref: { kind: "saved", id: v.id }, sort });
    expect(
      (await t.db.select<{ view_ref: string }>("SELECT view_ref FROM account_view_state"))[0]
        .view_ref,
    ).toBe(`saved:${v.id}`);
    expect((await repo.getState()).ref).toEqual({ kind: "saved", id: v.id });
  });

  it("round-trips per-view sorts and still reads the legacy plain-sort format", async () => {
    const sort = { key: "balance", direction: "desc" } as const;
    const viewSorts = {
      "preset:all": { key: "name", direction: "asc" },
      "preset:loans": sort,
    } as const;
    await repo.setState({ ref: { kind: "preset", id: "loans" }, sort, viewSorts });
    expect(await repo.getState()).toEqual({
      ref: { kind: "preset", id: "loans" },
      sort,
      viewSorts,
    });

    await t.db.execute(
      "UPDATE account_view_state SET sort_json = ? WHERE scope = 'accounts_page'",
      [JSON.stringify(sort)],
    );
    expect(await repo.getState()).toEqual({ ref: { kind: "preset", id: "loans" }, sort });

    await t.db.execute(
      "UPDATE account_view_state SET sort_json = ? WHERE scope = 'accounts_page'",
      [
        JSON.stringify({
          sort,
          byView: { "preset:all": { key: "bogus" }, nonsense: sort, "preset:income": sort },
        }),
      ],
    );
    expect((await repo.getState()).viewSorts).toEqual({ "preset:income": sort });

    await expect(
      repo.setState({ ref: { kind: "preset", id: "all" }, sort, viewSorts: { nonsense: sort } }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("setState to saved then delete falls back to the default and leaves the row", async () => {
    const v = await repo.create(input("Bank"));
    await repo.setState({
      ref: { kind: "saved", id: v.id },
      sort: DEFAULT_ACCOUNT_VIEW_STATE.sort,
    });
    await repo.delete(v.id);
    expect(await repo.getState()).toEqual(DEFAULT_ACCOUNT_VIEW_STATE);
    const rows = await t.db.select("SELECT 1 FROM account_view_state");
    expect(rows).toHaveLength(1);
  });

  it("getState falls back on unparsable or unknown stored state", async () => {
    const sortJson = JSON.stringify({ key: "name", direction: "asc" });
    const put = (ref: string, sort: string) =>
      t.db.execute(
        "INSERT INTO account_view_state (scope, view_ref, sort_json) VALUES ('accounts_page', ?, ?) ON CONFLICT(scope) DO UPDATE SET view_ref = excluded.view_ref, sort_json = excluded.sort_json",
        [ref, sort],
      );
    for (const [ref, sort] of [
      ["preset:nope", sortJson],
      ["garbage", sortJson],
      ["saved:0", sortJson],
      ["saved:77", sortJson],
      ["preset:loans", "{not json"],
      ["preset:loans", JSON.stringify({ key: "zzz", direction: "asc" })],
    ]) {
      await put(ref, sort);
      expect(await repo.getState()).toEqual(DEFAULT_ACCOUNT_VIEW_STATE);
    }
    await put("preset:loans", sortJson);
    expect((await repo.getState()).ref).toEqual({ kind: "preset", id: "loans" });
  });

  it("setState rejects invalid refs and sorts", async () => {
    const sort = DEFAULT_ACCOUNT_VIEW_STATE.sort;
    const bad = (ref: unknown, s: unknown = sort) => repo.setState({ ref, sort: s } as never);
    await expect(bad({ kind: "preset", id: "nope" })).rejects.toBeInstanceOf(ValidationError);
    await expect(bad({ kind: "saved", id: 0 })).rejects.toBeInstanceOf(ValidationError);
    await expect(bad({ kind: "saved", id: 1.5 })).rejects.toBeInstanceOf(ValidationError);
    await expect(bad({ kind: "other", id: 1 })).rejects.toBeInstanceOf(ValidationError);
    await expect(
      bad({ kind: "preset", id: "all" }, { key: "x", direction: "asc" }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(await t.db.select("SELECT 1 FROM account_view_state")).toHaveLength(0);
  });

  it("list throws a ValidationError naming a view with corrupt JSON", async () => {
    await t.db.execute(
      "INSERT INTO account_views (name, criteria_json, sort_json) VALUES ('Broken', '{oops', '{}')",
    );
    await expect(repo.list()).rejects.toBeInstanceOf(ValidationError);
    await expect(repo.list()).rejects.toThrow(/Broken/);
  });

  it("never sends row-returning SQL through batch", async () => {
    await repo.create(input("Bank"));
    await repo.setState({
      ref: { kind: "preset", id: "all" },
      sort: DEFAULT_ACCOUNT_VIEW_STATE.sort,
    });
    expect(t.calls.filter((c) => c.kind === "batch")).toHaveLength(0);
  });
});
