/** The itemized statement behind "Other deductions", and the meals note on Form 1065. Invented data. */
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  buildTxfExport,
  businessTaxReport,
  businessTaxTable,
  createBusiness,
  taxLineStatements,
  updateBusiness,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
beforeEach(() => {
  t = openTestDb();
});
afterEach(() => t.close());

async function seed(mealsCode: string | null, mealsName: string) {
  const business = (await createBusiness(t.repos, { name: "Pair Works" })).id;
  await updateBusiness(t.repos, business, {
    legal_structure: "partnership",
    tax_treatment: "form_1065",
  });
  const root = async (role: "root_asset" | "root_expense") =>
    (await t.repos.ledger.getSystemAccount(role))?.id ?? 0;
  const bank = await t.repos.ledger.insertAccount({
    name: "Pair Bank",
    type: "ASSET",
    subtype: "bank",
    parent_id: await root("root_asset"),
  });
  const codes = await t.repos.taxLines.list();
  const spend = async (name: string, code: string | null, cents: number) => {
    const account = await t.repos.ledger.insertAccount({
      name,
      type: "EXPENSE",
      subtype: null,
      parent_id: await root("root_expense"),
    });
    if (code !== null) {
      const line = codes.find((l) => l.code === code);
      await t.repos.taxLines.setAccountTaxLine(account.id, line?.id ?? null);
    }
    await t.repos.batch([t.repos.categoryMove.setRule(account.id, business)]);
    await t.repos.ledger.insertTransaction({
      date: "2026-03-04",
      payee_id: null,
      splits: [
        { account_id: account.id, amount_cents: cents },
        { account_id: bank.id, amount_cents: -cents },
      ],
    });
  };
  await spend("Desk Things", "SCH_C_OFFICE", 1234);
  await spend(mealsName, mealsCode, 5678);
  await spend("Shop Fixes", "SCH_C_REPAIRS", 900);
  return businessTaxReport(t.repos, business, { year: 2026, basis: "cash" });
}

it("itemizes Other deductions, adding up to the line, and leaves other lines out", async () => {
  const report = await seed("SCH_C_MEALS", "Client Lunches");
  const line = report.lines.find((l) => l.line_key === "form_1065.other_deductions");
  const [statement, ...rest] = taxLineStatements(report);
  expect(rest).toEqual([]);
  expect(statement.title).toBe("Statement for line 21, Other deductions");
  expect(
    [...statement.items].sort((a, b) => a.total_cents - b.total_cents).map((i) => i.total_cents),
  ).toEqual([1234, 5678]);
  expect(statement.total_cents).toBe(6912);
  expect(line?.total_cents).toBe(6912);
});

it("exports the statement after the totals", async () => {
  const table = businessTaxTable(await seed("SCH_C_MEALS", "Client Lunches"));
  const rows = table.rows.map((r) =>
    r.cells.map((c) => (c.kind === "cents" ? c.amountCents : c.kind === "text" ? c.value : null)),
  );
  const net = rows.findIndex((r) => r[2] === "Net");
  const statement = rows.filter((r) => r[0] === "Statement");
  expect(rows.findIndex((r) => r[0] === "Statement")).toBe(net + 1);
  expect(statement).toHaveLength(3);
  expect(statement[2]).toEqual(["Statement", "21", "Total of line 21", 6912]);
});

it.each([
  ["by its Schedule C line", "SCH_C_MEALS", "Client Lunches"],
  ["by its name", "SCH_C_OFFICE", "Business Meals"],
])("notes that meals may be limited on Form 1065, %s", async (_how, code, name) => {
  const report = await seed(code, name);
  const note = report.notes.find((n) => n.startsWith("Meals are shown at the full amount"));
  expect(note).toContain(name);
  expect(note).toContain("(line 21)");
  expect(note).not.toContain("Desk Things");
});

it.each([
  ["form_1065", "partnership", 0],
  ["schedule_c", "sole_proprietor", 3],
] as const)(
  "the personal TXF export counts a business on %s only when it files with the owner",
  async (treatment, structure, records) => {
    const report = await seed("SCH_C_MEALS", "Client Lunches");
    await updateBusiness(t.repos, report.business_id, {
      legal_structure: structure,
      tax_treatment: treatment,
    });
    const out = await buildTxfExport(t.repos, {
      tax_year: 2026,
      mode: "summary",
      generated_on: "2027-01-15",
    });
    expect(Object.keys(out.total_cents_by_code)).toHaveLength(records);
  },
);
