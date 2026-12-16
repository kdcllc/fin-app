import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ValidationError,
  balanceAsOf,
  closeAccount,
  postTransaction,
  reopenAccount,
  runReportQuery,
  type LedgerAccount,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let parent: LedgerAccount;
let child: LedgerAccount;
let other: LedgerAccount;
let expense: LedgerAccount;

beforeEach(async () => {
  t = openTestDb();
  const ledger = t.repos.ledger;
  const root = (await ledger.getSystemAccount("root_asset"))!;
  parent = await ledger.insertAccount({ name: "Parent One", type: "ASSET", parent_id: root.id });
  child = await ledger.insertAccount({ name: "Child One", type: "ASSET", parent_id: parent.id });
  other = await ledger.insertAccount({ name: "Other One", type: "ASSET", parent_id: root.id });
  const exp = (await ledger.getSystemAccount("root_expense"))!;
  expense = await ledger.insertAccount({ name: "Spend One", type: "EXPENSE", parent_id: exp.id });
});

afterEach(() => t.close());

describe("closeAccount and reopenAccount", () => {
  it("closes and reopens using the archived flag", async () => {
    await closeAccount(t.repos, other.id);
    expect((await t.repos.ledger.getAccount(other.id))!.archived).toBe(true);
    await reopenAccount(t.repos, other.id);
    expect((await t.repos.ledger.getAccount(other.id))!.archived).toBe(false);
  });

  it("refuses a root account and a system account", async () => {
    const root = (await t.repos.ledger.getSystemAccount("root_asset"))!;
    await expect(closeAccount(t.repos, root.id)).rejects.toBeInstanceOf(ValidationError);
    const system = (await t.repos.ledger.listAccounts()).find(
      (a) => a.system_role !== null && a.parent_id !== null,
    );
    if (system !== undefined) {
      await expect(closeAccount(t.repos, system.id)).rejects.toBeInstanceOf(ValidationError);
    }
  });

  it("refuses an account with an open subaccount and names it", async () => {
    await expect(closeAccount(t.repos, parent.id)).rejects.toThrow(/Child One/);
    expect((await t.repos.ledger.getAccount(parent.id))!.archived).toBe(false);
    await closeAccount(t.repos, child.id);
    await closeAccount(t.repos, parent.id);
    expect((await t.repos.ledger.getAccount(parent.id))!.archived).toBe(true);
  });

  // Fails if only direct children are checked.
  it("refuses while any open account is below it at any depth, and names them", async () => {
    const ledger = t.repos.ledger;
    const grand = await ledger.insertAccount({
      name: "Grand One",
      type: "ASSET",
      parent_id: child.id,
    });
    await closeAccount(t.repos, child.id).catch(() => undefined);
    await expect(closeAccount(t.repos, parent.id)).rejects.toThrow(/Child One, Grand One/);
    await closeAccount(t.repos, grand.id);
    await closeAccount(t.repos, child.id);
    await reopenAccount(t.repos, grand.id);
    await expect(closeAccount(t.repos, parent.id)).rejects.toThrow(/Grand One/);
    expect((await ledger.getAccount(parent.id))!.archived).toBe(false);
  });

  // Fails if a category close still talks about accounts.
  it("words the refusal for a category as category and subcategories", async () => {
    const ledger = t.repos.ledger;
    const sub = await ledger.insertAccount({
      name: "Sub Spend",
      type: "EXPENSE",
      parent_id: expense.id,
    });
    await expect(closeAccount(t.repos, expense.id, "category")).rejects.toThrow(
      /Close its open subcategories first: Sub Spend\./,
    );
    const root = (await ledger.getSystemAccount("root_expense"))!;
    await expect(closeAccount(t.repos, root.id, "category")).rejects.toThrow(
      /Root and system categories cannot be closed/,
    );
    await expect(closeAccount(t.repos, sub.id + 999, "category")).rejects.toThrow(/^Category /);
  });

  it("reopens a subaccount of a closed parent", async () => {
    await closeAccount(t.repos, child.id);
    await closeAccount(t.repos, parent.id);
    await reopenAccount(t.repos, child.id);
    expect((await t.repos.ledger.getAccount(child.id))!.archived).toBe(false);
    expect((await t.repos.ledger.getAccount(parent.id))!.archived).toBe(true);
  });

  it("changes no transaction or balance", async () => {
    const payee = await t.repos.payees.insert({ name: "Sample Payee" });
    await postTransaction(t.repos.ledger, {
      date: "2025-03-01",
      payee_id: payee.id,
      splits: [
        { account_id: expense.id, amount_cents: 1234 },
        { account_id: other.id, amount_cents: -1234 },
      ],
    });
    const count = async () =>
      (await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM splits"))[0].n;
    const report = () =>
      runReportQuery(t.repos, {
        dimension: "category",
        grain: "all",
        filter: { from: "2025-01-01", to: "2025-12-31" },
      });
    const reportBefore = await report();
    expect(reportBefore.map((row) => row.total_cents)).toEqual([1234]);
    const before = [await balanceAsOf(t.repos.ledger, other.id, "2025-12-31"), await count()];
    await closeAccount(t.repos, other.id);
    await closeAccount(t.repos, expense.id);
    expect(await report()).toEqual(reportBefore);
    expect([await balanceAsOf(t.repos.ledger, other.id, "2025-12-31"), await count()]).toEqual(
      before,
    );
    expect(before[0]).toBe(-1234);
  });
});
