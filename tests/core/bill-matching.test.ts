import { describe, expect, it } from "vitest";
import { suggestBillMatches } from "../../src/core";
import type { BillForMatch, BillTxnCandidate } from "../../src/core";

function bill(over: Partial<BillForMatch> & { bill_id: number }): BillForMatch {
  return {
    payee_id: 1,
    payee_name: "Northwind Power",
    amount_due_cents: 12345,
    due_date: "2026-03-20",
    statement_date: "2026-03-01",
    ...over,
  };
}

function txn(over: Partial<BillTxnCandidate> & { transaction_id: number }): BillTxnCandidate {
  return {
    date: "2026-03-18",
    payee_id: 1,
    payee_name: "Northwind Power",
    memo: null,
    amount_cents: 12345,
    ...over,
  };
}

describe("suggestBillMatches", () => {
  it("rates same payee + exact amount inside the window as high", () => {
    const [r] = suggestBillMatches([bill({ bill_id: 1 })], [txn({ transaction_id: 10 })], [], []);
    expect(r.suggestions).toHaveLength(1);
    expect(r.suggestions[0]).toMatchObject({ transaction_id: 10, confidence: "high" });
  });

  it("matches the payee by key when ids differ", () => {
    const [r] = suggestBillMatches(
      [bill({ bill_id: 1 })],
      [txn({ transaction_id: 10, payee_id: 99, payee_name: "NORTHWIND POWER 4411" })],
      [],
      [],
    );
    expect(r.suggestions[0].confidence).toBe("high");
  });

  it("rates a close amount as low and a different payee with the exact amount as low", () => {
    const [r] = suggestBillMatches(
      [bill({ bill_id: 1 })],
      [
        txn({ transaction_id: 10, amount_cents: 12000 }),
        txn({ transaction_id: 11, payee_id: 2, payee_name: "Other Co" }),
        txn({ transaction_id: 12, amount_cents: 99999 }),
      ],
      [],
      [],
    );
    const byId = Object.fromEntries(r.suggestions.map((s) => [s.transaction_id, s.confidence]));
    expect(byId).toEqual({ 10: "low", 11: "low" });
  });

  it("an exact match beats a low guess for the same transaction", () => {
    const bills = [
      bill({ bill_id: 1, payee_id: 1, amount_due_cents: 12345 }),
      bill({ bill_id: 2, payee_id: 2, payee_name: "Other Co", amount_due_cents: 12345 }),
    ];
    const results = suggestBillMatches(bills, [txn({ transaction_id: 10 })], [], []);
    expect(results[0].suggestions.map((s) => s.transaction_id)).toEqual([10]);
    expect(results[0].suggestions[0].confidence).toBe("high");
    expect(results[1].suggestions).toEqual([]);
  });

  it("never suggests one transaction to two bills", () => {
    const bills = [bill({ bill_id: 1 }), bill({ bill_id: 2 })];
    const results = suggestBillMatches(bills, [txn({ transaction_id: 10 })], [], []);
    const all = results.flatMap((r) => r.suggestions.map((s) => s.transaction_id));
    expect(all).toEqual([10]);
  });

  it("excludes ignored pairs and already-linked transactions", () => {
    const bills = [bill({ bill_id: 1 })];
    const txns = [txn({ transaction_id: 10 }), txn({ transaction_id: 11 })];
    const [r] = suggestBillMatches(
      bills,
      txns,
      [{ bill_id: 1, transaction_id: 10 }],
      [{ bill_id: 5, transaction_id: 11 }],
    );
    expect(r.suggestions).toEqual([]);
  });

  it("prefers the payment document's amount and date over the amount due", () => {
    const b = bill({ bill_id: 1, payment_amount_cents: 5000, payment_date: "2026-04-02" });
    const [r] = suggestBillMatches(
      [b],
      [
        txn({ transaction_id: 10, amount_cents: 12345 }),
        txn({ transaction_id: 11, amount_cents: 5000, date: "2026-04-03" }),
      ],
      [],
      [],
    );
    expect(r.suggestions[0]).toMatchObject({ transaction_id: 11, confidence: "high" });
    expect(r.suggestions.find((s) => s.transaction_id === 10)).toBeUndefined();
  });

  it("outside the date window an exact same-payee match is only low", () => {
    const [r] = suggestBillMatches(
      [bill({ bill_id: 1 })],
      [txn({ transaction_id: 10, date: "2026-04-10" })],
      [],
      [],
    );
    expect(r.suggestions[0].confidence).toBe("low");
  });

  it("returns no suggestions for a bill without an amount", () => {
    const [r] = suggestBillMatches(
      [bill({ bill_id: 1, amount_due_cents: null })],
      [txn({ transaction_id: 10 })],
      [],
      [],
    );
    expect(r.suggestions).toEqual([]);
  });
});
