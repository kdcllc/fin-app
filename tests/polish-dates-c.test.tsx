// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { displayDate } from "../src/modules/business/display-date";
import { DepositMatchingPage } from "../src/modules/business/pages/DepositMatchingPage";
import {
  createBusiness,
  createCustomer,
  createTimeEntry,
  setDepositAccounts,
  type TrackerCell,
  type TrackerSheet,
  type TrackerWorkbook,
} from "../src/core";
import { DonationExpensesDialog } from "../src/modules/business/pages/DonationExpensesDialog";
import { TimeLogPage } from "../src/modules/business/pages/TimeLogPage";
import { TrackerImportWizard } from "../src/modules/business/pages/TrackerImportWizard";
import { openTestDb, type TestDb } from "./support/test-db";

const bridge = vi.hoisted(() => ({ readTrackerWorkbook: vi.fn() }));
const dialogMock = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("../src/modules/business/invoice-files", () => bridge);
vi.mock("@tauri-apps/plugin-dialog", () => dialogMock);
// The donation dialog's two reads are replaced so the lists can hold an invented 2031 date.
vi.mock("../src/core", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/core")>();
  return {
    ...real,
    listDonationExpenses: vi.fn(async () => [
      {
        transaction_id: 7,
        date: "2031-04-09",
        payee_name: "Invented Hardware",
        memo: null,
        amount_cents: 1234,
      },
    ]),
    searchTransactions: vi.fn(async () => ({
      truncated: false,
      rows: [
        {
          transaction_id: 8,
          date: "2031-04-09",
          payee_id: null,
          payee_name: "Invented Lumber",
          account_id: 1,
          account_name: "Invented Checking",
          category_name: "",
          memo: "",
          check_number: null,
          amount_cents: 4321,
          reconcile_state: "n",
        },
      ],
    })),
  };
});

let t: TestDb;

afterEach(() => {
  cleanup();
  t.close();
});

beforeEach(() => {
  t = openTestDb();
});

describe("F6 remaining ISO dates use displayDate", () => {
  it("displayDate formats an invented date and leaves other text alone", () => {
    expect(displayDate("2031-04-09")).not.toBe("2031-04-09");
    expect(displayDate("2031-04-09")).toContain("2031");
    expect(displayDate("not a date")).toBe("not a date");
  });

  it("the deposit matching page shows a candidate deposit by its formatted date", async () => {
    const repos = t.repos;
    const biz = await createBusiness(repos, { name: "Invented Studio", payment_terms_days: 30 });
    await createCustomer(repos, { business_id: biz.id, name: "Zeta Co", payer_match: "ZETA" });
    const root = await t.db.select<{ id: number }>(
      "SELECT id FROM accounts WHERE system_role = 'root_asset'",
    );
    const acct = await t.db.execute(
      "INSERT INTO accounts (name, type, parent_id) VALUES ('Invented Checking', 'ASSET', ?)",
      [root[0].id],
    );
    await setDepositAccounts(repos, biz.id, [acct.lastInsertId]);
    const txn = await t.db.execute("INSERT INTO transactions (date) VALUES ('2031-04-09')");
    const inc = await t.db.select<{ id: number }>(
      "SELECT id FROM accounts WHERE system_role = 'root_income'",
    );
    await t.db.execute(
      "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (?, ?, 12345), (?, ?, -12345)",
      [txn.lastInsertId, acct.lastInsertId, txn.lastInsertId, inc[0].id],
    );
    render(<DepositMatchingPage repos={repos} onOpenPage={() => {}} />);
    const table = await screen.findByRole("table", { name: "Unmatched deposits" });
    await userEvent.click(within(table).getByRole("button", { name: /Not an invoice payment/ }));
    const note = await screen.findByText(/will be hidden from matching/);
    expect(note.textContent).toContain(displayDate("2031-04-09"));
    expect(note.textContent).not.toContain("2031-04-09");
  });
});

describe("F6 per-location dates (2031-04-09 shows formatted, never raw)", () => {
  const pretty = displayDate("2031-04-09");

  it("the time-log bill dialog labels a draft option by the formatted issue date", async () => {
    const biz = await createBusiness(t.repos, { name: "Invented Studio", payment_terms_days: 30 });
    const cust = await createCustomer(t.repos, { business_id: biz.id, name: "Alpha Co" });
    await createTimeEntry(t.repos, {
      business_id: biz.id,
      customer_id: cust.id,
      work_date: "2031-04-01",
      hours_milli: 1000,
      description: "first",
      rate_cents: 5000,
    });
    const user = userEvent.setup();
    render(<TimeLogPage repos={t.repos} onOpenPage={() => {}} />);
    await screen.findByText("first");
    await user.click(screen.getByRole("button", { name: "Bill unbilled time" }));
    let dlg = await screen.findByRole("dialog", { name: "Bill unbilled time" });
    await user.selectOptions(within(dlg).getByLabelText("Bill customer"), String(cust.id));
    await user.click(within(dlg).getByRole("button", { name: "Confirm billing" }));
    await screen.findByText("Created draft with 1 lines");
    await t.db.execute("UPDATE invoices SET issue_date = '2031-04-09'");
    await createTimeEntry(t.repos, {
      business_id: biz.id,
      customer_id: cust.id,
      work_date: "2031-04-02",
      hours_milli: 1000,
      description: "second",
      rate_cents: 5000,
    });
    await user.selectOptions(screen.getByLabelText("Billed state"), "unbilled");
    await screen.findByText("second");
    await user.click(screen.getByRole("button", { name: "Bill unbilled time" }));
    dlg = await screen.findByRole("dialog", { name: "Bill unbilled time" });
    await user.selectOptions(within(dlg).getByLabelText("Bill customer"), String(cust.id));
    const target = await within(dlg).findByLabelText("Add to");
    const option = await within(target).findByRole("option", { name: /^Draft #/ });
    expect(option.textContent).toContain(pretty);
    expect(option.textContent).not.toContain("2031-04-09");
  });

  it("the donation costs dialog shows linked and found transactions by formatted date", async () => {
    const user = userEvent.setup();
    render(
      <DonationExpensesDialog
        repos={t.repos}
        creditNote={{ id: 1, number: "CN-1" }}
        onClose={() => {}}
      />,
    );
    const linked = await screen.findByRole("list", { name: "Linked costs" });
    expect(linked.textContent).toContain(pretty);
    expect(linked.textContent).not.toContain("2031-04-09");
    await user.type(screen.getByLabelText("Find"), "lumber");
    await user.click(screen.getByRole("button", { name: /^Find|Search/ }));
    const found = await screen.findByRole("list", { name: "Transactions found" });
    expect(found.textContent).toContain(pretty);
    expect(found.textContent).not.toContain("2031-04-09");
  });

  it("the tracker import wizard labels a deposit candidate by its formatted date", async () => {
    const cells: TrackerCell[] = [];
    const rows: (string | number | { date: string } | null)[][] = [
      ["Invoice Date", "Amount", "Invoice #", "Paid Date", "Deposit"],
      [{ date: "2031-04-01" }, 1000, "INV-101", { date: "2031-04-08" }, 1500],
      [{ date: "2031-04-02" }, 500, "INV-102", { date: "2031-04-08" }, null],
    ];
    rows.forEach((row, r) =>
      row.forEach((v, c) => {
        if (v === null) return;
        const base = { row: r, col: c, formula: null };
        if (typeof v === "string") cells.push({ ...base, kind: "string", text: v, isoDate: null });
        else if (typeof v === "number") {
          cells.push({ ...base, kind: "number", text: String(v), isoDate: null });
        } else cells.push({ ...base, kind: "date", text: "46000", isoDate: v.date });
      }),
    );
    const sheet: TrackerSheet = { name: "Billing", cells };
    const workbook: TrackerWorkbook = { fileSha256: "0".repeat(64), sheets: [sheet] };
    bridge.readTrackerWorkbook.mockReset();
    bridge.readTrackerWorkbook.mockResolvedValue(workbook);
    dialogMock.open.mockReset();
    dialogMock.open.mockResolvedValue("/fixtures/synthetic-tracker.xlsx");

    const biz = await createBusiness(t.repos, { name: "Invented Studio", payment_terms_days: 30 });
    const cust = await createCustomer(t.repos, { business_id: biz.id, name: "Globex" });
    const root = async (role: string) =>
      (
        await t.db.select<{ id: number }>("SELECT id FROM accounts WHERE system_role = ?", [role])
      )[0].id;
    const acct = async (name: string, type: string, role: string) =>
      (
        await t.db.execute("INSERT INTO accounts (name, type, parent_id) VALUES (?, ?, ?)", [
          name,
          type,
          await root(role),
        ])
      ).lastInsertId;
    const checking = await acct("Biz Checking", "ASSET", "root_asset");
    const income = await acct("Consulting", "INCOME", "root_income");
    await setDepositAccounts(t.repos, biz.id, [checking]);
    const txn = await t.db.execute("INSERT INTO transactions (date) VALUES ('2031-04-09')");
    await t.db.execute(
      "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (?, ?, ?), (?, ?, ?)",
      [txn.lastInsertId, checking, 150000, txn.lastInsertId, income, -150000],
    );

    const user = userEvent.setup();
    render(<TrackerImportWizard open onClose={() => {}} businessId={biz.id} repos={t.repos} />);
    await user.click(await screen.findByRole("button", { name: /Choose \.xlsx file/ }));
    await screen.findByRole("table", { name: "Workbook sheets" });
    await screen.findByRole("option", { name: "Globex" });
    await user.selectOptions(screen.getByLabelText(/^Customer/), String(cust.id));
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.selectOptions(await screen.findByLabelText("Year"), "2031");
    await user.click(screen.getByRole("button", { name: "Next" }));
    const group = await screen.findByRole("group", { name: "Deposit group g:2031-04-08" });
    const link = within(group).getByLabelText("Ledger deposit for g:2031-04-08");
    const option = await waitFor(() => {
      const o = within(link)
        .getAllByRole("option")
        .find((x) => x.textContent?.includes("#"));
      if (o === undefined) throw new Error("no candidate option");
      return o;
    });
    expect(option.textContent).toContain(pretty);
    expect(option.textContent).not.toContain("2031-04-09");
  });
});
