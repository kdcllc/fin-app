/** Business tax core: structures and treatments, year-aware lines, line report and TXF. Invented data. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ValidationError,
  allowedTaxTreatments,
  businessProfitLoss,
  businessTaxLineOptions,
  businessTaxReport,
  businessTaxTable,
  createBusiness,
  crosswalkTaxLineCode,
  defaultTaxTreatment,
  exportBusinessTxf,
  lastConfirmedYear,
  lineYear,
  setBusinessAccounts,
  setBusinessTaxLine,
  taxFormLabel,
  taxLineDefs,
  updateBusiness,
  type BusinessTaxReport,
  type LegalStructure,
  type Repositories,
  type TaxTreatment,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let repos: Repositories;

async function role(r: string): Promise<number> {
  return (
    await t.db.select<{ id: number }>("SELECT id FROM accounts WHERE system_role = ?", [r])
  )[0].id;
}

async function account(
  name: string,
  type: "ASSET" | "INCOME" | "EXPENSE",
  parent?: number,
): Promise<number> {
  const root = type === "ASSET" ? "root_asset" : type === "INCOME" ? "root_income" : "root_expense";
  return (
    await repos.ledger.insertAccount({
      name,
      type,
      subtype: type === "ASSET" ? "bank" : null,
      parent_id: parent ?? (await role(root)),
    })
  ).id;
}

async function tag(accountId: number, code: string): Promise<void> {
  const [row] = await t.db.select<{ id: number }>("SELECT id FROM tax_lines WHERE code = ?", [
    code,
  ]);
  await repos.taxLines.setAccountTaxLine(accountId, row.id);
}

async function txn(date: string, debit: number, credit: number, cents: number): Promise<void> {
  await repos.ledger.insertTransaction({
    date,
    payee_id: null,
    splits: [
      { account_id: debit, amount_cents: cents },
      { account_id: credit, amount_cents: -cents },
    ],
  });
}

beforeEach(() => {
  t = openTestDb();
  repos = t.repos;
});
afterEach(() => t.close());

describe("structures and treatments (R1, R2)", () => {
  const table: Record<LegalStructure, TaxTreatment[]> = {
    sole_proprietor: ["schedule_c"],
    single_member_llc: ["schedule_c", "form_1120s", "form_1120"],
    multi_member_llc: ["form_1065", "form_1120s", "form_1120"],
    partnership: ["form_1065"],
    corporation: ["form_1120", "form_1120s"],
  };

  it("lists allowed treatments, the first is the default, and labels the forms", () => {
    for (const [structure, allowed] of Object.entries(table)) {
      expect(allowedTaxTreatments(structure as LegalStructure)).toEqual(allowed);
      expect(defaultTaxTreatment(structure as LegalStructure)).toBe(allowed[0]);
    }
    expect(taxFormLabel("schedule_c")).toBe("Schedule C (Form 1040)");
    expect(taxFormLabel("form_1065")).toBe("Form 1065");
    expect(taxFormLabel("form_1120s")).toBe("Form 1120-S");
    expect(taxFormLabel("form_1120")).toBe("Form 1120");
  });

  it("accepts every valid pair and both null", async () => {
    for (const [structure, allowed] of Object.entries(table)) {
      for (const treatment of allowed) {
        const b = await createBusiness(repos, {
          name: `${structure}-${treatment}`,
          legal_structure: structure as LegalStructure,
          tax_treatment: treatment,
        });
        expect(b).toMatchObject({ legal_structure: structure, tax_treatment: treatment });
      }
    }
    const none = await createBusiness(repos, { name: "Blank" });
    expect(none).toMatchObject({ legal_structure: null, tax_treatment: null });
  });

  it("rejects an invalid pair and one set without the other, on create and update", async () => {
    await expect(
      createBusiness(repos, {
        name: "A",
        legal_structure: "partnership",
        tax_treatment: "schedule_c",
      }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      createBusiness(repos, { name: "B", legal_structure: "corporation" }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      createBusiness(repos, { name: "C", tax_treatment: "form_1120" }),
    ).rejects.toBeInstanceOf(ValidationError);
    const ok = await createBusiness(repos, {
      name: "D",
      legal_structure: "sole_proprietor",
      tax_treatment: "schedule_c",
    });
    await expect(
      updateBusiness(repos, ok.id, { tax_treatment: "form_1065" }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      updateBusiness(repos, ok.id, { legal_structure: "partnership" }),
    ).rejects.toBeInstanceOf(ValidationError);
    const blank = await createBusiness(repos, { name: "E" });
    await expect(
      updateBusiness(repos, blank.id, { legal_structure: "partnership" }),
    ).rejects.toBeInstanceOf(ValidationError);
    // Clearing only one of the two is refused; clearing both is fine.
    await expect(updateBusiness(repos, ok.id, { legal_structure: null })).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(updateBusiness(repos, ok.id, { tax_treatment: null })).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(await updateBusiness(repos, ok.id, { name: "D2" })).toMatchObject({
      legal_structure: "sole_proprietor",
      tax_treatment: "schedule_c",
    });
    const moved = await updateBusiness(repos, ok.id, {
      legal_structure: "partnership",
      tax_treatment: "form_1065",
    });
    expect(moved.tax_treatment).toBe("form_1065");
    const cleared = await updateBusiness(repos, ok.id, {
      legal_structure: null,
      tax_treatment: null,
    });
    expect(cleared).toMatchObject({ legal_structure: null, tax_treatment: null });
  });
});

describe("line numbers (R3)", () => {
  const c = (v: string): string[] => [v, v, v, v, v]; // 2022..2026
  const form = (treatment: TaxTreatment): Record<string, (string | null)[]> =>
    Object.fromEntries(
      taxLineDefs(treatment).map((d) => [
        d.key,
        [2022, 2023, 2024, 2025, 2026].map((y) => d.lineNumber(y)),
      ]),
    );

  it("Schedule C", () => {
    expect(form("schedule_c")).toEqual({
      "schedule_c.gross_receipts": c("1"),
      "schedule_c.returns": c("2"),
      "schedule_c.other_income": c("6"),
      "schedule_c.cogs": c("4"),
      "schedule_c.advertising": c("8"),
      "schedule_c.car_truck": c("9"),
      "schedule_c.commissions": c("10"),
      "schedule_c.contract_labor": c("11"),
      "schedule_c.depletion": c("12"),
      "schedule_c.depreciation": c("13"),
      "schedule_c.employee_benefits": c("14"),
      "schedule_c.insurance": c("15"),
      "schedule_c.interest_mortgage": c("16a"),
      "schedule_c.interest_vehicle": [null, null, null, null, "16b"],
      "schedule_c.interest_other": ["16b", "16b", "16b", "16b", "16c"],
      "schedule_c.legal_professional": c("17"),
      "schedule_c.office": c("18"),
      "schedule_c.pension": c("19"),
      "schedule_c.rent_vehicle": c("20a"),
      "schedule_c.rent_other": c("20b"),
      "schedule_c.repairs": c("21"),
      "schedule_c.supplies": c("22"),
      "schedule_c.taxes_licenses": c("23"),
      "schedule_c.travel": c("24a"),
      "schedule_c.meals": c("24b"),
      "schedule_c.utilities": c("25"),
      "schedule_c.wages": c("26"),
      "schedule_c.other_expenses": ["27a", "27a", "27a", "27b", "27b"],
    });
  });

  it("Form 1065", () => {
    expect(form("form_1065")).toEqual({
      "form_1065.gross_receipts": c("1a"),
      "form_1065.returns": c("1b"),
      "form_1065.cogs": c("2"),
      "form_1065.other_income": c("7"),
      "form_1065.salaries": c("9"),
      "form_1065.guaranteed_payments": c("10"),
      "form_1065.repairs": c("11"),
      "form_1065.bad_debts": c("12"),
      "form_1065.rent": c("13"),
      "form_1065.taxes": c("14"),
      "form_1065.interest": c("15"),
      "form_1065.depreciation": c("16a"),
      "form_1065.depletion": c("17"),
      "form_1065.pension": c("18"),
      "form_1065.employee_benefits": c("19"),
      "form_1065.other_deductions": ["20", "21", "21", "21", "21"],
    });
  });

  it("Form 1120-S", () => {
    expect(form("form_1120s")).toEqual({
      "form_1120s.gross_receipts": c("1a"),
      "form_1120s.returns": c("1b"),
      "form_1120s.cogs": c("2"),
      "form_1120s.other_income": c("5"),
      "form_1120s.officer_pay": c("7"),
      "form_1120s.salaries": c("8"),
      "form_1120s.repairs": c("9"),
      "form_1120s.bad_debts": c("10"),
      "form_1120s.rent": c("11"),
      "form_1120s.taxes": c("12"),
      "form_1120s.interest": c("13"),
      "form_1120s.depreciation": c("14"),
      "form_1120s.depletion": c("15"),
      "form_1120s.advertising": c("16"),
      "form_1120s.pension": c("17"),
      "form_1120s.employee_benefits": c("18"),
      "form_1120s.other_deductions": ["19", "20", "20", "20", "20"],
    });
  });

  it("Form 1120", () => {
    expect(form("form_1120")).toEqual({
      "form_1120.gross_receipts": c("1a"),
      "form_1120.returns": c("1b"),
      "form_1120.cogs": c("2"),
      "form_1120.interest_income": c("5"),
      "form_1120.other_income": c("10"),
      "form_1120.officer_pay": c("12"),
      "form_1120.salaries": c("13"),
      "form_1120.repairs": c("14"),
      "form_1120.bad_debts": c("15"),
      "form_1120.rent": c("16"),
      "form_1120.taxes": c("17"),
      "form_1120.interest": c("18"),
      "form_1120.charitable": c("19"),
      "form_1120.depreciation": c("20"),
      "form_1120.depletion": c("21"),
      "form_1120.advertising": c("22"),
      "form_1120.pension": c("23"),
      "form_1120.employee_benefits": c("24"),
      "form_1120.other_deductions": c("26"),
    });
  });

  it("uses the nearest supported year outside 2022-2026", () => {
    expect(lineYear(2021, "schedule_c")).toEqual({ year: 2022, exact: false });
    expect(lineYear(2027, "schedule_c")).toEqual({ year: 2026, exact: false });
    expect(lineYear(2024, "schedule_c")).toEqual({ year: 2024, exact: true });
    const other = taxLineDefs("schedule_c").find((d) => d.key === "schedule_c.other_expenses")!;
    expect(other.lineNumber(2019)).toBe("27a");
    expect(other.lineNumber(2031)).toBe("27b");
  });

  it("bounds each form by its last confirmed edition", () => {
    const expected: Record<TaxTreatment, number> = {
      schedule_c: 2026,
      form_1065: 2026,
      form_1120s: 2025,
      form_1120: 2025,
    };
    for (const [form, last] of Object.entries(expected) as [TaxTreatment, number][]) {
      expect(lastConfirmedYear(form)).toBe(last);
      expect(lineYear(2025, form)).toEqual({ year: 2025, exact: true });
      expect(lineYear(2026, form)).toEqual({ year: Math.min(2026, last), exact: last >= 2026 });
      expect(lineYear(2027, form)).toEqual({ year: last, exact: false });
    }
  });

  it("offers only the lines on the form that year", () => {
    const keys = (y: number) => businessTaxLineOptions("schedule_c", y).map((o) => o.key);
    expect(keys(2025)).not.toContain("schedule_c.interest_vehicle");
    expect(keys(2026)).toContain("schedule_c.interest_vehicle");
  });

  it("crosswalks Schedule C codes to each form", () => {
    const at = (tr: TaxTreatment, code: string) => {
      const d = crosswalkTaxLineCode(tr, code);
      return d ? `${d.key.split(".")[1]}:${d.lineNumber(2026)}` : null;
    };
    expect(at("form_1065", "SCH_C_REPAIRS")).toBe("repairs:11");
    expect(at("form_1065", "SCH_C_RENT_OTHER")).toBe("rent:13");
    expect(at("form_1065", "SCH_C_TAXES_LICENSES")).toBe("taxes:14");
    expect(at("form_1065", "SCH_C_INTEREST_OTHER")).toBe("interest:15");
    expect(at("form_1065", "SCH_C_ADVERTISING")).toBe("other_deductions:21");
    expect(at("form_1120s", "SCH_C_ADVERTISING")).toBe("advertising:16");
    expect(at("form_1120s", "SCH_C_REPAIRS")).toBe("repairs:9");
    expect(at("form_1120s", "SCH_C_SUPPLIES")).toBe("other_deductions:20");
    expect(at("form_1120", "SCH_C_ADVERTISING")).toBe("advertising:22");
    expect(at("form_1120", "SCH_C_RENT_OTHER")).toBe("rent:16");
    expect(at("form_1120", "SCH_C_TAXES_LICENSES")).toBe("taxes:17");
    expect(at("form_1120", "SCH_C_INTEREST_OTHER")).toBe("interest:18");
    expect(at("form_1120", "SCH_C_MEALS")).toBe("other_deductions:26");
    expect(at("form_1120", "SCH_C_GROSS_RECEIPTS")).toBe("gross_receipts:1a");
    expect(at("schedule_c", "SCH_C_MEALS")).toBe("meals:24b");
    expect(at("form_1120", "W2_WAGES")).toBeNull();
  });
});

describe("business tax report", () => {
  let biz: number;
  let bank: number;
  let a: Record<string, number>;

  /*
   * Business Alpha (Schedule C), 2026, cents:
   *  deposit Sales 100000 (no tag -> gross receipts); deposit Pay 30000 (tag W2_WAGES -> unassigned)
   *  Ads 1200 (tag advertising); Shop Repairs 3000 (child of Repairs, tag repairs on the parent)
   *  Other 700 (tag other); Meals 450 (tag meals); Interest 800 (own mapping vehicle loan interest)
   *  Gear 5000 (own mapping depreciation); Cover 600 (tag insurance, own mapping office wins)
   *  Misc 90 (no line); Uncategorized expense 250; Returns account debited 2000 (own mapping returns)
   *  Interest also 2025: 400. Invoice 2026-02-01 for 20000 (accrual only).
   */
  beforeEach(async () => {
    bank = await account("Operating", "ASSET");
    biz = (
      await createBusiness(repos, {
        name: "Alpha",
        legal_structure: "sole_proprietor",
        tax_treatment: "schedule_c",
      })
    ).id;
    await setBusinessAccounts(repos, biz, [bank]);
    a = {
      sales: await account("Sales", "INCOME"),
      pay: await account("Pay", "INCOME"),
      returns: await account("Returns", "INCOME"),
      ads: await account("Ads", "EXPENSE"),
      repairs: await account("Repairs", "EXPENSE"),
      other: await account("Other", "EXPENSE"),
      meals: await account("Meals", "EXPENSE"),
      interest: await account("Interest", "EXPENSE"),
      gear: await account("Gear", "EXPENSE"),
      cover: await account("Cover", "EXPENSE"),
      misc: await account("Misc", "EXPENSE"),
    };
    a.shop = await account("Shop Repairs", "EXPENSE", a.repairs);
    await tag(a.pay, "W2_WAGES");
    await tag(a.ads, "SCH_C_ADVERTISING");
    await tag(a.repairs, "SCH_C_REPAIRS");
    await tag(a.other, "SCH_C_OTHER");
    await tag(a.meals, "SCH_C_MEALS");
    await tag(a.cover, "SCH_C_INSURANCE");
    await setBusinessTaxLine(repos, biz, a.interest, "schedule_c.interest_vehicle");
    await setBusinessTaxLine(repos, biz, a.gear, "schedule_c.depreciation");
    await setBusinessTaxLine(repos, biz, a.cover, "schedule_c.office");
    await setBusinessTaxLine(repos, biz, a.returns, "schedule_c.returns");
    const uncategorized = await role("uncategorized");
    await txn("2026-01-10", bank, a.sales, 100000);
    await txn("2026-01-11", bank, a.pay, 30000);
    await txn("2026-02-01", a.ads, bank, 1200);
    await txn("2026-02-02", a.shop, bank, 3000);
    await txn("2026-02-03", a.other, bank, 700);
    await txn("2026-02-04", a.meals, bank, 450);
    await txn("2026-02-05", a.interest, bank, 800);
    await txn("2025-02-05", a.interest, bank, 400);
    await txn("2026-02-06", a.gear, bank, 5000);
    await txn("2026-02-07", a.cover, bank, 600);
    await txn("2026-02-08", a.misc, bank, 90);
    await txn("2026-02-09", uncategorized, bank, 250);
    await txn("2026-02-10", a.returns, bank, 2000);
    await t.db.execute("INSERT INTO customers (id, business_id, name) VALUES (1, ?, 'Client')", [
      biz,
    ]);
    await t.db.execute(
      "INSERT INTO invoices (id, business_id, customer_id, kind, status, number, issue_date, total_cents, tax_cents) VALUES (1, ?, 1, 'invoice', 'sent', 'X1', '2026-02-01', 20000, 1000)",
      [biz],
    );
  });

  const line = (r: BusinessTaxReport, key: string) => r.lines.find((l) => l.line_key === key);
  const unassigned = (r: BusinessTaxReport, label: string) =>
    r.unassigned.find((u) => u.label.includes(label));

  it("assigns by own mapping, tax line, ancestor and default, and ties to the P&L (R4-R7)", async () => {
    for (const basis of ["cash", "accrual"] as const) {
      const r = await businessTaxReport(repos, biz, { year: 2026, basis });
      const pl = await businessProfitLoss(repos, biz, { year: 2026, basis });
      expect(r).toMatchObject({
        treatment: "schedule_c",
        form_label: "Schedule C (Form 1040)",
        line_year_exact: true,
      });
      expect(line(r, "schedule_c.gross_receipts")).toMatchObject({
        line: "1",
        kind: "income",
        total_cents: basis === "cash" ? 100000 : 120000,
      });
      expect(line(r, "schedule_c.returns")).toMatchObject({ line: "2", total_cents: 2000 });
      expect(line(r, "schedule_c.advertising")?.total_cents).toBe(1200);
      expect(line(r, "schedule_c.repairs")).toMatchObject({ line: "21", total_cents: 3000 });
      expect(line(r, "schedule_c.other_expenses")).toMatchObject({ line: "27b", total_cents: 700 });
      expect(line(r, "schedule_c.meals")?.total_cents).toBe(450);
      expect(line(r, "schedule_c.interest_vehicle")).toMatchObject({
        line: "16b",
        total_cents: 800,
      });
      expect(line(r, "schedule_c.depreciation")?.total_cents).toBe(5000);
      // Own mapping beats the account tax line (insurance).
      expect(line(r, "schedule_c.office")?.total_cents).toBe(600);
      expect(line(r, "schedule_c.insurance")).toBeUndefined();
      expect(unassigned(r, "Pay")).toMatchObject({
        kind: "income",
        total_cents: 30000,
        assignable: true,
      });
      expect(unassigned(r, "Misc")).toMatchObject({
        kind: "expense",
        total_cents: 90,
        assignable: true,
      });
      expect(r.unassigned.find((u) => u.account_id !== null && !u.assignable)).toMatchObject({
        kind: "expense",
        total_cents: 250,
      });
      // Assigned plus unassigned equals the profit and loss report.
      const assignedIncome = r.lines
        .filter((l) => l.kind === "income")
        .reduce(
          (s, l) => s + (l.line_key === "schedule_c.returns" ? -l.total_cents : l.total_cents),
          0,
        );
      const assignedExpense = r.lines
        .filter((l) => l.kind !== "income")
        .reduce((s, l) => s + l.total_cents, 0);
      const un = (k: "income" | "expense") =>
        r.unassigned.filter((u) => u.kind === k).reduce((s, u) => s + u.total_cents, 0);
      expect(assignedIncome + un("income")).toBe(pl.income_cents);
      expect(assignedExpense + un("expense")).toBe(pl.expense_cents);
      expect(r.income_cents).toBe(pl.income_cents);
      expect(r.expense_cents).toBe(pl.expense_cents);
      expect(r.net_cents).toBe(pl.profit_cents);
      expect(un("expense")).toBe(340);
    }
  });

  it("leaves a line missing for the year unassigned, never dropped", async () => {
    const r = await businessTaxReport(repos, biz, { year: 2025, basis: "cash" });
    expect(line(r, "schedule_c.interest_vehicle")).toBeUndefined();
    expect(unassigned(r, "Interest")).toMatchObject({ total_cents: 400, assignable: true });
    expect(r.expense_cents).toBe(400);
  });

  it("uses 2022 numbers before 2022 and flags it, with notes", async () => {
    const r = await businessTaxReport(repos, biz, { year: 2021, basis: "cash" });
    expect(r.line_year_exact).toBe(false);
    expect(r.notes.some((n) => n.includes("2022 edition"))).toBe(true);
    const exact = await businessTaxReport(repos, biz, { year: 2026, basis: "cash" });
    expect(exact.notes.some((n) => n.startsWith("Meals"))).toBe(true);
    expect(exact.notes.some((n) => n.includes("Sales tax"))).toBe(false);
    expect(exact.notes.some((n) => n.includes("edition of the form"))).toBe(false);
    const accrual = await businessTaxReport(repos, biz, { year: 2026, basis: "accrual" });
    expect(accrual.notes.some((n) => n.includes("Sales tax"))).toBe(true);
  });

  it("reports line_year_exact per form and names the edition used", async () => {
    const cases: [LegalStructure, TaxTreatment, number][] = [
      ["sole_proprietor", "schedule_c", 2026],
      ["partnership", "form_1065", 2026],
      ["corporation", "form_1120s", 2025],
      ["corporation", "form_1120", 2025],
    ];
    for (const [structure, treatment, last] of cases) {
      const b = await createBusiness(repos, {
        name: `Form ${treatment}`,
        legal_structure: structure,
        tax_treatment: treatment,
      });
      for (const year of [2025, 2026, 2027]) {
        const r = await businessTaxReport(repos, b.id, { year, basis: "cash" });
        const exact = year <= last;
        expect(r.line_year_exact).toBe(exact);
        const note = r.notes.find((n) => n.includes("edition"));
        if (exact) expect(note).toBeUndefined();
        else expect(note).toContain(`${last} edition`);
      }
    }
  });

  it("notes sales tax and unlinked payments when present", async () => {
    await t.db.execute(
      "INSERT INTO invoice_payments (invoice_id, transaction_id, amount_cents, paid_date, source) VALUES (1, NULL, 20000, '2026-03-01', 'manual')",
    );
    const r = await businessTaxReport(repos, biz, { year: 2026, basis: "cash" });
    expect(r.notes.some((n) => n.includes("Sales tax"))).toBe(true);
    expect(r.notes).toContain("1 invoice payment has no linked deposit and may be counted twice.");
    await t.db.execute(
      "INSERT INTO invoice_payments (invoice_id, transaction_id, amount_cents, paid_date, source) VALUES (1, NULL, 500, '2026-03-02', 'manual')",
    );
    const two = await businessTaxReport(repos, biz, { year: 2026, basis: "cash" });
    expect(two.notes).toContain(
      "2 invoice payments have no linked deposit and may be counted twice.",
    );
  });

  it("refuses a business without a tax treatment", async () => {
    const blank = await createBusiness(repos, { name: "Blank" });
    await expect(
      businessTaxReport(repos, blank.id, { year: 2026, basis: "cash" }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("gives two businesses with different forms different lines for one category", async () => {
    const bank2 = await account("Second Operating", "ASSET");
    const beta = (
      await createBusiness(repos, {
        name: "Beta",
        legal_structure: "partnership",
        tax_treatment: "form_1065",
      })
    ).id;
    await setBusinessAccounts(repos, beta, [bank2]);
    await txn("2026-03-01", bank2, a.sales, 4000);
    await txn("2026-03-02", a.repairs, bank2, 500);
    await txn("2026-03-03", a.ads, bank2, 300);
    await txn("2026-03-04", a.misc, bank2, 90);
    const rb = await businessTaxReport(repos, beta, { year: 2026, basis: "cash" });
    expect(line(rb, "form_1065.gross_receipts")).toMatchObject({ line: "1a", total_cents: 4000 });
    expect(line(rb, "form_1065.repairs")).toMatchObject({ line: "11", total_cents: 500 });
    expect(line(rb, "form_1065.other_deductions")).toMatchObject({ line: "21", total_cents: 300 });
    expect(unassigned(rb, "Misc")?.total_cents).toBe(90);
    const ra = await businessTaxReport(repos, biz, { year: 2026, basis: "cash" });
    expect(line(ra, "schedule_c.repairs")?.line).toBe("21");
    expect(line(ra, "schedule_c.advertising")?.line).toBe("8");
    // Alpha's own mappings do not apply to Beta (another form's keys are ignored).
    await setBusinessTaxLine(repos, beta, a.ads, "form_1065.rent");
    const again = await businessTaxReport(repos, beta, { year: 2026, basis: "cash" });
    expect(line(again, "form_1065.rent")?.total_cents).toBe(300);
    expect(line(ra, "schedule_c.rent_other")).toBeUndefined();
  });

  it("validates setBusinessTaxLine and clears a mapping", async () => {
    await expect(setBusinessTaxLine(repos, biz, a.ads, "form_1065.repairs")).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(setBusinessTaxLine(repos, biz, a.ads, "nope")).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(setBusinessTaxLine(repos, 9999, a.ads, null)).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(setBusinessTaxLine(repos, biz, 9999, null)).rejects.toBeInstanceOf(
      ValidationError,
    );
    await setBusinessTaxLine(repos, biz, a.cover, null);
    const r = await businessTaxReport(repos, biz, { year: 2026, basis: "cash" });
    expect(line(r, "schedule_c.insurance")?.total_cents).toBe(600);
  });

  it("builds a table with lines, unassigned items and totals", async () => {
    const r = await businessTaxReport(repos, biz, { year: 2026, basis: "cash" });
    const table = businessTaxTable(r);
    expect(table.sheetName).toBe("Tax lines 2026");
    expect(table.headers).toEqual(["Section", "Line", "Description", "Amount"]);
    const net = table.rows.find(
      (row) => row.cells[2].kind === "text" && row.cells[2].value === "Net",
    );
    expect(net?.cells[3]).toEqual({ kind: "cents", amountCents: r.net_cents });
    expect(
      table.rows.some((row) => row.cells[0].kind === "text" && row.cells[0].value === "Unassigned"),
    ).toBe(true);
  });

  it("exports TXF with income positive, expenses negative and lists lines without a code", async () => {
    const r = await businessTaxReport(repos, biz, { year: 2026, basis: "cash" });
    const out = await exportBusinessTxf(repos, r, { generated_on: "2026-01-15" });
    expect(out.text.startsWith("V042\r\nAfin-app 0.9.0\r\nD01/15/2026\r\n^\r\n")).toBe(true);
    expect(out.text).toContain("TS\r\nN293\r\nC1\r\nL1\r\n$1000.00\r\n^");
    expect(out.text).toContain("TS\r\nN304\r\nC1\r\nL1\r\n$-12.00\r\n^");
    expect(out.text).toContain("TS\r\nN315\r\nC1\r\nL1\r\n$-30.00\r\n^");
    expect(out.text).toContain("TS\r\nN313\r\nC1\r\nL1\r\n$-6.00\r\n^");
    expect(out.text).toContain("TS\r\nN294\r\nC1\r\nL1\r\n$-4.50\r\n^");
    expect(out.text).toContain("TS\r\nN302\r\nC1\r\nL1\r\n$-7.00\r\n^");
    expect(out.records).toBe(6);
    expect(out.skipped.map((s) => s.line_key).sort()).toEqual([
      "schedule_c.depreciation",
      "schedule_c.interest_vehicle",
      "schedule_c.returns",
    ]);
    expect(out.skipped.every((s) => s.reason.length > 0)).toBe(true);
  });

  it("skips own mappings that do not count and walks on to the ancestor (R4, R5)", async () => {
    const report = () => businessTaxReport(repos, biz, { year: 2026, basis: "cash" });
    await setBusinessTaxLine(repos, biz, a.repairs, "schedule_c.supplies");
    expect(line(await report(), "schedule_c.supplies")?.total_cents).toBe(3000);
    // A line of the wrong direction on the child, and any mapping on Uncategorized, is ignored.
    await setBusinessTaxLine(repos, biz, a.shop, "schedule_c.other_income");
    await setBusinessTaxLine(repos, biz, await role("uncategorized"), "schedule_c.supplies");
    await tag(a.sales, "SCH_C_MEALS");
    const r = await report();
    expect(line(r, "schedule_c.supplies")?.total_cents).toBe(3000);
    expect(line(r, "schedule_c.meals")?.total_cents).toBe(450);
    expect(unassigned(r, "Sales")?.total_cents).toBe(100000);
    // After a change of form, the child's old key does not hide the parent's new one.
    await updateBusiness(repos, biz, {
      legal_structure: "single_member_llc",
      tax_treatment: "form_1120s",
    });
    await setBusinessTaxLine(repos, biz, a.repairs, "form_1120s.rent");
    expect(line(await report(), "form_1120s.rent")?.total_cents).toBe(3000);
  });

  it("counts a transaction once on a line even when it has two categories there", async () => {
    await setBusinessTaxLine(repos, biz, a.cover, "schedule_c.advertising");
    await repos.ledger.insertTransaction({
      date: "2026-04-01",
      payee_id: null,
      splits: [
        { account_id: a.ads, amount_cents: 10 },
        { account_id: a.cover, amount_cents: 20 },
        { account_id: bank, amount_cents: -30 },
      ],
    });
    const r = await businessTaxReport(repos, biz, { year: 2026, basis: "cash" });
    expect(line(r, "schedule_c.advertising")).toMatchObject({
      total_cents: 1830,
      transaction_count: 3,
    });
  });

  it("refuses TXF for a form other than Schedule C", async () => {
    const other = await createBusiness(repos, {
      name: "Gamma",
      legal_structure: "partnership",
      tax_treatment: "form_1065",
    });
    const r = await businessTaxReport(repos, other.id, { year: 2026, basis: "cash" });
    await expect(
      exportBusinessTxf(repos, r, { generated_on: "2026-01-15" }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});
