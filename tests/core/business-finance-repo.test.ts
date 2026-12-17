/**
 * Business attribution repository and check-number storage. All names and amounts invented.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ValidationError, createBusiness, updateBusiness, type Repositories } from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let repos: Repositories;
let bankA: number;
let bankB: number;
let bankC: number;
let income: number;
let expense: number;
let uncategorized: number;
let bizA: number;
let bizB: number;

async function roleId(role: string): Promise<number> {
  const rows = await t.db.select<{ id: number }>("SELECT id FROM accounts WHERE system_role = ?", [
    role,
  ]);
  return rows[0].id;
}

async function account(name: string, type: "ASSET" | "INCOME" | "EXPENSE", root: string) {
  const subtype = type === "ASSET" ? "bank" : null;
  return (await repos.ledger.insertAccount({ name, type, subtype, parent_id: await roleId(root) }))
    .id;
}

/** Two-split transaction: first account +amount, second -amount. */
async function txn(date: string, a: number, b: number, cents: number, memo: string | null = null) {
  const created = await repos.ledger.insertTransaction({
    date,
    memo,
    splits: [
      { account_id: a, amount_cents: cents },
      { account_id: b, amount_cents: -cents },
    ],
  });
  return created.id;
}

beforeEach(async () => {
  t = openTestDb();
  repos = t.repos;
  bankA = await account("Bank A", "ASSET", "root_asset");
  bankB = await account("Bank B", "ASSET", "root_asset");
  bankC = await account("Bank C", "ASSET", "root_asset");
  income = await account("Sales", "INCOME", "root_income");
  expense = await account("Supplies", "EXPENSE", "root_expense");
  uncategorized = await roleId("uncategorized");
  bizA = (await createBusiness(repos, { name: "Alpha" })).id;
  bizB = (await createBusiness(repos, { name: "Beta" })).id;
  await repos.businessFinance.setBusinessAccounts(bizA, [bankA]);
  await repos.businessFinance.setBusinessAccounts(bizB, [bankB]);
});
afterEach(() => t.close());

describe("attribution", () => {
  it("attributes by account, override, no-business override and removal", async () => {
    const f = repos.businessFinance;
    const id = await txn("2026-03-01", expense, bankA, 500);
    expect(await f.getTransactionBusiness(id)).toEqual({
      transaction_id: id,
      override: undefined,
      account_business_id: bizA,
      effective_business_id: bizA,
      category_lines: [],
    });
    expect((await f.listAttributedSplits(bizA, 2026)).map((r) => r.source)).toEqual(["account"]);

    await f.setTransactionOverride(id, bizB);
    expect(await f.listAttributedSplits(bizA, 2026)).toEqual([]);
    const toB = await f.listAttributedSplits(bizB, 2026);
    expect(toB).toHaveLength(1);
    expect(toB[0]).toMatchObject({ source: "override", amount_cents: 500, account_id: expense });
    expect((await f.getTransactionBusiness(id))?.effective_business_id).toBe(bizB);

    await f.setTransactionOverride(id, null);
    expect(await f.listAttributedSplits(bizA, 2026)).toEqual([]);
    expect(await f.listAttributedSplits(bizB, 2026)).toEqual([]);
    expect(await f.getTransactionBusiness(id)).toMatchObject({
      override: null,
      account_business_id: bizA,
      effective_business_id: null,
    });

    await f.setTransactionOverride(id, undefined);
    expect(await f.listAttributedSplits(bizA, 2026)).toHaveLength(1);
    expect((await f.getTransactionBusiness(id))?.override).toBeUndefined();
    expect(await f.getTransactionBusiness(99999)).toBeNull();
  });

  it("gives a two-business transaction to the business of its lowest split id", async () => {
    const f = repos.businessFinance;
    const first = await txn("2026-03-02", bankB, bankA, 700); // bankB split has the lowest id
    expect((await f.getTransactionBusiness(first))?.effective_business_id).toBe(bizB);
    const second = await txn("2026-03-02", bankA, bankB, 300);
    expect((await f.getTransactionBusiness(second))?.effective_business_id).toBe(bizA);
  });

  it("returns income and expense splits only, in the year, with payee, check number and invoice link", async () => {
    const f = repos.businessFinance;
    const payee = await t.db.execute("INSERT INTO payees (name) VALUES ('Payee One')");
    const sale = await repos.ledger.insertTransaction({
      date: "2026-04-01",
      payee_id: payee.lastInsertId,
      memo: "Job",
      check_number: "1042",
      splits: [
        { account_id: bankA, amount_cents: 12000 },
        { account_id: income, amount_cents: -12000 },
      ],
    });
    await txn("2026-05-01", uncategorized, bankA, 100);
    await txn("2025-12-31", expense, bankA, 900);
    await txn("2026-06-01", bankC, bankB, 50); // not business A
    await t.db.execute("INSERT INTO customers (id, business_id, name) VALUES (1, ?, 'Client')", [
      bizA,
    ]);
    await t.db.execute(
      "INSERT INTO invoices (id, business_id, customer_id, status, number, issue_date, total_cents, tax_cents) VALUES (1, ?, 1, 'sent', 'X1', '2026-03-15', 12000, 0)",
      [bizA],
    );
    await t.db.execute(
      "INSERT INTO invoice_payments (invoice_id, transaction_id, amount_cents, paid_date, source) VALUES (1, ?, 5000, '2026-04-01', 'match')",
      [sale.id],
    );
    const rows = await f.listAttributedSplits(bizA, 2026);
    expect(rows.map((r) => [r.account_type, r.amount_cents, r.is_uncategorized])).toEqual([
      ["INCOME", -12000, false],
      ["EXPENSE", 100, true],
    ]);
    expect(rows[0]).toMatchObject({
      payee_name: "Payee One",
      memo: "Job",
      check_number: "1042",
      linked_invoice_cents: 5000,
      date: "2026-04-01",
    });
    expect(rows[1].linked_invoice_cents).toBe(0);
    expect(await f.listActivityYears(bizA)).toEqual([2026, 2025]);
  });
});

describe("setBusinessAccounts", () => {
  it("replaces the set and refuses an account used by another business", async () => {
    const f = repos.businessFinance;
    await f.setBusinessAccounts(bizA, [bankC, bankA]);
    expect(await f.listBusinessAccounts(bizA)).toEqual([bankA, bankC].sort((x, y) => x - y));
    await f.setBusinessAccounts(bizA, [bankA]);
    expect(await f.listBusinessAccounts(bizA)).toEqual([bankA]);

    const err = await f.setBusinessAccounts(bizA, [bankA, bankB]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as Error).message).toContain("Beta");
    expect(await f.listBusinessAccounts(bizA)).toEqual([bankA]);
    expect(await f.listBusinessAccounts(bizB)).toEqual([bankB]);
    expect(await f.listAllBusinessAccounts()).toHaveLength(2);
  });
});

describe("invoice month totals", () => {
  it("computes collected tax shares half-up, invoiced net of credit notes and unlinked payments", async () => {
    const f = repos.businessFinance;
    await t.db.execute("INSERT INTO customers (id, business_id, name) VALUES (1, ?, 'Client')", [
      bizA,
    ]);
    await t.db.execute(
      `INSERT INTO invoices (id, business_id, customer_id, kind, status, number, issue_date, total_cents, tax_cents, credits_invoice_id) VALUES
        (1, ?, 1, 'invoice', 'sent', 'X1', '2026-01-10', 1000, 100, NULL),
        (2, ?, 1, 'invoice', 'sent', 'X2', '2026-01-20', 500, 0, NULL),
        (3, ?, 1, 'credit_note', 'sent', 'C1', '2026-02-01', 200, 20, 1),
        (4, ?, 1, 'invoice', 'draft', NULL, NULL, 999, 99, NULL)`,
      [bizA, bizA, bizA, bizA],
    );
    // 5 * 100 / 1000 = 0.5 -> 1 (half up); 3 * 100 / 1000 = 0.3 -> 0.
    await t.db.execute(
      `INSERT INTO invoice_payments (invoice_id, amount_cents, paid_date, source) VALUES
        (1, 5, '2026-01-15', 'manual'), (1, 3, '2026-01-16', 'manual'), (2, 500, '2026-02-02', 'manual')`,
    );
    expect(await f.listCollectedByMonth(bizA, 2026)).toEqual([
      { month: "2026-01", total_cents: 8, tax_cents: 1 },
      { month: "2026-02", total_cents: 500, tax_cents: 0 },
    ]);
    expect(await f.listInvoicedByMonth(bizA, 2026)).toEqual([
      { month: "2026-01", total_cents: 1500, tax_cents: 100 },
      { month: "2026-02", total_cents: -200, tax_cents: -20 },
    ]);
    expect(await f.countUnlinkedPayments(bizA, 2026)).toEqual({ count: 3, total_cents: 508 });
    expect(await f.countUnlinkedPayments(bizB, 2026)).toEqual({ count: 0, total_cents: 0 });
    expect(await f.listActivityYears(bizA)).toEqual([2026]);
  });
});

describe("tax line mappings", () => {
  it("sets, replaces and clears a mapping", async () => {
    const f = repos.businessFinance;
    await f.setTaxLineMapping(bizA, expense, "line_18");
    await f.setTaxLineMapping(bizA, expense, "line_22");
    expect(await f.listTaxLineMappings(bizA)).toEqual([
      { account_id: expense, line_key: "line_22" },
    ]);
    await f.setTaxLineMapping(bizA, expense, null);
    expect(await f.listTaxLineMappings(bizA)).toEqual([]);
  });
});

describe("check numbers", () => {
  const splits = () => [
    { account_id: bankA, amount_cents: 100 },
    { account_id: expense, amount_cents: -100 },
  ];

  it("defaults to null, stores on insert, keeps on undefined and clears on null", async () => {
    const l = repos.ledger;
    const plain = await l.insertTransaction({ date: "2026-01-01", splits: splits() });
    expect(plain.check_number).toBeNull();
    const withCheck = await l.insertTransaction({
      date: "2026-01-01",
      check_number: "55",
      splits: splits(),
    });
    expect((await l.getTransaction(withCheck.id))?.check_number).toBe("55");
    const kept = await l.replaceTransaction(withCheck.id, { date: "2026-01-02", splits: splits() });
    expect(kept?.check_number).toBe("55");
    const changed = await l.replaceTransaction(withCheck.id, {
      date: "2026-01-02",
      check_number: "56",
      splits: splits(),
    });
    expect(changed?.check_number).toBe("56");
    const cleared = await l.replaceTransaction(withCheck.id, {
      date: "2026-01-02",
      check_number: null,
      splits: splits(),
    });
    expect(cleared?.check_number).toBeNull();
  });

  it("stores through the rewrite path and returns it from reconcile candidates", async () => {
    const l = repos.ledger;
    const a = await l.insertTransaction({ date: "2026-01-01", splits: splits() });
    const rewritten = await l.rewriteTransactions({
      deleteIds: [],
      replace: {
        id: a.id,
        transaction: { date: "2026-01-01", check_number: "77", splits: splits() },
      },
    });
    expect(rewritten?.check_number).toBe("77");
    const inserted = await l.rewriteTransactions({
      deleteIds: [],
      insert: { date: "2026-01-03", check_number: "78", splits: splits() },
    });
    expect(inserted?.check_number).toBe("78");
    const candidates = await l.listReconcileCandidates(bankA);
    expect(candidates.map((c) => c.check_number).sort()).toEqual(["77", "78"]);
  });

  it("stores the number on a GnuCash book import", async () => {
    await repos.ledger.importGnucashBook({
      accounts: [],
      payees: [],
      transactions: [
        {
          txn_guid: "guid-1",
          date: "2026-01-04",
          payee: null,
          memo: null,
          check_number: "909",
          splits: [
            { account: { account_id: bankA }, amount_cents: 100, memo: null, reconcile_state: "n" },
            {
              account: { account_id: expense },
              amount_cents: -100,
              memo: null,
              reconcile_state: "n",
            },
          ],
        },
        {
          txn_guid: "guid-2",
          date: "2026-01-05",
          payee: null,
          memo: null,
          splits: [
            { account: { account_id: bankA }, amount_cents: 100, memo: null, reconcile_state: "n" },
            {
              account: { account_id: expense },
              amount_cents: -100,
              memo: null,
              reconcile_state: "n",
            },
          ],
        },
      ],
      account_links: [],
      links: [],
    });
    const rows = await t.db.select<{ external_ref: string; check_number: string | null }>(
      "SELECT external_ref, check_number FROM transactions WHERE source = 'gnucash' ORDER BY id",
    );
    expect(rows).toEqual([
      { external_ref: "guid-1", check_number: "909" },
      { external_ref: "guid-2", check_number: null },
    ]);
  });
});

describe("business legal structure and tax treatment", () => {
  it("defaults to null, is settable and rejects unknown values", async () => {
    const created = await createBusiness(repos, { name: "Gamma" });
    expect(created).toMatchObject({ legal_structure: null, tax_treatment: null });
    const updated = await updateBusiness(repos, created.id, {
      legal_structure: "single_member_llc",
      tax_treatment: "schedule_c",
    });
    expect(updated).toMatchObject({
      legal_structure: "single_member_llc",
      tax_treatment: "schedule_c",
    });
    const cleared = await updateBusiness(repos, created.id, {
      legal_structure: null,
      tax_treatment: null,
    });
    expect(cleared.legal_structure).toBeNull();
    expect(cleared.tax_treatment).toBeNull();
    await expect(
      updateBusiness(repos, created.id, { tax_treatment: "bogus" as never }),
    ).rejects.toBeInstanceOf(ValidationError);
    const withValues = await createBusiness(repos, {
      name: "Delta",
      legal_structure: "corporation",
      tax_treatment: "form_1120",
    });
    expect(withValues).toMatchObject({
      legal_structure: "corporation",
      tax_treatment: "form_1120",
    });
  });
});
