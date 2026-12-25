import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ValidationError,
  agingReport,
  archiveBusiness,
  confirmMatch,
  createBusiness,
  createCustomer,
  createDraft,
  customerBalances,
  deleteInvoicePayment,
  deriveDisplayStatus,
  getInvoiceDetail,
  ignoreDeposit,
  issueInvoice,
  linkExistingPayment,
  linkPaymentToDeposit,
  listDepositCandidates,
  listUnlinkedPayments,
  receivablesSummary,
  recordImportedPayment,
  recordManualPayment,
  setDepositAccounts,
  suggestDepositMatches,
  unignoreDeposit,
  unlinkPayment,
  voidInvoice,
  writeOffInvoice,
  type Business,
  type Customer,
  type Repositories,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let repos: Repositories;
let biz: Business;
let cust: Customer;
let checking: number;
let income: number;
let savings: number;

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

async function deposit(
  date: string,
  cents: number,
  opts: { account?: number; payee?: string; memo?: string } = {},
): Promise<number> {
  let payeeId: number | null = null;
  if (opts.payee) {
    payeeId = (await t.db.execute("INSERT INTO payees (name) VALUES (?)", [opts.payee]))
      .lastInsertId;
  }
  const txn = await t.db.execute(
    "INSERT INTO transactions (date, payee_id, memo) VALUES (?, ?, ?)",
    [date, payeeId, opts.memo ?? null],
  );
  await t.db.execute(
    "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (?, ?, ?), (?, ?, ?)",
    [txn.lastInsertId, opts.account ?? checking, cents, txn.lastInsertId, income, -cents],
  );
  return txn.lastInsertId;
}

async function issued(cents: number, issueDate: string, customerId = cust.id, businessId = biz.id) {
  const d = await createDraft(repos, {
    business_id: businessId,
    customer_id: customerId,
    lines: [
      { kind: "item", description: "Service", quantity_milli: 1000, unit_price_cents: cents },
    ],
  });
  return issueInvoice(repos, d.id, { issueDate });
}

async function payments(invoiceId: number) {
  return t.db.select<{
    id: number;
    transaction_id: number | null;
    amount_cents: number;
    source: string;
    paid_date: string;
  }>("SELECT * FROM invoice_payments WHERE invoice_id = ? ORDER BY id", [invoiceId]);
}

beforeEach(async () => {
  t = openTestDb();
  repos = t.repos;
  biz = await createBusiness(repos, { name: "Acme Consulting" });
  cust = await createCustomer(repos, { business_id: biz.id, name: "Globex" });
  checking = await account("Biz Checking", "ASSET", "root_asset");
  savings = await account("Personal Savings", "ASSET", "root_asset");
  income = await account("Consulting", "INCOME", "root_income");
});
afterEach(() => t.close());

describe("listDepositCandidates", () => {
  it("returns [] when the business has no deposit accounts, never all accounts", async () => {
    await deposit("2026-03-01", 5000);
    expect(await listDepositCandidates(repos, biz.id)).toEqual([]);
  });

  it("lists positive deposit-account splits oldest first with payee, memo and remaining", async () => {
    await setDepositAccounts(repos, biz.id, [checking]);
    await issued(100, "2026-02-01");
    const late = await deposit("2026-03-20", 7000, { payee: "Globex Corp", memo: "Inv 12" });
    const early = await deposit("2026-03-01", 5000);
    await deposit("2026-03-05", 9000, { account: savings }); // other account
    const withdrawal = await t.db.execute("INSERT INTO transactions (date) VALUES ('2026-03-06')");
    await t.db.execute(
      "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (?, ?, -300), (?, ?, 300)",
      [withdrawal.lastInsertId, checking, withdrawal.lastInsertId, income],
    );

    const result = await listDepositCandidates(repos, biz.id);
    expect(result.map((d) => d.transaction_id)).toEqual([early, late]);
    expect(result[1]).toMatchObject({
      date: "2026-03-20",
      account_id: checking,
      account_name: "Biz Checking",
      payee_name: "Globex Corp",
      memo: "Inv 12",
      amount_cents: 7000,
      remaining_cents: 7000,
      ignored: false,
    });
    expect(result[0].payee_name).toBeNull();
  });

  it("applies date bounds, subtracts allocations and drops fully allocated deposits", async () => {
    await setDepositAccounts(repos, biz.id, [checking]);
    const a = await deposit("2026-03-01", 5000);
    const b = await deposit("2026-04-01", 5000);
    await deposit("2026-05-01", 5000);
    const inv = await issued(10000, "2026-02-01");
    await linkPaymentToDeposit(repos, inv.id, a, 2000);
    await linkPaymentToDeposit(repos, inv.id, b, 5000);

    const bounded = await listDepositCandidates(repos, biz.id, {
      from: "2026-03-01",
      to: "2026-04-30",
    });
    expect(bounded.map((d) => [d.transaction_id, d.remaining_cents])).toEqual([[a, 3000]]);
  });

  it("is unbounded by default: deposits before any invoice are candidates", async () => {
    await setDepositAccounts(repos, biz.id, [checking]);
    const early = await deposit("2020-01-15", 3000);
    expect((await listDepositCandidates(repos, biz.id)).map((d) => d.transaction_id)).toEqual([
      early,
    ]);
    await issued(100, "2026-02-01");
    expect(await listDepositCandidates(repos, biz.id)).toHaveLength(1);
    expect(await listDepositCandidates(repos, biz.id, { from: "2021-01-01" })).toEqual([]);
  });

  it("hides ignored deposits unless includeIgnored", async () => {
    await setDepositAccounts(repos, biz.id, [checking]);
    await issued(100, "2026-02-01");
    const a = await deposit("2026-03-01", 5000);
    await ignoreDeposit(repos, a, "owner contribution");
    expect(await listDepositCandidates(repos, biz.id)).toEqual([]);
    const all = await listDepositCandidates(repos, biz.id, { includeIgnored: true });
    expect(all).toHaveLength(1);
    expect(all[0].ignored).toBe(true);
    await unignoreDeposit(repos, a);
    expect(await listDepositCandidates(repos, biz.id)).toHaveLength(1);
  });
});

describe("confirmMatch and linking", () => {
  beforeEach(async () => {
    await setDepositAccounts(repos, biz.id, [checking]);
  });

  it("writes every allocation atomically and marks invoices paid", async () => {
    const a = await issued(5875, "2026-02-13");
    const b = await issued(4500, "2026-02-20");
    const dep = await deposit("2026-03-25", 10375);
    await confirmMatch(repos, {
      transaction_id: dep,
      allocations: [
        { invoice_id: a.id, amount_cents: 5875 },
        { invoice_id: b.id, amount_cents: 4500 },
      ],
      rule: "combination",
      confidence: "medium",
    });
    expect(await payments(a.id)).toMatchObject([
      { transaction_id: dep, amount_cents: 5875, source: "match", paid_date: "2026-03-25" },
    ]);
    expect((await getInvoiceDetail(repos, a.id))?.balance_cents).toBe(0);
    expect((await getInvoiceDetail(repos, b.id))?.balance_cents).toBe(0);
    expect(await listDepositCandidates(repos, biz.id)).toEqual([]);
  });

  it("rejects the whole batch when any allocation is invalid and writes nothing", async () => {
    const a = await issued(5000, "2026-02-13");
    const b = await issued(1000, "2026-02-14");
    const dep = await deposit("2026-03-25", 9000);
    await expect(
      confirmMatch(repos, {
        transaction_id: dep,
        allocations: [
          { invoice_id: a.id, amount_cents: 5000 },
          { invoice_id: b.id, amount_cents: 1001 }, // exceeds balance
        ],
        rule: "combination",
        confidence: "medium",
      }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(await payments(a.id)).toEqual([]);
  });

  it("rolls back the first payment when a later insert fails (db rowcount stays 0)", async () => {
    const a = await issued(5000, "2026-02-13");
    const b = await issued(1000, "2026-02-14");
    const dep = await deposit("2026-03-25", 6000);
    await t.db.execute(
      `CREATE TRIGGER fail_second_payment BEFORE INSERT ON invoice_payments
       WHEN NEW.invoice_id = ${b.id} BEGIN SELECT RAISE(ABORT, 'boom'); END`,
    );
    await expect(
      confirmMatch(repos, {
        transaction_id: dep,
        allocations: [
          { invoice_id: a.id, amount_cents: 5000 },
          { invoice_id: b.id, amount_cents: 1000 },
        ],
        rule: "combination",
        confidence: "medium",
      }),
    ).rejects.toThrow();
    const [row] = await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM invoice_payments");
    expect(row.n).toBe(0);
    expect((await getInvoiceDetail(repos, a.id))?.balance_cents).toBe(5000);
  });

  it("rejects allocations exceeding the deposit remaining", async () => {
    const a = await issued(5000, "2026-02-13");
    const b = await issued(5000, "2026-02-14");
    const dep = await deposit("2026-03-25", 6000);
    await expect(
      confirmMatch(repos, {
        transaction_id: dep,
        allocations: [
          { invoice_id: a.id, amount_cents: 5000 },
          { invoice_id: b.id, amount_cents: 5000 },
        ],
        rule: "combination",
        confidence: "medium",
      }),
    ).rejects.toThrow(/deposit/i);
    expect(await payments(a.id)).toEqual([]);
  });

  it("rejects void, draft and credit-note invoices", async () => {
    const v = await issued(5000, "2026-02-13");
    await voidInvoice(repos, v.id, "mistake");
    const draft = await createDraft(repos, {
      business_id: biz.id,
      customer_id: cust.id,
      lines: [{ kind: "item", description: "x", quantity_milli: 1000, unit_price_cents: 5000 }],
    });
    const base = await issued(8000, "2026-02-13");
    const credit = await writeOffInvoice(repos, base.id, "gone");
    const dep = await deposit("2026-03-25", 50000);
    await expect(linkPaymentToDeposit(repos, v.id, dep, 1000)).rejects.toThrow(/void/);
    for (const id of [v.id, draft.id, credit.id]) {
      await expect(linkPaymentToDeposit(repos, id, dep, 1000)).rejects.toBeInstanceOf(
        ValidationError,
      );
    }
  });

  it("allows partial payments and a second partial", async () => {
    const a = await issued(10000, "2026-02-13");
    const d1 = await deposit("2026-03-01", 4000);
    const d2 = await deposit("2026-03-10", 6000);
    await linkPaymentToDeposit(repos, a.id, d1, 4000);
    expect((await getInvoiceDetail(repos, a.id))?.display_status).toBe("overdue");
    await linkPaymentToDeposit(repos, a.id, d2, 6000);
    expect((await getInvoiceDetail(repos, a.id))?.balance_cents).toBe(0);
  });

  it("validates linkPaymentToDeposit: amount, over-balance, non-deposit, duplicate link", async () => {
    const a = await issued(5000, "2026-02-13");
    const dep = await deposit("2026-03-01", 20000);
    const other = await deposit("2026-03-01", 20000, { account: savings });
    await expect(linkPaymentToDeposit(repos, a.id, dep, 0)).rejects.toBeInstanceOf(ValidationError);
    await expect(linkPaymentToDeposit(repos, a.id, dep, 12.5)).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(linkPaymentToDeposit(repos, a.id, dep, 5001)).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(linkPaymentToDeposit(repos, a.id, other, 1000)).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(linkPaymentToDeposit(repos, a.id, 99999, 1000)).rejects.toBeInstanceOf(
      ValidationError,
    );
    await linkPaymentToDeposit(repos, a.id, dep, 1000);
    await expect(linkPaymentToDeposit(repos, a.id, dep, 1000)).rejects.toBeInstanceOf(
      ValidationError,
    );
  });

  it("suggestDepositMatches feeds confirmMatch end to end", async () => {
    await createCustomer(repos, { business_id: biz.id, name: "Initech", payer_match: "initech" });
    const a = await issued(5875, "2026-02-13");
    const b = await issued(4500, "2026-02-20");
    await deposit("2026-03-25", 10375);
    const suggestions = await suggestDepositMatches(repos, biz.id);
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0]).toMatchObject({ rule: "combination" });
    await confirmMatch(repos, suggestions[0]);
    expect((await getInvoiceDetail(repos, a.id))?.display_status).toBe("paid");
    expect((await getInvoiceDetail(repos, b.id))?.display_status).toBe("paid");
    expect(await suggestDepositMatches(repos, biz.id)).toEqual([]);
  });
});

describe("manual, imported, existing, unlink and delete", () => {
  beforeEach(async () => {
    await setDepositAccounts(repos, biz.id, [checking]);
  });

  it("records an unlinked manual payment with validation", async () => {
    const a = await issued(5000, "2026-02-13");
    const p = await recordManualPayment(repos, a.id, {
      amount_cents: 2000,
      paid_date: "2026-03-01",
      note: "check 101",
    });
    expect(p).toMatchObject({ transaction_id: null, source: "manual", note: "check 101" });
    await expect(
      recordManualPayment(repos, a.id, { amount_cents: 3001, paid_date: "2026-03-02" }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      recordManualPayment(repos, a.id, { amount_cents: 100, paid_date: "03/02/2026" }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      recordManualPayment(repos, a.id, { amount_cents: 0, paid_date: "2026-03-02" }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("records imported payments unlinked or linked with the deposit checks", async () => {
    const a = await issued(5000, "2026-02-13");
    const b = await issued(5000, "2026-02-14");
    const dep = await deposit("2026-03-01", 6000);
    const free = await recordImportedPayment(repos, a.id, {
      amount_cents: 5000,
      paid_date: "2026-03-01",
      transaction_id: null,
    });
    expect(free).toMatchObject({ transaction_id: null, source: "tracker_import" });
    const linked = await recordImportedPayment(repos, b.id, {
      amount_cents: 5000,
      paid_date: "2026-03-01",
      transaction_id: dep,
    });
    expect(linked.transaction_id).toBe(dep);
    const c = await issued(5000, "2026-02-15");
    await expect(
      recordImportedPayment(repos, c.id, {
        amount_cents: 2000,
        paid_date: "2026-03-01",
        transaction_id: dep, // remaining is only 1000
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("linkExistingPayment attaches a deposit within its remaining", async () => {
    const a = await issued(5000, "2026-02-13");
    const p = await recordManualPayment(repos, a.id, {
      amount_cents: 5000,
      paid_date: "2026-03-01",
    });
    const small = await deposit("2026-03-01", 4000);
    const big = await deposit("2026-03-02", 5000);
    await expect(linkExistingPayment(repos, p.id, small)).rejects.toBeInstanceOf(ValidationError);
    const linked = await linkExistingPayment(repos, p.id, big);
    expect(linked.transaction_id).toBe(big);
    expect(await listUnlinkedPayments(repos, biz.id)).toEqual([]);
    await expect(linkExistingPayment(repos, p.id, big)).rejects.toBeInstanceOf(ValidationError);
    await expect(linkExistingPayment(repos, 99999, big)).rejects.toBeInstanceOf(ValidationError);
  });

  it("unlinkPayment keeps the row; deleteInvoicePayment removes it", async () => {
    const a = await issued(5000, "2026-02-13");
    const dep = await deposit("2026-03-01", 5000);
    const p = await linkPaymentToDeposit(repos, a.id, dep, 5000);
    await unlinkPayment(repos, p.id);
    expect(await payments(a.id)).toMatchObject([{ id: p.id, transaction_id: null }]);
    expect((await getInvoiceDetail(repos, a.id))?.balance_cents).toBe(0);
    expect(await listDepositCandidates(repos, biz.id)).toHaveLength(1);
    const unlinked = await listUnlinkedPayments(repos, biz.id);
    expect(unlinked).toEqual([
      {
        payment_id: p.id,
        invoice_id: a.id,
        invoice_number: a.number,
        customer_id: cust.id,
        customer_name: "Globex",
        amount_cents: 5000,
        paid_date: "2026-03-01",
        source: "match",
        note: null,
      },
    ]);
    await expect(voidInvoice(repos, a.id, "x")).rejects.toBeInstanceOf(ValidationError);
    await deleteInvoicePayment(repos, p.id);
    expect(await payments(a.id)).toEqual([]);
    expect(await listUnlinkedPayments(repos, biz.id)).toEqual([]);
    expect((await getInvoiceDetail(repos, a.id))?.balance_cents).toBe(5000);
    await expect(deleteInvoicePayment(repos, p.id)).rejects.toBeInstanceOf(ValidationError);
    await expect(unlinkPayment(repos, p.id)).rejects.toBeInstanceOf(ValidationError);
  });

  it("lists a payment whose deposit transaction was deleted (ON DELETE SET NULL)", async () => {
    const a = await issued(5000, "2026-02-13");
    const dep = await deposit("2026-03-01", 5000);
    await linkPaymentToDeposit(repos, a.id, dep, 5000);
    expect(await listUnlinkedPayments(repos, biz.id)).toEqual([]);
    await t.db.execute("DELETE FROM transactions WHERE id = ?", [dep]);
    const unlinked = await listUnlinkedPayments(repos, biz.id);
    expect(unlinked).toHaveLength(1);
    expect(unlinked[0]).toMatchObject({ invoice_id: a.id, amount_cents: 5000 });
  });

  it("scopes the unlinked list to the business", async () => {
    const other = await createBusiness(repos, { name: "Other Co" });
    const oc = await createCustomer(repos, { business_id: other.id, name: "Hooli" });
    const o = await issued(1000, "2026-02-13", oc.id, other.id);
    await recordManualPayment(repos, o.id, { amount_cents: 1000, paid_date: "2026-03-01" });
    expect(await listUnlinkedPayments(repos, biz.id)).toEqual([]);
    expect(await listUnlinkedPayments(repos, other.id)).toHaveLength(1);
  });

  it("ignoreDeposit validates the transaction and is idempotent", async () => {
    const dep = await deposit("2026-03-01", 5000);
    await ignoreDeposit(repos, dep, "loan");
    await ignoreDeposit(repos, dep, "owner draw");
    const rows = await t.db.select<{ reason: string }>(
      "SELECT reason FROM invoice_deposit_ignores WHERE transaction_id = ?",
      [dep],
    );
    expect(rows).toEqual([{ reason: "owner draw" }]);
    await expect(ignoreDeposit(repos, 99999, "x")).rejects.toBeInstanceOf(ValidationError);
    await unignoreDeposit(repos, dep);
    await unignoreDeposit(repos, dep);
    expect(
      await t.db.select("SELECT 1 FROM invoice_deposit_ignores WHERE transaction_id = ?", [dep]),
    ).toEqual([]);
  });
});

describe("receivables reports", () => {
  const TODAY = "2026-06-30";

  /** An invoice whose due date is `due` (terms default to 30 days). */
  async function dueOn(due: string, cents: number, customerId = cust.id) {
    const d = new Date(`${due}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - 30);
    return issued(cents, d.toISOString().slice(0, 10), customerId);
  }

  it("buckets open invoices by days past due with boundary days", async () => {
    await dueOn("2026-06-30", 100); // 0 -> current
    await dueOn("2026-07-15", 101); // future -> current
    await dueOn("2026-06-29", 200); // 1
    await dueOn("2026-05-31", 201); // 30
    await dueOn("2026-05-30", 300); // 31
    await dueOn("2026-05-01", 301); // 60
    await dueOn("2026-04-30", 400); // 61
    await dueOn("2026-04-01", 401); // 90
    await dueOn("2026-03-31", 500); // 91
    const report = await agingReport(repos, biz.id, TODAY);
    expect(report.totals).toEqual({
      current: 201,
      "1-30": 401,
      "31-60": 601,
      "61-90": 801,
      "90+": 500,
    });
    expect(report.customers).toHaveLength(1);
    expect(report.customers[0]).toMatchObject({
      customer_id: cust.id,
      customer_name: "Globex",
      total_cents: 2504,
    });
    expect(report.customers[0].buckets["90+"]).toBe(500);
  });

  it("treats due today as current and due yesterday as 1-30 (overdue status boundary)", async () => {
    const today = await dueOn("2026-06-30", 100);
    const yesterday = await dueOn("2026-06-29", 200);
    const report = await agingReport(repos, biz.id, TODAY);
    expect(report.totals.current).toBe(100);
    expect(report.totals["1-30"]).toBe(200);
    const status = (due: string | null) =>
      deriveDisplayStatus(
        { status: "sent", due_date: due, total_cents: 100, paid_cents: 0, credited_cents: 0 },
        TODAY,
      );
    expect(status((await getInvoiceDetail(repos, today.id))?.due_date ?? null)).toBe("sent");
    expect(status((await getInvoiceDetail(repos, yesterday.id))?.due_date ?? null)).toBe("overdue");
  });

  it("uses balances and excludes paid, void, draft and credited-off invoices", async () => {
    await setDepositAccounts(repos, biz.id, [checking]);
    const partial = await dueOn("2026-06-20", 1000);
    await recordManualPayment(repos, partial.id, { amount_cents: 400, paid_date: "2026-06-01" });
    const paid = await dueOn("2026-06-20", 700);
    await recordManualPayment(repos, paid.id, { amount_cents: 700, paid_date: "2026-06-01" });
    const voided = await dueOn("2026-06-20", 800);
    await voidInvoice(repos, voided.id, "oops");
    await createDraft(repos, {
      business_id: biz.id,
      customer_id: cust.id,
      lines: [{ kind: "item", description: "d", quantity_milli: 1000, unit_price_cents: 999 }],
    });
    const writtenOff = await dueOn("2026-06-20", 900);
    await writeOffInvoice(repos, writtenOff.id, "uncollectable");
    const report = await agingReport(repos, biz.id, TODAY);
    expect(report.totals["1-30"]).toBe(600);
    expect(report.customers).toHaveLength(1);
  });

  it("separates customers in the aging report", async () => {
    const other = await createCustomer(repos, { business_id: biz.id, name: "Initech" });
    await dueOn("2026-06-20", 1000);
    await dueOn("2026-04-01", 2000, other.id);
    const report = await agingReport(repos, biz.id, TODAY);
    expect(report.customers.map((c) => c.customer_name)).toEqual(["Globex", "Initech"]);
    expect(report.customers[1].buckets["61-90"]).toBe(2000);
    expect(report.totals["61-90"]).toBe(2000);
  });

  it("computes customer balances", async () => {
    const a = await dueOn("2026-06-20", 1000); // overdue, issued 05-21
    await recordManualPayment(repos, a.id, { amount_cents: 300, paid_date: "2026-06-01" });
    await dueOn("2026-07-20", 500); // current, issued 06-20
    const c = await dueOn("2026-06-10", 800);
    await writeOffInvoice(repos, c.id, "w/o"); // credited fully
    const other = await createCustomer(repos, { business_id: biz.id, name: "Initech" });
    await createCustomer(repos, { business_id: biz.id, name: "Idle Co" });
    const o = await dueOn("2026-06-01", 100, other.id);
    await recordManualPayment(repos, o.id, { amount_cents: 100, paid_date: "2026-06-02" });

    const balances = await customerBalances(repos, biz.id, TODAY);
    const globex = balances.find((b) => b.customer_name === "Globex");
    expect(globex).toEqual({
      customer_id: cust.id,
      customer_name: "Globex",
      invoiced_cents: 2300,
      credited_cents: 800,
      paid_cents: 300,
      open_cents: 1200,
      overdue_cents: 700,
      oldest_open_issue_date: "2026-05-21",
    });
    const initech = balances.find((b) => b.customer_name === "Initech");
    expect(initech).toMatchObject({
      invoiced_cents: 100,
      paid_cents: 100,
      open_cents: 0,
      overdue_cents: 0,
      oldest_open_issue_date: null,
    });
    expect(balances.find((b) => b.customer_name === "Idle Co")).toBeUndefined();
  });

  it("bounds unmatched deposits to 180 days before the earliest issued invoice", async () => {
    await setDepositAccounts(repos, biz.id, [checking]);
    await deposit("2025-01-01", 1111); // years before any invoice
    // No issued invoice (a draft does not count): every deposit is unmatched.
    await createDraft(repos, {
      business_id: biz.id,
      customer_id: cust.id,
      lines: [{ kind: "item", description: "x", quantity_milli: 1000, unit_price_cents: 100 }],
    });
    expect(await receivablesSummary(repos, biz.id, TODAY)).toMatchObject({
      unmatched_deposit_count: 1,
      unmatched_deposit_cents: 1111,
    });
    await issued(100, "2026-02-01"); // lower bound = 2025-08-05
    await deposit("2025-08-04", 2222); // 181 days before: excluded
    await deposit("2025-08-05", 3333); // exactly 180 days before: included
    await deposit("2026-01-02", 4444); // 30 days before (prepayment): included
    await deposit("2026-03-01", 5555);
    expect(await receivablesSummary(repos, biz.id, TODAY)).toMatchObject({
      unmatched_deposit_count: 3,
      unmatched_deposit_cents: 3333 + 4444 + 5555,
    });
    expect(await receivablesSummary(repos, null, TODAY)).toMatchObject({
      unmatched_deposit_count: 3,
    });
  });

  it("summarizes one business or all businesses", async () => {
    await setDepositAccounts(repos, biz.id, [checking]);
    const other = await createBusiness(repos, { name: "Other Co" });
    const oc = await createCustomer(repos, { business_id: other.id, name: "Hooli" });
    await setDepositAccounts(repos, other.id, [savings]);

    await dueOn("2026-06-20", 1000); // overdue
    await dueOn("2026-07-20", 500); // current
    const paidInv = await dueOn("2026-06-20", 300);
    await recordManualPayment(repos, paidInv.id, { amount_cents: 300, paid_date: "2026-06-01" });
    const o = await issued(2000, "2026-05-01", oc.id, other.id); // due 05-31 overdue
    const old = await createBusiness(repos, { name: "Old Co" });
    const oldCust = await createCustomer(repos, { business_id: old.id, name: "Pied Piper" });
    await issued(700, "2026-01-01", oldCust.id, old.id); // overdue, then archived
    await archiveBusiness(repos, old.id, true);
    await deposit("2026-06-01", 4000);
    const ignored = await deposit("2026-06-02", 999);
    await ignoreDeposit(repos, ignored, "x");
    await deposit("2026-06-03", 1500, { account: savings });
    const spent = await deposit("2026-06-04", 2000, { account: savings });
    await linkPaymentToDeposit(repos, o.id, spent, 1000);

    expect(await receivablesSummary(repos, biz.id, TODAY)).toEqual({
      open_count: 2,
      open_cents: 1500,
      overdue_count: 1,
      overdue_cents: 1000,
      unmatched_deposit_count: 1,
      unmatched_deposit_cents: 4000,
      unlinked_payment_count: 1,
      unlinked_payment_cents: 300,
    });
    expect(await receivablesSummary(repos, other.id, TODAY)).toMatchObject({
      open_count: 1,
      open_cents: 1000,
      overdue_count: 1,
      overdue_cents: 1000,
      unmatched_deposit_count: 2,
      unmatched_deposit_cents: 1500 + 1000,
      unlinked_payment_count: 0,
    });
    // The archived Old Co invoice (700) is left out of the all-businesses total.
    expect(await receivablesSummary(repos, null, TODAY)).toEqual({
      open_count: 3,
      open_cents: 2500,
      overdue_count: 2,
      overdue_cents: 2000,
      unmatched_deposit_count: 3,
      unmatched_deposit_cents: 6500,
      unlinked_payment_count: 1,
      unlinked_payment_cents: 300,
    });
    // An explicit archived id still reports its invoice.
    expect(await receivablesSummary(repos, old.id, TODAY)).toMatchObject({
      open_count: 1,
      open_cents: 700,
      overdue_count: 1,
      overdue_cents: 700,
    });
  });
});

describe("repository SQL hygiene", () => {
  it("contains no RETURNING clause", () => {
    const source = readFileSync("src/core/business/repositories/invoice-payments.ts", "utf8");
    expect(source).not.toMatch(/RETURNING/i);
  });
});
