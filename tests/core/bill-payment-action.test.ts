import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  executeBillAction,
  type AgentToolContext,
  type PreparedBillAction,
  type ToolResult,
} from "../../src/core";
import { createBillToolCatalog } from "../../src/core/agent-bill-tools";
import { openTestDb, type TestDb } from "../support/test-db";

const TODAY = "2026-05-20";

let t: TestDb;
beforeEach(() => {
  t = openTestDb();
});
afterEach(() => t.close());

const ctx = (): AgentToolContext => ({ repos: t.repos, today: TODAY, sqlTool: null });

async function prepare(args: Record<string, unknown>): Promise<ToolResult> {
  const tool = createBillToolCatalog().find((x) => x.spec.name === "bills_prepare_record_payment");
  if (tool === undefined) throw new Error("tool missing");
  return tool.run(args, ctx());
}

async function prepared(args: Record<string, unknown>): Promise<PreparedBillAction> {
  const r = await prepare(args);
  if (!r.ok) throw new Error(`prepare failed: ${r.error.code} ${r.error.message}`);
  return r.data as unknown as PreparedBillAction;
}

async function seed() {
  const checking = await t.repos.accounts.insert({ name: "Everyday Checking", kind: "checking" });
  await t.repos.accounts.insert({ name: "Rewards Card", kind: "credit" });
  const payee = await t.repos.payees.insert({
    name: "Tailspin Water",
    default_account_id: checking.id,
  });
  const bill = await t.repos.bills.upsertBill(payee.id, "2026-04");
  await t.repos.bills.updateFields(bill.id, {
    amount_due_cents: 4321,
    due_date: "2026-05-12",
    reviewed: true,
  });
  return { checking, payee, bill };
}

describe("bills_prepare_record_payment", () => {
  it("writes nothing, picks the open bill and plans a new payment from the default account", async () => {
    const { checking, payee, bill } = await seed();
    const p = await prepared({ payee: "TAILSPIN WATER", amount: 43.21, paid_date: "2026-05-10" });
    expect(p.action).toMatchObject({
      kind: "record_bill_payment",
      payee: { id: payee.id },
      period: "2026-04",
      amountCents: 4321,
      paidDate: "2026-05-10",
      payment: { create: { accountId: checking.id } },
    });
    expect(p.summary.warnings.join(" ")).toMatch(/will be created/);
    expect(await t.repos.payments.list({ from: "2026-01-01", to: "2026-12-31" })).toHaveLength(0);
    expect((await t.repos.bills.listForYear(2026)).find((b) => b.id === bill.id)?.links).toEqual(
      [],
    );
  });

  it("links an existing unlinked transaction of the same amount near the date", async () => {
    const { checking, payee } = await seed();
    const existing = await t.repos.payments.insert({
      payee_id: payee.id,
      account_id: checking.id,
      category_id: null,
      date: "2026-05-11",
      amount_cents: 4321,
      memo: null,
      source: "manual",
    });
    const p = await prepared({ payee: "Tailspin Water", amount: "43.21", paid_date: "2026-05-10" });
    expect(p.action.payment).toEqual({ existingTransactionId: existing.id });

    const out = await executeBillAction(t.repos, p.action);
    expect(out).toMatchObject({ ok: true, transactionId: existing.id, createdTransaction: false });
    expect(await t.repos.payments.list({ from: "2026-01-01", to: "2026-12-31" })).toHaveLength(1);
  });

  it("asks before creating an unknown payee, and asks for the account when it cannot tell", async () => {
    await seed();
    const unknown = await prepare({ payee: "Wingtip Gas", amount: 10, paid_date: "2026-05-10" });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.error.code).toBe("needs_input");

    const noAccount = await prepare({
      payee: "Wingtip Gas",
      amount: 10,
      paid_date: "2026-05-10",
      new_payee: true,
    });
    expect(noAccount.ok).toBe(false);
    if (!noAccount.ok) expect(noAccount.error.message).toMatch(/which account/);
  });

  it("rejects bad amounts without floats leaking in", async () => {
    await seed();
    for (const amount of [0, -5, "12.345", "abc"]) {
      const r = await prepare({ payee: "Tailspin Water", amount, paid_date: "2026-05-10" });
      expect(r.ok).toBe(false);
    }
    expect(
      (await prepared({ payee: "Tailspin Water", amount: 1050.5, paid_date: "2026-05-10" })).action
        .amountCents,
    ).toBe(105050);
  });
});

describe("executeBillAction", () => {
  it("creates payee, bill, payment and link for a new payee, then refuses the same payment twice", async () => {
    const { checking } = await seed();
    const p = await prepared({
      payee: "Wingtip Gas",
      amount: 61.07,
      paid_date: "2026-05-14",
      amount_due: 61.07,
      due_date: "2026-05-20",
      account: "everyday",
      memo: "Conf 000111",
      new_payee: true,
    });
    expect(p.action.period).toBe("2026-05");

    const out = await executeBillAction(t.repos, p.action);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.createdTransaction).toBe(true);

    const payment = await t.repos.payments.get(out.transactionId);
    expect(payment).toMatchObject({
      account_id: checking.id,
      date: "2026-05-14",
      amount_cents: 6107,
      memo: "Conf 000111",
    });
    const bill = (await t.repos.bills.listForYear(2026)).find((b) => b.id === out.billId);
    expect(bill).toMatchObject({
      payee_name: "Wingtip Gas",
      period: "2026-05",
      amount_due_cents: 6107,
      due_date: "2026-05-20",
      paid_cents: 6107,
    });

    const again = await prepare({ payee: "Wingtip Gas", amount: 61.07, paid_date: "2026-05-14" });
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.error.code).toBe("already_recorded");
  });

  it("keeps existing bill fields and fails cleanly when the payee is gone", async () => {
    const { payee, bill } = await seed();
    const p = await prepared({
      payee: "Tailspin Water",
      amount: 43.21,
      paid_date: "2026-05-10",
      amount_due: 99,
    });
    const out = await executeBillAction(t.repos, p.action);
    expect(out.ok).toBe(true);
    expect((await t.repos.bills.getBill(bill.id))?.amount_due_cents).toBe(4321);

    await t.repos.payees.archive(payee.id);
    const p2 = { ...p.action, paidDate: "2026-05-25" };
    const failed = await executeBillAction(t.repos, p2);
    expect(failed.ok).toBe(false);
  });
});
