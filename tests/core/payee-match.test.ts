import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  commitStatementImport,
  matchImportPayees,
  matchPayee,
  planStatementImport,
  suggestCounterpart,
  undoStatementImport,
  type AccountStatement,
  type LedgerAccount,
  type StatementLine,
} from "../../src/core";
import { matchScore, normalizeText } from "../../src/core/agent-tools";
import * as textMatch from "../../src/core/text-match";
import { openTestDb, type TestDb } from "../support/test-db";

const payees = [
  { id: 1, name: "Acme Hardware" },
  { id: 2, name: "Acme" },
  { id: 3, name: "Payment" },
  { id: 4, name: "Bolt Fuel" },
  { id: 5, name: "Bolt Fuel Depot" },
  { id: 6, name: "Zed Cafe", archived: true },
  { id: 7, name: "Kiln Works" },
  { id: 8, name: "Kiln  works" },
];
const noAliases = new Map<string, { payee_id: number; payee_name: string }>();

describe("text-match move", () => {
  it("agent-tools still exports the same functions", () => {
    expect(normalizeText).toBe(textMatch.normalizeText);
    expect(matchScore).toBe(textMatch.matchScore);
    // One score function: the prepared variant is gone, and precomputed grams score the same.
    expect("matchScorePrepared" in textMatch).toBe(false);
    for (const [q, c] of [
      ["acme", "acme hardware"],
      ["acme store", "acme stores"],
      ["north", "southwind"],
    ]) {
      expect(textMatch.matchScore(q, c, textMatch.trigramSet(q), textMatch.trigramSet(c))).toBe(
        textMatch.matchScore(q, c),
      );
    }
    expect(normalizeText("A-B  c")).toBe("a b c");
    expect(matchScore("acme", "acme")).toBe(1);
  });
});

describe("matchPayee", () => {
  it("matches the vendor, not the card issuer named in a 'paid with card' tail", () => {
    const list = [
      { id: 1, name: "Riverbend Water" },
      { id: 2, name: "Northgate Bank" },
    ];
    const m = matchPayee(
      "PAYMENT TO RIVERBEND WATER PAID WITH NORTHGATE BANK VISA CARD",
      list,
      noAliases,
    );
    expect([m.kind, m.payee_id]).toEqual(["strong", 1]);
    const w = matchPayee("Riverbend Water w/ Northgate Bank credit card 4401", list, noAliases);
    expect([w.kind, w.payee_id]).toEqual(["strong", 1]);
  });

  it("never falls back to the card issuer when the vendor is unknown", () => {
    const list = [{ id: 2, name: "Northgate Bank" }];
    const m = matchPayee(
      "PAYMENT TO LAKESIDE PEST PAID WITH NORTHGATE BANK VISA CARD",
      list,
      noAliases,
    );
    expect(m.kind).toBe("none");
    expect(m.payee_id).toBeNull();
  });

  it("keeps a vendor name that contains 'with' when no card word follows", () => {
    const list = [{ id: 7, name: "Dine With Juno" }];
    expect(matchPayee("DINE WITH JUNO 0000", list, noAliases).payee_id).toBe(7);
  });

  it("prefers a remembered alias over an exact name", () => {
    const aliases = new Map([["acme", { payee_id: 4, payee_name: "Bolt Fuel" }]]);
    const m = matchPayee("ACME", payees, aliases);
    expect([m.kind, m.payee_id, m.name]).toEqual(["remembered", 4, "Bolt Fuel"]);
  });

  it("keeps a remembered payee over an exact name when the key holds the whole text", () => {
    const list = [
      { id: 1, name: "Amazon" },
      { id: 2, name: "Amazon Business" },
      { id: 3, name: "Check 1001" },
    ];
    const aliases = new Map([
      ["amazon", { payee_id: 2, payee_name: "Amazon Business" }],
      ["check 1001", { payee_id: 2, payee_name: "Amazon Business" }],
    ]);
    // The second text has digits, but its key keeps them.
    for (const text of ["AMAZON", "CHECK 1001"]) {
      expect(matchPayee(text, list, noAliases).kind, text).toBe("exact");
      expect(matchPayee(text, list, aliases), text).toMatchObject({
        kind: "remembered",
        payee_id: 2,
      });
    }
  });

  it("matches an exact name ignoring case and extra spaces", () => {
    const m = matchPayee("  acme   hardware ", payees, noAliases);
    expect([m.kind, m.payee_id]).toEqual(["exact", 1]);
  });

  it("matches a strong payee after a processor marker and takes the longest name", () => {
    const m = matchPayee("SQ *ACME HARDWARE 0000 PORTVILLE", payees, noAliases);
    expect([m.kind, m.payee_id]).toEqual(["strong", 1]);
    const longer = matchPayee("POS PURCHASE BOLT FUEL DEPOT 12", payees, noAliases);
    expect([longer.kind, longer.payee_id]).toEqual(["strong", 5]);
  });

  it("gives none with both candidates when two payees tie for the longest name", () => {
    const m = matchPayee("KILN WORKS 99", payees, noAliases);
    expect(m.kind).toBe("none");
    expect(m.payee_id).toBeNull();
    expect(m.candidates.map((c) => c.payee_id)).toEqual(expect.arrayContaining([7, 8]));
  });

  it("never treats a generic payee name as strong", () => {
    const m = matchPayee("ONLINE PAYMENT THANK YOU 77", payees, noAliases);
    expect(m.kind).toBe("none");
    expect(m.candidates.some((c) => c.payee_id === 3)).toBe(true);
  });

  it("never matches or suggests archived payees, and matches whole words only", () => {
    const m = matchPayee("ZED CAFE 12", payees, noAliases);
    expect(m.kind).toBe("none");
    expect(m.candidates.some((c) => c.payee_id === 6)).toBe(false);
    expect(matchPayee("ACMEHARDWAREX", payees, noAliases).kind).toBe("none");
  });

  it("caps candidates at 5, highest first, ties by id", () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ id: i + 1, name: `Delta Shop ${i}` }));
    const m = matchPayee("delta shop", many, noAliases);
    expect(m.candidates).toHaveLength(5);
    expect(m.candidates.map((c) => c.payee_id)).toEqual([1, 2, 3, 4, 5]);
    expect(m.candidates[0].score).toBeGreaterThanOrEqual(m.candidates[4].score);
  });

  it("treats digits joined to letters as part of a strong name", () => {
    const list = [
      { id: 1, name: "Route66" },
      { id: 2, name: "Bar 1up" },
      { id: 3, name: "Check21" },
      { id: 4, name: "Check 123" },
    ];
    expect(matchPayee("ROUTE66 0000", list, noAliases).payee_id).toBe(1);
    expect(matchPayee("BAR 1UP OAKTON", list, noAliases).payee_id).toBe(2);
    expect(matchPayee("CHECK21 DEPOSIT 5", list, noAliases).kind).toBe("none");
    expect(matchPayee("CHECK 123 CASHED", list, noAliases).kind).toBe("none");
  });

  it("makes a one-word name strong only when nothing else is left in the text", () => {
    const list = [
      { id: 1, name: "Portland" },
      { id: 2, name: "Rent" },
      { id: 3, name: "Shell" },
      { id: 4, name: "Market" },
      { id: 5, name: "Water" },
      { id: 6, name: "Savings" },
      { id: 7, name: "Netflix" },
    ];
    for (const text of [
      "SQ *FERN PIZZA PORTLAND OR",
      "RENT A CAR DEPOT 12",
      "SHELL BEACH CAFE",
      "BLUE FERN MARKET",
      "WATER STREET GRILL",
      "ONLINE TRANSFER TO SAVINGS 12",
    ]) {
      const m = matchPayee(text, list, noAliases);
      expect(m.kind, text).toBe("none");
      expect(m.candidates.length, text).toBeGreaterThan(0);
    }
    expect(matchPayee("SHELL 0000", list, noAliases)).toMatchObject({
      kind: "strong",
      payee_id: 3,
    });
    expect(matchPayee("NETFLIX.COM", list, noAliases)).toMatchObject({
      kind: "strong",
      payee_id: 7,
    });
    expect(matchPayee("SQ *SHELL 12 LLC", list, noAliases).payee_id).toBe(3);
  });

  it("joins a word at its apostrophe in payee names and statement text", () => {
    const list = [
      { id: 1, name: "Maple's" },
      { id: 2, name: "Moe\u2019s Kite Barn" },
    ];
    expect(matchPayee("MAPLE'S FLOWER BARN", list, noAliases).kind).toBe("none");
    for (const text of ["MAPLES 0000", "MAPLE'S 0000", "MAPLE\u2019S 0000"]) {
      expect(matchPayee(text, list, noAliases), text).toMatchObject({
        kind: "strong",
        payee_id: 1,
      });
    }
    expect(matchPayee("MOES KITE BARN OAKTON", list, noAliases).payee_id).toBe(2);
    // A quote mark that is not inside a word still separates words; the shared helper is unchanged.
    expect(matchPayee("'MAPLES' 0000", list, noAliases).payee_id).toBe(1);
    expect(normalizeText("Maple's")).toBe("maple s");
  });

  it("keeps tied payees among the candidates even beyond the cap", () => {
    const list = [
      ...Array.from({ length: 6 }, (_, i) => ({ id: i + 1, name: `Kiln Works 5 Extra${i}` })),
      { id: 20, name: "Kiln Works" },
      { id: 21, name: "kiln  works" },
    ];
    const m = matchPayee("KILN WORKS 5", list, noAliases);
    expect(m.kind).toBe("none");
    expect(m.candidates).toHaveLength(5);
    expect(m.candidates.map((c) => c.payee_id)).toEqual(expect.arrayContaining([20, 21]));
  });

  it("scores candidates highest first and drops a leading processor marker first", () => {
    const list = [
      { id: 1, name: "Big Delta Shop" },
      { id: 2, name: "Delta Shop Annex" },
      { id: 3, name: "Delta Shop" },
    ];
    const m = matchPayee("delta   shop", list, noAliases);
    expect(m.candidates.map((c) => [c.payee_id, c.score])).toEqual([
      [3, 1],
      [2, 0.9],
      [1, 0.75],
    ]);
    const kite = matchPayee("PAYPAL *KITE SHOP", [{ id: 9, name: "Kite Shop" }], noAliases);
    expect(kite.kind).toBe("strong");
    expect(kite.candidates).toEqual([{ payee_id: 9, name: "Kite Shop", score: 1 }]);
  });

  it("gives none with no candidates for a book without payees or empty text", () => {
    expect(matchPayee("ACME 1", [], noAliases)).toEqual({
      kind: "none",
      payee_id: null,
      name: null,
      candidates: [],
    });
    expect(matchPayee(null, payees, noAliases).kind).toBe("none");
  });
});

describe("payee matching on a database", () => {
  let t: TestDb;
  let checking: LedgerAccount;
  let groceries: LedgerAccount;

  async function root(role: "root_asset" | "root_expense") {
    const a = await t.repos.ledger.getSystemAccount(role);
    if (a === null) throw new Error(role);
    return a;
  }
  const ln = (key: string, payee: string, cents = -500): StatementLine => ({
    line_key: key,
    date: "2024-02-03",
    amount_cents: cents,
    payee,
    memo: null,
    check_number: null,
    raw: key,
  });
  const stmt = (lines: StatementLine[]): AccountStatement => ({
    key: null,
    currency: "USD",
    period_start: null,
    period_end: null,
    ledger_balance: null,
    lines,
    unparsed: [],
  });
  const plan = (lines: StatementLine[]) =>
    planStatementImport(t.repos, {
      account_id: checking.id,
      format: "ofx",
      source_file: "f.ofx",
      content_hash: "h",
      statement: stmt(lines),
    });
  const aliasCount = async () =>
    (await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM payee_aliases"))[0].n;

  beforeEach(async () => {
    t = openTestDb();
    checking = await t.repos.ledger.insertAccount({
      name: "Chk",
      type: "ASSET",
      subtype: "bank",
      parent_id: (await root("root_asset")).id,
    });
    groceries = await t.repos.ledger.insertAccount({
      name: "Groceries",
      type: "EXPENSE",
      parent_id: (await root("root_expense")).id,
    });
  });
  afterEach(() => t.close());

  it("remembers a payee the user set and suggests it for another store number", async () => {
    const acme = await t.repos.payees.insert({
      name: "Acme Foods",
      default_category_id: groceries.id,
    });
    const first = await plan([ln("a", "ACME STORE 0000")]);
    expect(first.lines[0].payee_match.kind).toBe("none");
    await commitStatementImport(t.repos, first, {
      lines: {
        a: {
          action: "import",
          counterpart_account_id: groceries.id,
          payee_name: "Acme Foods",
          payee_set_by_user: true,
        },
      },
    });
    const second = await plan([ln("b", "Acme Store #0977")]);
    const line = second.lines[0];
    expect(line.payee_match.kind).toBe("remembered");
    expect(line.payee_id).toBe(acme.id);
    expect(line.payee).toBe("Acme Store #0977");
    expect(line.suggestion).toEqual({ account_id: groceries.id, source: "payee_default" });
    // Undo keeps aliases.
    const imports = await t.db.select<{ id: number }>("SELECT id FROM statement_imports");
    await undoStatementImport(t.repos, imports[0].id);
    expect(await aliasCount()).toBe(1);
  });

  it("prefers a numbered payee's exact name over a payee set on another number", async () => {
    const lender = await t.repos.payees.insert({ name: "Birch Lender" });
    const third = await t.repos.payees.insert({ name: "Birch Loan 3333" });
    const first = await plan([ln("a", "BIRCH LOAN 1111")]);
    await commitStatementImport(t.repos, first, {
      lines: {
        a: {
          action: "import",
          counterpart_account_id: groceries.id,
          payee_name: "Birch Lender",
          payee_set_by_user: true,
        },
      },
    });
    expect(await aliasCount()).toBe(1);
    const texts = ["BIRCH LOAN 3333", "BIRCH LOAN 4444"];
    const want = [
      ["exact", third.id],
      ["remembered", lender.id],
    ];
    const statement = await plan(texts.map((text) => ln(text, text)));
    expect(statement.lines.map((l) => [l.payee_match.kind, l.payee_match.payee_id])).toEqual(want);
    const sheet = await matchImportPayees(t.repos, texts);
    expect(sheet.map((m) => [m.kind, m.payee_id])).toEqual(want);
  });

  it("writes no alias for an untouched match, a missing flag or conflicting lines", async () => {
    await t.repos.payees.insert({ name: "Acme Foods" });
    const p = await plan([
      ln("a", "ACME FOODS 12"),
      ln("b", "Zork Mart 1"),
      ln("c", "Zork Mart 2"),
    ]);
    expect(p.lines[0].payee_match.kind).toBe("strong");
    await commitStatementImport(t.repos, p, { lines: {} });
    expect(await aliasCount()).toBe(0);
    const p2 = await plan([ln("d", "Quux Shop 1"), ln("e", "Quux Shop 2")]);
    const set = (name: string) => ({
      action: "import" as const,
      counterpart_account_id: groceries.id,
      payee_name: name,
      payee_set_by_user: true,
    });
    await commitStatementImport(t.repos, p2, { lines: { d: set("One"), e: set("Two") } });
    expect(await aliasCount()).toBe(0);
    // No payee: nothing either.
    const p3 = await plan([ln("f", "Plink Co 1")]);
    await commitStatementImport(t.repos, p3, {
      lines: {
        f: {
          action: "import",
          counterpart_account_id: groceries.id,
          payee_name: null,
          payee_set_by_user: true,
        },
      },
    });
    expect(await aliasCount()).toBe(0);
  });

  it("imports an automatic match under the matched name", async () => {
    const p = await t.repos.payees.insert({ name: "Acme Foods" });
    const pl = await plan([ln("a", "SQ *ACME FOODS 99")]);
    await commitStatementImport(t.repos, pl, { lines: {} });
    const rows = await t.db.select<{ payee_id: number }>("SELECT payee_id FROM transactions");
    expect(rows).toEqual([{ payee_id: p.id }]);
  });

  it("leaves no alias behind when the batch fails after the alias statement", async () => {
    await t.repos.payees.insert({ name: "Acme Foods" });
    const pl = await plan([ln("a", "Acme Store 1")]);
    const decisions = {
      lines: {
        a: {
          action: "import" as const,
          counterpart_account_id: groceries.id,
          payee_name: "Acme Foods",
          payee_set_by_user: true,
        },
      },
    };
    // The count clamps to the end of the batch, so the failure comes after the alias statement.
    await expect(
      commitStatementImport(t.repos, pl, decisions, { fail_after_statement_count: 99 }),
    ).rejects.toThrow();
    expect(await aliasCount()).toBe(0);
    expect((await t.db.select("SELECT id FROM transactions")).length).toBe(0);
    await commitStatementImport(t.repos, pl, decisions);
    expect(await aliasCount()).toBe(1);
  });

  it("writes one alias for a user-set line beside an untouched line with the same key", async () => {
    const pl = await plan([ln("a", "Acme Store 1"), ln("b", "Acme Store 2")]);
    await commitStatementImport(t.repos, pl, {
      lines: {
        a: {
          action: "import",
          counterpart_account_id: groceries.id,
          payee_name: "Acme Foods",
          payee_set_by_user: true,
        },
      },
    });
    expect(await aliasCount()).toBe(1);
    const rows = await t.db.select<{ payee_id: number }>(
      "SELECT alias_key, payee_id FROM payee_aliases",
    );
    expect(rows).toHaveLength(1);
  });

  it("uses the matched payee's id when the final name is its own name", async () => {
    const odd = await t.db.execute("INSERT INTO payees (name) VALUES ('Acme  Foods')");
    const pl = await plan([ln("a", "ACME FOODS 12")]);
    expect(pl.lines[0].payee_match).toMatchObject({ kind: "strong", payee_id: odd.lastInsertId });
    await commitStatementImport(t.repos, pl, {
      lines: {
        a: {
          action: "import",
          counterpart_account_id: groceries.id,
          payee_name: "Acme  Foods",
          payee_set_by_user: true,
        },
      },
    });
    expect(await t.db.select("SELECT id FROM payees")).toHaveLength(1);
    const tx = await t.db.select<{ payee_id: number }>("SELECT payee_id FROM transactions");
    const al = await t.db.select<{ payee_id: number }>("SELECT payee_id FROM payee_aliases");
    expect([tx[0].payee_id, al[0].payee_id]).toEqual([odd.lastInsertId, odd.lastInsertId]);
  });

  async function postAs(key: string, text: string, name: string) {
    const pl = await plan([ln(key, text)]);
    await commitStatementImport(t.repos, pl, {
      lines: {
        [key]: {
          action: "import",
          counterpart_account_id: groceries.id,
          payee_name: name,
          payee_set_by_user: true,
        },
      },
    });
    const tx = await t.db.select<{ payee_id: number }>(
      "SELECT payee_id FROM transactions ORDER BY id DESC LIMIT 1",
    );
    const al = await t.db.select<{ payee_id: number }>("SELECT payee_id FROM payee_aliases");
    return {
      match: pl.lines[0].payee_match,
      tx: tx[0].payee_id,
      aliases: al.map((r) => r.payee_id),
    };
  }
  const addPayee = async (name: string, archived = 0) =>
    (await t.db.execute("INSERT INTO payees (name, archived) VALUES (?, ?)", [name, archived]))
      .lastInsertId;

  it("reuses a payee with irregular spacing for a corrected line, live and lowest id first", async () => {
    await addPayee("Acme  Foods", 1);
    const first = await addPayee("Acme   Foods");
    await addPayee("ACME  Foods");
    const r = await postAs("a", "ZORK 1", "Acme  foods");
    expect(r.match.payee_id).toBeNull();
    expect([r.tx, r.aliases]).toEqual([first, [first]]);
    expect(await t.db.select("SELECT id FROM payees")).toHaveLength(3);
  });

  it("uses the payee whose name is exactly the one set, beside a case twin", async () => {
    await addPayee("Acme Foods");
    const twin = await addPayee("ACME Foods");
    const r = await postAs("a", "ZORK 1", "ACME Foods");
    expect([r.tx, r.aliases]).toEqual([twin, [twin]]);
    expect(await t.db.select("SELECT id FROM payees")).toHaveLength(2);
  });

  it("uses the exactly named payee even when the matched payee differs only in spacing", async () => {
    const matched = await addPayee("Acme  Foods");
    const regular = await addPayee("Acme Foods");
    const r = await postAs("a", "acme foods", "Acme Foods");
    expect(r.match.payee_id).toBe(matched);
    expect([r.tx, r.aliases]).toEqual([regular, [regular]]);
  });

  it("refreshes a suggestion for one payee", async () => {
    const p = await t.repos.payees.insert({
      name: "Acme Foods",
      default_category_id: groceries.id,
    });
    expect(await suggestCounterpart(t.repos, p.id, checking.id)).toEqual({
      account_id: groceries.id,
      source: "payee_default",
    });
    const un = await t.repos.ledger.getSystemAccount("uncategorized");
    expect((await suggestCounterpart(t.repos, null, checking.id)).account_id).toBe(un?.id);
  });

  it("matches import names with a fixed number of queries", async () => {
    await t.repos.payees.insert({ name: "Acme Foods" });
    t.calls.length = 0;
    const few = await matchImportPayees(t.repos, ["Acme Foods"]);
    const fewCalls = t.calls.length;
    t.calls.length = 0;
    const many = await matchImportPayees(
      t.repos,
      Array.from({ length: 40 }, (_, i) => `Name ${i}`),
    );
    expect(few[0].kind).toBe("exact");
    expect(many).toHaveLength(40);
    expect(t.calls.length).toBe(fewCalls);
    const empty = openTestDb();
    try {
      expect(await matchImportPayees(empty.repos, ["x y z w"])).toEqual([
        { kind: "none", payee_id: null, name: null, candidates: [] },
      ]);
    } finally {
      empty.close();
    }
  });
});
