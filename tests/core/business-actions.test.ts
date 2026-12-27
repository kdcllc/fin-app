import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createBusiness,
  createCustomer,
  createDraft,
  createEstimate,
  createTimeEntry,
  getEstimateDetail,
  getInvoiceDetail,
  issueInvoice,
  markEstimateSent,
  type Business,
  type Customer,
  type Repositories,
} from "../../src/core";
import { createAgentToolCatalog } from "../../src/core/agent-tools";
import { createBusinessToolCatalog } from "../../src/core/business/agent-business-tools";
import { executeBusinessAction } from "../../src/core/business/business-actions";
import type {
  BusinessAction,
  BusinessActionKind,
  BusinessActionLine,
  BusinessActionOutcome,
} from "../../src/core/business/business-action-types";
import { openTestDb, type TestDb } from "../support/test-db";

const TODAY = "2026-03-15";

let t: TestDb;
let repos: Repositories;
let biz: Business;
let cust: Customer;

beforeEach(async () => {
  t = openTestDb({ newBook: true, modules: ["business"] });
  repos = t.repos;
  biz = await createBusiness(repos, { name: "Acme", next_seq: 1 });
  cust = await createCustomer(repos, {
    business_id: biz.id,
    name: "Globex",
    external_id: "GLB",
    default_rate_cents: 10000,
  });
});
afterEach(() => t.close());

const line = (cents = 125000, desc = "Consulting"): BusinessActionLine => ({
  kind: "item",
  description: desc,
  quantity_milli: 1000,
  unit_price_cents: cents,
});

async function count(table: string, where = "1=1"): Promise<number> {
  const r = await t.db.select<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`);
  return r[0].n;
}
async function draft(cents = 125000) {
  return createDraft(repos, {
    business_id: biz.id,
    customer_id: cust.id,
    lines: [{ kind: "item", description: "S", quantity_milli: 1000, unit_price_cents: cents }],
  });
}
async function issued(cents = 125000) {
  return issueInvoice(repos, (await draft(cents)).id, { issueDate: "2026-03-01" });
}
const run = (action: BusinessAction) => executeBusinessAction(repos, action, TODAY);
function ok(o: BusinessActionOutcome) {
  if (!o.ok) throw new Error(`expected ok, got: ${o.message}`);
  return o;
}
const b = () => biz.id;

/** Compile-time exhaustive: adding a kind without a fixture fails `tsc`. */
const FIXTURES: Record<BusinessActionKind, () => Promise<void>> = {
  create_customer: async () => {
    const o = ok(
      await run({ kind: "create_customer", businessId: b(), name: "Initech", external_id: "INI" }),
    );
    expect(o.message).toBe("Created customer Initech");
    const rows = await t.db.select<{ external_id: string }>(
      "SELECT external_id FROM customers WHERE id = ?",
      [o.customerId],
    );
    expect(rows[0].external_id).toBe("INI");
  },
  update_customer: async () => {
    const o = ok(
      await run({
        kind: "update_customer",
        businessId: b(),
        customerId: cust.id,
        patch: { default_rate_cents: 12500 },
      }),
    );
    expect(o.customerId).toBe(cust.id);
    expect((await repos.businesses.getCustomer(cust.id))?.default_rate_cents).toBe(12500);
  },
  create_invoice: async () => {
    const o = ok(
      await run({
        kind: "create_invoice",
        businessId: b(),
        customerId: cust.id,
        lines: [line()],
        issue: true,
      }),
    );
    const d = await getInvoiceDetail(repos, o.invoiceId!);
    expect(d?.status).toBe("sent");
    expect(d?.number).toBeTruthy();
    expect(o.message).toBe(`Created invoice ${d?.number} for Globex — $1,250.00`);
  },
  update_invoice_draft: async () => {
    const d = await draft(1000);
    const o = ok(
      await run({
        kind: "update_invoice_draft",
        businessId: b(),
        invoiceId: d.id,
        lines: [line(5000)],
        notes: "hi",
      }),
    );
    const after = await getInvoiceDetail(repos, o.invoiceId!);
    expect(after?.total_cents).toBe(5000);
    expect(after?.notes).toBe("hi");
  },
  issue_invoice: async () => {
    const d = await draft();
    const o = ok(
      await run({ kind: "issue_invoice", businessId: b(), invoiceId: d.id, numberOverride: "X-1" }),
    );
    expect((await getInvoiceDetail(repos, d.id))?.number).toBe("X-1");
    expect(o.message).toContain("X-1");
  },
  mark_invoice_sent: async () => {
    const inv = await issued();
    ok(await run({ kind: "mark_invoice_sent", businessId: b(), invoiceId: inv.id }));
    expect(await count("invoices", `id = ${inv.id} AND sent_at IS NOT NULL`)).toBe(1);
  },
  record_invoice_payment: async () => {
    const inv = await issued();
    const o = ok(
      await run({
        kind: "record_invoice_payment",
        businessId: b(),
        invoiceId: inv.id,
        amount_cents: 50000,
        paid_date: "2026-03-10",
      }),
    );
    expect(o.message).toBe(`Recorded payment of $500.00 on ${inv.number}`);
    expect(await count("invoice_payments", `invoice_id = ${inv.id} AND amount_cents = 50000`)).toBe(
      1,
    );
  },
  void_invoice: async () => {
    const inv = await issued();
    ok(await run({ kind: "void_invoice", businessId: b(), invoiceId: inv.id, reason: "oops" }));
    expect((await getInvoiceDetail(repos, inv.id))?.status).toBe("void");
  },
  delete_invoice: async () => {
    const inv = await issued();
    await t.db.execute(
      "INSERT INTO invoice_documents (invoice_id, kind, archived_path, sha256, version) VALUES (?, 'pdf', '/book/invoices/a.pdf', 'h', 1)",
      [inv.id],
    );
    const o = ok(await run({ kind: "delete_invoice", businessId: b(), invoiceId: inv.id }));
    expect(o.ok && o.deletedDocumentPaths).toEqual(["/book/invoices/a.pdf"]);
    expect(await count("invoices", `id = ${inv.id}`)).toBe(0);
  },
  create_credit_note: async () => {
    const inv = await issued();
    const o = ok(
      await run({
        kind: "create_credit_note",
        businessId: b(),
        invoiceId: inv.id,
        lines: [line(2000), line(500)],
        reason: "Discount",
      }),
    );
    const cn = await getInvoiceDetail(repos, o.invoiceId!);
    expect(cn?.kind).toBe("credit_note");
    expect(cn?.total_cents).toBe(2500);
    expect(cn?.lines[0].description).toBe("Discount");
  },
  donate_invoice: async () => {
    const inv = await issued(30000);
    const account = await repos.accounts.insert({ name: "Spending", kind: "checking" });
    const vendor = await repos.payees.insert({ name: "Litware Licensing" });
    const cost = await repos.payments.insert({
      payee_id: vendor.id,
      account_id: account.id,
      category_id: null,
      date: "2026-03-02",
      amount_cents: 4500,
      memo: null,
      source: "manual",
    });
    const o = ok(
      await run({
        kind: "donate_invoice",
        businessId: b(),
        invoiceId: inv.id,
        amount_cents: 20000,
        giver: "business",
        giverBusinessId: b(),
        expenseTransactionIds: [cost.id],
      }),
    );
    expect(o.message).toMatch(/Donated \$200\.00 .*1 out-of-pocket cost linked/);
    const cn = await getInvoiceDetail(repos, o.invoiceId!);
    expect(cn?.total_cents).toBe(20000);
    expect(cn?.lines[0].description).toBe("Donated services");
    expect(cn?.credit_reason).toBe("donation");
    expect(await repos.donations.listExpenses(o.invoiceId!)).toHaveLength(1);

    // A bad link rolls the whole donation back.
    const before = (await getInvoiceDetail(repos, inv.id))!;
    const failed = await run({
      kind: "donate_invoice",
      businessId: b(),
      invoiceId: inv.id,
      amount_cents: 100,
      giver: "personal",
      giverBusinessId: null,
      expenseTransactionIds: [999999],
    });
    expect(failed.ok).toBe(false);
    expect((await getInvoiceDetail(repos, inv.id))!.credited_cents).toBe(before.credited_cents);
  },
  write_off_invoice: async () => {
    const inv = await issued(30000);
    const o = ok(await run({ kind: "write_off_invoice", businessId: b(), invoiceId: inv.id }));
    const cn = await getInvoiceDetail(repos, o.invoiceId!);
    expect(cn?.total_cents).toBe(30000);
    expect(cn?.lines[0].description).toBe("Written off via assistant");
    expect(cn?.credit_reason).toBe("write_off");
  },
  create_estimate: async () => {
    const o = ok(
      await run({
        kind: "create_estimate",
        businessId: b(),
        customerId: cust.id,
        lines: [line(7000)],
      }),
    );
    const est = await getEstimateDetail(repos, o.estimateId!, TODAY);
    expect(est?.total_cents).toBe(7000);
    expect(est?.issue_date).toBe(TODAY);
  },
  convert_estimate: async () => {
    const est = await createEstimate(repos, {
      business_id: biz.id,
      customer_id: cust.id,
      issue_date: TODAY,
      lines: [{ kind: "item", description: "E", quantity_milli: 1000, unit_price_cents: 9000 }],
    });
    await markEstimateSent(repos, est.id, TODAY);
    const o = ok(await run({ kind: "convert_estimate", businessId: b(), estimateId: est.id }));
    expect((await getInvoiceDetail(repos, o.invoiceId!))?.total_cents).toBe(9000);
    expect((await getEstimateDetail(repos, est.id, TODAY))?.converted_invoice_id).toBe(o.invoiceId);
  },
  log_time: async () => {
    const o = ok(
      await run({
        kind: "log_time",
        businessId: b(),
        customerId: cust.id,
        work_date: "2026-03-02",
        hours_milli: 1500,
        description: "Work",
      }),
    );
    expect(o.message).toContain("1.50 h");
    expect(await count("time_entries", "hours_milli = 1500 AND description = 'Work'")).toBe(1);
  },
  bill_unbilled_time: async () => {
    await createTimeEntry(repos, {
      business_id: biz.id,
      customer_id: cust.id,
      work_date: "2026-03-02",
      hours_milli: 2000,
      description: "A",
    });
    const o = ok(await run({ kind: "bill_unbilled_time", businessId: b(), customerId: cust.id }));
    expect((await getInvoiceDetail(repos, o.invoiceId!))?.total_cents).toBe(20000);
    expect(await count("time_entries", `invoice_id = ${o.invoiceId}`)).toBe(1);
  },
  create_recurring_schedule: async () => {
    const inv = await issued();
    ok(
      await run({
        kind: "create_recurring_schedule",
        businessId: b(),
        sourceInvoiceId: inv.id,
        frequency: "monthly",
        next_run_date: "2026-04-01",
      }),
    );
    expect(await count("recurring_schedules", `source_invoice_id = ${inv.id}`)).toBe(1);
  },
  delete_recurring_schedule: async () => {
    const inv = await issued();
    await t.db.execute(
      `INSERT INTO recurring_schedules (business_id, customer_id, source_invoice_id, frequency, next_run_date)
       VALUES (?, ?, ?, 'monthly', '2026-05-01')`,
      [biz.id, cust.id, inv.id],
    );
    const sid = (await t.db.select<{ id: number }>("SELECT id FROM recurring_schedules"))[0].id;
    ok(await run({ kind: "delete_recurring_schedule", businessId: b(), scheduleId: sid }));
    expect(await count("recurring_schedules")).toBe(0);
  },
  log_reminder: async () => {
    const inv = await issued();
    ok(await run({ kind: "log_reminder", businessId: b(), invoiceId: inv.id, note: "call" }));
    expect(
      await count("invoice_reminders", `invoice_id = ${inv.id} AND reminded_at = '${TODAY}'`),
    ).toBe(1);
  },
};

describe("executeBusinessAction: every kind succeeds with DB effects", () => {
  for (const kind of Object.keys(FIXTURES) as BusinessActionKind[]) {
    it(kind, async () => {
      await FIXTURES[kind]();
    });
  }
  it("covers all 19 kinds", () => {
    expect(Object.keys(FIXTURES)).toHaveLength(19);
  });
});

describe("executeBusinessAction: line taxable flag", () => {
  it("a notes-only update_invoice_draft built by the prepare tool keeps a non-taxable line non-taxable", async () => {
    const d = await createDraft(repos, {
      business_id: biz.id,
      customer_id: cust.id,
      tax_rate_bp: 1000,
      lines: [
        { kind: "item", description: "Tax me", quantity_milli: 1000, unit_price_cents: 10000 },
        {
          kind: "item",
          description: "Exempt",
          quantity_milli: 1000,
          unit_price_cents: 5000,
          taxable: false,
        },
      ],
    });
    const before = await getInvoiceDetail(repos, d.id);
    expect(before?.lines.map((l) => l.taxable)).toEqual([true, false]);
    expect(before?.tax_cents).toBe(1000);
    const tool = createAgentToolCatalog({
      sqlToolEnabled: false,
      moduleTools: createBusinessToolCatalog(),
    }).find((x) => x.spec.name === "prepare_update_invoice_draft")!;
    const res = await tool.run(
      { invoice_id: d.id, notes: "Notes only" },
      { repos, today: TODAY, sqlTool: null },
    );
    if (!res.ok) throw new Error(res.error.message);
    const action = (res.data as { action: BusinessAction }).action;
    ok(await run(action));
    const after = await getInvoiceDetail(repos, d.id);
    expect(after?.notes).toBe("Notes only");
    expect(after?.lines.map((l) => l.taxable)).toEqual([true, false]);
    expect(after?.tax_cents).toBe(1000);
    expect(after?.total_cents).toBe(before?.total_cents);
  });

  it("a prepare_create_invoice taxable:false line reaches the persisted invoice line", async () => {
    await t.db.execute("UPDATE businesses SET default_tax_rate_bp = 1000 WHERE id = ?", [biz.id]);
    const tool = createAgentToolCatalog({
      sqlToolEnabled: false,
      moduleTools: createBusinessToolCatalog(),
    }).find((x) => x.spec.name === "prepare_create_invoice")!;
    const res = await tool.run(
      {
        customer: "Globex",
        period_start: "2026-03-01",
        period_end: "2026-03-14",
        lines: [
          { description: "Exempt", quantity: 1, rate: 50, taxable: false },
          { description: "Normal", quantity: 1, rate: 100 },
        ],
      },
      { repos, today: TODAY, sqlTool: null },
    );
    if (!res.ok) throw new Error(res.error.message);
    const action = (res.data as { action: BusinessAction }).action;
    const o = ok(await run(action));
    const inv = await getInvoiceDetail(repos, (o as { invoiceId: number }).invoiceId);
    expect(inv?.lines.map((l) => l.taxable)).toEqual([false, true]);
    expect(inv?.tax_cents).toBe(1000);
  });

  it("an explicit taxable:false line reaches the created estimate line", async () => {
    const o = ok(
      await run({
        kind: "create_estimate",
        businessId: b(),
        customerId: cust.id,
        lines: [{ ...line(5000, "Exempt"), taxable: false }, line(5000, "Normal")],
      }),
    );
    const est = await getEstimateDetail(repos, (o as { estimateId: number }).estimateId, TODAY);
    expect(est?.lines.map((l) => l.taxable)).toEqual([false, true]);
  });
});

describe("executeBusinessAction: create_invoice from unbilled time", () => {
  async function entry(hours = 2000) {
    return createTimeEntry(repos, {
      business_id: biz.id,
      customer_id: cust.id,
      work_date: "2026-03-02",
      hours_milli: hours,
      description: "A",
    });
  }

  it("lines plus unbilled time land in the same draft", async () => {
    const e = await entry();
    const o = ok(
      await run({
        kind: "create_invoice",
        businessId: b(),
        customerId: cust.id,
        lines: [line(1000)],
        fromUnbilledTime: true,
      }),
    );
    const d = await getInvoiceDetail(repos, o.invoiceId!);
    expect(d?.lines).toHaveLength(2);
    expect(d?.total_cents).toBe(21000);
    expect(await count("invoices")).toBe(1);
    expect(await count("time_entries", `id = ${e.id} AND invoice_id = ${o.invoiceId}`)).toBe(1);
  });

  it("without lines, period and notes are patched onto the billed draft", async () => {
    await entry();
    const o = ok(
      await run({
        kind: "create_invoice",
        businessId: b(),
        customerId: cust.id,
        lines: [],
        fromUnbilledTime: true,
        period_start: "2026-03-01",
        period_end: "2026-03-31",
        notes: "March work",
      }),
    );
    const d = await getInvoiceDetail(repos, o.invoiceId!);
    expect(d?.total_cents).toBe(20000);
    expect(d?.period_start).toBe("2026-03-01");
    expect(d?.period_end).toBe("2026-03-31");
    expect(d?.notes).toBe("March work");
  });

  it("a failure rolls everything back (no invoice, nothing billed)", async () => {
    const o = await run({
      kind: "create_invoice",
      businessId: b(),
      customerId: cust.id,
      lines: [line(1000)],
      fromUnbilledTime: true,
    });
    expect(o).toEqual({ ok: false, message: "no unbilled time" });
    expect(await count("invoices")).toBe(0);
    expect(await count("time_entries", "invoice_id IS NOT NULL")).toBe(0);
  });

  it("a failed patch step unbills the time and leaves no draft", async () => {
    await entry();
    const o = await run({
      kind: "create_invoice",
      businessId: b(),
      customerId: cust.id,
      lines: [],
      fromUnbilledTime: true,
      period_start: "2026-04-01",
      period_end: "2026-03-31",
    });
    expect(o.ok).toBe(false);
    expect(await count("invoices")).toBe(0);
    expect(await count("time_entries", "invoice_id IS NOT NULL")).toBe(0);
  });
});

describe("executeBusinessAction: failure paths", () => {
  it("customer family: duplicate name is a verbatim ValidationError", async () => {
    const o = await run({ kind: "create_customer", businessId: b(), name: "Globex" });
    expect(o.ok).toBe(false);
    expect(o.message).toMatch(/already|exists|used/i);
    expect(await count("customers", "name = 'Globex'")).toBe(1);
  });

  it("invoice family: issuing twice returns ok:false the second time", async () => {
    const d = await draft();
    ok(await run({ kind: "issue_invoice", businessId: b(), invoiceId: d.id }));
    const second = await run({ kind: "issue_invoice", businessId: b(), invoiceId: d.id });
    expect(second).toEqual({ ok: false, message: "invoice is already issued" });
  });

  it("create+issue failure keeps the draft and says so", async () => {
    const o = await run({
      kind: "create_invoice",
      businessId: b(),
      customerId: cust.id,
      lines: [line(0)],
      issue: true,
    });
    expect(o.ok).toBe(false);
    expect(o.message).toContain("draft invoice was created");
    expect(await count("invoices", "status = 'draft'")).toBe(1);
  });

  it("payment family: overpayment is rejected and nothing is written", async () => {
    const inv = await issued(1000);
    const o = await run({
      kind: "record_invoice_payment",
      businessId: b(),
      invoiceId: inv.id,
      amount_cents: 999999,
      paid_date: "2026-03-10",
    });
    expect(o.ok).toBe(false);
    expect(await count("invoice_payments")).toBe(0);
  });

  it("delete: core blockers apply (invoice with payment is not deleted)", async () => {
    const inv = await issued();
    await t.db.execute(
      "INSERT INTO invoice_payments (invoice_id, amount_cents, paid_date, source) VALUES (?, 100, '2026-04-01', 'manual')",
      [inv.id],
    );
    const o = await run({ kind: "delete_invoice", businessId: b(), invoiceId: inv.id });
    expect(o).toEqual({
      ok: false,
      message: "invoice has payments: delete its payments first",
    });
    expect(await count("invoices", `id = ${inv.id}`)).toBe(1);
  });

  it("credit family: crediting more than the balance fails", async () => {
    const inv = await issued(1000);
    const o = await run({
      kind: "create_credit_note",
      businessId: b(),
      invoiceId: inv.id,
      lines: [line(99999)],
    });
    expect(o).toEqual({ ok: false, message: "amount exceeds the invoice balance" });
  });

  it("estimate family: converting an unsent estimate fails", async () => {
    const est = await createEstimate(repos, {
      business_id: biz.id,
      customer_id: cust.id,
      issue_date: TODAY,
      lines: [{ kind: "item", description: "E", quantity_milli: 1000, unit_price_cents: 100 }],
    });
    const o = await run({ kind: "convert_estimate", businessId: b(), estimateId: est.id });
    expect(o).toEqual({ ok: false, message: "send the estimate first" });
  });

  it("time family: billing with nothing unbilled fails", async () => {
    const o = await run({ kind: "bill_unbilled_time", businessId: b(), customerId: cust.id });
    expect(o).toEqual({ ok: false, message: "no unbilled time" });
  });

  it("recurring family: scheduling the same invoice twice fails", async () => {
    const inv = await issued();
    const action: BusinessAction = {
      kind: "create_recurring_schedule",
      businessId: b(),
      sourceInvoiceId: inv.id,
      frequency: "weekly",
      next_run_date: "2026-04-01",
    };
    ok(await run(action));
    expect((await run(action)).ok).toBe(false);
    expect(await count("recurring_schedules")).toBe(1);
  });

  it("reminder family: a draft cannot be reminded", async () => {
    const d = await draft();
    const o = await run({ kind: "log_reminder", businessId: b(), invoiceId: d.id });
    expect(o).toEqual({ ok: false, message: "only open invoices can be reminded" });
  });

  it("rejects an entity of another business", async () => {
    const other = await createBusiness(repos, { name: "Other" });
    const inv = await issued();
    const o = await run({
      kind: "void_invoice",
      businessId: other.id,
      invoiceId: inv.id,
      reason: "x",
    });
    expect(o.ok).toBe(false);
    expect((await getInvoiceDetail(repos, inv.id))?.status).toBe("sent");
  });

  it("converts unexpected errors without throwing", async () => {
    const broken = {
      withTransaction: () => {
        throw new TypeError("boom");
      },
      businesses: { getBusiness: () => Promise.reject(new TypeError("boom")) },
    } as unknown as Repositories;
    const o = await executeBusinessAction(
      broken,
      { kind: "create_customer", businessId: 1, name: "X" },
      TODAY,
    );
    expect(o.ok).toBe(false);
    expect(o.message.startsWith("unexpected error: ")).toBe(true);
  });
});
