// @vitest-environment jsdom
/**
 * Business Reports "In-kind giving" tab: rows and totals, the Publication 526 note, the empty
 * state, export, and its place between Revenue and 1099. Every name, date and amount is invented.
 */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  createBusiness,
  createCustomer,
  createDraft,
  donateInvoice,
  issueInvoice,
  linkDonationExpense,
  type Business,
  type Customer,
  type Repositories,
} from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";
import { InKindGivingTab } from "../src/modules/business/pages/reports/InKindGivingTab";
import { BusinessReportsPage } from "../src/modules/business/pages/BusinessReportsPage";

vi.mock("echarts", () => ({
  init: () => ({ setOption: () => {}, dispose: () => {}, resize: () => {}, getDataURL: () => "" }),
}));

let t: TestDb;
let repos: Repositories;
let biz: Business;
let lark: Customer;
let otter: Customer;

beforeEach(async () => {
  t = openTestDb();
  repos = t.repos;
  biz = await createBusiness(repos, { name: "Copper Kettle Design" });
  lark = await createCustomer(repos, { business_id: biz.id, name: "Lark Youth Choir" });
  otter = await createCustomer(repos, { business_id: biz.id, name: "Otter Creek Cleanup" });
});

afterEach(() => {
  cleanup();
  t.close();
});

async function issuedHourly(customer: Customer, milli: number, rate: number, date: string) {
  const d = await createDraft(repos, {
    business_id: biz.id,
    customer_id: customer.id,
    lines: [
      {
        kind: "hourly",
        description: "Poster design",
        quantity_milli: milli,
        unit_price_cents: rate,
      },
    ],
  });
  return issueInvoice(repos, d.id, { issueDate: date });
}

async function expense(cents: number): Promise<number> {
  const role = async (r: string) =>
    (await t.db.select<{ id: number }>("SELECT id FROM accounts WHERE system_role = ?", [r]))[0].id;
  const bank = await repos.ledger.insertAccount({
    name: "Fern Savings",
    type: "ASSET",
    subtype: "bank",
    parent_id: await role("root_asset"),
  });
  const cost = await repos.ledger.insertAccount({
    name: "Printing",
    type: "EXPENSE",
    subtype: null,
    parent_id: await role("root_expense"),
  });
  return (
    await repos.ledger.insertTransaction({
      date: "2026-04-02",
      payee_id: null,
      memo: "Print run",
      splits: [
        { account_id: cost.id, amount_cents: cents },
        { account_id: bank.id, amount_cents: -cents },
      ],
    })
  ).id;
}

/** Lark: 4.5 h at $80 donated in full personally; Otter: 2 h at $50, $60 by the business. */
async function seed() {
  const a = await issuedHourly(lark, 4500, 8000, "2026-03-01");
  const b = await issuedHourly(otter, 2000, 5000, "2026-03-05");
  const gift = await donateInvoice(repos, a.id, {
    amount_cents: 36000,
    giver: "personal",
    issue_date: "2026-03-10",
  });
  await donateInvoice(repos, b.id, {
    amount_cents: 6000,
    giver: "business",
    giver_business_id: biz.id,
    issue_date: "2026-03-12",
  });
  await linkDonationExpense(repos, gift.id, await expense(1875));
}

const cells = (row: HTMLElement) =>
  within(row)
    .getAllByRole("cell")
    .map((c) => c.textContent);

async function rowOf(text: string): Promise<HTMLElement> {
  const table = await screen.findByRole("table", { name: "In-kind giving" });
  return (await within(table).findByText(text)).closest("tr") as HTMLElement;
}

describe("InKindGivingTab", () => {
  it("lists donated work per customer with a totals row and the Publication 526 note", async () => {
    await seed();
    render(<InKindGivingTab repos={repos} businessId={biz.id} year={2026} />);
    const header = within(await screen.findByRole("table", { name: "In-kind giving" }))
      .getAllByRole("columnheader")
      .map((h) => h.textContent);
    expect(header).toEqual([
      "Customer",
      "Donations",
      "Hours",
      "Donated value",
      "Personal",
      "Business",
      "Out-of-pocket",
    ]);
    expect(cells(await rowOf("Lark Youth Choir"))).toEqual([
      "Lark Youth Choir",
      "1",
      "4.5",
      "$360.00",
      "$360.00",
      "$0.00",
      "$18.75",
    ]);
    expect(cells(await rowOf("Otter Creek Cleanup"))).toEqual([
      "Otter Creek Cleanup",
      "1",
      "2",
      "$60.00",
      "$0.00",
      "$60.00",
      "$0.00",
    ]);
    expect(cells(await rowOf("Total"))).toEqual([
      "Total",
      "2",
      "6.5",
      "$420.00",
      "$360.00",
      "$60.00",
      "$18.75",
    ]);
    expect(
      screen.getByText(/not a deductible contribution \(IRS Publication 526\)/).textContent,
    ).toContain("Linked out-of-pocket costs are shown separately.");
  });

  it("shows the empty state for a year without donations", async () => {
    await seed();
    render(<InKindGivingTab repos={repos} businessId={biz.id} year={2025} />);
    expect(await screen.findByText("No donated work this year")).toBeTruthy();
    expect(screen.queryByRole("table", { name: "In-kind giving" })).toBeNull();
    expect(screen.getByText(/IRS Publication 526/)).toBeTruthy();
  });

  it("exports the report table to XLSX and CSV", async () => {
    await seed();
    const user = userEvent.setup();
    const pickSavePath = vi.fn(async (p: string) => `/tmp/${p}`);
    const exportReportXlsxFn = vi.fn(async () => {});
    const exportReportCsvFn = vi.fn(async () => {});
    render(
      <InKindGivingTab
        repos={repos}
        businessId={biz.id}
        year={2026}
        pickSavePath={pickSavePath}
        exportReportXlsxFn={exportReportXlsxFn}
        exportReportCsvFn={exportReportCsvFn}
      />,
    );
    await rowOf("Total");
    await user.click(screen.getByRole("button", { name: "Export XLSX" }));
    await waitFor(() => expect(exportReportXlsxFn).toHaveBeenCalledTimes(1));
    expect(pickSavePath).toHaveBeenCalledWith("in-kind-giving-2026.xlsx");
    const [path, table] = exportReportXlsxFn.mock.calls[0] as unknown as [
      string,
      { sheetName: string; rows: { cells: unknown[] }[] },
    ];
    expect(path).toBe("/tmp/in-kind-giving-2026.xlsx");
    expect(table.sheetName).toBe("In-kind giving");
    expect(table.rows).toHaveLength(3);
    await user.click(screen.getByRole("button", { name: "Export CSV" }));
    await waitFor(() => expect(exportReportCsvFn).toHaveBeenCalledTimes(1));
    const csv = (exportReportCsvFn.mock.calls[0] as unknown as [string, string])[1];
    expect(csv).toContain("Lark Youth Choir");
    expect(csv).toContain("Total");
  });
});

describe("BusinessReportsPage In-kind giving tab", () => {
  it("sits between Revenue and 1099 and shows the report", async () => {
    await seed();
    const user = userEvent.setup();
    render(
      <BusinessReportsPage repos={repos} onOpenPage={vi.fn()} asOfDate={new Date(2026, 5, 15)} />,
    );
    const tabs = (await screen.findAllByRole("tab")).map((x) => x.textContent);
    expect(tabs.slice(tabs.indexOf("Revenue"), tabs.indexOf("1099") + 1)).toEqual([
      "Revenue",
      "In-kind giving",
      "1099",
    ]);
    await user.click(screen.getByRole("tab", { name: "In-kind giving" }));
    expect(cells(await rowOf("Total"))[3]).toBe("$420.00");
  });
});
