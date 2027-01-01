/**
 * GnuCash investments as staged files (goal investments-import, task 04). The book is the Rust
 * reader's own output for the invented `investments-book.sql` fixture, stored as
 * `investments-book-output.json` (E14); every value is invented.
 */
import { describe, expect, it } from "vitest";
import {
  contentHash,
  gnucashInvestmentFiles,
  type GnucashBook,
  type StagedInvestmentLine,
} from "../../src/core";

import { readInvestmentsBook } from "../support/gnucash-investments-golden";

const F = (n: number): string => `f${n.toString(16).padStart(31, "0")}`;
const SH = 1_000_000;

function only(book: GnucashBook) {
  const files = gnucashInvestmentFiles(book, "USD");
  expect(files).toHaveLength(1);
  return files[0];
}

describe("gnucashInvestmentFiles on the invented book", () => {
  const book = readInvestmentsBook();

  it("stages one gnucash file per brokerage parent, hinted by the parent's full path", () => {
    const file = only(book);
    expect(file.source).toBe("gnucash");
    expect(file.account_hint).toBe("Assets:Brokerage");
  });

  it("stages the expected kinds, quantities, cents, hints and keys", () => {
    const lines = only(book).lines.map((l) => ({
      key: l.line_key,
      date: l.date,
      kind: l.kind,
      sym: l.security?.symbol,
      qty: l.quantity,
      cents: l.amount_cents,
      fees: l.fees_cents,
      counter: l.counter_account_hint,
    }));
    expect(lines).toEqual([
      {
        key: `fitid:gnc:${F(4)}`,
        date: "2026-03-02",
        kind: "buy",
        sym: "ACME",
        qty: String(100 * SH),
        cents: -150000,
        fees: 0,
        counter: "Assets:Checking",
      },
      {
        key: `fitid:gnc:${F(6)}`,
        date: "2026-03-03",
        kind: "buy",
        sym: "BOLT",
        qty: String(25.5 * SH),
        cents: -60500,
        fees: 500,
        counter: null,
      },
      {
        key: `fitid:gnc:${F(9)}`,
        date: "2026-03-10",
        kind: "buy",
        sym: "FAKEX",
        qty: String(40.025 * SH),
        cents: -100000,
        fees: 0,
        counter: null,
      },
      {
        key: `fitid:gnc:${F(11)}`,
        date: "2026-05-01",
        kind: "sell",
        sym: "ACME",
        qty: String(-50 * SH),
        cents: 80000,
        fees: 0,
        counter: null,
      },
      {
        key: `fitid:gnc:${F(14)}`,
        date: "2026-06-01",
        kind: "dividend",
        sym: "BOLT",
        qty: "0",
        cents: 1200,
        fees: 0,
        counter: null,
      },
      {
        key: `fitid:gnc:${F(16)}`,
        date: "2026-06-15",
        kind: "reinvested_dividend",
        sym: "BOLT",
        qty: String(8 * SH),
        cents: 1200,
        fees: 0,
        counter: null,
      },
      {
        key: `fitid:gnc:${F(19)}`,
        date: "2026-06-20",
        kind: "dividend",
        sym: "ACME",
        qty: "0",
        cents: 900,
        fees: 0,
        counter: "Assets:Checking",
      },
      {
        key: `fitid:gnc:${F(20)}`,
        date: "2026-07-01",
        kind: "split",
        sym: "ACME",
        qty: String(50 * SH),
        cents: 0,
        fees: 0,
        counter: null,
      },
    ]);
  });

  it("carries the commodity's CUSIP, symbol, name and kind on each security", () => {
    const lines = only(book).lines;
    const sec = (sym: string) => lines.find((l) => l.security?.symbol === sym)?.security;
    expect(sec("ACME")).toEqual({
      cusip: "ZZ0000ACME1",
      symbol: "ACME",
      name: "Acme Widgets Inc",
      kind: "stock",
    });
    expect(sec("FAKEX")).toEqual({
      cusip: "ZZ0000IDXF3",
      symbol: "FAKEX",
      name: "Fake Index Fund",
      kind: "mutual_fund",
    });
  });

  it("gives every line the shared content hash", () => {
    for (const line of only(book).lines) {
      expect(line.content_hash).toBe(
        contentHash({
          date: line.date,
          security: line.security,
          quantity: line.quantity,
          amount_cents: line.amount_cents,
          kind: line.kind,
        }),
      );
      expect(line.content_hash).toMatch(/^c:[0-9a-f]{16}$/);
    }
  });

  it("stages the three prices, scaled by 1_000_000, as gnucash prices", () => {
    const prices = only(book).prices ?? [];
    expect(prices.map((p) => [p.security.symbol, p.date, p.price, p.source])).toEqual([
      ["ACME", "2026-03-02", 15_000_000, "gnucash"],
      ["BOLT", "2026-03-03", 23_500_000, "gnucash"],
      ["FAKEX", "2026-03-10", 250_000_000, "gnucash"],
    ]);
  });

  it("lists the EUR-currency purchase as unparsed with its guid and description", () => {
    const { unparsed } = only(book);
    expect(unparsed).toHaveLength(1);
    expect(unparsed[0].location).toBe("gnucash:txn:e000000000000000000000000000000a");
    expect(unparsed[0].content).toContain("e000000000000000000000000000000a");
    expect(unparsed[0].content).toContain("Buy Euro Example");
    expect(unparsed[0].content).toContain("EUR");
  });

  it("is deterministic: a second run gives identical keys and hashes", () => {
    const first = gnucashInvestmentFiles(book, "USD");
    const second = gnucashInvestmentFiles(book, "USD");
    expect(second).toEqual(first);
    const keys = (lines: StagedInvestmentLine[]) => lines.map((l) => [l.line_key, l.content_hash]);
    expect(keys(second[0].lines)).toEqual(keys(first[0].lines));
    expect(new Set(first[0].lines.map((l) => l.line_key)).size).toBe(first[0].lines.length);
  });

  it("reads quantities with the split's own denominator", () => {
    // 40.025 shares are stored as 4002500/100000; ignoring the denominator would be 1e5 times off.
    const fund = only(book).lines.find((l) => l.security?.symbol === "FAKEX");
    expect(fund?.quantity).toBe("40025000");
  });
});

describe("gnucashInvestmentFiles edge cases", () => {
  function mutate(edit: (b: GnucashBook) => void): GnucashBook {
    const b = readInvestmentsBook();
    edit(b);
    return b;
  }
  const txn = (b: GnucashBook, n: number) =>
    b.transactions.find((t) => t.txn_guid === `e${n.toString(16).padStart(31, "0")}`)!;

  it("lists a trade whose shares disagree with its value as unparsed, never dropped", () => {
    const b = mutate((book) => {
      txn(book, 2).splits.find((s) => s.split_guid === F(4))!.quantity_num = -1_000_000;
    });
    const file = only(b);
    expect(file.lines.find((l) => l.line_key.endsWith(F(4)))).toBeUndefined();
    expect(file.unparsed.map((u) => u.location)).toContain(`gnucash:txn:${txn(b, 2).txn_guid}`);
  });

  it("leaves the counter hint null when the cash split sits on the brokerage parent itself", () => {
    const b = mutate((book) => {
      const t = book.transactions.find((x) => x.splits.some((s) => s.split_guid === F(4)))!;
      const cash = t.splits.find((s) => s.account_guid === "a0000000000000000000000000000002");
      expect(cash).toBeDefined();
      cash!.account_guid = "a0000000000000000000000000000003";
    });
    const line = only(b).lines.find((l) => l.line_key.endsWith(F(4)))!;
    expect(line.counter_account_hint).toBeNull();
  });

  it("lists an inexact quantity as unparsed", () => {
    const b = mutate((book) => {
      const s = txn(book, 4).splits.find((x) => x.split_guid === F(9))!;
      s.quantity_num = 1;
      s.quantity_denom = 3;
    });
    const file = only(b);
    expect(file.unparsed.some((u) => u.content.includes("not exact"))).toBe(true);
  });

  it("lists a transaction across two securities as unparsed", () => {
    const b = mutate((book) => {
      const t = txn(book, 2);
      // ACME buy now also has a BOLT leg with shares.
      t.splits.push({
        split_guid: "f-extra",
        account_guid: "a0000000000000000000000000000006",
        memo: "",
        action: "",
        value_cents: 0,
        reconcile_state: "n",
        quantity_num: 1000,
        quantity_denom: 1000,
      });
    });
    expect(only(b).unparsed.some((u) => u.content.includes("more than one security"))).toBe(true);
  });

  it("makes one file per brokerage parent", () => {
    const b = mutate((book) => {
      book.accounts.push(
        {
          ...book.accounts.find((a) => a.name === "Brokerage")!,
          guid: "a00000000000000000000000000000b1",
          name: "Retirement",
          full_path: "Assets:Retirement",
        },
        {
          ...book.accounts.find((a) => a.name === "BOLT")!,
          guid: "a00000000000000000000000000000b2",
          parent_guid: "a00000000000000000000000000000b1",
          full_path: "Assets:Retirement:BOLT",
        },
      );
    });
    const files = gnucashInvestmentFiles(b, "USD");
    expect(files.map((f) => f.account_hint)).toEqual(["Assets:Brokerage", "Assets:Retirement"]);
    expect(files[1].lines).toEqual([]);
  });

  it("lists a price in another currency as unparsed and keeps the others", () => {
    const b = mutate((book) => {
      book.prices![0].currency = "EUR";
    });
    const file = only(b);
    expect(file.prices).toHaveLength(2);
    expect(file.unparsed.some((u) => u.location === "gnucash:price:ACME:2026-03-02")).toBe(true);
  });

  it("returns no file for a book without investment accounts", () => {
    const b = mutate((book) => {
      book.accounts = book.accounts.filter(
        (a) => a.account_type !== "STOCK" && a.account_type !== "MUTUAL",
      );
    });
    expect(gnucashInvestmentFiles(b, "USD")).toEqual([]);
  });
});
