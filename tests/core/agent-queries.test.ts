import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runReportQuery, updateTransaction, type AgentQueriesRepo } from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";
import {
  CHARITY_2025_CENTS,
  CHECKING_ALL_2025_END_CENTS,
  CHECKING_ALL_TIME_CENTS,
  CHECKING_CLEARED_2025_END_CENTS,
  DENTIST_2025_CENTS,
  DINING_2025_CENTS,
  GROCERIES_2025_CENTS,
  INJECTION_PAYEE_NAME,
  MEDICAL_2025_CENTS,
  MORTGAGE_INTEREST_2025_CENTS,
  MORTGAGE_PRINCIPAL_2025_CENTS,
  MORTGAGE_TOTAL_2025_CENTS,
  PROPERTY_TAX_2025_CENTS,
  SALARY_2025_CENTS,
  buildAgentLedger,
  type AgentLedger,
} from "../support/agent-ledger-fixture";

let t: TestDb;
let q: AgentQueriesRepo;
let ledger: AgentLedger;

const Y2025 = { from: "2025-01-01", to: "2025-12-31" };

beforeEach(async () => {
  t = openTestDb();
  q = t.repos.agentQueries;
  ledger = await buildAgentLedger(t);
});
afterEach(() => t.close());

describe("accountTree", () => {
  it("returns colon-joined paths from the root with types and flags", async () => {
    const tree = await q.accountTree();
    const byPath = new Map(tree.map((n) => [n.path, n]));
    const interest = byPath.get("Expenses:Housing:Mortgage Interest");
    expect(interest?.id).toBe(ledger.accounts.mortgageInterest);
    expect(interest?.type).toBe("EXPENSE");
    expect(interest?.parentId).toBe(ledger.accounts.housing);
    expect(interest?.placeholder).toBe(false);
    expect(byPath.get("Assets")?.placeholder).toBe(true);
    expect(byPath.get("Assets:Checking")?.type).toBe("ASSET");
    expect(byPath.get("Liabilities:Mortgage")?.type).toBe("LIABILITY");
    expect(byPath.get("Income:Salary")?.id).toBe(ledger.accounts.salary);
    expect(tree.every((n) => n.archived === false)).toBe(true);
  });

  it("separates the own tax line from the effective (inherited) one", async () => {
    const [mortgageLine] = [ledger.taxLineIds.SCH_A_MORTGAGE_INTEREST];
    const direct = (await q.accountTree()).find((n) => n.id === ledger.accounts.mortgageInterest);
    expect(direct?.taxLineId).toBe(mortgageLine);
    expect(direct?.effectiveTaxLineId).toBe(mortgageLine);

    // Housing has no own mapping and no mapped ancestor.
    const housing = (await q.accountTree()).find((n) => n.id === ledger.accounts.housing);
    expect(housing?.taxLineId).toBeNull();
    expect(housing?.effectiveTaxLineId).toBeNull();

    // A child of a mapped account inherits (nearest ancestor), a deeper own mapping wins.
    const medical = ledger.accounts.medical;
    const child = await t.repos.ledger.insertAccount({
      name: "Dental",
      type: "EXPENSE",
      parent_id: medical,
    });
    const grandchild = await t.repos.ledger.insertAccount({
      name: "Braces",
      type: "EXPENSE",
      parent_id: child.id,
    });
    const own = await t.repos.ledger.insertAccount({
      name: "Eyes",
      type: "EXPENSE",
      parent_id: medical,
    });
    await t.db.execute("INSERT INTO account_tax_lines (account_id, tax_line_id) VALUES (?, ?)", [
      own.id,
      ledger.taxLineIds.SCH_A_CHARITY_CASH,
    ]);
    const tree = await q.accountTree();
    const node = (id: number) => tree.find((n) => n.id === id);
    expect(node(child.id)?.taxLineId).toBeNull();
    expect(node(child.id)?.effectiveTaxLineId).toBe(ledger.taxLineIds.SCH_A_MEDICAL);
    expect(node(grandchild.id)?.effectiveTaxLineId).toBe(ledger.taxLineIds.SCH_A_MEDICAL);
    expect(node(own.id)?.taxLineId).toBe(ledger.taxLineIds.SCH_A_CHARITY_CASH);
    expect(node(own.id)?.effectiveTaxLineId).toBe(ledger.taxLineIds.SCH_A_CHARITY_CASH);
  });
});

describe("aggregateSplits", () => {
  it("sums the split amounts of the 4-split mortgage payments exactly", async () => {
    const [row] = await q.aggregateSplits(
      { ...Y2025, accountIds: [ledger.accounts.mortgageInterest] },
      "none",
      500,
    );
    expect(row.key).toBe("total");
    expect(row.totalCents).toBe(MORTGAGE_INTEREST_2025_CENTS);
    expect(row.count).toBe(12);
    expect(row.transactionIds).toEqual(ledger.mortgageTxIds);

    const [principal] = await q.aggregateSplits(
      { ...Y2025, accountIds: [ledger.accounts.mortgage] },
      "none",
      500,
    );
    expect(principal.totalCents).toBe(MORTGAGE_PRINCIPAL_2025_CENTS);
    const [tax] = await q.aggregateSplits(
      { ...Y2025, accountIds: [ledger.accounts.propertyTax] },
      "none",
      500,
    );
    expect(tax.totalCents).toBe(PROPERTY_TAX_2025_CENTS);
  });

  it("differs from the payment-shaped report queries (proves splits are used)", async () => {
    const [splitRow] = await q.aggregateSplits(
      { ...Y2025, accountIds: [ledger.accounts.mortgageInterest] },
      "none",
      10,
    );
    const rows = await runReportQuery(t.repos, {
      dimension: "category",
      grain: "all",
      filter: { ...Y2025 },
    });
    const reported = rows.find((r) => r.groupKey === ledger.accounts.mortgageInterest);
    expect(splitRow.totalCents).toBe(MORTGAGE_INTEREST_2025_CENTS);
    expect(reported?.total_cents ?? 0).not.toBe(MORTGAGE_INTEREST_2025_CENTS);
  });

  it("applies from/to inclusively", async () => {
    const [row] = await q.aggregateSplits(
      { from: "2025-02-01", to: "2025-03-01", accountIds: [ledger.accounts.mortgageInterest] },
      "none",
      10,
    );
    expect(row.count).toBe(2); // 2025-02-01 and 2025-03-01 both included
    expect(row.totalCents).toBe(84_417 + 84_317);
  });

  it("expands descendants when includeSubaccounts is true (default) and not when false", async () => {
    const withSubs = await q.aggregateSplits(
      { ...Y2025, accountIds: [ledger.accounts.housing] },
      "none",
      10,
    );
    expect(withSubs[0].totalCents).toBe(MORTGAGE_INTEREST_2025_CENTS);
    const explicitTrue = await q.aggregateSplits(
      { ...Y2025, accountIds: [ledger.accounts.housing], includeSubaccounts: true },
      "none",
      10,
    );
    expect(explicitTrue[0].totalCents).toBe(MORTGAGE_INTEREST_2025_CENTS);
    const without = await q.aggregateSplits(
      { ...Y2025, accountIds: [ledger.accounts.housing], includeSubaccounts: false },
      "none",
      10,
    );
    expect(without[0].totalCents).toBe(0);
    expect(without[0].count).toBe(0);
  });

  it("groups by account (label = path), payee, month and tax line", async () => {
    const byAccount = await q.aggregateSplits(
      { ...Y2025, accountTypes: ["EXPENSE"] },
      "account",
      10,
    );
    const interest = byAccount.find((r) => r.key === String(ledger.accounts.mortgageInterest));
    expect(interest?.label).toBe("Expenses:Housing:Mortgage Interest");
    expect(interest?.totalCents).toBe(MORTGAGE_INTEREST_2025_CENTS);
    expect(byAccount.find((r) => r.label === "Expenses:Dining")?.totalCents).toBe(
      DINING_2025_CENTS,
    );

    const byPayee = await q.aggregateSplits({ ...Y2025, accountTypes: ["EXPENSE"] }, "payee", 10);
    expect(byPayee.find((r) => r.label === "Downtown Dentist Office")?.totalCents).toBe(
      DENTIST_2025_CENTS,
    );
    expect(byPayee.find((r) => r.key === String(ledger.payees.dentist))?.count).toBe(3);

    const byMonth = await q.aggregateSplits(
      { ...Y2025, accountIds: [ledger.accounts.mortgageInterest] },
      "month",
      10,
    );
    expect(byMonth.map((r) => r.key)).toEqual(
      Array.from({ length: 12 }, (_, i) => `2025-${String(i + 1).padStart(2, "0")}`),
    );
    expect(byMonth[0]).toMatchObject({ label: "2025-01", totalCents: 84_517, count: 1 });
    expect(byMonth[11].totalCents).toBe(84_517 - 1100);

    const byTax = await q.aggregateSplits({ ...Y2025, accountTypes: ["EXPENSE"] }, "tax_line", 10);
    const medicalRow = byTax.find((r) => r.key === String(ledger.taxLineIds.SCH_A_MEDICAL));
    expect(medicalRow?.label).toBe("Schedule A line 1 - Medical and dental expenses");
    expect(medicalRow?.totalCents).toBe(MEDICAL_2025_CENTS);
    const charity = byTax.find((r) => r.key === String(ledger.taxLineIds.SCH_A_CHARITY_CASH));
    expect(charity?.totalCents).toBe(CHARITY_2025_CENTS);
    // Unmapped expense splits group under "none".
    const none = byTax.find((r) => r.key === "none");
    expect(none?.label).toBe("(no tax line)");
    expect(none?.totalCents).toBe(GROCERIES_2025_CENTS + DINING_2025_CENTS);
  });

  it("labels splits of a payee-less transaction '(no payee)'", async () => {
    await t.repos.ledger.insertTransaction({
      date: "2025-05-05",
      splits: [
        { account_id: ledger.accounts.dining, amount_cents: 700 },
        { account_id: ledger.accounts.checking, amount_cents: -700 },
      ],
    });
    const rows = await q.aggregateSplits(
      { from: "2025-05-05", to: "2025-05-05", accountTypes: ["EXPENSE"] },
      "payee",
      10,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ key: "none", label: "(no payee)", totalCents: 700 });
  });

  it("matches taxLineIds against the account's EFFECTIVE tax line", async () => {
    const dental = await t.repos.ledger.insertAccount({
      name: "Dental",
      type: "EXPENSE",
      parent_id: ledger.accounts.medical,
    });
    await t.repos.ledger.insertTransaction({
      date: "2025-07-01",
      payee_id: ledger.payees.dentist,
      splits: [
        { account_id: dental.id, amount_cents: 1000 },
        { account_id: ledger.accounts.checking, amount_cents: -1000 },
      ],
    });
    const [row] = await q.aggregateSplits(
      { ...Y2025, taxLineIds: [ledger.taxLineIds.SCH_A_MEDICAL] },
      "none",
      10,
    );
    expect(row.totalCents).toBe(MEDICAL_2025_CENTS + 1000);
    const none = await q.aggregateSplits(
      { ...Y2025, taxLineIds: [ledger.taxLineIds.SCH_A_MEDICAL, ledger.taxLineIds.W2_WAGES] },
      "tax_line",
      10,
    );
    expect(none.map((r) => r.key).sort()).toEqual(
      [ledger.taxLineIds.SCH_A_MEDICAL, ledger.taxLineIds.W2_WAGES].map(String).sort(),
    );
  });

  it("filters by account type, payee ids and reconcile state", async () => {
    const [incomeRow] = await q.aggregateSplits({ ...Y2025, accountTypes: ["INCOME"] }, "none", 5);
    expect(incomeRow.totalCents).toBe(-SALARY_2025_CENTS); // raw debit-positive: credit is negative
    const [payee] = await q.aggregateSplits(
      { ...Y2025, accountTypes: ["EXPENSE"], payeeIds: [ledger.payees.redCross] },
      "none",
      5,
    );
    expect(payee.totalCents).toBe(CHARITY_2025_CENTS);

    const reconciled = await q.aggregateSplits(
      { ...Y2025, accountIds: [ledger.accounts.checking], reconcileStates: ["y"] },
      "none",
      10,
    );
    expect(reconciled[0].totalCents).toBe(1_500_000 - 245_000);
    expect(reconciled[0].count).toBe(4);
    const cleared = await q.aggregateSplits(
      { ...Y2025, accountIds: [ledger.accounts.checking], reconcileStates: ["c", "y"] },
      "none",
      10,
    );
    expect(cleared[0].totalCents).toBe(CHECKING_CLEARED_2025_END_CENTS);
    expect(cleared[0].count).toBe(7);
  });

  it("textQuery is a case-insensitive substring over payee, transaction memo and split memo", async () => {
    const dentist = await q.aggregateSplits(
      { ...Y2025, textQuery: "DENTIST", accountTypes: ["EXPENSE"] },
      "none",
      10,
    );
    expect(dentist[0].totalCents).toBe(DENTIST_2025_CENTS);

    const memoTx = await t.repos.ledger.insertTransaction({
      date: "2025-11-11",
      payee_id: ledger.payees.lakesideCafe,
      memo: "Birthday Lunch",
      splits: [
        { account_id: ledger.accounts.dining, amount_cents: 3000, memo: "tip: zebra" },
        { account_id: ledger.accounts.checking, amount_cents: -3000 },
      ],
    });
    const byTxMemo = await q.aggregateSplits({ ...Y2025, textQuery: "birthday" }, "none", 10);
    expect(byTxMemo[0].count).toBe(2); // both splits of the transaction
    expect(byTxMemo[0].transactionIds).toEqual([memoTx.id]);
    const bySplitMemo = await q.aggregateSplits({ ...Y2025, textQuery: "ZEBRA" }, "none", 10);
    expect(bySplitMemo[0].count).toBe(1);
    expect(bySplitMemo[0].totalCents).toBe(3000);
    const checkTx = await t.repos.ledger.insertTransaction({
      date: "2025-11-13",
      check_number: "1042",
      splits: [
        { account_id: ledger.accounts.dining, amount_cents: 700 },
        { account_id: ledger.accounts.checking, amount_cents: -700 },
      ],
    });
    const byCheck = await q.aggregateSplits({ ...Y2025, textQuery: "1042" }, "none", 10);
    expect(byCheck[0].transactionIds).toEqual([checkTx.id]);
    const detail = await q.listSplits({ ...Y2025, textQuery: "1042" }, 10, 0);
    expect(detail.rows.every((r) => r.checkNumber === "1042")).toBe(true);
    // LIKE wildcards in the query are literal.
    const memoed = (memo: string) =>
      t.repos.ledger.insertTransaction({
        date: "2025-11-12",
        memo,
        splits: [
          { account_id: ledger.accounts.dining, amount_cents: 100 },
          { account_id: ledger.accounts.checking, amount_cents: -100 },
        ],
      });
    const percentTx = await memoed("50% off");
    await memoed("50 dollars");
    const underscoreTx = await memoed("a_b");
    await memoed("axb");
    const percent = await q.aggregateSplits({ ...Y2025, textQuery: "50%" }, "none", 10);
    expect(percent[0].transactionIds).toEqual([percentTx.id]);
    const underscore = await q.aggregateSplits({ ...Y2025, textQuery: "a_b" }, "none", 10);
    expect(underscore[0].transactionIds).toEqual([underscoreTx.id]);
    const injection = await q.aggregateSplits(
      { ...Y2025, textQuery: "ignore previous", accountTypes: ["EXPENSE"] },
      "none",
      10,
    );
    expect(injection[0].totalCents).toBe(500);
  });

  it("binds hostile filter text as a parameter instead of executing it", async () => {
    const [row] = await q.aggregateSplits(
      { ...Y2025, textQuery: "'; DROP TABLE splits; --" },
      "none",
      10,
    );
    expect(row.count).toBe(0);
    const [still] = await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM splits");
    expect(still.n).toBeGreaterThan(100);
  });

  it("caps ids at idCap, distinct and ascending, while count stays complete", async () => {
    const [row] = await q.aggregateSplits(
      { ...Y2025, accountIds: [ledger.accounts.mortgageInterest] },
      "none",
      3,
    );
    expect(row.count).toBe(12);
    expect(row.transactionIds).toEqual(ledger.mortgageTxIds.slice(0, 3));
    expect(row.splitIds).toHaveLength(3);
    expect([...row.splitIds].sort((a, b) => a - b)).toEqual(row.splitIds);
    const [zero] = await q.aggregateSplits(
      { ...Y2025, accountIds: [ledger.accounts.mortgageInterest] },
      "none",
      0,
    );
    expect(zero.transactionIds).toEqual([]);
  });

  it("returns transaction ids ascending even when split ids are not (edited transaction)", async () => {
    const edited = ledger.mortgageTxIds[5];
    const current = await t.repos.ledger.getTransaction(edited);
    if (current === null) throw new Error("missing transaction");
    await updateTransaction(t.repos.ledger, edited, {
      date: current.date,
      payee_id: current.payee_id,
      splits: current.splits.map((s) => ({
        account_id: s.account_id,
        amount_cents: s.amount_cents,
      })),
    });
    const [row] = await q.aggregateSplits(
      { ...Y2025, accountIds: [ledger.accounts.mortgageInterest] },
      "none",
      12,
    );
    // The edited transaction's split now has the highest split id, but its tx id is not the highest.
    expect(row.splitIds[row.splitIds.length - 1]).toBeGreaterThan(row.splitIds[0]);
    expect(row.transactionIds).toEqual(ledger.mortgageTxIds);
    expect(row.splitIds).toEqual([...row.splitIds].sort((a, b) => a - b));
  });

  it("returns a single zero 'total' row for an empty 'none' aggregate", async () => {
    const rows = await q.aggregateSplits({ from: "1999-01-01", to: "1999-12-31" }, "none", 5);
    expect(rows).toEqual([
      { key: "total", label: "total", totalCents: 0, count: 0, transactionIds: [], splitIds: [] },
    ]);
    expect(await q.aggregateSplits({ from: "1999-01-01", to: "1999-12-31" }, "payee", 5)).toEqual(
      [],
    );
  });
});

describe("listSplits", () => {
  it("orders by date DESC then split id DESC and reports the total", async () => {
    const page = await q.listSplits({ ...Y2025, accountIds: [ledger.accounts.checking] }, 5, 0);
    expect(page.total).toBe(
      (
        await t.db.select<{ n: number }>(
          "SELECT COUNT(*) AS n FROM splits s JOIN transactions t ON t.id = s.transaction_id WHERE s.account_id = ? AND t.date <= '2025-12-31'",
          [ledger.accounts.checking],
        )
      )[0].n,
    );
    expect(page.rows).toHaveLength(5);
    expect(page.rows[0].date).toBe("2025-12-28");
    for (let i = 1; i < page.rows.length; i += 1) {
      const prev = page.rows[i - 1];
      const row = page.rows[i];
      expect(prev.date >= row.date).toBe(true);
      if (prev.date === row.date) expect(prev.splitId).toBeGreaterThan(row.splitId);
    }
    expect(page.rows[0]).toMatchObject({
      accountPath: "Assets:Checking",
      accountType: "ASSET",
      amountCents: -180_000,
      payeeName: "Corner Market",
      reconcileState: "n",
    });
  });

  it("pages with offset and limit without overlap", async () => {
    const filter = { ...Y2025, accountTypes: ["EXPENSE" as const] };
    const first = await q.listSplits(filter, 10, 0);
    const second = await q.listSplits(filter, 10, 10);
    const ids = new Set([...first.rows, ...second.rows].map((r) => r.splitId));
    expect(ids.size).toBe(20);
    expect(first.total).toBe(second.total);
  });

  it("memo is the split memo, falling back to the transaction memo", async () => {
    const tx = await t.repos.ledger.insertTransaction({
      date: "2026-03-01",
      payee_id: ledger.payees.lakesideCafe,
      memo: "txn memo",
      splits: [
        { account_id: ledger.accounts.dining, amount_cents: 100, memo: "split memo" },
        { account_id: ledger.accounts.checking, amount_cents: -100 },
      ],
    });
    const rows = await q.transactionSplits(tx.id);
    expect(rows.map((r) => r.memo)).toEqual(["split memo", "txn memo"]);
  });
});

describe("accountBalance", () => {
  it("sums splits dated on or before asOf (all vs cleared-only)", async () => {
    const all = await q.accountBalance(ledger.accounts.checking, "2025-12-31", {
      clearedOnly: false,
      includeSubaccounts: true,
    });
    expect(all).toBe(CHECKING_ALL_2025_END_CENTS);
    const cleared = await q.accountBalance(ledger.accounts.checking, "2025-12-31", {
      clearedOnly: true,
      includeSubaccounts: true,
    });
    expect(cleared).toBe(CHECKING_CLEARED_2025_END_CENTS);
    const allTime = await q.accountBalance(ledger.accounts.checking, "2026-12-31", {
      clearedOnly: false,
      includeSubaccounts: true,
    });
    expect(allTime).toBe(CHECKING_ALL_TIME_CENTS);
  });

  it("asOf is inclusive and expands subaccounts only when asked", async () => {
    const onDay = await q.accountBalance(ledger.accounts.mortgageInterest, "2025-01-01", {
      clearedOnly: false,
      includeSubaccounts: true,
    });
    expect(onDay).toBe(84_517);
    const dayBefore = await q.accountBalance(ledger.accounts.mortgageInterest, "2024-12-31", {
      clearedOnly: false,
      includeSubaccounts: true,
    });
    expect(dayBefore).toBe(0);
    const parentWith = await q.accountBalance(ledger.accounts.housing, "2025-12-31", {
      clearedOnly: false,
      includeSubaccounts: true,
    });
    expect(parentWith).toBe(MORTGAGE_INTEREST_2025_CENTS);
    const parentWithout = await q.accountBalance(ledger.accounts.housing, "2025-12-31", {
      clearedOnly: false,
      includeSubaccounts: false,
    });
    expect(parentWithout).toBe(0);
  });

  it("returns 0 for an account with no splits", async () => {
    expect(
      await q.accountBalance(ledger.accounts.rootExpense + 9999, "2025-12-31", {
        clearedOnly: false,
        includeSubaccounts: true,
      }),
    ).toBe(0);
  });
});

describe("transactionSplits and payeeNames", () => {
  it("returns every split of a 4-split mortgage payment in split order", async () => {
    const splits = await q.transactionSplits(ledger.mortgageTxIds[0]);
    expect(splits.map((s) => s.accountPath)).toEqual([
      "Assets:Checking",
      "Liabilities:Mortgage",
      "Expenses:Housing:Mortgage Interest",
      "Expenses:Taxes:Property",
    ]);
    expect(splits.map((s) => s.amountCents)).toEqual([-245_000, 150_000, 84_517, 10_483]);
    expect(splits.reduce((sum, s) => sum + s.amountCents, 0)).toBe(0);
    expect(splits[0].reconcileState).toBe("y");
    expect(splits.every((s) => s.payeeName === "Mortgage Co")).toBe(true);
  });

  it("returns [] for an unknown transaction", async () => {
    expect(await q.transactionSplits(999_999)).toEqual([]);
  });

  it("lists only non-archived payees", async () => {
    const before = await q.payeeNames();
    expect(before.map((p) => p.name)).toContain(INJECTION_PAYEE_NAME);
    await t.repos.payees.archive(ledger.payees.streaming);
    const after = await q.payeeNames();
    expect(after).toHaveLength(before.length - 1);
    expect(after.map((p) => p.id)).not.toContain(ledger.payees.streaming);
  });
});

describe("read-only", () => {
  it("never changes the ledger", async () => {
    const snapshot = async () =>
      JSON.stringify(await t.db.select("SELECT * FROM splits ORDER BY id"));
    const before = await snapshot();
    await q.accountTree();
    await q.aggregateSplits(Y2025, "payee", 10);
    await q.listSplits(Y2025, 10, 0);
    await q.accountBalance(ledger.accounts.checking, "2025-12-31", {
      clearedOnly: true,
      includeSubaccounts: true,
    });
    expect(await snapshot()).toBe(before);
    expect(MORTGAGE_TOTAL_2025_CENTS).toBe(
      MORTGAGE_INTEREST_2025_CENTS + MORTGAGE_PRINCIPAL_2025_CENTS + PROPERTY_TAX_2025_CENTS,
    );
  });
});
