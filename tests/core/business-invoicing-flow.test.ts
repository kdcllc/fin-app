import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ValidationError,
  agingReport,
  commitTrackerImport,
  confirmMatch,
  createBusiness,
  createCreditNote,
  createCustomer,
  createDraft,
  customerBalances,
  deleteInvoicePayment,
  expandHourlyLines,
  getBusiness,
  getInvoiceDetail,
  issueInvoice,
  linkPaymentToDeposit,
  listInvoicePaymentsWithDeposits,
  listInvoices,
  planTrackerImport,
  receivablesSummary,
  recordManualPayment,
  setDepositAccounts,
  suggestDepositMatches,
  unlinkPayment,
  voidInvoice,
  writeOffInvoice,
  type Business,
  type Customer,
  type Repositories,
  type TrackerCell,
  type TrackerSheet,
  type TrackerWorkbook,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let repos: Repositories;
let biz: Business;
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

/** A ledger deposit into the checking account, created through the core ledger API. */
async function ledgerDeposit(date: string, cents: number, payee?: string): Promise<number> {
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

beforeEach(async () => {
  t = openTestDb();
  repos = t.repos;
  checking = await account("Biz Checking", "ASSET", "root_asset");
  income = await account("Consulting Income", "INCOME", "root_income");
});
afterEach(() => t.close());

// ------------------------------------------------------------------ weekly invoicing

describe("weekly invoicing, one deposit paying two invoices, and an unpaid invoice", () => {
  let acme: Customer;
  const issued: { id: number; number: string; cents: number }[] = [];

  /** Mon-Fri weeks ending the Sunday before the Monday issue date; `hoursMilli` per weekday. */
  async function weeklyInvoice(week: number, hoursMilli: number) {
    const start = new Date(Date.UTC(2025, 1, 24 + 7 * week)); // Mon 2025-02-24 + 7w
    const iso = (offset: number) =>
      new Date(start.getTime() + offset * 86_400_000).toISOString().slice(0, 10);
    const lines = expandHourlyLines(
      iso(0),
      iso(6),
      20000,
      { mon: hoursMilli, tue: hoursMilli, wed: hoursMilli, thu: hoursMilli, fri: hoursMilli },
      "Consulting",
    );
    const draft = await createDraft(repos, {
      business_id: biz.id,
      customer_id: acme.id,
      period_start: iso(0),
      period_end: iso(6),
      lines,
    });
    const detail = await issueInvoice(repos, draft.id, { issueDate: iso(7) });
    issued.push({ id: detail.id, number: detail.number as string, cents: detail.total_cents });
    return detail;
  }

  beforeEach(async () => {
    issued.length = 0;
    biz = await createBusiness(repos, { name: "Acme Consulting", payment_terms_days: 30 });
    await setDepositAccounts(repos, biz.id, [checking]);
    acme = await createCustomer(repos, {
      business_id: biz.id,
      name: "Acme Corp",
      default_rate_cents: 20000,
      payment_terms_days: 14,
      payer_match: "ACME",
    });
    await weeklyInvoice(0, 2000); // 10h  = $2,000
    await weeklyInvoice(1, 1000); //  5h  = $1,000
    await weeklyInvoice(2, 1500); // 7.5h = $1,500
    await weeklyInvoice(3, 800); //  4h  =   $800
  });

  it("issues four weekly invoices from hourly lines with 14-day terms and sequential numbers", async () => {
    expect(issued.map((i) => i.cents)).toEqual([200000, 100000, 150000, 80000]);
    const numbers = issued.map((i) => i.number);
    expect(numbers).toEqual(["20250001", "20250002", "20250003", "20250004"]);
    const detail = (await getInvoiceDetail(repos, issued[0].id))!;
    expect(detail).toMatchObject({
      status: "sent",
      issue_date: "2025-03-03",
      due_date: "2025-03-17",
      hourly_rate_cents: 20000,
    });
    expect(detail.lines.filter((l) => l.quantity_milli > 0)).toHaveLength(5);
  });

  it("matches one deposit to one invoice and one deposit to two invoices, leaving the last overdue", async () => {
    const d1 = await ledgerDeposit("2025-03-20", 200000, "ACME CORP ACH");
    const d2 = await ledgerDeposit("2025-04-02", 250000, "ACME CORP ACH");

    const before = await receivablesSummary(repos, biz.id, "2025-04-17");
    expect(before).toMatchObject({
      open_count: 4,
      open_cents: 530000,
      unmatched_deposit_count: 2,
      unmatched_deposit_cents: 450000,
    });

    const suggestions = await suggestDepositMatches(repos, biz.id);
    expect(suggestions).toEqual([
      {
        transaction_id: d1,
        allocations: [{ invoice_id: issued[0].id, amount_cents: 200000 }],
        rule: "exact",
        confidence: "high",
      },
      {
        transaction_id: d2,
        allocations: [
          { invoice_id: issued[1].id, amount_cents: 100000 },
          { invoice_id: issued[2].id, amount_cents: 150000 },
        ],
        rule: "combination",
        confidence: "medium",
      },
    ]);

    for (const suggestion of suggestions) await confirmMatch(repos, suggestion);

    // invoices 1-3 are paid, invoice 4 stays open and (clock is far past 2025) overdue
    const list = await listInvoices(repos, { business_id: biz.id });
    const byNumber = new Map(list.map((i) => [i.number, i]));
    expect(byNumber.get(issued[0].number)).toMatchObject({
      display_status: "paid",
      balance_cents: 0,
    });
    expect(byNumber.get(issued[1].number)).toMatchObject({
      display_status: "paid",
      balance_cents: 0,
    });
    expect(byNumber.get(issued[2].number)).toMatchObject({
      display_status: "paid",
      balance_cents: 0,
    });
    expect(byNumber.get(issued[3].number)).toMatchObject({
      display_status: "overdue",
      balance_cents: 80000,
      paid_cents: 0,
    });

    // the shared deposit is linked once per invoice with the deposit's own date
    const p2 = await listInvoicePaymentsWithDeposits(repos, issued[1].id);
    const p3 = await listInvoicePaymentsWithDeposits(repos, issued[2].id);
    expect(p2).toHaveLength(1);
    expect(p3).toHaveLength(1);
    expect(p2[0]).toMatchObject({
      transaction_id: d2,
      amount_cents: 100000,
      paid_date: "2025-04-02",
    });
    expect(p3[0]).toMatchObject({
      transaction_id: d2,
      amount_cents: 150000,
      paid_date: "2025-04-02",
    });

    // receivables: only invoice 4 is open, in the 1-30 bucket, no deposits left unmatched
    const summary = await receivablesSummary(repos, biz.id, "2025-04-17");
    expect(summary).toEqual({
      open_count: 1,
      open_cents: 80000,
      overdue_count: 1,
      overdue_cents: 80000,
      unmatched_deposit_count: 0,
      unmatched_deposit_cents: 0,
      unlinked_payment_count: 0,
      unlinked_payment_cents: 0,
    });
    const aging = await agingReport(repos, biz.id, "2025-04-17");
    expect(aging.totals).toEqual({ current: 0, "1-30": 80000, "31-60": 0, "61-90": 0, "90+": 0 });
    expect(aging.customers).toHaveLength(1);
    expect(aging.customers[0]).toMatchObject({ customer_name: "Acme Corp", total_cents: 80000 });

    expect(await customerBalances(repos, biz.id, "2025-04-17")).toEqual([
      {
        customer_id: acme.id,
        customer_name: "Acme Corp",
        invoiced_cents: 530000,
        credited_cents: 0,
        paid_cents: 450000,
        open_cents: 80000,
        overdue_cents: 80000,
        oldest_open_issue_date: "2025-03-24",
      },
    ]);

    // the matched deposits are not suggested again
    expect(await suggestDepositMatches(repos, biz.id)).toEqual([]);
  });

  it("does not let a confirmed deposit be spent twice", async () => {
    await ledgerDeposit("2025-03-20", 200000, "ACME CORP ACH");
    const [suggestion] = await suggestDepositMatches(repos, biz.id);
    await confirmMatch(repos, suggestion);
    await expect(confirmMatch(repos, suggestion)).rejects.toThrow(ValidationError);
    expect(await listInvoicePaymentsWithDeposits(repos, issued[0].id)).toHaveLength(1);
  });
});

// ------------------------------------------------------------------ tracker backfill

type V = string | number | null | { date: string } | { f: string; v?: number };

function trackerSheet(name: string, rows: V[][]): TrackerSheet {
  const cells: TrackerCell[] = [];
  rows.forEach((row, r) =>
    row.forEach((v, c) => {
      if (v === null) return;
      const base = { row: r, col: c };
      if (typeof v === "string") {
        cells.push({ ...base, kind: "string", text: v, isoDate: null, formula: null });
      } else if (typeof v === "number") {
        cells.push({ ...base, kind: "number", text: String(v), isoDate: null, formula: null });
      } else if ("date" in v) {
        cells.push({ ...base, kind: "date", text: "46000", isoDate: v.date, formula: null });
      } else {
        cells.push({
          ...base,
          kind: "number",
          text: String(v.v ?? 0),
          isoDate: null,
          formula: v.f,
        });
      }
    }),
  );
  return { name, cells };
}

describe("tracker backfill then continue numbering", () => {
  const Y = new Date().getFullYear();
  const d = (iso: string): V => ({ date: iso });
  let cust: Customer;
  let depositA: number;
  let depositB: number;

  // positional columns: date, amount, number, paid date, deposit amount (no header row)
  function workbook(): TrackerWorkbook {
    const sheet = trackerSheet("Invoices", [
      [d("2025-12-15"), 1000, "20250040", d("2026-01-02"), 1000], // previous year -> excluded
      ["2025 YEAR", { f: "SUM(B1:B1)", v: 1000 }],
      [d(`${Y}-01-05`), 1500, `${Y}0049`, d(`${Y}-02-01`), 1500],
      [d(`${Y}-01-12`), 800, `${Y}0050`, d(`${Y}-02-10`), 2000], // two-invoice deposit group
      [d(`${Y}-01-19`), 1200, `${Y}0051`, d(`${Y}-02-10`), null],
      [d(`${Y}-02-02`), 2300, `${Y}0052`, null, null], // unpaid
      [d(`${Y}-02-09`), 700, `${Y}0047`, null, null], // unpaid
      [`${Y} unpaid`, { f: "SUM(B5:B6)", v: 3000 }],
      [`${Y} YEAR`, { f: "SUM(B3:B6)", v: 6500 }],
    ]);
    return { fileSha256: "0".repeat(64), sheets: [sheet] };
  }

  beforeEach(async () => {
    biz = await createBusiness(repos, { name: "Backfill Co", payment_terms_days: 30 });
    cust = await createCustomer(repos, { business_id: biz.id, name: "Globex" });
    await setDepositAccounts(repos, biz.id, [checking]);
    depositA = await ledgerDeposit(`${Y}-02-01`, 150000);
    depositB = await ledgerDeposit(`${Y}-02-10`, 200000);
  });

  it("plans with every cell conserved, summaries surfaced, and deposits proposed per group", async () => {
    const wb = workbook();
    const plan = await planTrackerImport(repos, wb, {
      business_id: biz.id,
      customer_id: cust.id,
      year: Y,
    });
    expect(plan.rows.map((r) => r.status)).toEqual([
      "excluded_year",
      "new",
      "new",
      "new",
      "new",
      "new",
    ]);
    expect(plan.unparsed_cells.every((c) => c.reason === "summary_row")).toBe(true);
    expect(plan.unparsed_cells).toHaveLength(6);

    // cell conservation: each cell is in exactly one place (row field, header or unparsed)
    const sheet = wb.sheets[0];
    const planRows = new Set(plan.rows.map((r) => r.row));
    const surfaced = new Map<string, number>();
    for (const c of [...plan.unparsed_cells, ...plan.header_cells]) {
      const key = `${c.row}:${c.col}`;
      surfaced.set(key, (surfaced.get(key) ?? 0) + 1);
    }
    for (const cell of sheet.cells) {
      const inRow = planRows.has(cell.row) ? 1 : 0;
      const inSurfaced = surfaced.get(`${cell.row}:${cell.col}`) ?? 0;
      expect(inRow + inSurfaced, `cell ${cell.row}:${cell.col}`).toBe(1);
    }

    expect(plan.groups).toHaveLength(2);
    const [single, pair] = plan.groups;
    expect(single).toMatchObject({
      paid_date: `${Y}-02-01`,
      invoices_sum_cents: 150000,
      mismatch: false,
      proposed_transaction_id: depositA,
    });
    expect(pair).toMatchObject({
      paid_date: `${Y}-02-10`,
      invoices_sum_cents: 200000,
      deposit_cents: 200000,
      mismatch: false,
      proposed_transaction_id: depositB,
    });
    expect(pair.row_refs).toHaveLength(2);
  });

  it("commits invoices and payments, continues the sequence, and a re-commit imports nothing", async () => {
    const opts = { business_id: biz.id, customer_id: cust.id, year: Y };
    const plan = await planTrackerImport(repos, workbook(), opts);
    const result = await commitTrackerImport(repos, plan);
    expect(result).toEqual({
      imported: 5,
      duplicates: 0,
      payments_linked: 3,
      payments_unlinked: 0,
      next_seq: 53,
    });
    expect((await getBusiness(repos, biz.id))!.next_seq).toBe(53);

    const all = await listInvoices(repos, { business_id: biz.id });
    expect(all.map((i) => i.number).sort()).toEqual([
      `${Y}0047`,
      `${Y}0049`,
      `${Y}0050`,
      `${Y}0051`,
      `${Y}0052`,
    ]);
    const status = (n: string) => all.find((i) => i.number === n)!.display_status;
    expect(status(`${Y}0049`)).toBe("paid");
    expect(status(`${Y}0050`)).toBe("paid");
    expect(status(`${Y}0051`)).toBe("paid");
    expect(status(`${Y}0052`)).not.toBe("paid");

    // the two-invoice group shares ledger deposit B; deposit A is linked once
    const pair = all.filter((i) => [`${Y}0050`, `${Y}0051`].includes(i.number as string));
    for (const inv of pair) {
      const payments = await listInvoicePaymentsWithDeposits(repos, inv.id);
      expect(payments.map((p) => p.transaction_id)).toEqual([depositB]);
    }
    const summary = await receivablesSummary(repos, biz.id, `${Y}-12-31`);
    expect(summary).toMatchObject({
      open_count: 2,
      open_cents: 300000,
      overdue_count: 2,
      unmatched_deposit_count: 0,
      unlinked_payment_count: 0,
    });

    // the next issued invoice continues after the highest imported number
    const draft = await createDraft(repos, {
      business_id: biz.id,
      customer_id: cust.id,
      lines: [
        { kind: "item", description: "Next job", quantity_milli: 1000, unit_price_cents: 5000 },
      ],
    });
    const next = await issueInvoice(repos, draft.id, { issueDate: `${Y}-06-01` });
    expect(next.number).toBe(`${Y}0053`);

    // re-planning marks everything duplicate; committing again (old or fresh plan) imports 0
    const again = await planTrackerImport(repos, workbook(), opts);
    expect(again.rows.filter((r) => r.status === "duplicate")).toHaveLength(5);
    expect(await commitTrackerImport(repos, again)).toMatchObject({ imported: 0, duplicates: 5 });
    expect(await commitTrackerImport(repos, plan)).toMatchObject({ imported: 0, duplicates: 5 });
    expect(await listInvoices(repos, { business_id: biz.id })).toHaveLength(6);
    const paymentRows = await t.db.select<{ n: number }>(
      "SELECT COUNT(*) AS n FROM invoice_payments",
    );
    expect(paymentRows[0].n).toBe(3);
  });
});

// ------------------------------------------------------------------ credit / write-off / void

describe("credit notes, write-offs and voiding", () => {
  let cust: Customer;

  async function issue(cents: number, date = "2025-05-01") {
    const draft = await createDraft(repos, {
      business_id: biz.id,
      customer_id: cust.id,
      lines: [{ kind: "item", description: "Work", quantity_milli: 1000, unit_price_cents: cents }],
    });
    return issueInvoice(repos, draft.id, { issueDate: date });
  }

  beforeEach(async () => {
    biz = await createBusiness(repos, { name: "Credit Co", payment_terms_days: 30 });
    cust = await createCustomer(repos, { business_id: biz.id, name: "Initech" });
    await setDepositAccounts(repos, biz.id, [checking]);
  });

  it("a credit note reduces the balance and a write-off of the rest moves the invoice to paid", async () => {
    const inv = await issue(100000);
    const credit = await createCreditNote(repos, inv.id, {
      amount_cents: 30000,
      description: "Goodwill",
    });
    expect(credit).toMatchObject({ kind: "credit_note", total_cents: 30000 });
    let detail = (await getInvoiceDetail(repos, inv.id))!;
    expect(detail).toMatchObject({ credited_cents: 30000, balance_cents: 70000 });
    expect(detail.display_status).toBe("overdue");
    expect(await receivablesSummary(repos, biz.id, "2025-07-01")).toMatchObject({
      open_count: 1,
      open_cents: 70000,
    });

    await expect(
      createCreditNote(repos, inv.id, { amount_cents: 70001, description: "Too much" }),
    ).rejects.toThrow(ValidationError);

    const writeOff = await writeOffInvoice(repos, inv.id, "Uncollectible");
    expect(writeOff).toMatchObject({ kind: "credit_note", total_cents: 70000 });
    detail = (await getInvoiceDetail(repos, inv.id))!;
    expect(detail).toMatchObject({ credited_cents: 100000, balance_cents: 0, paid_cents: 0 });
    expect(detail.display_status).toBe("paid");
    expect(detail.credit_notes).toHaveLength(2);
    expect(await receivablesSummary(repos, biz.id, "2025-07-01")).toMatchObject({
      open_count: 0,
      open_cents: 0,
      overdue_count: 0,
    });
    expect((await customerBalances(repos, biz.id, "2025-07-01"))[0]).toMatchObject({
      invoiced_cents: 100000,
      credited_cents: 100000,
      open_cents: 0,
      overdue_cents: 0,
    });
  });

  it("a write-off after a partial payment credits only the remainder", async () => {
    const inv = await issue(100000);
    await recordManualPayment(repos, inv.id, { amount_cents: 40000, paid_date: "2025-05-20" });
    const writeOff = await writeOffInvoice(repos, inv.id, "Short pay");
    expect(writeOff.total_cents).toBe(60000);
    expect(await getInvoiceDetail(repos, inv.id)).toMatchObject({
      paid_cents: 40000,
      credited_cents: 60000,
      balance_cents: 0,
      display_status: "paid",
    });
  });

  it("voiding is blocked while a payment is linked, even after unlinking, and allowed once it is deleted", async () => {
    const inv = await issue(50000);
    const txn = await ledgerDeposit("2025-05-10", 50000);
    const payment = await linkPaymentToDeposit(repos, inv.id, txn, 50000);
    expect(await receivablesSummary(repos, biz.id, "2025-07-01")).toMatchObject({
      unmatched_deposit_count: 0,
    });

    await expect(voidInvoice(repos, inv.id, "Entered twice")).rejects.toThrow(/linked payments/);

    // unlink keeps the payment row, so the invoice still has a payment and cannot be voided
    await unlinkPayment(repos, payment.id);
    expect(await receivablesSummary(repos, biz.id, "2025-07-01")).toMatchObject({
      unmatched_deposit_count: 1,
      unmatched_deposit_cents: 50000,
      unlinked_payment_count: 1,
      unlinked_payment_cents: 50000,
    });
    await expect(voidInvoice(repos, inv.id, "Entered twice")).rejects.toThrow(ValidationError);

    await deleteInvoicePayment(repos, payment.id);
    const voided = await voidInvoice(repos, inv.id, "Entered twice");
    expect(voided).toMatchObject({
      status: "void",
      display_status: "void",
      void_reason: "Entered twice",
    });
    expect(await receivablesSummary(repos, biz.id, "2025-07-01")).toMatchObject({
      open_count: 0,
      unlinked_payment_count: 0,
      unmatched_deposit_count: 1,
    });
    // a void invoice can no longer be credited
    await expect(
      createCreditNote(repos, inv.id, { amount_cents: 100, description: "x" }),
    ).rejects.toThrow(ValidationError);
  });
});
