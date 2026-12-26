import { describe, expect, it } from "vitest";
import {
  periodDays,
  renderSpecLines,
  totalQuantityMilli,
  withBlankDays,
} from "../../src/core/business/invoice-days";

describe("periodDays", () => {
  it("lists every day inclusive", () => {
    const days = periodDays("2030-03-04", "2030-03-10");
    expect(days).toHaveLength(7);
    expect(days[0]).toBe("2030-03-04");
    expect(days[6]).toBe("2030-03-10");
  });
  it("allows 31 days and rejects 32", () => {
    expect(periodDays("2030-03-01", "2030-03-31")).toHaveLength(31);
    expect(periodDays("2030-03-01", "2030-04-01")).toEqual([]);
  });
  it("returns [] for null or reversed periods", () => {
    expect(periodDays(null, "2030-03-10")).toEqual([]);
    expect(periodDays("2030-03-04", null)).toEqual([]);
    expect(periodDays("2030-03-10", "2030-03-04")).toEqual([]);
  });
  it("crosses month and year ends", () => {
    expect(periodDays("2030-12-30", "2031-01-02")).toEqual([
      "2030-12-30",
      "2030-12-31",
      "2031-01-01",
      "2031-01-02",
    ]);
  });
});

describe("withBlankDays", () => {
  const dateOf = (l: string) => (l.startsWith("d:") ? l.slice(2) : null);
  const blank = (d: string) => `b:${d}`;
  it("merges blanks in date order and skips days that have a line", () => {
    const out = withBlankDays(
      ["d:2030-03-02", "d:2030-03-04", "d:2030-03-04"],
      "2030-03-01",
      "2030-03-05",
      dateOf,
      blank,
    );
    expect(out).toEqual([
      "b:2030-03-01",
      "d:2030-03-02",
      "b:2030-03-03",
      "d:2030-03-04",
      "d:2030-03-04",
      "b:2030-03-05",
    ]);
  });
  it("keeps undated lines in place and puts trailing blanks after the last dated line", () => {
    const out = withBlankDays(
      ["x", "d:2030-03-01", "y"],
      "2030-03-01",
      "2030-03-03",
      dateOf,
      blank,
    );
    expect(out).toEqual(["x", "d:2030-03-01", "b:2030-03-02", "b:2030-03-03", "y"]);
  });
  it("adds nothing when no line is dated inside the period", () => {
    expect(withBlankDays(["x", "y"], "2030-03-01", "2030-03-03", dateOf, blank)).toEqual([
      "x",
      "y",
    ]);
    expect(withBlankDays(["d:2030-04-09"], "2030-03-01", "2030-03-03", dateOf, blank)).toEqual([
      "d:2030-04-09",
    ]);
  });
  it("adds nothing without a usable period", () => {
    expect(withBlankDays(["d:2030-03-01"], null, "2030-03-03", dateOf, blank)).toEqual([
      "d:2030-03-01",
    ]);
  });
});

describe("totalQuantityMilli", () => {
  it("sums integers in either key style", () => {
    expect(totalQuantityMilli([{ quantity_milli: 1500 }, { quantity_milli: 250 }])).toBe(1750);
    expect(totalQuantityMilli([{ quantityMilli: 8500 }, { quantityMilli: 0 }])).toBe(8500);
    expect(totalQuantityMilli([])).toBe(0);
  });
});

describe("renderSpecLines", () => {
  it("marks inserted rows blank and totals only real lines", () => {
    const line = (d: string, q: number) => ({
      kind: "hourly" as const,
      service_date: d,
      description: "Work",
      quantity_milli: q,
      unit_price_cents: 1000,
      amount_cents: (q * 1000) / 1000,
    });
    const out = renderSpecLines(
      [line("2030-03-04", 2000), line("2030-03-06", 3000)],
      "2030-03-04",
      "2030-03-07",
    );
    expect(out.lines.map((l) => l.blank)).toEqual([false, true, false, true]);
    expect(out.totalQuantityMilli).toBe(5000);
    expect(out.lines[1]).toMatchObject({ description: "", quantityMilli: 0, amountCents: 0 });
  });
});
