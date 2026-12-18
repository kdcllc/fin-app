/**
 * Donated invoices (migration 28, donateInvoice, expense links, In-kind giving report, tax
 * isolation). Every name, date and amount here is invented.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ValidationError,
  buildTxfExport,
  businessTaxReport,
  createBusiness,
  createCreditNote,
  createCustomer,
  createDraft,
  donateInvoice,
  formatHoursMilli,
  getInvoiceDetail,
  inKindGivingReport,
  inKindGivingReportTable,
  issueInvoice,
  issueWriteOffInTransaction,
  linkDonationExpense,
  listDonationExpenses,
  listInvoices,
  recordManualPayment,
  setBusinessAccounts,
  unlinkDonationExpense,
  voidInvoice,
  type Business,
  type BusinessTaxReport,
  type Customer,
  type NewInvoiceLine,
  type Repositories,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let repos: Repositories;
let biz: Business;
let other: Business;
let harbor: Customer;
let river: Customer;

beforeEach(async () => {
  t = openTestDb();
  repos = t.repos;
  biz = await createBusiness(repos, {
    name: "Lantern Works",
    legal_structure: "sole_proprietor",
    tax_treatment: "schedule_c",
  });
  other = await createBusiness(repos, { name: "Quill Studio" });
  harbor = await createCustomer(repos, { business_id: biz.id, name: "Harbor Shelter" });
  river = await createCustomer(repos, { business_id: biz.id, name: "River Literacy" });
});
afterEach(() => t.close());

const hourly = (milli: number, cents: number): NewInvoiceLine => ({
  kind: "hourly",
  description: "Volunteer build",
  quantity_milli: milli,
  unit_price_cents: cents,
});
const item = (cents: number): NewInvoiceLine => ({
  kind: "item",
  description: "Kit",
  quantity_milli: 1000,
  unit_price_cents: cents,
});

async function issued(
  lines: NewInvoiceLine[],
  issueDate = "2026-03-10",
  customer: Customer = harbor,
  business: Business = biz,
) {
  const d = await createDraft(repos, {
    business_id: business.id,
    customer_id: customer.id,
    lines,
  });
  return issueInvoice(repos, d.id, { issueDate });
}

async function count(table: string): Promise<number> {
  return (await t.db.select<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`))[0].n;
}

async function counts() {
  return {
    invoices: await count("invoices"),
    invoice_donations: await count("invoice_donations"),
    transactions: await count("transactions"),
    splits: await count("splits"),
  };
}

async function role(r: string): Promise<number> {
  return (
    await t.db.select<{ id: number }>("SELECT id FROM accounts WHERE system_role = ?", [r])
  )[0].id;
}

async function account(name: string, type: "ASSET" | "LIABILITY" | "INCOME" | "EXPENSE") {
  const root = {
    ASSET: "root_asset",
    LIABILITY: "root_liability",
    INCOME: "root_income",
    EXPENSE: "root_expense",
  }[type];
  return (
    await repos.ledger.insertAccount({
      name,
      type,
      subtype: type === "ASSET" ? "bank" : null,
      parent_id: await role(root),
    })
  ).id;
}

async function txn(
  date: string,
  debit: number,
  credit: number,
  cents: number,
  extra: { payee_id?: number | null; memo?: string | null } = {},
): Promise<number> {
  return (
    await repos.ledger.insertTransaction({
      date,
      payee_id: extra.payee_id ?? null,
      memo: extra.memo ?? null,
      splits: [
        { account_id: debit, amount_cents: cents },
        { account_id: credit, amount_cents: -cents },
      ],
    })
  ).id;
}

async function tables(): Promise<string[]> {
  return (
    await t.db.select<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
  ).map((r) => r.name);
}

// ---------------------------------------------------------------- AC1

describe("migration 28", () => {
  it("creates both tables with their constraints on a fresh book", async () => {
    expect(await tables()).toEqual(
      expect.arrayContaining(["invoice_donations", "donation_expenses"]),
    );
    const idx = await t.db.select<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'donation_expenses'",
    );
    expect(idx.map((r) => r.name)).toContain("idx_donation_expenses_transaction");

    const inv = await issued([item(5000)]);
    const cn = await createCreditNote(repos, inv.id, { amount_cents: 1000, description: "x" });
    const insert = (giver: string, bizId: number | null, id = cn.id) =>
      t.db.execute(
        "INSERT INTO invoice_donations (credit_note_id, giver, giver_business_id) VALUES (?, ?, ?)",
        [id, giver, bizId],
      );
    await expect(insert("friend", null)).rejects.toThrow();
    await expect(insert("business", null)).rejects.toThrow();
    await expect(insert("personal", biz.id)).rejects.toThrow();
    await expect(insert("business", 99999)).rejects.toThrow();
    await expect(insert("personal", null, 99999)).rejects.toThrow();
    await insert("personal", null);
    await expect(insert("personal", null)).rejects.toThrow(); // primary key

    const bank = await account("Checking", "ASSET");
    const supplies = await account("Supplies", "EXPENSE");
    const spend = await txn("2026-04-01", supplies, bank, 700);
    await t.db.execute(
      "INSERT INTO donation_expenses (credit_note_id, transaction_id) VALUES (?, ?)",
      [cn.id, spend],
    );
    await expect(
      t.db.execute("INSERT INTO donation_expenses (credit_note_id, transaction_id) VALUES (?, ?)", [
        cn.id,
        spend,
      ]),
    ).rejects.toThrow();
    // The credit_reason CHECK is untouched: "donation" is never a stored value.
    await expect(
      t.db.execute("UPDATE invoices SET credit_reason = 'donation' WHERE id = ?", [cn.id]),
    ).rejects.toThrow();

    // Deleting the transaction removes its link; deleting the credit note removes the donation.
    await repos.ledger.deleteTransaction(spend);
    expect(await count("donation_expenses")).toBe(0);
    const spend2 = await txn("2026-04-02", supplies, bank, 300);
    await linkDonationExpense(repos, cn.id, spend2);
    await t.db.execute("DELETE FROM invoice_lines WHERE invoice_id = ?", [cn.id]);
    await t.db.execute("DELETE FROM invoices WHERE id = ?", [cn.id]);
    expect(await count("invoice_donations")).toBe(0);
    expect(await count("donation_expenses")).toBe(0);
  });

  it("upgrades a version-27 book with invoices", async () => {
    t.close();
    t = openTestDb({ upToVersion: 27 });
    repos = t.repos;
    expect(await tables()).not.toContain("invoice_donations");
    const b = (await t.db.execute("INSERT INTO businesses (name) VALUES ('Old Co')")).lastInsertId;
    const c = (
      await t.db.execute("INSERT INTO customers (business_id, name) VALUES (?, 'Old Client')", [b])
    ).lastInsertId;
    const i = (
      await t.db.execute(
        "INSERT INTO invoices (business_id, customer_id, number, status, issue_date, total_cents) VALUES (?, ?, 'OLD1', 'sent', '2026-01-05', 4000)",
        [b, c],
      )
    ).lastInsertId;
    await t.db.execute(
      "INSERT INTO invoices (business_id, customer_id, kind, number, status, issue_date, total_cents, credits_invoice_id, credit_reason) VALUES (?, ?, 'credit_note', 'OLDC1', 'sent', '2026-01-06', 1000, ?, 'write_off')",
      [b, c, i],
    );
    const before = await t.db.select<Record<string, unknown>>("SELECT * FROM invoices ORDER BY id");
    t.applyRemainingMigrations();
    expect(await tables()).toEqual(
      expect.arrayContaining(["invoice_donations", "donation_expenses"]),
    );
    expect(await t.db.select("SELECT * FROM invoices ORDER BY id")).toEqual(before);
    const detail = await getInvoiceDetail(repos, i);
    expect(detail).toMatchObject({ credited_cents: 1000, donated_cents: 0, balance_cents: 3000 });
    expect(detail?.credit_notes[0]).toMatchObject({ credit_reason: "write_off", donation: null });
  });
});

// ---------------------------------------------------------------- AC2

describe("donateInvoice", () => {
  it("donates part of an invoice; the rest can still be paid", async () => {
    const inv = await issued([hourly(8000, 1000), item(2000)]);
    const before = await counts();
    const cn = await donateInvoice(repos, inv.id, {
      amount_cents: 4000,
      giver: "personal",
      issue_date: "2026-03-20",
    });
    expect(cn).toMatchObject({
      kind: "credit_note",
      status: "sent",
      credits_invoice_id: inv.id,
      credit_reason: "donation",
      total_cents: 4000,
      issue_date: "2026-03-20",
    });
    expect(cn.number).not.toBeNull();
    expect(cn.lines.map((l) => l.description)).toEqual(["Donated services"]);
    const stored = await t.db.select<{ credit_reason: string }>(
      "SELECT credit_reason FROM invoices WHERE id = ?",
      [cn.id],
    );
    expect(stored[0].credit_reason).toBe("credit");

    const after = await getInvoiceDetail(repos, inv.id);
    expect(after).toMatchObject({
      total_cents: 10000,
      credited_cents: 4000,
      donated_cents: 4000,
      balance_cents: 6000,
    });
    expect(after?.display_status).not.toBe("paid");
    expect(after?.credit_notes).toHaveLength(1);
    expect(after?.credit_notes[0]).toMatchObject({
      id: cn.id,
      credit_reason: "donation",
      donation: { giver: "personal", giver_business_id: null },
    });
    // Record only: no ledger rows.
    expect(await counts()).toEqual({
      ...before,
      invoices: before.invoices + 1,
      invoice_donations: before.invoice_donations + 1,
    });

    await recordManualPayment(repos, inv.id, { amount_cents: 6000, paid_date: "2026-04-01" });
    const paid = await getInvoiceDetail(repos, inv.id);
    expect(paid).toMatchObject({ balance_cents: 0, display_status: "paid", donated_cents: 4000 });

    const rows = await listInvoices(repos, { business_id: biz.id });
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get(inv.id)).toMatchObject({ donated_cents: 4000, credited_cents: 4000 });
    expect(byId.get(cn.id)).toMatchObject({ credit_reason: "donation", donated_cents: 0 });
  });

  it("donates the whole balance as a business, with ordinary credits kept apart", async () => {
    const inv = await issued([item(9000)]);
    const credit = await createCreditNote(repos, inv.id, {
      amount_cents: 1000,
      description: "Fix",
    });
    const cn = await donateInvoice(repos, inv.id, {
      amount_cents: 8000,
      giver: "business",
      giver_business_id: other.id,
      description: "Pro bono site work",
      issue_date: "2026-05-01",
    });
    expect(cn.lines[0].description).toBe("Pro bono site work");
    const after = await getInvoiceDetail(repos, inv.id);
    expect(after).toMatchObject({
      credited_cents: 9000,
      donated_cents: 8000,
      balance_cents: 0,
      display_status: "paid",
    });
    expect(after?.credit_notes.map((n) => [n.id, n.credit_reason, n.donation])).toEqual([
      [credit.id, "credit", null],
      [cn.id, "donation", { giver: "business", giver_business_id: other.id }],
    ]);
    const self = await getInvoiceDetail(repos, cn.id);
    expect(self).toMatchObject({ credit_reason: "donation", balance_cents: 0, donated_cents: 0 });
  });
});

// ---------------------------------------------------------------- AC3

describe("donateInvoice validation", () => {
  it("rejects every invalid input and writes nothing", async () => {
    const inv = await issued([item(5000)]);
    const draft = await createDraft(repos, {
      business_id: biz.id,
      customer_id: harbor.id,
      lines: [item(1000)],
    });
    const voided = await issued([item(3000)]);
    await voidInvoice(repos, voided.id, "entered twice");
    const credit = await createCreditNote(repos, inv.id, { amount_cents: 500, description: "c" });
    const before = await counts();

    const ok = { amount_cents: 1000, giver: "personal" as const, issue_date: "2026-04-01" };
    const cases: [number, Parameters<typeof donateInvoice>[2]][] = [
      [draft.id, ok],
      [voided.id, ok],
      [credit.id, ok],
      [99999, ok],
      [inv.id, { ...ok, amount_cents: 0 }],
      [inv.id, { ...ok, amount_cents: -5 }],
      [inv.id, { ...ok, amount_cents: 10.5 }],
      [inv.id, { ...ok, amount_cents: 4501 }],
      [inv.id, { ...ok, giver: "business" }],
      [inv.id, { ...ok, giver: "business", giver_business_id: 99999 }],
      [inv.id, { ...ok, giver: "personal", giver_business_id: biz.id }],
      [inv.id, { ...ok, giver: "friend" as never }],
      [inv.id, { ...ok, issue_date: "2026-13-40" }],
      [inv.id, { ...ok, issue_date: "April 1" }],
      [inv.id, { ...ok, description: "   " }],
    ];
    for (const [id, input] of cases) {
      await expect(donateInvoice(repos, id, input), JSON.stringify(input)).rejects.toBeInstanceOf(
        ValidationError,
      );
    }
    expect(await counts()).toEqual(before);
    expect(await getInvoiceDetail(repos, inv.id)).toMatchObject({ balance_cents: 4500 });
  });
});

// ---------------------------------------------------------------- AC4

describe("tax isolation", () => {
  it("leaves the ledger, cash-basis tax and Schedule A alone; accrual drops like a credit", async () => {
    const bank = await account("Operating", "ASSET");
    await setBusinessAccounts(repos, biz.id, [bank]);
    const sales = await account("Sales", "INCOME");
    const gifts = await account("Gifts", "EXPENSE");
    const [charity] = await t.db.select<{ id: number }>(
      "SELECT id FROM tax_lines WHERE code = 'SCH_A_CHARITY_CASH'",
    );
    await repos.taxLines.setAccountTaxLine(gifts, charity.id);
    await txn("2026-01-15", bank, sales, 70000);
    await txn("2026-02-15", gifts, bank, 1500);
    const inv = await issued([hourly(5000, 4000)], "2026-03-01");

    const year = 2026;
    const snapshot = async () => ({
      counts: { t: await count("transactions"), s: await count("splits") },
      cash: await businessTaxReport(repos, biz.id, { year, basis: "cash" }),
      accrual: await businessTaxReport(repos, biz.id, { year, basis: "accrual" }),
      txf: await buildTxfExport(repos, {
        tax_year: year,
        mode: "detail",
        generated_on: "2026-12-31",
      }),
    });
    const gross = (r: BusinessTaxReport) =>
      r.lines.find((l) => l.line_key === "schedule_c.gross_receipts")?.total_cents ?? 0;
    const nonGross = (r: BusinessTaxReport) =>
      r.lines.filter((l) => l.line_key !== "schedule_c.gross_receipts");

    const before = await snapshot();
    expect(Math.abs(before.txf.total_cents_by_code.SCH_A_CHARITY_CASH)).toBe(1500);
    const cn = await donateInvoice(repos, inv.id, {
      amount_cents: 7000,
      giver: "business",
      giver_business_id: biz.id,
      issue_date: "2026-06-01",
    });
    const after = await snapshot();
    expect(after.counts).toEqual(before.counts);
    expect(after.cash).toEqual(before.cash);
    expect(after.txf).toEqual(before.txf);
    expect(gross(after.accrual)).toBe(gross(before.accrual) - 7000);
    expect(nonGross(after.accrual)).toEqual(nonGross(before.accrual));
    expect(after.accrual.unassigned).toEqual(before.accrual.unassigned);

    // Same accrual effect as an ordinary credit note of that amount on that date.
    await voidInvoice(repos, cn.id, "redo as credit");
    expect(gross(await businessTaxReport(repos, biz.id, { year, basis: "accrual" }))).toBe(
      gross(before.accrual),
    );
    await repos.withTransaction((tx) =>
      issueWriteOffInTransaction(tx, inv.id, 7000, "Credit", "2026-06-01"),
    );
    const credited = await businessTaxReport(repos, biz.id, { year, basis: "accrual" });
    expect(credited.lines).toEqual(after.accrual.lines);
  });
});

// ---------------------------------------------------------------- AC5, AC6

describe("void and out-of-pocket expenses", () => {
  let bank: number;
  let card: number;
  let supplies: number;
  let payee: number;

  beforeEach(async () => {
    bank = await account("Checking", "ASSET");
    card = await account("Card", "LIABILITY");
    supplies = await account("Supplies", "EXPENSE");
    payee = (await t.db.execute("INSERT INTO payees (name) VALUES ('Corner Hardware')"))
      .lastInsertId;
  });

  it("voiding a donation removes it from donated_cents and the report", async () => {
    const inv = await issued([hourly(2000, 3000)], "2026-02-01");
    const cn = await donateInvoice(repos, inv.id, {
      amount_cents: 6000,
      giver: "personal",
      issue_date: "2026-02-10",
    });
    const spend = await txn("2026-02-11", supplies, bank, 800);
    await linkDonationExpense(repos, cn.id, spend);
    const live = await inKindGivingReport(repos, { business_id: biz.id, year: 2026 });
    expect(live.totals).toMatchObject({
      donation_count: 1,
      donated_cents: 6000,
      hours_milli: 2000,
    });

    await voidInvoice(repos, cn.id, "changed my mind");
    expect(await getInvoiceDetail(repos, inv.id)).toMatchObject({
      credited_cents: 0,
      donated_cents: 0,
      balance_cents: 6000,
    });
    const report = await inKindGivingReport(repos, { business_id: biz.id, year: 2026 });
    expect(report.rows).toEqual([]);
    expect(report.donations).toEqual([]);
    expect(report.totals).toEqual({
      donation_count: 0,
      donated_cents: 0,
      hours_milli: 0,
      personal_cents: 0,
      business_cents: 0,
      out_of_pocket_cents: 0,
    });
    const spend2 = await txn("2026-02-12", supplies, bank, 100);
    await expect(linkDonationExpense(repos, cn.id, spend2)).rejects.toBeInstanceOf(ValidationError);
  });

  it("links, lists and unlinks transactions; rejects duplicates and bad ids", async () => {
    const inv = await issued([item(20000)], "2026-05-01");
    const cn = await donateInvoice(repos, inv.id, {
      amount_cents: 20000,
      giver: "personal",
      issue_date: "2026-05-02",
    });
    const fromBank = await txn("2026-05-03", supplies, bank, 2500, {
      payee_id: payee,
      memo: "Paint and brushes",
    });
    const fromCard = await txn("2026-05-04", supplies, card, 1299);
    const before = await counts();

    expect(await listDonationExpenses(repos, cn.id)).toEqual([]);
    await linkDonationExpense(repos, cn.id, fromCard);
    const listed = await linkDonationExpense(repos, cn.id, fromBank);
    expect(listed).toEqual([
      {
        transaction_id: fromBank,
        date: "2026-05-03",
        payee_name: "Corner Hardware",
        memo: "Paint and brushes",
        amount_cents: 2500,
      },
      {
        transaction_id: fromCard,
        date: "2026-05-04",
        payee_name: null,
        memo: null,
        amount_cents: 1299,
      },
    ]);
    expect(await listDonationExpenses(repos, cn.id)).toEqual(listed);

    await expect(linkDonationExpense(repos, cn.id, fromBank)).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(linkDonationExpense(repos, cn.id, 99999)).rejects.toBeInstanceOf(ValidationError);
    const plain = await createCreditNote(repos, (await issued([item(100)])).id, {
      amount_cents: 100,
      description: "c",
    });
    await expect(linkDonationExpense(repos, plain.id, fromBank)).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(listDonationExpenses(repos, plain.id)).rejects.toBeInstanceOf(ValidationError);

    const report = await inKindGivingReport(repos, { business_id: biz.id, year: 2026 });
    expect(report.rows[0].out_of_pocket_cents).toBe(3799);
    expect(report.donations[0]).toMatchObject({ expense_count: 2, out_of_pocket_cents: 3799 });

    expect(await unlinkDonationExpense(repos, cn.id, fromCard)).toHaveLength(1);
    await expect(unlinkDonationExpense(repos, cn.id, fromCard)).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect((await listDonationExpenses(repos, cn.id)).map((e) => e.transaction_id)).toEqual([
      fromBank,
    ]);
    // Links never touch the ledger.
    const after = await counts();
    expect([after.transactions, after.splits]).toEqual([before.transactions, before.splits]);
  });
});

// ---------------------------------------------------------------- AC7

describe("inKindGivingReport", () => {
  it("groups a year's donations by nonprofit with hours once per invoice, giver split and totals", async () => {
    const bank = await account("Checking", "ASSET");
    const supplies = await account("Supplies", "EXPENSE");
    const donate = (
      invoiceId: number,
      amount: number,
      date: string,
      giver: "personal" | "business" = "personal",
    ) =>
      donateInvoice(repos, invoiceId, {
        amount_cents: amount,
        giver,
        giver_business_id: giver === "business" ? biz.id : null,
        issue_date: date,
      });

    // Harbor: one invoice, two partial donations (hours 10 + 2.5, item line ignored).
    const a1 = await issued([hourly(10000, 5000), hourly(2500, 5000), item(2000)], "2026-02-01");
    await donate(a1.id, 10000, "2026-03-01");
    await donate(a1.id, 20000, "2026-04-01", "business");
    // Harbor: a voided donation does not count.
    const a2 = await issued([hourly(1000, 4000)], "2026-07-01");
    const a2cn = await donate(a2.id, 3000, "2026-07-02");
    await voidInvoice(repos, a2cn.id, "mistake");
    // River: full donation with an out-of-pocket expense.
    const b1 = await issued([hourly(4000, 7500)], "2026-05-01", river);
    const b1cn = await donate(b1.id, 30000, "2026-05-15");
    await linkDonationExpense(repos, b1cn.id, await txn("2026-05-16", supplies, bank, 2500));
    // River: a 2025 invoice donated in 2026 counts in 2026 (dated by the credit note).
    const b4 = await issued([hourly(2000, 5000)], "2025-12-20", river);
    await donate(b4.id, 10000, "2026-01-10");
    // River: a 2025 donation shows only in 2025.
    const b2 = await issued([hourly(3000, 6000)], "2025-11-01", river);
    await donate(b2.id, 18000, "2025-12-01");
    // River: the donated invoice was later voided, so its donation does not count.
    const b3 = await issued([hourly(6000, 5000)], "2026-06-01", river);
    await donate(b3.id, 5000, "2026-06-10");
    await voidInvoice(repos, b3.id, "wrong customer");
    // Another business's donation is not in this business's report.
    const elsewhere = await createCustomer(repos, { business_id: other.id, name: "Food Pantry" });
    const o1 = await issued([hourly(1000, 1000)], "2026-03-03", elsewhere, other);
    await donate(o1.id, 1000, "2026-03-04");

    const r = await inKindGivingReport(repos, { business_id: biz.id, year: 2026 });
    expect(r).toMatchObject({ business_id: biz.id, year: 2026 });
    expect(r.rows).toEqual([
      {
        customer_id: harbor.id,
        customer_name: "Harbor Shelter",
        donation_count: 2,
        donated_cents: 30000,
        hours_milli: 12500,
        personal_cents: 10000,
        business_cents: 20000,
        out_of_pocket_cents: 0,
      },
      {
        customer_id: river.id,
        customer_name: "River Literacy",
        donation_count: 2,
        donated_cents: 40000,
        hours_milli: 6000,
        personal_cents: 40000,
        business_cents: 0,
        out_of_pocket_cents: 2500,
      },
    ]);
    expect(r.totals).toEqual({
      donation_count: 4,
      donated_cents: 70000,
      hours_milli: 18500,
      personal_cents: 50000,
      business_cents: 20000,
      out_of_pocket_cents: 2500,
    });
    expect(
      r.donations.map((d) => [
        d.issue_date,
        d.invoice_number,
        d.giver,
        d.amount_cents,
        d.expense_count,
      ]),
    ).toEqual([
      ["2026-01-10", b4.number, "personal", 10000, 0],
      ["2026-03-01", a1.number, "personal", 10000, 0],
      ["2026-04-01", a1.number, "business", 20000, 0],
      ["2026-05-15", b1.number, "personal", 30000, 1],
    ]);
    expect(r.donations.every((d) => d.credit_note_number !== null)).toBe(true);
    expect(r.donations[2].giver_business_id).toBe(biz.id);

    const last = await inKindGivingReport(repos, { business_id: biz.id, year: 2025 });
    expect(last.rows).toEqual([
      expect.objectContaining({
        customer_id: river.id,
        donation_count: 1,
        donated_cents: 18000,
        hours_milli: 3000,
        personal_cents: 18000,
      }),
    ]);
    expect((await inKindGivingReport(repos, { business_id: other.id, year: 2026 })).rows).toEqual([
      expect.objectContaining({ customer_name: "Food Pantry", donated_cents: 1000 }),
    ]);

    await expect(
      inKindGivingReport(repos, { business_id: 99999, year: 2026 }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      inKindGivingReport(repos, { business_id: biz.id, year: 26.5 }),
    ).rejects.toBeInstanceOf(ValidationError);

    const table = inKindGivingReportTable(r);
    expect(table.sheetName).toBe("In-kind giving");
    expect(table.headers).toEqual([
      "Customer",
      "Donations",
      "Hours",
      "Personal",
      "Business",
      "Donated value",
      "Out-of-pocket",
    ]);
    expect(table.rows).toHaveLength(3);
    expect(table.rows[2].cells).toEqual([
      { kind: "text", value: "Total" },
      { kind: "integer", value: 4 },
      { kind: "text", value: "18.5" },
      { kind: "cents", amountCents: 50000 },
      { kind: "cents", amountCents: 20000 },
      { kind: "cents", amountCents: 70000 },
      { kind: "cents", amountCents: 2500 },
    ]);
  });

  it("formats thousandths of an hour", () => {
    expect([0, 1000, 7500, 12345, 250].map(formatHoursMilli)).toEqual([
      "0",
      "1",
      "7.5",
      "12.345",
      "0.25",
    ]);
  });
});
