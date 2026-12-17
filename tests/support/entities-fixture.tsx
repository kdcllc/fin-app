/** Shared setup for the Manage Entities category tests: a temp book with invented data. */
import type { TestDb } from "./test-db";
import { createBusiness, updateBusiness } from "../../src/core";

export const YEAR = new Date().getFullYear();

export async function rootId(t: TestDb, role: string): Promise<number> {
  return (
    await t.db.select<{ id: number }>("SELECT id FROM accounts WHERE system_role = ?", [role])
  )[0].id;
}

export async function addAccount(
  t: TestDb,
  name: string,
  type: "ASSET" | "EXPENSE",
  parentId?: number,
): Promise<number> {
  const parent = parentId ?? (await rootId(t, type === "ASSET" ? "root_asset" : "root_expense"));
  return (
    await t.repos.ledger.insertAccount({
      name,
      type,
      subtype: type === "ASSET" ? "bank" : null,
      parent_id: parent,
    })
  ).id;
}

export async function addTxn(
  t: TestDb,
  date: string,
  debit: number,
  credit: number,
  cents: number,
  payeeId: number | null = null,
): Promise<number> {
  return (
    await t.repos.ledger.insertTransaction({
      date,
      payee_id: payeeId,
      splits: [
        { account_id: debit, amount_cents: cents },
        { account_id: credit, amount_cents: -cents },
      ],
    })
  ).id;
}

export async function addBusiness(t: TestDb, name: string, withForm = true): Promise<number> {
  const id = (await createBusiness(t.repos, { name })).id;
  if (withForm) {
    await updateBusiness(t.repos, id, {
      legal_structure: "sole_proprietor",
      tax_treatment: "schedule_c",
    });
  }
  return id;
}

export async function splitsOf(
  t: TestDb,
  txId: number,
): Promise<{ account_id: number; amount_cents: number }[]> {
  return t.db.select(
    "SELECT account_id, amount_cents FROM splits WHERE transaction_id = ? ORDER BY id",
    [txId],
  );
}

/** Sets the category rule: a business id, or null for personal. */
export async function setRule(t: TestDb, accountId: number, businessId: number | null) {
  await t.repos.batch([t.repos.categoryMove.setRule(accountId, businessId)]);
}

export async function uncategorizedId(t: TestDb): Promise<number> {
  return rootId(t, "uncategorized");
}
