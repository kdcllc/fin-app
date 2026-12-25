// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  createBusiness,
  createCustomer,
  archiveBusiness,
  createDraft,
  issueInvoice,
  recordManualPayment,
  setDepositAccounts,
  type Business,
  type Customer,
  type Repositories,
} from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";
import { ReceivablesPage } from "../src/modules/business/pages/ReceivablesPage";
import { DashboardPage } from "../src/pages/DashboardPage";

let t: TestDb;
let repos: Repositories;
let biz: Business;
let alpha: Customer;
let beta: Customer;
const onOpenPage = vi.fn();

function isoDaysAgo(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() - days);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

async function issued(customerId: number, cents: number, issueDaysAgo: number) {
  const d = await createDraft(repos, {
    business_id: biz.id,
    customer_id: customerId,
    lines: [
      { kind: "item", description: "Service", quantity_milli: 1000, unit_price_cents: cents },
    ],
  });
  return issueInvoice(repos, d.id, { issueDate: isoDaysAgo(issueDaysAgo) });
}

beforeEach(async () => {
  t = openTestDb();
  repos = t.repos;
  onOpenPage.mockReset();
  biz = await createBusiness(repos, { name: "Acme Studio", payment_terms_days: 30 });
  alpha = await createCustomer(repos, { business_id: biz.id, name: "Alpha Co" });
  beta = await createCustomer(repos, { business_id: biz.id, name: "Beta LLC" });
});

afterEach(() => {
  cleanup();
  t.close();
});

async function cellsOf(tableName: string, rowText: string): Promise<string[]> {
  const table = await screen.findByRole("table", { name: tableName });
  await within(table).findAllByText(rowText);
  const cell = within(table).getAllByText(rowText).at(-1) as HTMLElement;
  const row = cell.closest("tr") as HTMLElement;
  return within(row)
    .getAllByRole("cell")
    .map((c) => c.textContent ?? "");
}

describe("ReceivablesPage", () => {
  it("renders tiles, aging buckets, overdue ordering and customer balances in cents", async () => {
    const current = await issued(alpha.id, 10000, 5); // due in 25 days -> current
    const b1 = await issued(alpha.id, 20000, 45); // 15 days overdue -> 1-30
    const b2 = await issued(beta.id, 30000, 100); // 70 days overdue -> 61-90
    const b3 = await issued(beta.id, 5050, 200); // 170 days overdue -> 90+
    await recordManualPayment(repos, b1.id, { amount_cents: 5000, paid_date: isoDaysAgo(1) });

    render(<ReceivablesPage repos={repos} onOpenPage={onOpenPage} />);

    const tiles = await screen.findByLabelText("Receivables summary");
    expect(within(tiles).getByText("Open invoices").parentElement?.textContent).toContain("4");
    expect(within(tiles).getByText("Overdue invoices").parentElement?.textContent).toContain(
      "$500.50",
    );

    // total open: 100 + 150 + 300 + 50.50 = 600.50
    expect(within(tiles).getByText("Open invoices").parentElement?.textContent).toContain(
      "$600.50",
    );

    const alphaRow = await cellsOf("Aging", "Alpha Co");
    expect(alphaRow[1]).toContain("100.00"); // current
    expect(alphaRow[2]).toContain("150.00"); // 1-30
    const total = await cellsOf("Aging", "Total");
    expect(total[4]).toContain("300.00"); // 61-90
    expect(total[5]).toContain("50.50"); // 90+
    expect(total[6]).toContain("600.50");

    const overdue = await screen.findByRole("table", { name: "Overdue invoices" });
    const numbers = within(overdue)
      .getAllByRole("button", { name: /^Open invoice/ })
      .map((b) => b.textContent);
    expect(numbers).toEqual([b3.number, b2.number, b1.number]);
    expect(within(overdue).queryByText(current.number as string)).toBeNull();

    const bal = await cellsOf("Customer balances", "Alpha Co");
    expect(bal[1]).toContain("300.00"); // invoiced
    expect(bal[3]).toContain("50.00"); // paid
    expect(bal[4]).toContain("250.00"); // open
    expect(bal[5]).toContain("150.00"); // overdue

    await userEvent.click(
      within(overdue).getByRole("button", { name: `Open invoice ${b2.number}` }),
    );
    expect(onOpenPage).toHaveBeenCalledWith("invoices", { invoiceId: b2.id });
  });
});

describe("ReceivablesPage empty aging", () => {
  it("empty aging: shows the No open invoices state when nothing is outstanding", async () => {
    render(<ReceivablesPage repos={repos} onOpenPage={onOpenPage} />);
    const aging = await screen.findByRole("table", { name: "Aging" });
    expect(await screen.findByText("No open invoices")).toBeTruthy();
    expect(within(aging).queryByRole("cell", { name: "Total" })).toBeNull();
  });
});

describe("Dashboard accounts receivable card", () => {
  it("shows overdue and open amounts with a link to Receivables", async () => {
    await issued(alpha.id, 20000, 45);
    render(<DashboardPage repos={repos} onOpenPage={onOpenPage} />);
    const card = (await screen.findByText("Accounts receivable")).closest("section") as HTMLElement;
    expect(within(card).getAllByText("$200.00")).toHaveLength(2); // overdue + open
    expect(within(card).getByText("1 overdue invoice")).toBeTruthy();
    await userEvent.click(within(card).getByRole("button", { name: "Open Receivables" }));
    expect(onOpenPage).toHaveBeenCalledWith("receivables");
  });

  it("hides the link when onOpenPage is absent", async () => {
    await issued(alpha.id, 20000, 45);
    render(<DashboardPage repos={repos} />);
    await screen.findByText("Accounts receivable");
    expect(screen.queryByRole("button", { name: "Open Receivables" })).toBeNull();
  });

  it("appears for unmatched deposits alone", async () => {
    const root = await t.db.select<{ id: number }>(
      "SELECT id FROM accounts WHERE system_role = 'root_asset'",
    );
    const inc = await t.db.select<{ id: number }>(
      "SELECT id FROM accounts WHERE system_role = 'root_income'",
    );
    const acct = (
      await t.db.execute("INSERT INTO accounts (name, type, parent_id) VALUES ('Chk','ASSET',?)", [
        root[0].id,
      ])
    ).lastInsertId;
    const txn = (await t.db.execute("INSERT INTO transactions (date) VALUES ('2026-01-02')"))
      .lastInsertId;
    await t.db.execute(
      "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (?, ?, 500), (?, ?, -500)",
      [txn, acct, txn, inc[0].id],
    );
    await setDepositAccounts(repos, biz.id, [acct]);
    render(<DashboardPage repos={repos} onOpenPage={onOpenPage} />);
    await screen.findByText("Accounts receivable");
  });

  it("is absent with no open invoices or deposits", async () => {
    render(<DashboardPage repos={repos} onOpenPage={onOpenPage} />);
    await screen.findByRole("heading", { name: /^Recurring bills in / });
    await waitFor(() => expect(screen.queryByText("Accounts receivable")).toBeNull());
  });

  it("is absent with partial repository stubs and shows no error", async () => {
    await issued(alpha.id, 20000, 45);
    const partial = { ...repos, businesses: undefined } as unknown as Repositories;
    render(<DashboardPage repos={partial} onOpenPage={onOpenPage} />);
    await screen.findByRole("heading", { name: /^Recurring bills in / });
    expect(screen.queryByText("Accounts receivable")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("is absent when the summary query fails", async () => {
    await issued(alpha.id, 20000, 45);
    const failing = {
      ...repos,
      invoicePayments: {
        ...repos.invoicePayments,
        listDeposits: () => Promise.reject(new Error("boom")),
      },
    } as unknown as Repositories;
    render(<DashboardPage repos={failing} onOpenPage={onOpenPage} />);
    await screen.findByRole("heading", { name: /^Recurring bills in / });
    expect(screen.queryByText("Accounts receivable")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

/** Waits until the (spied) business list query has been issued and has settled. */
async function listSettled(spy: { mock: { results: Array<{ value: unknown }> } }) {
  await waitFor(() => expect(spy.mock.results.length).toBeGreaterThan(0));
  await Promise.allSettled(spy.mock.results.map((r) => r.value));
  await act(async () => {});
}

describe("Receivables without an active business", () => {
  it("hides the dashboard card when the only business is archived", async () => {
    await issued(alpha.id, 20000, 45);
    await archiveBusiness(repos, biz.id, true);
    const spy = vi.spyOn(repos.businesses, "listBusinesses");
    render(<DashboardPage repos={repos} onOpenPage={onOpenPage} />);
    await screen.findByRole("heading", { name: /^Recurring bills in / });
    await listSettled(spy);
    expect(spy).toHaveBeenCalledWith(false);
    expect(screen.queryByText("Accounts receivable")).toBeNull();
  });

  it("sums only active businesses on the dashboard card", async () => {
    await issued(alpha.id, 20000, 45);
    const old = await createBusiness(repos, { name: "Old Co", payment_terms_days: 30 });
    const oldCust = await createCustomer(repos, { business_id: old.id, name: "Gamma" });
    const d = await createDraft(repos, {
      business_id: old.id,
      customer_id: oldCust.id,
      lines: [
        { kind: "item", description: "Service", quantity_milli: 1000, unit_price_cents: 70000 },
      ],
    });
    await issueInvoice(repos, d.id, { issueDate: isoDaysAgo(45) });
    await archiveBusiness(repos, old.id, true);
    render(<DashboardPage repos={repos} onOpenPage={onOpenPage} />);
    const card = (await screen.findByText("Accounts receivable")).closest("section") as HTMLElement;
    expect(within(card).getAllByText("$200.00")).toHaveLength(2);
    expect(within(card).queryByText("$900.00")).toBeNull();
    expect(within(card).getByText("1 open invoice")).toBeTruthy();
  });

  it("shows the empty state on the page and opens Business settings", async () => {
    await issued(alpha.id, 20000, 45);
    await archiveBusiness(repos, biz.id, true);
    render(<ReceivablesPage repos={repos} onOpenPage={onOpenPage} />);
    expect(await screen.findByText("No active business")).toBeTruthy();
    expect(
      screen.getByText(
        "Receivables shows invoices for active businesses. Add a business, or unarchive one, in Business settings.",
      ),
    ).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Open Business settings" }));
    expect(onOpenPage).toHaveBeenCalledWith("business-settings");
  });

  it("never shows the empty state with an active business", async () => {
    render(<ReceivablesPage repos={repos} onOpenPage={onOpenPage} />);
    await screen.findByRole("table", { name: "Aging" });
    expect(screen.queryByText("No active business")).toBeNull();
  });

  it("shows the error alert and no empty state when the business list fails", async () => {
    vi.spyOn(repos.businesses, "listBusinesses").mockRejectedValue(new Error("boom"));
    render(<ReceivablesPage repos={repos} onOpenPage={onOpenPage} />);
    expect((await screen.findByRole("alert")).textContent).toContain("boom");
    expect(screen.queryByText("No active business")).toBeNull();
  });

  it("shows nothing while the business list is loading", async () => {
    await archiveBusiness(repos, biz.id, true);
    let release: (v: Business[]) => void = () => {};
    vi.spyOn(repos.businesses, "listBusinesses").mockReturnValue(
      new Promise<Business[]>((resolve) => {
        release = resolve;
      }),
    );
    render(<ReceivablesPage repos={repos} onOpenPage={onOpenPage} />);
    await act(async () => {});
    expect(screen.queryByText("No active business")).toBeNull();
    await act(async () => release([]));
    expect(await screen.findByText("No active business")).toBeTruthy();
  });
});
