import { describe, expect, it } from "vitest";
import { DEFAULT_PAYMENT_SORT, applyPaymentQuery, monthWindow, shiftMonth } from "../../src/core";
import type { Payment, PaymentNameLookup } from "../../src/core";

const PAYEES: Record<number, string> = { 1: "alpha", 2: "Beta", 3: "Gamma" };
const ACCOUNTS: Record<number, string> = { 10: "Checking", 11: "Visa" };
const CATEGORIES: Record<number, string> = { 20: "Food", 21: "Utilities" };
const names: PaymentNameLookup = {
  payee: (id) => PAYEES[id] ?? "",
  account: (id) => ACCOUNTS[id] ?? "",
  category: (id) => (id === null ? "" : (CATEGORIES[id] ?? "")),
};

function p(id: number, extra: Partial<Payment> = {}): Payment {
  return {
    id,
    payee_id: 1,
    account_id: 10,
    category_id: 20,
    date: "2026-01-01",
    amount_cents: 1000,
    memo: null,
    source: "manual",
    external_ref: null,
    source_sheet: null,
    source_row: null,
    source_col: null,
    occurrence_index: null,
    created_at: "2026-01-01 00:00:00",
    ...extra,
  };
}
const ids = (rows: Payment[]) => rows.map((r) => r.id);

describe("applyPaymentQuery search stays within one field", () => {
  it("does not match a needle that spans the end of one field and the start of the next", () => {
    const rows = [p(1, { payee_id: 3, memo: "rent" }), p(2, { payee_id: 2, memo: "a" })];
    // "Gamma" + joiner + "rent": a pasted line break must not bridge two fields.
    expect(applyPaymentQuery(rows, { search: "a\nr" }, names)).toEqual([]);
    expect(applyPaymentQuery(rows, { search: "ta\na" }, names)).toEqual([]);
    expect(ids(applyPaymentQuery(rows, { search: "gamma" }, names))).toEqual([1]);
  });

  it("still matches each field on its own", () => {
    const rows = [p(1, { payee_id: 3, memo: "monthly rent", check_number: "77" })];
    for (const q of ["gam", "rent", "77"]) {
      expect(applyPaymentQuery(rows, { search: q }, names)).toHaveLength(1);
    }
  });
});

describe("applyPaymentQuery check number search", () => {
  it("search matches the check number as it matches the memo", () => {
    const rows = [p(1, { memo: "Rent", check_number: "1042" }), p(2, { memo: "Rent" })];
    expect(ids(applyPaymentQuery(rows, { search: "1042" }, names))).toEqual([1]);
    expect(ids(applyPaymentQuery(rows, { search: "rent" }, names)).sort()).toEqual([1, 2]);
  });
});

describe("applyPaymentQuery", () => {
  const rows = [
    p(1, { date: "2026-01-05", amount_cents: 500, payee_id: 2, memo: "Rent TOP-UP" }),
    p(2, { date: "2026-01-09", amount_cents: 1500, payee_id: 1, account_id: 11 }),
    p(3, {
      date: "2026-01-09",
      amount_cents: 2500,
      payee_id: 3,
      category_id: 21,
      reconcile_state: "c",
    }),
    p(4, {
      date: "2026-01-02",
      amount_cents: 1500,
      payee_id: 1,
      category_id: null,
      reconcile_state: "y",
    }),
  ];

  it("defaults to date descending with id tiebreak in the same direction", () => {
    expect(DEFAULT_PAYMENT_SORT).toEqual({ key: "date", direction: "desc" });
    expect(ids(applyPaymentQuery(rows, {}, names))).toEqual([3, 2, 1, 4]);
  });

  it("does not mutate the input", () => {
    const copy = [...rows];
    applyPaymentQuery(rows, { sort: { key: "amount", direction: "asc" } }, names);
    expect(rows).toEqual(copy);
  });

  it("searches payee name or memo, trimmed and case-insensitive", () => {
    expect(ids(applyPaymentQuery(rows, { search: "  ALPHA " }, names))).toEqual([2, 4]);
    expect(ids(applyPaymentQuery(rows, { search: "top-up" }, names))).toEqual([1]);
    expect(ids(applyPaymentQuery(rows, { search: "   " }, names))).toHaveLength(4);
  });

  it("filters by account and category; null means no filter", () => {
    expect(ids(applyPaymentQuery(rows, { accountId: 11 }, names))).toEqual([2]);
    expect(ids(applyPaymentQuery(rows, { categoryId: 21 }, names))).toEqual([3]);
    expect(ids(applyPaymentQuery(rows, { accountId: null, categoryId: null }, names))).toHaveLength(
      4,
    );
  });

  it("filters by status, treating a missing state as n", () => {
    expect(ids(applyPaymentQuery(rows, { status: "n" }, names))).toEqual([2, 1]);
    expect(ids(applyPaymentQuery(rows, { status: "c" }, names))).toEqual([3]);
    expect(ids(applyPaymentQuery(rows, { status: "y" }, names))).toEqual([4]);
  });

  it("amount bounds are inclusive", () => {
    expect(ids(applyPaymentQuery(rows, { minCents: 1500, maxCents: 2500 }, names)).sort()).toEqual([
      2, 3, 4,
    ]);
    expect(ids(applyPaymentQuery(rows, { maxCents: 500 }, names))).toEqual([1]);
    expect(ids(applyPaymentQuery(rows, { minCents: 2501 }, names))).toEqual([]);
  });

  it("sorts by name keys case-insensitively with id tiebreak", () => {
    expect(
      ids(applyPaymentQuery(rows, { sort: { key: "payee", direction: "asc" } }, names)),
    ).toEqual([2, 4, 1, 3]);
    expect(
      ids(applyPaymentQuery(rows, { sort: { key: "payee", direction: "desc" } }, names)),
    ).toEqual([3, 1, 4, 2]);
    expect(
      ids(applyPaymentQuery(rows, { sort: { key: "account", direction: "asc" } }, names)),
    ).toEqual([1, 3, 4, 2]);
    expect(
      ids(applyPaymentQuery(rows, { sort: { key: "category", direction: "asc" } }, names)),
    ).toEqual([4, 1, 2, 3]);
  });

  it("sorts by amount", () => {
    expect(
      ids(applyPaymentQuery(rows, { sort: { key: "amount", direction: "desc" } }, names)),
    ).toEqual([3, 4, 2, 1]);
  });
});

describe("monthWindow / shiftMonth", () => {
  it("handles month lengths and leap years", () => {
    expect(monthWindow(2026, 2)).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(monthWindow(2028, 2)).toEqual({ from: "2028-02-01", to: "2028-02-29" });
    expect(monthWindow(2026, 12)).toEqual({ from: "2026-12-01", to: "2026-12-31" });
  });

  it("wraps years in both directions", () => {
    expect(shiftMonth(2026, 1, -1)).toEqual({ year: 2025, month: 12 });
    expect(shiftMonth(2026, 12, 1)).toEqual({ year: 2027, month: 1 });
    expect(shiftMonth(2026, 3, 0)).toEqual({ year: 2026, month: 3 });
    expect(shiftMonth(2026, 1, -13)).toEqual({ year: 2024, month: 12 });
  });
});
