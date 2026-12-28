import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ImportUnresolvedError,
  buildReview,
  commitReview,
  contentHash,
  createBrokerageAccount,
  fitidLineKey,
  hashedLineKey,
  holdings,
  makeStagedLine,
  parseScaledDecimal,
  recordCashTransfer,
  recordOpeningPosition,
  addHolding,
  gnucashInvestmentFiles,
  guessInvestmentCsvMapping,
  investmentCsvHeaderSignature,
  isInvestmentOfx,
  loadInvestmentCsvMapping,
  parseInvestmentCsv,
  parseInvestmentOfx,
  saveInvestmentCsvMapping,
  type ParsedInvestmentFile,
  type StagedInvestmentLine,
  type StagedSecurity,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

// Invented brokerages, FAKE CUSIPs/tickers, quantities and prices only (CLAUDE.md rule 6).
// Quantities are integer strings scaled by 1_000_000 (1 share = "1000000").
const SH = 1_000_000;
const qty = (shares: number): string => String(Math.round(shares * SH));

const EXA: StagedSecurity = {
  cusip: "000EXA001",
  symbol: "EXA",
  name: "Example Alpha",
  kind: "stock",
};
const EXB: StagedSecurity = {
  cusip: null,
  symbol: "exb",
  name: "Example Beta Fund",
  kind: "mutual_fund",
};

function buy(
  date: string,
  shares: number,
  cents: number,
  extra: Partial<StagedInvestmentLine> = {},
) {
  return makeStagedLine({
    kind: "buy",
    date,
    security: EXA,
    quantity: qty(shares),
    amount_cents: -cents,
    source_location: "row 1",
    ...extra,
  });
}

function sell(
  date: string,
  shares: number,
  cents: number,
  extra: Partial<StagedInvestmentLine> = {},
) {
  return makeStagedLine({
    kind: "sell",
    date,
    security: EXA,
    quantity: qty(-shares),
    amount_cents: cents,
    source_location: "row 2",
    ...extra,
  });
}

function file(
  lines: StagedInvestmentLine[],
  extra: Partial<ParsedInvestmentFile> = {},
): ParsedInvestmentFile {
  return { source: "ofx", account_hint: "1234", lines, unparsed: [], ...extra };
}

describe("investment import engine", () => {
  let t: TestDb;
  beforeEach(() => {
    t = openTestDb({ newBook: true, modules: ["investments"] });
  });
  afterEach(() => t.close());

  async function brokerage() {
    return createBrokerageAccount(t.repos, { name: "Sample Brokerage", kind: "brokerage" });
  }

  async function txnCount(): Promise<number> {
    const rows = await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM transactions");
    return rows[0].n;
  }

  async function importRows(): Promise<number> {
    const a = await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM investment_imports");
    const b = await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM investment_import_lines");
    return a[0].n + b[0].n;
  }

  describe("helpers", () => {
    it("hashes the same trade equally whatever the source and key", () => {
      const a = buy("2024-03-01", 10, 100_00, { line_key: fitidLineKey("T1") });
      const b = buy("2024-03-01", 10, 100_00, { security: { ...EXA, cusip: null } });
      // CUSIP in one source, ticker in the other: hash on the same identity needs the same key,
      // so the CSV side of a CUSIP-bearing OFX trade carries the CUSIP when it knows it.
      expect(a.content_hash).toBe(contentHash({ ...a }));
      expect(a.content_hash).not.toBe(b.content_hash);
      const c = buy("2024-03-01", 10, 100_00, { security: { ...EXA, symbol: null } });
      expect(c.content_hash).toBe(a.content_hash);
      expect(a.line_key).toBe("fitid:T1");
      expect(b.line_key).toMatch(/^h:[0-9a-f]{16}$/);
      expect(b.line_key).toBe(hashedLineKey(b));
      expect(a.content_hash).toMatch(/^c:[0-9a-f]{16}$/);
    });

    it("reads decimals into scaled integer strings", () => {
      expect(parseScaledDecimal("12.5")).toBe("12500000");
      expect(parseScaledDecimal("-1,234.0000005")).toBe("-1234000001");
      expect(parseScaledDecimal("abc")).toBeNull();
    });
  });

  describe("scaffolds", () => {
    it("exposes every frozen parser signature (bodies not implemented yet)", () => {
      for (const fn of [
        parseInvestmentOfx,
        isInvestmentOfx,
        guessInvestmentCsvMapping,
        parseInvestmentCsv,
        investmentCsvHeaderSignature,
        loadInvestmentCsvMapping,
        saveInvestmentCsvMapping,
        gnucashInvestmentFiles,
      ]) {
        expect(typeof fn).toBe("function");
      }
    });
  });

  describe("review", () => {
    it("matches securities by CUSIP then ticker and creates new ones only at commit", async () => {
      const b = await brokerage();
      const known = await t.repos.commodities.create({
        kind: "stock",
        name: "Example Alpha Corp",
        symbol: "OLD",
        cusip: "000EXA001",
      });
      const byTicker = await t.repos.commodities.create({
        kind: "mutual_fund",
        name: "Example Beta",
        symbol: "EXB",
      });
      const fresh: StagedSecurity = {
        cusip: "000NEW009",
        symbol: "NEWX",
        name: "New Co",
        kind: "etf",
      };
      const review = await buildReview(
        t.repos,
        file([
          buy("2024-01-02", 1, 10_00),
          buy("2024-01-03", 1, 10_00, { security: EXB }),
          buy("2024-01-04", 1, 10_00, { security: fresh }),
        ]),
        b.account.id,
      );
      const by = (key: string) => review.securities.find((s) => s.key === key);
      expect(by("000EXA001")).toMatchObject({ commodityId: known.id, isNew: false });
      expect(by("EXB")).toMatchObject({ commodityId: byTicker.id, isNew: false });
      expect(by("000NEW009")).toMatchObject({ commodityId: null, isNew: true });
      expect((await t.repos.commodities.list()).length).toBe(2); // review wrote nothing
      await commitReview(t.repos, review);
      const after = await t.repos.commodities.list();
      expect(after.map((c) => c.symbol).sort()).toEqual(["EXB", "NEWX", "OLD"]);
      expect(after.find((c) => c.symbol === "NEWX")).toMatchObject({
        cusip: "000NEW009",
        kind: "etf",
      });
    });

    it("marks fields that do not fit their kind as not supported and passes unparsed through", async () => {
      const b = await brokerage();
      const unparsed = [{ location: "row 9", content: "ODD,ROW" }];
      const bad = buy("2024-01-02", 1, 10_00, { security: null });
      const review = await buildReview(t.repos, { ...file([bad]), unparsed }, b.account.id);
      expect(review.lines[0].status).toBe("not_supported");
      expect(review.unparsed).toEqual(unparsed);
    });
  });

  describe("duplicates", () => {
    it("writes nothing the second time the same file is committed", async () => {
      const b = await brokerage();
      const parsed = file([
        buy("2024-01-02", 10, 1000_00, { line_key: fitidLineKey("A1") }),
        makeStagedLine({
          kind: "dividend",
          date: "2024-02-01",
          amount_cents: 5_00,
          line_key: fitidLineKey("A2"),
          source_location: "x",
        }),
      ]);
      const first = await commitReview(t.repos, await buildReview(t.repos, parsed, b.account.id));
      expect(first.created).toBe(2);
      const before = await txnCount();
      const again = await buildReview(t.repos, parsed, b.account.id);
      expect(again.lines.map((l) => l.status)).toEqual(["duplicate", "duplicate"]);
      const second = await commitReview(t.repos, again);
      expect(second.created).toBe(0);
      expect(await txnCount()).toBe(before);
    });

    it("flags a repeat inside one file", async () => {
      const b = await brokerage();
      const line = buy("2024-01-02", 10, 1000_00, { line_key: fitidLineKey("R1") });
      const review = await buildReview(t.repos, file([line, { ...line }]), b.account.id);
      expect(review.lines.map((l) => l.status)).toEqual(["ready", "duplicate"]);
    });

    it("catches an OFX trade re-exported in a CSV through the content hash", async () => {
      const b = await brokerage();
      const ofx = buy("2024-01-02", 10, 1000_00, { line_key: fitidLineKey("O1") });
      await commitReview(t.repos, await buildReview(t.repos, file([ofx]), b.account.id));
      const csv = buy("2024-01-02", 10, 1000_00); // no id: h: key, same content
      expect(csv.line_key.startsWith("h:")).toBe(true);
      const review = await buildReview(t.repos, file([csv], { source: "csv" }), b.account.id);
      expect(review.lines[0].status).toBe("duplicate");
      const before = await txnCount();
      await commitReview(t.repos, review);
      expect(await txnCount()).toBe(before);
      // the new key is remembered as a skipped duplicate
      const rows = await t.db.select<{ action: string }>(
        "SELECT action FROM investment_import_lines WHERE line_key = ?",
        [csv.line_key],
      );
      expect(rows).toEqual([{ action: "skipped_duplicate" }]);
    });
  });

  describe("cost basis", () => {
    it("blocks a sale with no basis until an opening position or a skip resolves it", async () => {
      const b = await brokerage();
      const lines = [sell("2024-03-01", 5, 600_00, { line_key: fitidLineKey("S1") })];
      const review = await buildReview(t.repos, file(lines), b.account.id);
      expect(review.lines[0].status).toBe("basis_unknown");
      const before = await txnCount();
      await expect(commitReview(t.repos, review)).rejects.toBeInstanceOf(ImportUnresolvedError);
      expect(await txnCount()).toBe(before);
      expect(await importRows()).toBe(0);

      await commitReview(t.repos, review, {
        basis: {
          [lines[0].line_key]: {
            kind: "opening",
            date: "2024-01-01",
            quantity: qty(5),
            cost_cents: 500_00,
          },
        },
      });
      const commodity = (await t.repos.commodities.list())[0];
      const holding = (await t.repos.ledger.listAccounts()).find(
        (a) => a.commodity_id === commodity.id,
      )!;
      const gains = await t.repos.lots.listAssignmentsByAccount(holding.id);
      expect(gains).toHaveLength(1);
      expect(gains[0]).toMatchObject({
        quantity: 5 * SH,
        cost_cents: 500_00,
        proceeds_cents: 600_00,
      });
    });

    it("counts earlier staged buys and the book's own lots as basis", async () => {
      const b = await brokerage();
      const review = await buildReview(
        t.repos,
        file([
          buy("2024-01-02", 10, 1000_00),
          sell("2024-02-01", 4, 500_00),
          sell("2024-02-02", 7, 900_00),
        ]),
        b.account.id,
      );
      expect(review.lines.map((l) => l.status)).toEqual(["ready", "ready", "basis_unknown"]);
      // user skips the oversold line: the rest commits
      const skip = review.lines[2].line.line_key;
      const result = await commitReview(t.repos, review, { basis: { [skip]: { kind: "skip" } } });
      expect(result).toMatchObject({ created: 2, skippedByUser: 1 });
    });

    it("keeps lots and quantities right after buy, sell and split", async () => {
      const b = await brokerage();
      const split = makeStagedLine({
        kind: "split",
        date: "2024-03-01",
        security: EXA,
        quantity: qty(10), // +10 units on 20 held (a 3-for-2)
        amount_cents: 0,
        source_location: "x",
      });
      await commitReview(
        t.repos,
        await buildReview(
          t.repos,
          file([
            buy("2024-01-02", 10, 1000_00),
            buy("2024-02-01", 10, 3000_00),
            split,
            sell("2024-04-01", 15, 2000_00),
          ]),
          b.account.id,
        ),
      );
      const [position] = await holdings(t.repos, b.account.id, "2024-12-31");
      // 20 shares, split +10 (x1.5) -> 30, FIFO sale of 15 closes the first lot (cost 1000.00).
      expect(position.quantity).toBe(15 * SH);
      expect(position.costBasisCents).toBe(3000_00);
    });
  });

  describe("counter accounts", () => {
    async function checking() {
      const asset = (await t.repos.ledger.listAccounts()).find(
        (a) => a.system_role === "root_asset",
      )!;
      return t.repos.ledger.insertAccount({ name: "Checking", type: "ASSET", parent_id: asset.id });
    }

    it("blocks a cash line until the counter account is chosen, then writes a two-split transfer", async () => {
      const b = await brokerage();
      const chk = await checking();
      const deposit = makeStagedLine({
        kind: "cash_in",
        date: "2024-01-05",
        amount_cents: 250_00,
        line_key: fitidLineKey("C1"),
        source_location: "x",
      });
      const review = await buildReview(t.repos, file([deposit]), b.account.id);
      expect(review.lines[0].status).toBe("needs_account");
      await expect(commitReview(t.repos, review)).rejects.toBeInstanceOf(ImportUnresolvedError);
      expect(await importRows()).toBe(0);
      const result = await commitReview(t.repos, review, {
        accounts: { [deposit.line_key]: chk.id },
      });
      const txn = await t.repos.ledger.getTransaction(result.transactionIds[0]);
      expect(txn!.splits.map((s) => [s.account_id, s.amount_cents]).sort()).toEqual(
        [
          [b.cash.id, 250_00],
          [chk.id, -250_00],
        ].sort(),
      );
    });

    it("resolves a hint by the account's full path and moves the cash of a hinted buy", async () => {
      const b = await brokerage();
      const chk = await checking();
      const hinted = buy("2024-01-02", 1, 100_00, { counter_account_hint: "Assets:Checking" });
      const review = await buildReview(t.repos, file([hinted]), b.account.id);
      expect(review.lines[0]).toMatchObject({ status: "ready", counterAccountId: chk.id });
      const result = await commitReview(t.repos, review);
      expect(result.transactionIds).toHaveLength(2);
      const transfer = await t.repos.ledger.getTransaction(result.transactionIds[1]);
      expect(transfer!.splits.find((s) => s.account_id === chk.id)!.amount_cents).toBe(-100_00);
      // brokerage cash nets to zero: the buy took it, the transfer put it back
      const cashRows = await t.repos.ledger.listSplitsForAccount(b.cash.id);
      expect(cashRows.reduce((sum, s) => sum + s.amount_cents, 0)).toBe(0);
    });

    it("needs an answer for an unmatched hint and takes it by hint text", async () => {
      const b = await brokerage();
      const chk = await checking();
      const hinted = buy("2024-01-02", 1, 100_00, { counter_account_hint: "Old Bank" });
      const review = await buildReview(t.repos, file([hinted]), b.account.id);
      expect(review.lines[0].status).toBe("needs_account");
      await expect(commitReview(t.repos, review)).rejects.toBeInstanceOf(ImportUnresolvedError);
      await commitReview(t.repos, review, { accounts: { "Old Bank": chk.id } });
    });

    it("recordCashTransfer and recordOpeningPosition validate and post", async () => {
      const b = await brokerage();
      const chk = await checking();
      await expect(
        recordCashTransfer(t.repos, {
          investmentAccountId: b.account.id,
          counterAccountId: chk.id,
          date: "2024-01-01",
          amount_cents: 0,
        }),
      ).rejects.toThrow(/other than zero/);
      await expect(
        recordCashTransfer(t.repos, {
          investmentAccountId: b.account.id,
          counterAccountId: b.cash.id,
          date: "2024-01-01",
          amount_cents: 5,
        }),
      ).rejects.toThrow(/own cash/);
      const out = await recordCashTransfer(t.repos, {
        investmentAccountId: b.account.id,
        counterAccountId: chk.id,
        date: "2024-01-01",
        amount_cents: -75_00,
      });
      expect(out.splits.find((s) => s.account_id === b.cash.id)!.amount_cents).toBe(-75_00);

      const commodity = await t.repos.commodities.create({
        kind: "stock",
        name: "Example",
        symbol: "EXO",
      });
      const open = await recordOpeningPosition(t.repos, {
        investmentAccountId: b.account.id,
        commodityId: commodity.id,
        date: "2023-12-31",
        quantity: 3 * SH,
        cost_cents: 300_00,
      });
      const opening = (await t.repos.ledger.getSystemAccount("opening_balances"))!;
      expect(open.splits.find((s) => s.account_id === opening.id)!.amount_cents).toBe(-300_00);
      const holding = await addHolding(t.repos, b.account.id, commodity.id);
      expect((await t.repos.lots.listOpenByAccount(holding.id))[0]).toMatchObject({
        quantity: 3 * SH,
        cost_cents: 300_00,
      });
    });
  });

  describe("commit", () => {
    it("is all-or-nothing: a failure on the 3rd line leaves no rows", async () => {
      const b = await brokerage();
      const review = await buildReview(
        t.repos,
        file([
          buy("2024-01-02", 1, 10_00),
          buy("2024-01-03", 1, 10_00),
          buy("2024-02-31", 1, 10_00), // not a real day: the ledger refuses it
          buy("2024-01-05", 1, 10_00),
        ]),
        b.account.id,
      );
      expect(review.lines.every((l) => l.status === "ready")).toBe(true);
      const txnsBefore = await txnCount();
      const commoditiesBefore = (await t.repos.commodities.list()).length;
      await expect(commitReview(t.repos, review)).rejects.toThrow();
      expect(await txnCount()).toBe(txnsBefore);
      expect(await importRows()).toBe(0);
      expect((await t.repos.commodities.list()).length).toBe(commoditiesBefore);
      const lots = await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM lots");
      expect(lots[0].n).toBe(0);
    });

    it("writes staged prices once per commodity, date and source", async () => {
      const b = await brokerage();
      const parsed = file([buy("2024-01-02", 1, 10_00)], {
        prices: [{ security: EXA, date: "2024-01-31", price: 12_500_000, source: "import" }],
      });
      await commitReview(t.repos, await buildReview(t.repos, parsed, b.account.id));
      const commodity = (await t.repos.commodities.list())[0];
      const prices = await t.repos.prices.listByCommodity(commodity.id);
      expect(prices).toMatchObject([{ date: "2024-01-31", price: 12_500_000, source: "import" }]);
    });

    it("stores the import with its counts", async () => {
      const b = await brokerage();
      const parsed = file([buy("2024-01-02", 1, 10_00)], {
        unparsed: [{ location: "r", content: "c" }],
      });
      const result = await commitReview(
        t.repos,
        await buildReview(t.repos, parsed, b.account.id, "stmt.ofx"),
      );
      const [imp] = await t.repos.investmentImports.listImports(b.account.id);
      expect(imp).toMatchObject({
        id: result.importId,
        file_name: "stmt.ofx",
        created_count: 1,
        unparsed_count: 1,
      });
    });
  });

  describe("module schema", () => {
    it("upgrading from v1 to v2 keeps existing rows and adds both tables", async () => {
      const old = openTestDb({
        newBook: true,
        modules: ["investments"],
        moduleVersions: { investments: 1 },
      });
      try {
        const tables = async () =>
          (
            await old.db.select<{ name: string }>(
              "SELECT name FROM sqlite_master WHERE type='table'",
            )
          ).map((r) => r.name);
        expect(await tables()).not.toContain("investment_imports");
        const b = await createBrokerageAccount(old.repos, {
          name: "Old Brokerage",
          kind: "brokerage",
        });
        await old.db.applyModuleSchema!("investments");
        expect(await tables()).toEqual(
          expect.arrayContaining(["investment_imports", "investment_import_lines"]),
        );
        expect(await old.repos.moduleSchema.version("investments")).toBe(2);
        expect(await old.repos.investmentAccounts.get(b.account.id)).not.toBeNull();
        expect(await old.repos.investmentImports.listImports()).toEqual([]);
      } finally {
        old.close();
      }
    });
  });
});
