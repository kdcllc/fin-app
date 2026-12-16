import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ValidationError, listEntityTransactions, postTransaction } from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";
import {
  CHECKING_ALL_TIME_CENTS,
  DENTIST_2025_CENTS,
  MEDICAL_2025_CENTS,
  MORTGAGE_INTEREST_2025_CENTS,
  MORTGAGE_PAYMENT_CENTS,
  buildAgentLedger,
  type AgentLedger,
} from "../support/agent-ledger-fixture";

let t: TestDb;
let fx: AgentLedger;

beforeEach(async () => {
  t = openTestDb();
  fx = await buildAgentLedger(t);
});
afterEach(() => t.close());

describe("listEntityTransactions", () => {
  it("payee: one row per transaction with funding split and counterpart name", async () => {
    const res = await listEntityTransactions(t.repos, { kind: "payee", id: fx.payees.dentist });
    expect(res.count).toBe(3);
    expect(res.rows).toHaveLength(3);
    expect(res.total_cents).toBe(-DENTIST_2025_CENTS);
    expect(res.truncated).toBe(false);
    for (const row of res.rows) {
      expect(row.account_id).toBe(fx.accounts.checking);
      expect(row.account_name).toBe("Checking");
      expect(row.category_name).toBe("Medical");
      expect(row.payee_name).toBe("Downtown Dentist Office");
      expect(row.payee_id).toBe(fx.payees.dentist);
    }
    expect(res.rows.map((r) => r.amount_cents)).toEqual([-17_550, -20_000, -15_000]);
  });

  it("carries the stored check number of each row", async () => {
    const before = await listEntityTransactions(t.repos, { kind: "payee", id: fx.payees.dentist });
    await t.db.execute("UPDATE transactions SET check_number = '1042' WHERE id = ?", [
      before.rows[0].transaction_id,
    ]);
    const res = await listEntityTransactions(t.repos, { kind: "payee", id: fx.payees.dentist });
    expect(res.rows.map((r) => r.check_number)).toEqual([
      "1042",
      ...res.rows.slice(1).map(() => null),
    ]);
  });

  it("payee: multi-split transaction yields one row labelled Split (n)", async () => {
    const res = await listEntityTransactions(t.repos, { kind: "payee", id: fx.payees.mortgageCo });
    expect(res.count).toBe(12);
    expect(res.total_cents).toBe(-12 * MORTGAGE_PAYMENT_CENTS);
    for (const row of res.rows) {
      expect(row.category_name).toBe("Split (3)");
      expect(row.account_name).toBe("Checking");
      expect(row.amount_cents).toBe(-MORTGAGE_PAYMENT_CENTS);
    }
  });

  it("payee: transaction without a funding split uses the first split", async () => {
    const tx = await postTransaction(t.repos.ledger, {
      date: "2026-03-01",
      payee_id: fx.payees.freshBakery,
      memo: "x",
      splits: [
        { account_id: fx.accounts.dining, amount_cents: 700 },
        { account_id: fx.accounts.groceries, amount_cents: -700 },
      ],
    });
    const res = await listEntityTransactions(t.repos, { kind: "payee", id: fx.payees.freshBakery });
    const row = res.rows.find((r) => r.transaction_id === tx.id);
    expect(row).toBeDefined();
    expect(row?.account_name).toBe("Dining");
    expect(row?.amount_cents).toBe(700);
    expect(row?.category_name).toBe("Groceries");
    expect(row?.memo).toBe("x");
    expect(res.count).toBe(2);
  });

  it("category: one row per split on exactly that account, no subaccounts", async () => {
    const res = await listEntityTransactions(t.repos, {
      kind: "category",
      id: fx.accounts.mortgageInterest,
    });
    expect(res.count).toBe(12);
    expect(res.total_cents).toBe(MORTGAGE_INTEREST_2025_CENTS);
    expect(res.rows[0].category_name).toBe("Split (3)");
    expect(res.rows[0].account_name).toBe("Mortgage Interest");
    // Housing is the parent of Mortgage Interest and has no direct splits.
    const parent = await listEntityTransactions(t.repos, {
      kind: "category",
      id: fx.accounts.housing,
    });
    expect(parent).toEqual({ rows: [], total_cents: 0, count: 0, truncated: false });
  });

  it("category: two-split rows show the counterpart account name", async () => {
    const res = await listEntityTransactions(t.repos, {
      kind: "category",
      id: fx.accounts.medical,
    });
    expect(res.count).toBe(4);
    expect(res.total_cents).toBe(MEDICAL_2025_CENTS);
    for (const row of res.rows) expect(row.category_name).toBe("Checking");
  });

  it("account: rows for the account with its split amounts", async () => {
    const res = await listEntityTransactions(
      t.repos,
      { kind: "account", id: fx.accounts.checking },
      { limit: 5000 },
    );
    expect(res.total_cents).toBe(CHECKING_ALL_TIME_CENTS);
    expect(res.rows).toHaveLength(res.count);
    expect(res.rows.every((r) => r.account_id === fx.accounts.checking)).toBe(true);
    const mortgageRow = res.rows.find((r) => r.transaction_id === fx.mortgageTxIds[0]);
    expect(mortgageRow?.category_name).toBe("Split (3)");
    expect(mortgageRow?.amount_cents).toBe(-MORTGAGE_PAYMENT_CENTS);
  });

  it("date range filter is inclusive on both ends and open when absent", async () => {
    const ref = { kind: "category" as const, id: fx.accounts.medical };
    const ranged = await listEntityTransactions(t.repos, ref, {
      from: "2025-02-10",
      to: "2025-06-12",
    });
    expect(ranged.rows.map((r) => r.date)).toEqual(["2025-06-12", "2025-03-03", "2025-02-10"]);
    expect(ranged.count).toBe(3);
    expect(ranged.total_cents).toBe(20_000 + 4_237 + 15_000);
    const fromOnly = await listEntityTransactions(t.repos, ref, { from: "2025-06-12" });
    expect(fromOnly.count).toBe(2);
    const toOnly = await listEntityTransactions(t.repos, ref, { to: "2025-02-10" });
    expect(toOnly.count).toBe(1);
    expect(toOnly.total_cents).toBe(15_000);
  });

  it("limit truncates the page but count and total cover all matching rows", async () => {
    const res = await listEntityTransactions(
      t.repos,
      { kind: "category", id: fx.accounts.groceries },
      { limit: 3 },
    );
    expect(res.rows).toHaveLength(3);
    expect(res.count).toBe(14);
    expect(res.truncated).toBe(true);
    const all = await listEntityTransactions(t.repos, {
      kind: "category",
      id: fx.accounts.groceries,
    });
    expect(all.truncated).toBe(false);
    expect(all.rows).toHaveLength(14);
    expect(res.total_cents).toBe(all.total_cents);
    expect(res.total_cents).toBe(742_500 + 43_000);
    const exact = await listEntityTransactions(
      t.repos,
      { kind: "category", id: fx.accounts.groceries },
      { limit: 14 },
    );
    expect(exact.truncated).toBe(false);
  });

  it("orders by date desc then transaction id desc", async () => {
    const same = await Promise.all(
      [1, 2].map((n) =>
        postTransaction(t.repos.ledger, {
          date: "2027-01-01",
          payee_id: fx.payees.acme,
          memo: null,
          splits: [
            { account_id: fx.accounts.dining, amount_cents: 100 * n },
            { account_id: fx.accounts.checking, amount_cents: -100 * n },
          ],
        }),
      ),
    );
    const res = await listEntityTransactions(t.repos, { kind: "category", id: fx.accounts.dining });
    expect(res.rows[0].date).toBe("2027-01-01");
    expect(res.rows[0].transaction_id).toBeGreaterThan(res.rows[1].transaction_id);
    expect(res.rows.slice(0, 2).map((r) => r.transaction_id)).toEqual(
      same.map((s) => s.id).sort((a, b) => b - a),
    );
    for (let i = 1; i < res.rows.length; i += 1) {
      expect(res.rows[i - 1].date >= res.rows[i].date).toBe(true);
    }
  });

  it("returns an empty result for unknown ids", async () => {
    for (const kind of ["payee", "category", "account"] as const) {
      expect(await listEntityTransactions(t.repos, { kind, id: 999_999 })).toEqual({
        rows: [],
        total_cents: 0,
        count: 0,
        truncated: false,
      });
    }
  });

  it("rejects an invalid kind and invalid limits", async () => {
    await expect(
      listEntityTransactions(t.repos, { kind: "bogus" as "payee", id: 1 }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      listEntityTransactions(t.repos, { kind: "payee", id: 1 }, { limit: 0 }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("clamps limit above 5000 and keeps totals as integer cents", async () => {
    const querySpy = vi.spyOn(t.repos.entityTransactions, "query");
    const res = await listEntityTransactions(
      t.repos,
      { kind: "account", id: fx.accounts.checking },
      { limit: 1_000_000 },
    );
    expect(querySpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ limit: 5000 }),
    );
    expect(res.truncated).toBe(false);
    expect(Number.isInteger(res.total_cents)).toBe(true);
    for (const row of res.rows) expect(Number.isInteger(row.amount_cents)).toBe(true);
  });

  it("uses a constant number of queries regardless of row count", async () => {
    const before = t.calls.length;
    await listEntityTransactions(t.repos, { kind: "account", id: fx.accounts.checking });
    const small = t.calls.length - before;
    const mid = t.calls.length;
    await listEntityTransactions(t.repos, { kind: "category", id: fx.accounts.medical });
    const other = t.calls.length - mid;
    // one account-type check + aggregate + page
    expect(small).toBeLessThanOrEqual(3);
    expect(other).toBeLessThanOrEqual(3);
  });

  it("rejects a category ref that names a funding account and vice versa", async () => {
    await expect(
      listEntityTransactions(t.repos, { kind: "category", id: fx.accounts.checking }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      listEntityTransactions(t.repos, { kind: "account", id: fx.accounts.medical }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("returns an empty result for an id that matches no account", async () => {
    const res = await listEntityTransactions(t.repos, { kind: "category", id: 987_654 });
    expect(res).toEqual({ rows: [], total_cents: 0, count: 0, truncated: false });
  });

  it.each([["2025-1-01"], ["2025-02-30"], ["2025-02-10T00:00"], ["garbage"], [""]])(
    "rejects malformed from/to date %j",
    async (bad) => {
      const ref = { kind: "category" as const, id: fx.accounts.medical };
      await expect(listEntityTransactions(t.repos, ref, { from: bad })).rejects.toBeInstanceOf(
        ValidationError,
      );
      await expect(listEntityTransactions(t.repos, ref, { to: bad })).rejects.toBeInstanceOf(
        ValidationError,
      );
    },
  );

  it("payee: a transaction with no splits is still listed with a zero amount", async () => {
    await t.db.execute(
      "INSERT INTO transactions (date, payee_id, memo, source) VALUES (?, ?, ?, 'manual')",
      ["2028-03-04", fx.payees.dentist, "orphan"],
    );
    const res = await listEntityTransactions(t.repos, { kind: "payee", id: fx.payees.dentist });
    expect(res.count).toBe(4);
    expect(res.total_cents).toBe(-DENTIST_2025_CENTS);
    const orphan = res.rows[0];
    expect(orphan.date).toBe("2028-03-04");
    expect(orphan.split_id).toBeNull();
    expect(orphan.account_id).toBeNull();
    expect(orphan.account_name).toBe("");
    expect(orphan.category_name).toBe("");
    expect(orphan.memo).toBe("orphan");
    expect(orphan.amount_cents).toBe(0);
  });
});
