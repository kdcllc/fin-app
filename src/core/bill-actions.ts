/**
 * Runs a confirmed AI bill-payment action: payee and bill (created when missing), the payment
 * (a ledger transaction, created unless an existing one is linked) and the bill link, all in one
 * database transaction. Writes only through repositories; no SQL here.
 */
import { formatMoney } from "./agent-tools";
import type { BillAction, BillActionOutcome } from "./bill-action-types";
import { chooseBillForDocument } from "./repositories/bills";
import { EntityInUseError, ValidationError } from "./errors";
import type { Repositories } from "./index";
import { createManualPayment } from "./payment-entry";

const money = (cents: number): string => formatMoney(cents).display;

async function perform(repos: Repositories, action: BillAction): Promise<BillActionOutcome> {
  return repos.withTransaction(async (tx) => {
    let payeeId: number;
    let payeeName: string;
    if ("id" in action.payee) {
      const payee = await tx.payees.get(action.payee.id);
      if (payee === null || payee.archived) {
        throw new ValidationError("The payee is no longer available; ask again.");
      }
      payeeId = payee.id;
      payeeName = payee.name;
    } else {
      const wanted = action.payee.newName.trim().toLowerCase();
      const existing = (await tx.payees.list()).find((p) => p.name.trim().toLowerCase() === wanted);
      const payee = existing ?? (await tx.payees.insert({ name: action.payee.newName.trim() }));
      payeeId = payee.id;
      payeeName = payee.name;
    }

    const entries = await tx.bills.listBillsForMonth(payeeId, action.period);
    const choice = chooseBillForDocument(entries, {
      kind: "payment",
      amountCents: action.amountCents,
      billId: action.billId ?? null,
    });
    let bill = choice.billId === null ? await tx.bills.createBill(payeeId, action.period) : null;
    bill ??= entries.find((e) => e.bill.id === choice.billId)?.bill ?? null;
    if (bill === null) throw new ValidationError("The bill is no longer available; ask again.");
    const several = entries.length > 1;
    const fill: { amount_due_cents?: number; due_date?: string } = {};
    if (bill.amount_due_cents === null && action.amountDueCents !== null) {
      fill.amount_due_cents = action.amountDueCents;
    }
    if (bill.due_date === null && action.dueDate !== null) fill.due_date = action.dueDate;
    if (Object.keys(fill).length > 0) {
      bill =
        (await tx.bills.updateFields(bill.id, { ...fill, reviewed: bill.fields_reviewed })) ?? bill;
    }

    let transactionId: number;
    let created = false;
    if ("existingTransactionId" in action.payment) {
      transactionId = action.payment.existingTransactionId;
      const payment = await tx.payments.get(transactionId);
      if (payment === null) throw new ValidationError("The matched transaction no longer exists.");
      const linked = await tx.bills.listLinks();
      if (linked.some((l) => l.transaction_id === transactionId)) {
        throw new ValidationError("The matched transaction is already linked to a bill.");
      }
    } else {
      const { accountId, categoryId, memo } = action.payment.create;
      const payment = await createManualPayment(tx, {
        payee_id: payeeId,
        account_id: accountId,
        category_id: categoryId,
        date: action.paidDate,
        amount_cents: action.amountCents,
        memo,
      });
      transactionId = payment.id;
      created = true;
    }
    await tx.bills.linkPayment(bill.id, transactionId, action.amountCents, "manual");

    const what = created ? "Recorded" : "Linked";
    const which =
      several && bill.statement_date !== null ? ` (statement of ${bill.statement_date})` : "";
    return {
      ok: true,
      message: `${what} a ${money(action.amountCents)} payment on ${action.paidDate} to the ${payeeName} bill for ${action.period}${which}.`,
      billId: bill.id,
      transactionId,
      createdTransaction: created,
    };
  });
}

/** Runs the action; validation problems come back as `{ ok: false }` instead of throwing. */
export async function executeBillAction(
  repos: Repositories,
  action: BillAction,
): Promise<BillActionOutcome> {
  try {
    return await perform(repos, action);
  } catch (err) {
    if (err instanceof ValidationError || err instanceof EntityInUseError) {
      return { ok: false, message: err.message };
    }
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, message: `unexpected error: ${detail}` };
  }
}
