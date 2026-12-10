import { describe, expect, it } from "vitest";
import type {
  AccountTreeNode,
  AccountViewCriteria,
  AccountViewSort,
  LedgerAccount,
} from "../../src/core";
import {
  ACCOUNT_VIEW_PRESETS,
  DEFAULT_ACCOUNT_VIEW_SORT,
  DEFAULT_ACCOUNT_VIEW_STATE,
  EMPTY_ACCOUNT_VIEW_CRITERIA,
  matchAccountView,
  presetById,
  reportScopeForView,
  resolveAccountView,
  validateAccountViewCriteria,
  validateAccountViewSort,
  ValidationError,
} from "../../src/core";

const valid = () => ({
  types: ["LIABILITY", "ASSET"],
  subtypes: ["loan", "bank"],
  search: "  Chase ",
  accountIds: [5, 3, 5],
  hideZero: true,
  includeArchived: false,
});

describe("account view presets", () => {
  it("has the six presets in order with exact names and criteria", () => {
    expect(ACCOUNT_VIEW_PRESETS.map((p) => [p.id, p.name])).toEqual([
      ["all", "All accounts"],
      ["bank-cash", "Bank & cash"],
      ["credit-cards", "Credit cards"],
      ["loans", "Loans"],
      ["income", "Income"],
      ["expenses", "Expenses"],
    ]);
    const c = (id: Parameters<typeof presetById>[0]) => presetById(id).criteria;
    expect(c("all")).toEqual({
      types: [],
      subtypes: [],
      search: "",
      accountIds: [],
      hideZero: false,
      includeArchived: false,
    });
    expect(c("bank-cash")).toEqual({
      ...EMPTY_ACCOUNT_VIEW_CRITERIA,
      types: ["ASSET"],
      subtypes: ["bank", "cash", "savings"],
    });
    expect(c("credit-cards")).toEqual({
      ...EMPTY_ACCOUNT_VIEW_CRITERIA,
      types: ["LIABILITY"],
      subtypes: ["credit_card"],
    });
    expect(c("loans")).toEqual({
      ...EMPTY_ACCOUNT_VIEW_CRITERIA,
      types: ["LIABILITY"],
      subtypes: ["loan"],
    });
    expect(c("income")).toEqual({ ...EMPTY_ACCOUNT_VIEW_CRITERIA, types: ["INCOME"] });
    expect(c("expenses")).toEqual({ ...EMPTY_ACCOUNT_VIEW_CRITERIA, types: ["EXPENSE"] });
  });

  it("freezes constants and sets defaults", () => {
    expect(Object.isFrozen(ACCOUNT_VIEW_PRESETS)).toBe(true);
    expect(Object.isFrozen(EMPTY_ACCOUNT_VIEW_CRITERIA)).toBe(true);
    expect(Object.isFrozen(EMPTY_ACCOUNT_VIEW_CRITERIA.types)).toBe(true);
    expect(Object.isFrozen(presetById("bank-cash").criteria.subtypes)).toBe(true);
    expect(Object.isFrozen(DEFAULT_ACCOUNT_VIEW_STATE)).toBe(true);
    expect(Object.isFrozen(DEFAULT_ACCOUNT_VIEW_STATE.ref)).toBe(true);
    expect(Object.isFrozen(DEFAULT_ACCOUNT_VIEW_SORT)).toBe(true);
    for (const p of ACCOUNT_VIEW_PRESETS) {
      expect(Object.isFrozen(p)).toBe(true);
      expect(Object.isFrozen(p.criteria)).toBe(true);
      expect(Object.isFrozen(p.criteria.types)).toBe(true);
      expect(Object.isFrozen(p.criteria.subtypes)).toBe(true);
      expect(Object.isFrozen(p.criteria.accountIds)).toBe(true);
    }
    expect(DEFAULT_ACCOUNT_VIEW_SORT).toEqual({ key: "tree", direction: "asc" });
    expect(DEFAULT_ACCOUNT_VIEW_STATE).toEqual({
      ref: { kind: "preset", id: "all" },
      sort: { key: "tree", direction: "asc" },
    });
  });

  it("presetById rejects an unknown id", () => {
    expect(() => presetById("nope" as never)).toThrow(ValidationError);
    expect(presetById("loans").name).toBe("Loans");
  });
});

describe("validateAccountViewCriteria", () => {
  it("normalizes: trims search, dedupes and sorts, returns a new object", () => {
    const input = valid();
    const snapshot = JSON.parse(JSON.stringify(input));
    const out = validateAccountViewCriteria(input);
    expect(out).toEqual({
      types: ["ASSET", "LIABILITY"],
      subtypes: ["bank", "loan"],
      search: "Chase",
      accountIds: [3, 5],
      hideZero: true,
      includeArchived: false,
    });
    expect(out).not.toBe(input);
    expect(input).toEqual(snapshot);
  });

  it("accepts the presets' criteria and the 'none' subtype", () => {
    for (const p of ACCOUNT_VIEW_PRESETS) {
      expect(validateAccountViewCriteria(p.criteria)).toEqual(p.criteria);
    }
    expect(validateAccountViewCriteria({ ...valid(), subtypes: ["none"] }).subtypes).toEqual([
      "none",
    ]);
  });

  it("accepts a 200-char search and rejects 201 after trim", () => {
    expect(
      validateAccountViewCriteria({ ...valid(), search: ` ${"a".repeat(200)} ` }).search,
    ).toHaveLength(200);
    expect(() => validateAccountViewCriteria({ ...valid(), search: "a".repeat(201) })).toThrow(
      /search/,
    );
  });

  it.each([
    ["non-object", null, /criteria/],
    ["array", [], /criteria/],
    [
      "missing field",
      (() => {
        const v: Record<string, unknown> = valid();
        delete v.hideZero;
        return v;
      })(),
      /hideZero/,
    ],
    ["extra field", { ...valid(), extra: 1 }, /extra/],
    ["bad type", { ...valid(), types: ["BOGUS"] }, /types/],
    ["types not array", { ...valid(), types: "ASSET" }, /types/],
    ["types not iterable", { ...valid(), types: 5 }, /types/],
    ["subtypes not iterable", { ...valid(), subtypes: 5 }, /subtypes/],
    ["accountIds not array", { ...valid(), accountIds: 5 }, /accountIds/],
    ["accountIds string value", { ...valid(), accountIds: "1" }, /accountIds/],
    ["bad subtype", { ...valid(), subtypes: ["checking"] }, /subtypes/],
    ["search not string", { ...valid(), search: 5 }, /search/],
    ["accountIds zero", { ...valid(), accountIds: [0] }, /accountIds/],
    ["accountIds fraction", { ...valid(), accountIds: [1.5] }, /accountIds/],
    ["accountIds string", { ...valid(), accountIds: ["1"] }, /accountIds/],
    ["accountIds unsafe", { ...valid(), accountIds: [Number.MAX_SAFE_INTEGER + 1] }, /accountIds/],
    ["hideZero wrong type", { ...valid(), hideZero: "yes" }, /hideZero/],
    ["includeArchived wrong type", { ...valid(), includeArchived: 1 }, /includeArchived/],
  ])("rejects %s", (_label, value, pattern) => {
    expect(() => validateAccountViewCriteria(value)).toThrow(ValidationError);
    expect(() => validateAccountViewCriteria(value)).toThrow(pattern);
  });
});

describe("validateAccountViewSort", () => {
  it("accepts every key and direction, returning a copy", () => {
    for (const key of [
      "tree",
      "name",
      "type",
      "subtype",
      "last4",
      "own",
      "balance",
      "reconciled",
    ]) {
      for (const direction of ["asc", "desc"]) {
        const input = { key, direction };
        const out = validateAccountViewSort(input);
        expect(out).toEqual(input);
        expect(out).not.toBe(input);
      }
    }
  });

  it.each([
    ["non-object", "name"],
    ["bad key", { key: "date", direction: "asc" }],
    ["old-style unknown key", { key: "total", direction: "asc" }],
    ["bad direction", { key: "name", direction: "up" }],
    ["missing direction", { key: "name" }],
  ])("rejects %s", (_label, value) => {
    expect(() => validateAccountViewSort(value)).toThrow(ValidationError);
  });
});

// ---- matching / resolution / report scope ----

let nextId = 1;
const acct = (
  name: string,
  type: LedgerAccount["type"],
  parent: LedgerAccount | null,
  extra: Partial<LedgerAccount> = {},
): LedgerAccount => ({
  id: nextId++,
  name,
  type,
  subtype: null,
  parent_id: parent?.id ?? null,
  placeholder: false,
  system_role: null,
  last4: null,
  gnucash_guid: null,
  archived: false,
  ...extra,
});

function fixture() {
  nextId = 1;
  const assets = acct("Assets", "ASSET", null, { placeholder: true });
  const bank = acct("Bank", "ASSET", assets);
  const checking = acct("Checking", "ASSET", bank, { subtype: "bank" });
  const savings = acct("Savings", "ASSET", bank, { subtype: "savings" });
  const deep = acct("Deep", "ASSET", savings);
  const oldBank = acct("OldBank", "ASSET", assets, { subtype: "bank", archived: true });
  const liab = acct("Liabilities", "LIABILITY", null, { placeholder: true });
  const card = acct("Visa", "LIABILITY", liab, { subtype: "credit_card" });
  const exp = acct("Expenses", "EXPENSE", null, { placeholder: true });
  const food = acct("Food", "EXPENSE", exp);
  const uncat = acct("Uncategorized", "EXPENSE", exp, { system_role: "uncategorized" });
  const inc = acct("Income", "INCOME", null, { placeholder: true });
  const accounts = [
    assets,
    bank,
    checking,
    savings,
    deep,
    oldBank,
    liab,
    card,
    exp,
    food,
    uncat,
    inc,
  ];
  const raw: Record<number, number> = {
    [checking.id]: 10000,
    [savings.id]: 5000,
    [deep.id]: 1000,
    [oldBank.id]: 700,
    [card.id]: -2500,
    [food.id]: 300,
    [uncat.id]: 0,
  };
  const node = (a: LedgerAccount, children: AccountTreeNode[]): AccountTreeNode => {
    const own = raw[a.id] ?? 0;
    return {
      account: a,
      own_balance_cents: own,
      rolled_up_balance_cents: own + children.reduce((n, c) => n + c.rolled_up_balance_cents, 0),
      children,
    };
  };
  const tree = [
    node(assets, [
      node(bank, [node(checking, []), node(savings, [node(deep, [])])]),
      node(oldBank, []),
    ]),
    node(liab, [node(card, [])]),
    node(exp, [node(food, []), node(uncat, [])]),
    node(inc, []),
  ];
  return {
    accounts,
    tree,
    a: { inc, assets, bank, checking, savings, deep, oldBank, liab, card, exp, food, uncat },
  };
}
const crit = (o: Partial<AccountViewCriteria> = {}): AccountViewCriteria => ({
  ...EMPTY_ACCOUNT_VIEW_CRITERIA,
  ...o,
});
const SORT_TREE = { key: "tree", direction: "asc" } as const;

describe("matchAccountView", () => {
  it("returns non-archived accounts in order for empty criteria", () => {
    const { accounts, a } = fixture();
    const ids = matchAccountView(crit(), accounts);
    expect(ids).toEqual(accounts.filter((x) => x !== a.oldBank).map((x) => x.id));
    const reversed = [...accounts].reverse();
    expect(matchAccountView(crit(), reversed)).toEqual(
      reversed.filter((x) => x !== a.oldBank).map((x) => x.id),
    );
  });
  it("ANDs types and subtypes (including 'none')", () => {
    const { accounts, a } = fixture();
    expect(matchAccountView(crit({ types: ["ASSET"], subtypes: ["bank"] }), accounts)).toEqual([
      a.checking.id,
    ]);
    expect(matchAccountView(crit({ types: ["ASSET"], subtypes: ["none"] }), accounts)).toEqual([
      a.assets.id,
      a.bank.id,
      a.deep.id,
    ]);
    expect(matchAccountView(crit({ types: ["EQUITY"] }), accounts)).toEqual([]);
  });
  it("searches the full path case-insensitively, roots included", () => {
    const { accounts, a } = fixture();
    expect(matchAccountView(crit({ search: "bank:CHECK" }), accounts)).toEqual([a.checking.id]);
    expect(matchAccountView(crit({ search: "assets:" }), accounts)).toEqual([
      a.bank.id,
      a.checking.id,
      a.savings.id,
      a.deep.id,
    ]);
  });
  it("hand-picked ids include descendants; absent ids restrict to nothing", () => {
    const { accounts, a } = fixture();
    expect(matchAccountView(crit({ accountIds: [a.savings.id] }), accounts)).toEqual([
      a.savings.id,
      a.deep.id,
    ]);
    expect(matchAccountView(crit({ accountIds: [9999] }), accounts)).toEqual([]);
    expect(matchAccountView(crit({ accountIds: [9999, a.card.id] }), accounts)).toEqual([
      a.card.id,
    ]);
  });
  it("excludes archived unless includeArchived", () => {
    const { accounts, a } = fixture();
    expect(matchAccountView(crit({ search: "oldbank" }), accounts)).toEqual([]);
    expect(matchAccountView(crit({ search: "oldbank", includeArchived: true }), accounts)).toEqual([
      a.oldBank.id,
    ]);
  });
  it("hideZero drops zero/missing and throws without a map", () => {
    const { accounts, a } = fixture();
    expect(() => matchAccountView(crit({ hideZero: true }), accounts)).toThrow(ValidationError);
    const map = new Map([
      [a.checking.id, 5],
      [a.card.id, 0],
    ]);
    expect(matchAccountView(crit({ hideZero: true }), accounts, map)).toEqual([a.checking.id]);
  });
});

describe("resolveAccountView", () => {
  it("Bank & cash preset: tree mode shows assets plus context ancestors", () => {
    const { tree, a } = fixture();
    const r = resolveAccountView(tree, presetById("bank-cash").criteria, SORT_TREE);
    expect(r.rows.map((x) => [x.account.id, x.matched, x.depth])).toEqual([
      [a.assets.id, false, 0],
      [a.bank.id, false, 1],
      [a.checking.id, true, 2],
      [a.savings.id, true, 2],
    ]);
    expect(r.rows[2].path).toBe("Assets:Bank:Checking");
    expect(r.matchedIds).toEqual([a.checking.id, a.savings.id]);
    expect(r.totals).toEqual({
      byType: [{ type: "ASSET", total_cents: 15000, count: 2 }],
      net_cents: 15000,
    });
  });
  it("hand-picking a parent includes a grandchild; parent+child totals are not double-counted", () => {
    const { tree, a } = fixture();
    const r = resolveAccountView(tree, crit({ accountIds: [a.savings.id] }), SORT_TREE);
    expect(r.matchedIds).toEqual([a.savings.id, a.deep.id]);
    expect(r.totals.byType).toEqual([{ type: "ASSET", total_cents: 6000, count: 2 }]);
    const savings = r.rows.find((x) => x.account.id === a.savings.id);
    expect(savings?.own_balance_cents).toBe(5000);
    expect(savings?.rolled_up_balance_cents).toBe(6000);
  });
  it("uses natural sign and net = assets - liabilities; null with an expense", () => {
    const { tree, a } = fixture();
    const r = resolveAccountView(tree, crit({ accountIds: [a.checking.id, a.card.id] }), SORT_TREE);
    const card = r.rows.find((x) => x.account.id === a.card.id);
    expect(card?.own_balance_cents).toBe(2500);
    expect(r.totals.byType.map((t) => t.type)).toEqual(["ASSET", "LIABILITY"]);
    expect(r.totals.net_cents).toBe(10000 - 2500);
    const mixed = resolveAccountView(
      tree,
      crit({ accountIds: [a.checking.id, a.food.id] }),
      SORT_TREE,
    );
    expect(mixed.totals.net_cents).toBeNull();
    expect(resolveAccountView(tree, crit({ types: ["EQUITY"] }), SORT_TREE).totals).toEqual({
      byType: [],
      net_cents: null,
    });
  });
  it("hideZero uses rolled natural balances (a zero parent with a non-zero child stays)", () => {
    const { tree, a } = fixture();
    const r = resolveAccountView(tree, crit({ types: ["EXPENSE"], hideZero: true }), SORT_TREE);
    expect(r.matchedIds).toEqual([a.exp.id, a.food.id]);
  });
  it("includes archived matches in tree mode only when requested", () => {
    const { tree, a } = fixture();
    expect(resolveAccountView(tree, crit({ search: "oldbank" }), SORT_TREE).rows).toHaveLength(0);
    const r = resolveAccountView(
      tree,
      crit({ search: "oldbank", includeArchived: true }),
      SORT_TREE,
    );
    expect(r.rows.map((x) => x.account.id)).toEqual([a.assets.id, a.oldBank.id]);
  });
  // Sorting keeps the tree hierarchy: siblings are ordered within their parent.
  // (Replaces the former "flat sort" tests, which asserted the old flatten-on-sort behaviour.)
  type ResolveOpts = Parameters<typeof resolveAccountView>[3];
  const names = (r: { rows: Array<{ account: LedgerAccount }> }) =>
    r.rows.map((x) => x.account.name);
  const sorted = (
    key: AccountViewSort["key"],
    direction: "asc" | "desc",
    c = crit(),
    opts?: ResolveOpts,
  ) => resolveAccountView(fixture().tree, c, { key, direction }, opts);

  it("name sort keeps hierarchy and orders siblings asc/desc", () => {
    const { tree } = fixture();
    const asc = resolveAccountView(tree, crit(), { key: "name", direction: "asc" });
    expect(names(asc)).toEqual([
      "Assets",
      "Bank",
      "Checking",
      "Savings",
      "Deep",
      "Expenses",
      "Food",
      "Uncategorized",
      "Income",
      "Liabilities",
      "Visa",
    ]);
    expect(asc.rows.map((x) => x.depth)).toEqual([0, 1, 2, 2, 3, 0, 1, 1, 0, 0, 1]);
    const desc = resolveAccountView(tree, crit(), { key: "name", direction: "desc" });
    expect(names(desc)).toEqual([
      "Liabilities",
      "Visa",
      "Income",
      "Expenses",
      "Uncategorized",
      "Food",
      "Assets",
      "Bank",
      "Savings",
      "Deep",
      "Checking",
    ]);
  });
  it("name sort is case-insensitive and ties fall back to id", () => {
    nextId = 1;
    const mk = (name: string) => acct(name, "ASSET", null);
    const [b, upper, lower] = [mk("beta"), mk("Alpha"), mk("alpha")];
    const leaf = (account: LedgerAccount): AccountTreeNode => ({
      account,
      own_balance_cents: 0,
      rolled_up_balance_cents: 0,
      children: [],
    });
    const tree = [leaf(b), leaf(lower), leaf(upper)];
    const asc = resolveAccountView(tree, crit(), { key: "name", direction: "asc" });
    expect(asc.rows.map((x) => x.account.id)).toEqual([upper.id, lower.id, b.id]);
    // Equal balances: ties resolved by name then id, in both directions.
    const bal = resolveAccountView(tree, crit(), { key: "balance", direction: "desc" });
    expect(bal.rows.map((x) => x.account.id)).toEqual([upper.id, lower.id, b.id]);
  });
  it("balance sort uses rolled-up natural balance within each parent", () => {
    const desc = sorted("balance", "desc");
    expect(names(desc)).toEqual([
      "Assets",
      "Bank",
      "Checking",
      "Savings",
      "Deep",
      "Liabilities",
      "Visa",
      "Expenses",
      "Food",
      "Uncategorized",
      "Income",
    ]);
    const asc = sorted("balance", "asc");
    expect(names(asc)).toEqual([
      "Income",
      "Expenses",
      "Uncategorized",
      "Food",
      "Liabilities",
      "Visa",
      "Assets",
      "Bank",
      "Savings",
      "Deep",
      "Checking",
    ]);
    expect(desc.rows.find((x) => x.account.name === "Savings")?.rolled_up_balance_cents).toBe(6000);
  });
  it("own sort uses own balance, not rolled-up", () => {
    // Bank children: Checking own 10000, Savings own 5000 (rolled 6000).
    const asc = sorted("own", "asc", crit({ types: ["ASSET"] }));
    expect(names(asc)).toEqual(["Assets", "Bank", "Savings", "Deep", "Checking"]);
    const desc = sorted("own", "desc", crit({ types: ["ASSET"] }));
    expect(names(desc)).toEqual(["Assets", "Bank", "Checking", "Savings", "Deep"]);
    expect(
      sorted("own", "desc")
        .rows.filter((x) => x.depth === 0)
        .map((x) => x.account.name),
    ).toEqual(["Assets", "Expenses", "Income", "Liabilities"]);
  });
  it("type sort orders roots by type order, ties by name", () => {
    expect(
      names(sorted("type", "asc")).filter((n) =>
        ["Assets", "Liabilities", "Income", "Expenses"].includes(n),
      ),
    ).toEqual(["Assets", "Liabilities", "Income", "Expenses"]);
    const desc = sorted("type", "desc");
    expect(desc.rows.filter((x) => x.depth === 0).map((x) => x.account.name)).toEqual([
      "Expenses",
      "Income",
      "Liabilities",
      "Assets",
    ]);
    expect(names(desc).slice(0, 3)).toEqual(["Expenses", "Food", "Uncategorized"]);
  });
  it("subtype sort puts null last in both directions", () => {
    const c = crit({ includeArchived: true, types: ["ASSET"] });
    // Assets children: Bank (null subtype), OldBank (bank, archived).
    expect(names(sorted("subtype", "asc", c)).slice(0, 2)).toEqual(["Assets", "OldBank"]);
    expect(names(sorted("subtype", "desc", c)).slice(0, 2)).toEqual(["Assets", "OldBank"]);
    // Bank children: bank < savings.
    expect(names(sorted("subtype", "asc", c))).toEqual([
      "Assets",
      "OldBank",
      "Bank",
      "Checking",
      "Savings",
      "Deep",
    ]);
    expect(names(sorted("subtype", "desc", c))).toEqual([
      "Assets",
      "OldBank",
      "Bank",
      "Savings",
      "Deep",
      "Checking",
    ]);
  });
  it("last4 sort orders by value and puts null last in both directions", () => {
    const f = fixture();
    f.a.checking.last4 = "5555";
    f.a.savings.last4 = "1111";
    const c = crit({ types: ["ASSET"] });
    const run = (direction: "asc" | "desc") =>
      names(resolveAccountView(f.tree, c, { key: "last4", direction }));
    expect(run("asc")).toEqual(["Assets", "Bank", "Savings", "Deep", "Checking"]);
    expect(run("desc")).toEqual(["Assets", "Bank", "Checking", "Savings", "Deep"]);
    f.a.savings.last4 = null;
    expect(run("asc")).toEqual(["Assets", "Bank", "Checking", "Savings", "Deep"]);
    expect(run("desc")).toEqual(["Assets", "Bank", "Checking", "Savings", "Deep"]);
  });
  it("reconciled sort uses the supplied map; missing entries last in both directions", () => {
    const f = fixture();
    const c = crit({ types: ["ASSET"] });
    const run = (direction: "asc" | "desc", m?: Map<number, number>) =>
      names(
        resolveAccountView(f.tree, c, { key: "reconciled", direction }, { reconciledCents: m }),
      );
    const both = new Map([
      [f.a.checking.id, 100],
      [f.a.savings.id, 500],
    ]);
    expect(run("asc", both)).toEqual(["Assets", "Bank", "Checking", "Savings", "Deep"]);
    expect(run("desc", both)).toEqual(["Assets", "Bank", "Savings", "Deep", "Checking"]);
    const onlySavings = new Map([[f.a.savings.id, 500]]);
    expect(run("asc", onlySavings)).toEqual(["Assets", "Bank", "Savings", "Deep", "Checking"]);
    expect(run("desc", onlySavings)).toEqual(["Assets", "Bank", "Savings", "Deep", "Checking"]);
    // No map at all: every value missing, so name order.
    expect(run("asc")).toEqual(["Assets", "Bank", "Checking", "Savings", "Deep"]);
  });
  it("every key and direction keeps children contiguous under their parent", () => {
    const keys = ["name", "type", "subtype", "last4", "own", "balance", "reconciled"] as const;
    for (const key of keys) {
      for (const direction of ["asc", "desc"] as const) {
        const f = fixture();
        const r = resolveAccountView(f.tree, crit({ includeArchived: true }), { key, direction });
        expect(r.rows).toHaveLength(12);
        const stack: number[] = [];
        r.rows.forEach((row, i) => {
          if (i === 0) expect(row.depth).toBe(0);
          else expect(row.depth).toBeLessThanOrEqual(r.rows[i - 1].depth + 1);
          stack.length = row.depth;
          const parent = stack[row.depth - 1];
          expect(row.account.parent_id ?? undefined).toBe(row.depth === 0 ? undefined : parent);
          stack[row.depth] = row.account.id;
        });
      }
    }
  });
  it("sorting keeps context ancestors and leaves matchedIds and totals unchanged", () => {
    const { tree, a } = fixture();
    const c = presetById("bank-cash").criteria;
    const base = resolveAccountView(tree, c, SORT_TREE);
    const r = resolveAccountView(tree, c, { key: "name", direction: "desc" });
    expect(r.rows.map((x) => [x.account.id, x.matched, x.depth])).toEqual([
      [a.assets.id, false, 0],
      [a.bank.id, false, 1],
      [a.savings.id, true, 2],
      [a.checking.id, true, 2],
    ]);
    expect([...r.matchedIds].sort()).toEqual([...base.matchedIds].sort());
    expect(r.totals).toEqual(base.totals);
  });
  it("orders all five types in type sort and totals", () => {
    const { tree, a } = fixture();
    const salary = acct("Salary", "INCOME", a.inc);
    const equity = acct("Opening", "EQUITY", null);
    const leaf = (account: LedgerAccount, raw: number): AccountTreeNode => ({
      account,
      own_balance_cents: raw,
      rolled_up_balance_cents: raw,
      children: [],
    });
    tree.unshift(leaf(equity, -900));
    tree.find((n) => n.account.id === a.inc.id)?.children.push(leaf(salary, -4000));
    const c = crit({
      accountIds: [a.checking.id, a.card.id, a.food.id, salary.id, equity.id],
    });
    const r = resolveAccountView(tree, c, { key: "type", direction: "asc" });
    expect(r.rows.filter((x) => x.matched).map((x) => x.account.type)).toEqual([
      "ASSET",
      "LIABILITY",
      "INCOME",
      "EXPENSE",
      "EQUITY",
    ]);
    expect(r.totals.byType).toEqual([
      { type: "ASSET", total_cents: 10000, count: 1 },
      { type: "LIABILITY", total_cents: 2500, count: 1 },
      { type: "INCOME", total_cents: 4000, count: 1 },
      { type: "EXPENSE", total_cents: 300, count: 1 },
      { type: "EQUITY", total_cents: 900, count: 1 },
    ]);
    expect(r.totals.net_cents).toBeNull();
  });
  it("tree mode keeps the input (natural) sibling order, unlike name order", () => {
    const { tree } = fixture();
    // Reverse the roots and every child list so natural order is not alphabetical.
    const reverseAll = (nodes: typeof tree): typeof tree =>
      [...nodes].reverse().map((n) => ({ ...n, children: reverseAll(n.children) }));
    const shuffled = reverseAll(tree);
    const flatNames = (nodes: typeof tree): string[] =>
      nodes.flatMap((n) => [n.account.name, ...flatNames(n.children)]);
    const natural = resolveAccountView(shuffled, crit({ includeArchived: true }), SORT_TREE);
    const byName = resolveAccountView(shuffled, crit({ includeArchived: true }), {
      key: "name",
      direction: "asc",
    });
    const naturalNames = natural.rows.map((r) => r.account.name);
    expect(naturalNames).toEqual(flatNames(shuffled));
    expect(naturalNames).not.toEqual(byName.rows.map((r) => r.account.name));
  });
  it("tree mode ignores direction", () => {
    const { tree } = fixture();
    const asc = resolveAccountView(tree, crit(), { key: "tree", direction: "asc" });
    const desc = resolveAccountView(tree, crit(), { key: "tree", direction: "desc" });
    expect(desc).toEqual(asc);
  });
});

describe("reportScopeForView", () => {
  it("empty criteria is unscoped", () => {
    const { accounts, a } = fixture();
    expect(reportScopeForView(EMPTY_ACCOUNT_VIEW_CRITERIA, accounts, a.uncat.id)).toEqual({
      includeUncategorized: false,
      scoped: false,
    });
  });
  it("splits roles and maps the uncategorized account", () => {
    const { accounts, a } = fixture();
    const s = reportScopeForView(
      crit({ accountIds: [a.checking.id, a.card.id, a.exp.id] }),
      accounts,
      a.uncat.id,
    );
    expect(s).toEqual({
      accountIds: [a.checking.id, a.card.id],
      categoryIds: [a.exp.id, a.food.id],
      includeUncategorized: true,
      scoped: true,
    });
    const noUncat = reportScopeForView(crit({ accountIds: [a.food.id] }), accounts, a.uncat.id);
    expect(noUncat.includeUncategorized).toBe(false);
    expect(noUncat.accountIds).toBeUndefined();
  });
  it("keeps archived accounts in scope and ignores hideZero", () => {
    const { accounts, a } = fixture();
    const s = reportScopeForView(crit({ search: "oldbank", hideZero: true }), accounts, null);
    expect(s.accountIds).toEqual([a.oldBank.id]);
  });
  it("income-only view is unscoped; nothing matched yields an empty scope", () => {
    const { accounts } = fixture();
    expect(reportScopeForView(crit({ types: ["INCOME"] }), accounts, null)).toEqual({
      includeUncategorized: false,
      scoped: false,
    });
    expect(reportScopeForView(crit({ search: "zzz" }), accounts, null)).toEqual({
      accountIds: [],
      includeUncategorized: false,
      scoped: true,
    });
  });
});
