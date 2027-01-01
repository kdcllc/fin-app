import { describe, expect, it } from "vitest";
import type { AccountStatement, PlanLineStatus, PlanSuggestion, StatementLine } from "../src/core";
import {
  applyDirections,
  applyToSimilar,
  carryOver,
  directionsFor,
  payeeNameKey,
  pairLines,
  setByUser,
  similarLines,
  type CarryInput,
  type LineChoice,
} from "../src/pages/statements/line-choices";

type TestLine = StatementLine & {
  status: PlanLineStatus;
  match: { transaction_id: number } | null;
};
const L = (key: string, amount: number, over: Partial<TestLine> = {}): TestLine => ({
  line_key: key,
  date: "2031-02-03",
  amount_cents: amount,
  payee: "Zeta Mart",
  memo: null,
  check_number: null,
  raw: "ZETA MART 1",
  status: "new",
  match: null,
  ...over,
});
const C = (over: Partial<LineChoice> = {}): LineChoice => ({
  action: "import",
  counterpart: "5",
  payee: "Zeta Mart",
  ...over,
});
const statement = (lines: StatementLine[]): AccountStatement => ({
  key: null,
  currency: null,
  period_start: null,
  period_end: null,
  ledger_balance: null,
  lines,
  unparsed: [],
});

describe("pairLines", () => {
  it("pairs by line_key first, even when the rest of the line differs", () => {
    const p = pairLines([L("a", -500), L("b", -700)], [L("b", 900, { date: "2031-03-01" })]);
    expect(p.get("b")?.line_key).toBe("b");
  });

  it("then pairs by date, absolute amount, statement text and occurrence, each line once", () => {
    const old = [L("a", -500), L("b", -500)];
    const p = pairLines(old, [L("x", 500), L("y", 500), L("z", 500)]);
    expect([p.get("x")?.line_key, p.get("y")?.line_key, p.get("z")]).toEqual(["a", "b", undefined]);
  });

  it("does not pair lines with another date, amount or text", () => {
    const p = pairLines(
      [L("a", -500)],
      [L("x", 500, { date: "2031-02-04" }), L("y", 501), L("z", 500, { payee: "Other Shop" })],
    );
    expect(p.size).toBe(0);
  });
});

describe("directions", () => {
  it("carries a direction across a sign change and flips only lines that differ", () => {
    const user = { lines: [L("a", -500), L("b", -700)], byKey: { a: "out" as const } };
    const rebuilt = statement([L("x", 500), L("y", 700)]);
    const byKey = directionsFor(rebuilt, user);
    expect(byKey).toEqual({ x: "out" });
    const applied = applyDirections(rebuilt, byKey);
    expect(applied.lines.map((l) => l.amount_cents)).toEqual([-500, 700]);
  });

  it("returns the same statement when every direction is already right", () => {
    const s = statement([L("a", -500)]);
    expect(applyDirections(s, { a: "out" })).toBe(s);
    expect(directionsFor(s, null)).toEqual({});
  });
});

describe("carryOver", () => {
  const carry = (
    oldChoice: LineChoice,
    over: Partial<CarryInput> & { oldStatus?: PlanLineStatus; newStatus?: PlanLineStatus } = {},
  ) => {
    const { oldStatus = "new", newStatus = "new", ...input } = over;
    return carryOver({
      oldLines: [L("a", -500, { status: oldStatus })],
      oldChoices: { a: oldChoice },
      newLines: [
        L("a", -500, {
          status: newStatus,
          match: newStatus === "match" ? { transaction_id: 41 } : null,
        }),
      ],
      fresh: {
        a: C({
          counterpart: "9",
          payee: "Fresh",
          action: newStatus === "match" ? "link" : "import",
        }),
      },
      newAccountId: 7,
      suggestFor: () => null,
      ...input,
    });
  };

  it("gives an untouched line the new suggestions", () => {
    expect(carry(C()).choices.a).toEqual(C({ counterpart: "9", payee: "Fresh" }));
  });

  it("keeps the fields the user set and refreshes the rest", () => {
    const payee = carry(setByUser(C(), "payee", { payee: "Mine" })).choices.a;
    expect(payee).toMatchObject({ payee: "Mine", counterpart: "9", set: { payee: true } });
    const category = carry(setByUser(C(), "category", { counterpart: "6" })).choices.a;
    expect(category).toMatchObject({ payee: "Fresh", counterpart: "6", set: { category: true } });
    const skip = carry(setByUser(C(), "action", { action: "ignore" })).choices.a;
    expect(skip).toMatchObject({ action: "ignore", set: { action: true } });
  });

  it("keeps edits on a line whose sign and key changed", () => {
    const r = carry(setByUser(C(), "category", { counterpart: "6" }), {
      newLines: [L("q", 500)],
      fresh: { q: C({ counterpart: "9" }) },
    });
    expect(r.choices.q.counterpart).toBe("6");
  });

  it("clears a category equal to the new account, uses the suggestion and counts it", () => {
    const r = carry(setByUser(C(), "category", { counterpart: "7" }));
    expect(r.choices.a.counterpart).toBe("9");
    expect(r.choices.a.set?.category).toBeUndefined();
    expect(r.clearedCategories).toBe(1);
  });

  it("uses the suggestion of a payee the user set, unless the category is set too", () => {
    const s: PlanSuggestion = { account_id: 12, source: "payee_default" };
    const suggestFor = (p: string) => (p === "Mine" ? s : null);
    const mine = setByUser(C(), "payee", { payee: "Mine" });
    expect(carry(mine, { suggestFor }).choices.a).toMatchObject({
      counterpart: "12",
      suggestion: s,
    });
    const both = setByUser(mine, "category", { counterpart: "6" });
    expect(carry(both, { suggestFor }).choices.a.counterpart).toBe("6");
    expect(carry(mine, { suggestFor: "keep" }).choices.a.counterpart).toBe("5");
  });

  it("drops Link when the line has no match any more and keeps it when it has", () => {
    const link = setByUser(C(), "action", { action: "link" });
    expect(carry(link, { oldStatus: "match" }).choices.a.action).toBe("import");
    expect(carry(link, { oldStatus: "match", newStatus: "match" }).choices.a.action).toBe("link");
  });

  it("turns a user-set Import into Link unless the match is the one the user saw", () => {
    const at = (id: number) => ({
      newLines: [L("a", -500, { status: "match", match: { transaction_id: id } })],
      fresh: { a: C({ action: "link" }) },
    });
    const noMatch = setByUser(C(), "action", { action: "import", importedOver: null });
    expect(carry(noMatch, at(41)).choices.a.action).toBe("link");
    const over41 = setByUser(C(), "action", { action: "import", importedOver: 41 });
    expect(carry(over41, at(41)).choices.a).toMatchObject({ action: "import", importedOver: 41 });
    const moved = carry(over41, at(42)).choices.a;
    expect(moved.action).toBe("link");
    expect(moved.set?.action).toBeUndefined();
    // Without a match in between, the transaction the user saw is still remembered.
    const between = carry(over41, {}).choices.a;
    expect(between.action).toBe("import");
    expect(carry(between, at(41)).choices.a.action).toBe("import");
    expect(carry(between, at(42)).choices.a.action).toBe("link");
  });
});

describe("similar lines", () => {
  const line = (line_key: string, nameKey: string | null, status: PlanLineStatus = "new") => ({
    line_key,
    nameKey,
    status,
  });
  const lines = [
    line("a", "zeta"),
    line("b", "zeta"),
    line("c", "zeta", "match"),
    line("d", "zeta", "already_imported"),
    line("e", "other"),
  ];

  it("copies only the fields the user set, to unset importable lines with the same name", () => {
    const choices = {
      a: setByUser(C(), "payee", { payee: "Mine" }),
      b: setByUser(C(), "payee", { payee: "Own" }),
      c: C(),
      d: C(),
      e: C(),
    };
    expect(similarLines(lines, choices, "a")).toEqual(["c"]);
    const out = applyToSimilar(lines, choices, "a");
    expect(out.c).toMatchObject({ payee: "Mine", counterpart: "5", set: { payee: true } });
    expect(out.c.set?.category).toBeUndefined();
    for (const k of ["b", "d", "e"] as const) expect(out[k]).toBe(choices[k]);
    expect(similarLines(lines, out, "a")).toEqual([]);
  });

  it("with payee and category set, a line keeps the one it has and takes the other", () => {
    const choices = {
      a: setByUser(setByUser(C(), "payee", { payee: "Mine" }), "category", { counterpart: "8" }),
      b: setByUser(C(), "payee", { payee: "Own" }),
      c: C(),
    };
    expect(similarLines(lines, choices, "a")).toEqual(["b", "c"]);
    const out = applyToSimilar(lines, choices, "a");
    expect(out.b).toMatchObject({ payee: "Own", counterpart: "8" });
    expect(out.c).toMatchObject({ payee: "Mine", counterpart: "8" });
  });

  it("with payee and category set, keeps a category the user set on the other line", () => {
    const choices = {
      a: setByUser(setByUser(C(), "payee", { payee: "Mine" }), "category", { counterpart: "8" }),
      b: setByUser(C(), "category", { counterpart: "6" }),
    };
    const out = applyToSimilar(lines, choices, "a");
    expect(out.b).toMatchObject({ payee: "Mine", counterpart: "6" });
  });

  it("finds none for a skip, an untouched line or a line with no name", () => {
    const skipped = { a: setByUser(C(), "action", { action: "ignore" }), b: C(), c: C() };
    expect(similarLines(lines, skipped, "a")).toEqual([]);
    expect(similarLines(lines, skipped, "b")).toEqual([]);
    const set = { x: setByUser(C(), "payee", { payee: "Mine" }), y: C() };
    expect(similarLines([line("x", null), line("y", null)], set, "x")).toEqual([]);
  });
});

describe("payeeNameKey (IMP-B53)", () => {
  it("is the one shared key: an apostrophe inside a word joins it, punctuation is a space", () => {
    expect(payeeNameKey("Maple's")).toBe(payeeNameKey("MAPLES"));
    expect(payeeNameKey("  Fern   Cafe #4 ")).toBe(payeeNameKey("fern cafe 4"));
    expect(payeeNameKey("Moss-Market")).toBe(payeeNameKey("moss market"));
  });
});
