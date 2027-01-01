// @vitest-environment jsdom
/** Tax tab on a hand-made book. All names and amounts are invented. */
import React, { useState } from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  businessTaxLineOptions,
  businessTaxReport,
  createBusiness,
  setBusinessAccounts,
  setBusinessTaxLine,
  setCategoryBusiness,
  type AccountingBasis,
  type Repositories,
  type TaxTreatment,
} from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";
import { BusinessReportsPage } from "../src/modules/business/pages/BusinessReportsPage";
import { TaxTab } from "../src/modules/business/pages/reports/TaxTab";

const TAX_DISCLAIMER =
  "This report helps you prepare a return. It is not a tax return or tax advice. It does not cover K-1s, depreciation schedules or balance sheets.";

vi.mock("echarts", () => ({
  init: () => ({ setOption: () => {}, dispose: () => {}, resize: () => {}, getDataURL: () => "" }),
}));

let t: TestDb;
let repos: Repositories;
const onOpenPage = vi.fn();

async function role(r: string) {
  return (
    await t.db.select<{ id: number }>("SELECT id FROM accounts WHERE system_role = ?", [r])
  )[0].id;
}
async function account(name: string, type: "ASSET" | "INCOME" | "EXPENSE", root: string) {
  const subtype = type === "ASSET" ? "bank" : null;
  return (await repos.ledger.insertAccount({ name, type, subtype, parent_id: await role(root) }))
    .id;
}
async function txn(date: string, a: number, b: number, cents: number) {
  return (
    await repos.ledger.insertTransaction({
      date,
      payee_id: null,
      splits: [
        { account_id: a, amount_cents: cents },
        { account_id: b, amount_cents: -cents },
      ],
    })
  ).id;
}

/** A business with a bank account, one sale of 90000 and expenses on two accounts. */
async function seed(name: string, treatment: TaxTreatment | null) {
  const bank = await account(`${name} Bank`, "ASSET", "root_asset");
  const sales = await account(`${name} Sales`, "INCOME", "root_income");
  const biz = (
    await createBusiness(repos, {
      name,
      legal_structure:
        treatment === null
          ? null
          : treatment === "schedule_c"
            ? "sole_proprietor"
            : "multi_member_llc",
      tax_treatment: treatment,
    })
  ).id;
  await setBusinessAccounts(repos, biz, [bank]);
  await txn("2026-02-01", bank, sales, 90000);
  return { biz, bank, sales };
}

beforeEach(() => {
  t = openTestDb();
  repos = t.repos;
  onOpenPage.mockReset();
});
afterEach(() => {
  cleanup();
  t.close();
});

function Harness(props: Partial<React.ComponentProps<typeof TaxTab>> & { businessId: number }) {
  const [basis, setBasis] = useState<AccountingBasis>("cash");
  return (
    <TaxTab
      repos={repos}
      year={2026}
      basis={basis}
      onBasisChange={setBasis}
      onOpenPage={onOpenPage}
      {...props}
    />
  );
}

describe("line numbers per form", () => {
  it.each([
    ["schedule_c", "Schedule C \\(Form 1040\\)"],
    ["form_1065", "Form 1065"],
    ["form_1120s", "Form 1120-S"],
    ["form_1120", "Form 1120"],
  ] as Array<[TaxTreatment, string]>)(
    "shows the lines of %s for the seeded book",
    async (treatment, form) => {
      const { biz, bank } = await seed(`B-${treatment}`, treatment);
      const rent = await account("Shop rent", "EXPENSE", "root_expense");
      await txn("2026-03-01", rent, bank, 12000);
      const options = businessTaxLineOptions(treatment, 2026);
      const expenseOption = options.find((o) => o.kind === "expense")!;
      const incomeOption = options.find((o) => o.kind === "income")!;
      await setBusinessTaxLine(repos, biz, rent, expenseOption.key);
      render(<Harness businessId={biz} />);
      expect(await screen.findByText(new RegExp(`${form}, year 2026, Cash basis`))).toBeTruthy();
      const income = screen.getByRole("table", { name: "Income" });
      const incomeRow = within(income)
        .getByText(incomeOption.label)
        .closest("tr") as HTMLTableRowElement;
      expect(incomeRow.textContent).toContain(incomeOption.line);
      expect(incomeRow.textContent).toContain("$900.00");
      const expenses = screen.getByRole("table", { name: "Expenses" });
      const expenseRow = within(expenses)
        .getByText(new RegExp(expenseOption.label))
        .closest("tr") as HTMLTableRowElement;
      expect(expenseRow.cells[0].textContent).toBe(expenseOption.line);
      expect(expenseRow.textContent).toContain("$120.00");
    },
  );
});

describe("assigning lines", () => {
  it("moves an item, keeps the totals, resets it, and leaves another business alone", async () => {
    const a = await seed("Alpha", "schedule_c");
    const b = await seed("Beta", "schedule_c");
    const supplies = await account("Supplies", "EXPENSE", "root_expense");
    const software = await account("Software", "EXPENSE", "root_expense");
    await txn("2026-03-01", supplies, a.bank, 8000);
    await txn("2026-03-02", software, a.bank, 6000);
    await txn("2026-03-03", supplies, b.bank, 5000);
    const user = userEvent.setup();
    render(<Harness businessId={a.biz} />);

    const needs = await screen.findByRole("table", { name: /Needs a tax line/ });
    expect(screen.getByRole("heading", { name: "Needs a tax line (2)" })).toBeTruthy();
    expect(within(needs).getByText(/Supplies/, { selector: "td" })).toBeTruthy();
    const totals = () => screen.getByLabelText("Tax line totals").textContent;
    expect(totals()).toContain("$900.00");
    expect(totals()).toContain("$140.00");
    expect(totals()).toContain("$760.00");

    // The picker lists only expense lines, not income lines.
    const picker = screen.getByLabelText("Tax line for Supplies") as HTMLSelectElement;
    const optionTexts = Array.from(picker.options).map((o) => o.textContent);
    expect(optionTexts).toContain("Line 22  Supplies");
    expect(optionTexts.some((o) => o?.includes("Gross receipts"))).toBe(false);

    await user.selectOptions(picker, "schedule_c.supplies");
    // Choosing alone saves nothing.
    expect(screen.getByRole("heading", { name: "Needs a tax line (2)" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Set line for Supplies" }));
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Needs a tax line (1)" })).toBeTruthy(),
    );
    const expenses = screen.getByRole("table", { name: "Expenses" });
    const row = within(expenses)
      .getByText(/Supplies/)
      .closest("tr") as HTMLTableRowElement;
    expect(row.cells[0].textContent).toBe("22");
    expect(row.textContent).toContain("$80.00");
    expect(totals()).toContain("$140.00");
    expect(totals()).toContain("$760.00");

    // Another business is unaffected.
    const other = await businessTaxReport(repos, b.biz, { year: 2026, basis: "cash" });
    expect(other.lines.some((l) => l.line_key === "schedule_c.supplies")).toBe(false);
    expect(other.unassigned.map((u) => u.label)).toContain("Supplies");

    // Move it to Travel (24a), then reset it.
    await user.click(
      within(expenses).getByRole("button", { name: /Show categories for line 22 Supplies/ }),
    );
    await user.selectOptions(
      screen.getByLabelText("Move Supplies to another line"),
      "schedule_c.travel",
    );
    await user.click(screen.getByRole("button", { name: "Set line to move Supplies" }));
    await waitFor(() =>
      expect(
        (
          within(screen.getByRole("table", { name: "Expenses" }))
            .getByText(/Travel/)
            .closest("tr") as HTMLTableRowElement
        ).cells[0].textContent,
      ).toBe("24a"),
    );
    expect(totals()).toContain("$140.00");
    await user.click(screen.getByRole("button", { name: /Show categories for line 24a Travel/ }));
    await user.click(screen.getByRole("button", { name: "Reset the line for Supplies" }));
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Needs a tax line (2)" })).toBeTruthy(),
    );
    expect(totals()).toContain("$140.00");
    expect(totals()).toContain("$760.00");
  });

  it("tells the user to categorize uncategorized items", async () => {
    const a = await seed("Alpha", "schedule_c");
    await txn("2026-03-01", await role("uncategorized"), a.bank, 3000);
    render(<Harness businessId={a.biz} />);
    const needs = await screen.findByRole("table", { name: /Needs a tax line/ });
    expect(within(needs).getByText(/Categorize these transactions/)).toBeTruthy();
    expect(within(needs).queryByRole("combobox")).toBeNull();
  });
});

describe("states", () => {
  it("explains a missing tax treatment and opens Business settings", async () => {
    const a = await seed("Alpha", null);
    render(<Harness businessId={a.biz} />);
    expect(await screen.findByText("No tax treatment set for this business")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Open Business settings" }));
    expect(onOpenPage).toHaveBeenCalledWith("business-settings");
    expect(screen.getByRole("button", { name: "Export CSV" }).hasAttribute("disabled")).toBe(true);
  });

  it("says there is nothing to report for a quiet year", async () => {
    const a = await seed("Alpha", "form_1065");
    render(<Harness businessId={a.biz} year={2023} />);
    expect(await screen.findByText("Nothing to report for 2023")).toBeTruthy();
    expect(screen.getByText(TAX_DISCLAIMER)).toBeTruthy();
  });

  it("shows the report notes as written, and the disclaimer", async () => {
    const a = await seed("Alpha", "schedule_c");
    const meals = await account("Meals", "EXPENSE", "root_expense");
    await txn("2026-03-01", meals, a.bank, 2000);
    await setBusinessTaxLine(repos, a.biz, meals, "schedule_c.meals");
    render(<Harness businessId={a.biz} />);
    const notes = await screen.findByLabelText("Report notes");
    expect(
      within(notes).getByText(
        "Meals are shown at the full amount; the deductible share may be lower.",
      ),
    ).toBeTruthy();
    expect(screen.getByText(TAX_DISCLAIMER)).toBeTruthy();
  });
});

describe("exports", () => {
  it("writes CSV, Excel and PDF with the unassigned rows, form, year, basis and disclaimer", async () => {
    const a = await seed("Alpha", "form_1120s");
    const rent = await account("Shop rent", "EXPENSE", "root_expense");
    await txn("2026-03-01", rent, a.bank, 12000);
    const csv = vi.fn(async () => undefined);
    const xlsx = vi.fn(async () => undefined);
    const pdf = vi.fn(async () => undefined);
    const user = userEvent.setup();
    render(
      <Harness
        businessId={a.biz}
        pickSavePath={async (name) => `/tmp/${name}`}
        exportReportCsvFn={csv}
        exportReportXlsxFn={xlsx}
        exportReportPdfFn={pdf}
      />,
    );
    await screen.findByRole("table", { name: /Needs a tax line/ });
    expect(screen.queryByRole("button", { name: "Export TXF" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Export CSV" }));
    await waitFor(() => expect(csv).toHaveBeenCalled());
    const text = (csv.mock.calls[0] as unknown as [string, string])[1];
    expect(text).toContain("Form 1120-S, year 2026, Cash basis");
    expect(text).toContain("Unassigned");
    expect(text).toContain("Shop rent (expense)");
    expect(text).toContain("120.00");
    expect(text).toContain(TAX_DISCLAIMER);

    await user.click(screen.getByRole("button", { name: "Export XLSX" }));
    await waitFor(() => expect(xlsx).toHaveBeenCalled());
    const sheet = (
      xlsx.mock.calls[0] as unknown as [string, { rows: Array<{ cells: unknown[] }> }]
    )[1];
    expect(JSON.stringify(sheet.rows)).toContain("Shop rent (expense)");

    await user.click(screen.getByRole("button", { name: "Export PDF" }));
    await waitFor(() => expect(pdf).toHaveBeenCalled());
    const spec = (
      pdf.mock.calls[0] as unknown as [
        string,
        {
          tableRows: Array<{ label: string; totalCents: number }>;
          periodLabel: string;
          title: string;
        },
      ]
    )[1];
    expect(spec.title).toContain("Form 1120-S");
    expect(spec.periodLabel).toBe("Calendar year 2026, cash basis");
    const labels = spec.tableRows.map((r) => r.label);
    expect(labels).toContain("Needs a tax line (1)");
    const unassigned = spec.tableRows.find((r) => r.label.endsWith("Shop rent (expense)"));
    expect(unassigned?.totalCents).toBe(12000);
    expect(labels).toContain(TAX_DISCLAIMER);
  });

  it("offers TXF for Schedule C only, writes it, and lists lines without a TXF code", async () => {
    const a = await seed("Alpha", "schedule_c");
    const pay = await account("Payroll", "EXPENSE", "root_expense");
    const ads = await account("Ads", "EXPENSE", "root_expense");
    await txn("2026-03-01", pay, a.bank, 40000);
    await txn("2026-03-02", ads, a.bank, 7000);
    await setBusinessTaxLine(repos, a.biz, pay, "schedule_c.wages");
    await setBusinessTaxLine(repos, a.biz, ads, "schedule_c.advertising");
    const write = vi.fn(async () => undefined);
    const user = userEvent.setup();
    render(
      <Harness
        businessId={a.biz}
        pickSavePath={async (name) => `/tmp/${name}`}
        writeTxfFileFn={write}
      />,
    );
    await user.click(await screen.findByRole("button", { name: "Export TXF" }));
    await waitFor(() => expect(write).toHaveBeenCalled());
    const [path, contents] = write.mock.calls[0] as unknown as [string, string];
    expect(path.endsWith(".txf")).toBe(true);
    expect(contents).toContain("V042");
    expect(await screen.findByText(/have no TXF code and were not exported/)).toBeTruthy();
    expect(screen.getByText(/Line 26 Wages \(\$400\.00\): no TXF code/)).toBeTruthy();
  });

  it("does nothing when the TXF save is cancelled", async () => {
    const a = await seed("Alpha", "schedule_c");
    const write = vi.fn(async () => undefined);
    render(<Harness businessId={a.biz} pickSavePath={async () => null} writeTxfFileFn={write} />);
    await userEvent.click(await screen.findByRole("button", { name: "Export TXF" }));
    await new Promise((r) => setTimeout(r, 20));
    expect(write).not.toHaveBeenCalled();
  });
});

/** An invoice with a paid, unlinked payment: income with no business accounts and no counted transactions. */
async function invoiceIncome(biz: number, cents: number) {
  await t.db.execute("INSERT INTO customers (id, business_id, name) VALUES (1, ?, 'Client')", [
    biz,
  ]);
  await t.db.execute(
    `INSERT INTO invoices (id, business_id, customer_id, kind, status, number, issue_date, total_cents, tax_cents, credits_invoice_id)
     VALUES (1, ?, 1, 'invoice', 'sent', 'X1', '2026-01-05', ?, 0, NULL)`,
    [biz, cents],
  );
  await t.db.execute(
    "INSERT INTO invoice_payments (invoice_id, transaction_id, amount_cents, paid_date, source) VALUES (1, NULL, ?, '2026-01-10', 'manual')",
    [cents],
  );
}

describe("fix cycle 1", () => {
  it("TXF says how many unassigned items, and how much, it leaves out", async () => {
    const a = await seed("Alpha", "schedule_c");
    const rent = await account("Shop rent", "EXPENSE", "root_expense");
    await txn("2026-03-01", rent, a.bank, 12000);
    render(
      <Harness
        businessId={a.biz}
        pickSavePath={async (n) => `/tmp/${n}`}
        writeTxfFileFn={vi.fn(async () => undefined)}
      />,
    );
    await userEvent.click(await screen.findByRole("button", { name: "Export TXF" }));
    expect(
      await screen.findByText(
        "Not in the TXF file: 1 item without a tax line ($0.00 of income, $120.00 of expenses).",
      ),
    ).toBeTruthy();
  });

  it("drops the TXF warnings when the business changes", async () => {
    const a = await seed("Alpha", "schedule_c");
    const b = await seed("Beta", "schedule_c");
    const rent = await account("Shop rent", "EXPENSE", "root_expense");
    await txn("2026-03-01", rent, a.bank, 12000);
    const props = {
      pickSavePath: async (n: string) => `/tmp/${n}`,
      writeTxfFileFn: vi.fn(async () => undefined),
    };
    const view = render(<Harness businessId={a.biz} {...props} />);
    await userEvent.click(await screen.findByRole("button", { name: "Export TXF" }));
    await screen.findByText(/Not in the TXF file/);
    view.rerender(<Harness businessId={b.biz} {...props} />);
    await waitFor(() => expect(screen.queryByText(/Not in the TXF file/)).toBeNull());
  });

  it("offers Reset only for a line chosen for this business", async () => {
    const a = await seed("Alpha", "schedule_c");
    const user = userEvent.setup();
    render(<Harness businessId={a.biz} />);
    await user.click(await screen.findByRole("button", { name: /Show categories for line 1 / }));
    expect(screen.getByLabelText(/^Move .*Sales to another line$/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Reset the line for/ })).toBeNull();
    await user.selectOptions(
      screen.getByLabelText(/^Move .*Sales to another line$/),
      "schedule_c.other_income",
    );
    await user.click(screen.getByRole("button", { name: /^Set line to move .*Sales$/ }));
    await user.click(await screen.findByRole("button", { name: /Show categories for line 6 / }));
    expect(screen.getByRole("button", { name: /^Reset the line for .*Sales$/ })).toBeTruthy();
  });

  it("does not warn about missing accounts when a category rule points to this business", async () => {
    const biz = (
      await createBusiness(repos, {
        name: "Gamma",
        legal_structure: "sole_proprietor",
        tax_treatment: "schedule_c",
      })
    ).id;
    const other = (await createBusiness(repos, { name: "Delta" })).id;
    await invoiceIncome(biz, 500000);
    const postage = await account("Postage", "EXPENSE", "root_expense");
    await setCategoryBusiness(repos, [{ account_id: postage, choice: other }]);
    const first = render(<Harness businessId={biz} />);
    expect(await screen.findByText(/This business has no business accounts\./)).toBeTruthy();
    expect(screen.getByText(/mark expense categories as business/)).toBeTruthy();
    first.unmount();
    await setCategoryBusiness(repos, [{ account_id: postage, choice: biz }]);
    render(<Harness businessId={biz} />);
    await screen.findByRole("table", { name: "Income" });
    expect(screen.queryByText(/This business has no business accounts\./)).toBeNull();
  });

  it("shows no transaction count for lines with invoices, and warns when there are no business accounts", async () => {
    const biz = (
      await createBusiness(repos, {
        name: "Gamma",
        legal_structure: "sole_proprietor",
        tax_treatment: "schedule_c",
      })
    ).id;
    await invoiceIncome(biz, 500000);
    render(<Harness businessId={biz} />);
    const income = await screen.findByRole("table", { name: "Income" });
    const row = within(income)
      .getByText("Gross receipts or sales")
      .closest("tr") as HTMLTableRowElement;
    expect(row.cells[2].textContent).toBe("—");
    expect(
      screen.getByText(
        /This business has no business accounts\. Some expenses may be missing, so the net may be too high\./,
      ),
    ).toBeTruthy();
    expect(screen.getByText(/in the Categories tab/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Open Business settings" }));
    expect(onOpenPage).toHaveBeenCalledWith("business-settings", {
      businessId: biz,
      businessTab: "categories",
    });
  });

  it("keeps the unassigned table inside a narrow window", () => {
    const css = readFileSync(
      resolve(__dirname, "../src/styles/pages/business-reports.css"),
      "utf8",
    );
    expect(css).toMatch(/\.business-reports__tax-table td \{\s*overflow-wrap: anywhere;/);
    expect(css).toMatch(/\.business-reports__tax-table \.ui-select \{\s*inline-size: 14rem;/);
  });

  it("Set line is disabled with a reason until a line is chosen, and the picker alone saves nothing", async () => {
    const a = await seed("Alpha", "schedule_c");
    const rent = await account("Shop rent", "EXPENSE", "root_expense");
    await txn("2026-03-01", rent, a.bank, 12000);
    const user = userEvent.setup();
    render(<Harness businessId={a.biz} />);
    const button = (await screen.findByRole("button", {
      name: /^Set line for .*Shop rent$/,
    })) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.title).toBe("Choose a line first");
    expect(button.getAttribute("aria-describedby")).toBeTruthy();
    await user.selectOptions(
      screen.getByLabelText(/^Tax line for .*Shop rent$/),
      "schedule_c.office",
    );
    expect(button.disabled).toBe(false);
    expect(
      (await businessTaxReport(repos, a.biz, { year: 2026, basis: "cash" })).unassigned,
    ).toHaveLength(1);
    await user.click(button);
    await waitFor(async () =>
      expect(
        (await businessTaxReport(repos, a.biz, { year: 2026, basis: "cash" })).unassigned,
      ).toHaveLength(0),
    );
  });

  it("moves focus to the next item, then the heading, and stays in the group after a move", async () => {
    const a = await seed("Alpha", "schedule_c");
    const rent = await account("Shop rent", "EXPENSE", "root_expense");
    const fuel = await account("Fuel", "EXPENSE", "root_expense");
    await txn("2026-03-01", rent, a.bank, 12000);
    await txn("2026-03-02", fuel, a.bank, 3000);
    const user = userEvent.setup();
    render(<Harness businessId={a.biz} />);
    const setFirst = async (label: RegExp, pickerLabel: RegExp, key: string) => {
      await user.selectOptions(await screen.findByLabelText(pickerLabel), key);
      await user.click(screen.getByRole("button", { name: label }));
    };
    await setFirst(/^Set line for .*Fuel$/, /^Tax line for .*Fuel$/, "schedule_c.car_truck");
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByLabelText(/^Tax line for .*Shop rent$/)),
    );
    await setFirst(/^Set line for .*Shop rent$/, /^Tax line for .*Shop rent$/, "schedule_c.office");
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("heading", { name: "Needs a tax line (0)" }),
      ),
    );
    await user.click(screen.getByRole("button", { name: /Show categories for line 18 / }));
    await user.selectOptions(
      screen.getByLabelText(/^Move .*Shop rent to another line$/),
      "schedule_c.utilities",
    );
    await user.click(screen.getByRole("button", { name: /^Set line to move .*Shop rent$/ }));
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: /categories for line 25 / }),
      ),
    );
  });

  it("says when a parent's line also moved its subcategories, and counts with proper plurals", async () => {
    const a = await seed("Alpha", "schedule_c");
    const parent = await account("Vehicle", "EXPENSE", "root_expense");
    const child = (
      await repos.ledger.insertAccount({
        name: "Fuel",
        type: "EXPENSE",
        subtype: null,
        parent_id: parent,
      })
    ).id;
    await txn("2026-03-01", parent, a.bank, 5000);
    await txn("2026-03-02", child, a.bank, 3000);
    const user = userEvent.setup();
    render(<Harness businessId={a.biz} />);
    await user.selectOptions(
      await screen.findByLabelText(/^Tax line for .*Vehicle$/),
      "schedule_c.car_truck",
    );
    await user.click(screen.getByRole("button", { name: /^Set line for .*Vehicle$/ }));
    expect(await screen.findByText(/1 subcategory moved with it\./)).toBeTruthy();
  });

  it("names cost of goods sold in the expenses total, and uses singular for one TXF record", async () => {
    const a = await seed("Alpha", "schedule_c");
    const stock = await account("Stock", "EXPENSE", "root_expense");
    await txn("2026-03-01", stock, a.bank, 20000);
    await setBusinessTaxLine(repos, a.biz, stock, "schedule_c.cogs");
    const write = vi.fn(async () => undefined);
    render(
      <Harness businessId={a.biz} pickSavePath={async (n) => `/tmp/${n}`} writeTxfFileFn={write} />,
    );
    expect(await screen.findByText("Total expenses (includes cost of goods sold)")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Export TXF" }));
    expect(await screen.findByText(/Exported 1 TXF record to/)).toBeTruthy();
  });

  describe("fix cycle 2", () => {
    async function tagAccount(accountId: number, code: string) {
      const [row] = await t.db.select<{ id: number }>("SELECT id FROM tax_lines WHERE code = ?", [
        code,
      ]);
      await repos.taxLines.setAccountTaxLine(accountId, row.id);
    }

    it("counts every category a parent's line moves, with a proper plural", async () => {
      const a = await seed("Alpha", "schedule_c");
      const parent = await account("Vehicle", "EXPENSE", "root_expense");
      const sub = async (name: string) =>
        (
          await repos.ledger.insertAccount({
            name,
            type: "EXPENSE",
            subtype: null,
            parent_id: parent,
          })
        ).id;
      const fuel = await sub("Fuel");
      const oil = await sub("Oil");
      const tires = await sub("Tires");
      await txn("2026-03-01", parent, a.bank, 5000);
      await txn("2026-03-02", fuel, a.bank, 3000);
      await txn("2026-03-03", oil, a.bank, 2000);
      await txn("2026-03-04", tires, a.bank, 1000);
      await tagAccount(tires, "SCH_C_SUPPLIES"); // already on a line, through its account tax line
      const user = userEvent.setup();
      render(<Harness businessId={a.biz} />);
      await user.selectOptions(
        await screen.findByLabelText(/^Tax line for .*Vehicle$/),
        "schedule_c.car_truck",
      );
      await user.click(screen.getByRole("button", { name: /^Set line for .*Vehicle$/ }));
      expect(await screen.findByText(/3 subcategories moved with it\./)).toBeTruthy();
    });

    it("puts focus on the Needs a tax line heading when the only item of a section is reset", async () => {
      const a = await seed("Alpha", "schedule_c");
      const stock = await account("Stock", "EXPENSE", "root_expense");
      await txn("2026-03-01", stock, a.bank, 20000);
      await setBusinessTaxLine(repos, a.biz, stock, "schedule_c.cogs");
      const user = userEvent.setup();
      render(<Harness businessId={a.biz} />);
      await user.click(await screen.findByRole("button", { name: /Show categories for line 4 / }));
      await user.click(screen.getByRole("button", { name: /^Reset the line for .*Stock$/ }));
      await waitFor(() => expect(document.activeElement?.id).toBe("tax-needs-line"));
    });

    it("shows the accounts notice when there is nothing to report", async () => {
      const biz = (
        await createBusiness(repos, {
          name: "Quiet",
          legal_structure: "sole_proprietor",
          tax_treatment: "schedule_c",
        })
      ).id;
      render(<Harness businessId={biz} />);
      expect(await screen.findByText("Nothing to report for 2026")).toBeTruthy();
      expect(
        screen.getByText(
          /This business has no business accounts\. Some expenses may be missing, so the net may be too high\./,
        ),
      ).toBeTruthy();
    });

    it("names cost of goods sold in Total expenses in CSV and Excel", async () => {
      const a = await seed("Alpha", "schedule_c");
      const stock = await account("Stock", "EXPENSE", "root_expense");
      await txn("2026-03-01", stock, a.bank, 20000);
      await setBusinessTaxLine(repos, a.biz, stock, "schedule_c.cogs");
      const csv = vi.fn(async () => undefined);
      const xlsx = vi.fn(async () => undefined);
      const user = userEvent.setup();
      render(
        <Harness
          businessId={a.biz}
          pickSavePath={async (n) => `/tmp/${n}`}
          exportReportCsvFn={csv}
          exportReportXlsxFn={xlsx}
        />,
      );
      await user.click(await screen.findByRole("button", { name: "Export CSV" }));
      await waitFor(() => expect(csv).toHaveBeenCalled());
      expect((csv.mock.calls[0] as unknown as [string, string])[1]).toContain(
        "Total expenses (includes cost of goods sold)",
      );
      await user.click(screen.getByRole("button", { name: "Export XLSX" }));
      await waitFor(() => expect(xlsx).toHaveBeenCalled());
      expect(JSON.stringify(xlsx.mock.calls[0])).toContain(
        "Total expenses (includes cost of goods sold)",
      );
    });

    it("keeps the chosen line after a failed save", async () => {
      const a = await seed("Alpha", "schedule_c");
      const rent = await account("Shop rent", "EXPENSE", "root_expense");
      await txn("2026-03-01", rent, a.bank, 12000);
      const failing = {
        ...repos,
        businessFinance: {
          ...repos.businessFinance,
          setTaxLineMapping: async () => {
            throw new Error("disk full");
          },
        },
      } as unknown as Repositories;
      const user = userEvent.setup();
      render(<Harness businessId={a.biz} repos={failing} />);
      const picker = (await screen.findByLabelText(
        /^Tax line for .*Shop rent$/,
      )) as HTMLSelectElement;
      await user.selectOptions(picker, "schedule_c.office");
      await user.click(screen.getByRole("button", { name: /^Set line for .*Shop rent$/ }));
      expect(await screen.findByText(/disk full/)).toBeTruthy();
      expect((screen.getByLabelText(/^Tax line for .*Shop rent$/) as HTMLSelectElement).value).toBe(
        "schedule_c.office",
      );
    });

    it("drops the message and the focus move of a save that finishes after the business changed", async () => {
      const a = await seed("Alpha", "schedule_c");
      const b = await seed("Beta", "schedule_c");
      const rent = await account("Shop rent", "EXPENSE", "root_expense");
      await txn("2026-03-01", rent, a.bank, 12000);
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const slow = {
        ...repos,
        businessFinance: {
          ...repos.businessFinance,
          setTaxLineMapping: async (
            ...args: Parameters<typeof repos.businessFinance.setTaxLineMapping>
          ) => {
            await gate;
            return repos.businessFinance.setTaxLineMapping(...args);
          },
        },
      } as unknown as Repositories;
      const user = userEvent.setup();
      const view = render(<Harness businessId={a.biz} repos={slow} />);
      await user.selectOptions(
        await screen.findByLabelText(/^Tax line for .*Shop rent$/),
        "schedule_c.office",
      );
      await user.click(screen.getByRole("button", { name: /^Set line for .*Shop rent$/ }));
      view.rerender(<Harness businessId={b.biz} repos={slow} />);
      await screen.findByText("Every item has a tax line.");
      release();
      await new Promise((r) => setTimeout(r, 50));
      expect(screen.queryByText(/is now on/)).toBeNull();
      expect(document.activeElement?.id).not.toBe("tax-needs-line");
    });

    it("reloads after a save that finishes once the basis has changed", async () => {
      const a = await seed("Alpha", "schedule_c");
      const rent = await account("Shop rent", "EXPENSE", "root_expense");
      await txn("2026-03-01", rent, a.bank, 12000);
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const slow = {
        ...repos,
        businessFinance: {
          ...repos.businessFinance,
          setTaxLineMapping: async (
            ...args: Parameters<typeof repos.businessFinance.setTaxLineMapping>
          ) => {
            await gate;
            return repos.businessFinance.setTaxLineMapping(...args);
          },
        },
      } as unknown as Repositories;
      const user = userEvent.setup();
      const view = render(<Harness businessId={a.biz} repos={slow} basis="cash" />);
      await user.selectOptions(
        await screen.findByLabelText(/^Tax line for .*Shop rent$/),
        "schedule_c.office",
      );
      await user.click(screen.getByRole("button", { name: /^Set line for .*Shop rent$/ }));
      view.rerender(<Harness businessId={a.biz} repos={slow} basis="accrual" />);
      // The accrual report was read before the write, so the item still needs a line.
      await screen.findByLabelText(/^Tax line for .*Shop rent$/);
      release();
      expect(await screen.findByText("Every item has a tax line.")).toBeTruthy();
    });

    it("says the line was saved when only the follow-up read fails, and reloads", async () => {
      const a = await seed("Alpha", "schedule_c");
      const rent = await account("Shop rent", "EXPENSE", "root_expense");
      await txn("2026-03-01", rent, a.bank, 12000);
      let failNext = false;
      const flaky = {
        ...repos,
        businessFinance: {
          ...repos.businessFinance,
          setTaxLineMapping: async (
            ...args: Parameters<typeof repos.businessFinance.setTaxLineMapping>
          ) => {
            await repos.businessFinance.setTaxLineMapping(...args);
            failNext = true;
          },
          listAttributedSplits: async (
            ...args: Parameters<typeof repos.businessFinance.listAttributedSplits>
          ) => {
            if (failNext) {
              failNext = false;
              throw new Error("read failed");
            }
            return repos.businessFinance.listAttributedSplits(...args);
          },
        },
      } as unknown as Repositories;
      const user = userEvent.setup();
      render(<Harness businessId={a.biz} repos={flaky} />);
      await user.selectOptions(
        await screen.findByLabelText(/^Tax line for .*Shop rent$/),
        "schedule_c.office",
      );
      await user.click(screen.getByRole("button", { name: /^Set line for .*Shop rent$/ }));
      expect(await screen.findByText(/is now on/)).toBeTruthy();
      expect(screen.queryByText(/read failed/)).toBeNull();
      expect(await screen.findByText("Every item has a tax line.")).toBeTruthy();
    });

    it("names the Move button with its visible words", async () => {
      const a = await seed("Alpha", "schedule_c");
      const user = userEvent.setup();
      render(<Harness businessId={a.biz} />);
      await user.click(await screen.findByRole("button", { name: /Show categories for line 1 / }));
      const button = screen.getByRole("button", { name: /^Set line to move .*Sales$/ });
      expect(button.textContent).toBe("Set line");
      expect(button.getAttribute("aria-label")).toContain(button.textContent);
    });
  });
});

describe("shown again", () => {
  it("keeps a chosen line, shows no spinner, and exports the new figures", async () => {
    const a = await seed("Alpha", "schedule_c");
    const rent = await account("Shop rent", "EXPENSE", "root_expense");
    const fuel = await account("Fuel", "EXPENSE", "root_expense");
    await txn("2026-03-01", rent, a.bank, 12000);
    const csv = vi.fn(async () => undefined);
    const Wrapped = ({ hidden }: { hidden: boolean }) => (
      <div hidden={hidden}>
        <BusinessReportsPage
          repos={repos}
          onOpenPage={onOpenPage}
          asOfDate={new Date(2026, 5, 15)}
          pickSavePath={async (n) => `/tmp/${n}`}
          exportReportCsvFn={csv}
        />
      </div>
    );
    const user = userEvent.setup();
    const view = render(<Wrapped hidden={false} />);
    await user.click(await screen.findByRole("tab", { name: "Tax" }));
    const picker = (await screen.findByLabelText(
      /^Tax line for .*Shop rent$/,
    )) as HTMLSelectElement;
    await user.selectOptions(picker, "schedule_c.office"); // chosen, not set
    view.rerender(<Wrapped hidden={true} />);
    await txn("2026-03-02", fuel, a.bank, 3000);
    view.rerender(<Wrapped hidden={false} />);
    expect(screen.queryByRole("status")).toBeNull();
    await screen.findByRole("heading", { name: "Needs a tax line (2)" });
    expect((screen.getByLabelText(/^Tax line for .*Shop rent$/) as HTMLSelectElement).value).toBe(
      "schedule_c.office",
    );
    expect(screen.getByRole("tab", { name: "Tax", selected: true })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Export CSV" }));
    await waitFor(() => expect(csv).toHaveBeenCalled());
    expect((csv.mock.calls[0] as unknown as [string, string])[1]).toContain("Fuel");
  });

  it("holds the export buttons until the fresh figures arrive", async () => {
    await seed("Alpha", "schedule_c");
    const Wrapped = ({ hidden }: { hidden: boolean }) => (
      <div hidden={hidden}>
        <BusinessReportsPage
          repos={repos}
          onOpenPage={onOpenPage}
          asOfDate={new Date(2026, 5, 15)}
        />
      </div>
    );
    const view = render(<Wrapped hidden={false} />);
    await userEvent.click(await screen.findByRole("tab", { name: "Tax" }));
    const button = () => screen.getByRole("button", { name: "Export CSV" }) as HTMLButtonElement;
    await waitFor(() => expect(button().disabled).toBe(false));
    const original = repos.businessFinance.listTaxLineMappings.bind(repos.businessFinance);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    repos.businessFinance.listTaxLineMappings = (async (...args: Parameters<typeof original>) => {
      await gate;
      return original(...args);
    }) as typeof original;
    view.rerender(<Wrapped hidden={true} />);
    view.rerender(<Wrapped hidden={false} />);
    await waitFor(() => expect(button().disabled).toBe(true));
    expect((screen.getByRole("button", { name: "Export TXF" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    release();
    await waitFor(() => expect(button().disabled).toBe(false));
    repos.businessFinance.listTaxLineMappings = original;
  });

  it("holds the export buttons from the start of Set line until the fresh figures, and lets go after a failed save", async () => {
    const a = await seed("Alpha", "schedule_c");
    const rent = await account("Shop rent", "EXPENSE", "root_expense");
    await txn("2026-03-01", rent, a.bank, 12000);
    const original = repos.businessFinance.setTaxLineMapping.bind(repos.businessFinance);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    repos.businessFinance.setTaxLineMapping = (async (...args: Parameters<typeof original>) => {
      await gate;
      return original(...args);
    }) as typeof original;
    const user = userEvent.setup();
    render(<Harness businessId={a.biz} />);
    const csv = () => screen.getByRole("button", { name: "Export CSV" }) as HTMLButtonElement;
    await user.selectOptions(
      await screen.findByLabelText(/^Tax line for .*Shop rent$/),
      "schedule_c.office",
    );
    await waitFor(() => expect(csv().disabled).toBe(false));
    await user.click(screen.getByRole("button", { name: /^Set line for .*Shop rent$/ }));
    expect(csv().disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Export TXF" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    release();
    await screen.findByRole("heading", { name: "Needs a tax line (0)" });
    await waitFor(() => expect(csv().disabled).toBe(false));

    // Reset and Move hold too; a failed save lets go.
    repos.businessFinance.setTaxLineMapping = (async () => {
      throw new Error("save failed");
    }) as typeof original;
    await user.click(await screen.findByRole("button", { name: /Show categories for line 18 / }));
    await user.click(screen.getByRole("button", { name: /^Reset the line for .*Shop rent$/ }));
    expect(await screen.findByText("save failed")).toBeTruthy();
    expect(csv().disabled).toBe(false);
    repos.businessFinance.setTaxLineMapping = original;
  });
});
