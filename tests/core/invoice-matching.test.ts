import { describe, expect, it } from "vitest";
import {
  suggestMatches,
  type Customer,
  type DepositCandidate,
  type OpenInvoiceForMatch,
} from "../../src/core";

function dep(
  id: number,
  date: string,
  cents: number,
  extra: Partial<DepositCandidate> = {},
): DepositCandidate {
  return {
    transaction_id: id,
    date,
    account_id: 1,
    account_name: "Biz Checking",
    payee_name: null,
    memo: null,
    amount_cents: cents,
    remaining_cents: cents,
    ignored: false,
    ...extra,
  };
}

function inv(id: number, customerId: number, issue: string, balance: number): OpenInvoiceForMatch {
  return {
    invoice_id: id,
    customer_id: customerId,
    number: `N${id}`,
    issue_date: issue,
    due_date: null,
    balance_cents: balance,
  };
}

function cust(id: number, payerMatch: string | null = null): Customer {
  return { id, business_id: 1, name: `C${id}`, payer_match: payerMatch } as Customer;
}

const customers = [cust(1), cust(2)];

describe("suggestMatches: exact rule", () => {
  it("matches the oldest eligible invoice whose balance equals the deposit", () => {
    const result = suggestMatches(
      [dep(100, "2026-03-25", 5000)],
      [inv(2, 1, "2026-02-20", 5000), inv(1, 1, "2026-02-10", 5000), inv(3, 1, "2026-02-01", 4000)],
      customers,
    );
    expect(result).toEqual([
      {
        transaction_id: 100,
        allocations: [{ invoice_id: 1, amount_cents: 5000 }],
        rule: "exact",
        confidence: "medium",
      },
    ]);
  });

  it("prefers an exact invoice over a combination", () => {
    const result = suggestMatches(
      [dep(100, "2026-03-25", 10000)],
      [
        inv(1, 1, "2026-02-01", 6000),
        inv(2, 1, "2026-02-02", 4000),
        inv(3, 1, "2026-02-03", 10000),
      ],
      customers,
    );
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ rule: "exact", allocations: [{ invoice_id: 3 }] });
  });

  it("yields no suggestion when no rule hits, and skips zero-balance and ignored items", () => {
    expect(
      suggestMatches([dep(100, "2026-03-25", 5001)], [inv(1, 1, "2026-02-01", 5000)], customers),
    ).toEqual([]);
    expect(
      suggestMatches([dep(100, "2026-03-25", 0)], [inv(1, 1, "2026-02-01", 0)], customers),
    ).toEqual([]);
    expect(
      suggestMatches(
        [dep(100, "2026-03-25", 5000, { ignored: true })],
        [inv(1, 1, "2026-02-01", 5000)],
        customers,
      ),
    ).toEqual([]);
  });

  it("uses remaining_cents rather than the full deposit amount", () => {
    const result = suggestMatches(
      [dep(100, "2026-03-25", 9000, { remaining_cents: 5000 })],
      [inv(1, 1, "2026-02-01", 5000)],
      customers,
    );
    expect(result[0].allocations).toEqual([{ invoice_id: 1, amount_cents: 5000 }]);
  });
});

describe("suggestMatches: combination rule", () => {
  it("matches the tracker pattern 5875 + 4500 = 10375", () => {
    const result = suggestMatches(
      [dep(100, "2026-03-25", 10375)],
      [inv(1, 1, "2026-02-13", 5875), inv(2, 1, "2026-02-20", 4500)],
      customers,
    );
    expect(result).toEqual([
      {
        transaction_id: 100,
        allocations: [
          { invoice_id: 1, amount_cents: 5875 },
          { invoice_id: 2, amount_cents: 4500 },
        ],
        rule: "combination",
        confidence: "medium",
      },
    ]);
  });

  it("prefers a same-customer combination (T2) over a cross-customer one (T3)", () => {
    const result = suggestMatches(
      [dep(100, "2026-03-25", 10375)],
      [
        inv(3, 2, "2026-01-01", 4500), // {1,3} is cross-customer and has the older first date
        inv(1, 1, "2026-02-13", 5875),
        inv(2, 1, "2026-02-20", 4500),
      ],
      customers,
    );
    expect(result).toEqual([
      {
        transaction_id: 100,
        allocations: [
          { invoice_id: 1, amount_cents: 5875 },
          { invoice_id: 2, amount_cents: 4500 },
        ],
        rule: "combination",
        confidence: "medium",
      },
    ]);
  });

  it("combines invoices of different customers as a low-confidence fallback (T3)", () => {
    const result = suggestMatches(
      [dep(100, "2026-03-25", 10375)],
      [inv(1, 1, "2026-02-13", 5875), inv(2, 2, "2026-02-20", 4500)],
      customers,
    );
    expect(result).toEqual([
      {
        transaction_id: 100,
        allocations: [
          { invoice_id: 1, amount_cents: 5875 },
          { invoice_id: 2, amount_cents: 4500 },
        ],
        rule: "combination",
        confidence: "low",
        cross_customer: true,
      },
    ]);
  });

  it("tie-break: smallest size first", () => {
    const result = suggestMatches(
      [dep(100, "2026-03-25", 600)],
      [
        inv(1, 1, "2026-01-01", 100),
        inv(2, 1, "2026-01-02", 200),
        inv(3, 1, "2026-01-03", 300),
        inv(4, 1, "2026-02-01", 150),
        inv(5, 1, "2026-02-02", 450),
      ],
      customers,
    );
    // {1,2,3} has size 3; {4,5} has size 2 and wins despite being newer.
    expect(result[0].allocations.map((a) => a.invoice_id)).toEqual([4, 5]);
  });

  it("tie-break: earliest oldest-invoice date, then lowest ids", () => {
    const byDate = suggestMatches(
      [dep(100, "2026-03-25", 300)],
      [
        inv(1, 1, "2026-02-10", 100),
        inv(2, 1, "2026-02-11", 200),
        inv(3, 1, "2026-01-05", 150),
        inv(4, 1, "2026-02-12", 150),
      ],
      customers,
    );
    // {1,2} (oldest Feb 10) vs {3,4} (oldest Jan 5): the older wins.
    expect(byDate[0].allocations.map((a) => a.invoice_id)).toEqual([3, 4]);

    const byIds = suggestMatches(
      [dep(100, "2026-03-25", 300)],
      [inv(9, 1, "2026-02-01", 100), inv(7, 1, "2026-02-01", 200), inv(8, 1, "2026-02-01", 200)],
      customers,
    );
    // Same dates, same size: {9,7} vs {9,8}; lowest ids win.
    expect(byIds[0].allocations.map((a) => a.invoice_id).sort()).toEqual([7, 9]);
  });

  it("respects max_combination_size (default 8) and max_candidates_per_customer", () => {
    const invoices = [1, 2, 3, 4, 5].map((id) => inv(id, 1, `2026-01-0${id}`, 100));
    // Five invoices: beyond the old default of 4, within the new default of 8.
    const found = suggestMatches([dep(100, "2026-03-25", 500)], invoices, customers);
    expect(found).toHaveLength(1);
    expect(found[0].allocations.map((a) => a.invoice_id)).toEqual([1, 2, 3, 4, 5]);
    expect(
      suggestMatches([dep(100, "2026-03-25", 500)], invoices, customers, {
        max_combination_size: 4,
      }),
    ).toEqual([]);
    expect(
      suggestMatches([dep(100, "2026-03-25", 500)], invoices, customers, {
        max_candidates_per_customer: 4,
      }),
    ).toEqual([]);
  });

  it("finds a combination of 8 invoices but not of 9 by default", () => {
    const nine = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((id) => inv(id, 1, `2026-01-0${id}`, 100 + id));
    const eight = nine.slice(0, 8);
    const eightSum = eight.reduce((s, i) => s + i.balance_cents, 0); // 836
    const nineSum = eightSum + 109; // 945
    const size8 = suggestMatches([dep(100, "2026-03-25", eightSum)], eight, customers);
    expect(size8).toHaveLength(1);
    expect(size8[0]).toMatchObject({ rule: "combination", confidence: "medium" });
    expect(size8[0].allocations).toHaveLength(8);
    expect(suggestMatches([dep(100, "2026-03-25", nineSum)], nine, customers)).toEqual([]);
    expect(
      suggestMatches([dep(100, "2026-03-25", nineSum)], nine, customers, {
        max_combination_size: 9,
      }),
    ).toHaveLength(1);
  });

  it("T1/T2 suggestions carry exactly the four original keys", () => {
    const exact = suggestMatches(
      [dep(100, "2026-03-25", 500)],
      [inv(1, 1, "2026-02-01", 500)],
      customers,
    );
    const combo = suggestMatches(
      [dep(100, "2026-03-25", 700)],
      [inv(1, 1, "2026-02-01", 500), inv(2, 1, "2026-02-02", 200)],
      customers,
    );
    for (const s of [exact[0], combo[0]]) {
      expect(Object.keys(s).sort()).toEqual([
        "allocations",
        "confidence",
        "rule",
        "transaction_id",
      ]);
    }
    expect(exact[0].rule).toBe("exact");
    expect(combo[0].rule).toBe("combination");
  });
});

describe("suggestMatches: cross-customer combinations (T3)", () => {
  it("yields nothing when allow_cross_customer is false", () => {
    expect(
      suggestMatches(
        [dep(100, "2026-03-25", 10375)],
        [inv(1, 1, "2026-02-13", 5875), inv(2, 2, "2026-02-20", 4500)],
        customers,
        { allow_cross_customer: false },
      ),
    ).toEqual([]);
  });

  it("payer narrowing to one customer blocks cross-customer exact and fee suggestions", () => {
    const withPayer = [cust(1, "globex"), cust(2)];
    const exactInvoices = [inv(1, 1, "2026-02-13", 5875), inv(2, 2, "2026-02-20", 4500)];
    const feeInvoices = [inv(1, 1, "2026-02-13", 5000), inv(2, 2, "2026-02-20", 5000)];
    // Precondition: without narrowing, both inputs do yield a cross-customer suggestion.
    expect(
      suggestMatches([dep(100, "2026-03-25", 10375)], exactInvoices, withPayer)[0],
    ).toMatchObject({ cross_customer: true, rule: "combination" });
    expect(suggestMatches([dep(100, "2026-03-25", 9800)], feeInvoices, withPayer)[0]).toMatchObject(
      { cross_customer: true, rule: "fee_shortfall" },
    );
    const globex = { payee_name: "GLOBEX CORP" };
    expect(
      suggestMatches([dep(100, "2026-03-25", 10375, globex)], exactInvoices, withPayer),
    ).toEqual([]);
    expect(suggestMatches([dep(100, "2026-03-25", 9800, globex)], feeInvoices, withPayer)).toEqual(
      [],
    );
  });

  it("tie-break: size, then oldest first-invoice date, then lowest ids", () => {
    const three = [cust(1), cust(2), cust(3)];
    const bySize = suggestMatches(
      [dep(100, "2026-03-25", 600)],
      [
        inv(1, 1, "2026-01-01", 100),
        inv(2, 2, "2026-01-02", 200),
        inv(3, 3, "2026-01-03", 300),
        inv(4, 1, "2026-02-01", 250),
        inv(5, 2, "2026-02-02", 350),
      ],
      three,
    );
    expect(bySize[0].allocations.map((a) => a.invoice_id)).toEqual([4, 5]);

    const byDate = suggestMatches(
      [dep(100, "2026-03-25", 300)],
      [
        inv(1, 1, "2026-02-10", 100),
        inv(2, 2, "2026-02-11", 200),
        inv(3, 3, "2026-01-05", 150),
        inv(4, 1, "2026-02-12", 150),
      ],
      three,
    );
    expect(byDate[0].allocations.map((a) => a.invoice_id)).toEqual([3, 4]);

    const byIds = suggestMatches(
      [dep(100, "2026-03-25", 300)],
      [inv(9, 1, "2026-02-01", 100), inv(7, 2, "2026-02-01", 200), inv(8, 3, "2026-02-01", 200)],
      three,
    );
    expect(byIds[0].allocations.map((a) => a.invoice_id).sort()).toEqual([7, 9]);
  });

  it("only considers the oldest max_cross_customer_candidates invoices", () => {
    const invoices = [
      inv(1, 1, "2026-01-01", 100),
      inv(2, 2, "2026-01-02", 999),
      inv(3, 2, "2026-01-03", 200),
    ];
    expect(suggestMatches([dep(100, "2026-03-25", 300)], invoices, customers)).toHaveLength(1);
    expect(
      suggestMatches([dep(100, "2026-03-25", 300)], invoices, customers, {
        max_cross_customer_candidates: 2,
      }),
    ).toEqual([]);
  });
});

describe("suggestMatches: fee shortfall (T4)", () => {
  function allocSum(s: { allocations: { amount_cents: number }[] }): number {
    return s.allocations.reduce((sum, a) => sum + a.amount_cents, 0);
  }

  it("suggests a single invoice short by a processing fee", () => {
    const result = suggestMatches(
      [dep(100, "2026-03-25", 9700)],
      [inv(1, 1, "2026-02-01", 10000)],
      customers,
    );
    expect(result).toEqual([
      {
        transaction_id: 100,
        allocations: [{ invoice_id: 1, amount_cents: 9700 }],
        rule: "fee_shortfall",
        confidence: "low",
        fee_write_off: { invoice_id: 1, amount_cents: 300 },
      },
    ]);
  });

  it("boundary: exactly 300 bp is found, 301 bp is not", () => {
    const invoices = [inv(1, 1, "2026-02-01", 10000)];
    expect(suggestMatches([dep(100, "2026-03-25", 9700)], invoices, customers)).toHaveLength(1);
    expect(suggestMatches([dep(100, "2026-03-25", 9699)], invoices, customers)).toEqual([]);
  });

  it("uses the integer floor of S × bp / 10000", () => {
    // 10050 × 300 / 10000 = 301.5 → floor 301: a 301 shortfall is found, 302 is not.
    const invoices = [inv(1, 1, "2026-02-01", 10050)];
    const ok = suggestMatches([dep(100, "2026-03-25", 9749)], invoices, customers);
    expect(ok[0].fee_write_off).toEqual({ invoice_id: 1, amount_cents: 301 });
    expect(suggestMatches([dep(100, "2026-03-25", 9748)], invoices, customers)).toEqual([]);
  });

  it("fee_tolerance_bp 0 disables fee-shortfall suggestions; other values override", () => {
    const invoices = [inv(1, 1, "2026-02-01", 10000)];
    expect(
      suggestMatches([dep(100, "2026-03-25", 9700)], invoices, customers, { fee_tolerance_bp: 0 }),
    ).toEqual([]);
    expect(
      suggestMatches([dep(100, "2026-03-25", 9500)], invoices, customers, {
        fee_tolerance_bp: 500,
      }),
    ).toHaveLength(1);
  });

  it("writes off on the largest-balance invoice; allocations sum to the deposit", () => {
    const result = suggestMatches(
      [dep(100, "2026-03-25", 9800)],
      [inv(1, 1, "2026-02-01", 3000), inv(2, 1, "2026-02-02", 5000), inv(3, 1, "2026-02-03", 2000)],
      customers,
    );
    expect(result).toEqual([
      {
        transaction_id: 100,
        allocations: [
          { invoice_id: 1, amount_cents: 3000 },
          { invoice_id: 2, amount_cents: 4800 },
          { invoice_id: 3, amount_cents: 2000 },
        ],
        rule: "fee_shortfall",
        confidence: "low",
        fee_write_off: { invoice_id: 2, amount_cents: 200 },
      },
    ]);
    expect(allocSum(result[0])).toBe(9800);
  });

  it("write-off tie on equal balances goes to the earliest (issue_date, id)", () => {
    const byDate = suggestMatches(
      [dep(100, "2026-03-25", 9800)],
      [inv(1, 1, "2026-02-05", 5000), inv(2, 1, "2026-02-01", 5000)],
      customers,
    );
    expect(byDate[0].fee_write_off).toEqual({ invoice_id: 2, amount_cents: 200 });
    expect(byDate[0].allocations).toEqual([
      { invoice_id: 2, amount_cents: 4800 },
      { invoice_id: 1, amount_cents: 5000 },
    ]);
    expect(allocSum(byDate[0])).toBe(9800);

    const byId = suggestMatches(
      [dep(100, "2026-03-25", 9800)],
      [inv(6, 1, "2026-02-01", 5000), inv(5, 1, "2026-02-01", 5000)],
      customers,
    );
    expect(byId[0].fee_write_off).toEqual({ invoice_id: 5, amount_cents: 200 });
    expect(allocSum(byId[0])).toBe(9800);
  });

  it("prefers the smallest shortfall", () => {
    const result = suggestMatches(
      [dep(100, "2026-03-25", 9800)],
      [inv(1, 1, "2026-02-01", 10000), inv(2, 1, "2026-02-02", 9900)],
      customers,
    );
    expect(result[0].fee_write_off).toEqual({ invoice_id: 2, amount_cents: 100 });
  });

  it("prefers a same-customer fee shortfall (T4a) over a cross-customer exact match (T3)", () => {
    const result = suggestMatches(
      [dep(100, "2026-03-25", 9800)],
      [
        inv(1, 1, "2026-02-01", 10000),
        inv(2, 1, "2026-02-02", 4800),
        inv(3, 2, "2026-02-03", 5000),
      ],
      customers,
    );
    expect(result).toEqual([
      {
        transaction_id: 100,
        allocations: [{ invoice_id: 1, amount_cents: 9800 }],
        rule: "fee_shortfall",
        confidence: "low",
        fee_write_off: { invoice_id: 1, amount_cents: 200 },
      },
    ]);
  });

  it("prefers a cross-customer exact match (T3) over a cross-customer fee shortfall (T4b)", () => {
    const three = [cust(1), cust(2), cust(3)];
    const invoices = [
      inv(1, 1, "2026-02-01", 5000),
      inv(2, 2, "2026-02-02", 5000),
      inv(3, 3, "2026-02-03", 4800),
    ];
    const result = suggestMatches([dep(100, "2026-03-25", 9800)], invoices, three);
    expect(result).toEqual([
      {
        transaction_id: 100,
        allocations: [
          { invoice_id: 1, amount_cents: 5000 },
          { invoice_id: 3, amount_cents: 4800 },
        ],
        rule: "combination",
        confidence: "low",
        cross_customer: true,
      },
    ]);
    // Without invoice 3 only the cross-customer fee shortfall {1,2} remains.
    const fee = suggestMatches([dep(100, "2026-03-25", 9800)], invoices.slice(0, 2), three);
    expect(fee).toEqual([
      {
        transaction_id: 100,
        allocations: [
          { invoice_id: 1, amount_cents: 4800 },
          { invoice_id: 2, amount_cents: 5000 },
        ],
        rule: "fee_shortfall",
        confidence: "low",
        cross_customer: true,
        fee_write_off: { invoice_id: 1, amount_cents: 200 },
      },
    ]);
  });

  it("T4b extends an overshooting combination that is still within the tolerance", () => {
    // Customer 1's 12 oldest invoices fill its T4a pool, so 13 and 14 are only in the cross pool.
    // {13, 14} overshoots by 100 (same customer only); adding 15 keeps the overshoot (1,100)
    // within floor(101,100 × 300 / 10000) = 3,033 and spans two customers.
    const old = Array.from({ length: 12 }, (_, i) =>
      inv(i + 1, 1, `2026-01-${String(i + 1).padStart(2, "0")}`, 200000),
    );
    const result = suggestMatches(
      [dep(100, "2026-03-25", 100000)],
      [
        ...old,
        inv(13, 1, "2026-02-01", 60000),
        inv(14, 1, "2026-02-02", 40100),
        inv(15, 2, "2026-02-03", 1000),
      ],
      customers,
    );
    expect(result).toEqual([
      {
        transaction_id: 100,
        allocations: [
          { invoice_id: 13, amount_cents: 58900 },
          { invoice_id: 14, amount_cents: 40100 },
          { invoice_id: 15, amount_cents: 1000 },
        ],
        rule: "fee_shortfall",
        confidence: "low",
        cross_customer: true,
        fee_write_off: { invoice_id: 13, amount_cents: 1100 },
      },
    ]);
  });
});

describe("suggestMatches: two passes", () => {
  it("a newer exact deposit keeps its invoice from an older fee-shortfall deposit", () => {
    const withPayer = [cust(1, "acme")];
    const result = suggestMatches(
      [
        dep(200, "2026-03-20", 100000, { payee_name: "ACME LLC" }),
        dep(100, "2026-03-10", 97000, { payee_name: "ACME LLC" }),
      ],
      [inv(1, 1, "2026-02-01", 100000)],
      withPayer,
    );
    // Precondition: alone, the older $970 deposit would take X as a 300 bp fee shortfall.
    expect(
      suggestMatches(
        [dep(100, "2026-03-10", 97000, { payee_name: "ACME LLC" })],
        [inv(1, 1, "2026-02-01", 100000)],
        withPayer,
      )[0],
    ).toMatchObject({ rule: "fee_shortfall" });
    expect(result).toEqual([
      {
        transaction_id: 200,
        allocations: [{ invoice_id: 1, amount_cents: 100000 }],
        rule: "exact",
        confidence: "high",
      },
    ]);
  });

  it("marks every invoice of a fallback suggestion used for later deposits", () => {
    const result = suggestMatches(
      [dep(100, "2026-03-10", 9800), dep(101, "2026-03-11", 9800)],
      [inv(1, 1, "2026-02-01", 5000), inv(2, 2, "2026-02-02", 4800)],
      customers,
    );
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ transaction_id: 100, cross_customer: true });
  });
});

describe("suggestMatches: determinism and bounds", () => {
  it("returns identical output for identical input", () => {
    const deposits = [dep(100, "2026-03-25", 9800), dep(101, "2026-03-25", 10375)];
    const invoices = [
      inv(1, 1, "2026-02-01", 5000),
      inv(2, 2, "2026-02-02", 5000),
      inv(3, 1, "2026-02-13", 5875),
      inv(4, 2, "2026-02-20", 4500),
    ];
    const first = suggestMatches(deposits, invoices, customers);
    expect(first).toHaveLength(2);
    expect(suggestMatches(deposits, invoices, customers)).toEqual(first);
    expect(suggestMatches([...deposits].reverse(), [...invoices].reverse(), customers)).toEqual(
      first,
    );
  });

  it("searches 16 cross-customer candidates at max size 8 in under a second", () => {
    const invoices = Array.from({ length: 16 }, (_, i) =>
      inv(i + 1, (i % 4) + 1, `2026-02-${String(i + 1).padStart(2, "0")}`, 1000 + i * 37),
    );
    const total = invoices.reduce((s, i) => s + i.balance_cents, 0);
    const started = performance.now();
    // Unreachable target: no exact or fee match exists, so every tier searches exhaustively.
    const result = suggestMatches([dep(100, "2026-03-25", total + 1)], invoices, [
      cust(1),
      cust(2),
      cust(3),
      cust(4),
    ]);
    expect(result).toEqual([]);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("searches within-tolerance overshoots of 16 candidates at max size 8 in under a second", () => {
    const invoices = Array.from({ length: 16 }, (_, i) =>
      inv(i + 1, 1, `2026-02-${String(i + 1).padStart(2, "0")}`, 1000 + i * 37),
    );
    const started = performance.now();
    // 100% tolerance: every overshoot is within it, so the T4a search over all 16 never prunes
    // on S − R and visits every subset up to size 8.
    const result = suggestMatches([dep(100, "2026-03-25", 999)], invoices, [cust(1)], {
      fee_tolerance_bp: 10000,
      max_candidates_per_customer: 16,
    });
    expect(result).toHaveLength(1);
    expect(result[0].fee_write_off).toEqual({ invoice_id: 1, amount_cents: 1 });
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("stops at the node budget when the candidate pool is very large", () => {
    const invoices = Array.from({ length: 60 }, (_, i) =>
      inv(i + 1, (i % 6) + 1, "2026-02-01", 1000 + i * 37),
    );
    const total = invoices.reduce((s, i) => s + i.balance_cents, 0);
    const started = performance.now();
    suggestMatches([dep(100, "2026-03-25", total + 1)], invoices, [cust(1)], {
      max_cross_customer_candidates: 60,
      max_candidates_per_customer: 60,
    });
    expect(performance.now() - started).toBeLessThan(5000);
  });
});

describe("suggestMatches: cross-customer tie-break", () => {
  it("a smaller combination of another customer beats an older, larger one", () => {
    const result = suggestMatches(
      [dep(100, "2026-03-25", 600)],
      [
        inv(1, 1, "2026-01-01", 100),
        inv(2, 1, "2026-01-02", 200),
        inv(3, 1, "2026-01-03", 300),
        inv(4, 2, "2026-02-01", 150),
        inv(5, 2, "2026-02-02", 450),
      ],
      customers,
    );
    expect(result[0].allocations.map((a) => a.invoice_id)).toEqual([4, 5]);
  });
});

describe("suggestMatches: payer narrowing", () => {
  const withPayer = [cust(1, "globex"), cust(2)];

  it("narrows to matching customers (case-insensitive, payee or memo) with high confidence", () => {
    const invoices = [inv(1, 2, "2026-02-01", 5000), inv(2, 1, "2026-02-10", 5000)];
    const byPayee = suggestMatches(
      [dep(100, "2026-03-25", 5000, { payee_name: "GLOBEX CORP ACH" })],
      invoices,
      withPayer,
    );
    expect(byPayee[0]).toMatchObject({ confidence: "high", allocations: [{ invoice_id: 2 }] });
    const byMemo = suggestMatches(
      [dep(100, "2026-03-25", 5000, { memo: "Wire from Globex" })],
      invoices,
      withPayer,
    );
    expect(byMemo[0]).toMatchObject({ confidence: "high", allocations: [{ invoice_id: 2 }] });
  });

  it("matches a payer text found only in the check number", () => {
    const byCheck = suggestMatches(
      [dep(100, "2026-03-25", 5000, { memo: "Deposit", check_number: "Globex1042" })],
      [inv(1, 2, "2026-02-01", 5000), inv(2, 1, "2026-02-10", 5000)],
      withPayer,
    );
    expect(byCheck[0]).toMatchObject({ confidence: "high", allocations: [{ invoice_id: 2 }] });
  });

  it("does not fall back to other customers once narrowed", () => {
    expect(
      suggestMatches(
        [dep(100, "2026-03-25", 5000, { payee_name: "Globex" })],
        [inv(1, 2, "2026-02-01", 5000)],
        withPayer,
      ),
    ).toEqual([]);
  });

  it("considers all customers when no payer_match matches", () => {
    const result = suggestMatches(
      [dep(100, "2026-03-25", 5000, { payee_name: "Someone Else" })],
      [inv(1, 2, "2026-02-01", 5000), inv(2, 1, "2026-02-10", 5000)],
      withPayer,
    );
    expect(result[0]).toMatchObject({ confidence: "medium", allocations: [{ invoice_id: 1 }] });
  });
});

describe("suggestMatches: window and single use", () => {
  it("enforces the window per deposit/invoice pair, not by the batch range", () => {
    const invoices = [inv(1, 1, "2026-01-01", 500)];
    const result = suggestMatches(
      [
        dep(100, "2025-12-31", 500), // before the issue date
        dep(101, "2026-02-01", 300), // in window but different amount
        dep(102, "2026-09-01", 500), // 243 days after issue: outside the 180-day window
      ],
      invoices,
      customers,
    );
    expect(result).toEqual([]);
  });

  it("accepts the issue date and the window boundary day", () => {
    const onIssue = suggestMatches(
      [dep(100, "2026-01-01", 500)],
      [inv(1, 1, "2026-01-01", 500)],
      customers,
    );
    expect(onIssue).toHaveLength(1);
    const onBoundary = suggestMatches(
      [dep(100, "2026-06-30", 500)], // exactly 180 days after Jan 1
      [inv(1, 1, "2026-01-01", 500)],
      customers,
    );
    expect(onBoundary).toHaveLength(1);
    const pastBoundary = suggestMatches(
      [dep(100, "2026-07-01", 500)],
      [inv(1, 1, "2026-01-01", 500)],
      customers,
    );
    expect(pastBoundary).toEqual([]);
    expect(
      suggestMatches([dep(100, "2026-07-01", 500)], [inv(1, 1, "2026-01-01", 500)], customers, {
        window_days: 200,
      }),
    ).toHaveLength(1);
  });

  it("applies the window per invoice inside a combination", () => {
    const result = suggestMatches(
      [dep(100, "2026-08-01", 300)],
      [inv(1, 1, "2026-01-01", 100), inv(2, 1, "2026-07-01", 200)], // invoice 1 is 212 days old
      customers,
    );
    expect(result).toEqual([]);
  });

  it("offers an invoice to only one deposit per run, oldest deposit first", () => {
    const result = suggestMatches(
      [dep(102, "2026-03-30", 500), dep(101, "2026-03-20", 500)],
      [inv(1, 1, "2026-02-01", 500)],
      customers,
    );
    expect(result).toHaveLength(1);
    expect(result[0].transaction_id).toBe(101);

    const two = suggestMatches(
      [dep(102, "2026-03-30", 500), dep(101, "2026-03-20", 500)],
      [inv(1, 1, "2026-02-01", 500), inv(2, 1, "2026-02-02", 500)],
      customers,
    );
    expect(two.map((s) => [s.transaction_id, s.allocations[0].invoice_id])).toEqual([
      [101, 1],
      [102, 2],
    ]);
  });
});

describe("deposit listing carries the stored check number", () => {
  it("fills check_number from the transaction", async () => {
    const { openTestDb } = await import("../support/test-db");
    const { createBusiness, setDepositAccounts } = await import("../../src/core");
    const t = openTestDb();
    try {
      const biz = await createBusiness(t.repos, { name: "Invented Consulting" });
      const rootOf = async (role: string) =>
        (
          await t.db.select<{ id: number }>("SELECT id FROM accounts WHERE system_role = ?", [role])
        )[0].id;
      const bank = (
        await t.db.execute("INSERT INTO accounts (name, type, parent_id) VALUES (?, ?, ?)", [
          "Biz Bank",
          "ASSET",
          await rootOf("root_asset"),
        ])
      ).lastInsertId;
      const income = (
        await t.db.execute("INSERT INTO accounts (name, type, parent_id) VALUES (?, ?, ?)", [
          "Sales",
          "INCOME",
          await rootOf("root_income"),
        ])
      ).lastInsertId;
      await setDepositAccounts(t.repos, biz.id, [bank]);
      const txn = await t.db.execute(
        "INSERT INTO transactions (date, memo, check_number) VALUES ('2026-03-25', 'Deposit', '1042')",
      );
      await t.db.execute(
        "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (?, ?, 5000), (?, ?, -5000)",
        [txn.lastInsertId, bank, txn.lastInsertId, income],
      );
      const deposits = await t.repos.invoicePayments.listDeposits(biz.id, {});
      expect(deposits.map((d) => [d.memo, d.check_number])).toEqual([["Deposit", "1042"]]);
    } finally {
      t.close();
    }
  });
});
