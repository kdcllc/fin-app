// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as core from "../src/core";
import {
  createBusiness,
  createCustomer,
  createDraft,
  getInvoiceDetail,
  issueInvoice,
  listDepositCandidates,
  listInvoices,
  recordManualPayment,
  setDepositAccounts,
  type Business,
  type Customer,
  type MatchSuggestion,
  type Repositories,
} from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";
import { DepositMatchingPage } from "../src/modules/business/pages/DepositMatchingPage";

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
  vi.restoreAllMocks();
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

  it("shows the success notice only after the reloaded data commits", async () => {
    const inv = await issued(40000, "2026-01-05");
    await deposit("2026-01-20", 40000, "ALPHA CO PAYMENT");
    const real = core.listDepositCandidates;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const spy = vi.spyOn(core, "listDepositCandidates").mockImplementation(async (...args) => {
      calls += 1;
      if (calls > 1) await gate; // hold the post-confirm reload
      return real(...args);
    });
    try {
      renderPage();
      const row = await tableRow("Suggested matches", inv.number as string);
      await userEvent.click(within(row).getByRole("button", { name: "Confirm" }));
      await waitFor(() => expect(calls).toBe(2));
      await waitFor(async () => expect(await paidOf(inv.id)).toBe(40000));
      // reload still in flight: stale data on screen, no notice yet
      expect(screen.queryByText("Match confirmed.")).toBeNull();
      expect(within(row).getByRole("button", { name: "Confirm" })).toBeTruthy();
      release();
      await screen.findByText("No suggested matches");
      expect(screen.getByText("Match confirmed.")).toBeTruthy();
    } finally {
      spy.mockRestore();
    }
  });

  it("a failed reload then a later successful load shows no stale notice", async () => {
    const inv = await issued(40000, "2026-01-05");
    await deposit("2026-01-20", 40000, "ALPHA CO PAYMENT");
    const real = core.listDepositCandidates;
    let calls = 0;
    const spy = vi.spyOn(core, "listDepositCandidates").mockImplementation(async (...args) => {
      calls += 1;
      if (calls === 2) throw new Error("reload exploded");
      return real(...args);
    });
    try {
      const view = renderPage();
      const row = await tableRow("Suggested matches", inv.number as string);
      await userEvent.click(within(row).getByRole("button", { name: "Confirm" }));
      expect(await screen.findByText(/reload exploded/)).toBeTruthy();
      expect(screen.queryByText("Match confirmed.")).toBeNull();
      // a later successful load (new repos identity re-runs the effect)
      view.rerender(<DepositMatchingPage repos={{ ...repos }} onOpenPage={onOpenPage} />);
      await waitFor(() => expect(calls).toBe(3));
      await screen.findByText("No suggested matches");
      expect(screen.queryByText(/reload exploded/)).toBeNull();
      expect(screen.queryByText("Match confirmed.")).toBeNull();
    } finally {
      spy.mockRestore();
    }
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

describe("DepositMatchingPage combined-deposit rules", () => {
  it("explains cross-customer and fee-shortfall suggestions in the Rule column", async () => {
    const beta = await createCustomer(repos, { business_id: biz.id, name: "Beta LLC" });
    const a1 = await issued(10000, "2026-01-05");
    const b1 = await issued(20000, "2026-01-06", beta.id);
    const a2 = await issued(30000, "2026-01-07");
    const a3 = await issued(40000, "2026-01-08");
    const b2 = await issued(50000, "2026-01-09", beta.id);
    const d1 = await deposit("2026-01-20", 30000, "cross exact");
    const d2 = await deposit("2026-01-21", 69000, "fee same");
    const d3 = await deposit("2026-01-22", 49500, "fee cross");
    const crafted: MatchSuggestion[] = [
      {
        transaction_id: d1,
        allocations: [
          { invoice_id: a1.id, amount_cents: 10000 },
          { invoice_id: b1.id, amount_cents: 20000 },
        ],
        rule: "combination",
        confidence: "low",
        cross_customer: true,
      },
      {
        transaction_id: d2,
        allocations: [
          { invoice_id: a2.id, amount_cents: 30000 },
          { invoice_id: a3.id, amount_cents: 39000 },
        ],
        rule: "fee_shortfall",
        confidence: "low",
        fee_write_off: { invoice_id: a3.id, amount_cents: 1000 },
      },
      {
        transaction_id: d3,
        allocations: [{ invoice_id: b2.id, amount_cents: 49500 }],
        rule: "fee_shortfall",
        confidence: "low",
        cross_customer: true,
        fee_write_off: { invoice_id: b2.id, amount_cents: 500 },
      },
    ];
    vi.spyOn(core, "suggestDepositMatches").mockResolvedValueOnce(crafted);
    renderPage();
    const cross = await tableRow("Suggested matches", "cross exact");
    expect(within(cross).getByText("Combination (several customers)")).toBeTruthy();
    expect(within(cross).getByText("low")).toBeTruthy();
    const feeSame = await tableRow("Suggested matches", "fee same");
    expect(feeSame.textContent).toContain(
      `Short by $10.00: processing fee written off on ${a3.number}`,
    );
    expect(feeSame.textContent).not.toContain("several customers");
    const feeCross = await tableRow("Suggested matches", "fee cross");
    expect(feeCross.textContent).toContain(
      `Short by $5.00: processing fee written off on ${b2.number} (several customers)`,
    );
    // none of them is high, so the bulk confirm stays off
    const bulk = screen.getByRole("button", { name: "Confirm all high-confidence" });
    expect((bulk as HTMLButtonElement).disabled).toBe(true);
  });

  it("confirming a fee suggestion closes both invoices with a write-off", async () => {
    const beta = await createCustomer(repos, { business_id: biz.id, name: "Beta LLC" });
    const paidInFull = await issued(30000, "2026-01-05");
    const shortPaid = await issued(20000, "2026-01-06", beta.id);
    const dep = await deposit("2026-01-20", 49000, "two customers");
    vi.spyOn(core, "suggestDepositMatches").mockResolvedValueOnce([
      {
        transaction_id: dep,
        allocations: [
          { invoice_id: paidInFull.id, amount_cents: 30000 },
          { invoice_id: shortPaid.id, amount_cents: 19000 },
        ],
        rule: "fee_shortfall",
        confidence: "low",
        cross_customer: true,
        fee_write_off: { invoice_id: shortPaid.id, amount_cents: 1000 },
      },
    ]);
    renderPage();
    const row = await tableRow("Suggested matches", "two customers");
    expect(row.textContent).toContain("Short by $10.00");
    await userEvent.click(within(row).getByRole("button", { name: "Confirm" }));
    await screen.findByText("Match confirmed.");
    await screen.findByText("No suggested matches");
    expect((await getInvoiceDetail(repos, paidInFull.id))?.balance_cents).toBe(0);
    expect((await getInvoiceDetail(repos, shortPaid.id))?.balance_cents).toBe(0);
    const all = await listInvoices(repos, { business_id: biz.id });
    const notes = all.filter((i) => i.kind === "credit_note");
    expect(notes).toHaveLength(1);
    expect(notes[0].credits_invoice_id).toBe(shortPaid.id);
    expect(notes[0].credit_reason).toBe("write_off");
  });
});

describe("DepositMatchingPage date filter", () => {
  async function seedFour() {
    await deposit("2026-01-31", 1001, "jan-end");
    await deposit("2026-02-01", 1002, "feb-start");
    await deposit("2026-02-28", 1003, "feb-end");
    await deposit("2026-03-01", 1004, "mar-start");
  }
  const names = ["jan-end", "feb-start", "feb-end", "mar-start"];

  it("filters unmatched deposits inclusively, errors on From > To, and restores on clear", async () => {
    await seedFour();
    renderPage();
    const table = await screen.findByRole("table", { name: "Unmatched deposits" });
    await within(table).findByText("mar-start", { exact: false });
    const from = screen.getByLabelText("From date");
    const to = screen.getByLabelText("To date");

    await userEvent.type(from, "2026-02-01");
    await userEvent.type(to, "2026-02-28");
    await waitFor(() => {
      expect(within(table).queryByText("jan-end", { exact: false })).toBeNull();
      expect(within(table).queryByText("mar-start", { exact: false })).toBeNull();
    });
    expect(within(table).getByText("feb-start", { exact: false })).toBeTruthy();
    expect(within(table).getByText("feb-end", { exact: false })).toBeTruthy();

    await userEvent.clear(to);
    await userEvent.type(to, "2026-01-15");
    await screen.findByText("From date must be on or before the To date.");
    for (const n of names) expect(within(table).getByText(n, { exact: false })).toBeTruthy();

    await userEvent.clear(from);
    await userEvent.clear(to);
    await waitFor(() => expect(screen.queryByText(/must be on or before/)).toBeNull());
    for (const n of names) expect(within(table).getByText(n, { exact: false })).toBeTruthy();
  });
});

describe("DepositMatchingPage link source", () => {
  async function sources(): Promise<string[]> {
    const rows = await t.db.select<{ source: string }>("SELECT source FROM invoice_payments");
    return rows.map((r) => r.source);
  }

  it("records source manual for a hand-made link", async () => {
    await issued(40000, "2026-01-05");
    await deposit("2026-01-20", 25000, "mystery");
    renderPage();
    const row = await tableRow("Unmatched deposits", "mystery");
    await userEvent.click(within(row).getByRole("button", { name: "Link to invoices" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("checkbox"));
    await userEvent.click(within(dialog).getByRole("button", { name: "Link deposit" }));
    await screen.findByText("Deposit linked to invoices.");
    expect(await sources()).toEqual(["manual"]);
  });

  it("records source match when confirming a suggestion", async () => {
    const inv = await issued(40000, "2026-01-05");
    await deposit("2026-01-20", 40000, "ALPHA CO PAYMENT");
    renderPage();
    const row = await tableRow("Suggested matches", inv.number as string);
    await userEvent.click(within(row).getByRole("button", { name: "Confirm" }));
    await screen.findByText("Match confirmed.");
    expect(await sources()).toEqual(["match"]);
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
  it("explains missing deposit accounts and links to Business settings, Tax & accounts tab", async () => {
    await setDepositAccounts(repos, biz.id, []);
    renderPage();
    await screen.findByText(/Choose which accounts receive/);
    expect(screen.queryByRole("button", { name: "Open Settings" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Open Business settings" }));
    expect(onOpenPage).toHaveBeenCalledWith("business-settings", {
      businessId: biz.id,
      businessTab: "tax",
    });
  });
});
