import { describe, expect, it } from "vitest";
import {
  ValidationError,
  computeTotals,
  deriveDisplayStatus,
  expandHourlyLines,
  lineAmountCents,
} from "../../src/core";

describe("lineAmountCents", () => {
  it("multiplies quantity thousandths by cents with integer rounding", () => {
    expect(lineAmountCents(2500, 20000)).toBe(50000);
    expect(lineAmountCents(2000, 20000)).toBe(40000);
    expect(lineAmountCents(1, 1)).toBe(0);
    expect(lineAmountCents(500, 1)).toBe(1);
    expect(lineAmountCents(499, 1)).toBe(0);
    expect(lineAmountCents(1500, 1)).toBe(2);
  });

  it("rounds half away from zero for negatives", () => {
    expect(lineAmountCents(-500, 1)).toBe(-1);
    expect(lineAmountCents(500, -1)).toBe(-1);
    expect(lineAmountCents(-499, 1)).toBe(0);
    expect(lineAmountCents(-2500, 20000)).toBe(-50000);
  });

  it("does not lose precision on large values", () => {
    expect(lineAmountCents(1_000_000, 9_007_199_254)).toBe(9_007_199_254_000);
  });
});

describe("computeTotals", () => {
  const none = { tax_rate_bp: 0, discount_kind: "none" as const, discount_value: 0 };

  it("returns zeros for no lines or zero subtotal", () => {
    const zero = { subtotal_cents: 0, discount_cents: 0, tax_cents: 0, total_cents: 0 };
    expect(computeTotals([], none)).toEqual(zero);
    expect(
      computeTotals([{ quantity_milli: 1000, unit_price_cents: 0, taxable: true }], {
        tax_rate_bp: 1000,
        discount_kind: "percent",
        discount_value: 500,
      }),
    ).toEqual(zero);
  });

  it("sums lines with no discount and no tax", () => {
    const totals = computeTotals(
      [
        { quantity_milli: 2000, unit_price_cents: 20000 },
        { quantity_milli: 1000, unit_price_cents: 1234 },
      ],
      none,
    );
    expect(totals).toEqual({
      subtotal_cents: 41234,
      discount_cents: 0,
      tax_cents: 0,
      total_cents: 41234,
    });
  });

  it("applies a percent discount with half-away rounding", () => {
    // 10005 * 5% = 500.25 -> 500 ; 10010 * 5% = 500.5 -> 501
    expect(
      computeTotals([{ quantity_milli: 1000, unit_price_cents: 10010 }], {
        ...none,
        discount_kind: "percent",
        discount_value: 500,
      }).discount_cents,
    ).toBe(501);
    expect(
      computeTotals([{ quantity_milli: 1000, unit_price_cents: 10005 }], {
        ...none,
        discount_kind: "percent",
        discount_value: 500,
      }).discount_cents,
    ).toBe(500);
  });

  it("caps an amount discount at the subtotal", () => {
    const totals = computeTotals([{ quantity_milli: 1000, unit_price_cents: 5000 }], {
      ...none,
      discount_kind: "amount",
      discount_value: 9000,
    });
    expect(totals.discount_cents).toBe(5000);
    expect(totals.total_cents).toBe(0);
    expect(
      computeTotals([{ quantity_milli: 1000, unit_price_cents: 5000 }], {
        ...none,
        discount_kind: "amount",
        discount_value: 1200,
      }).total_cents,
    ).toBe(3800);
  });

  it("taxes only taxable lines, pro-rated after a percent discount, rounding once", () => {
    // taxable 6000, non-taxable 4000, subtotal 10000, discount 10% = 1000
    // taxable after discount = 6000 - 1000*6000/10000 = 5400 ; tax 8.25% = 445.5 -> 446
    const totals = computeTotals(
      [
        { quantity_milli: 1000, unit_price_cents: 6000, taxable: true },
        { quantity_milli: 1000, unit_price_cents: 4000, taxable: false },
      ],
      { tax_rate_bp: 825, discount_kind: "percent", discount_value: 1000 },
    );
    expect(totals).toEqual({
      subtotal_cents: 10000,
      discount_cents: 1000,
      tax_cents: 446,
      total_cents: 10000 - 1000 + 446,
    });
  });

  it("rounds tax once from the exact pro-rated base (not a pre-rounded base)", () => {
    // taxable base after discount = 7777 * 8750 / 10000 = 6804.875 ; tax 10% = 680.4875 -> 680
    // (rounding the base to 6805 first would give 680.5 -> 681)
    expect(
      computeTotals(
        [
          { quantity_milli: 1000, unit_price_cents: 7777, taxable: true },
          { quantity_milli: 1000, unit_price_cents: 2223, taxable: false },
        ],
        { tax_rate_bp: 1000, discount_kind: "percent", discount_value: 1250 },
      ),
    ).toMatchObject({ discount_cents: 1250, tax_cents: 680, total_cents: 9430 });
  });

  it("treats a missing taxable flag as taxable and skips tax with no taxable lines", () => {
    expect(
      computeTotals([{ quantity_milli: 1000, unit_price_cents: 10000 }], {
        ...none,
        tax_rate_bp: 1000,
      }).tax_cents,
    ).toBe(1000);
    expect(
      computeTotals([{ quantity_milli: 1000, unit_price_cents: 10000, taxable: false }], {
        ...none,
        tax_rate_bp: 1000,
      }).tax_cents,
    ).toBe(0);
  });

  it("rounds a single tax computation half away (no per-line rounding)", () => {
    // three lines of 333 cents at 5%: per-line tax would be 17*3=51, combined 999*5% = 49.95 -> 50
    const lines = [1, 2, 3].map(() => ({ quantity_milli: 1000, unit_price_cents: 333 }));
    expect(computeTotals(lines, { ...none, tax_rate_bp: 500 }).tax_cents).toBe(50);
  });
});

describe("computeTotals credit notes (negative subtotal)", () => {
  const lineOf = (cents: number) => [{ quantity_milli: 1000, unit_price_cents: cents }];
  const opts = { tax_rate_bp: 825, discount_kind: "percent" as const, discount_value: 1500 };

  it("mirrors the positive result exactly for +-$333.33 at 8.25% tax and 15% discount", () => {
    const pos = computeTotals(lineOf(33333), opts);
    const neg = computeTotals(lineOf(-33333), opts);
    expect(pos).toEqual({
      subtotal_cents: 33333,
      discount_cents: 5000,
      tax_cents: 2337,
      total_cents: 30670,
    });
    expect(neg).toEqual({
      subtotal_cents: -33333,
      discount_cents: -5000,
      tax_cents: -2337,
      total_cents: -30670,
    });
  });

  it("mirrors percent discount and tax independently", () => {
    for (const cents of [1, 5, 333, 1001, 99999]) {
      for (const o of [
        { tax_rate_bp: 0, discount_kind: "percent" as const, discount_value: 1500 },
        { tax_rate_bp: 825, discount_kind: "none" as const, discount_value: 0 },
        opts,
      ]) {
        const pos = computeTotals(lineOf(cents), o);
        const neg = computeTotals(lineOf(-cents), o);
        expect(neg.discount_cents).toBe(pos.discount_cents === 0 ? 0 : -pos.discount_cents);
        expect(neg.tax_cents).toBe(pos.tax_cents === 0 ? 0 : -pos.tax_cents);
        expect(neg.total_cents).toBe(pos.total_cents === 0 ? 0 : -pos.total_cents);
      }
    }
  });
});

describe("expandHourlyLines", () => {
  it("returns one hourly line per calendar day, inclusive", () => {
    const lines = expandHourlyLines("2026-03-02", "2026-03-08", 20000, { default: 8000 }, "Work");
    expect(lines).toHaveLength(7);
    expect(lines[0]).toMatchObject({
      kind: "hourly",
      service_date: "2026-03-02",
      description: "Work",
      quantity_milli: 8000,
      unit_price_cents: 20000,
    });
    expect(lines[6].service_date).toBe("2026-03-08");
  });

  it("resolves hours by exact date, then weekday name, then default, then zero", () => {
    const lines = expandHourlyLines(
      "2026-03-02",
      "2026-03-05",
      100,
      { "2026-03-02": 1000, tue: 2000, default: 4000 },
      "",
    );
    expect(lines.map((l) => l.quantity_milli)).toEqual([1000, 2000, 4000, 4000]);
    const none = expandHourlyLines("2026-03-02", "2026-03-02", 100, {}, "");
    expect(none[0].quantity_milli).toBe(0);
  });

  it("allows a single day and crosses month and year boundaries", () => {
    expect(expandHourlyLines("2026-03-02", "2026-03-02", 1, {}, "")).toHaveLength(1);
    const lines = expandHourlyLines("2026-12-30", "2027-01-02", 1, {}, "");
    expect(lines.map((l) => l.service_date)).toEqual([
      "2026-12-30",
      "2026-12-31",
      "2027-01-01",
      "2027-01-02",
    ]);
  });

  it("enforces start <= end and a 62-day maximum", () => {
    expect(() => expandHourlyLines("2026-03-05", "2026-03-04", 1, {}, "")).toThrow(ValidationError);
    expect(expandHourlyLines("2026-01-01", "2026-03-03", 1, {}, "")).toHaveLength(62);
    expect(() => expandHourlyLines("2026-01-01", "2026-03-04", 1, {}, "")).toThrow(ValidationError);
    expect(() => expandHourlyLines("2026-13-01", "2026-13-02", 1, {}, "")).toThrow(ValidationError);
  });
});

describe("deriveDisplayStatus", () => {
  const base = { total_cents: 10000, paid_cents: 0, credited_cents: 0, due_date: "2026-06-30" };
  const today = "2026-06-15";

  it("void and draft win regardless of amounts", () => {
    expect(deriveDisplayStatus({ ...base, status: "void" }, today)).toBe("void");
    expect(deriveDisplayStatus({ ...base, status: "draft", due_date: "2020-01-01" }, today)).toBe(
      "draft",
    );
  });

  it("is paid when balance <= 0 (payments and credits), even when past due", () => {
    expect(
      deriveDisplayStatus(
        { ...base, status: "sent", paid_cents: 10000, due_date: "2020-01-01" },
        today,
      ),
    ).toBe("paid");
    expect(
      deriveDisplayStatus(
        { ...base, status: "sent", paid_cents: 4000, credited_cents: 6000 },
        today,
      ),
    ).toBe("paid");
  });

  it("is overdue only when strictly past due with a balance", () => {
    expect(deriveDisplayStatus({ ...base, status: "sent", due_date: "2026-06-14" }, today)).toBe(
      "overdue",
    );
    expect(deriveDisplayStatus({ ...base, status: "sent", due_date: today }, today)).toBe("sent");
    expect(
      deriveDisplayStatus(
        { ...base, status: "sent", due_date: "2026-06-14", paid_cents: 1 },
        today,
      ),
    ).toBe("overdue");
  });

  it("is partial with payments or credits and not overdue, else sent", () => {
    expect(deriveDisplayStatus({ ...base, status: "sent", paid_cents: 1 }, today)).toBe("partial");
    expect(deriveDisplayStatus({ ...base, status: "sent", credited_cents: 1 }, today)).toBe(
      "partial",
    );
    expect(deriveDisplayStatus({ ...base, status: "sent" }, today)).toBe("sent");
    expect(deriveDisplayStatus({ ...base, status: "sent", due_date: null }, today)).toBe("sent");
  });
});
