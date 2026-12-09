import { describe, expect, it } from "vitest";
import { formatCents, parseCurrencyToCents } from "../src/ui-format";
import { formatReportDollars } from "../src/pages/report-charts";

describe("formatCents", () => {
  it("matches formatReportDollars for default options", () => {
    for (const c of [0, 5, -5, 100, 123456, -1234567, 100000000]) {
      expect(formatCents(c)).toBe(formatReportDollars(c).replace(/(\d)(?=(\d{3})+\.)/g, "$1,"));
    }
    expect(formatCents(-1234567)).toBe("-$12,345.67");
  });

  it("supports sign and currency options", () => {
    expect(formatCents(1234, { sign: "always" })).toBe("+$12.34");
    expect(formatCents(0, { sign: "always" })).toBe("$0.00");
    expect(formatCents(-1234, { sign: "never" })).toBe("$12.34");
    expect(formatCents(-1234, { currency: false })).toBe("-12.34");
    expect(formatCents(100000, { currency: false })).toBe("1,000.00");
  });
});

describe("parseCurrencyToCents", () => {
  const accepted: Array<[string, number]> = [
    ["1,234.5", 123450],
    ["$1,234.56", 123456],
    ["-12", -1200],
    ["(12.30)", -1230],
    ["  7 ", 700],
    ["0.05", 5],
  ];
  for (const [input, expected] of accepted) {
    it(`accepts ${JSON.stringify(input)}`, () => {
      expect(parseCurrencyToCents(input)).toBe(expected);
    });
  }

  for (const input of ["", "  ", "abc", "1.234", "12a", "$", "()", "(-5)", "1.2.3", "12."]) {
    it(`rejects ${JSON.stringify(input)}`, () => {
      expect(parseCurrencyToCents(input)).toBeNull();
    });
  }

  it("matches the AccountsPage helper for every input it accepts", () => {
    // Reference implementation copied from src/pages/AccountsPage.tsx (module-private there).
    function reference(input: string): number | null {
      const normalized = input.trim().replace(/[$,\s]/g, "");
      if (normalized.length === 0) return null;
      const match = normalized.match(/^(-?)(\d+)(?:\.(\d{1,2}))?$/);
      if (!match) return null;
      const sign = match[1] === "-" ? -1 : 1;
      const dollars = Number.parseInt(match[2], 10);
      const cents = Number.parseInt((match[3] ?? "").padEnd(2, "0") || "0", 10);
      const total = sign * (dollars * 100 + cents);
      return Number.isSafeInteger(total) ? total : null;
    }
    for (const input of [
      "1",
      "1.5",
      "1.50",
      "-0.99",
      "$ 1,000",
      "1,2,3",
      "-",
      "99999999999999999999",
    ]) {
      const expected = reference(input);
      if (expected !== null) expect(parseCurrencyToCents(input)).toBe(expected);
    }
  });
});
