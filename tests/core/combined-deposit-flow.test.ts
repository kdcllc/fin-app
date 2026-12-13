/**
 * End-to-end combined-deposit flow through the public core API: invoices issued with
 * `createDraft`/`issueInvoice`, deposits written through the ledger repository, then
 * `suggestDepositMatches` → `confirmMatch`, checked with the receivables reports and
 * `findDepositContexts`. Temp in-memory DB only (tests/support/test-db.ts).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  confirmMatch,
  createBusiness,
  createCustomer,
  createDraft,
  customerBalances,
  findDepositContexts,
  getInvoiceDetail,
  ignoreDeposit,
  issueInvoice,
  listInvoices,
  receivablesSummary,
  setDepositAccounts,
  suggestDepositMatches,
  voidInvoice,
  type Business,
  type Customer,
  type InvoiceDetail,
  type Repositories,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

const TODAY = "2026-06-30";

let t: TestDb;
let repos: Repositories;
let biz: Business;
let globex: Customer;
let initech: Customer;
let umbrella: Customer;
let checking: number;
let income: number;

async function account(name: string, type: string, role: string): Promise<number> {
  const root = await t.db.select<{ id: number }>("SELECT id FROM accounts WHERE system_role = ?", [
    role,
  ]);
  return (
    await t.db.execute("INSERT INTO accounts (name, type, parent_id) VALUES (?, ?, ?)", [
      name,
      type,
      root[0].id,
    ])
  ).lastInsertId;
}

/** A ledger deposit into the business checking account, written through the ledger repository. */
async function deposit(date: string, cents: number, payee?: string): Promise<number> {
  const payeeId = payee === undefined ? null : (await repos.payees.insert({ name: payee })).id;
  const txn = await repos.ledger.insertTransaction({
    date,
    payee_id: payeeId,
    splits: [
      { account_id: checking, amount_cents: cents },
      { account_id: income, amount_cents: -cents },
    ],
  });
  return txn.id;
}

async function issued(customer: Customer, cents: number, issueDate: string) {
  const draft = await createDraft(repos, {
    business_id: biz.id,
    customer_id: customer.id,
    lines: [
      { kind: "item", description: "Service", quantity_milli: 1000, unit_price_cents: cents },
    ],
  });
  return issueInvoice(repos, draft.id, { issueDate });
}

async function detail(id: number): Promise<InvoiceDetail> {
  const found = await getInvoiceDetail(repos, id);
  if (!found) throw new Error(`invoice ${id} not found`);
  return found;
}

beforeEach(async () => {
  t = openTestDb();
  repos = t.repos;
  checking = await account("Biz Checking", "ASSET", "root_asset");
  income = await account("Consulting Income", "INCOME", "root_income");
  biz = await createBusiness(repos, { name: "Acme Consulting" });
  globex = await createCustomer(repos, { business_id: biz.id, name: "Globex" });
  initech = await createCustomer(repos, { business_id: biz.id, name: "Initech" });
  umbrella = await createCustomer(repos, { business_id: biz.id, name: "Umbrella" });
  await setDepositAccounts(repos, biz.id, [checking]);
});
afterEach(() => t.close());

// --------------------------------------------------------------- scenario A + E

/**
 * Five invoices across Globex and Initech that one deposit pays in full, plus an Umbrella
 * invoice issued after the deposit (open, but not eligible for it).
 */
async function setupCrossCustomerDeposit() {
  const invoices = [
    await issued(globex, 11000, "2026-02-02"),
    await issued(initech, 21000, "2026-02-04"),
    await issued(globex, 12500, "2026-02-09"),
    await issued(initech, 8350, "2026-02-11"),
    await issued(globex, 9000, "2026-02-16"),
  ];
  const later = await issued(umbrella, 77777, "2026-04-01");
  const total = invoices.reduce((sum, inv) => sum + inv.total_cents, 0);
  const dep = await deposit("2026-03-20", total);
  return { invoices, later, total, dep };
}

describe("scenario A: one deposit pays five invoices of two customers", () => {
  it("suggests one low cross-customer combination, and confirming it pays all five", async () => {
    const { invoices, later, total, dep } = await setupCrossCustomerDeposit();
    expect(total).toBe(61850);
    // Precondition: neither customer's open invoices alone reach the deposit.
    expect(11000 + 12500 + 9000).toBeLessThan(total);
    expect(21000 + 8350).toBeLessThan(total);
    const before = await receivablesSummary(repos, biz.id, TODAY);
    expect(before.open_count).toBe(6);

    const suggestions = await suggestDepositMatches(repos, biz.id);
    expect(suggestions).toEqual([
      {
        transaction_id: dep,
        allocations: invoices.map((inv) => ({ invoice_id: inv.id, amount_cents: inv.total_cents })),
        rule: "combination",
        confidence: "low",
        cross_customer: true,
      },
    ]);

    await confirmMatch(repos, suggestions[0]);

    for (const inv of invoices) {
      expect(await detail(inv.id)).toMatchObject({
        balance_cents: 0,
        paid_cents: inv.total_cents,
        credited_cents: 0,
        display_status: "paid",
      });
    }
    expect((await detail(later.id)).balance_cents).toBe(77777);
    const after = await suggestDepositMatches(repos, biz.id);
    expect(after.some((s) => s.transaction_id === dep)).toBe(false);
    expect(after).toEqual([]);
    const summary = await receivablesSummary(repos, biz.id, TODAY);
    expect(summary.open_count).toBe(before.open_count - 5);
    expect(summary.open_cents).toBe(before.open_cents - total);
  });
});

describe("scenario E: findDepositContexts for the combined deposit", () => {
  it("reports remaining > 0 before the confirm and 0 after it", async () => {
    const { total, dep } = await setupCrossCustomerDeposit();

    const before = await findDepositContexts(repos, dep);
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({
      business_id: biz.id,
      business_name: "Acme Consulting",
      deposit: { transaction_id: dep, date: "2026-03-20", amount_cents: total, ignored: false },
    });
    expect(before[0].deposit.remaining_cents).toBe(total);
    expect(before[0].deposit.remaining_cents).toBeGreaterThan(0);

    const [suggestion] = await suggestDepositMatches(repos, biz.id);
    await confirmMatch(repos, suggestion);

    const after = await findDepositContexts(repos, dep);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({
      business_id: biz.id,
      deposit: { transaction_id: dep, amount_cents: total, remaining_cents: 0 },
    });
  });
});

// --------------------------------------------------------------- scenario B

describe("scenario B: a deposit 2.9% short of three invoices of one customer", () => {
  it("suggests a fee shortfall and confirming it closes all three with one Processing fee write-off", async () => {
    const a = await issued(globex, 10000, "2026-02-02");
    const b = await issued(globex, 20000, "2026-02-09");
    const c = await issued(globex, 70000, "2026-02-16");
    const dep = await deposit("2026-03-20", 97100); // 100000 − 2.9%
    const shortfall = 2900;

    const balanceOf = async () =>
      (await customerBalances(repos, biz.id, TODAY)).find((row) => row.customer_id === globex.id);
    expect(await balanceOf()).toMatchObject({ credited_cents: 0, paid_cents: 0 });

    const suggestions = await suggestDepositMatches(repos, biz.id);
    expect(suggestions).toEqual([
      {
        transaction_id: dep,
        allocations: [
          { invoice_id: a.id, amount_cents: 10000 },
          { invoice_id: b.id, amount_cents: 20000 },
          { invoice_id: c.id, amount_cents: 70000 - shortfall },
        ],
        rule: "fee_shortfall",
        confidence: "low",
        fee_write_off: { invoice_id: c.id, amount_cents: shortfall },
      },
    ]);

    await confirmMatch(repos, suggestions[0]);

    for (const inv of [a, b, c]) expect((await detail(inv.id)).balance_cents).toBe(0);
    expect(await detail(c.id)).toMatchObject({
      paid_cents: 70000 - shortfall,
      credited_cents: shortfall,
      display_status: "paid",
    });
    expect((await detail(a.id)).credit_notes).toEqual([]);
    expect((await detail(b.id)).credit_notes).toEqual([]);

    const creditNotes = (await listInvoices(repos, { business_id: biz.id })).filter(
      (inv) => inv.kind === "credit_note",
    );
    expect(creditNotes).toHaveLength(1);
    const note = await detail(creditNotes[0].id);
    expect(note).toMatchObject({
      kind: "credit_note",
      status: "sent",
      customer_id: globex.id,
      credits_invoice_id: c.id,
      credit_reason: "write_off",
      issue_date: "2026-03-20",
      total_cents: shortfall,
    });
    expect(note.lines.map((line) => line.description)).toEqual(["Processing fee"]);

    expect(await balanceOf()).toMatchObject({
      credited_cents: shortfall,
      paid_cents: 97100,
      open_cents: 0,
    });
    const [context] = await findDepositContexts(repos, dep);
    expect(context.deposit.remaining_cents).toBe(0);
  });
});

// --------------------------------------------------------------- scenario C

describe("scenario C: a same-customer exact pair beats a cross-customer alternative", () => {
  it("suggests the same-customer medium combination, and only falls back once the pair is gone", async () => {
    const g6000 = await issued(globex, 6000, "2026-02-02");
    const g7000 = await issued(globex, 7000, "2026-02-03");
    const i3000 = await issued(initech, 3000, "2026-02-04");
    const g4000 = await issued(globex, 4000, "2026-02-09");
    const dep = await deposit("2026-03-20", 10000);

    const suggestions = await suggestDepositMatches(repos, biz.id);
    expect(suggestions).toEqual([
      {
        transaction_id: dep,
        allocations: [
          { invoice_id: g6000.id, amount_cents: 6000 },
          { invoice_id: g4000.id, amount_cents: 4000 },
        ],
        rule: "combination",
        confidence: "medium",
      },
    ]);
    expect(suggestions[0].cross_customer).toBeUndefined();

    // Control: the cross-customer pair (Globex 7000 + Initech 3000) is a real alternative.
    await voidInvoice(repos, g4000.id, "sent in error");
    expect(await suggestDepositMatches(repos, biz.id)).toEqual([
      {
        transaction_id: dep,
        allocations: [
          { invoice_id: g7000.id, amount_cents: 7000 },
          { invoice_id: i3000.id, amount_cents: 3000 },
        ],
        rule: "combination",
        confidence: "low",
        cross_customer: true,
      },
    ]);
  });
});

// --------------------------------------------------------------- scenario D

describe("scenario D: a deposit 3.5% short is not a processing fee", () => {
  it("gives no suggestion at the default 3% tolerance", async () => {
    const a = await issued(globex, 10000, "2026-02-02");
    await issued(globex, 20000, "2026-02-09");
    await issued(globex, 70000, "2026-02-16");
    const dep = await deposit("2026-03-20", 96500); // 100000 − 3.5%

    expect(await suggestDepositMatches(repos, biz.id)).toEqual([]);

    // Control: the same data is a fee shortfall once the tolerance covers 3.5%.
    const wider = await suggestDepositMatches(repos, biz.id, { fee_tolerance_bp: 400 });
    expect(wider).toHaveLength(1);
    expect(wider[0]).toMatchObject({ transaction_id: dep, rule: "fee_shortfall" });
    expect(wider[0].allocations[0]).toEqual({ invoice_id: a.id, amount_cents: 10000 });
  });
});

// --------------------------------------------------------------- scenario F

describe("scenario F: a fee guess never takes an invoice from an exact match", () => {
  it("gives the newer $1,000 deposit the exact match and the older $970 deposit nothing", async () => {
    const payer = await createCustomer(repos, {
      business_id: biz.id,
      name: "Hooli",
      payer_match: "hooli",
    });
    const inv = await issued(payer, 100000, "2026-02-02");
    const older = await deposit("2026-03-01", 97000, "Hooli Inc");
    const newer = await deposit("2026-03-10", 100000, "Hooli Inc");

    const suggestions = await suggestDepositMatches(repos, biz.id);
    expect(suggestions).toEqual([
      {
        transaction_id: newer,
        allocations: [{ invoice_id: inv.id, amount_cents: 100000 }],
        rule: "exact",
        confidence: "high",
      },
    ]);
    expect(suggestions.some((s) => s.transaction_id === older)).toBe(false);
    expect(
      suggestions.filter((s) => s.allocations.some((a) => a.invoice_id === inv.id)),
    ).toHaveLength(1);

    // Control: without the newer deposit, the older one is a fee shortfall exactly at 3%.
    await ignoreDeposit(repos, newer, "test control");
    expect(await suggestDepositMatches(repos, biz.id)).toEqual([
      {
        transaction_id: older,
        allocations: [{ invoice_id: inv.id, amount_cents: 97000 }],
        rule: "fee_shortfall",
        confidence: "low",
        fee_write_off: { invoice_id: inv.id, amount_cents: 3000 },
      },
    ]);
  });
});
