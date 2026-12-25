// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as core from "../src/core";
import {
  createBusiness,
  createCustomer,
  createDraft,
  getInvoiceDetail,
  ignoreDeposit,
  issueInvoice,
  listDepositCandidates,
  recordManualPayment,
  setDepositAccounts,
  type Business,
  type Customer,
  type DepositCandidate,
  type Repositories,
} from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";
import { LinkDepositDialog } from "../src/modules/business/pages/LinkDepositDialog";

let t: TestDb;
let repos: Repositories;
let biz: Business;
let alpha: Customer;
let beta: Customer;
let checking: number;
let income: number;
const onClose = vi.fn();
const onLinked = vi.fn();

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

async function depositRow(id: number): Promise<DepositCandidate> {
  const rows = await listDepositCandidates(repos, biz.id, { includeIgnored: true });
  const row = rows.find((d) => d.transaction_id === id);
  if (!row) throw new Error(`deposit ${id} not listed`);
  return row;
}

async function issued(cents: number, issueDate: string, customerId = alpha.id) {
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
  return (await getInvoiceDetail(repos, invoiceId))?.paid_cents ?? -1;
}

async function renderDialog(
  props: { deposit?: DepositCandidate; preselectInvoiceIds?: number[] } = {},
): Promise<HTMLElement> {
  render(
    <LinkDepositDialog
      repos={repos}
      businessId={biz.id}
      deposit={props.deposit}
      preselectInvoiceIds={props.preselectInvoiceIds}
      onClose={onClose}
      onLinked={onLinked}
    />,
  );
  const dialog = await screen.findByRole("dialog", { name: "Link deposit to invoices" });
  // the dialog loads its invoices and deposits after it opens, behind a spinner
  await waitFor(() => expect(dialog.querySelector(".ui-spinner")).toBeNull());
  return dialog;
}

function amountOf(dialog: HTMLElement, number: string): string {
  return (within(dialog).getByLabelText(`Allocation for ${number}`) as HTMLInputElement).value;
}

function checkboxOf(dialog: HTMLElement, number: string): HTMLInputElement {
  return within(dialog).getByRole("checkbox", { name: new RegExp(number) }) as HTMLInputElement;
}

beforeEach(async () => {
  t = openTestDb();
  repos = t.repos;
  onClose.mockReset();
  onLinked.mockReset();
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

describe("LinkDepositDialog with a fixed deposit", () => {
  it("links one deposit to three invoices of two customers as a manual combination", async () => {
    const a1 = await issued(10000, "2026-01-05");
    const a2 = await issued(20000, "2026-01-06");
    const b1 = await issued(30000, "2026-01-07", beta.id);
    const dep = await depositRow(await deposit("2026-01-20", 60000, "combined"));
    const spy = vi.spyOn(core, "confirmMatch");
    const dialog = await renderDialog({ deposit: dep });
    expect(within(dialog).getByText(/2026-01-20 · Business Checking · combined/)).toBeTruthy();
    // the invoice rows load after the dialog opens
    await within(dialog).findByRole("checkbox", { name: new RegExp(b1.number as string) });
    for (const inv of [a1, a2, b1]) {
      await userEvent.click(checkboxOf(dialog, inv.number as string));
    }
    expect(amountOf(dialog, a1.number as string)).toBe("100.00");
    expect(amountOf(dialog, a2.number as string)).toBe("200.00");
    expect(amountOf(dialog, b1.number as string)).toBe("300.00");
    expect(within(dialog).getByText("Left on deposit:").textContent).toContain("$0.00");
    await userEvent.click(within(dialog).getByRole("button", { name: "Link deposit" }));
    await waitFor(() => expect(onLinked).toHaveBeenCalledWith(3));
    expect(spy).toHaveBeenCalledTimes(1);
    const [, suggestion, opts] = spy.mock.calls[0];
    expect(suggestion).toEqual({
      transaction_id: dep.transaction_id,
      allocations: [
        { invoice_id: a1.id, amount_cents: 10000 },
        { invoice_id: a2.id, amount_cents: 20000 },
        { invoice_id: b1.id, amount_cents: 30000 },
      ],
      rule: "combination",
      confidence: "medium",
    });
    expect("fee_write_off" in suggestion).toBe(false);
    expect(opts).toEqual({ source: "manual" });
    expect(await paidOf(a1.id)).toBe(10000);
    expect(await paidOf(a2.id)).toBe(20000);
    expect(await paidOf(b1.id)).toBe(30000);
  });

  it("notes that an ignored deposit can still be linked", async () => {
    await issued(10000, "2026-01-05");
    const id = await deposit("2026-01-20", 10000, "loan");
    await ignoreDeposit(repos, id, "not income");
    const dep = await depositRow(id);
    expect(dep.ignored).toBe(true);
    const dialog = await renderDialog({ deposit: dep });
    expect(
      within(dialog).getByText(
        "This deposit was marked as not an invoice payment. Linking it still works.",
      ),
    ).toBeTruthy();
  });

  it("shows no ignored note for a normal deposit", async () => {
    await issued(10000, "2026-01-05");
    const dep = await depositRow(await deposit("2026-01-20", 10000, "pay"));
    const dialog = await renderDialog({ deposit: dep });
    await within(dialog).findByRole("checkbox");
    expect(within(dialog).queryByText(/marked as not an invoice payment/)).toBeNull();
  });

  it("blocks a total over the deposit remaining and shows a core error inline", async () => {
    const a1 = await issued(20000, "2026-01-05");
    const a2 = await issued(10000, "2026-01-06");
    const dep = await depositRow(await deposit("2026-01-20", 25000, "short"));
    const dialog = await renderDialog({ deposit: dep });
    // the invoice rows load after the dialog opens
    await within(dialog).findByRole("checkbox", { name: new RegExp(a2.number as string) });
    await userEvent.click(checkboxOf(dialog, a1.number as string));
    await userEvent.click(checkboxOf(dialog, a2.number as string));
    expect(amountOf(dialog, a2.number as string)).toBe("50.00");
    const save = within(dialog).getByRole("button", { name: "Link deposit" }) as HTMLButtonElement;
    expect(save.disabled).toBe(false);
    const a2Amount = within(dialog).getByLabelText(`Allocation for ${a2.number}`);
    await userEvent.clear(a2Amount);
    await userEvent.type(a2Amount, "50.01");
    await within(dialog).findByText("The allocation total exceeds the deposit remaining.");
    expect(save.disabled).toBe(true);
    await userEvent.clear(a2Amount);
    await userEvent.type(a2Amount, "50.00");
    expect(save.disabled).toBe(false);
    // the invoice gets paid elsewhere meanwhile: the core rejects and the dialog says why
    await recordManualPayment(repos, a1.id, { amount_cents: 20000, paid_date: "2026-01-21" });
    await userEvent.click(save);
    await within(dialog).findByText(/exceeds the balance/);
    expect(onLinked).not.toHaveBeenCalled();
  });
});

describe("LinkDepositDialog deposit picker", () => {
  it("lists linkable deposits only and links the picked one", async () => {
    const inv = await issued(40000, "2026-01-05");
    const spent = await deposit("2026-01-10", 5000, "spent");
    const other = await issued(5000, "2026-01-04");
    await core.confirmMatch(repos, {
      transaction_id: spent,
      allocations: [{ invoice_id: other.id, amount_cents: 5000 }],
      rule: "exact",
      confidence: "high",
    });
    const ignored = await deposit("2026-01-11", 7000, "ignored one");
    await ignoreDeposit(repos, ignored, "");
    const picked = await deposit("2026-01-20", 25000, "mystery");
    const dialog = await renderDialog();
    const select = (await within(dialog).findByRole("combobox", {
      name: "Deposit",
    })) as HTMLSelectElement;
    const labels = Array.from(select.options).map((o) => o.textContent);
    expect(labels).toEqual([
      "Choose a deposit",
      "2026-01-20 · Business Checking · mystery · $250.00",
    ]);
    const fill = within(dialog).getByRole("button", { name: "Fill oldest first" });
    expect((fill as HTMLButtonElement).disabled).toBe(true);
    await userEvent.click(checkboxOf(dialog, inv.number as string));
    const save = within(dialog).getByRole("button", { name: "Link deposit" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    await userEvent.selectOptions(select, String(picked));
    expect((fill as HTMLButtonElement).disabled).toBe(false);
    expect(amountOf(dialog, inv.number as string)).toBe("250.00");
    await userEvent.click(save);
    await waitFor(() => expect(onLinked).toHaveBeenCalledWith(1));
    expect(await paidOf(inv.id)).toBe(25000);
  });

  it("shows an empty state when no deposit can be linked", async () => {
    await issued(40000, "2026-01-05");
    const dialog = await renderDialog();
    await within(dialog).findByText("No deposits to link");
    expect(within(dialog).queryByRole("combobox", { name: "Deposit" })).toBeNull();
  });
});

describe("LinkDepositDialog preselect", () => {
  it("pre-ticks open invoices with min(balance, room left) for a fixed deposit", async () => {
    const older = await issued(20000, "2026-01-05");
    const newer = await issued(10000, "2026-01-08", beta.id);
    const untouched = await issued(9900, "2026-01-09");
    const draft = await createDraft(repos, {
      business_id: biz.id,
      customer_id: alpha.id,
      lines: [{ kind: "item", description: "x", quantity_milli: 1000, unit_price_cents: 100 }],
    });
    const dep = await depositRow(await deposit("2026-01-20", 25000, "pre"));
    const dialog = await renderDialog({
      deposit: dep,
      preselectInvoiceIds: [newer.id, older.id, draft.id],
    });
    await within(dialog).findByLabelText(`Allocation for ${older.number}`);
    expect(amountOf(dialog, older.number as string)).toBe("200.00");
    expect(amountOf(dialog, newer.number as string)).toBe("50.00");
    expect(checkboxOf(dialog, untouched.number as string).checked).toBe(false);
    expect(
      within(dialog)
        .getAllByRole("checkbox")
        .filter((c) => (c as HTMLInputElement).checked),
    ).toHaveLength(2);
  });

  it("recomputes defaults on a deposit change only for rows the user has not edited", async () => {
    const first = await issued(20000, "2026-01-05");
    const second = await issued(30000, "2026-01-06");
    const big = await deposit("2026-01-20", 40000, "big");
    const small = await deposit("2026-01-21", 15000, "small");
    const dialog = await renderDialog({ preselectInvoiceIds: [first.id, second.id] });
    const select = await within(dialog).findByRole("combobox", { name: "Deposit" });
    // ticked but no deposit yet: no amount and no error
    expect(amountOf(dialog, first.number as string)).toBe("");
    expect(within(dialog).queryByText("Enter a dollar amount greater than zero.")).toBeNull();
    await userEvent.selectOptions(select, String(big));
    expect(amountOf(dialog, first.number as string)).toBe("200.00");
    expect(amountOf(dialog, second.number as string)).toBe("200.00");
    const firstAmount = within(dialog).getByLabelText(`Allocation for ${first.number}`);
    await userEvent.clear(firstAmount);
    await userEvent.type(firstAmount, "50.00");
    await userEvent.selectOptions(select, String(small));
    expect(amountOf(dialog, first.number as string)).toBe("50.00");
    expect(amountOf(dialog, second.number as string)).toBe("100.00");
  });
});

describe("LinkDepositDialog customer filter", () => {
  it("hides other customers' rows, keeps their ticks counted, and notes hidden ticks", async () => {
    await createCustomer(repos, { business_id: biz.id, name: "Gamma Inc" }); // no open invoices
    const a1 = await issued(10000, "2026-01-05");
    const b1 = await issued(20000, "2026-01-06", beta.id);
    const dep = await depositRow(await deposit("2026-01-20", 50000, "filter"));
    const dialog = await renderDialog({ deposit: dep });
    const filter = (await within(dialog).findByRole("combobox", {
      name: "Customer",
    })) as HTMLSelectElement;
    expect(Array.from(filter.options).map((o) => o.textContent)).toEqual([
      "All customers",
      "Alpha Co",
      "Beta LLC",
    ]);
    await userEvent.click(checkboxOf(dialog, a1.number as string));
    await userEvent.click(checkboxOf(dialog, b1.number as string));
    expect(within(dialog).queryByText(/hidden by the filter/)).toBeNull();
    await userEvent.selectOptions(filter, String(beta.id));
    expect(
      within(dialog).queryByRole("checkbox", { name: new RegExp(a1.number as string) }),
    ).toBeNull();
    expect(checkboxOf(dialog, b1.number as string).checked).toBe(true);
    expect(within(dialog).getByText("1 ticked invoice(s) hidden by the filter")).toBeTruthy();
    expect(within(dialog).getByText("Allocated:").textContent).toContain("$300.00");
    await userEvent.click(within(dialog).getByRole("button", { name: "Link deposit" }));
    await waitFor(() => expect(onLinked).toHaveBeenCalledWith(2));
    expect(await paidOf(a1.id)).toBe(10000);
    expect(await paidOf(b1.id)).toBe(20000);
  });
});

describe("LinkDepositDialog fill oldest first", () => {
  it("fills visible invoices oldest first until the deposit is used, partial last row", async () => {
    const third = await issued(10000, "2026-01-15");
    const first = await issued(20000, "2026-01-05", beta.id);
    const second = await issued(30000, "2026-01-10");
    const dep = await depositRow(await deposit("2026-01-20", 45000, "fill"));
    const dialog = await renderDialog({ deposit: dep, preselectInvoiceIds: [third.id] });
    await within(dialog).findByLabelText(`Allocation for ${third.number}`);
    await userEvent.click(within(dialog).getByRole("button", { name: "Fill oldest first" }));
    expect(amountOf(dialog, first.number as string)).toBe("200.00");
    expect(amountOf(dialog, second.number as string)).toBe("250.00");
    expect(checkboxOf(dialog, third.number as string).checked).toBe(false);
    expect(within(dialog).getByText("Left on deposit:").textContent).toContain("$0.00");
  });

  it("fills only the visible customer and drops hidden ticks", async () => {
    const a1 = await issued(10000, "2026-01-05");
    const b1 = await issued(20000, "2026-01-06", beta.id);
    const b2 = await issued(20000, "2026-01-07", beta.id);
    const dep = await depositRow(await deposit("2026-01-20", 50000, "fill2"));
    const dialog = await renderDialog({ deposit: dep, preselectInvoiceIds: [a1.id] });
    await within(dialog).findByLabelText(`Allocation for ${a1.number}`);
    await userEvent.selectOptions(
      within(dialog).getByRole("combobox", { name: "Customer" }),
      String(beta.id),
    );
    expect(within(dialog).getByText("1 ticked invoice(s) hidden by the filter")).toBeTruthy();
    await userEvent.click(within(dialog).getByRole("button", { name: "Fill oldest first" }));
    expect(amountOf(dialog, b1.number as string)).toBe("200.00");
    expect(amountOf(dialog, b2.number as string)).toBe("200.00");
    expect(within(dialog).queryByText(/hidden by the filter/)).toBeNull();
    expect(within(dialog).getByText("Allocated:").textContent).toContain("$400.00");
  });
});
