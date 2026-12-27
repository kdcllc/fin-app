// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as core from "../src/core";
import {
  confirmMatch,
  createBusiness,
  createCustomer,
  createDraft,
  getInvoiceDetail,
  ignoreDeposit,
  issueInvoice,
  postTransaction,
  setDepositAccounts,
  type Business,
  type Customer,
  type DepositContext,
  type LedgerAccount,
  type Repositories,
  type Transaction,
} from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";
import { RegisterPage } from "../src/pages/RegisterPage";
import { InvoiceDetail } from "../src/modules/business/pages/InvoiceDetail";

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

type User = ReturnType<typeof userEvent.setup>;

let t: TestDb;
let repos: Repositories;
let biz: Business;
let alpha: Customer;
let checking: LedgerAccount;
let sales: LedgerAccount;
let supplies: LedgerAccount;

const NO_DEPOSIT = "Select a deposit into a business deposit account";
const FULLY_APPLIED = "This deposit is fully applied to invoices";

async function sys(role: "root_asset" | "root_income" | "root_expense") {
  const account = await repos.ledger.getSystemAccount(role);
  if (account === null) throw new Error(`missing ${role}`);
  return account;
}

async function issued(cents: number, issueDate: string, business = biz, customer = alpha) {
  const d = await createDraft(repos, {
    business_id: business.id,
    customer_id: customer.id,
    lines: [
      { kind: "item", description: "Service", quantity_milli: 1000, unit_price_cents: cents },
    ],
  });
  return issueInvoice(repos, d.id, { issueDate });
}

/** A bank deposit into Business Checking, paid from Sales. */
function deposit(date: string, cents: number): Promise<Transaction> {
  return postTransaction(repos.ledger, {
    date,
    memo: "Customer payment",
    splits: [
      { account_id: checking.id, amount_cents: cents },
      { account_id: sales.id, amount_cents: -cents },
    ],
  });
}

async function paidOf(invoiceId: number): Promise<number> {
  return (await getInvoiceDetail(repos, invoiceId))?.paid_cents ?? -1;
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
  checking = await repos.ledger.insertAccount({
    name: "Business Checking",
    type: "ASSET",
    subtype: "bank",
    parent_id: (await sys("root_asset")).id,
  });
  sales = await repos.ledger.insertAccount({
    name: "Sales",
    type: "INCOME",
    parent_id: (await sys("root_income")).id,
  });
  supplies = await repos.ledger.insertAccount({
    name: "Supplies",
    type: "EXPENSE",
    parent_id: (await sys("root_expense")).id,
  });
  await setDepositAccounts(repos, biz.id, [checking.id]);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  t.close();
});

describe("register: Apply to invoices", () => {
  function renderRegister() {
    render(<RegisterPage repos={repos} initialAccountId={checking.id} />);
    showAllDatesSoon();
  }

  const applyButton = () =>
    within(screen.getByRole("toolbar", { name: "Register actions" })).getByRole("button", {
      name: "Apply to invoices",
    }) as HTMLButtonElement;

  async function selectRow(user: User, tx: Transaction) {
    await screen.findByTestId(`balance-${tx.id}`);
    const row = document.querySelector(`tr[data-transaction-id="${tx.id}"]`) as HTMLElement;
    await user.click(within(row).getByText(tx.date));
  }

  async function waitEnabled() {
    await waitFor(() => expect(applyButton().disabled).toBe(false));
  }

  it("sits after Reconcile and is disabled for a non-deposit row, with its title", async () => {
    const user = userEvent.setup();
    const spend = await postTransaction(repos.ledger, {
      date: "2026-01-03",
      splits: [
        { account_id: supplies.id, amount_cents: 1500 },
        { account_id: checking.id, amount_cents: -1500 },
      ],
    });
    const lookup = vi.spyOn(core, "findDepositContexts");
    renderRegister();
    await screen.findByTestId(`balance-${spend.id}`);
    const labels = within(screen.getByRole("toolbar", { name: "Register actions" }))
      .getAllByRole("button")
      .map((b) => b.textContent);
    expect(labels.indexOf("Apply to invoices")).toBe(labels.indexOf("Reconcile") + 1);
    expect(applyButton().disabled).toBe(true);
    expect(applyButton().title).toBe(NO_DEPOSIT);
    await selectRow(user, spend);
    await waitFor(() => expect(lookup).toHaveBeenCalledWith(repos, spend.id));
    expect(await lookup.mock.results[0].value).toEqual([]);
    expect(applyButton().disabled).toBe(true);
    expect(applyButton().title).toBe(NO_DEPOSIT);
  });

  it("links a business deposit across two invoices without touching the ledger, then refreshes", async () => {
    const user = userEvent.setup();
    const a1 = await issued(10000, "2026-01-05");
    const a2 = await issued(20000, "2026-01-06");
    const dep = await deposit("2026-01-20", 30000);
    const before = await repos.ledger.getTransaction(dep.id);
    const summarySpy = vi.spyOn(core, "getRegisterSummary");
    renderRegister();
    await selectRow(user, dep);
    await waitEnabled();
    expect(applyButton().title).toBe("Apply this deposit to business invoices");
    await user.click(applyButton());

    const dialog = await screen.findByRole("dialog", { name: "Link deposit to invoices" });
    await within(dialog).findByText(/2026-01-20 · Business Checking/);
    for (const inv of [a1, a2]) {
      await user.click(within(dialog).getByRole("checkbox", { name: new RegExp(inv.number!) }));
    }
    const summaryCalls = summarySpy.mock.calls.length;
    await user.click(within(dialog).getByRole("button", { name: "Link deposit" }));

    expect(await screen.findByText("Deposit applied to 2 invoice(s).")).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "Link deposit to invoices" })).toBeNull();
    expect(await paidOf(a1.id)).toBe(10000);
    expect(await paidOf(a2.id)).toBe(20000);
    expect(await repos.ledger.getTransaction(dep.id)).toEqual(before);
    // The register, summary and deposit lookup reload: the deposit now reads as fully applied.
    await waitFor(() => expect(summarySpy.mock.calls.length).toBeGreaterThan(summaryCalls));
    await waitFor(() => expect(applyButton().title).toBe(FULLY_APPLIED));
    expect(applyButton().disabled).toBe(true);
  });

  it("keeps the button disabled for a fully applied deposit, so the dialog never opens", async () => {
    const user = userEvent.setup();
    const a1 = await issued(10000, "2026-01-05");
    await issued(5000, "2026-01-07"); // another open invoice, so only the deposit is spent
    const dep = await deposit("2026-01-20", 10000);
    await confirmMatch(
      repos,
      {
        transaction_id: dep.id,
        allocations: [{ invoice_id: a1.id, amount_cents: 10000 }],
        rule: "exact",
        confidence: "high",
      },
      { source: "manual" },
    );
    renderRegister();
    await selectRow(user, dep);
    await waitFor(() => expect(applyButton().title).toBe(FULLY_APPLIED));
    expect(applyButton().disabled).toBe(true);
    await user.click(applyButton());
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("is enabled for an ignored deposit with money left (Q&A row 15)", async () => {
    const user = userEvent.setup();
    await issued(10000, "2026-01-05");
    const dep = await deposit("2026-01-20", 10000);
    await ignoreDeposit(repos, dep.id, "owner loan");
    renderRegister();
    await selectRow(user, dep);
    await waitEnabled();
    await user.click(applyButton());
    const dialog = await screen.findByRole("dialog", { name: "Link deposit to invoices" });
    expect(await within(dialog).findByText(/marked as not an invoice payment/)).toBeTruthy();
  });

  it("asks which business first when the account is a deposit account of two businesses", async () => {
    const user = userEvent.setup();
    const other = await createBusiness(repos, { name: "Zeta Works", payment_terms_days: 30 });
    const zed = await createCustomer(repos, { business_id: other.id, name: "Zed Ltd" });
    await setDepositAccounts(repos, other.id, [checking.id]);
    const mine = await issued(10000, "2026-01-05");
    const theirs = await issued(7000, "2026-01-06", other, zed);
    const dep = await deposit("2026-01-20", 7000);
    renderRegister();
    await selectRow(user, dep);
    await waitEnabled();
    await user.click(applyButton());

    const chooser = await screen.findByRole("dialog", {
      name: "Which business is this deposit for?",
    });
    const select = within(chooser).getByLabelText("Business") as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(["Acme Studio", "Zeta Works"]);
    await user.selectOptions(select, String(other.id));
    await user.click(within(chooser).getByRole("button", { name: "Continue" }));

    const dialog = await screen.findByRole("dialog", { name: "Link deposit to invoices" });
    // Invoice numbers may repeat across businesses, so rows are told apart by customer.
    const box = await within(dialog).findByRole("checkbox", { name: /Zed Ltd/ });
    expect(within(dialog).queryByRole("checkbox", { name: /Alpha Co/ })).toBeNull();
    await user.click(box);
    await user.click(within(dialog).getByRole("button", { name: "Link deposit" }));
    expect(await screen.findByText("Deposit applied to 1 invoice(s).")).toBeTruthy();
    expect(await paidOf(theirs.id)).toBe(7000);
    expect(await paidOf(mine.id)).toBe(0);
  });

  it("stays disabled with no alert when the lookup fails", async () => {
    const user = userEvent.setup();
    await issued(10000, "2026-01-05");
    const dep = await deposit("2026-01-20", 10000);
    const lookup = vi.spyOn(core, "findDepositContexts").mockRejectedValue(new Error("boom"));
    renderRegister();
    await selectRow(user, dep);
    await waitFor(() => expect(lookup).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(applyButton().disabled).toBe(true);
    expect(applyButton().title).toBe(NO_DEPOSIT);
    expect(screen.queryByText("boom")).toBeNull();
  });

  it("ignores a lookup that finishes after the selection moved on", async () => {
    const user = userEvent.setup();
    await issued(10000, "2026-01-05");
    const dep = await deposit("2026-01-20", 10000);
    const spend = await postTransaction(repos.ledger, {
      date: "2026-01-21",
      splits: [
        { account_id: supplies.id, amount_cents: 500 },
        { account_id: checking.id, amount_cents: -500 },
      ],
    });
    const real = core.findDepositContexts;
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    vi.spyOn(core, "findDepositContexts").mockImplementation(async (r, id) => {
      const result: DepositContext[] = await real(r, id);
      if (id === dep.id) await gate; // the deposit's lookup is slow
      return result;
    });
    renderRegister();
    await selectRow(user, dep);
    await selectRow(user, spend);
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect(applyButton().disabled).toBe(true);
    expect(applyButton().title).toBe(NO_DEPOSIT);
  });
});

describe("invoice detail: Link a deposit", () => {
  function renderDetail(id: number) {
    render(<InvoiceDetail repos={repos} invoiceId={id} onBack={vi.fn()} onEditDraft={vi.fn()} />);
    return screen.findByRole("region", { name: "Invoice detail" });
  }

  it("is not offered on a draft, like Record payment", async () => {
    const d = await createDraft(repos, {
      business_id: biz.id,
      customer_id: alpha.id,
      lines: [
        { kind: "item", description: "Service", quantity_milli: 1000, unit_price_cents: 100 },
      ],
    });
    await renderDetail(d.id);
    await screen.findByText("Activity");
    expect(screen.queryByRole("button", { name: "Record payment" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Link a deposit" })).toBeNull();
  });

  it("pre-ticks the invoice, links a deposit across it and a second invoice, and lists the deposit", async () => {
    const user = userEvent.setup();
    const first = await issued(10000, "2026-01-05");
    const second = await issued(20000, "2026-01-06");
    const dep = await deposit("2026-01-20", 25000);
    await renderDetail(first.id);

    const actions = screen.getByRole("group", { name: "Invoice actions" });
    const labels = within(actions)
      .getAllByRole("button")
      .map((b) => b.textContent);
    expect(labels.indexOf("Link a deposit")).toBe(labels.indexOf("Record payment") + 1);
    await user.click(within(actions).getByRole("button", { name: "Link a deposit" }));

    const dialog = await screen.findByRole("dialog", { name: "Link deposit to invoices" });
    const firstBox = (await within(dialog).findByRole("checkbox", {
      name: new RegExp(first.number!),
    })) as HTMLInputElement;
    const secondBox = within(dialog).getByRole("checkbox", {
      name: new RegExp(second.number!),
    }) as HTMLInputElement;
    expect(firstBox.checked).toBe(true);
    expect(secondBox.checked).toBe(false);

    await user.selectOptions(within(dialog).getByLabelText("Deposit"), String(dep.id));
    await user.click(secondBox);
    expect(
      (within(dialog).getByLabelText(`Allocation for ${first.number}`) as HTMLInputElement).value,
    ).toBe("100.00");
    expect(
      (within(dialog).getByLabelText(`Allocation for ${second.number}`) as HTMLInputElement).value,
    ).toBe("150.00");
    await user.click(within(dialog).getByRole("button", { name: "Link deposit" }));

    expect(await screen.findByText("Deposit linked.")).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "Link deposit to invoices" })).toBeNull();
    const payments = await screen.findByRole("list", { name: "Payments" });
    expect(
      within(payments).getByText(/Deposit Tuesday, January 20, 2026 · Business Checking/),
    ).toBeTruthy();
    expect(await paidOf(first.id)).toBe(10000);
    expect(await paidOf(second.id)).toBe(15000);
  });
});
