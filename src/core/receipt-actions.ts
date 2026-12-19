/**
 * Runs a confirmed receipt action in one database transaction: the payee (created when new),
 * then either a new split transaction or a re-split of an existing one whose funding side is
 * kept as it is. Writes only through repositories and the ledger functions; no SQL here.
 */
import { formatMoney } from "./agent-tools";
import type { NewSplit } from "./entities";
import { EntityInUseError, ValidationError } from "./errors";
import type { Repositories } from "./index";
import { postTransaction, updateTransaction } from "./ledger";
import type { ReceiptAction, ReceiptActionOutcome } from "./receipt-action-types";

const FUNDING_TYPES = new Set(["ASSET", "LIABILITY"]);

/** Link a Receipts-page receipt to the transaction, refusing one already linked elsewhere. */
async function linkReceipt(
  tx: Repositories,
  receiptId: number | null | undefined,
  transactionId: number,
): Promise<void> {
  if (receiptId === null || receiptId === undefined) return;
  const receipt = await tx.receipts.get(receiptId);
  if (receipt === null) throw new ValidationError("The receipt no longer exists.");
  if (receipt.transaction_id !== null && receipt.transaction_id !== transactionId) {
    throw new ValidationError("The receipt was linked to another transaction meanwhile.");
  }
  await tx.receipts.setTransaction(receiptId, transactionId);
}

async function perform(repos: Repositories, action: ReceiptAction): Promise<ReceiptActionOutcome> {
  const sum = action.splits.reduce((s, x) => s + x.amountCents, 0);
  if (action.splits.length === 0 || sum !== action.totalCents) {
    throw new ValidationError("The receipt lines do not add up to its total.");
  }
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
      const found = (await tx.payees.list()).find((p) => p.name.trim().toLowerCase() === wanted);
      const payee = found ?? (await tx.payees.insert({ name: action.payee.newName.trim() }));
      payeeId = payee.id;
      payeeName = payee.name;
    }

    const uncategorized = await tx.ledger.getSystemAccount("uncategorized");
    const categorySplits: NewSplit[] = action.splits.map((s) => {
      const accountId = s.categoryId ?? uncategorized?.id;
      if (accountId === undefined)
        throw new ValidationError("The Uncategorized account is missing.");
      return { account_id: accountId, amount_cents: s.amountCents, memo: s.memo };
    });
    const total = formatMoney(action.totalCents).display;

    if ("create" in action.target) {
      const created = await postTransaction(tx.ledger, {
        date: action.date,
        payee_id: payeeId,
        memo: action.memo,
        source: "manual",
        splits: [
          ...categorySplits,
          { account_id: action.target.create.accountId, amount_cents: -action.totalCents },
        ],
      });
      await linkReceipt(tx, action.receiptId, created.id);
      return {
        ok: true,
        message: `Recorded a ${total} receipt from ${payeeName} on ${action.date} in ${action.splits.length} ${action.splits.length === 1 ? "category" : "categories"}.`,
        transactionId: created.id,
        accountId: action.target.create.accountId,
        createdTransaction: true,
      };
    }

    const id = action.target.existingTransactionId;
    const existing = await tx.ledger.getTransaction(id);
    if (existing === null) throw new ValidationError("The matched transaction no longer exists.");
    const funding: NewSplit[] = [];
    for (const split of existing.splits) {
      const account = await tx.ledger.getAccount(split.account_id);
      if (account !== null && FUNDING_TYPES.has(account.type)) {
        funding.push({
          account_id: split.account_id,
          amount_cents: split.amount_cents,
          memo: split.memo,
          reconcile_state: split.reconcile_state,
        });
      }
    }
    const outflow = -funding.reduce((s, x) => s + x.amount_cents, 0);
    if (outflow !== action.totalCents) {
      throw new ValidationError("The matched transaction changed since the card was prepared.");
    }
    await updateTransaction(tx.ledger, id, {
      date: existing.date,
      payee_id: payeeId,
      memo: action.memo ?? existing.memo,
      source: existing.source,
      external_ref: existing.external_ref,
      source_sheet: existing.source_sheet,
      source_row: existing.source_row,
      source_col: existing.source_col,
      occurrence_index: existing.occurrence_index,
      import_account_id: existing.import_account_id,
      import_amount_cents: existing.import_amount_cents,
      splits: [...funding, ...categorySplits],
    });
    await linkReceipt(tx, action.receiptId, id);
    return {
      ok: true,
      message: `Split the ${total} ${payeeName} transaction on ${existing.date} into ${action.splits.length} ${action.splits.length === 1 ? "category" : "categories"}.`,
      transactionId: id,
      accountId: funding[0].account_id,
      createdTransaction: false,
    };
  });
}

/** Runs the action; validation problems come back as `{ ok: false }` instead of throwing. */
export async function executeReceiptAction(
  repos: Repositories,
  action: ReceiptAction,
): Promise<ReceiptActionOutcome> {
  try {
    return await perform(repos, action);
  } catch (err) {
    if (err instanceof ValidationError || err instanceof EntityInUseError) {
      return { ok: false, message: err.message };
    }
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, message: `Could not record the receipt: ${detail}` };
  }
}
