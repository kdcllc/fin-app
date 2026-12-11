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

  it("never combines invoices of different customers", () => {
    expect(
      suggestMatches(
        [dep(100, "2026-03-25", 10375)],
        [inv(1, 1, "2026-02-13", 5875), inv(2, 2, "2026-02-20", 4500)],
        customers,
      ),
    ).toEqual([]);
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

  it("respects max_combination_size and max_candidates_per_customer", () => {
    const invoices = [
      inv(1, 1, "2026-01-01", 100),
      inv(2, 1, "2026-01-02", 100),
      inv(3, 1, "2026-01-03", 100),
    ];
    expect(suggestMatches([dep(100, "2026-03-25", 300)], invoices, customers)).toHaveLength(1);
    expect(
      suggestMatches([dep(100, "2026-03-25", 300)], invoices, customers, {
        max_combination_size: 2,
      }),
    ).toEqual([]);
    expect(
      suggestMatches([dep(100, "2026-03-25", 300)], invoices, customers, {
        max_candidates_per_customer: 2,
      }),
    ).toEqual([]);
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
