// @vitest-environment jsdom
/**
 * Combined deposits, end to end through the real pages on a temp DB: a deposit that pays three
 * invoices of two customers applied from the register, a deposit linked from an invoice, and a
 * processing-fee shortfall suggestion confirmed on Deposits & Matching (real matcher, no mocks).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  createBusiness,
  createCustomer,
  createDraft,
  getInvoiceDetail,
  issueInvoice,
  listInvoices,
  setDepositAccounts,
  type Business,
  type Customer,
  type Repositories,
} from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";
import { RegisterPage } from "../src/pages/RegisterPage";
import { InvoiceDetail } from "../src/modules/business/pages/InvoiceDetail";
import { DepositMatchingPage } from "../src/modules/business/pages/DepositMatchingPage";

vi.mock("../src/modules/business/invoice-files", () => ({
  archiveInvoiceDocuments: vi.fn(),
  attachInvoiceFile: vi.fn(),
  deleteInvoiceFiles: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({
  revealItemInDir: vi.fn(async () => {}),
  openUrl: vi.fn(async () => {}),
}));

let t: TestDb;
let repos: Repositories;
let biz: Business;
let alpha: Customer;
let beta: Customer;
let checking: number;
let income: number;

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

/** A bank deposit into Business Checking (from Sales), inserted as a ledger transaction. */
async function deposit(date: string, cents: number, payee: string): Promise<number> {
  const payeeId = (await t.db.execute("INSERT INTO payees (name) VALUES (?)", [payee]))
    .lastInsertId;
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

async function issued(cents: number, issueDate: string, customer: Customer) {
  const d = await createDraft(repos, {
    business_id: biz.id,
    customer_id: customer.id,
    lines: [
      { kind: "item", description: "Service", quantity_milli: 1000, unit_price_cents: cents },
    ],
  });
  return issueInvoice(repos, d.id, { issueDate });
}

async function balanceOf(invoiceId: number): Promise<number> {
  return (await getInvoiceDetail(repos, invoiceId))?.balance_cents ?? -1;
}

/**
 * A register opens on the current month. These tests use older dates, so this clicks "Show all
 * dates" as soon as that button is enabled, once per open register (`count` of them).
 */
let showAllEpoch = 0;
afterEach(() => {
  showAllEpoch += 1; // a waiter left over from one test must not click in the next
});

function showAllDatesSoon(count = 1) {
  const epoch = showAllEpoch;
  void waitFor(
    () => {
      if (epoch !== showAllEpoch) return;
      const enabled = screen
        .getAllByRole("button", { name: "Show all dates", hidden: true })
        .filter((b) => !(b as HTMLButtonElement).disabled);
      if (enabled.length < count) throw new Error("Show all dates is not ready");
      enabled.forEach((b) => fireEvent.click(b));
    },
    { timeout: 4000 },
  ).catch(() => {});
}

beforeEach(async () => {
  t = openTestDb();
  repos = t.repos;
  biz = await createBusiness(repos, { name: "Acme Studio", payment_terms_days: 30 });
  alpha = await createCustomer(repos, { business_id: biz.id, name: "Alpha Co" });
  beta = await createCustomer(repos, { business_id: biz.id, name: "Beta LLC" });
  checking = await account("Business Checking", "ASSET", "root_asset");
  income = await account("Sales", "INCOME", "root_income");
  await setDepositAccounts(repos, biz.id, [checking]);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  t.close();
});

describe("combined deposits from every entry point", () => {
  it("register: applies one deposit to three invoices of two customers", async () => {
    const user = userEvent.setup();
    const a1 = await issued(10000, "2026-01-05", alpha);
    const b1 = await issued(20000, "2026-01-06", beta);
    const a2 = await issued(30000, "2026-01-07", alpha);
    const later = await issued(5000, "2026-01-15", beta); // newest: Fill oldest first skips it
    const dep = await deposit("2026-01-20", 60000, "LOCKBOX BATCH");

    render(<RegisterPage repos={repos} initialAccountId={checking} />);
    showAllDatesSoon();
    await screen.findByTestId(`balance-${dep}`);
    const row = document.querySelector(`tr[data-transaction-id="${dep}"]`) as HTMLElement;
    await user.click(within(row).getByText("2026-01-20"));
    const apply = within(screen.getByRole("toolbar", { name: "Register actions" })).getByRole(
      "button",
      { name: "Apply to invoices" },
    ) as HTMLButtonElement;
    await waitFor(() => expect(apply.disabled).toBe(false));
    await user.click(apply);

    const dialog = await screen.findByRole("dialog", { name: "Link deposit to invoices" });
    await within(dialog).findByRole("checkbox", { name: new RegExp(a1.number!) });
    const customer = within(dialog).getByLabelText("Customer") as HTMLSelectElement;
    await user.selectOptions(customer, String(beta.id));
    expect(within(dialog).queryByRole("checkbox", { name: /Alpha Co/ })).toBeNull();
    expect(within(dialog).getAllByRole("checkbox", { name: /Beta LLC/ })).toHaveLength(2);
    await user.selectOptions(customer, "");
    expect(customer.selectedOptions[0].textContent).toBe("All customers");
    expect(within(dialog).getAllByRole("checkbox", { name: /Alpha Co/ })).toHaveLength(2);

    await user.click(within(dialog).getByRole("button", { name: "Fill oldest first" }));
    const box = (n: string | null) =>
      within(dialog).getByRole("checkbox", { name: new RegExp(n!) }) as HTMLInputElement;
    expect([a1, b1, a2].map((inv) => box(inv.number).checked)).toEqual([true, true, true]);
    expect(box(later.number).checked).toBe(false);
    expect(
      (within(dialog).getByLabelText(`Allocation for ${a2.number}`) as HTMLInputElement).value,
    ).toBe("300.00");
    await user.click(within(dialog).getByRole("button", { name: "Link deposit" }));

    expect(await screen.findByText("Deposit applied to 3 invoice(s).")).toBeTruthy();
    for (const inv of [a1, b1, a2]) expect(await balanceOf(inv.id)).toBe(0);
    expect(await balanceOf(later.id)).toBe(5000);
  });

  it("invoice: links a deposit to this invoice and a second one", async () => {
    const user = userEvent.setup();
    const first = await issued(10000, "2026-01-05", alpha);
    const second = await issued(20000, "2026-01-06", beta);
    const dep = await deposit("2026-01-20", 30000, "COMBINED PAYMENT");

    render(
      <InvoiceDetail repos={repos} invoiceId={first.id} onBack={vi.fn()} onEditDraft={vi.fn()} />,
    );
    await screen.findByRole("region", { name: "Invoice detail" });
    const actions = await screen.findByRole("group", { name: "Invoice actions" });
    await user.click(within(actions).getByRole("button", { name: "Link a deposit" }));

    const dialog = await screen.findByRole("dialog", { name: "Link deposit to invoices" });
    await user.selectOptions(await within(dialog).findByLabelText("Deposit"), String(dep));
    const firstBox = within(dialog).getByRole("checkbox", {
      name: new RegExp(first.number!),
    }) as HTMLInputElement;
    const secondBox = within(dialog).getByRole("checkbox", {
      name: new RegExp(second.number!),
    }) as HTMLInputElement;
    expect(firstBox.checked).toBe(true);
    expect(secondBox.checked).toBe(false);
    await user.click(secondBox);
    expect(secondBox.checked).toBe(true);
    await user.click(within(dialog).getByRole("button", { name: "Link deposit" }));

    expect(await screen.findByText("Deposit linked.")).toBeTruthy();
    const payments = await screen.findByRole("list", { name: "Payments" });
    expect(within(payments).getByText(/Deposit Tuesday, January 20, 2026/)).toBeTruthy();
    expect(await balanceOf(first.id)).toBe(0);
    expect(await balanceOf(second.id)).toBe(0);
  });

  it("suggestions: confirms a 2% fee shortfall on two invoices with one write-off", async () => {
    const user = userEvent.setup();
    const big = await issued(30000, "2026-01-05", alpha);
    const small = await issued(20000, "2026-01-06", alpha);
    await deposit("2026-01-20", 49000, "ALPHA NET OF FEES"); // 2% short of 500.00

    render(<DepositMatchingPage repos={repos} onOpenPage={vi.fn()} />);
    const table = await screen.findByRole("table", { name: "Suggested matches" });
    const row = (await within(table).findByText("ALPHA NET OF FEES", { exact: false })).closest(
      "tr",
    ) as HTMLElement;
    const ruleIndex = within(table)
      .getAllByRole("columnheader")
      .findIndex((h) => h.textContent === "Rule");
    expect(ruleIndex).toBeGreaterThanOrEqual(0);
    const rule = row.querySelectorAll("td")[ruleIndex].textContent ?? "";
    expect(rule.startsWith("Short by")).toBe(true);
    expect(rule).toBe(`Short by $10.00: processing fee written off on ${big.number}`);

    await user.click(within(row).getByRole("button", { name: "Confirm" }));
    await screen.findByText("Match confirmed.");
    expect(await balanceOf(big.id)).toBe(0);
    expect(await balanceOf(small.id)).toBe(0);
    const notes = (await listInvoices(repos, { business_id: biz.id })).filter(
      (i) => i.kind === "credit_note",
    );
    expect(notes).toHaveLength(1);
    expect(notes[0].credit_reason).toBe("write_off");
    expect(notes[0].credits_invoice_id).toBe(big.id);
  });
});
