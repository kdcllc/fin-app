// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  createBusiness,
  createCustomer,
  createDraft,
  getInvoiceDetail,
  issueInvoice,
  listDepositCandidates,
  recordManualPayment,
  setDepositAccounts,
  type Business,
  type Customer,
  type Repositories,
} from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";
import { DepositMatchingPage } from "../src/pages/business/DepositMatchingPage";

let t: TestDb;
let repos: Repositories;
let biz: Business;
let cust: Customer;
let checking: number;
let income: number;
const onOpenPage = vi.fn();

async function account(name: string, type: string, role: string): Promise<number> {
  const root = await t.db.select<{ id: number }>("SELECT id FROM accounts WHERE system_role = ?", [
    role,
  ]);
  const r = await t.db.execute("INSERT INTO accounts (name, type, parent_id) VALUES (?, ?, ?)", [
    name,
    type,
    root[0].id,
  ]);
  return r.lastInsertId;
}

async function deposit(date: string, cents: number, payee?: string): Promise<number> {
  let payeeId: number | null = null;
  if (payee) {
    payeeId = (await t.db.execute("INSERT INTO payees (name) VALUES (?)", [payee])).lastInsertId;
  }
  const txn = await t.db.execute("INSERT INTO transactions (date, payee_id) VALUES (?, ?)", [
    date,
    payeeId,
  ]);
  await t.db.execute(
    "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (?, ?, ?), (?, ?, ?)",
    [txn.lastInsertId, checking, cents, txn.lastInsertId, income, -cents],
  );
  return txn.lastInsertId;
}

async function issued(cents: number, issueDate: string, customerId = cust.id) {
  const d = await createDraft(repos, {
    business_id: biz.id,
    customer_id: customerId,
    lines: [
      { kind: "item", description: "Service", quantity_milli: 1000, unit_price_cents: cents },
    ],
  });
  return issueInvoice(repos, d.id, { issueDate });
}

async function paidOf(invoiceId: number): Promise<number> {
  return (await getInvoiceDetail(repos, invoiceId)).paid_cents;
}

async function tableRow(name: string, text: string): Promise<HTMLElement> {
  const table = await screen.findByRole("table", { name });
  const cell = await within(table).findByText(text, { exact: false });
  return cell.closest("tr") as HTMLElement;
}

function renderPage() {
  return render(<DepositMatchingPage repos={repos} onOpenPage={onOpenPage} />);
}

beforeEach(async () => {
  t = openTestDb();
  repos = t.repos;
  onOpenPage.mockReset();
  biz = await createBusiness(repos, { name: "Acme Studio", payment_terms_days: 30 });
  cust = await createCustomer(repos, {
    business_id: biz.id,
    name: "Alpha Co",
    payer_match: "ALPHA",
  });
  checking = await account("Business Checking", "ASSET", "root_asset");
  income = await account("Sales", "INCOME", "root_income");
  await setDepositAccounts(repos, biz.id, [checking]);
});

afterEach(() => {
  cleanup();
  t.close();
});

describe("DepositMatchingPage suggestions", () => {
  it("shows a suggestion and confirm records the payment", async () => {
    const inv = await issued(40000, "2026-01-05");
    await deposit("2026-01-20", 40000, "ALPHA CO PAYMENT");
    renderPage();
    const row = await tableRow("Suggested matches", inv.number as string);
    expect(within(row).getByText("2026-01-20")).toBeTruthy();
    expect(within(row).getByText("Exact amount")).toBeTruthy();
    expect(within(row).getByText("high")).toBeTruthy();
    await userEvent.click(within(row).getByRole("button", { name: "Confirm" }));
    await waitFor(async () => expect(await paidOf(inv.id)).toBe(40000));
    await screen.findByText("Match confirmed.");
    await screen.findByText("No suggested matches");
  });

  it("dismiss hides the suggestion without persisting anything", async () => {
    const inv = await issued(40000, "2026-01-05");
    await deposit("2026-01-20", 40000, "ALPHA CO");
    renderPage();
    const row = await tableRow("Suggested matches", inv.number as string);
    await userEvent.click(within(row).getByRole("button", { name: "Dismiss" }));
    await screen.findByText("No suggested matches");
    expect(await paidOf(inv.id)).toBe(0);
  });

  it("confirm all high-confidence skips medium suggestions", async () => {
    const high = await issued(40000, "2026-01-05");
    const other = await createCustomer(repos, { business_id: biz.id, name: "Beta LLC" });
    const medium = await issued(12345, "2026-01-06", other.id);
    await deposit("2026-01-20", 40000, "ALPHA CO");
    await deposit("2026-01-21", 12345, "unknown payer");
    renderPage();
    await tableRow("Suggested matches", medium.number as string);
    await userEvent.click(screen.getByRole("button", { name: "Confirm all high-confidence" }));
    await screen.findByText("Confirmed 1 high-confidence match.");
    expect(await paidOf(high.id)).toBe(40000);
    expect(await paidOf(medium.id)).toBe(0);
    await tableRow("Suggested matches", medium.number as string);
  });

  it("shows a core error inline when a confirm fails", async () => {
    const inv = await issued(40000, "2026-01-05");
    await deposit("2026-01-20", 40000, "ALPHA CO");
    renderPage();
    const row = await tableRow("Suggested matches", inv.number as string);
    await recordManualPayment(repos, inv.id, { amount_cents: 40000, paid_date: "2026-01-21" });
    await userEvent.click(within(row).getByRole("button", { name: "Confirm" }));
    await screen.findByText(/exceeds the balance/);
  });
});

describe("DepositMatchingPage manual link", () => {
  it("validates allocations live and links a valid partial allocation", async () => {
    const inv = await issued(40000, "2026-01-05");
    await deposit("2026-01-20", 25000, "mystery");
    renderPage();
    const row = await tableRow("Unmatched deposits", "mystery");
    await userEvent.click(within(row).getByRole("button", { name: "Link to invoices" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("checkbox"));
    const amount = within(dialog).getByLabelText(`Allocation for ${inv.number}`);
    const save = within(dialog).getByRole("button", { name: "Link deposit" });
    // prefilled to min(balance, remaining) -> 250.00, valid
    expect((amount as HTMLInputElement).value).toBe("250.00");
    expect((save as HTMLButtonElement).disabled).toBe(false);

    await userEvent.clear(amount);
    await userEvent.type(amount, "300.00");
    await within(dialog).findByText("The allocation total exceeds the deposit remaining.");
    expect((save as HTMLButtonElement).disabled).toBe(true);

    await userEvent.clear(amount);
    await userEvent.type(amount, "500.00");
    await within(dialog).findByText("Exceeds the invoice balance.");
    expect((save as HTMLButtonElement).disabled).toBe(true);

    await userEvent.clear(amount);
    await userEvent.type(amount, "abc");
    await within(dialog).findByText("Enter a dollar amount greater than zero.");

    await userEvent.clear(amount);
    await userEvent.type(amount, "100.50");
    expect((save as HTMLButtonElement).disabled).toBe(false);
    await userEvent.click(save);
    await waitFor(async () => expect(await paidOf(inv.id)).toBe(10050));
    const [dep] = await listDepositCandidates(repos, biz.id);
    expect(dep.remaining_cents).toBe(25000 - 10050);
  });
});

describe("DepositMatchingPage ignore", () => {
  it("ignores with a reason, hides it, and unignores via the toggle", async () => {
    await deposit("2026-01-20", 9900, "Loan proceeds");
    renderPage();
    const row = await tableRow("Unmatched deposits", "Loan proceeds");
    await userEvent.click(within(row).getByRole("button", { name: "Not an invoice payment" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(within(dialog).getByLabelText("Reason (optional)"), "not income");
    await userEvent.click(within(dialog).getByRole("button", { name: "Ignore deposit" }));
    await screen.findByText("No unmatched deposits");
    const reasons = await t.db.select<{ reason: string }>(
      "SELECT reason FROM invoice_deposit_ignores",
    );
    expect(reasons[0].reason).toBe("not income");

    await userEvent.click(screen.getByRole("checkbox", { name: "Show ignored" }));
    const ignored = await tableRow("Unmatched deposits", "Loan proceeds");
    await userEvent.click(within(ignored).getByRole("button", { name: "Unignore" }));
    await waitFor(async () => {
      const left = await t.db.select("SELECT 1 FROM invoice_deposit_ignores");
      expect(left).toHaveLength(0);
    });
  });
});

describe("DepositMatchingPage unlinked payments", () => {
  it("links a payment to a deposit with sufficient remaining only", async () => {
    const inv = await issued(40000, "2026-01-05");
    await recordManualPayment(repos, inv.id, { amount_cents: 40000, paid_date: "2026-01-21" });
    await deposit("2026-01-22", 1000, "tiny");
    const big = await deposit("2026-01-23", 40000, "big deposit");
    renderPage();
    const row = await tableRow("Payments not linked to a deposit", "Alpha Co");
    await userEvent.click(within(row).getByRole("button", { name: "Link deposit" }));
    const dialog = await screen.findByRole("dialog");
    const select = within(dialog).getByLabelText("Deposit") as HTMLSelectElement;
    expect(within(select).queryByText(/tiny/)).toBeNull();
    await userEvent.selectOptions(select, String(big));
    await userEvent.click(within(dialog).getByRole("button", { name: "Link payment" }));
    await screen.findByText("Payment linked to the deposit.");
    const rows = await t.db.select<{ transaction_id: number | null }>(
      "SELECT transaction_id FROM invoice_payments",
    );
    expect(rows[0].transaction_id).toBe(big);
  });
});

describe("DepositMatchingPage setup hint", () => {
  it("explains missing deposit accounts and links to settings", async () => {
    await setDepositAccounts(repos, biz.id, []);
    renderPage();
    await screen.findByText(/Choose which accounts receive/);
    await userEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    expect(onOpenPage).toHaveBeenCalledWith("settings");
  });
});
