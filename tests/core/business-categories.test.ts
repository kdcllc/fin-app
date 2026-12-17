/**
 * Categories by purpose and tax line (goal manage-entities-redesign, task 01). Invented
 * businesses, categories and amounts; the database is in memory.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ValidationError,
  businessTaxReport,
  createBusiness,
  createCategory,
  createRepositories,
  createTaxCategories,
  listCategoryPurposes,
  listPersonalTaxLineOptions,
  listStarterTaxCategories,
  setBusinessAccounts,
  setCategoriesPurpose,
  undoCategoriesPurpose,
  updateBusiness,
  updateCategory,
  type Repositories,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let alpha: number;
let beta: number;
let alphaBank: number;
let personalBank: number;
let root: number;

beforeEach(async () => {
  t = openTestDb();
  root = (await t.repos.ledger.getSystemAccount("root_expense"))?.id as number;
  alpha = (await createBusiness(t.repos, { name: "Alpha Works" })).id;
  beta = (await createBusiness(t.repos, { name: "Beta Studio" })).id;
  await updateBusiness(t.repos, alpha, {
    legal_structure: "sole_proprietor",
    tax_treatment: "schedule_c",
  });
  alphaBank = (await t.repos.accounts.insert({ name: "Alpha bank", kind: "checking", last4: null }))
    .id;
  personalBank = (
    await t.repos.accounts.insert({ name: "Home bank", kind: "checking", last4: null })
  ).id;
  await setBusinessAccounts(t.repos, alpha, [alphaBank]);
});

afterEach(() => t.close());

async function plain(name: string, parent = root): Promise<number> {
  return (await t.repos.ledger.insertAccount({ name, type: "EXPENSE", parent_id: parent })).id;
}

async function spend(
  categoryId: number,
  cents: number,
  fundingId = alphaBank,
  date = "2026-04-01",
) {
  await t.repos.ledger.insertTransaction({
    date,
    splits: [
      { account_id: categoryId, amount_cents: cents },
      { account_id: fundingId, amount_cents: -cents },
    ],
  });
}

async function taxLineId(code: string): Promise<number> {
  const line = (await t.repos.taxLines.list()).find((l) => l.code === code);
  if (line === undefined) throw new Error(code);
  return line.id;
}

async function purposeRow(id: number) {
  const row = (await listCategoryPurposes(t.repos, { year: 2026 })).find(
    (r) => r.account_id === id,
  );
  if (row === undefined) throw new Error(`no row ${id}`);
  return row;
}

async function rulesAndLines() {
  return {
    rules: await t.db.select("SELECT * FROM business_category_rules ORDER BY account_id"),
    businessLines: await t.db.select(
      "SELECT * FROM business_tax_lines ORDER BY account_id, business_id",
    ),
    accountLines: await t.db.select("SELECT * FROM account_tax_lines ORDER BY account_id"),
    accounts: await t.db.select("SELECT * FROM accounts ORDER BY id"),
  };
}

function failingRepos(at: number): Repositories {
  const db = {
    ...t.db,
    batch: (statements: Parameters<typeof t.db.batch>[0]) =>
      t.db.batch([
        ...statements.slice(0, at),
        { sql: 'INSERT INTO "no_such_table" DEFAULT VALUES', params: [] },
        ...statements.slice(at),
      ]),
  };
  return createRepositories(db);
}

describe("listCategoryPurposes", () => {
  it("shows purpose, inheritance and the tax line for that purpose", async () => {
    const supplies = await plain("Supplies");
    const screws = await plain("Screws", supplies);
    const groceries = await plain("Groceries");
    const medical = await plain("Doctor");
    const unsorted = await plain("Misc");
    await createTaxCategories(t.repos, alpha, []);
    await t.repos.businessFinance.setCategoryRules([
      { account_id: supplies, business_id: alpha },
      { account_id: groceries, business_id: null },
    ]);
    await t.repos.businessFinance.setTaxLineMapping(alpha, supplies, "schedule_c.supplies");
    await t.repos.taxLines.setAccountTaxLine(medical, await taxLineId("SCH_A_MEDICAL"));

    const rows = await listCategoryPurposes(t.repos, { year: 2026 });

    expect(rows.map((r) => r.name)).toEqual(["Doctor", "Groceries", "Misc", "Supplies", "Screws"]);
    const supply = await purposeRow(supplies);
    expect(supply.purpose).toEqual({ kind: "business", business_id: alpha });
    expect(supply.inherited).toBe(false);
    expect(supply.tax_line).toMatchObject({
      line_key: "schedule_c.supplies",
      number: "22",
      label: "Supplies",
      from_account_id: supplies,
    });
    const screw = await purposeRow(screws);
    expect(screw).toMatchObject({
      purpose: { kind: "business", business_id: alpha },
      inherited: true,
      inherited_from: supplies,
    });
    expect(screw.tax_line).toMatchObject({ number: "22", from_account_id: supplies });
    expect((await purposeRow(groceries)).purpose).toEqual({ kind: "personal" });
    expect((await purposeRow(groceries)).tax_line).toBeNull();
    const unsortedRow = await purposeRow(unsorted);
    expect(unsortedRow.purpose).toEqual({ kind: "review" });
    expect(unsortedRow.inherited).toBe(false);
    expect((await purposeRow(medical)).tax_line).toMatchObject({
      code: "SCH_A_MEDICAL",
      number: "1",
      line_key: null,
    });
  });

  it("uses the same line as the business tax report, crosswalk included", async () => {
    const office = await plain("Desk things");
    await t.repos.businessFinance.setCategoryRules([{ account_id: office, business_id: alpha }]);
    await t.repos.taxLines.setAccountTaxLine(office, await taxLineId("SCH_C_OFFICE"));
    await spend(office, 4200);

    const shown = await purposeRow(office);
    const report = await businessTaxReport(t.repos, alpha, { year: 2026, basis: "cash" });

    expect(shown.tax_line).toMatchObject({ line_key: "schedule_c.office", number: "18" });
    expect(report.lines.find((l) => l.line_key === "schedule_c.office")?.total_cents).toBe(4200);
  });

  it("lists non-Schedule-C deduction lines for personal categories", async () => {
    const options = await listPersonalTaxLineOptions(t.repos);
    expect(options.length).toBeGreaterThan(0);
    expect(options.some((o) => o.code === "SCH_A_MEDICAL")).toBe(true);
    expect(options.some((o) => o.code.startsWith("SCH_C_"))).toBe(false);
  });
});

describe("createCategory and updateCategory", () => {
  it("creates a top-level business category with its rule and line", async () => {
    const { account } = await createCategory(t.repos, {
      name: "  Shop supplies ",
      purpose: { kind: "business", business_id: alpha },
      taxLine: "schedule_c.supplies",
    });
    expect(account).toMatchObject({ name: "Shop supplies", parent_id: root, type: "EXPENSE" });
    expect(await purposeRow(account.id)).toMatchObject({
      purpose: { kind: "business", business_id: alpha },
      tax_line: { line_key: "schedule_c.supplies" },
    });
  });

  it("creates a personal category with a deduction line and a review one with none", async () => {
    const personal = await createCategory(t.repos, {
      name: "Doctor visits",
      purpose: { kind: "personal" },
      taxLine: "SCH_A_MEDICAL",
    });
    const review = await createCategory(t.repos, {
      name: "To sort",
      purpose: { kind: "review" },
      taxLine: null,
    });
    expect((await purposeRow(personal.account.id)).tax_line?.code).toBe("SCH_A_MEDICAL");
    expect((await purposeRow(review.account.id)).purpose).toEqual({ kind: "review" });
  });

  it("refuses bad input and writes nothing", async () => {
    await plain("Supplies");
    const before = await rulesAndLines();
    const bad: [Parameters<typeof createCategory>[1], RegExp][] = [
      [{ name: "   ", purpose: { kind: "review" }, taxLine: null }, /needs a name/],
      [{ name: "supplies", purpose: { kind: "review" }, taxLine: null }, /already exists/],
      [
        {
          name: "A",
          purpose: { kind: "business", business_id: alpha },
          taxLine: "schedule_c.nope",
        },
        /not on Schedule C/,
      ],
      [
        {
          name: "B",
          purpose: { kind: "business", business_id: alpha },
          taxLine: "schedule_c.gross_receipts",
        },
        /income line/,
      ],
      [
        {
          name: "C",
          purpose: { kind: "business", business_id: beta },
          taxLine: "schedule_c.supplies",
        },
        /no tax treatment/,
      ],
      [
        { name: "D", purpose: { kind: "personal" }, taxLine: "SCH_C_SUPPLIES" },
        /personal deduction/,
      ],
      [{ name: "E", purpose: { kind: "personal" }, taxLine: "SCH_A_NOPE" }, /personal deduction/],
      [
        { name: "F", purpose: { kind: "business", business_id: 999 }, taxLine: null },
        /does not exist/,
      ],
    ];
    for (const [form, words] of bad) {
      await expect(createCategory(t.repos, form)).rejects.toThrow(words);
      await expect(createCategory(t.repos, form)).rejects.toBeInstanceOf(ValidationError);
    }
    expect(await rulesAndLines()).toEqual(before);
  });

  it("ignores a closed namesake", async () => {
    const old = await plain("Supplies");
    await t.repos.ledger.updateAccount(old, { archived: true });
    await expect(
      createCategory(t.repos, { name: "Supplies", purpose: { kind: "review" }, taxLine: null }),
    ).resolves.toBeDefined();
  });

  it("leaves the book unchanged when the write fails in the middle", async () => {
    const before = await rulesAndLines();
    for (const at of [0, 1, 3]) {
      await expect(
        createCategory(failingRepos(at), {
          name: "Shop supplies",
          purpose: { kind: "business", business_id: alpha },
          taxLine: "schedule_c.supplies",
        }),
      ).rejects.toThrow();
      expect(await rulesAndLines()).toEqual(before);
    }
  });

  it("changing purpose clears the line of the old purpose and replaces the Schedule C row", async () => {
    const id = await plain("Mixed");
    await t.repos.taxLines.setAccountTaxLine(id, await taxLineId("SCH_C_OFFICE"));
    await updateCategory(t.repos, id, {
      name: "Mixed",
      purpose: { kind: "business", business_id: alpha },
      taxLine: "schedule_c.supplies",
    });
    let rows = await rulesAndLines();
    expect(rows.accountLines).toEqual([]);
    expect(rows.businessLines).toEqual([
      { business_id: alpha, account_id: id, line_key: "schedule_c.supplies" },
    ]);

    await updateCategory(t.repos, id, {
      name: "Mixed",
      purpose: { kind: "personal" },
      taxLine: "SCH_A_MEDICAL",
    });
    rows = await rulesAndLines();
    expect(rows.businessLines).toEqual([]);
    expect(rows.accountLines).toHaveLength(1);
    expect(rows.rules).toEqual([{ account_id: id, business_id: null }]);
  });

  it("renames, checks the name only when it changes, and says when a parent still gives a line", async () => {
    const parent = await plain("Vehicle");
    const child = await plain("Tires", parent);
    await plain("Wipers", parent);
    await t.repos.businessFinance.setCategoryRules([{ account_id: parent, business_id: alpha }]);
    await t.repos.businessFinance.setTaxLineMapping(alpha, parent, "schedule_c.car_truck");
    await t.repos.businessFinance.setTaxLineMapping(alpha, child, "schedule_c.supplies");

    const form = { name: "Tires", purpose: { kind: "business", business_id: alpha } as const };
    const result = await updateCategory(t.repos, child, { ...form, taxLine: null });
    expect(result.account.parent_id).toBe(parent);
    expect(result.tax_line_from_parent).toMatchObject({
      line_key: "schedule_c.car_truck",
      from_account_id: parent,
    });

    await expect(
      updateCategory(t.repos, child, { ...form, name: "wipers", taxLine: null }),
    ).rejects.toThrow(/already exists/);
    const renamed = await updateCategory(t.repos, child, {
      ...form,
      name: "Winter tires",
      taxLine: "schedule_c.supplies",
    });
    expect(renamed.account.name).toBe("Winter tires");
    expect(renamed.tax_line_from_parent).toBeNull();
  });
});

describe("setCategoriesPurpose", () => {
  it("changes many categories atomically and its undo returns the earlier rules and lines", async () => {
    const a = await plain("Alpha stuff");
    const b = await plain("Home stuff");
    const c = await plain("Plain");
    await t.repos.businessFinance.setCategoryRules([
      { account_id: a, business_id: alpha },
      { account_id: b, business_id: null },
    ]);
    await t.repos.businessFinance.setTaxLineMapping(alpha, a, "schedule_c.supplies");
    await t.repos.taxLines.setAccountTaxLine(b, await taxLineId("SCH_A_MEDICAL"));
    await t.repos.taxLines.setAccountTaxLine(c, await taxLineId("SCH_C_OFFICE"));
    const before = await rulesAndLines();

    const personal = await setCategoriesPurpose(t.repos, [a, b, c], { kind: "personal" });
    let rows = await rulesAndLines();
    expect(rows.rules).toEqual([
      { account_id: a, business_id: null },
      { account_id: b, business_id: null },
      { account_id: c, business_id: null },
    ]);
    expect(rows.businessLines).toEqual([]);
    expect(rows.accountLines).toHaveLength(1);
    expect(rows.accountLines[0]).toMatchObject({ account_id: b });

    expect(await undoCategoriesPurpose(t.repos, personal.undo)).toEqual({
      restored: 3,
      changed_since: 0,
    });
    expect(await rulesAndLines()).toEqual(before);

    const biz = await setCategoriesPurpose(t.repos, [a, b, c], {
      kind: "business",
      business_id: beta,
    });
    rows = await rulesAndLines();
    expect(rows.businessLines).toEqual([]);
    // a personal line is dropped; a Schedule C row with no line given is kept
    expect(rows.accountLines).toHaveLength(1);
    expect(rows.accountLines[0]).toMatchObject({ account_id: c });
    await undoCategoriesPurpose(t.repos, biz.undo);
    expect(await rulesAndLines()).toEqual(before);

    const review = await setCategoriesPurpose(t.repos, [a, b], { kind: "review" });
    rows = await rulesAndLines();
    expect(rows.rules).toEqual([]);
    expect(rows.businessLines).toEqual([]);
    expect(rows.accountLines).toHaveLength(2);
    await undoCategoriesPurpose(t.repos, review.undo);
    expect(await rulesAndLines()).toEqual(before);
  });

  it("undo skips a category whose rule changed since", async () => {
    const a = await plain("One");
    const b = await plain("Two");
    const done = await setCategoriesPurpose(t.repos, [a, b], {
      kind: "business",
      business_id: alpha,
    });
    await t.repos.businessFinance.setCategoryRules([{ account_id: b, business_id: null }]);
    expect(await undoCategoriesPurpose(t.repos, done.undo)).toEqual({
      restored: 1,
      changed_since: 1,
    });
    const rules = await t.db.select("SELECT * FROM business_category_rules ORDER BY account_id");
    expect(rules).toEqual([{ account_id: b, business_id: null }]);
  });

  it("refuses an unknown category or business and writes nothing", async () => {
    const a = await plain("One");
    const before = await rulesAndLines();
    await expect(setCategoriesPurpose(t.repos, [a, 999999], { kind: "personal" })).rejects.toThrow(
      /does not exist/,
    );
    await expect(
      setCategoriesPurpose(t.repos, [a], { kind: "business", business_id: 424242 }),
    ).rejects.toThrow(/does not exist/);
    expect(await rulesAndLines()).toEqual(before);
  });

  it("leaves the book unchanged when the write fails in the middle", async () => {
    const a = await plain("One");
    const b = await plain("Two");
    const before = await rulesAndLines();
    await expect(
      setCategoriesPurpose(failingRepos(1), [a, b], { kind: "business", business_id: alpha }),
    ).rejects.toThrow();
    expect(await rulesAndLines()).toEqual(before);
  });
});

describe("starter tax categories", () => {
  it("lists the form's expense lines with the category already on each", async () => {
    const supplies = await plain("Shop supplies");
    await t.repos.businessFinance.setCategoryRules([{ account_id: supplies, business_id: alpha }]);
    await t.repos.businessFinance.setTaxLineMapping(alpha, supplies, "schedule_c.supplies");
    const closed = await plain("Old ads");
    await t.repos.businessFinance.setCategoryRules([{ account_id: closed, business_id: alpha }]);
    await t.repos.businessFinance.setTaxLineMapping(alpha, closed, "schedule_c.advertising");
    await t.repos.ledger.updateAccount(closed, { archived: true });

    const list = await listStarterTaxCategories(t.repos, alpha, 2026);

    expect(list.length).toBeGreaterThan(10);
    expect(list.every((l) => l.line !== "")).toBe(true);
    expect(list.some((l) => l.line_key === "schedule_c.gross_receipts")).toBe(false);
    expect(list.some((l) => l.line_key === "schedule_c.cogs")).toBe(false);
    expect(list.find((l) => l.line_key === "schedule_c.supplies")?.already).toEqual({
      account_id: supplies,
      name: "Shop supplies",
      path: "Shop supplies",
    });
    expect(list.find((l) => l.line_key === "schedule_c.advertising")?.already).toBeNull();
    await expect(listStarterTaxCategories(t.repos, beta, 2026)).rejects.toThrow(/no tax treatment/);
  });

  it("creates one category per line, skips lines already set up and renames on a clash", async () => {
    const existing = await plain("Shop supplies");
    await t.repos.businessFinance.setCategoryRules([{ account_id: existing, business_id: alpha }]);
    await t.repos.businessFinance.setTaxLineMapping(alpha, existing, "schedule_c.supplies");
    await plain("Advertising");
    await plain("Advertising (Alpha Works)");

    const result = await createTaxCategories(t.repos, alpha, [
      "schedule_c.supplies",
      "schedule_c.advertising",
      "schedule_c.office",
      "schedule_c.office",
    ]);

    expect(result.skipped).toEqual([
      {
        line_key: "schedule_c.supplies",
        label: "Supplies",
        existing_account_id: existing,
        existing_name: "Shop supplies",
      },
    ]);
    expect(result.created.map((c) => [c.name, c.line_key])).toEqual([
      ["Advertising (Alpha Works) 2", "schedule_c.advertising"],
      ["Office expense", "schedule_c.office"],
    ]);
    for (const made of result.created) {
      const row = await purposeRow(made.account_id);
      expect(row.purpose).toEqual({ kind: "business", business_id: alpha });
      expect(row.tax_line?.line_key).toBe(made.line_key);
    }
    const again = await listStarterTaxCategories(t.repos, alpha, 2026);
    expect(again.find((l) => l.line_key === "schedule_c.office")?.already?.name).toBe(
      "Office expense",
    );
  });

  it("refuses an income line or an unknown line before writing", async () => {
    const before = await rulesAndLines();
    await expect(
      createTaxCategories(t.repos, alpha, ["schedule_c.office", "schedule_c.gross_receipts"]),
    ).rejects.toThrow(/not an expense line/);
    await expect(createTaxCategories(t.repos, alpha, ["schedule_c.zzz"])).rejects.toThrow(
      /not on Schedule C/,
    );
    expect(await rulesAndLines()).toEqual(before);
  });

  it("leaves the book unchanged when the write fails in the middle", async () => {
    const before = await rulesAndLines();
    await expect(
      createTaxCategories(failingRepos(4), alpha, [
        "schedule_c.office",
        "schedule_c.supplies",
        "schedule_c.advertising",
      ]),
    ).rejects.toThrow();
    expect(await rulesAndLines()).toEqual(before);
  });

  it("a starter category used by one expense appears on its line in the tax report", async () => {
    const { created } = await createTaxCategories(t.repos, alpha, ["schedule_c.office"]);
    await spend(created[0].account_id, 6300);

    const report = await businessTaxReport(t.repos, alpha, { year: 2026, basis: "cash" });

    const line = report.lines.find((l) => l.line_key === "schedule_c.office");
    expect(line?.total_cents).toBe(6300);
    expect(line?.items.map((i) => i.account_id)).toEqual([created[0].account_id]);
    expect(report.unassigned).toEqual([]);
  });

  it("a personal category's expense paid from a business account is not in the business figures", async () => {
    const personal = await createCategory(t.repos, {
      name: "Family dinner",
      purpose: { kind: "personal" },
      taxLine: null,
    });
    const shop = await createTaxCategories(t.repos, alpha, ["schedule_c.office"]);
    await spend(personal.account.id, 9900, alphaBank);
    await spend(shop.created[0].account_id, 1100, alphaBank);
    await spend(personal.account.id, 500, personalBank);

    const report = await businessTaxReport(t.repos, alpha, { year: 2026, basis: "cash" });

    expect(report.expense_cents).toBe(1100);
    expect(report.unassigned).toEqual([]);
  });

  it("changes no report figure until a purpose write happens", async () => {
    const id = await plain("Shop things");
    await spend(id, 2000, alphaBank);
    const figures = () => businessTaxReport(t.repos, alpha, { year: 2026, basis: "cash" });
    const before = await figures();
    await listCategoryPurposes(t.repos);
    await listStarterTaxCategories(t.repos, alpha, 2026);
    expect(await figures()).toEqual(before);
    await setCategoriesPurpose(t.repos, [id], { kind: "personal" });
    expect((await figures()).expense_cents).toBe(0);
  });
});

describe("updateCategory without a purpose change", () => {
  it("keeps the business tax lines of a review category, so the report does not change", async () => {
    const id = await plain("Flyers");
    await spend(id, 700);
    await t.repos.businessFinance.setTaxLineMapping(alpha, id, "schedule_c.advertising");
    await updateCategory(t.repos, id, {
      name: "Leaflets",
      purpose: { kind: "review" },
      taxLine: null,
    });
    const report = await businessTaxReport(t.repos, alpha, { year: 2026, basis: "cash" });
    expect(report.unassigned).toEqual([]);
    expect(report.lines.map((l) => [l.line_key, l.total_cents])).toEqual([
      ["schedule_c.advertising", 700],
    ]);
  });
});
