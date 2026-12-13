/**
 * Combined-deposit confirm (task 03): `confirmMatch` with a processing-fee write-off,
 * `issueWriteOffInTransaction`, and `findDepositContexts`. Temp in-memory DB only.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ValidationError,
  archiveBusiness,
  confirmMatch,
  createBusiness,
  createCustomer,
  createDraft,
  findDepositContexts,
  getBusiness,
  getInvoiceDetail,
  ignoreDeposit,
  issueInvoice,
  issueWriteOffInTransaction,
  linkPaymentToDeposit,
  listDepositCandidates,
  setDepositAccounts,
  writeOffInvoice,
  type Business,
  type Customer,
  type MatchSuggestion,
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

/** Today's local date, computed independently of the code under test. */
function localToday(): string {
  const now = new Date();
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${mm}-${dd}`;
}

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

async function deposit(date: string, cents: number, onAccount = checking): Promise<number> {
  const txn = await t.db.execute("INSERT INTO transactions (date) VALUES (?)", [date]);
  await t.db.execute(
    "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (?, ?, ?), (?, ?, ?)",
    [txn.lastInsertId, onAccount, cents, txn.lastInsertId, income, -cents],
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

async function countRows(table: "invoice_payments" | "credit_notes"): Promise<number> {
  const sql =
    table === "invoice_payments"
      ? "SELECT COUNT(*) AS n FROM invoice_payments"
      : "SELECT COUNT(*) AS n FROM invoices WHERE kind = 'credit_note'";
  return (await t.db.select<{ n: number }>(sql))[0].n;
}

async function balanceOf(invoiceId: number): Promise<number> {
  return (await getInvoiceDetail(repos, invoiceId))!.balance_cents;
}

beforeEach(async () => {
  t = openTestDb();
  repos = t.repos;
  biz = await createBusiness(repos, { name: "Acme Consulting" });
  cust = await createCustomer(repos, { business_id: biz.id, name: "Globex" });
  checking = await account("Biz Checking", "ASSET", "root_asset");
  savings = await account("Personal Savings", "ASSET", "root_asset");
  income = await account("Consulting", "INCOME", "root_income");
  await setDepositAccounts(repos, biz.id, [checking]);
});
afterEach(() => t.close());

describe("confirmMatch with a processing-fee write-off", () => {
  async function feeCase() {
    const other = await createCustomer(repos, { business_id: biz.id, name: "Initech" });
    const a = await issued(5000, "2026-02-01");
    const b = await issued(4000, "2026-02-10", other.id);
    const dep = await deposit("2026-03-25", 8800); // 200 short of 9000
    const suggestion: MatchSuggestion = {
      transaction_id: dep,
      allocations: [
        { invoice_id: a.id, amount_cents: 5000 },
        { invoice_id: b.id, amount_cents: 3800 },
      ],
      rule: "fee_shortfall",
      confidence: "low",
      cross_customer: true,
      fee_write_off: { invoice_id: b.id, amount_cents: 200 },
    };
    return { a, b, dep, suggestion };
  }

  it("links the payments and writes the shortfall off as a dated Processing fee credit note", async () => {
    const { a, b, dep, suggestion } = await feeCase();
    await confirmMatch(repos, suggestion);

    const detailA = (await getInvoiceDetail(repos, a.id))!;
    const detailB = (await getInvoiceDetail(repos, b.id))!;
    expect(detailA.payments.map((p) => [p.transaction_id, p.amount_cents, p.paid_date])).toEqual([
      [dep, 5000, "2026-03-25"],
    ]);
    expect(detailB.payments.map((p) => [p.transaction_id, p.amount_cents, p.paid_date])).toEqual([
      [dep, 3800, "2026-03-25"],
    ]);
    expect(detailA.credit_notes).toEqual([]);
    expect(detailB.credit_notes).toHaveLength(1);
    const note = (await getInvoiceDetail(repos, detailB.credit_notes[0].id))!;
    expect(note).toMatchObject({
      kind: "credit_note",
      status: "sent",
      credit_reason: "write_off",
      credits_invoice_id: b.id,
      issue_date: "2026-03-25",
      total_cents: 200,
      number: "CN-20260001",
    });
    expect(note.lines.map((l) => [l.description, l.amount_cents])).toEqual([
      ["Processing fee", 200],
    ]);

    for (const detail of [detailA, detailB]) {
      expect(detail.balance_cents).toBe(0);
      expect(detail.display_status).toBe("paid");
    }
    const [spent] = await repos.invoicePayments.listDeposits(biz.id, {
      transactionId: dep,
      includeSpent: true,
    });
    expect(spent.remaining_cents).toBe(0);
  });

  it("rejects a write-off that does not close its invoice and writes nothing", async () => {
    const { a, b, suggestion } = await feeCase();
    for (const amount of [199, 201]) {
      await expect(
        confirmMatch(repos, {
          ...suggestion,
          fee_write_off: { invoice_id: b.id, amount_cents: amount },
        }),
      ).rejects.toBeInstanceOf(ValidationError);
    }
    expect(await countRows("invoice_payments")).toBe(0);
    expect(await countRows("credit_notes")).toBe(0);
    expect(await balanceOf(a.id)).toBe(5000);
    expect(await balanceOf(b.id)).toBe(4000);
  });

  it("rejects a write-off on an invoice that is not in the allocations", async () => {
    const { suggestion } = await feeCase();
    const stray = await issued(200, "2026-02-15");
    await expect(
      confirmMatch(repos, {
        ...suggestion,
        fee_write_off: { invoice_id: stray.id, amount_cents: 200 },
      }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(await countRows("invoice_payments")).toBe(0);
    expect(await countRows("credit_notes")).toBe(0);
  });

  it("rejects a non-integer or non-positive write-off amount", async () => {
    const { b, suggestion } = await feeCase();
    for (const amount of [0, -200, 200.5]) {
      await expect(
        confirmMatch(repos, {
          ...suggestion,
          fee_write_off: { invoice_id: b.id, amount_cents: amount },
        }),
      ).rejects.toBeInstanceOf(ValidationError);
    }
    expect(await countRows("invoice_payments")).toBe(0);
    expect(await countRows("credit_notes")).toBe(0);
  });

  it("rolls the payments back when the write-off fails", async () => {
    const { a, b, suggestion } = await feeCase();
    let insertAttempts = 0;
    const failing: Repositories = {
      ...repos,
      withTransaction: (work) =>
        repos.withTransaction((tx) =>
          work({
            ...tx,
            invoices: {
              ...tx.invoices,
              insertInvoice: () => {
                insertAttempts += 1;
                return Promise.reject(new Error("disk full"));
              },
            },
          }),
        ),
    };
    await expect(confirmMatch(failing, suggestion)).rejects.toThrow("disk full");
    expect(insertAttempts).toBe(1); // the payments were inserted before the write-off failed
    expect(await countRows("invoice_payments")).toBe(0);
    expect(await countRows("credit_notes")).toBe(0);
    expect(await balanceOf(a.id)).toBe(5000);
    expect(await balanceOf(b.id)).toBe(4000);
  });

  it("dates a previous-year fee write-off in that year's credit series without moving this year's", async () => {
    const thisYear = Number(localToday().slice(0, 4));
    const lastYear = thisYear - 1;
    const early = await issued(1000, `${lastYear}-03-01`);
    await writeOffInvoice(repos, early.id, "Uncollectible"); // CN-<thisYear>0001
    const before = (await getBusiness(repos, biz.id))!;
    expect([before.credit_next_seq, before.credit_seq_year]).toEqual([2, thisYear]);

    const inv = await issued(5000, `${lastYear}-11-01`);
    const dep = await deposit(`${lastYear}-12-20`, 4900);
    await confirmMatch(repos, {
      transaction_id: dep,
      allocations: [{ invoice_id: inv.id, amount_cents: 4900 }],
      rule: "fee_shortfall",
      confidence: "low",
      fee_write_off: { invoice_id: inv.id, amount_cents: 100 },
    });
    const [fee] = (await getInvoiceDetail(repos, inv.id))!.credit_notes;
    expect(fee.issue_date).toBe(`${lastYear}-12-20`);
    expect(fee.number).toBe(`CN-${lastYear}0001`);

    const after = (await getBusiness(repos, biz.id))!;
    expect([after.credit_next_seq, after.credit_seq_year]).toEqual([2, thisYear]);
    const next = await issued(700, localToday());
    const nextNote = await writeOffInvoice(repos, next.id, "Bad debt");
    expect(nextNote.number).toBe(`CN-${thisYear}0002`);
  });
});

describe("issueWriteOffInTransaction and its wrappers", () => {
  it("writeOffInvoice still credits the full balance dated today", async () => {
    const inv = await issued(3000, "2026-02-01");
    const dep = await deposit("2026-03-01", 1000);
    await linkPaymentToDeposit(repos, inv.id, dep, 1000);
    const note = await writeOffInvoice(repos, inv.id, "Uncollectible");
    expect(note).toMatchObject({
      issue_date: localToday(),
      credit_reason: "write_off",
      total_cents: 2000,
      number: `CN-${localToday().slice(0, 4)}0001`,
    });
    expect(note.lines.map((l) => l.description)).toEqual(["Uncollectible"]);
    expect(await balanceOf(inv.id)).toBe(0);
  });

  it("issues a write-off of an exact amount on the caller's transaction and returns its id", async () => {
    const inv = await issued(3000, "2026-02-01");
    const id = await repos.withTransaction((tx) =>
      issueWriteOffInTransaction(tx, inv.id, 250, "  Processing fee ", "2026-04-02"),
    );
    const note = (await getInvoiceDetail(repos, id))!;
    expect(note).toMatchObject({
      kind: "credit_note",
      credit_reason: "write_off",
      credits_invoice_id: inv.id,
      issue_date: "2026-04-02",
      total_cents: 250,
    });
    expect(note.lines.map((l) => [l.description, l.quantity_milli, l.amount_cents])).toEqual([
      ["Processing fee", 1000, 250],
    ]);
    expect(await balanceOf(inv.id)).toBe(2750);
  });

  it("validates like issueCreditNote and writes nothing on a rejected call", async () => {
    const inv = await issued(3000, "2026-02-01");
    const draft = await createDraft(repos, {
      business_id: biz.id,
      customer_id: cust.id,
      lines: [{ kind: "item", description: "x", quantity_milli: 1000, unit_price_cents: 100 }],
    });
    const cases: Array<[number, number, string, string]> = [
      [inv.id, 3001, "fee", "2026-04-02"], // exceeds balance
      [inv.id, 0, "fee", "2026-04-02"],
      [inv.id, 12.5, "fee", "2026-04-02"],
      [inv.id, 100, "   ", "2026-04-02"],
      [inv.id, 100, "fee", "2026-02-30"],
      [inv.id, 100, "fee", "04/02/2026"],
      [draft.id, 100, "fee", "2026-04-02"],
      [999999, 100, "fee", "2026-04-02"],
    ];
    for (const [invoiceId, amount, description, date] of cases) {
      await expect(
        repos.withTransaction((tx) =>
          issueWriteOffInTransaction(tx, invoiceId, amount, description, date),
        ),
      ).rejects.toBeInstanceOf(ValidationError);
    }
    const credit = await writeOffInvoice(repos, inv.id, "all");
    await expect(
      repos.withTransaction((tx) =>
        issueWriteOffInTransaction(tx, credit.id, 100, "fee", "2026-04-02"),
      ),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(await countRows("credit_notes")).toBe(1);
  });
});

describe("findDepositContexts", () => {
  it("returns [] for a non-deposit or missing transaction", async () => {
    const elsewhere = await deposit("2026-03-01", 5000, savings);
    const withdrawal = await deposit("2026-03-02", -300);
    expect(await findDepositContexts(repos, elsewhere)).toEqual([]);
    expect(await findDepositContexts(repos, withdrawal)).toEqual([]);
    expect(await findDepositContexts(repos, 999999)).toEqual([]);
  });

  it("returns the one business's deposit row", async () => {
    const dep = await deposit("2026-03-01", 5000);
    const [row] = await listDepositCandidates(repos, biz.id);
    expect(await findDepositContexts(repos, dep)).toEqual([
      { business_id: biz.id, business_name: "Acme Consulting", deposit: row },
    ]);
  });

  it("lists every business sharing the account, default first, then by name, once each", async () => {
    const beta = await createBusiness(repos, { name: "Beta Labs" });
    const aard = await createBusiness(repos, { name: "Aardvark Co" });
    await setDepositAccounts(repos, beta.id, [checking]);
    await setDepositAccounts(repos, aard.id, [checking, savings]);
    const txn = await t.db.execute("INSERT INTO transactions (date) VALUES ('2026-03-01')");
    await t.db.execute(
      "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (?, ?, 3000), (?, ?, 2000), (?, ?, -5000)",
      [txn.lastInsertId, checking, txn.lastInsertId, savings, txn.lastInsertId, income],
    );
    const contexts = await findDepositContexts(repos, txn.lastInsertId);
    expect(contexts.map((c) => [c.business_id, c.business_name])).toEqual([
      [biz.id, "Acme Consulting"],
      [aard.id, "Aardvark Co"],
      [beta.id, "Beta Labs"],
    ]);
    expect(contexts.map((c) => c.deposit.amount_cents)).toEqual([3000, 5000, 3000]);
  });

  it("excludes archived businesses", async () => {
    const beta = await createBusiness(repos, { name: "Beta Labs" });
    await setDepositAccounts(repos, beta.id, [checking]);
    await archiveBusiness(repos, beta.id, true);
    const dep = await deposit("2026-03-01", 5000);
    expect((await findDepositContexts(repos, dep)).map((c) => c.business_id)).toEqual([biz.id]);
  });

  it("returns a fully spent deposit with remaining 0 and keeps the ignored flag", async () => {
    const inv = await issued(5000, "2026-02-01");
    const dep = await deposit("2026-03-01", 5000);
    await linkPaymentToDeposit(repos, inv.id, dep, 5000);
    await ignoreDeposit(repos, dep, "checked");
    const [context] = await findDepositContexts(repos, dep);
    expect(context.deposit).toMatchObject({
      transaction_id: dep,
      amount_cents: 5000,
      remaining_cents: 0,
      ignored: true,
    });
  });
});
