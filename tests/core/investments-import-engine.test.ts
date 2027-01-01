import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ImportUnresolvedError,
  unresolvedLines,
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
      const [position] = await holdings(t.repos, {
        accountId: b.account.id,
        asOf: "2024-12-31",
      });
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
    it("is all-or-nothing: a cash line posting to a missing account on the 3rd line leaves no rows", async () => {
      const b = await brokerage();
      const cash = makeStagedLine({
        kind: "cash_in",
        date: "2024-01-04",
        amount_cents: 50_00,
        line_key: fitidLineKey("CASH3"),
        source_location: "row 3",
      });
      const review = await buildReview(
        t.repos,
        file([
          buy("2024-01-02", 1, 10_00),
          buy("2024-01-03", 1, 10_00),
          cash, // passes the review once an account is chosen, then the ledger refuses it
          buy("2024-01-05", 1, 10_00),
        ]),
        b.account.id,
      );
      expect(review.lines.map((l) => l.status)).toEqual([
        "ready",
        "ready",
        "needs_account",
        "ready",
      ]);
      const missing = { accounts: { [cash.line_key]: 987_654 } };
      expect(unresolvedLines(review, missing)).toEqual([]);
      const txnsBefore = await txnCount();
      const commoditiesBefore = (await t.repos.commodities.list()).length;
      await expect(commitReview(t.repos, review, missing)).rejects.toThrow();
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

  describe("stable 0.58 import rules", () => {
    it("E1: an impossible calendar date is not supported with a reason, never ready", async () => {
      const b = await brokerage();
      const review = await buildReview(
        t.repos,
        file([
          buy("2024-02-31", 1, 10_00, { line_key: fitidLineKey("D1") }),
          buy("2023-02-29", 1, 10_00, { line_key: fitidLineKey("D2") }),
          buy("2024-02-29", 1, 10_00, { line_key: fitidLineKey("D3") }), // a real leap day
          buy("2024-13-01", 1, 10_00, { line_key: fitidLineKey("D4") }),
        ]),
        b.account.id,
      );
      const byKey = (k: string) => review.lines.find((l) => l.line.line_key === fitidLineKey(k))!;
      expect(byKey("D3").status).toBe("ready");
      for (const k of ["D1", "D2", "D4"]) {
        expect(byKey(k).status).toBe("not_supported");
        expect(byKey(k).reason).toMatch(/real day/);
      }
      const result = await commitReview(t.repos, review);
      expect(result.created).toBe(1);
    });

    it("E2: different transaction ids are never repeats, however alike their content", async () => {
      const b = await brokerage();
      const review = await buildReview(
        t.repos,
        file([
          buy("2024-01-02", 1, 10_00, { line_key: fitidLineKey("T1") }),
          buy("2024-01-02", 1, 10_00, { line_key: fitidLineKey("T2") }),
          buy("2024-01-02", 1, 10_00, { line_key: "csvid:T3" }),
        ]),
        b.account.id,
      );
      expect(review.lines.map((l) => l.status)).toEqual(["ready", "ready", "ready"]);
      expect((await commitReview(t.repos, review)).created).toBe(3);
    });

    it("E2: identical id-less rows stay flagged by default and keepBoth keeps the second", async () => {
      const b = await brokerage();
      const first = buy("2024-01-02", 2, 20_00);
      const second = { ...first, line_key: `${first.line_key}#1` }; // the CSV parser's #n suffix
      const review = await buildReview(t.repos, file([first, second]), b.account.id);
      expect(review.lines.map((l) => [l.status, l.keepable])).toEqual([
        ["ready", false],
        ["duplicate", true],
      ]);
      const before = await txnCount();
      const plain = await commitReview(t.repos, review);
      expect(plain).toMatchObject({ created: 1, skippedDuplicates: 1 });
      expect(await txnCount()).toBe(before + 1);

      // A fresh account: the same rows, now kept on purpose.
      const c = await createBrokerageAccount(t.repos, {
        name: "Other Brokerage",
        kind: "brokerage",
      });
      const again = await buildReview(t.repos, file([first, second]), c.account.id);
      const kept = await commitReview(t.repos, again, { keepBoth: { [second.line_key]: true } });
      expect(kept).toMatchObject({ created: 2, skippedDuplicates: 0 });
      expect(await txnCount()).toBe(before + 3);
      // Importing the same file again writes nothing: both keys are remembered.
      const third = await buildReview(t.repos, file([first, second]), c.account.id);
      expect(third.lines.map((l) => [l.status, l.keepable])).toEqual([
        ["duplicate", false],
        ["duplicate", false],
      ]);
    });

    it("E2: keepBoth on an id-less repeat with the same key stores a distinct key", async () => {
      const b = await brokerage();
      const first = buy("2024-01-02", 2, 20_00);
      const review = await buildReview(t.repos, file([first, { ...first }]), b.account.id);
      expect(review.lines[1]).toMatchObject({ status: "duplicate", keepable: true });
      await commitReview(t.repos, review, { keepBoth: { [first.line_key]: true } });
      const keys = await t.db.select<{ line_key: string }>(
        "SELECT line_key FROM investment_import_lines ORDER BY id",
      );
      expect(keys.map((k) => k.line_key)).toEqual([first.line_key, `${first.line_key}#k1`]);
    });

    it("E2: a row already stored is never keepable", async () => {
      const b = await brokerage();
      const line = buy("2024-01-02", 2, 20_00);
      await commitReview(t.repos, await buildReview(t.repos, file([line]), b.account.id));
      const review = await buildReview(t.repos, file([{ ...line }]), b.account.id);
      expect(review.lines[0]).toMatchObject({ status: "duplicate", keepable: false });
      const before = await txnCount();
      await commitReview(t.repos, review, { keepBoth: { [line.line_key]: true } });
      expect(await txnCount()).toBe(before);
    });

    it("E24: an OFX trade with a CUSIP and the same trade in a CSV naming only the symbol overlap", async () => {
      const b = await brokerage();
      const ofx = buy("2024-01-02", 10, 1000_00, { line_key: fitidLineKey("O9") });
      await commitReview(t.repos, await buildReview(t.repos, file([ofx]), b.account.id));
      const csv = buy("2024-01-02", 10, 1000_00, {
        security: { ...EXA, cusip: null },
        line_key: "csvid:C9",
      });
      expect(csv.content_hash).not.toBe(ofx.content_hash); // the parsers alone cannot know
      const review = await buildReview(t.repos, file([csv], { source: "csv" }), b.account.id);
      expect(review.lines[0].status).toBe("duplicate");
      expect(review.lines[0].keepable).toBe(false);
    });

    it("E24: the overlap is also caught the other way round (CSV first, OFX after)", async () => {
      const b = await brokerage();
      const csv = buy("2024-01-02", 10, 1000_00, {
        security: { ...EXA, cusip: null },
        line_key: "csvid:C8",
      });
      await commitReview(
        t.repos,
        await buildReview(t.repos, file([csv], { source: "csv" }), b.account.id),
      );
      const ofx = buy("2024-01-02", 10, 1000_00, { line_key: fitidLineKey("O8") });
      const review = await buildReview(t.repos, file([ofx]), b.account.id);
      expect(review.lines[0].status).toBe("duplicate");
    });

    it("E3: an opening position dated after the sale it covers is refused with a reason", async () => {
      const b = await brokerage();
      const sale = sell("2024-03-01", 5, 600_00, { line_key: fitidLineKey("S3") });
      const review = await buildReview(t.repos, file([sale]), b.account.id);
      const opening = (date: string) => ({
        basis: {
          [sale.line_key]: {
            kind: "opening" as const,
            date,
            quantity: qty(5),
            cost_cents: 500_00,
          },
        },
      });
      const late = unresolvedLines(review, opening("2024-03-02"));
      expect(late).toHaveLength(1);
      expect(late[0].reason).toMatch(/after the 2024-03-01 sale/);
      const before = await txnCount();
      await expect(commitReview(t.repos, review, opening("2024-03-02"))).rejects.toBeInstanceOf(
        ImportUnresolvedError,
      );
      expect(await txnCount()).toBe(before);
      expect(unresolvedLines(review, opening("2024-02-30"))[0].reason).toMatch(/not a real day/);
      // On the sale's own day is allowed (the boundary).
      expect(unresolvedLines(review, opening("2024-03-01"))).toEqual([]);
      await commitReview(t.repos, review, opening("2024-03-01"));
    });

    it("E7: capital gain distributions commit as long- and short-term gains", async () => {
      const b = await brokerage();
      const gain = (kind: "capital_gain_long" | "capital_gain_short", key: string, cents: number) =>
        makeStagedLine({
          kind,
          date: "2024-04-01",
          security: EXA,
          amount_cents: cents,
          line_key: fitidLineKey(key),
          source_location: key,
        });
      const review = await buildReview(
        t.repos,
        file([gain("capital_gain_long", "G1", 12_34), gain("capital_gain_short", "G2", 5_00)]),
        b.account.id,
      );
      expect(review.lines.map((l) => l.status)).toEqual(["ready", "ready"]);
      await commitReview(t.repos, review);
      const rows = await t.db.select<{ name: string; amount_cents: number }>(
        `SELECT a.name AS name, SUM(s.amount_cents) AS amount_cents FROM splits s
         JOIN accounts a ON a.id = s.account_id WHERE a.name IN ('Long-term', 'Short-term')
         GROUP BY a.name ORDER BY a.name`,
      );
      expect(rows).toEqual([
        { name: "Long-term", amount_cents: -12_34 },
        { name: "Short-term", amount_cents: -5_00 },
      ]);
    });

    it("E4: rescales staged quantities to a commodity whose scale is not 1e6", async () => {
      const b = await brokerage();
      await t.repos.commodities.create({
        kind: "stock",
        name: "Coarse Co",
        symbol: "CRS",
        quantity_scale: 100,
      });
      const coarse: StagedSecurity = {
        cusip: null,
        symbol: "CRS",
        name: "Coarse Co",
        kind: "stock",
      };
      const line = buy("2024-01-02", 1.5, 30_00, { security: coarse });
      await commitReview(t.repos, await buildReview(t.repos, file([line]), b.account.id));
      const lots = await t.db.select<{ quantity: number }>("SELECT quantity FROM lots");
      expect(lots).toEqual([{ quantity: 150 }]);
      // Selling 1 of the 1.5 shares fits; selling 2 afterwards does not.
      const big = sell("2024-02-01", 2, 40_00, { security: coarse, line_key: fitidLineKey("SX") });
      const ok = sell("2024-02-01", 1, 20_00, { security: coarse, line_key: fitidLineKey("SY") });
      const review = await buildReview(t.repos, file([ok, big]), b.account.id);
      expect(review.lines.map((l) => l.status)).toEqual(["ready", "basis_unknown"]);
    });
  });

  describe("module schema", () => {
    const limit2027 = async (db: TestDb["db"]) =>
      db.select<{ amount_cents: number }>(
        "SELECT amount_cents FROM contribution_limits WHERE tax_year = 2027 AND limit_kind = 'hsa_catch_up_55'",
      );
    const tablesOf = async (db: TestDb["db"]) =>
      (await db.select<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'")).map(
        (r) => r.name,
      );

    it("E26: a legacy v1 book catches up to schema 2 and 3 in TS, keeping its rows", async () => {
      const old = openTestDb({
        newBook: true,
        modules: ["investments"],
        moduleVersions: { investments: 1 },
      });
      try {
        expect(await tablesOf(old.db)).not.toContain("investment_imports");
        expect(await limit2027(old.db)).toEqual([]);
        const b = await createBrokerageAccount(old.repos, {
          name: "Old Brokerage",
          kind: "brokerage",
        });
        await old.db.applyModuleSchema!("investments");
        expect(await tablesOf(old.db)).toEqual(
          expect.arrayContaining(["investment_imports", "investment_import_lines"]),
        );
        expect(await old.repos.moduleSchema.version("investments")).toBe(3);
        expect(await limit2027(old.db)).toEqual([{ amount_cents: 100000 }]);
        expect(await old.repos.investmentAccounts.get(b.account.id)).not.toBeNull();
        expect(await old.repos.investmentImports.listImports()).toEqual([]);
      } finally {
        old.close();
      }
    });

    it("E26: a book already at schema 2 catches up to 3 and keeps a 2027 row the user set", async () => {
      const old = openTestDb({
        newBook: true,
        modules: ["investments"],
        moduleVersions: { investments: 2 },
      });
      try {
        expect(await old.repos.moduleSchema.version("investments")).toBe(2);
        expect(await tablesOf(old.db)).toContain("investment_imports");
        await old.db.execute(
          "INSERT INTO contribution_limits (tax_year, limit_kind, amount_cents, source_url, edited) VALUES (2027, 'hsa_catch_up_55', 123400, NULL, 1)",
        );
        await old.db.applyModuleSchema!("investments");
        expect(await old.repos.moduleSchema.version("investments")).toBe(3);
        expect(await limit2027(old.db)).toEqual([{ amount_cents: 123400 }]);
      } finally {
        old.close();
      }
    });
  });
});

describe("investment import engine: legacy re-import (fix cycle 1)", () => {
  let t: TestDb;
  beforeEach(() => {
    t = openTestDb({ newBook: true, modules: ["investments"] });
  });
  afterEach(() => t.close());

  it("a CSV row stored before 0.58 (fitid key, security-less hash) is a duplicate again", async () => {
    const b = await createBrokerageAccount(t.repos, {
      name: "Sample Brokerage",
      kind: "brokerage",
    });
    // Pre-0.58 parser: `fitid:<id>` key and the security dropped from an interest row.
    const old = makeStagedLine({
      kind: "interest",
      date: "2024-05-01",
      security: null,
      amount_cents: 125,
      source_location: "row 2",
      line_key: fitidLineKey("901"),
    });
    await commitReview(
      t.repos,
      await buildReview(t.repos, file([old], { source: "csv" }), b.account.id),
    );
    // New parser: `csvid:` key, the symbol stays on the line.
    const now = makeStagedLine({
      kind: "interest",
      date: "2024-05-01",
      security: { cusip: null, symbol: "CASHX", name: "CASHX", kind: "stock" },
      amount_cents: 125,
      source_location: "row 2",
      line_key: "csvid:901",
    });
    const review = await buildReview(t.repos, file([now], { source: "csv" }), b.account.id);
    expect(review.lines.map((l) => l.status)).toEqual(["duplicate"]);
    // Same hash route with a different id: the key does not match (`fitid:902` is not stored), so
    // this duplicate comes from the legacy hash alone (same date, amount, kind). The key route is
    // guarded separately below, where every hash differs.
    const other = await buildReview(
      t.repos,
      file([{ ...now, line_key: "csvid:902" }], { source: "csv" }),
      b.account.id,
    );
    expect(other.lines[0].status).toBe("duplicate"); // legacy hash (same date, amount, kind)
  });

  it("a CSV row whose content hash differs is still a duplicate when the legacy fitid key matches", async () => {
    const b = await createBrokerageAccount(t.repos, {
      name: "Sample Brokerage",
      kind: "brokerage",
    });
    const old = makeStagedLine({
      kind: "interest",
      date: "2024-05-01",
      security: null,
      amount_cents: 125,
      source_location: "row 2",
      line_key: fitidLineKey("903"),
    });
    await commitReview(
      t.repos,
      await buildReview(t.repos, file([old], { source: "csv" }), b.account.id),
    );
    // A different date and amount: neither the content hash nor the legacy hash can match, so
    // only the `fitid:903` key stored before the upgrade can mark this row.
    const edited = makeStagedLine({
      kind: "interest",
      date: "2024-05-09",
      security: { cusip: null, symbol: "CASHX", name: "CASHX", kind: "stock" },
      amount_cents: 999,
      source_location: "row 2",
      line_key: "csvid:903",
    });
    const sameId = await buildReview(t.repos, file([edited], { source: "csv" }), b.account.id);
    expect(sameId.lines.map((l) => l.status)).toEqual(["duplicate"]);
    // Precondition for the proof: without the matching id the same edited row is new.
    const otherId = await buildReview(
      t.repos,
      file([{ ...edited, line_key: "csvid:904" }], { source: "csv" }),
      b.account.id,
    );
    expect(otherId.lines.map((l) => l.status)).not.toContain("duplicate");
  });

  it("E25: a cash-only GnuCash transaction the full import stored is not staged again", async () => {
    const b = await createBrokerageAccount(t.repos, {
      name: "Sample Brokerage",
      kind: "brokerage",
    });
    const guid = "f000000000000000000000000000000a";
    const rootA = (await t.repos.ledger.getSystemAccount("root_asset"))!;
    const rootI = (await t.repos.ledger.getSystemAccount("root_income"))!;
    const bank = (
      await t.repos.ledger.insertAccount({ name: "Bank", type: "ASSET", parent_id: rootA.id })
    ).id;
    const inc = (
      await t.repos.ledger.insertAccount({ name: "Interest", type: "INCOME", parent_id: rootI.id })
    ).id;
    await t.repos.ledger.insertTransaction({
      date: "2024-06-01",
      memo: "invented",
      source: "gnucash",
      external_ref: guid,
      splits: [
        { account_id: bank, amount_cents: 777 },
        { account_id: inc, amount_cents: -777 },
      ],
    });
    const fresh = makeStagedLine({
      kind: "cash_in",
      date: "2024-06-02",
      amount_cents: 555,
      source_location: "gnucash:txn:f000000000000000000000000000000b",
      line_key: fitidLineKey("gnc:s2"),
    });
    const imported = makeStagedLine({
      kind: "cash_in",
      date: "2024-06-01",
      amount_cents: 777,
      source_location: `gnucash:txn:${guid}`,
      line_key: fitidLineKey("gnc:s1"),
    });
    const review = await buildReview(
      t.repos,
      file([imported, fresh], { source: "gnucash" }),
      b.account.id,
    );
    const byKey = Object.fromEntries(review.lines.map((l) => [l.line.line_key, l.status]));
    expect(byKey["fitid:gnc:s1"]).toBe("duplicate");
    expect(byKey["fitid:gnc:s2"]).not.toBe("duplicate");
  });
});
