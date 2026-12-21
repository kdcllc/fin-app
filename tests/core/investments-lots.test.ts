import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ReconciledTransactionError,
  ValidationError,
  addHolding,
  createBrokerageAccount,
  deleteInvestmentTransaction,
  rebuildLots,
  recordBuy,
  recordSell,
  transferInKind,
  updateInvestmentTransaction,
  type LedgerAccount,
  type Transaction,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

// Invented brokerages, symbols, quantities and prices only (CLAUDE.md rule 6).
const SH = 1_000_000;

describe("investment lots: rebuild, edit and delete", () => {
  let t: TestDb;
  let holding: LedgerAccount;
  let cash: LedgerAccount;
  let brokerageId: number;

  beforeEach(async () => {
    t = openTestDb();
    const b = await createBrokerageAccount(t.repos, {
      name: "Sample Brokerage",
      kind: "brokerage",
    });
    const c = await t.repos.commodities.create({
      kind: "stock",
      name: "Example Corp",
      symbol: "EXA",
    });
    holding = await addHolding(t.repos, b.account.id, c.id);
    cash = b.cash;
    brokerageId = b.account.id;
  });
  afterEach(() => t.close());

  const buy = (date: string, shares: number, costCents: number, accountId = holding.id) =>
    recordBuy(t.repos, { holdingAccountId: accountId, date, quantity: shares * SH, costCents });

  const sell = (date: string, shares: number, proceedsCents: number) =>
    recordSell(t.repos, {
      holdingAccountId: holding.id,
      date,
      quantity: shares * SH,
      proceedsCents,
    });

  /** The buy re-entered with a new cost (same date and quantity). */
  function repriced(txn: Transaction, costCents: number, accountId = holding.id) {
    const q = txn.splits.find((s) => s.account_id === accountId)?.quantity ?? 0;
    return {
      date: txn.date,
      memo: txn.memo,
      splits: [
        { account_id: accountId, amount_cents: costCents, quantity: q },
        { account_id: cash.id, amount_cents: -costCents },
      ],
    };
  }

  async function shortTermId(): Promise<number> {
    const a = (await t.repos.ledger.listAccounts()).find((x) => x.name === "Short-term");
    if (a === undefined) throw new Error("no Short-term account");
    return a.id;
  }

  async function amountOn(txnId: number, accountId: number): Promise<number | undefined> {
    const txn = await t.repos.ledger.getTransaction(txnId);
    return txn?.splits.find((s) => s.account_id === accountId)?.amount_cents;
  }

  async function assignmentsOf(accountId: number) {
    const out = [];
    for (const lot of await t.repos.lots.listByAccount(accountId)) {
      for (const a of await t.repos.lots.listAssignmentsByLot(lot.id)) {
        out.push({ open_date: lot.open_date, quantity: a.quantity, cost_cents: a.cost_cents });
      }
    }
    return out;
  }

  it("an earlier buy's new price changes the later sale's gain", async () => {
    const first = await buy("2023-01-10", 10, 100_000);
    const sale = await sell("2023-05-01", 4, 60_000);
    const st = await shortTermId();
    expect(await amountOn(sale.id, holding.id)).toBe(-40_000);
    expect(await amountOn(sale.id, st)).toBe(-20_000);

    const edited = await updateInvestmentTransaction(t.repos, first.id, repriced(first, 120_000));
    expect(edited?.splits.find((s) => s.account_id === holding.id)?.amount_cents).toBe(120_000);
    // 120,000 x 4 / 10 = 48,000 cost; gain 60,000 - 48,000 = 12,000.
    expect(await amountOn(sale.id, holding.id)).toBe(-48_000);
    expect(await amountOn(sale.id, st)).toBe(-12_000);
    const lots = await t.repos.lots.listByAccount(holding.id);
    expect(lots.map((l) => [l.quantity, l.cost_cents])).toEqual([[10 * SH, 120_000]]);
    expect(await assignmentsOf(holding.id)).toEqual([
      { open_date: "2023-01-10", quantity: 4 * SH, cost_cents: 48_000 },
    ]);
  });

  it("deleting the sale reopens its lots and removes its gain", async () => {
    await buy("2023-01-10", 10, 100_000);
    const sale = await sell("2023-05-01", 4, 60_000);
    const st = await shortTermId();
    expect(await deleteInvestmentTransaction(t.repos, sale.id)).toBe(true);
    const open = await t.repos.lots.listOpenByAccount(holding.id);
    expect(open).toHaveLength(1);
    expect(await t.repos.lots.listAssignmentsByLot(open[0].id)).toEqual([]);
    const sums = await t.db.select<{ s: number }>(
      "SELECT COALESCE(SUM(amount_cents), 0) AS s FROM splits WHERE account_id = ?",
      [st],
    );
    expect(sums[0].s).toBe(0);
    expect(await deleteInvestmentTransaction(t.repos, sale.id)).toBe(false);
  });

  it("refuses to delete a buy that a later sale needs, changing nothing", async () => {
    const first = await buy("2023-01-10", 10, 100_000);
    await sell("2023-05-01", 4, 60_000);
    await expect(deleteInvestmentTransaction(t.repos, first.id)).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(await t.repos.ledger.getTransaction(first.id)).not.toBeNull();
    expect(await assignmentsOf(holding.id)).toHaveLength(1);
  });

  it("a backdated buy changes which lot a later FIFO sale closes", async () => {
    await buy("2023-02-10", 10, 200_000);
    const sale = await sell("2023-06-01", 5, 120_000);
    const st = await shortTermId();
    expect(await amountOn(sale.id, st)).toBe(-20_000);
    await buy("2023-01-10", 10, 100_000);
    // FIFO now takes 5 sh of the earlier lot: cost 50,000, gain 70,000.
    expect(await amountOn(sale.id, holding.id)).toBe(-50_000);
    expect(await amountOn(sale.id, st)).toBe(-70_000);
  });

  it("keeps a specific-lot choice through an edit and falls back to FIFO when it no longer fits", async () => {
    const lotA = await buy("2023-01-10", 10, 100_000);
    const lotB = await buy("2023-02-10", 10, 200_000);
    const [, openB] = await t.repos.lots.listOpenByAccount(holding.id);
    const sale = await recordSell(t.repos, {
      holdingAccountId: holding.id,
      date: "2023-06-01",
      quantity: 5 * SH,
      proceedsCents: 120_000,
      lots: [{ lotId: openB.id, quantity: 5 * SH }],
    });
    const st = await shortTermId();
    expect(await amountOn(sale.id, st)).toBe(-20_000);

    await updateInvestmentTransaction(t.repos, lotA.id, repriced(lotA, 110_000));
    // Still the second lot: cost 100,000, gain 20,000.
    expect(await amountOn(sale.id, holding.id)).toBe(-100_000);
    expect(await amountOn(sale.id, st)).toBe(-20_000);

    // Shrink the chosen lot to 2 sh: the choice no longer fits, so FIFO takes lot A.
    await updateInvestmentTransaction(t.repos, lotB.id, {
      date: lotB.date,
      splits: [
        { account_id: holding.id, amount_cents: 200_000, quantity: 2 * SH },
        { account_id: cash.id, amount_cents: -200_000 },
      ],
    });
    // 110,000 x 5 / 10 = 55,000 cost; gain 65,000.
    expect(await amountOn(sale.id, holding.id)).toBe(-55_000);
    expect(await amountOn(sale.id, st)).toBe(-65_000);
  });

  it("rolls back an edit that would change a reconciled sale", async () => {
    const first = await buy("2023-01-10", 10, 100_000);
    const sale = await sell("2023-05-01", 4, 60_000);
    await t.db.execute("UPDATE splits SET reconcile_state = 'y' WHERE transaction_id = ?", [
      sale.id,
    ]);
    await expect(
      updateInvestmentTransaction(t.repos, first.id, repriced(first, 120_000)),
    ).rejects.toBeInstanceOf(ReconciledTransactionError);
    expect(await amountOn(first.id, holding.id)).toBe(100_000);
    expect(await assignmentsOf(holding.id)).toEqual([
      { open_date: "2023-01-10", quantity: 4 * SH, cost_cents: 40_000 },
    ]);
    // A memo-only edit of the buy leaves the sale alone and is allowed.
    const memoOnly = { ...repriced(first, 100_000), memo: "Edited memo" };
    expect((await updateInvestmentTransaction(t.repos, first.id, memoOnly))?.memo).toBe(
      "Edited memo",
    );
  });

  it("rebuildLots is idempotent", async () => {
    await buy("2023-01-10", 10, 100_000);
    await buy("2023-02-10", 10, 200_000);
    await sell("2023-06-01", 15, 300_000);
    const before = await assignmentsOf(holding.id);
    await rebuildLots(t.repos, holding.id);
    expect(await assignmentsOf(holding.id)).toEqual(before);
    expect(before).toEqual([
      { open_date: "2023-01-10", quantity: 10 * SH, cost_cents: 100_000 },
      { open_date: "2023-02-10", quantity: 5 * SH, cost_cents: 100_000 },
    ]);
  });

  it("re-costs a transfer in kind and the destination's lots when a source buy changes", async () => {
    const other = await createBrokerageAccount(t.repos, {
      name: "Other Brokerage",
      kind: "brokerage",
    });
    const first = await buy("2023-01-10", 10, 100_000);
    const transfer = await transferInKind(t.repos, {
      fromHoldingAccountId: holding.id,
      toBrokerageId: other.account.id,
      date: "2024-01-05",
      quantity: 6 * SH,
    });
    const dest = await addHolding(t.repos, other.account.id, holding.commodity_id as number);
    expect(await amountOn(transfer.id, dest.id)).toBe(60_000);

    await updateInvestmentTransaction(t.repos, first.id, repriced(first, 130_000));
    // 130,000 x 6 / 10 = 78,000 moves at cost.
    expect(await amountOn(transfer.id, holding.id)).toBe(-78_000);
    expect(await amountOn(transfer.id, dest.id)).toBe(78_000);
    const destLots = await t.repos.lots.listByAccount(dest.id);
    expect(destLots.map((l) => [l.open_date, l.quantity, l.cost_cents])).toEqual([
      ["2023-01-10", 6 * SH, 78_000],
    ]);
    expect(brokerageId).not.toBe(other.account.id);
  });

  describe("lots repository additions", () => {
    it("lists all lots, assignments by closing split, and updates or deletes them", async () => {
      await buy("2023-01-10", 10, 100_000);
      const sale = await sell("2023-05-01", 10, 90_000);
      const all = await t.repos.lots.listByAccount(holding.id);
      expect(all).toHaveLength(1);
      expect(await t.repos.lots.listOpenByAccount(holding.id)).toEqual([]);
      const closeSplit = sale.splits.find((s) => s.account_id === holding.id);
      const byClose = await t.repos.lots.listAssignmentsByCloseSplit(closeSplit?.id ?? 0);
      expect(byClose.map((a) => [a.lot_id, a.quantity, a.cost_cents, a.proceeds_cents])).toEqual([
        [all[0].id, 10 * SH, 100_000, 90_000],
      ]);
      expect(await t.repos.lots.listAssignmentsByAccount(holding.id)).toEqual(byClose);

      await t.repos.lots.updateCost(all[0].id, 95_000);
      await t.repos.lots.updateQuantity(all[0].id, 12 * SH);
      expect(await t.repos.lots.get(all[0].id)).toMatchObject({
        cost_cents: 95_000,
        quantity: 12 * SH,
      });
      await expect(t.repos.lots.updateCost(all[0].id, -1)).rejects.toBeInstanceOf(ValidationError);
      await expect(t.repos.lots.updateQuantity(all[0].id, 0)).rejects.toBeInstanceOf(
        ValidationError,
      );

      expect(await t.repos.lots.deleteForAccount(holding.id)).toBe(1);
      expect(await t.repos.lots.listByAccount(holding.id)).toEqual([]);
      expect(await t.repos.lots.listAssignmentsByCloseSplit(closeSplit?.id ?? 0)).toEqual([]);
    });

    it("assign runs inside withTransaction and rolls back with it", async () => {
      await buy("2023-01-10", 10, 100_000);
      const sale = await sell("2023-05-01", 4, 60_000);
      const closeSplit = sale.splits.find((s) => s.account_id === holding.id)?.id ?? 0;
      const [lot] = await t.repos.lots.listByAccount(holding.id);
      await expect(
        t.repos.withTransaction(async (tx) => {
          await tx.lots.assign({
            lot_id: lot.id,
            close_split_id: closeSplit,
            quantity: SH,
            cost_cents: 10_000,
            proceeds_cents: 15_000,
            term: "short",
          });
          throw new ValidationError("stop");
        }),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(await t.repos.lots.listAssignmentsByLot(lot.id)).toHaveLength(1);
    });
  });
});
