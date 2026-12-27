import { describe, expect, it } from "vitest";
import {
  formatScaled,
  formatScaledDollars,
  hasSubCent,
  parseScaled,
  scaleDigits,
  scaledToCents,
} from "../src/modules/investments/decimal";

// Invented quantities and prices only (CLAUDE.md rule 6).
describe("investments decimal inputs", () => {
  it("converts shares and prices exactly", () => {
    expect(parseScaled("10.5", 1_000_000)).toBe(10_500_000);
    expect(parseScaled("123.456789", 1_000_000)).toBe(123_456_789);
    expect(parseScaled("0.000001", 1_000_000)).toBe(1);
    expect(parseScaled(" 1,234.5 ", 100)).toBe(123_450);
    expect(parseScaled("7", 1)).toBe(7);
    expect(parseScaled(".25", 100)).toBe(25);
    expect(parseScaled("-3.1", 100)).toBe(-310);
    // A value a float would round: 0.1 + 0.2 style inputs stay exact.
    expect(parseScaled("0.3", 1_000_000_000_000)).toBe(300_000_000_000);
  });

  it("rejects text, more fraction digits than the scale, and unsafe results", () => {
    expect(() => parseScaled("", 100)).toThrow(/not a number/);
    expect(() => parseScaled(".", 100)).toThrow(/not a number/);
    expect(() => parseScaled("abc", 100)).toThrow(/not a number/);
    expect(() => parseScaled("1e3", 100)).toThrow(/not a number/);
    expect(() => parseScaled("1.2.3", 100)).toThrow(/not a number/);
    expect(() => parseScaled("1.234", 100)).toThrow(/more than 2 decimal places/);
    expect(() => parseScaled("123.4567891", 1_000_000)).toThrow(/more than 6 decimal places/);
    expect(() => parseScaled("1.5", 1)).toThrow(/whole number/);
    expect(() => parseScaled("9007199254.740992", 1_000_000)).toThrow(/too large/);
    expect(parseScaled("9007199254.740991", 1_000_000)).toBe(Number.MAX_SAFE_INTEGER);
    expect(() => parseScaled("1", 3)).toThrow(RangeError);
  });

  it("formats scaled integers back to text", () => {
    expect(scaleDigits(1)).toBe(0);
    expect(scaleDigits(100)).toBe(2);
    expect(formatScaled(10_500_000, 1_000_000)).toBe("10.5");
    expect(formatScaled(123_456_789, 1_000_000)).toBe("123.456789");
    expect(formatScaled(12_500_000, 1_000_000, 2)).toBe("12.50");
    expect(formatScaled(123_456_700, 100)).toBe("1,234,567");
    expect(formatScaled(-310, 100, 2)).toBe("-3.10");
  });

  it("N4: scaledToCents rounds a scaled price to cents half away from zero, without floats", () => {
    expect(scaledToCents(2_500, 100)).toBe(2_500);
    expect(scaledToCents(251_234, 10_000)).toBe(2_512);
    expect(scaledToCents(251_250, 10_000)).toBe(2_513);
    expect(scaledToCents(-251_250, 10_000)).toBe(-2_513);
    expect(scaledToCents(9_007_199_254_740_991n, 1_000_000)).toBe(900_719_925_474);
  });

  it("hasSubCent and formatScaledDollars keep a fraction of a cent exact", () => {
    expect(hasSubCent(2_500, 100)).toBe(false);
    expect(hasSubCent(1_234_500, 1_000_000)).toBe(true);
    expect(hasSubCent(1_230_000, 1_000_000)).toBe(false);
    expect(formatScaledDollars(1_234_500, 1_000_000)).toBe("$1.2345");
    expect(formatScaledDollars(4_000, 1_000_000)).toBe("$0.004");
    expect(formatScaledDollars(25_000_000, 1_000_000)).toBe("$25.00");
  });
});
